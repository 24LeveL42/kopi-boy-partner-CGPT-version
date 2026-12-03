-- Kopi Boy: SELF COLLECT -- fix 1 (run once, AFTER supabase-self-collect.sql)
-- The rollback test found one gap: when the cook cancels a no-show pickup order the
-- order is cancelled, but the reason ("pickup_not_collected") was wiped by
-- orders_payment_timer, so the notices would say "cancelled by the customer".
-- This replaces orders_payment_timer so that one genuine case keeps its reason.
-- Nothing else changes. One transaction; it first checks the live function is
-- exactly the version installed earlier and stops without changes if it is not.

begin;

do $$
declare v text;
begin
  v := md5(replace(pg_get_functiondef('private.orders_payment_timer()'::regprocedure), E'\r', ''));
  if v <> '501ff0f370d823043105dd4323bf9268' then
    raise exception 'private.orders_payment_timer is not the expected version (fingerprint %). Nothing was changed.', v;
  end if;
end
$$;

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
      -- The guard trigger (it runs first) only leaves 'pickup_not_collected' in place for a
      -- genuine cook cancel of an accepted pickup order; everything else is reset here.
      if not (new.cancel_reason is not distinct from 'pickup_not_collected'
              and old.order_status = 'accepted'
              and new.order_status = 'cancelled'
              and old.fulfilment = 'pickup') then
        new.cancel_reason := old.cancel_reason;
      end if;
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

commit;

-- Result check: fingerprint should be 79701d9b1f856b79fa944af514dec90a
select md5(replace(pg_get_functiondef('private.orders_payment_timer()'::regprocedure), E'\r', '')) as orders_payment_timer_now,
       '79701d9b1f856b79fa944af514dec90a' as expected;
