-- Kopi Boy: test for the handover (STEP 1). Run AFTER supabase-handover.sql.
-- It changes nothing permanently: it ends with an intentional error "TEST OK, rolled back".
-- A red error box with "TEST OK, rolled back" means everything passed. Any other error text = something failed, send it to me.

do $test$
declare
  r record;
  v_rider uuid;
  v_cook uuid;
  v_ok boolean;
  v_at timestamptz;
  v_pick timestamptz;
begin
  select id, kitchen_id, rider_id into r
  from public.delivery_requests
  where rider_id is not null
  order by created_at desc
  limit 1;
  if not found then
    raise exception 'No delivery request with a rider found to test with.';
  end if;
  v_cook := r.kitchen_id;
  v_rider := r.rider_id;

  -- Set the row to "accepted, not handed over" (as admin: no signed-in user).
  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claims', '', true);
  update public.delivery_requests
  set status = 'accepted', completed_at = null, picked_up_at = null, handed_over_at = null, handed_over_by = null
  where id = r.id;

  -- TEST 1: the rider cannot confirm the handover.
  perform set_config('request.jwt.claim.sub', v_rider::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_rider, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  v_ok := false;
  begin
    perform public.mark_delivery_handed_over(r.id);
    v_ok := true;
  exception when others then
    null;
  end;
  execute 'reset role';
  if v_ok then raise exception 'FAIL 1: a rider was able to confirm the handover.'; end if;

  -- TEST 2: another shop cannot confirm it either.
  perform set_config('request.jwt.claim.sub', gen_random_uuid()::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', gen_random_uuid(), 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  v_ok := false;
  begin
    perform public.mark_delivery_handed_over(r.id);
    v_ok := true;
  exception when others then
    null;
  end;
  execute 'reset role';
  if v_ok then raise exception 'FAIL 2: a different shop was able to confirm the handover.'; end if;

  -- TEST 3: the rider cannot write handed_over_at directly.
  perform set_config('request.jwt.claim.sub', v_rider::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_rider, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  v_ok := false;
  begin
    update public.delivery_requests set handed_over_at = now() where id = r.id;
    v_ok := true;
  exception when others then
    null;
  end;
  execute 'reset role';
  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claims', '', true);
  select handed_over_at into v_at from public.delivery_requests where id = r.id;
  if v_at is not null then raise exception 'FAIL 3: a rider wrote handed_over_at directly.'; end if;

  -- TEST 4: the owning shop can confirm the handover. It sets handed_over_at AND picked_up_at.
  perform set_config('request.jwt.claim.sub', v_cook::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_cook, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  perform public.mark_delivery_handed_over(r.id);
  execute 'reset role';
  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claims', '', true);
  select handed_over_at, picked_up_at into v_at, v_pick from public.delivery_requests where id = r.id;
  if v_at is null then raise exception 'FAIL 4: handed_over_at was not set.'; end if;
  if v_pick is null then raise exception 'FAIL 4: picked_up_at was not set.'; end if;

  -- TEST 5: confirming twice is refused.
  perform set_config('request.jwt.claim.sub', v_cook::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_cook, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  v_ok := false;
  begin
    perform public.mark_delivery_handed_over(r.id);
    v_ok := true;
  exception when others then
    null;
  end;
  execute 'reset role';
  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claims', '', true);
  if v_ok then raise exception 'FAIL 5: a second confirmation was accepted.'; end if;

  -- TEST 6: the rider cannot clear it directly.
  perform set_config('request.jwt.claim.sub', v_rider::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_rider, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  begin
    update public.delivery_requests set handed_over_at = null where id = r.id;
  exception when others then
    null;
  end;
  execute 'reset role';
  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claims', '', true);
  select handed_over_at into v_at from public.delivery_requests where id = r.id;
  if v_at is null then raise exception 'FAIL 6: a rider cleared handed_over_at directly.'; end if;

  -- TEST 7: when the job goes back to "open" (released), the handover is cleared, and the shop cannot confirm an open job.
  update public.delivery_requests set status = 'open', rider_id = null where id = r.id;
  select handed_over_at, picked_up_at into v_at, v_pick from public.delivery_requests where id = r.id;
  if v_at is not null or v_pick is not null then raise exception 'FAIL 7: re-opening did not clear the handover.'; end if;
  perform set_config('request.jwt.claim.sub', v_cook::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_cook, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  v_ok := false;
  begin
    perform public.mark_delivery_handed_over(r.id);
    v_ok := true;
  exception when others then
    null;
  end;
  execute 'reset role';
  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claims', '', true);
  if v_ok then raise exception 'FAIL 7: the shop confirmed a handover with no rider.'; end if;

  raise exception 'TEST OK, rolled back';
end
$test$;
