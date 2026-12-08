-- Kopi Boy: UNDO for supabase-handover.sql (STEP 1). Only run this if we decide to remove the handover feature.
-- It removes the guard, the function and the two columns. Existing deliveries are not affected.

drop trigger if exists guard_delivery_handover on public.delivery_requests;
drop function if exists public.guard_delivery_handover();
drop function if exists public.mark_delivery_handed_over(uuid);
alter table public.delivery_requests drop column if exists handed_over_at;
alter table public.delivery_requests drop column if exists handed_over_by;
