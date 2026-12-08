import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

/**
 * docs/supabase-rider-postal.sql (+ its rollback and live test), run for real
 * (PGlite) on top of the real profiles table and user_has_role (schema
 * section 1) and the real delivery_requests table with its RLS policies
 * (schema sections 18 and 21). orders / kitchens are cut down to the columns used.
 * Also checks that the live get_delivery_order_details (address after
 * handover, docs/supabase-address-after-handover.sql) is left exactly as it was.
 */

const docs = (name: string) => readFileSync(new URL(`../../docs/${name}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const SQL = docs("supabase-rider-postal.sql");
const ROLLBACK = docs("supabase-rider-postal-rollback.sql");
const LIVE_TEST = docs("supabase-rider-postal-live-test.sql");
const SCHEMA_SQL = docs("supabase-schema.sql");
const HANDOVER_ADDRESS_SQL = docs("supabase-address-after-handover.sql");

function between(text: string, start: string, end: string): string {
  const a = text.indexOf(start);
  const b = text.indexOf(end, a + start.length);
  if (a < 0 || b < 0) throw new Error(`section not found: ${start}`);
  return text.slice(a, b);
}

const RULE = "-- ----------------------------------------------------------------------------\n";
const PROFILES = between(SCHEMA_SQL, "create table if not exists public.profiles (", RULE + "-- 2. COOK APPLICATIONS");
const DELIVERY_REQUESTS = between(SCHEMA_SQL, "create table if not exists public.delivery_requests (", "-- KOPI BOY 2.0 — Kitchen geolocation");
const RELEASE_STATUS = between(SCHEMA_SQL, "alter table public.delivery_requests drop constraint if exists delivery_requests_status_check;", "\n\n\n");
// The live drop-off function, without its "refuse if it already exists" check.
const ORDER_DETAILS_FN = between(HANDOVER_ADDRESS_SQL, "create or replace function public.get_delivery_order_details", "-- UNDO");

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const COOK = id(1);
const RIDER = id(3);
const RIDER_2 = id(4);
const CUSTOMER = id(5);
const ORDER = id(10);
const REQUEST = id(20);
const USERS = [COOK, RIDER, RIDER_2, CUSTOMER];

async function base(): Promise<PGlite> {
  const pg = new PGlite();
  await pg.exec(`
create role anon;
create role authenticated;
create role service_role bypassrls; -- as on Supabase
create schema auth;
grant usage on schema auth to anon, authenticated, service_role;
grant usage on schema public to anon, authenticated, service_role;
create function auth.uid() returns uuid language sql stable
  as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
grant execute on function auth.uid() to anon, authenticated;
create table auth.users (id uuid primary key);
${PROFILES}
create table public.kitchens (id uuid primary key references public.profiles(id), business_name text not null, postal_sector text);
create table public.orders (
  id uuid primary key, customer_id uuid not null, kitchen_id uuid not null references public.kitchens(id),
  customer_postal_code text, delivery_type text, scheduled_for timestamptz,
  delivery_address_line text, delivery_unit text, delivery_notes text
);
grant select on public.kitchens, public.orders to authenticated;
${DELIVERY_REQUESTS}
${RELEASE_STATUS}
alter table public.delivery_requests add column handed_over_at timestamptz;
alter table public.delivery_requests add column picked_up_at timestamptz;
${ORDER_DETAILS_FN}

insert into auth.users (id) values ${USERS.map((u) => `('${u}')`).join(", ")};
insert into public.profiles (id, role, full_name) values
  ('${COOK}', 'cook', 'Cook'), ('${RIDER}', 'rider', 'Rider'), ('${RIDER_2}', 'rider', 'Rider Two'), ('${CUSTOMER}', 'customer', 'Customer');
insert into public.kitchens (id, business_name, postal_sector) values ('${COOK}', 'Kopi Kitchen', '31');
insert into public.orders (id, customer_id, kitchen_id, customer_postal_code, delivery_type, delivery_address_line, delivery_unit, delivery_notes)
  values ('${ORDER}', '${CUSTOMER}', '${COOK}', '090001', 'normal', '1 TELOK BLANGAH CRESCENT SINGAPORE 090001', '#05-12', 'Leave at the door');
insert into public.delivery_requests (id, order_id, kitchen_id) values ('${REQUEST}', '${ORDER}', '${COOK}');
`);
  return pg;
}

async function db(): Promise<PGlite> {
  const pg = await base();
  await pg.exec(SQL);
  return pg;
}

async function asRole<T>(pg: PGlite, uid: string | null, role: string, fn: () => Promise<T>): Promise<T> {
  await pg.exec("begin");
  try {
    await pg.query("select set_config('request.jwt.claim.sub', $1, true)", [uid ?? ""]);
    await pg.exec(`set local role ${role}`);
    return await fn();
  } finally {
    await pg.exec("rollback");
  }
}
const asUser = <T>(pg: PGlite, uid: string, fn: () => Promise<T>) => asRole(pg, uid, "authenticated", fn);

const destination = (pg: PGlite) =>
  pg.query<{ delivery_request_id: string; customer_postal_code: string | null }>(
    "select * from public.get_delivery_job_destination($1::uuid[])",
    [[REQUEST]],
  );

const setRequest = (pg: PGlite, sql: string) => pg.exec(`update public.delivery_requests set ${sql} where id = '${REQUEST}'`);

describe("docs/supabase-rider-postal.sql: install", () => {
  it("installs, and refuses a second time without changing anything", async () => {
    const pg = await db();
    await assert.rejects(pg.exec(SQL), /Already installed.*Nothing was changed/);
  });

  it("refuses when a needed column is missing", async () => {
    const pg = await base();
    await pg.exec("alter table public.orders drop column customer_postal_code cascade");
    await assert.rejects(pg.exec(SQL), /Missing column\(s\): orders\.customer_postal_code\. Nothing was changed\./);
    const fn = await pg.query("select 1 from pg_proc where proname = 'get_delivery_job_destination'");
    assert.equal(fn.rows.length, 0);
  });

  it("leaves the live get_delivery_order_details exactly as it was", async () => {
    const pg = await base();
    const src = "select prosrc, proargnames from pg_proc where proname = 'get_delivery_order_details'";
    const before = (await pg.query(src)).rows;
    await pg.exec(SQL);
    assert.deepEqual((await pg.query(src)).rows, before);
  });

  it("returns only the request id and the postal code: nothing named like an address, unit, note, phone or name", async () => {
    const pg = await db();
    const { rows } = await pg.query<{ proargnames: string[] }>("select proargnames from pg_proc where proname = 'get_delivery_job_destination'");
    assert.deepEqual(rows[0].proargnames, ["p_delivery_request_ids", "delivery_request_id", "customer_postal_code"]);
  });
});

describe("get_delivery_job_destination: who sees the postal code", () => {
  it("an open job: any rider sees the 6-digit postal code, and nothing else", async () => {
    const pg = await db();
    for (const rider of [RIDER, RIDER_2]) {
      await asUser(pg, rider, async () => {
        assert.deepEqual((await destination(pg)).rows, [{ delivery_request_id: REQUEST, customer_postal_code: "090001" }]);
      });
    }
  });

  it("an open job: the customer, the cook and a signed-out visitor get nothing", async () => {
    const pg = await db();
    for (const uid of [CUSTOMER, COOK]) await asUser(pg, uid, async () => assert.equal((await destination(pg)).rows.length, 0));
    await asRole(pg, null, "anon", async () => {
      await assert.rejects(destination(pg), /permission denied/);
    });
  });

  it("accepted, before and after handover: only the rider who has it", async () => {
    const pg = await db();
    await setRequest(pg, `status = 'accepted', rider_id = '${RIDER}'`);
    await asUser(pg, RIDER, async () => assert.equal((await destination(pg)).rows[0].customer_postal_code, "090001"));
    await asUser(pg, RIDER_2, async () => assert.equal((await destination(pg)).rows.length, 0));
    await setRequest(pg, "handed_over_at = now()");
    await asUser(pg, RIDER, async () => assert.equal((await destination(pg)).rows.length, 1));
  });

  it("nothing once the job is completed, cancelled or released", async () => {
    const pg = await db();
    for (const status of ["completed", "cancelled", "release_requested"]) {
      await setRequest(pg, `status = '${status}', rider_id = '${RIDER}'`);
      await asUser(pg, RIDER, async () => assert.equal((await destination(pg)).rows.length, 0, status));
    }
  });

  it("anything that isn't exactly 6 digits comes back empty (old orders, stray text)", async () => {
    const pg = await db();
    for (const [stored, expected] of [[" 090001 ", "090001"], ["1 Secret Road", null], [null, null], ["09000", null]] as const) {
      await pg.query("update public.orders set customer_postal_code = $1 where id = $2", [stored, ORDER]);
      await asUser(pg, RIDER, async () => assert.equal((await destination(pg)).rows[0].customer_postal_code, expected));
    }
  });

  it("an open job's drop-off from get_delivery_order_details still shows only the sector (unchanged)", async () => {
    const pg = await db();
    await asUser(pg, RIDER, async () => {
      const { rows } = await pg.query<Record<string, unknown>>("select * from public.get_delivery_order_details($1::uuid[])", [[REQUEST]]);
      assert.equal(rows[0].customer_postal_sector, "09");
      assert.equal(rows[0].customer_postal_code, null);
      assert.equal(rows[0].delivery_address_line, null);
      assert.equal(rows[0].delivery_unit, null);
      assert.equal(rows[0].delivery_notes, null);
    });
  });
});

describe("postal_code_streets: server only", () => {
  it("signed-in users and signed-out visitors can't read or write it", async () => {
    const pg = await db();
    await pg.exec("insert into public.postal_code_streets (postal_code, street) values ('090001', 'TELOK BLANGAH CRESCENT')");
    for (const role of ["authenticated", "anon"]) {
      await asRole(pg, role === "anon" ? null : RIDER, role, async () => {
        await assert.rejects(pg.query("select * from public.postal_code_streets"), /permission denied/);
      });
      await asRole(pg, role === "anon" ? null : RIDER, role, async () => {
        await assert.rejects(pg.query("insert into public.postal_code_streets (postal_code, street) values ('000000', 'Fake')"), /permission denied/);
      });
    }
  });

  it("the server (service role) can remember and update a street; bad codes and empty streets are refused", async () => {
    const pg = await db();
    await asRole(pg, null, "service_role", async () => {
      await pg.query("insert into public.postal_code_streets (postal_code, street) values ('090001', 'TELOK BLANGAH CRESCENT')");
      await pg.query(
        "insert into public.postal_code_streets (postal_code, street) values ('090001', 'TELOK BLANGAH CRES') on conflict (postal_code) do update set street = excluded.street",
      );
      const { rows } = await pg.query<{ street: string }>("select street from public.postal_code_streets");
      assert.deepEqual(rows, [{ street: "TELOK BLANGAH CRES" }]);
    });
    for (const [code, street] of [["12345", "X"], ["abcdef", "X"], ["090002", "   "], ["090003", "x".repeat(101)]]) {
      await assert.rejects(pg.query("insert into public.postal_code_streets (postal_code, street) values ($1, $2)", [code, street]), /check constraint/);
    }
  });
});

describe("docs/supabase-rider-postal-rollback.sql and the live test", () => {
  it("the live test passes on a fresh install and changes nothing", async () => {
    const pg = await db();
    const before = await pg.query("select * from public.delivery_requests");
    await assert.rejects(pg.exec(LIVE_TEST), /TEST OK, rolled back/);
    assert.deepEqual((await pg.query("select * from public.delivery_requests")).rows, before.rows);
    assert.equal((await pg.query("select 1 from public.postal_code_streets")).rows.length, 0);
  });

  it("the live test fails loudly if the function returned too much", async () => {
    const pg = await db();
    await pg.exec(`
drop function public.get_delivery_job_destination(uuid[]);
create function public.get_delivery_job_destination(p_delivery_request_ids uuid[])
returns table (delivery_request_id uuid, customer_postal_code text, delivery_unit text)
language sql stable security definer set search_path = public
as $$ select d.id, o.customer_postal_code, o.delivery_unit from public.delivery_requests d join public.orders o on o.id = d.order_id $$;
grant execute on function public.get_delivery_job_destination(uuid[]) to authenticated;`);
    await assert.rejects(pg.exec(LIVE_TEST), /FAIL 1/);
  });

  it("the rollback removes everything, leaves get_delivery_order_details, and the file installs again", async () => {
    const pg = await db();
    await pg.exec(ROLLBACK);
    assert.equal((await pg.query("select 1 from pg_proc where proname = 'get_delivery_job_destination'")).rows.length, 0);
    assert.equal((await pg.query<{ t: string | null }>("select to_regclass('public.postal_code_streets')::text as t")).rows[0].t, null);
    assert.equal((await pg.query("select 1 from pg_proc where proname = 'get_delivery_order_details'")).rows.length, 1);
    await pg.exec(SQL);
    await asUser(pg, RIDER, async () => assert.equal((await destination(pg)).rows.length, 1));
  });
});
