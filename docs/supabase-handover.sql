-- Kopi Boy: shop confirms the handover to the rider (STEP 1: adds only, changes nothing that exists)
--
-- What this does:
--   1. Adds two columns to delivery_requests: handed_over_at, handed_over_by.
--   2. Adds a guard so ONLY the new function below can set them (riders and cooks cannot write them directly).
--   3. Adds mark_delivery_handed_over(request_id): only the shop that owns the delivery request can call it,
--      only when a rider has accepted it. It records the handover AND sets picked_up_at (so the existing
--      customer notifications and the rider's "Mark delivered" keep working).
--
-- The rider's own "I've collected the food" button keeps working after this step. It is turned off in STEP 2,
-- after the Partner app has shipped the new screens.
--
-- Safe to run: it refuses if already installed ("Nothing was changed"). Undo with supabase-handover-rollback.sql.

do $check$
begin
  if exists (select 1 from pg_proc where pronamespace = 'public'::regnamespace and proname = 'mark_delivery_handed_over') then
    raise exception 'Already installed. Nothing was changed.';
  end if;
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'delivery_requests' and column_name = 'handed_over_at') then
    raise exception 'Column handed_over_at already exists. Nothing was changed.';
  end if;
  if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'delivery_requests' and column_name = 'picked_up_at') then
    raise exception 'delivery_requests.picked_up_at is missing. Nothing was changed.';
  end if;
  if not exists (select 1 from pg_proc where pronamespace = 'public'::regnamespace and proname = 'guard_delivery_pickup') then
    raise exception 'guard_delivery_pickup is missing. Nothing was changed.';
  end if;
end
$check$;

alter table public.delivery_requests
  add column handed_over_at timestamptz,
  add column handed_over_by uuid;

grant select (handed_over_at) on public.delivery_requests to authenticated;

create or replace function public.guard_delivery_handover()
returns trigger
language plpgsql
set search_path to 'public'
as $function$
begin
  -- A job that goes back to "open" (released, or the cook asked for a new rider) loses its handover.
  if tg_op = 'UPDATE' and new.status = 'open' and old.status is distinct from 'open' then
    new.handed_over_at := null;
    new.handed_over_by := null;
    return new;
  end if;

  -- Admins and the service role (no signed-in user) may do anything.
  if auth.uid() is null or public.user_has_role('admin') then
    return new;
  end if;

  if tg_op = 'INSERT' then
    new.handed_over_at := null;
    new.handed_over_by := null;
    return new;
  end if;

  if (new.handed_over_at is distinct from old.handed_over_at
      or new.handed_over_by is distinct from old.handed_over_by)
     and coalesce(current_setting('kopiboy.delivery_handover', true), '') <> new.id::text then
    raise exception 'Only the shop can confirm the handover to the rider.' using errcode = '42501';
  end if;

  return new;
end;
$function$;

create trigger guard_delivery_handover
  before insert or update on public.delivery_requests
  for each row execute function public.guard_delivery_handover();

create or replace function public.mark_delivery_handed_over(p_request_id uuid)
returns timestamptz
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  d record;
  v_order_status text;
  v_now timestamptz := now();
begin
  if auth.uid() is null then
    raise exception 'Please sign in.' using errcode = '42501';
  end if;

  select id, order_id, kitchen_id, rider_id, status, handed_over_at into d
  from public.delivery_requests
  where id = p_request_id
  for update;

  -- Only the shop that owns this delivery request (kitchens.id = the cook's user id).
  if not found or d.kitchen_id is distinct from auth.uid() then
    raise exception 'This delivery was not found.' using errcode = '42501';
  end if;

  if d.status <> 'accepted' or d.rider_id is null then
    raise exception 'A rider has not accepted this delivery yet.' using errcode = 'P0002';
  end if;

  select o.order_status into v_order_status from public.orders o where o.id = d.order_id;
  if v_order_status in ('cancelled', 'rejected') then
    raise exception 'This order was cancelled.' using errcode = '42501';
  end if;

  if d.handed_over_at is not null then
    raise exception 'You have already handed this order to the rider.' using errcode = '23505';
  end if;

  perform set_config('kopiboy.delivery_handover', p_request_id::text, true);
  perform set_config('kopiboy.delivery_pickup', p_request_id::text, true);

  update public.delivery_requests
  set handed_over_at = v_now,
      handed_over_by = auth.uid(),
      picked_up_at = coalesce(picked_up_at, v_now)
  where id = p_request_id;

  return v_now;
end;
$function$;

revoke all on function public.mark_delivery_handed_over(uuid) from public, anon;
grant execute on function public.mark_delivery_handed_over(uuid) to authenticated;
