-- Kopi Boy: riders see the money, the shop adds an "Extra for the rider" and a message to riders.
-- FOR REVIEW FIRST. Do not run until the owner has reviewed it.
--
-- Business rules (unchanged): the customer pays the shop. The SHOP pays the rider the delivery fee,
-- plus any extra the shop chooses. Kopi Boy never holds money. The extra is NEVER added to what the
-- customer pays: nothing here touches public.orders.
--
-- What this does (adds only; it changes no existing column, policy or function):
--   1. Three new columns on delivery_requests:
--        merchant_extra_cents   the extra the shop pays the rider, in cents (0 to 5000 = S$0 to S$50)
--        merchant_note          the shop's message to riders (up to 200 characters, optional)
--        merchant_realert_count how many times riders were alerted again after a raise (0 to 3)
--   2. A guard trigger: after the request is created, only set_delivery_extra() below (or an admin)
--      can change those columns. Riders and customers cannot. Same style as the handover guard
--      (a setting that lives only inside one transaction).
--   3. set_delivery_extra(p_request, p_extra_cents, p_note): only the shop that owns the request,
--      only while no rider has accepted it. The extra can only go UP (riders were already alerted
--      with the old amount, so nobody sees a number that later shrinks). Each raise alerts on-duty
--      riders once more, at most 3 times per job.
--   4. get_delivery_job_money(ids): what a rider may see about the money, for jobs they can already
--      see (open jobs, and their own accepted job). It returns amounts, the extra, the message, the
--      item count, the distance and the ready time. It never returns an address or a phone number.
--
-- The shop sets the first extra and message when it creates the request (the normal insert, which
-- only the shop that owns the order may do), so the message works before any rider is assigned.
--
-- Safe to run: it refuses if already installed or if something it needs is missing
-- ("Nothing was changed."). The SQL Editor runs the whole file as one transaction, so a failure
-- part-way changes nothing. Undo with supabase-rider-money-rollback.sql.
-- Test with supabase-rider-money-live-test.sql (changes nothing permanently).

do $check$
declare
  v_missing text;
begin
  if exists (select 1 from information_schema.columns
             where table_schema = 'public' and table_name = 'delivery_requests' and column_name = 'merchant_extra_cents') then
    raise exception 'Already installed (merchant_extra_cents exists). Nothing was changed.';
  end if;
  if exists (select 1 from pg_proc where pronamespace = 'public'::regnamespace
             and proname in ('set_delivery_extra', 'get_delivery_job_money', 'guard_delivery_extra')) then
    raise exception 'Already installed (a rider money function exists). Nothing was changed.';
  end if;

  select string_agg(need.t || '.' || need.c, ', ') into v_missing
  from (values
    ('delivery_requests', 'status'), ('delivery_requests', 'rider_id'), ('delivery_requests', 'kitchen_id'),
    ('orders', 'subtotal'), ('orders', 'food_total'), ('orders', 'discount_total'),
    ('orders', 'delivery_fee_estimate'), ('orders', 'delivery_distance_km'), ('orders', 'ready_at'),
    ('order_items', 'quantity'), ('kitchens', 'business_name'), ('kitchens', 'postal_sector'),
    ('notifications', 'ref_id'), ('notification_preferences', 'on_duty')
  ) as need(t, c)
  where not exists (select 1 from information_schema.columns
                    where table_schema = 'public' and table_name = need.t and column_name = need.c);
  if v_missing is not null then
    raise exception 'Missing column(s): %. Nothing was changed.', v_missing;
  end if;

  if not exists (select 1 from pg_proc where pronamespace = 'public'::regnamespace and proname = 'user_has_role') then
    raise exception 'public.user_has_role is missing. Nothing was changed.';
  end if;
end
$check$;

-- ----------------------------------------------------------------------------
-- 1. THE COLUMNS
-- ----------------------------------------------------------------------------
alter table public.delivery_requests
  add column merchant_extra_cents integer not null default 0
    constraint delivery_requests_merchant_extra_cents_check check (merchant_extra_cents between 0 and 5000),
  add column merchant_note text
    constraint delivery_requests_merchant_note_check check (char_length(merchant_note) <= 200),
  add column merchant_realert_count integer not null default 0
    constraint delivery_requests_merchant_realert_count_check check (merchant_realert_count between 0 and 3);

-- Reading: everyone who can already read a request row (the shop, riders for open / own jobs, admins)
-- can read these too. Harmless if the table-level select grant already covers them.
grant select (merchant_extra_cents, merchant_note, merchant_realert_count) on public.delivery_requests to authenticated;
-- Creating: the shop's own insert may set the first extra and message.
grant insert (merchant_extra_cents, merchant_note) on public.delivery_requests to authenticated;
-- Changing: no direct update. NOTE in plain words: delivery_requests has a table-wide update grant
-- (schema section 18), and Postgres cannot take single columns out of a table-wide grant, so this
-- revoke on its own does nothing. The guard trigger below is the real lock.
revoke update (merchant_extra_cents, merchant_note, merchant_realert_count) on public.delivery_requests from anon, authenticated;

-- ----------------------------------------------------------------------------
-- 2. THE GUARD
-- ----------------------------------------------------------------------------
create or replace function public.guard_delivery_extra()
returns trigger
language plpgsql
set search_path to 'public'
as $function$
begin
  if tg_op = 'INSERT' then
    -- An empty message is no message.
    new.merchant_note := nullif(btrim(new.merchant_note), '');
    -- Only the database counts re-alerts.
    if auth.uid() is not null and not public.user_has_role('admin') then
      new.merchant_realert_count := 0;
    end if;
    return new;
  end if;

  -- Admins and the service role (no signed-in user) may do anything.
  if auth.uid() is null or public.user_has_role('admin') then
    return new;
  end if;

  if (new.merchant_extra_cents is distinct from old.merchant_extra_cents
      or new.merchant_note is distinct from old.merchant_note
      or new.merchant_realert_count is distinct from old.merchant_realert_count)
     and coalesce(current_setting('kopiboy.delivery_extra', true), '') <> new.id::text then
    raise exception 'Only the shop can change the extra and message, and only before a rider accepts.' using errcode = '42501';
  end if;

  return new;
end;
$function$;

revoke all on function public.guard_delivery_extra() from public, anon, authenticated;

create trigger guard_delivery_extra
  before insert or update on public.delivery_requests
  for each row execute function public.guard_delivery_extra();

-- ----------------------------------------------------------------------------
-- 3. THE SHOP CHANGES THE EXTRA / MESSAGE (only before a rider accepts)
-- p_extra_cents null = keep the current extra. p_note replaces the message (null or blank clears it).
-- Returns { extra_cents, note, realerted, realerts_left }.
-- ----------------------------------------------------------------------------
create or replace function public.set_delivery_extra(p_request uuid, p_extra_cents integer, p_note text)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  d record;
  k record;
  v_extra integer;
  v_note text := nullif(btrim(p_note), '');
  v_realert boolean := false;
begin
  if auth.uid() is null then
    raise exception 'Please sign in.' using errcode = '42501';
  end if;

  select id, kitchen_id, rider_id, status, merchant_extra_cents, merchant_realert_count into d
  from public.delivery_requests
  where id = p_request
  for update;

  -- Only the shop that owns this delivery request (kitchens.id = the cook's user id).
  if not found or d.kitchen_id is distinct from auth.uid() then
    raise exception 'This delivery was not found.' using errcode = '42501';
  end if;

  if d.status = 'cancelled' or (d.status <> 'open' and d.rider_id is null) then
    raise exception 'This delivery is no longer open.' using errcode = 'P0001';
  end if;
  if d.status <> 'open' or d.rider_id is not null then
    raise exception 'A rider has already accepted this delivery. The extra and message are locked.' using errcode = 'P0001';
  end if;

  v_extra := coalesce(p_extra_cents, d.merchant_extra_cents);
  if v_extra < 0 or v_extra > 5000 then
    raise exception 'The extra must be between S$0 and S$50.' using errcode = '22023';
  end if;
  if v_extra < d.merchant_extra_cents then
    raise exception 'Riders have already been told about this extra. It can only go up.' using errcode = '22023';
  end if;
  if char_length(v_note) > 200 then
    raise exception 'The message to riders can be at most 200 characters.' using errcode = '22023';
  end if;

  v_realert := v_extra > d.merchant_extra_cents and d.merchant_realert_count < 3;

  perform set_config('kopiboy.delivery_extra', p_request::text, true);
  update public.delivery_requests
  set merchant_extra_cents = v_extra,
      merchant_note = v_note,
      merchant_realert_count = merchant_realert_count + case when v_realert then 1 else 0 end
  where id = p_request;
  -- Close the door again straight away (same lesson as supabase-handover-fix.sql).
  perform set_config('kopiboy.delivery_extra', '', true);

  -- Alert on-duty riders once for this raise: the same riders, the same way, as the
  -- "New delivery request" broadcast in notify_on_delivery_change (supabase-notifications.sql).
  if v_realert then
    select business_name, postal_sector into k from public.kitchens where id = d.kitchen_id;
    insert into public.notifications (user_id, category, type, title, body, url, ref_id)
    select p.id, 'deliveries', 'delivery_extra_raised', 'Extra added for a delivery',
           coalesce(k.business_name, 'A kitchen') || coalesce(' · Postal sector ' || k.postal_sector, '')
             || ' · Extra now S$' || to_char(v_extra / 100.0, 'FM990.00'),
           '/', p_request
    from public.profiles p
    left join public.notification_preferences np on np.user_id = p.id
    where p.role = 'rider'
      and p.is_active
      and coalesce(np.deliveries, true)
      and coalesce(np.on_duty, true);
  end if;

  return jsonb_build_object(
    'extra_cents', v_extra,
    'note', v_note,
    'realerted', v_realert,
    'realerts_left', 3 - (d.merchant_realert_count + case when v_realert then 1 else 0 end)
  );
end;
$function$;

revoke all on function public.set_delivery_extra(uuid, integer, text) from public, anon, authenticated;
grant execute on function public.set_delivery_extra(uuid, integer, text) to authenticated;

-- ----------------------------------------------------------------------------
-- 4. WHAT A RIDER SEES ABOUT THE MONEY
-- Same "who may see" rule as get_delivery_order_details (supabase-order-delivery-details.sql):
-- an OPEN request to anyone with the rider role, and the caller's own ACCEPTED request.
-- Anything else returns no row. No address, postal code or phone number is returned here:
-- the drop-off still comes only from get_delivery_order_details, exactly as today.
-- A NEW function on purpose, so the live get_delivery_order_details is not touched.
-- ----------------------------------------------------------------------------
create or replace function public.get_delivery_job_money(p_delivery_request_ids uuid[])
returns table (
  delivery_request_id uuid,
  food_subtotal numeric,
  discount_total numeric,
  food_total numeric,
  delivery_fee numeric,
  order_total numeric,
  merchant_extra_cents integer,
  rider_earns numeric,
  merchant_note text,
  item_count integer,
  distance_km numeric,
  ready_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  select
    d.id,
    o.subtotal::numeric,
    coalesce(o.discount_total, 0)::numeric,
    coalesce(o.food_total, o.subtotal)::numeric,
    coalesce(o.delivery_fee_estimate, 0)::numeric,
    round(coalesce(o.food_total, o.subtotal)::numeric + coalesce(o.delivery_fee_estimate, 0)::numeric, 2),
    d.merchant_extra_cents,
    round(coalesce(o.delivery_fee_estimate, 0)::numeric + d.merchant_extra_cents / 100.0, 2),
    d.merchant_note,
    (select coalesce(sum(i.quantity), 0)::integer from public.order_items i where i.order_id = o.id),
    o.delivery_distance_km::numeric,
    o.ready_at::timestamptz
  from public.delivery_requests d
  join public.orders o on o.id = d.order_id
  cross join lateral (
    select coalesce(d.rider_id = auth.uid() and d.status = 'accepted', false) as mine
  ) a
  where d.id = any(p_delivery_request_ids)
    and (a.mine or (d.status = 'open' and public.user_has_role('rider')));
$$;

revoke all on function public.get_delivery_job_money(uuid[]) from public, anon, authenticated;
grant execute on function public.get_delivery_job_money(uuid[]) to authenticated;
