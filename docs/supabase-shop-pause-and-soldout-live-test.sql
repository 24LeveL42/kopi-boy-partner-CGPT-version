-- ============================================================================
-- KOPI BOY: live test for docs/supabase-shop-pause-and-soldout.sql
--
-- Run AFTER that file, in the Supabase SQL Editor, as one statement.
-- It is a single DO block that ALWAYS ends in an error, so everything it
-- changes is rolled back. The result you want is exactly:
--
--     ERROR:  TEST OK, rolled back
--
-- Any other error message names the check that failed. Nothing is ever
-- committed: the test values (sold_out = true, is_hidden = true,
-- accepting_orders = false) are set only inside this block.
--
-- What it proves:
--   1. Defaults unchanged: the new columns default to accepting_orders = true
--      and sold_out = false (not null), and a real dish from a live,
--      unblocked kitchen still prices through compute_order_pricing.
--   2. sold_out = true makes compute_order_pricing raise item_unavailable.
--   3. is_hidden = true makes compute_order_pricing raise item_unavailable.
--   4. accepting_orders = false makes place_order raise kitchen_paused.
--      place_order stops at the kitchen check, before any delivery, pricing
--      or insert step, so no order is created even inside the block.
--   5. Grants: anon can SELECT both new columns and cannot UPDATE them;
--      authenticated can UPDATE both.
--
-- The dish used: any visible, not-sold-out dish of a live, unblocked,
-- accepting kitchen that has no required add-on group (so it can be priced
-- with no add-ons picked). If there's none, the test says so.
-- ============================================================================

do $$
declare
  v_dish uuid;
  v_kitchen uuid;
  v_items jsonb;
  v_pricing jsonb;
  v_msg text;
  v_default text;
  v_nullable text;
begin
  -- 1a. Column defaults and not-null.
  select column_default, is_nullable into v_default, v_nullable
  from information_schema.columns
  where table_schema = 'public' and table_name = 'kitchens' and column_name = 'accepting_orders';
  if v_default is distinct from 'true' or v_nullable is distinct from 'NO' then
    raise exception 'FAIL 1a: kitchens.accepting_orders default/nullable is % / % (want true / NO)', v_default, v_nullable;
  end if;

  select column_default, is_nullable into v_default, v_nullable
  from information_schema.columns
  where table_schema = 'public' and table_name = 'menu_items' and column_name = 'sold_out';
  if v_default is distinct from 'false' or v_nullable is distinct from 'NO' then
    raise exception 'FAIL 1a: menu_items.sold_out default/nullable is % / % (want false / NO)', v_default, v_nullable;
  end if;

  -- 1b. A real dish that should be orderable today.
  select m.id, m.kitchen_id into v_dish, v_kitchen
  from public.menu_items m
  join public.kitchens k on k.id = m.kitchen_id
  where k.is_live
    and not coalesce(k.is_blocked, false)
    and k.accepting_orders
    and not m.is_hidden
    and not m.sold_out
    and m.price > 0
    and not exists (select 1 from public.menu_option_groups g where g.menu_item_id = m.id and g.required)
  order by m.created_at
  limit 1;
  if v_dish is null then
    raise exception 'FAIL 1b: no orderable dish found to test with (live, unblocked kitchen; visible dish with no required add-ons)';
  end if;

  v_items := jsonb_build_array(jsonb_build_object('menu_item_id', v_dish, 'quantity', 1, 'option_ids', '[]'::jsonb));

  begin
    v_pricing := public.compute_order_pricing(v_kitchen, v_items, null);
  exception when others then
    raise exception 'FAIL 1b: a live dish no longer prices: %', sqlerrm;
  end;
  if v_pricing is null then
    raise exception 'FAIL 1b: compute_order_pricing returned null for a live dish';
  end if;

  -- 2. Sold out -> item_unavailable.
  update public.menu_items set sold_out = true where id = v_dish;
  v_msg := null;
  begin
    perform public.compute_order_pricing(v_kitchen, v_items, null);
  exception when others then
    v_msg := sqlerrm;
  end;
  if v_msg is distinct from 'item_unavailable' then
    raise exception 'FAIL 2: sold_out = true gave % (want item_unavailable)', coalesce(v_msg, 'no error');
  end if;
  update public.menu_items set sold_out = false where id = v_dish;

  -- 3. HQ-hidden -> item_unavailable.
  update public.menu_items set is_hidden = true where id = v_dish;
  v_msg := null;
  begin
    perform public.compute_order_pricing(v_kitchen, v_items, null);
  exception when others then
    v_msg := sqlerrm;
  end;
  if v_msg is distinct from 'item_unavailable' then
    raise exception 'FAIL 3: is_hidden = true gave % (want item_unavailable)', coalesce(v_msg, 'no error');
  end if;
  update public.menu_items set is_hidden = false where id = v_dish;

  -- 4. Paused kitchen -> kitchen_paused (raised at the kitchen check, before anything is inserted).
  update public.kitchens set accepting_orders = false where id = v_kitchen;
  v_msg := null;
  begin
    perform public.place_order(
      gen_random_uuid(),
      v_kitchen,
      v_items,
      jsonb_build_object('delivery_type', 'normal', 'lat', 1.3521, 'lng', 103.8198),
      null,
      null
    );
  exception when others then
    v_msg := sqlerrm;
  end;
  if v_msg is distinct from 'kitchen_paused' then
    raise exception 'FAIL 4: accepting_orders = false gave % (want kitchen_paused)', coalesce(v_msg, 'no error');
  end if;

  -- 5. Column privileges.
  if not has_column_privilege('anon', 'public.kitchens', 'accepting_orders', 'SELECT') then
    raise exception 'FAIL 5: anon cannot SELECT kitchens.accepting_orders';
  end if;
  if not has_column_privilege('anon', 'public.menu_items', 'sold_out', 'SELECT') then
    raise exception 'FAIL 5: anon cannot SELECT menu_items.sold_out';
  end if;
  if has_column_privilege('anon', 'public.kitchens', 'accepting_orders', 'UPDATE') then
    raise exception 'FAIL 5: anon CAN UPDATE kitchens.accepting_orders (should not)';
  end if;
  if has_column_privilege('anon', 'public.menu_items', 'sold_out', 'UPDATE') then
    raise exception 'FAIL 5: anon CAN UPDATE menu_items.sold_out (should not)';
  end if;
  if not has_column_privilege('authenticated', 'public.kitchens', 'accepting_orders', 'UPDATE') then
    raise exception 'FAIL 5: authenticated cannot UPDATE kitchens.accepting_orders';
  end if;
  if not has_column_privilege('authenticated', 'public.menu_items', 'sold_out', 'UPDATE') then
    raise exception 'FAIL 5: authenticated cannot UPDATE menu_items.sold_out';
  end if;

  -- Everything passed. Always end in an error so nothing above is kept.
  raise exception 'TEST OK, rolled back';
end;
$$;
