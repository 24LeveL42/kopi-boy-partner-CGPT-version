-- Kopi Boy: riders see the destination postal code (and the street name) BEFORE they accept a job.
-- FOR REVIEW FIRST. Do not run until the owner has reviewed it.
--
-- What riders see on an open job card: "090001 · Telok Blangah Crescent", plus the note
-- "You'll see the full address (block, unit and notes) after the shop hands you the food."
-- The owner accepted that a full Singapore postal code points to one building.
-- Never shown before handover: the block number, unit, delivery notes, customer name or phone.
--
-- What this does (adds only; it changes no existing column, policy or function):
--   1. get_delivery_job_destination(ids): the drop-off postal code ONLY, for jobs a rider can already
--      see: an OPEN request (to anyone with the rider role) and the caller's own ACCEPTED request.
--      Anything else (someone else's job, completed, cancelled, release_requested) returns no row.
--      It returns nothing but the request id and the 6-digit postal code (anything that is not
--      exactly 6 digits comes back empty, so no stray text can ever leak). It never reads the address
--      line, unit, notes, phone or name. A NEW function on purpose: the live
--      get_delivery_order_details (address after handover) is not touched.
--   2. postal_code_streets: a small lookup table, postal code -> street name, so the app remembers
--      each OneMap answer instead of asking again. The street comes from OneMap's separate street
--      name field (ROAD_NAME), never from the customer's address line, so it can never hold a block
--      number or a unit. Only the app's server (service role) can read or write it: riders, cooks,
--      customers and signed-out visitors get no access at all.
--
-- Safe to run: it refuses if already installed or if something it needs is missing
-- ("Nothing was changed."). The SQL Editor runs the whole file as one transaction, so a failure
-- part-way changes nothing. Undo with supabase-rider-postal-rollback.sql.
-- Test with supabase-rider-postal-live-test.sql (changes nothing permanently).

do $check$
declare
  v_missing text;
begin
  if exists (select 1 from pg_proc where pronamespace = 'public'::regnamespace and proname = 'get_delivery_job_destination') then
    raise exception 'Already installed (get_delivery_job_destination exists). Nothing was changed.';
  end if;
  if to_regclass('public.postal_code_streets') is not null then
    raise exception 'Already installed (postal_code_streets exists). Nothing was changed.';
  end if;

  select string_agg(need.t || '.' || need.c, ', ') into v_missing
  from (values
    ('delivery_requests', 'status'), ('delivery_requests', 'rider_id'), ('delivery_requests', 'order_id'),
    ('orders', 'customer_postal_code')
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
-- 1. WHAT A RIDER SEES ABOUT THE DESTINATION BEFORE HANDOVER: THE POSTAL CODE
-- Same "who may see" rule as get_delivery_order_details and get_delivery_job_money.
-- ----------------------------------------------------------------------------
create or replace function public.get_delivery_job_destination(p_delivery_request_ids uuid[])
returns table (
  delivery_request_id uuid,
  customer_postal_code text
)
language sql
stable
security definer
set search_path = public
as $$
  select
    d.id,
    case when btrim(o.customer_postal_code::text) ~ '^[0-9]{6}$' then btrim(o.customer_postal_code::text) end
  from public.delivery_requests d
  join public.orders o on o.id = d.order_id
  cross join lateral (
    select coalesce(d.rider_id = auth.uid() and d.status = 'accepted', false) as mine
  ) a
  where d.id = any(p_delivery_request_ids)
    and (a.mine or (d.status = 'open' and public.user_has_role('rider')));
$$;

revoke all on function public.get_delivery_job_destination(uuid[]) from public, anon, authenticated;
grant execute on function public.get_delivery_job_destination(uuid[]) to authenticated;

-- ----------------------------------------------------------------------------
-- 2. REMEMBERED STREET NAMES (postal code -> OneMap street name)
-- Public map data, not customer data: it says which street a postal code is on, nothing about
-- who ordered. Server-only all the same, so nobody can plant a wrong street name.
-- ----------------------------------------------------------------------------
create table public.postal_code_streets (
  postal_code text primary key check (postal_code ~ '^[0-9]{6}$'),
  street text not null check (char_length(btrim(street)) between 1 and 100),
  looked_up_at timestamptz not null default now()
);

alter table public.postal_code_streets enable row level security;
-- No policies: with RLS on and no policy, anon and authenticated could not read a row anyway.
-- The revoke removes even the table privileges Supabase grants by default.
revoke all on public.postal_code_streets from public, anon, authenticated;
grant select, insert, update on public.postal_code_streets to service_role;
