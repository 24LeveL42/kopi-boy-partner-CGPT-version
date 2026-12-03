-- Kopi Boy: sold-out dishes + pause orders (database part)
-- Run in the Supabase SQL editor. One transaction: all-or-nothing.
--
-- What it does
--   1. kitchens.accepting_orders (default true)  = the cook's "pause orders" switch
--   2. menu_items.sold_out       (default false) = the cook's per-dish sold-out switch
--   3. Column grants (the apps read named columns only): signed-out + signed-in may
--      read both; signed-in cooks may write both (RLS still limits them to their own rows).
--   4. compute_order_pricing refuses a sold-out dish and a hidden dish (item_unavailable).
--   5. place_order refuses a paused kitchen (kitchen_paused).
-- Defaults keep today's behaviour exactly: nothing is sold out, nothing is paused.
--
-- Safety: before replacing anything, this script checks that both live functions are
-- EXACTLY the versions it was written from (fingerprints below). If someone changed
-- them since, it stops with an error and changes nothing. (Line endings are
-- ignored: the live functions were saved with Windows line endings.)

begin;

do $$
declare
  v_cop text;
  v_po  text;
begin
  v_cop := md5(replace(pg_get_functiondef('public.compute_order_pricing(uuid,jsonb,uuid)'::regprocedure), E'\r', ''));
  v_po  := md5(replace(pg_get_functiondef('public.place_order(uuid,uuid,jsonb,jsonb,jsonb,uuid)'::regprocedure), E'\r', ''));
  if v_cop <> '00452e89d3c93c2f05ec6404a4858967' then
    raise exception 'compute_order_pricing has changed since this script was written (fingerprint %). Nothing was changed.', v_cop;
  end if;
  if v_po <> 'e7899c25421b7726fc623c3a26491b3e' then
    raise exception 'place_order has changed since this script was written (fingerprint %). Nothing was changed.', v_po;
  end if;
end
$$;

alter table public.kitchens
  add column if not exists accepting_orders boolean not null default true;
alter table public.menu_items
  add column if not exists sold_out boolean not null default false;

grant select (accepting_orders) on public.kitchens to anon, authenticated;
grant insert (accepting_orders), update (accepting_orders) on public.kitchens to authenticated;
grant select (sold_out) on public.menu_items to anon, authenticated;
grant insert (sold_out), update (sold_out) on public.menu_items to authenticated;

-- compute_order_pricing: live definition + sold-out and hidden-dish refusal
CREATE OR REPLACE FUNCTION public.compute_order_pricing(p_kitchen_id uuid, p_items jsonb, p_customer_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_items jsonb;
  v_item jsonb;
  v_pos bigint;
  v_menu record;
  v_ids uuid[];
  v_opts jsonb;
  v_opts_price numeric;
  v_lines jsonb := '[]'::jsonb;
  v_dish_subtotal numeric := 0;
  v_options_subtotal numeric := 0;
  v_subtotal numeric;
  v_promo public.promotions;
  v_result jsonb;
  v_total numeric;
  v_best public.promotions;
  v_best_lines jsonb := '{}'::jsonb;
  v_best_total numeric := 0;
  v_best_units integer := 0;
begin
  v_items := private.normalize_order_items(p_items);

  for v_item, v_pos in select e, pos from jsonb_array_elements(v_items) with ordinality t(e, pos) loop
    select m.id, m.name, m.price, m.sold_out into v_menu
    from public.menu_items m
    where m.id = (v_item->>'menu_item_id')::uuid and m.kitchen_id = p_kitchen_id
      and not m.is_hidden;
    if not found then
      raise exception 'item_unavailable';
    end if;
    if v_menu.sold_out then
      raise exception 'item_unavailable';
    end if;

    v_ids := array(select (x #>> '{}')::uuid from jsonb_array_elements(v_item->'option_ids') x);

    if (
      select count(*) from public.menu_options o
      join public.menu_option_groups g on g.id = o.group_id
      where o.id = any(v_ids) and g.menu_item_id = v_menu.id
    ) <> cardinality(v_ids) then
      raise exception 'option_not_for_item';
    end if;
    if exists (select 1 from public.menu_options o where o.id = any(v_ids) and o.sold_out) then
      raise exception 'option_sold_out';
    end if;
    if exists (
      select 1 from public.menu_option_groups g
      where g.menu_item_id = v_menu.id
        and (select count(*) from public.menu_options o where o.group_id = g.id and o.id = any(v_ids)) > g.max_picks
    ) then
      raise exception 'option_too_many';
    end if;
    if exists (
      select 1 from public.menu_option_groups g
      where g.menu_item_id = v_menu.id
        and g.required
        and not exists (select 1 from public.menu_options o where o.group_id = g.id and o.id = any(v_ids))
    ) then
      raise exception 'option_required_missing';
    end if;

    select coalesce(jsonb_agg(jsonb_build_object(
             'option_id', s.id, 'group_name', s.group_name, 'name', s.name, 'price', s.price, 'sort_order', s.n
           ) order by s.n), '[]'::jsonb),
           coalesce(sum(s.price), 0)
      into v_opts, v_opts_price
    from (
      select o.id, g.name as group_name, o.name, o.price,
             row_number() over (order by g.sort_order, g.id, o.sort_order, o.id) as n
      from public.menu_options o
      join public.menu_option_groups g on g.id = o.group_id
      where o.id = any(v_ids)
    ) s;

    v_lines := v_lines || jsonb_build_array(jsonb_build_object(
      'line_no', v_pos,
      'menu_item_id', v_menu.id,
      'name', v_menu.name,
      'price', v_menu.price,
      'quantity', (v_item->>'quantity')::integer,
      'options_price', v_opts_price,
      'options', v_opts
    ));
    v_dish_subtotal := v_dish_subtotal + v_menu.price * (v_item->>'quantity')::integer;
    v_options_subtotal := v_options_subtotal + v_opts_price * (v_item->>'quantity')::integer;
  end loop;

  v_dish_subtotal := round(v_dish_subtotal, 2);
  v_options_subtotal := round(v_options_subtotal, 2);
  v_subtotal := v_dish_subtotal + v_options_subtotal;

  if v_dish_subtotal <= 0 then
    raise exception 'item_unavailable';
  end if;
  if v_subtotal > 99999.99 then
    raise exception 'order_too_large';
  end if;

  for v_promo in
    select p.*
    from public.promotions p
    where p.kitchen_id = p_kitchen_id
      and p.id in (select lp.id from private.live_promotions lp)
    order by p.ends_at, p.id
  loop
    if p_customer_id is not null and v_promo.per_customer_limit is not null and (
      select count(*) from public.orders o
      where o.customer_id = p_customer_id
        and o.promotion_id = v_promo.id
        and o.order_status not in ('cancelled', 'rejected')
    ) >= v_promo.per_customer_limit then
      continue;
    end if;

    -- Deals see dish prices only: dish lines and the dish subtotal.
    v_result := private.promotion_discounts(v_promo, v_lines, v_dish_subtotal);
    select coalesce(sum(value::numeric), 0) into v_total from jsonb_each_text(v_result->'lines');
    v_total := least(v_total, v_dish_subtotal);
    -- Strictly bigger only: the loop order already puts the tie winner first.
    if v_total > v_best_total then
      v_best := v_promo;
      v_best_total := v_total;
      v_best_lines := v_result->'lines';
      v_best_units := (v_result->>'units')::integer;
    end if;
  end loop;

  return jsonb_build_object(
    'subtotal', v_subtotal,
    'dish_subtotal', v_dish_subtotal,
    'options_subtotal', v_options_subtotal,
    'discount_total', round(v_best_total, 2),
    'food_total', round(v_subtotal - v_best_total, 2),
    'promotion_id', case when v_best_total > 0 then v_best.id end,
    'promotion_kind', case when v_best_total > 0 then v_best.kind end,
    'promotion_label', case when v_best_total > 0 then v_best.title end,
    'promotion_units', case when v_best_total > 0 then v_best_units end,
    'lines', (
      select jsonb_agg(l || jsonb_build_object('discount_amount', coalesce((v_best_lines->>(l->>'line_no'))::numeric, 0)) order by (l->>'line_no')::integer)
      from jsonb_array_elements(v_lines) l
    )
  );
end;
$function$;

-- place_order: live definition + paused-kitchen refusal
CREATE OR REPLACE FUNCTION public.place_order(p_customer_id uuid, p_kitchen_id uuid, p_items jsonb, p_delivery jsonb, p_expected jsonb DEFAULT NULL::jsonb, p_request_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_order public.orders;
  v_kitchen record;
  v_type text;
  v_lat double precision;
  v_lng double precision;
  v_scheduled timestamptz;
  v_distance numeric;
  v_fee numeric;
  v_items jsonb;
  v_pricing jsonb;
  v_order_id uuid;
  v_promotion_id uuid;
  v_units integer;
  v_line jsonb;
  v_order_item_id uuid;
begin
  if p_customer_id is null or p_kitchen_id is null then
    raise exception 'invalid_request';
  end if;

  if p_request_id is not null then
    select o.* into v_order from public.orders o
    where o.customer_id = p_customer_id and o.request_id = p_request_id;
    if found then
      return jsonb_build_object(
        'order_id', v_order.id, 'existing', true,
        'subtotal', v_order.subtotal, 'discount_total', v_order.discount_total, 'food_total', v_order.food_total,
        'delivery_fee', v_order.delivery_fee_estimate, 'promotion_label', v_order.promotion_label
      );
    end if;
  end if;

  select k.is_live, coalesce(k.is_blocked, false) as is_blocked,
         coalesce(k.accepting_orders, true) as accepting_orders into v_kitchen
  from public.kitchens k where k.id = p_kitchen_id;
  if not found or not v_kitchen.is_live then
    raise exception 'kitchen_unavailable';
  end if;
  if v_kitchen.is_blocked then
    raise exception 'kitchen_blocked';
  end if;
  if not v_kitchen.accepting_orders then
    raise exception 'kitchen_paused';
  end if;

  v_type := p_delivery->>'delivery_type';
  if v_type is null or v_type not in ('normal', 'express') then
    raise exception 'invalid_delivery_type';
  end if;
  if jsonb_typeof(p_delivery->'lat') is distinct from 'number' or jsonb_typeof(p_delivery->'lng') is distinct from 'number' then
    raise exception 'invalid_location';
  end if;
  v_lat := (p_delivery->>'lat')::double precision;
  v_lng := (p_delivery->>'lng')::double precision;
  if nullif(p_delivery->>'scheduled_for', '') is not null then
    v_scheduled := (p_delivery->>'scheduled_for')::timestamptz;
    if v_scheduled <= now() then
      raise exception 'invalid_schedule';
    end if;
  end if;
  if char_length(coalesce(p_delivery->>'notes', '')) > 200 or char_length(coalesce(p_delivery->>'unit', '')) > 50 then
    raise exception 'invalid_address';
  end if;

  select q.distance_km, q.delivery_fee into v_distance, v_fee
  from public.quote_delivery(p_kitchen_id, v_lat, v_lng, v_type) q;
  if v_fee is null then
    raise exception 'delivery_quote_failed';
  end if;

  v_items := private.normalize_order_items(p_items);

  perform 1 from public.menu_items m
  where m.id in (select (e->>'menu_item_id')::uuid from jsonb_array_elements(v_items) e)
  order by m.id
  for share;

  perform 1 from public.menu_option_groups g
  where g.menu_item_id in (select (e->>'menu_item_id')::uuid from jsonb_array_elements(v_items) e)
  order by g.id
  for share;

  perform 1 from public.menu_options o
  where o.group_id in (
    select g.id from public.menu_option_groups g
    where g.menu_item_id in (select (e->>'menu_item_id')::uuid from jsonb_array_elements(v_items) e)
  )
  order by o.id
  for share;

  perform 1 from public.promotions p
  where p.kitchen_id = p_kitchen_id
    and p.id in (select lp.id from private.live_promotions lp)
  order by p.id
  for update;

  v_pricing := public.compute_order_pricing(p_kitchen_id, v_items, p_customer_id);

  if p_expected is not null and (
    (p_expected ? 'food_total' and abs((p_expected->>'food_total')::numeric - (v_pricing->>'food_total')::numeric) >= 0.005)
    or (p_expected ? 'delivery_fee' and abs((p_expected->>'delivery_fee')::numeric - v_fee) >= 0.005)
  ) then
    raise exception 'pricing_changed' using detail = jsonb_build_object(
      'subtotal', (v_pricing->>'subtotal')::numeric,
      'discount_total', (v_pricing->>'discount_total')::numeric,
      'food_total', (v_pricing->>'food_total')::numeric,
      'delivery_fee', v_fee,
      'promotion_label', v_pricing->>'promotion_label'
    )::text;
  end if;

  v_promotion_id := nullif(v_pricing->>'promotion_id', '')::uuid;
  v_units := nullif(v_pricing->>'promotion_units', '')::integer;

  begin
    insert into public.orders (
      customer_id, kitchen_id, subtotal, discount_total,
      promotion_id, promotion_kind, promotion_label, promotion_units, request_id,
      customer_postal_code, customer_lat, customer_lng,
      delivery_type, delivery_distance_km, delivery_fee_estimate, scheduled_for,
      delivery_address_line, delivery_unit, delivery_notes
    ) values (
      p_customer_id, p_kitchen_id, (v_pricing->>'subtotal')::numeric, (v_pricing->>'discount_total')::numeric,
      v_promotion_id, v_pricing->>'promotion_kind', v_pricing->>'promotion_label', v_units, p_request_id,
      nullif(p_delivery->>'postal_code', ''), v_lat, v_lng,
      v_type, v_distance, v_fee, v_scheduled,
      nullif(p_delivery->>'address_line', ''), nullif(p_delivery->>'unit', ''), nullif(p_delivery->>'notes', '')
    )
    returning id into v_order_id;
  exception when unique_violation then
    -- The same request won a race with this one: hand back its order.
    select o.* into v_order from public.orders o
    where o.customer_id = p_customer_id and o.request_id = p_request_id;
    if not found then
      raise;
    end if;
    return jsonb_build_object(
      'order_id', v_order.id, 'existing', true,
      'subtotal', v_order.subtotal, 'discount_total', v_order.discount_total, 'food_total', v_order.food_total,
      'delivery_fee', v_order.delivery_fee_estimate, 'promotion_label', v_order.promotion_label
    );
  end;

  for v_line in select l from jsonb_array_elements(v_pricing->'lines') l order by (l->>'line_no')::integer loop
    insert into public.order_items (order_id, menu_item_id, name, price, quantity, discount_amount, options_price)
    values (
      v_order_id,
      (v_line->>'menu_item_id')::uuid,
      v_line->>'name',
      (v_line->>'price')::numeric,
      (v_line->>'quantity')::integer,
      (v_line->>'discount_amount')::numeric,
      (v_line->>'options_price')::numeric
    )
    returning id into v_order_item_id;

    insert into public.order_item_options (order_item_id, option_id, group_name, name, price, sort_order)
    select v_order_item_id, (o->>'option_id')::uuid, o->>'group_name', o->>'name', (o->>'price')::numeric, (o->>'sort_order')::integer
    from jsonb_array_elements(v_line->'options') o;
  end loop;

  if v_promotion_id is not null then
    update public.promotions
    set quantity_claimed = quantity_claimed + coalesce(v_units, 1)
    where id = v_promotion_id;
  end if;

  return jsonb_build_object(
    'order_id', v_order_id, 'existing', false,
    'subtotal', (v_pricing->>'subtotal')::numeric,
    'discount_total', (v_pricing->>'discount_total')::numeric,
    'food_total', (v_pricing->>'food_total')::numeric,
    'delivery_fee', v_fee,
    'promotion_label', v_pricing->>'promotion_label'
  );
end;
$function$;

commit;

-- After running, send me these two values (read-only):
select md5(pg_get_functiondef('public.compute_order_pricing(uuid,jsonb,uuid)'::regprocedure)) as compute_order_pricing_after,
       md5(pg_get_functiondef('public.place_order(uuid,uuid,jsonb,jsonb,jsonb,uuid)'::regprocedure)) as place_order_after;
