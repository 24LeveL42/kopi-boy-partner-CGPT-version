-- Kopi Boy: rider drop-off address (STEP 1b). Run AFTER supabase-handover.sql.
--
-- get_delivery_order_details() was in the repo (docs/supabase-order-delivery-details.sql) but was never installed
-- live, so the rider's address box was always empty. This installs it, with one change from the repo version:
-- the full postal code, address line, unit and notes are shown to the assigned rider ONLY AFTER the shop has
-- handed the food over (handed_over_at is set, or the older picked_up_at is set).
-- Before that, an accepted rider only sees the postal sector, like an open job.
--
-- Safe to run: it refuses if the function already exists or something it needs is missing ("Nothing was changed").
-- Undo with the one line at the bottom of this file.

do $check$
declare
  v_missing text;
begin
  if exists (select 1 from pg_proc where pronamespace = 'public'::regnamespace and proname = 'get_delivery_order_details') then
    raise exception 'get_delivery_order_details already exists. Nothing was changed.';
  end if;
  if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'delivery_requests' and column_name = 'handed_over_at') then
    raise exception 'Run supabase-handover.sql first (handed_over_at is missing). Nothing was changed.';
  end if;
  select string_agg(c, ', ') into v_missing
  from unnest(array['customer_postal_code','delivery_type','scheduled_for','delivery_address_line','delivery_unit','delivery_notes']) c
  where not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'orders' and column_name = c);
  if v_missing is not null then
    raise exception 'orders is missing columns: %. Nothing was changed.', v_missing;
  end if;
end
$check$;

create or replace function public.get_delivery_order_details(p_delivery_request_ids uuid[])
returns table (
  delivery_request_id uuid,
  delivery_type text,
  scheduled_for timestamptz,
  customer_postal_sector text,
  customer_postal_code text,
  delivery_address_line text,
  delivery_unit text,
  delivery_notes text
)
language sql
stable
security definer
set search_path = public
as $$
  select
    d.id,
    o.delivery_type::text,
    o.scheduled_for::timestamptz,
    left(o.customer_postal_code::text, 2),
    case when a.unlocked then o.customer_postal_code::text end,
    case when a.unlocked then o.delivery_address_line end,
    case when a.unlocked then o.delivery_unit end,
    case when a.unlocked then o.delivery_notes end
  from public.delivery_requests d
  join public.orders o on o.id = d.order_id
  cross join lateral (
    select
      coalesce(d.rider_id = auth.uid() and d.status = 'accepted', false) as mine,
      coalesce(
        d.rider_id = auth.uid()
        and d.status = 'accepted'
        and (d.handed_over_at is not null or d.picked_up_at is not null),
        false
      ) as unlocked
  ) a
  where d.id = any(p_delivery_request_ids)
    and (a.mine or (d.status = 'open' and public.user_has_role('rider')));
$$;

revoke all on function public.get_delivery_order_details(uuid[]) from public, anon, authenticated;
grant execute on function public.get_delivery_order_details(uuid[]) to authenticated;

-- UNDO (only if we decide to remove it):
-- drop function if exists public.get_delivery_order_details(uuid[]);
