-- Kopi Boy: live test for the rider money feature. Run AFTER supabase-rider-money.sql.
-- It changes nothing permanently: it ends with an intentional error "TEST OK, rolled back", which undoes
-- every change it made (including any rider alerts it created: they are never sent, because the
-- push is only sent after a transaction is saved, and this one never is).
-- A red error box with "TEST OK, rolled back" means everything passed. Any other error text = something
-- failed, send it to me.

do $test$
declare
  r record;
  v_cook uuid;
  v_rider uuid;
  v_other_rider uuid;
  v_ok boolean;
  v_res jsonb;
  v_extra integer;
  v_note text;
  v_count integer;
  v_rows integer;
  v_names text[];
begin
  select id, kitchen_id into r
  from public.delivery_requests
  order by created_at desc
  limit 1;
  if not found then
    raise exception 'No delivery request found to test with.';
  end if;
  v_cook := r.kitchen_id;

  select id into v_rider from public.profiles where role = 'rider' and is_active order by created_at limit 1;
  if v_rider is null then
    raise exception 'No active rider found to test with.';
  end if;
  select id into v_other_rider from public.profiles where role = 'rider' and is_active and id <> v_rider order by created_at limit 1;

  -- Set the row to "open, no rider, no extra" (as admin: no signed-in user).
  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claims', '', true);
  update public.delivery_requests
  set status = 'open', rider_id = null, accepted_at = null, completed_at = null,
      merchant_extra_cents = 0, merchant_note = null, merchant_realert_count = 0
  where id = r.id;

  -- TEST 1: the owning shop adds S$5 and a message before any rider is assigned. Riders are alerted once.
  perform set_config('request.jwt.claim.sub', v_cook::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_cook, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  v_res := public.set_delivery_extra(r.id, 500, '  Please help, urgent  ');
  execute 'reset role';
  select merchant_extra_cents, merchant_note, merchant_realert_count into v_extra, v_note, v_count from public.delivery_requests where id = r.id;
  if v_extra <> 500 then raise exception 'FAIL 1: extra should be 500, got %', v_extra; end if;
  if v_note is distinct from 'Please help, urgent' then raise exception 'FAIL 1: note should be trimmed, got %', v_note; end if;
  if v_count <> 1 or not (v_res->>'realerted')::boolean then raise exception 'FAIL 1: riders should be re-alerted once, count %', v_count; end if;

  -- TEST 2: lowering the extra is refused (riders were already told about S$5).
  perform set_config('request.jwt.claim.sub', v_cook::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_cook, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  v_ok := false;
  begin
    perform public.set_delivery_extra(r.id, 0, null);
    v_ok := true;
  exception when others then null;
  end;
  -- TEST 3: more than S$50 is refused.
  begin
    perform public.set_delivery_extra(r.id, 5001, null);
    v_ok := true;
  exception when others then null;
  end;
  -- TEST 4: a message over 200 characters is refused.
  begin
    perform public.set_delivery_extra(r.id, 500, repeat('x', 201));
    v_ok := true;
  exception when others then null;
  end;
  execute 'reset role';
  if v_ok then raise exception 'FAIL 2-4: a lower extra, an extra over S$50 or a 201-character message was accepted.'; end if;

  -- TEST 5: a rider cannot write the extra directly (not even while accepting).
  perform set_config('request.jwt.claim.sub', v_rider::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_rider, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  begin
    update public.delivery_requests set merchant_extra_cents = 5000, rider_id = v_rider, status = 'accepted' where id = r.id;
  exception when others then null;
  end;
  -- TEST 6: a rider cannot call set_delivery_extra.
  v_ok := false;
  begin
    perform public.set_delivery_extra(r.id, 5000, null);
    v_ok := true;
  exception when others then null;
  end;
  execute 'reset role';
  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claims', '', true);
  select merchant_extra_cents into v_extra from public.delivery_requests where id = r.id;
  if v_extra <> 500 then raise exception 'FAIL 5: a rider changed the extra directly to %', v_extra; end if;
  if v_ok then raise exception 'FAIL 6: a rider was able to call set_delivery_extra.'; end if;

  -- TEST 7: another shop cannot change it.
  perform set_config('request.jwt.claim.sub', gen_random_uuid()::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', gen_random_uuid(), 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  v_ok := false;
  begin
    perform public.set_delivery_extra(r.id, 1000, null);
    v_ok := true;
  exception when others then null;
  end;
  execute 'reset role';
  if v_ok then raise exception 'FAIL 7: a different shop changed the extra.'; end if;

  -- TEST 8: a rider sees the money on the open job, and the function returns no address or phone.
  perform set_config('request.jwt.claim.sub', v_rider::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_rider, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  select count(*) into v_rows from public.get_delivery_job_money(array[r.id]) m where m.merchant_extra_cents = 500 and m.merchant_note = 'Please help, urgent';
  execute 'reset role';
  if v_rows <> 1 then raise exception 'FAIL 8: the rider could not read the money on an open job.'; end if;
  select proargnames into v_names from pg_proc where pronamespace = 'public'::regnamespace and proname = 'get_delivery_job_money';
  if exists (select 1 from unnest(v_names) n where n ilike '%address%' or n ilike '%phone%' or n ilike '%postal%' or n ilike '%unit%') then
    raise exception 'FAIL 8: get_delivery_job_money returns address or phone fields: %', v_names;
  end if;

  -- TEST 9: at most 3 re-alerts per job. Raise three more times: only two more alerts.
  perform set_config('request.jwt.claim.sub', v_cook::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_cook, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  perform public.set_delivery_extra(r.id, 1000, 'Please help, urgent');
  perform public.set_delivery_extra(r.id, 1500, 'Please help, urgent');
  v_res := public.set_delivery_extra(r.id, 2000, 'Please help, urgent');
  execute 'reset role';
  select merchant_realert_count, merchant_extra_cents into v_count, v_extra from public.delivery_requests where id = r.id;
  if v_count <> 3 or v_extra <> 2000 or (v_res->>'realerted')::boolean then
    raise exception 'FAIL 9: expected 3 re-alerts and S$20, got % re-alerts and % cents', v_count, v_extra;
  end if;

  -- TEST 10: once a rider accepts, the shop can no longer change the extra or the message.
  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claims', '', true);
  update public.delivery_requests set status = 'accepted', rider_id = v_rider, accepted_at = now() where id = r.id;
  perform set_config('request.jwt.claim.sub', v_cook::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_cook, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  v_ok := false;
  begin
    perform public.set_delivery_extra(r.id, 2500, 'changed');
    v_ok := true;
  exception when others then null;
  end;
  execute 'reset role';
  if v_ok then raise exception 'FAIL 10: the shop changed the extra after a rider accepted.'; end if;

  -- TEST 11: the accepted rider still sees the (locked) amount; another rider sees nothing.
  perform set_config('request.jwt.claim.sub', v_rider::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_rider, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  select count(*) into v_rows from public.get_delivery_job_money(array[r.id]) m where m.merchant_extra_cents = 2000;
  execute 'reset role';
  if v_rows <> 1 then raise exception 'FAIL 11: the accepted rider could not read the locked extra.'; end if;
  if v_other_rider is not null then
    perform set_config('request.jwt.claim.sub', v_other_rider::text, true);
    perform set_config('request.jwt.claims', json_build_object('sub', v_other_rider, 'role', 'authenticated')::text, true);
    execute 'set local role authenticated';
    select count(*) into v_rows from public.get_delivery_job_money(array[r.id]);
    execute 'reset role';
    if v_rows <> 0 then raise exception 'FAIL 11: another rider could read the money on someone else''s job.'; end if;
  end if;

  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claims', '', true);
  raise exception 'TEST OK, rolled back';
end
$test$;
