import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BringCustomersComingSoon, BringCustomersPanel } from "./bring-customers-view.ts";
import {
  CODE_RPC,
  COMING_SOON_MESSAGE,
  EXPLANATION,
  NOT_MERCHANT_MESSAGE,
  STATS_RPC,
  isReferralsOff,
  loadBringCustomers,
  normalizeCode,
  parseStats,
  shareLink,
  shareMessage,
  whatsappUrl,
} from "./merchant-referrals.ts";

const COOK = "99999999-9999-4999-8999-999999999999";

/* ---------------------------------------------------------------- */
/* Fake Supabase client: records every call, never touches a network */
/* ---------------------------------------------------------------- */

type Result = { data: unknown; error: { code?: string; message?: string } | null };
type Calls = { from: string[]; writes: string[]; rpc: string[] };

function fakeClient(opts: { role?: Result | "throw"; rpcs?: Record<string, Result | "throw"> }, calls: Calls = { from: [], writes: [], rpc: [] }) {
  const settle = (r: Result | "throw" | undefined, fallback: Result) =>
    r === "throw" ? Promise.reject(new Error("network down")) : Promise.resolve(r ?? fallback);
  const client = {
    from: (table: string) => {
      calls.from.push(table);
      const b: Record<string, unknown> = {};
      for (const m of ["select", "eq", "abortSignal"]) b[m] = () => b;
      for (const m of ["insert", "upsert", "update", "delete"]) {
        b[m] = () => {
          calls.writes.push(`${m}:${table}`);
          return b;
        };
      }
      b.maybeSingle = () => settle(opts.role, { data: { role: "cook" }, error: null });
      return b;
    },
    rpc: (fn: string) => {
      calls.rpc.push(fn);
      const p = settle(opts.rpcs?.[fn], { data: null, error: { code: "PGRST202", message: "Could not find the function" } });
      return { abortSignal: () => p, then: p.then.bind(p) };
    },
  };
  return { client: client as never, calls };
}

const ON_STATS = { enabled: true, code: "KB-AB12", waiting: 3, successes: 7, months_earned: 1, months_granted: 1 };
const OFF_ERROR = { code: "55000", message: "referrals_off" };

/* ---------------------------------------------------------------- */

describe("referrals: share link and WhatsApp text", () => {
  it("builds the share link", () => {
    assert.equal(shareLink("KB-AB12"), "https://kopi-boy.com/r/KB-AB12");
  });

  it("uses the exact WhatsApp message", () => {
    assert.equal(
      shareMessage("KB-AB12"),
      "Order my food on Kopi Boy! Sign up with my link and get your meals from me and other home cooks nearby: https://kopi-boy.com/r/KB-AB12",
    );
  });

  it("encodes the WhatsApp text (spaces, !, :, /) and decodes back to the exact message", () => {
    const url = whatsappUrl("KB-AB12");
    assert.ok(url.startsWith("https://wa.me/?text="));
    const text = url.slice("https://wa.me/?text=".length);
    assert.doesNotMatch(text, /[ :/?&#]/);
    assert.match(text, /^Order%20my%20food%20on%20Kopi%20Boy!%20/);
    assert.match(text, /https%3A%2F%2Fkopi-boy\.com%2Fr%2FKB-AB12$/);
    assert.equal(decodeURIComponent(text), shareMessage("KB-AB12"));
    assert.equal(new URL(url).searchParams.get("text"), shareMessage("KB-AB12"));
  });

  it("accepts only clean codes (letters, digits, dashes), uppercased", () => {
    assert.equal(normalizeCode(" kb-ab12 "), "KB-AB12");
    assert.equal(normalizeCode("KB-AB12/../x"), null);
    assert.equal(normalizeCode("KB AB12"), null);
    assert.equal(normalizeCode("<b>"), null);
    assert.equal(normalizeCode(""), null);
    assert.equal(normalizeCode(42), null);
  });
});

describe("referrals: stats are numbers only", () => {
  it("keeps only the known numbers; anything else is dropped", () => {
    const parsed = parseStats({ ...ON_STATS, customer_name: "Alice", customers: [{ name: "Bob" }] });
    assert.deepEqual(parsed, { enabled: true, code: "KB-AB12", stats: { waiting: 3, successes: 7, monthsEarned: 1, monthsGranted: 1 } });
  });

  it("bad or missing numbers show as 0; JSON strings and single-row arrays are read", () => {
    assert.deepEqual(parseStats('{"enabled":true,"waiting":"2","successes":-4,"months_earned":null}')?.stats, {
      waiting: 2,
      successes: 0,
      monthsEarned: 0,
      monthsGranted: 0,
    });
    assert.equal(parseStats([{ enabled: false }])?.enabled, false);
    assert.equal(parseStats("not json"), null);
    assert.equal(parseStats(null), null);
  });

  it("recognises the switched-off error", () => {
    assert.equal(isReferralsOff(OFF_ERROR), true);
    assert.equal(isReferralsOff({ message: "referrals_off" }), true);
    assert.equal(isReferralsOff({ code: "P0001", message: "something else" }), false);
    assert.equal(isReferralsOff(null), false);
  });
});

describe("referrals: loading the page", () => {
  it("a non-merchant is turned away before any referral function is called", async () => {
    for (const role of ["rider", "customer", "admin"]) {
      const { client, calls } = fakeClient({ role: { data: { role }, error: null } });
      assert.deepEqual(await loadBringCustomers(client, COOK), { kind: "not-merchant" });
      assert.deepEqual(calls.rpc, []);
    }
    const noProfile = fakeClient({ role: { data: null, error: null } });
    assert.deepEqual(await loadBringCustomers(noProfile.client, COOK), { kind: "not-merchant" });
  });

  it("feature on: the code and the numbers", async () => {
    const { client, calls } = fakeClient({ rpcs: { [STATS_RPC]: { data: ON_STATS, error: null }, [CODE_RPC]: { data: "KB-AB12", error: null } } });
    assert.deepEqual(await loadBringCustomers(client, COOK), {
      kind: "on",
      code: "KB-AB12",
      stats: { waiting: 3, successes: 7, monthsEarned: 1, monthsGranted: 1 },
    });
    assert.deepEqual(calls.writes, []);
  });

  it("feature off in the stats: Coming soon, and no code is made", async () => {
    const { client, calls } = fakeClient({ rpcs: { [STATS_RPC]: { data: { ...ON_STATS, enabled: false }, error: null } } });
    assert.deepEqual(await loadBringCustomers(client, COOK), { kind: "off" });
    assert.deepEqual(calls.rpc, [STATS_RPC]);
  });

  it("'referrals_off' (55000) from either function is Coming soon, never an error", async () => {
    const a = fakeClient({ rpcs: { [STATS_RPC]: { data: ON_STATS, error: null }, [CODE_RPC]: { data: null, error: OFF_ERROR } } });
    assert.deepEqual(await loadBringCustomers(a.client, COOK), { kind: "off" });
    const b = fakeClient({ rpcs: { [STATS_RPC]: { data: null, error: OFF_ERROR } } });
    assert.deepEqual(await loadBringCustomers(b.client, COOK), { kind: "off" });
  });

  it("functions not installed: Coming soon", async () => {
    const { client } = fakeClient({});
    assert.deepEqual(await loadBringCustomers(client, COOK), { kind: "off" });
  });

  it("a real failure (network, other database error) is 'Try again'", async () => {
    assert.deepEqual(await loadBringCustomers(fakeClient({ role: "throw" }).client, COOK), { kind: "error" });
    assert.deepEqual(await loadBringCustomers(fakeClient({ role: { data: null, error: { message: "x" } } }).client, COOK), { kind: "error" });
    assert.deepEqual(await loadBringCustomers(fakeClient({ rpcs: { [STATS_RPC]: "throw" } }).client, COOK), { kind: "error" });
    assert.deepEqual(
      await loadBringCustomers(fakeClient({ rpcs: { [STATS_RPC]: { data: null, error: { code: "XX000", message: "boom" } } } }).client, COOK),
      { kind: "error" },
    );
  });

  it("falls back to the code in the stats; no code at all is 'Try again'", async () => {
    const a = fakeClient({ rpcs: { [STATS_RPC]: { data: ON_STATS, error: null }, [CODE_RPC]: { data: null, error: null } } });
    assert.equal(((await loadBringCustomers(a.client, COOK)) as { code: string }).code, "KB-AB12");
    const b = fakeClient({ rpcs: { [STATS_RPC]: { data: { ...ON_STATS, code: null }, error: null }, [CODE_RPC]: { data: "bad code!", error: null } } });
    assert.deepEqual(await loadBringCustomers(b.client, COOK), { kind: "error" });
  });
});

describe("referrals: what the page shows", () => {
  const off = renderToStaticMarkup(createElement(BringCustomersComingSoon));
  const on = renderToStaticMarkup(
    createElement(BringCustomersPanel, { code: "KB-AB12", stats: { waiting: 3, successes: 7, monthsEarned: 1, monthsGranted: 0 } }),
  );

  it("off: the friendly Coming soon card, with no error, code, link or numbers", () => {
    assert.ok(off.includes(COMING_SOON_MESSAGE));
    assert.equal(COMING_SOON_MESSAGE, "Coming soon: your own link to bring your regulars to Kopi Boy");
    assert.doesNotMatch(off, /error|went wrong|try again|failed|couldn/i);
    assert.doesNotMatch(off, /kopi-boy\.com\/r\/|wa\.me|Waiting/);
  });

  it("on: the code big, the link, both Copy buttons and the WhatsApp button", () => {
    assert.match(on, /data-testid="referral-code"[^>]*>KB-AB12</);
    assert.match(on, /text-4xl/);
    assert.match(on, /data-testid="referral-link"[^>]*>https:\/\/kopi-boy\.com\/r\/KB-AB12</);
    assert.match(on, /aria-label="Copy code"/);
    assert.match(on, /aria-label="Copy link"/);
    const href = /href="([^"]+)"[^>]*data-testid="share-whatsapp"/.exec(on)?.[1].replace(/&amp;/g, "&");
    assert.equal(href, whatsappUrl("KB-AB12"));
    assert.match(on, />Share on WhatsApp</);
    assert.match(on, /rel="noopener noreferrer"/);
  });

  it("on: the four tiles with their numbers and plain notes", () => {
    for (const [key, label, n] of [["waiting", "Waiting", 3], ["successes", "Counted", 7], ["monthsEarned", "Months earned", 1], ["monthsGranted", "Months granted", 0]] as const) {
      assert.match(on, new RegExp(`data-testid="tile-${key}"[^>]*><p[^>]*>${label}</p><p[^>]*>${n}</p>`));
    }
    assert.ok(on.includes("Waiting = signed up, no qualifying order yet"));
  });

  it("on: the explanation, exactly as agreed", () => {
    assert.equal(
      EXPLANATION,
      "Bring your regulars. Share your link. When a new customer signs up with it and finishes their first order of $10 or more (food only, at any Kopi Boy shop except yours), it counts. Every 5 counted customers adds 1 extra month to your free period, up to 6 extra months. Kopi Boy never holds or pays you any money for this, checks every referral, and may refuse fake sign-ups.",
    );
    assert.ok(on.includes(EXPLANATION));
  });

  it("never mentions commission or 15%", () => {
    const src = readFileSync("src/lib/merchant-referrals.ts", "utf8") + readFileSync("src/lib/bring-customers-view.ts", "utf8");
    for (const text of [on, off, src]) {
      assert.doesNotMatch(text, /commission|15\s*%/i);
    }
  });
});

describe("referrals: page wiring", () => {
  const page = readFileSync("src/app/bring-customers/page.tsx", "utf8");

  it("turns a non-merchant away and shows Coming soon when off", () => {
    assert.match(page, /state\.kind === "not-merchant"/);
    assert.match(page, /<StatusScreen title=\{NOT_MERCHANT_MESSAGE\}>/);
    assert.equal(NOT_MERCHANT_MESSAGE, "This page is for merchants");
    assert.match(page, /state\.kind === "on" \? <BringCustomersPanel[^:]+: <BringCustomersComingSoon \/>/);
  });

  it("signed-out visitors go to login and come back here", () => {
    assert.match(page, /redirect\(loginPathFor\(BRING_CUSTOMERS_PATH\)\)/);
  });

  it("the menu shows 'Bring customers' to merchants only", () => {
    const menu = readFileSync("src/components/PartnerMenu.tsx", "utf8");
    assert.match(menu, /\{isCook && \(\s*<Link\s+href="\/bring-customers"[\s\S]*?Bring customers\s*<\/Link>\s*\)\}/);
  });

  it("only reads: no table writes in the referral files", () => {
    for (const f of ["src/lib/merchant-referrals.ts", "src/lib/bring-customers-view.ts", "src/app/bring-customers/page.tsx"]) {
      assert.doesNotMatch(readFileSync(f, "utf8"), /\.(insert|upsert|update|delete)\s*\(/, f);
    }
  });
});
