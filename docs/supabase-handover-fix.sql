-- Kopi Boy: small fix for the handover function (run AFTER supabase-handover.sql, then run the test again).
--
-- Why: mark_delivery_handed_over() set its two "permission" settings for the rest of the transaction.
-- Inside one test transaction that left the door open for the next statement. The fix clears both settings
-- as soon as the update is done, so they can never leak into anything that runs afterwards.
--
-- Safe to run: it only replaces that one function, and refuses if the handover is not installed yet.

do $check$
begin
  if not exists (select 1 from pg_proc where pronamespace = 'public'::regnamespace and proname = 'mark_delivery_handed_over') then
    raise exception 'Run supabase-handover.sql first. Nothing was changed.';
  end if;
end
$check$;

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

  -- Close the door again straight away.
  perform set_config('kopiboy.delivery_handover', '', true);
  perform set_config('kopiboy.delivery_pickup', '', true);

  return v_now;
end;
$function$;

revoke all on function public.mark_delivery_handed_over(uuid) from public, anon;
grant execute on function public.mark_delivery_handed_over(uuid) to authenticated;
