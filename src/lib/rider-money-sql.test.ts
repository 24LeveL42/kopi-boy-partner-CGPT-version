import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

/**
 * docs/supabase-rider-money.sql (+ its rollback and live test), run for real
 * (PGlite) on top of the real profiles table and user_has_role (schema
 * section 1), the real delivery_requests table with its RLS policies (schema
 * sections 18 and 21), and the real notifications tables and "new delivery
 * request" broadcast (supabase-notifications.sql sections 1, 2, 5 and 7).
 * orders / kitchens / order_items are cut down to the columns used.
 */

// Normalised to \n so the section markers below match on a Windows checkout.
const docs = (name: string) => readFileSync(new URL(`../../docs/${name}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const SQL = docs("supabase-rider-money.sql");
const ROLLBACK = docs("supabase-rider-money-rollback.sql");
const LIVE_TEST = docs("supabase-rider-money-live-test.sql");
const SCHEMA_SQL = docs("supabase-schema.sql");
const NOTIFICATIONS_SQL = docs("supabase-notifications.sql");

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
const NOTIFICATION_TABLES = between(NOTIFICATIONS_SQL, "create table if not exists public.notifications (", RULE + "-- 3. PUSH SUBSCRIPTIONS");
const HELPERS = between(NOTIFICATIONS_SQL, "create or replace function public.short_id(p_id uuid)", RULE + "-- 6. ORDERS");
const BROADCAST = between(NOTIFICATIONS_SQL, "create or replace function public.notify_on_delivery_change()", RULE + "-- 8. PICKUP REQUESTS");

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const COOK = id(1);
const OTHER_COOK = id(2);
const RIDER = id(3);
const RIDER_2 = id(4);
const CUSTOMER = id(5);
const OFF_DUTY_RIDER = id(6);
const ORDER = id(10);
const REQUEST = id(20);
const USERS = [COOK, OTHER_COOK, RIDER, RIDER_2, CUSTOMER, OFF_DUTY_RIDER];
const ON_DUTY_RIDERS = 2;

async function base(orderColumns = "food_total numeric(7,2), discount_total numeric(7,2),"): Promise<PGlite> {
  const pg = new PGlite();
  await pg.exec(`
create role anon;
create role authenticated;
create schema auth;
grant usage on schema auth to anon, authenticated;
grant usage on schema public to anon, authenticated;
create function auth.uid() returns uuid language sql stable
  as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
grant execute on function auth.uid() to anon, authenticated;
create table auth.users (id uuid primary key);
${PROFILES}
create table public.kitchens (id uuid primary key references public.profiles(id), business_name text not null, postal_sector text);
create table public.orders (
  id uuid primary key, customer_id uuid not null, kitchen_id uuid not null references public.kitchens(id),
  subtotal numeric(7,2) not null, ${orderColumns}
  delivery_fee_estimate numeric(7,2), delivery_distance_km numeric(6,2), ready_at timestamptz,
  customer_postal_code text, delivery_address_line text, order_status text not null default 'accepted'
);
create table public.order_items (id uuid primary key default gen_random_uuid(), order_id uuid not null references public.orders(id), quantity integer not null);
grant select on public.kitchens, public.orders, public.order_items to authenticated;
${DELIVERY_REQUESTS}
${RELEASE_STATUS}
${NOTIFICATION_TABLES}
${HELPERS}
${BROADCAST}

insert into auth.users (id) values ${USERS.map((u) => `('${u}')`).join(", ")};
insert into public.profiles (id, role, full_name) values
  ('${COOK}', 'cook', 'Cook'), ('${OTHER_COOK}', 'cook', 'Other Cook'),
  ('${RIDER}', 'rider', 'Rider'), ('${RIDER_2}', 'rider', 'Rider Two'),
  ('${CUSTOMER}', 'customer', 'Customer'), ('${OFF_DUTY_RIDER}', 'rider', 'Off Duty');
insert into public.notification_preferences (user_id, on_duty) values ('${OFF_DUTY_RIDER}', false);
insert into public.kitchens (id, business_name, postal_sector) values ('${COOK}', 'Kopi Kitchen', '31'), ('${OTHER_COOK}', 'Other Kitchen', '52');
`);
  return pg;
}

/** Installed, with one paid order (S$20 food, S$2 deal, S$4.50 fee, 3 items) and one open request (no extra yet). */
async function db(): Promise<PGlite> {
  const pg = await base();
  await pg.exec(SQL);
  await pg.exec(`
insert into public.orders (id, customer_id, kitchen_id, subtotal, discount_total, food_total, delivery_fee_estimate, delivery_distance_km, customer_postal_code, delivery_address_line)
  values ('${ORDER}', '${CUSTOMER}', '${COOK}', 20.00, 2.00, 18.00, 4.50, 3.20, '310123', '1 Secret Road');
insert into public.order_items (order_id, quantity) values ('${ORDER}', 2), ('${ORDER}', 1);
insert into public.delivery_requests (id, order_id, kitchen_id) values ('${REQUEST}', '${ORDER}', '${COOK}');
`);
  return pg;
}

/** Runs fn as a signed-in user, inside a transaction that's always rolled back. */
async function asUser<T>(pg: PGlite, uid: string, fn: () => Promise<T>): Promise<T> {
  await pg.exec("begin");
  try {
    await pg.query("select set_config('request.jwt.claim.sub', $1, true)", [uid]);
    await pg.exec("set local role authenticated");
    return await fn();
  } finally {
    await pg.exec("rollback");
  }
}

/** Same, but the work is kept (for steps that build on each other). */
async function commitAs(pg: PGlite, uid: string, sql: string, params: unknown[] = []) {
  await pg.exec("begin");
  try {
    await pg.query("select set_config('request.jwt.claim.sub', $1, true)", [uid]);
    await pg.exec("set local role authenticated");
    const result = await pg.query(sql, params);
    await pg.exec("commit");
    return result;
  } catch (e) {
    await pg.exec("rollback");
    throw e;
  }
}

const setExtra = (cents: number | null, note: string | null): [string, unknown[]] => [
  "select public.set_delivery_extra($1, $2, $3) as r",
  [REQUEST, cents, note],
];

async function requestRow(pg: PGlite) {
  const { rows } = await pg.query<{ merchant_extra_cents: number; merchant_note: string | null; merchant_realert_count: number }>(
    "select merchant_extra_cents, merchant_note, merchant_realert_count from public.delivery_requests where id = $1",
    [REQUEST],
  );
  return rows[0];
}

async function alerts(pg: PGlite, type: string): Promise<number> {
  const { rows } = await pg.query<{ n: number }>("select count(*)::int as n from public.notifications where type = $1 and ref_id = $2", [type, REQUEST]);
  return rows[0].n;
}

describe("docs/supabase-rider-money.sql: install", () => {
  it("adds the three columns with their limits, defaulting to no extra and no message", async () => {
    const pg = await db();
    assert.deepEqual(await requestRow(pg), { merchant_extra_cents: 0, merchant_note: null, merchant_realert_count: 0 });
    await assert.rejects(pg.query("update public.delivery_requests set merchant_extra_cents = 5001 where id = $1", [REQUEST]), /check/);
    await assert.rejects(pg.query("update public.delivery_requests set merchant_extra_cents = -1 where id = $1", [REQUEST]), /check/);
    await assert.rejects(pg.query("update public.delivery_requests set merchant_note = repeat('x', 201) where id = $1", [REQUEST]), /check/);
    await assert.rejects(pg.query("update public.delivery_requests set merchant_realert_count = 4 where id = $1", [REQUEST]), /check/);
  });

  it("refuses to run twice", async () => {
    const pg = await db();
    await assert.rejects(pg.exec(SQL), /Already installed.*Nothing was changed/);
  });

  it("refuses, changing nothing, when something it needs is missing", async () => {
    const pg = await base("");
    await assert.rejects(pg.exec(SQL), /Missing column\(s\): orders\.food_total, orders\.discount_total\. Nothing was changed\./);
    const { rows } = await pg.query("select 1 from information_schema.columns where table_name = 'delivery_requests' and column_name like 'merchant_%'");
    assert.equal(rows.length, 0);
  });

  it("never touches the order: the customer's amounts stay exactly the same", async () => {
    const pg = await db();
    const before = await pg.query("select * from public.orders where id = $1", [ORDER]);
    await commitAs(pg, COOK, ...setExtra(1500, "Urgent"));
    const after = await pg.query("select * from public.orders where id = $1", [ORDER]);
    assert.deepEqual(after.rows, before.rows);
  });
});

describe("the shop's first extra and message (the request itself)", () => {
  it("the shop sets them when it asks for a rider, before any rider is assigned", async () => {
    const pg = await db();
    await asUser(pg, COOK, async () => {
      const { rows } = await pg.query<{ merchant_extra_cents: number; merchant_note: string; merchant_realert_count: number; rider_id: string | null }>(
        `insert into public.delivery_requests (order_id, kitchen_id, merchant_extra_cents, merchant_note, merchant_realert_count)
         values ($1, $2, 1000, '  Please help, urgent  ', 3) returning merchant_extra_cents, merchant_note, merchant_realert_count, rider_id`,
        [ORDER, COOK],
      );
      assert.deepEqual(rows, [{ merchant_extra_cents: 1000, merchant_note: "Please help, urgent", merchant_realert_count: 0, rider_id: null }]);
    });
  });

  it("a blank message is saved as no message", async () => {
    const pg = await db();
    await asUser(pg, COOK, async () => {
      const { rows } = await pg.query<{ merchant_note: string | null }>(
        "insert into public.delivery_requests (order_id, kitchen_id, merchant_note) values ($1, $2, '   ') returning merchant_note",
        [ORDER, COOK],
      );
      assert.equal(rows[0].merchant_note, null);
    });
  });

  it("over S$50 is refused", async () => {
    const pg = await db();
    await asUser(pg, COOK, async () => {
      await assert.rejects(
        pg.query("insert into public.delivery_requests (order_id, kitchen_id, merchant_extra_cents) values ($1, $2, 5001)", [ORDER, COOK]),
        /check/,
      );
    });
  });

  it("riders are alerted once, by the existing broadcast, and off-duty riders are not", async () => {
    const pg = await db();
    assert.equal(await alerts(pg, "delivery_open"), ON_DUTY_RIDERS);
    assert.equal(await alerts(pg, "delivery_extra_raised"), 0);
  });
});

describe("set_delivery_extra: the shop changes the extra / message while no rider has accepted", () => {
  it("raises the extra, saves the message, and alerts on-duty riders once for the raise", async () => {
    const pg = await db();
    const { rows } = await commitAs(pg, COOK, ...setExtra(500, " Please help "));
    assert.deepEqual((rows[0] as { r: unknown }).r, { extra_cents: 500, note: "Please help", realerted: true, realerts_left: 2 });
    assert.deepEqual(await requestRow(pg), { merchant_extra_cents: 500, merchant_note: "Please help", merchant_realert_count: 1 });
    assert.equal(await alerts(pg, "delivery_extra_raised"), ON_DUTY_RIDERS);
    const body = await pg.query<{ body: string }>("select body from public.notifications where type = 'delivery_extra_raised' limit 1");
    assert.equal(body.rows[0].body, "Kopi Kitchen · Postal sector 31 · Extra now S$5.00");
  });

  it("editing only the message (same extra) does not alert riders again", async () => {
    const pg = await db();
    await commitAs(pg, COOK, ...setExtra(500, "First"));
    await commitAs(pg, COOK, ...setExtra(null, "Second"));
    assert.deepEqual(await requestRow(pg), { merchant_extra_cents: 500, merchant_note: "Second", merchant_realert_count: 1 });
    assert.equal(await alerts(pg, "delivery_extra_raised"), ON_DUTY_RIDERS);
  });

  it("at most 3 re-alerts per job; later raises still save", async () => {
    const pg = await db();
    for (const cents of [500, 1000, 1500, 2000, 2500]) await commitAs(pg, COOK, ...setExtra(cents, null));
    assert.deepEqual(await requestRow(pg), { merchant_extra_cents: 2500, merchant_note: null, merchant_realert_count: 3 });
    assert.equal(await alerts(pg, "delivery_extra_raised"), 3 * ON_DUTY_RIDERS);
  });

  it("the extra can only go up once riders were alerted", async () => {
    const pg = await db();
    await commitAs(pg, COOK, ...setExtra(1000, null));
    await asUser(pg, COOK, () => assert.rejects(pg.query(...setExtra(500, null)), /It can only go up/));
    assert.equal((await requestRow(pg)).merchant_extra_cents, 1000);
  });

  it("refuses more than S$50, a negative extra and a message over 200 characters", async () => {
    const pg = await db();
    await asUser(pg, COOK, () => assert.rejects(pg.query(...setExtra(5001, null)), /between S\$0 and S\$50/));
    await asUser(pg, COOK, () => assert.rejects(pg.query(...setExtra(-100, null)), /between S\$0 and S\$50/));
    await asUser(pg, COOK, () => assert.rejects(pg.query(...setExtra(500, "x".repeat(201))), /at most 200 characters/));
    await asUser(pg, COOK, async () => {
      await pg.query(...setExtra(5000, "x".repeat(200)));
      assert.equal((await requestRow(pg)).merchant_extra_cents, 5000);
    });
  });

  it("only the shop that owns the request: not another shop, a rider or a customer", async () => {
    const pg = await db();
    for (const uid of [OTHER_COOK, RIDER, CUSTOMER]) {
      await asUser(pg, uid, () => assert.rejects(pg.query(...setExtra(1000, "x")), /This delivery was not found/));
    }
    await assert.rejects(pg.query(...setExtra(1000, "x")), /Please sign in/);
    assert.equal((await requestRow(pg)).merchant_extra_cents, 0);
  });

  it("locked once a rider accepts; the locked amount stays readable", async () => {
    const pg = await db();
    await commitAs(pg, COOK, ...setExtra(1000, "Urgent"));
    await commitAs(pg, RIDER, "update public.delivery_requests set rider_id = $1, status = 'accepted', accepted_at = now() where id = $2 and status = 'open'", [RIDER, REQUEST]);
    await asUser(pg, COOK, () => assert.rejects(pg.query(...setExtra(1500, "Urgent")), /The extra and message are locked/));
    await asUser(pg, COOK, () => assert.rejects(pg.query(...setExtra(null, "changed")), /The extra and message are locked/));
    assert.deepEqual(await requestRow(pg), { merchant_extra_cents: 1000, merchant_note: "Urgent", merchant_realert_count: 1 });
  });

  it("still locked after the rider drops the job, and refused once cancelled", async () => {
    const pg = await db();
    await pg.exec(`update public.delivery_requests set rider_id = '${RIDER}', status = 'release_requested' where id = '${REQUEST}'`);
    await asUser(pg, COOK, () => assert.rejects(pg.query(...setExtra(500, null)), /locked/));
    await pg.exec(`update public.delivery_requests set rider_id = null, status = 'cancelled' where id = '${REQUEST}'`);
    await asUser(pg, COOK, () => assert.rejects(pg.query(...setExtra(500, null)), /no longer open/));
  });
});

describe("the guard: nobody writes the columns directly", () => {
  it("a rider cannot set the extra, not even while accepting", async () => {
    const pg = await db();
    await asUser(pg, RIDER, () =>
      assert.rejects(
        pg.query("update public.delivery_requests set merchant_extra_cents = 5000, rider_id = $1, status = 'accepted' where id = $2", [RIDER, REQUEST]),
        /Only the shop can change the extra/,
      ),
    );
  });

  it("the accepted rider cannot change the extra, the message or the re-alert count on their own job", async () => {
    const pg = await db();
    await commitAs(pg, RIDER, "update public.delivery_requests set rider_id = $1, status = 'accepted' where id = $2", [RIDER, REQUEST]);
    for (const change of ["merchant_extra_cents = 5000", "merchant_note = 'hi'", "merchant_realert_count = 3"]) {
      await asUser(pg, RIDER, () =>
        assert.rejects(pg.query(`update public.delivery_requests set ${change} where id = $1`, [REQUEST]), /Only the shop can change the extra/),
      );
    }
  });

  it("the shop cannot skip set_delivery_extra (no direct update), and the door closes after each call", async () => {
    const pg = await db();
    await asUser(pg, COOK, async () => {
      await pg.query(...setExtra(500, null));
      // Same transaction, right after the call: the setting must not leak.
      const { affectedRows } = await pg.query("update public.delivery_requests set merchant_extra_cents = 100, status = 'cancelled' where id = $1", [REQUEST]).catch((e: Error) => {
        assert.match(e.message, /Only the shop can change the extra/);
        return { affectedRows: -1 };
      });
      assert.equal(affectedRows, -1);
    });
  });

  it("the accept still works as before when the columns are not touched", async () => {
    const pg = await db();
    await commitAs(pg, COOK, ...setExtra(1000, "Urgent"));
    const { affectedRows } = await commitAs(pg, RIDER, "update public.delivery_requests set rider_id = $1, status = 'accepted' where id = $2 and status = 'open'", [RIDER, REQUEST]);
    assert.equal(affectedRows, 1);
  });
});

type Money = {
  food_subtotal: string;
  discount_total: string;
  food_total: string;
  delivery_fee: string;
  order_total: string;
  merchant_extra_cents: number;
  rider_earns: string;
  merchant_note: string | null;
  item_count: number;
  distance_km: string | null;
};

const money = (pg: PGlite) => pg.query<Money>("select * from public.get_delivery_job_money($1)", [[REQUEST]]);

describe("get_delivery_job_money: what a rider sees", () => {
  it("an open job, to every rider: amounts, extra, message, items and distance", async () => {
    const pg = await db();
    await commitAs(pg, COOK, ...setExtra(1000, "Please help, urgent"));
    await asUser(pg, RIDER, async () => {
      const { rows } = await money(pg);
      assert.equal(rows.length, 1);
      const m = rows[0];
      assert.equal(Number(m.food_subtotal), 20);
      assert.equal(Number(m.discount_total), 2);
      assert.equal(Number(m.food_total), 18);
      assert.equal(Number(m.delivery_fee), 4.5);
      // What the customer pays the shop: food + delivery fee. The extra is NOT in it.
      assert.equal(Number(m.order_total), 22.5);
      // What the shop pays the rider: delivery fee + extra.
      assert.equal(m.merchant_extra_cents, 1000);
      assert.equal(Number(m.rider_earns), 14.5);
      assert.equal(m.merchant_note, "Please help, urgent");
      assert.equal(m.item_count, 3);
      assert.equal(Number(m.distance_km), 3.2);
    });
  });

  it("returns no address, postal code, unit or phone", async () => {
    const pg = await db();
    await asUser(pg, RIDER, async () => {
      const { fields } = await money(pg);
      for (const f of fields) assert.doesNotMatch(f.name, /address|postal|unit|phone/);
    });
  });

  it("not to customers or shops (they are not riders)", async () => {
    const pg = await db();
    for (const uid of [CUSTOMER, COOK]) {
      await asUser(pg, uid, async () => assert.equal((await money(pg)).rows.length, 0));
    }
  });

  it("once accepted: only to the rider who has it", async () => {
    const pg = await db();
    await commitAs(pg, RIDER, "update public.delivery_requests set rider_id = $1, status = 'accepted' where id = $2", [RIDER, REQUEST]);
    await asUser(pg, RIDER, async () => assert.equal((await money(pg)).rows.length, 1));
    await asUser(pg, RIDER_2, async () => assert.equal((await money(pg)).rows.length, 0));
  });

  it("nothing after the job ends", async () => {
    const pg = await db();
    await pg.exec(`update public.delivery_requests set rider_id = '${RIDER}', status = 'completed' where id = '${REQUEST}'`);
    await asUser(pg, RIDER, async () => assert.equal((await money(pg)).rows.length, 0));
  });

  it("an old order without a deal or a fee still reads (food total falls back to the subtotal, fee to 0)", async () => {
    const pg = await db();
    await pg.exec(`update public.orders set food_total = null, discount_total = null, delivery_fee_estimate = null where id = '${ORDER}'`);
    await asUser(pg, RIDER, async () => {
      const m = (await money(pg)).rows[0];
      assert.equal(Number(m.food_total), 20);
      assert.equal(Number(m.delivery_fee), 0);
      assert.equal(Number(m.order_total), 20);
      assert.equal(Number(m.rider_earns), 0);
    });
  });
});

describe("docs/supabase-rider-money-rollback.sql and the live test", () => {
  it("the live test passes on a fresh install and changes nothing", async () => {
    const pg = await db();
    const before = await pg.query("select * from public.delivery_requests");
    await assert.rejects(pg.exec(LIVE_TEST), /TEST OK, rolled back/);
    const after = await pg.query("select * from public.delivery_requests");
    assert.deepEqual(after.rows, before.rows);
    assert.equal(await alerts(pg, "delivery_extra_raised"), 0);
  });

  it("the rollback removes everything, and the file installs again afterwards", async () => {
    const pg = await db();
    await pg.exec(ROLLBACK);
    const cols = await pg.query("select 1 from information_schema.columns where table_name = 'delivery_requests' and column_name like 'merchant_%'");
    assert.equal(cols.rows.length, 0);
    const fns = await pg.query("select 1 from pg_proc where proname in ('set_delivery_extra', 'get_delivery_job_money', 'guard_delivery_extra')");
    assert.equal(fns.rows.length, 0);
    await pg.exec(SQL);
    assert.deepEqual(await requestRow(pg), { merchant_extra_cents: 0, merchant_note: null, merchant_realert_count: 0 });
  });
});
