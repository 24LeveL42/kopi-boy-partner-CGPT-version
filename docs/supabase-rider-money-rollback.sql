-- Kopi Boy: UNDO for supabase-rider-money.sql. Only run this if we decide to remove the feature.
-- It removes the guard, the two functions and the three columns (so any extras and messages
-- already saved are deleted). Deliveries themselves, orders and payments are not affected.
-- The Partner app keeps working after this: the extra panel hides itself and Request rider
-- works as before. Riders see "Amounts couldn't be loaded" on job cards until the app is rolled back too.

drop trigger if exists guard_delivery_extra on public.delivery_requests;
drop function if exists public.guard_delivery_extra();
drop function if exists public.set_delivery_extra(uuid, integer, text);
drop function if exists public.get_delivery_job_money(uuid[]);
alter table public.delivery_requests drop column if exists merchant_extra_cents;
alter table public.delivery_requests drop column if exists merchant_note;
alter table public.delivery_requests drop column if exists merchant_realert_count;
