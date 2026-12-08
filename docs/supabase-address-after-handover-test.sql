-- Kopi Boy: test for the rider address (STEP 1b). Run AFTER supabase-address-after-handover.sql.
-- It changes nothing permanently: it ends with an intentional error "TEST OK, rolled back".
-- A red error box with "TEST OK, rolled back" means everything passed. Any other error text = send it to me.

do $test$
declare
  r record;
  o record;
  v_rider uuid;
  g record;
  n integer;
begin
  select d.id, d.rider_id, d.order_id into r
  from public.delivery_requests d
  join public.orders ord on ord.id = d.order_id
  where d.rider_id is not null and ord.customer_postal_code is not null
  order by d.created_at desc
  limit 1;
  if not found then
    raise exception 'No delivery request with a rider and a postal code found to test with.';
  end if;
  v_rider := r.rider_id;
  select customer_postal_code, delivery_address_line, delivery_unit into o from public.orders where id = r.order_id;

  -- Accepted, NOT handed over (set as admin: no signed-in user).
  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claims', '', true);
  update public.delivery_requests
  set status = 'accepted', completed_at = null, picked_up_at = null, handed_over_at = null, handed_over_by = null
  where id = r.id;

  -- TEST 1: the assigned rider, before the handover, sees the sector only.
  perform set_config('request.jwt.claim.sub', v_rider::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_rider, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  select * into g from public.get_delivery_order_details(array[r.id]);
  execute 'reset role';
  if not found then raise exception 'FAIL 1: the assigned rider got no row at all.'; end if;
  if g.customer_postal_sector is null then raise exception 'FAIL 1: the postal sector is missing.'; end if;
  if g.customer_postal_code is not null or g.delivery_address_line is not null or g.delivery_unit is not null then
    raise exception 'FAIL 1: the address was shown before the handover.';
  end if;

  -- TEST 2: after the handover (as admin), the assigned rider sees the full address.
  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claims', '', true);
  update public.delivery_requests set handed_over_at = now(), picked_up_at = now() where id = r.id;
  perform set_config('request.jwt.claim.sub', v_rider::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_rider, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  select * into g from public.get_delivery_order_details(array[r.id]);
  execute 'reset role';
  if g.customer_postal_code is distinct from o.customer_postal_code then
    raise exception 'FAIL 2: the postal code is not shown after the handover.';
  end if;
  if g.delivery_address_line is distinct from o.delivery_address_line then
    raise exception 'FAIL 2: the address line is not shown after the handover.';
  end if;

  -- TEST 3: someone else (not the assigned rider) gets nothing for an accepted job.
  perform set_config('request.jwt.claim.sub', gen_random_uuid()::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', gen_random_uuid(), 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  select count(*) into n from public.get_delivery_order_details(array[r.id]);
  execute 'reset role';
  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claims', '', true);
  if n <> 0 then raise exception 'FAIL 3: a different user got the delivery details.'; end if;

  -- TEST 4: once completed, the assigned rider no longer gets anything.
  update public.delivery_requests set status = 'completed', completed_at = now() where id = r.id;
  perform set_config('request.jwt.claim.sub', v_rider::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_rider, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  select count(*) into n from public.get_delivery_order_details(array[r.id]);
  execute 'reset role';
  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claims', '', true);
  if n <> 0 then raise exception 'FAIL 4: details were still shown after the delivery was completed.'; end if;

  raise exception 'TEST OK, rolled back';
end
$test$;
