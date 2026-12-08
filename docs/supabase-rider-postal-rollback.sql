-- Kopi Boy: undo supabase-rider-postal.sql.
-- Removes the rider destination function and the remembered street names. Nothing else is touched:
-- get_delivery_order_details (the full address after handover) stays exactly as it is.
-- After this, open job cards go back to "Postal sector 09" on their own (the app falls back).

drop function if exists public.get_delivery_job_destination(uuid[]);
drop table if exists public.postal_code_streets;
