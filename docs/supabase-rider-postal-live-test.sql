-- Kopi Boy: live test for the rider postal code feature. Run AFTER supabase-rider-postal.sql.
-- It changes nothing permanently: it ends with an intentional error "TEST OK, rolled back", which undoes
-- every change it made (the delivery request it borrows is put back exactly as it was).
-- A red error box with "TEST OK, rolled back" means everything passed. Any other error text = something
-- failed, send it to me. It never prints a postal code, address or name.

do $test$
declare
  r record;
  v_cook uuid;
  v_rider uuid;
  v_other_rider uuid;
  v_customer uuid;
  v_user uuid;
  v_ok boolean;
  v_rows integer;
  v_code text;
  v_names text[];
begin
  select d.id, d.kitchen_id, o.customer_id into r
  from public.delivery_requests d
  join public.orders o on o.id = d.order_id
  order by d.created_at desc
  limit 1;
  if not found then
    raise exception 'No delivery request found to test with.';
  end if;
  v_cook := r.kitchen_id;
  v_customer := r.customer_id;

  select id into v_rider from public.profiles where role = 'rider' and is_active order by created_at limit 1;
  if v_rider is null then
    raise exception 'No active rider found to test with.';
  end if;
  select id into v_other_rider from public.profiles where role = 'rider' and is_active and id <> v_rider order by created_at limit 1;

  -- TEST 1: the function returns only the request id and the postal code.
  select proargnames into v_names from pg_proc where pronamespace = 'public'::regnamespace and proname = 'get_delivery_job_destination';
  if v_names is distinct from array['p_delivery_request_ids', 'delivery_request_id', 'customer_postal_code'] then
    raise exception 'FAIL 1: get_delivery_job_destination returns unexpected fields: %', v_names;
  end if;

  -- Set the row to "open, no rider" (as admin: no signed-in user).
  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claims', '', true);
  update public.delivery_requests
  set status = 'open', rider_id = null, accepted_at = null, completed_at = null
  where id = r.id;

  -- TEST 2: a rider sees the postal code on the open job (6 digits, or empty on an old order without one).
  perform set_config('request.jwt.claim.sub', v_rider::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_rider, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  select count(*), max(x.customer_postal_code) into v_rows, v_code from public.get_delivery_job_destination(array[r.id]) x;
  execute 'reset role';
  if v_rows <> 1 then raise exception 'FAIL 2: the rider could not read the postal code on an open job.'; end if;
  if v_code is not null and v_code !~ '^[0-9]{6}$' then raise exception 'FAIL 2: the postal code is not 6 digits.'; end if;

  -- TEST 3: the customer and the cook (not riders) get nothing from it on an open job.
  foreach v_user in array array[v_customer, v_cook] loop
    perform set_config('request.jwt.claim.sub', v_user::text, true);
    perform set_config('request.jwt.claims', json_build_object('sub', v_user, 'role', 'authenticated')::text, true);
    execute 'set local role authenticated';
    select count(*) into v_rows from public.get_delivery_job_destination(array[r.id]);
    execute 'reset role';
    if v_rows <> 0 then raise exception 'FAIL 3: someone who is not a rider read the postal code on an open job.'; end if;
  end loop;

  -- TEST 4: once accepted, the rider who has it still sees it; another rider sees nothing.
  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claims', '', true);
  update public.delivery_requests set status = 'accepted', rider_id = v_rider, accepted_at = now() where id = r.id;
  perform set_config('request.jwt.claim.sub', v_rider::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_rider, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  select count(*) into v_rows from public.get_delivery_job_destination(array[r.id]);
  execute 'reset role';
  if v_rows <> 1 then raise exception 'FAIL 4: the accepted rider could not read the postal code.'; end if;
  if v_other_rider is not null then
    perform set_config('request.jwt.claim.sub', v_other_rider::text, true);
    perform set_config('request.jwt.claims', json_build_object('sub', v_other_rider, 'role', 'authenticated')::text, true);
    execute 'set local role authenticated';
    select count(*) into v_rows from public.get_delivery_job_destination(array[r.id]);
    execute 'reset role';
    if v_rows <> 0 then raise exception 'FAIL 4: another rider read the postal code on someone else''s job.'; end if;
  end if;

  -- TEST 5: nothing after the job ends.
  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claims', '', true);
  update public.delivery_requests set status = 'completed', completed_at = now() where id = r.id;
  perform set_config('request.jwt.claim.sub', v_rider::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_rider, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  select count(*) into v_rows from public.get_delivery_job_destination(array[r.id]);
  execute 'reset role';
  if v_rows <> 0 then raise exception 'FAIL 5: the rider still read the postal code after the job ended.'; end if;

  -- TEST 6: a signed-in user (rider) cannot read or write the remembered street names.
  perform set_config('request.jwt.claim.sub', v_rider::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_rider, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
  v_ok := false;
  begin
    perform 1 from public.postal_code_streets limit 1;
    v_ok := true;
  exception when others then null;
  end;
  begin
    insert into public.postal_code_streets (postal_code, street) values ('000000', 'Fake Street');
    v_ok := true;
  exception when others then null;
  end;
  execute 'reset role';
  if v_ok then raise exception 'FAIL 6: a signed-in user could read or write postal_code_streets.'; end if;

  -- TEST 7: the app's server (service role) can remember a street, and a bad postal code is refused.
  execute 'set local role service_role';
  insert into public.postal_code_streets (postal_code, street) values ('000000', 'Test Street')
  on conflict (postal_code) do update set street = excluded.street, looked_up_at = now();
  v_ok := false;
  begin
    insert into public.postal_code_streets (postal_code, street) values ('12345', 'Bad Code');
    v_ok := true;
  exception when others then null;
  end;
  execute 'reset role';
  if v_ok then raise exception 'FAIL 7: a postal code that is not 6 digits was accepted.'; end if;

  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claims', '', true);
  raise exception 'TEST OK, rolled back';
end
$test$;
