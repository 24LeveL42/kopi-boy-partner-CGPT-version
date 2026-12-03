-- Kopi Boy: SELF COLLECT -- rollback test (changes NOTHING).
-- Run AFTER supabase-self-collect.sql, in the Supabase SQL editor.
-- It places and handles test orders inside one transaction and then stops with an
-- intentional error, so everything is rolled back. Success = the last message says
--   TEST OK, rolled back
-- (ignore the "debug with AI" button). Any other message says which step failed.
-- It prefers the Mutton Burger test shop; it never keeps a row.

do $$
declare
  v_k uuid; v_item uuid; v_cust uuid;
  v_res jsonb; v_o1 uuid; v_o2 uuid;
  v_n integer; v_txt text;
  v_ful text; v_fee numeric; v_lat numeric; v_type text;
  v_status text; v_pay text; v_prep text; v_due timestamptz; v_col timestamptz; v_paid timestamptz; v_cr text;
  v_items jsonb;
begin
  select k.id, m.id into v_k, v_item
  from public.kitchens k
  join public.menu_items m on m.kitchen_id = k.id
  join public.kitchen_addresses ka on ka.kitchen_id = k.id
  where k.is_live and not coalesce(k.is_blocked, false) and coalesce(k.accepting_orders, true)
    and not m.is_hidden and not m.sold_out
    and not exists (select 1 from public.menu_option_groups g where g.menu_item_id = m.id and g.required)
  order by (k.business_name ilike 'mutton%') desc, k.id
  limit 1;
  if v_k is null then raise exception 'FAIL setup: no live kitchen with an address and a plain dish'; end if;

  select p.id into v_cust from public.profiles p where p.id <> v_k order by p.id limit 1;
  if v_cust is null then raise exception 'FAIL setup: no customer profile'; end if;

  v_items := jsonb_build_array(jsonb_build_object('menu_item_id', v_item, 'quantity', 1, 'option_ids', '[]'::jsonb));

  -- 1. place a pickup order: fee 0, no coordinates
  v_res := public.place_order(v_cust, v_k, v_items, jsonb_build_object('fulfilment', 'pickup'), null, gen_random_uuid());
  v_o1 := (v_res->>'order_id')::uuid;
  if v_o1 is null then raise exception 'FAIL 1: no order id returned'; end if;
  if (v_res->>'delivery_fee')::numeric is distinct from 0 then raise exception 'FAIL 1: delivery fee should be 0, got %', v_res->>'delivery_fee'; end if;
  select o.fulfilment, o.delivery_fee_estimate, o.customer_lat, o.delivery_type
    into v_ful, v_fee, v_lat, v_type from public.orders o where o.id = v_o1;
  if v_ful <> 'pickup' or v_fee <> 0 or v_lat is not null or v_type <> 'normal' then
    raise exception 'FAIL 1: stored row wrong (%, %, %, %)', v_ful, v_fee, v_lat, v_type;
  end if;

  -- 2. address is hidden before the cook accepts
  perform set_config('request.jwt.claims', json_build_object('sub', v_cust, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', v_cust::text, true);
  execute 'set local role authenticated';
  select count(*) into v_n from public.get_pickup_address(v_o1);
  execute 'reset role';
  if v_n <> 0 then raise exception 'FAIL 2: address visible before acceptance'; end if;

  -- 3. cook accepts: no payment deadline for a pickup order
  perform set_config('request.jwt.claims', json_build_object('sub', v_k, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', v_k::text, true);
  execute 'set local role authenticated';
  update public.orders set order_status = 'accepted' where id = v_o1;
  get diagnostics v_n = row_count;
  execute 'reset role';
  if v_n <> 1 then raise exception 'FAIL 3: cook could not accept (rows %)', v_n; end if;
  select o.order_status, o.payment_due_at into v_status, v_due from public.orders o where o.id = v_o1;
  if v_status <> 'accepted' then raise exception 'FAIL 3: status is %', v_status; end if;
  if v_due is not null then raise exception 'FAIL 3: pickup order got a payment deadline'; end if;

  -- 4. address visible to its own customer only, after acceptance
  perform set_config('request.jwt.claims', json_build_object('sub', v_cust, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', v_cust::text, true);
  execute 'set local role authenticated';
  select count(*) into v_n from public.get_pickup_address(v_o1);
  execute 'reset role';
  if v_n <> 1 then raise exception 'FAIL 4: customer cannot see the address after acceptance (rows %)', v_n; end if;

  perform set_config('request.jwt.claims', json_build_object('sub', v_k, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', v_k::text, true);
  execute 'set local role authenticated';
  select count(*) into v_n from public.get_pickup_address(v_o1);
  execute 'reset role';
  if v_n <> 0 then raise exception 'FAIL 4: someone else can see the address'; end if;

  begin
    execute 'set local role anon';
    perform 1 from public.get_pickup_address(v_o1);
    execute 'reset role';
    raise exception 'FAIL 4: signed-out visitor could call get_pickup_address';
  exception when insufficient_privilege then
    execute 'reset role';
  end;

  -- 5. cook cannot mark collected before it is ready
  perform set_config('request.jwt.claims', json_build_object('sub', v_k, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', v_k::text, true);
  execute 'set local role authenticated';
  update public.orders set collected_at = now() where id = v_o1;
  execute 'reset role';
  select o.collected_at into v_col from public.orders o where o.id = v_o1;
  if v_col is not null then raise exception 'FAIL 5: collected before ready'; end if;

  -- 6. fulfilment cannot be changed by a browser
  begin
    execute 'set local role authenticated';
    update public.orders set fulfilment = 'delivery' where id = v_o1;
    execute 'reset role';
  exception when insufficient_privilege then
    execute 'reset role';
  end;
  select o.fulfilment into v_ful from public.orders o where o.id = v_o1;
  if v_ful <> 'pickup' then raise exception 'FAIL 6: fulfilment was changed'; end if;

  -- 7. cook: preparing, ready, then collected + paid
  perform set_config('request.jwt.claims', json_build_object('sub', v_k, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', v_k::text, true);
  execute 'set local role authenticated';
  update public.orders set preparation_status = 'preparing' where id = v_o1;
  update public.orders set preparation_status = 'ready' where id = v_o1;
  execute 'reset role';
  select o.preparation_status into v_prep from public.orders o where o.id = v_o1;
  if v_prep <> 'ready' then raise exception 'FAIL 7: not ready (%)', v_prep; end if;

  execute 'set local role authenticated';
  update public.orders set collected_at = now(), payment_status = 'paid' where id = v_o1;
  execute 'reset role';
  select o.collected_at, o.payment_status, o.paid_at into v_col, v_pay, v_paid from public.orders o where o.id = v_o1;
  if v_col is null then raise exception 'FAIL 7: collected_at not set'; end if;
  if v_pay <> 'paid' or v_paid is null then raise exception 'FAIL 7: payment not recorded'; end if;

  -- 8. no-show: a second pickup order, accepted, then cancelled by the cook
  v_res := public.place_order(v_cust, v_k, v_items, jsonb_build_object('fulfilment', 'pickup'), null, gen_random_uuid());
  v_o2 := (v_res->>'order_id')::uuid;
  perform set_config('request.jwt.claims', json_build_object('sub', v_k, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', v_k::text, true);
  execute 'set local role authenticated';
  update public.orders set order_status = 'accepted' where id = v_o2;
  update public.orders set order_status = 'cancelled' where id = v_o2;
  execute 'reset role';
  select o.order_status, o.cancel_reason into v_status, v_cr from public.orders o where o.id = v_o2;
  if v_status <> 'cancelled' or v_cr is distinct from 'pickup_not_collected' then
    raise exception 'FAIL 8: no-show cancel gave (%, %)', v_status, v_cr;
  end if;

  -- 9. bad inputs are still refused
  v_txt := null;
  begin
    perform public.place_order(v_cust, v_k, v_items, jsonb_build_object('fulfilment', 'foo'), null, gen_random_uuid());
  exception when others then v_txt := sqlerrm; end;
  if v_txt is distinct from 'invalid_fulfilment' then raise exception 'FAIL 9: bad fulfilment gave %', v_txt; end if;

  v_txt := null;
  begin
    perform public.place_order(v_cust, v_k, v_items, jsonb_build_object('delivery_type', 'normal'), null, gen_random_uuid());
  exception when others then v_txt := sqlerrm; end;
  if v_txt is distinct from 'invalid_location' then raise exception 'FAIL 9: delivery without a location gave %', v_txt; end if;

  raise exception 'TEST OK, rolled back';
end
$$;
