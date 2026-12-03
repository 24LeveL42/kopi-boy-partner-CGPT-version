-- Kopi Boy: SELF COLLECT (pickup) orders -- database part
-- Run in the Supabase SQL editor. One transaction: all-or-nothing.
--
-- What it does
--   1. orders.fulfilment   'delivery' (default) or 'pickup'
--   2. orders.collected_at set by the cook when a pickup order is handed over
--   3. cancel_reason may also be 'pickup_not_collected' (cook cancels a no-show)
--   4. place_order accepts {"fulfilment":"pickup"}: no address, no coordinates,
--      no rider, delivery fee 0. (Same signature: no new overload.)
--   5. orders_payment_timer: pickup orders get NO 5-minute payment deadline, so
--      the kb-cancel-unpaid-orders job never touches them.
--   6. orders_client_guard: browsers cannot change fulfilment; the cook can set
--      collected_at (pickup, ready) and cancel an unpaid accepted pickup order.
--   7. Customer / kitchen notification wording for pickup.
--   8. get_pickup_address(order_id): the kitchen's street address, only to that
--      order's own customer, only for an accepted pickup order.
-- Every existing order and every delivery order behaves exactly as today.
--
-- Safety: before replacing anything this checks that all five live functions are
-- EXACTLY the versions it was written from. If anything changed since, it stops
-- with an error and changes nothing. (Line endings are ignored.)

begin;

do $$
declare
  v_po text;
  v_tm text;
  v_gd text;
  v_nc text;
  v_nm text;
begin
  v_po := md5(replace(pg_get_functiondef('public.place_order(uuid,uuid,jsonb,jsonb,jsonb,uuid)'::regprocedure), E'\r', ''));
  v_tm := md5(replace(pg_get_functiondef('private.orders_payment_timer()'::regprocedure), E'\r', ''));
  v_gd := md5(replace(pg_get_functiondef('private.orders_client_guard()'::regprocedure), E'\r', ''));
  v_nc := md5(replace(pg_get_functiondef('public.notify_customer_on_order_change()'::regprocedure), E'\r', ''));
  v_nm := md5(replace(pg_get_functiondef('public.notify_on_order_change()'::regprocedure), E'\r', ''));
  if v_po <> 'bcfcd0e072deb0a3fd0cf76eb4604485' then raise exception 'public.place_order has changed since this script was written (fingerprint %). Nothing was changed.', v_po; end if;
  if v_tm <> 'b7bc0ccd06d61dac41776ef5cdbad75b' then raise exception 'private.orders_payment_timer has changed since this script was written (fingerprint %). Nothing was changed.', v_tm; end if;
  if v_gd <> '439959d715ec3ca12a7181275adacc1e' then raise exception 'private.orders_client_guard has changed since this script was written (fingerprint %). Nothing was changed.', v_gd; end if;
  if v_nc <> '6e58cb6e89880c8972938033f75535be' then raise exception 'public.notify_customer_on_order_change has changed since this script was written (fingerprint %). Nothing was changed.', v_nc; end if;
  if v_nm <> '16c8e839d08f20589853fbb9b3ab6864' then raise exception 'public.notify_on_order_change has changed since this script was written (fingerprint %). Nothing was changed.', v_nm; end if;
end
$$;

alter table public.orders add column if not exists fulfilment text not null default 'delivery';
alter table public.orders add column if not exists collected_at timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'orders_fulfilment_check' and conrelid = 'public.orders'::regclass) then
    alter table public.orders add constraint orders_fulfilment_check check (fulfilment in ('delivery', 'pickup'));
  end if;
end
$$;

alter table public.orders drop constraint orders_cancel_reason_check;
alter table public.orders add constraint orders_cancel_reason_check
  check (cancel_reason is null or cancel_reason in ('not_paid_in_time', 'pickup_not_collected'));

grant select (fulfilment, collected_at) on public.orders to authenticated;
grant update (collected_at) on public.orders to authenticated;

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
  v_fulfilment text;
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

  v_fulfilment := coalesce(nullif(p_delivery->>'fulfilment', ''), 'delivery');
  if v_fulfilment not in ('delivery', 'pickup') then
    raise exception 'invalid_fulfilment';
  end if;
  if v_fulfilment = 'pickup' then
    -- Self collect: no address, no coordinates, no rider, no delivery fee.
    v_type := 'normal';
  else
    v_type := p_delivery->>'delivery_type';
    if v_type is null or v_type not in ('normal', 'express') then
      raise exception 'invalid_delivery_type';
    end if;
    if jsonb_typeof(p_delivery->'lat') is distinct from 'number' or jsonb_typeof(p_delivery->'lng') is distinct from 'number' then
      raise exception 'invalid_location';
    end if;
    v_lat := (p_delivery->>'lat')::double precision;
    v_lng := (p_delivery->>'lng')::double precision;
  end if;
  if nullif(p_delivery->>'scheduled_for', '') is not null then
    v_scheduled := (p_delivery->>'scheduled_for')::timestamptz;
    if v_scheduled <= now() then
      raise exception 'invalid_schedule';
    end if;
  end if;
  if char_length(coalesce(p_delivery->>'notes', '')) > 200 or char_length(coalesce(p_delivery->>'unit', '')) > 50 then
    raise exception 'invalid_address';
  end if;

  if v_fulfilment = 'pickup' then
    v_distance := null;
    v_fee := 0;
  else
    select q.distance_km, q.delivery_fee into v_distance, v_fee
    from public.quote_delivery(p_kitchen_id, v_lat, v_lng, v_type) q;
    if v_fee is null then
      raise exception 'delivery_quote_failed';
    end if;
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
      delivery_type, delivery_distance_km, delivery_fee_estimate, scheduled_for, fulfilment,
      delivery_address_line, delivery_unit, delivery_notes
    ) values (
      p_customer_id, p_kitchen_id, (v_pricing->>'subtotal')::numeric, (v_pricing->>'discount_total')::numeric,
      v_promotion_id, v_pricing->>'promotion_kind', v_pricing->>'promotion_label', v_units, p_request_id,
      nullif(p_delivery->>'postal_code', ''), v_lat, v_lng,
      v_type, v_distance, v_fee, v_scheduled, v_fulfilment,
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

CREATE OR REPLACE FUNCTION private.orders_payment_timer()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
begin
  if current_user in ('anon', 'authenticated') then
    if tg_op = 'INSERT' then
      new.payment_due_at := null;
      new.cancel_reason := null;
      new.payment_proof_removed_at := null;
    else
      new.payment_due_at := old.payment_due_at;
      new.cancel_reason := old.cancel_reason;
      new.payment_proof_removed_at := old.payment_proof_removed_at;
    end if;
  end if;

  if tg_op = 'UPDATE'
    and new.order_status = 'accepted'
    and old.order_status is distinct from 'accepted'
    and new.payment_status = 'unpaid'
    and new.fulfilment = 'delivery' then
    new.payment_due_at := now() + make_interval(mins => public.payment_window_minutes());
  end if;

  return new;
end;
$function$;

CREATE OR REPLACE FUNCTION private.orders_client_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  v_uid uuid := auth.uid();
  v_cook boolean;
  v_customer boolean;
  v_final boolean;
  v_status_ok boolean := false;
  v_no_show boolean := false;
begin
  if current_user not in ('anon', 'authenticated') then
    return new;
  end if;

  if tg_op = 'INSERT' then
    raise exception 'orders_must_use_place_order';
  end if;

  v_cook := v_uid is not null and v_uid = old.kitchen_id;
  v_customer := v_uid is not null and v_uid = old.customer_id;
  v_final := old.order_status in ('cancelled', 'rejected');

  -- Never changed by a browser.
  new.id := old.id;
  new.customer_id := old.customer_id;
  new.kitchen_id := old.kitchen_id;
  new.created_at := old.created_at;
  new.subtotal := old.subtotal;
  new.discount_total := old.discount_total;
  new.promotion_id := old.promotion_id;
  new.promotion_kind := old.promotion_kind;
  new.promotion_label := old.promotion_label;
  new.promotion_units := old.promotion_units;
  new.promotion_released_at := old.promotion_released_at;
  new.request_id := old.request_id;
  new.customer_postal_code := old.customer_postal_code;
  new.customer_lat := old.customer_lat;
  new.customer_lng := old.customer_lng;
  new.delivery_type := old.delivery_type;
  new.delivery_distance_km := old.delivery_distance_km;
  new.delivery_fee_estimate := old.delivery_fee_estimate;
  new.scheduled_for := old.scheduled_for;
  new.delivery_address_line := old.delivery_address_line;
  new.delivery_unit := old.delivery_unit;
  new.delivery_notes := old.delivery_notes;
  new.fulfilment := old.fulfilment;
  new.payment_due_at := old.payment_due_at;
  new.cancel_reason := old.cancel_reason;
  new.payment_proof_path := old.payment_proof_path;
  new.payment_proof_uploaded_at := old.payment_proof_uploaded_at;
  new.payment_proof_removed_at := old.payment_proof_removed_at;
  new.customer_archived_at := old.customer_archived_at;

  -- order_status
  if new.order_status is distinct from old.order_status then
    -- A self-collect order the customer never turned up for: the cook may cancel it.
    v_no_show := v_cook and old.order_status = 'accepted' and old.fulfilment = 'pickup'
      and old.payment_status = 'unpaid' and new.order_status = 'cancelled';
    v_status_ok :=
      (v_cook and old.order_status = 'placed' and new.order_status in ('accepted', 'rejected'))
      or (v_customer and old.order_status = 'placed' and new.order_status = 'cancelled')
      or v_no_show;
  end if;
  if v_status_ok then
    new.decided_at := now();
    if v_no_show then
      new.cancel_reason := 'pickup_not_collected';
    end if;
  else
    new.order_status := old.order_status;
    new.decided_at := old.decided_at;
  end if;

  -- payment_status
  if v_cook and not v_final
    and old.order_status = 'accepted'
    and old.payment_status = 'unpaid'
    and new.payment_status = 'paid' then
    new.paid_at := now();
  else
    new.payment_status := old.payment_status;
    new.paid_at := old.paid_at;
  end if;

  -- payment_proof_rejected_at (set only; submit_payment_proof clears it)
  if v_cook and not v_final
    and old.order_status = 'accepted'
    and old.payment_status = 'unpaid'
    and new.payment_proof_rejected_at is not null
    and new.payment_proof_rejected_at is distinct from old.payment_proof_rejected_at then
    new.payment_proof_rejected_at := now();
  else
    new.payment_proof_rejected_at := old.payment_proof_rejected_at;
  end if;

  -- preparation_status, forward only
  if v_cook and not v_final
    and new.preparation_status in ('not_started', 'preparing', 'ready')
    and array_position(array['not_started', 'preparing', 'ready'], new.preparation_status)
        > coalesce(array_position(array['not_started', 'preparing', 'ready'], old.preparation_status), 0) then
    if new.preparation_status = 'ready' then
      new.ready_at := now();
    else
      new.ready_at := old.ready_at;
    end if;
  else
    new.preparation_status := old.preparation_status;
    new.ready_at := old.ready_at;
  end if;

  -- collected_at: only the cook, once a self-collect order is ready and handed over.
  if v_cook and not v_final
    and old.order_status = 'accepted'
    and old.fulfilment = 'pickup'
    and old.preparation_status = 'ready'
    and old.collected_at is null
    and new.collected_at is not null then
    new.collected_at := now();
  else
    new.collected_at := old.collected_at;
  end if;

  -- cook_hidden_at: the cook's own (guard_cook_hidden_at has already run).
  if not v_cook then
    new.cook_hidden_at := old.cook_hidden_at;
  end if;

  return new;
end;
$function$;

CREATE OR REPLACE FUNCTION public.notify_customer_on_order_change()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_kitchen text;
  v_paynow_type text;
  v_paynow_value text;
  v_pay_hint text := '';
begin
  select k.business_name, k.paynow_type, k.paynow_value
    into v_kitchen, v_paynow_type, v_paynow_value
  from public.kitchens k
  where k.id = new.kitchen_id;
  v_kitchen := coalesce(v_kitchen, 'The kitchen');

  if tg_op = 'INSERT' then
    perform public.create_customer_notification(
      new.customer_id, new.id, 'order_placed', 'Order sent',
      v_kitchen || ' has received your order. Waiting for them to accept.'
    );
    return new;
  end if;

  if new.order_status is distinct from old.order_status then
    if new.order_status = 'accepted' then
      if new.fulfilment = 'pickup' then
        v_pay_hint := ' Collect it from the shop and pay when you pick it up.';
      elsif new.payment_status <> 'paid' then
        v_pay_hint := case
          when v_paynow_value is null then ' Please pay the cook via PayNow.'
          when v_paynow_type = 'mobile' then ' Pay via PayNow to +65 ' || v_paynow_value || '.'
          else ' Pay via PayNow to UEN ' || v_paynow_value || '.'
        end;
      end if;
      perform public.create_customer_notification(
        new.customer_id, new.id, 'order_accepted', 'Order accepted',
        v_kitchen || ' accepted your order.' || v_pay_hint
      );
    elsif new.order_status = 'rejected' then
      perform public.create_customer_notification(
        new.customer_id, new.id, 'order_rejected', 'Order rejected',
        v_kitchen || ' couldn''t take your order. Try another kitchen.'
      );
    elsif new.order_status = 'cancelled' then
      perform public.create_customer_notification(
        new.customer_id, new.id, 'order_cancelled', 'Order cancelled',
        case
          when new.cancel_reason = 'not_paid_in_time'
            then 'Your order from ' || v_kitchen || ' was cancelled because your payment wasn''t received in time.'
          when new.cancel_reason = 'pickup_not_collected'
            then 'Your order from ' || v_kitchen || ' was cancelled because it wasn''t collected.'
          else 'Your order from ' || v_kitchen || ' was cancelled.'
        end
      );
    end if;
  end if;

  if new.payment_status is distinct from old.payment_status and new.payment_status = 'paid' then
    perform public.create_customer_notification(
      new.customer_id, new.id, 'payment_received', 'Payment received',
      v_kitchen || ' confirmed your payment. Thank you!'
    );
  end if;

  if new.preparation_status is distinct from old.preparation_status and new.preparation_status = 'ready' then
    perform public.create_customer_notification(
      new.customer_id, new.id, 'order_ready',
      case when new.fulfilment = 'pickup' then 'Ready for pickup' else 'Food is ready' end,
      case when new.fulfilment = 'pickup'
        then v_kitchen || ' has finished preparing your food. You can collect it now.'
        else v_kitchen || ' has finished preparing your food. Looking for a rider.'
      end
    );
  end if;

  return new;
end;
$function$;

CREATE OR REPLACE FUNCTION public.notify_on_order_change()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  r record;
begin
  begin
    if tg_op = 'INSERT' then
      perform public.notify_user(
        new.kitchen_id, 'orders', 'order_placed', 'New order',
        'Order #' || public.short_id(new.id) || ' · $' || to_char(new.subtotal, 'FM999990.00')
          || case when new.fulfilment = 'pickup' then ' · Self collect' else '' end,
        '/', new.id
      );

    elsif new.order_status = 'cancelled' and old.order_status is distinct from 'cancelled' then
      -- (only reached on UPDATE: the INSERT branch above already matched)
      perform public.notify_user(
        new.kitchen_id, 'orders', 'order_cancelled', 'Order cancelled',
        case
          when new.cancel_reason = 'not_paid_in_time'
            then 'Order #' || public.short_id(new.id) || ' was cancelled: the customer didn''t pay in time.'
          when new.cancel_reason = 'pickup_not_collected'
            then 'Order #' || public.short_id(new.id) || ' was cancelled: the customer didn''t collect it.'
          else 'Order #' || public.short_id(new.id) || ' was cancelled by the customer.'
        end,
        '/', new.id
      );
      -- A rider already on the way needs to know the food is no longer needed.
      for r in
        select id, rider_id from public.delivery_requests
        where order_id = new.id and status in ('accepted', 'release_requested') and rider_id is not null
      loop
        perform public.notify_user(
          r.rider_id, 'deliveries', 'delivery_cancelled', 'Delivery cancelled',
          'Order #' || public.short_id(new.id) || ' was cancelled — no need to collect it.',
          '/', r.id
        );
      end loop;
    end if;
  exception when others then
    raise warning 'notify_on_order_change failed: %', sqlerrm;
  end;
  return new;
end;
$function$;

create or replace function public.get_pickup_address(p_order_id uuid)
returns table (business_address text, postal_code text)
language sql
stable
security definer
set search_path = ''
as $function$
  select ka.business_address, ka.postal_code
  from public.orders o
  join public.kitchen_addresses ka on ka.kitchen_id = o.kitchen_id
  where o.id = p_order_id
    and o.customer_id = auth.uid()
    and o.fulfilment = 'pickup'
    and o.order_status = 'accepted';
$function$;

revoke all on function public.get_pickup_address(uuid) from public, anon;
grant execute on function public.get_pickup_address(uuid) to authenticated;

commit;

-- Result check: should show the two new columns and the new function.
select
  (select count(*) from information_schema.columns where table_schema='public' and table_name='orders' and column_name in ('fulfilment','collected_at')) as new_columns_expected_2,
  (select count(*) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname='get_pickup_address') as address_function_expected_1;
