import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loginPathFor } from "./rider-announcements.ts";
import {
  DISMISSALS_TABLE,
  DISMISS_BUTTON_LABEL,
  DISMISS_RPC,
  MERCHANT_ANNOUNCEMENTS_TABLE,
  bannerLabel,
  dismissMerchantAnnouncement,
  dismissedLine,
  loadMerchantAnnouncementList,
  loadMerchantAnnouncementPage,
  loadMerchantBanner,
  merchantAnnouncementPath,
  splitAnnouncements,
} from "./merchant-announcements.ts";

const A1 = "11111111-1111-4111-8111-111111111111";
const A2 = "22222222-2222-4222-8222-222222222222";
const A3 = "33333333-3333-4333-8333-333333333333";
const COOK = "99999999-9999-4999-8999-999999999999";

/* ---------------------------------------------------------------- */
/* Fake Supabase client: records every call, never touches a network */
/* ---------------------------------------------------------------- */

type Result = { data: unknown; error: { code?: string; message?: string } | null };
type Calls = { from: string[]; writes: string[]; rpc: { fn: string; args: unknown }[]; filters: string[] };

function fakeClient(results: Record<string, Result | (() => never)>, calls: Calls = { from: [], writes: [], rpc: [], filters: [] }) {
  const builder = (table: string) => {
    const settle = () => {
      const r = results[table];
      if (typeof r === "function") return Promise.reject(new Error("boom"));
      return Promise.resolve(r ?? { data: null, error: { code: "PGRST205", message: "table not found" } });
    };
    const b: Record<string, unknown> = {};
    for (const m of ["select", "order", "limit", "abortSignal", "returns"]) b[m] = () => b;
    b.eq = (col: string, val: unknown) => {
      calls.filters.push(`${table}.${col}=${val}`);
      return b;
    };
    for (const m of ["insert", "upsert", "update", "delete"]) {
      b[m] = () => {
        calls.writes.push(`${m}:${table}`);
        return b;
      };
    }
    b.maybeSingle = settle;
    b.single = settle;
    b.then = (ok: (v: Result) => unknown, bad: (e: unknown) => unknown) => settle().then(ok, bad);
    return b;
  };
  const client = {
    from: (table: string) => {
      calls.from.push(table);
      return builder(table);
    },
    rpc: async (fn: string, args: unknown) => {
      calls.rpc.push({ fn, args });
      const r = results[`rpc:${fn}`];
      if (typeof r === "function") throw new Error("boom");
      return r ?? { data: null, error: { message: "no rpc" } };
    },
  };
  return { client: client as never, calls };
}

const cook = { data: { role: "cook" }, error: null };

describe("wording and links", () => {
  it("the button says Dismiss; the dismissed line is Singapore time", () => {
    assert.equal(DISMISS_BUTTON_LABEL, "Dismiss");
    assert.equal(dismissedLine("2026-12-10T08:05:00Z"), "Dismissed on 10 Dec 2026, 4:05 pm");
  });

  it("the page path matches the link Boss sends, and sign-in comes back to it", () => {
    assert.equal(merchantAnnouncementPath(A1), `/merchant-announcements/${A1}`);
    assert.equal(loginPathFor(merchantAnnouncementPath(A1)), `/login?next=${encodeURIComponent(`/merchant-announcements/${A1}`)}`);
  });

  it("the banner counts", () => {
    assert.equal(bannerLabel(1), "New announcement");
    assert.equal(bannerLabel(3), "3 new announcements");
  });
});

describe("loadMerchantAnnouncementPage", () => {
  it("signed in but not a merchant (applicant, rider): not-merchant, and the announcement is never read", async () => {
    for (const role of ["customer", "rider", "admin"]) {
      const { client, calls } = fakeClient({ profiles: { data: { role }, error: null } });
      assert.deepEqual(await loadMerchantAnnouncementPage(client, COOK, A1), { kind: "not-merchant" });
      assert.deepEqual(calls.from, ["profiles"]);
    }
  });

  it("profile read failing: error (Try again)", async () => {
    const { client } = fakeClient({ profiles: { data: null, error: { message: "down" } } });
    assert.deepEqual(await loadMerchantAnnouncementPage(client, COOK, A1), { kind: "error" });
  });

  it("no row (wrong id, unpublished, not for them) or no table yet: unavailable", async () => {
    const none = fakeClient({ profiles: cook, [MERCHANT_ANNOUNCEMENTS_TABLE]: { data: null, error: null }, [DISMISSALS_TABLE]: { data: null, error: null } });
    assert.deepEqual(await loadMerchantAnnouncementPage(none.client, COOK, A1), { kind: "unavailable" });
    const missing = fakeClient({ profiles: cook });
    assert.deepEqual(await loadMerchantAnnouncementPage(missing.client, COOK, A1), { kind: "unavailable" });
  });

  it("not a uuid: unavailable without querying the table", async () => {
    const { client, calls } = fakeClient({ profiles: cook });
    assert.deepEqual(await loadMerchantAnnouncementPage(client, COOK, "../x"), { kind: "unavailable" });
    assert.deepEqual(calls.from, ["profiles"]);
  });

  it("found: shows it, with the merchant's own dismissal if any", async () => {
    const announcement = { id: A1, title: "T", body: "B", published_at: "2026-12-10T00:00:00Z" };
    const { client, calls } = fakeClient({
      profiles: cook,
      [MERCHANT_ANNOUNCEMENTS_TABLE]: { data: announcement, error: null },
      [DISMISSALS_TABLE]: { data: { dismissed_at: "2026-12-10T01:00:00Z" }, error: null },
    });
    assert.deepEqual(await loadMerchantAnnouncementPage(client, COOK, A1), { kind: "ok", announcement, dismissedAt: "2026-12-10T01:00:00Z" });
    assert.ok(calls.filters.includes(`${DISMISSALS_TABLE}.merchant_id=${COOK}`));
    assert.deepEqual(calls.writes, []);
  });

  it("found, dismissal read fails: still shows it, with the button", async () => {
    const announcement = { id: A1, title: "T", body: "B", published_at: null };
    const { client } = fakeClient({
      profiles: cook,
      [MERCHANT_ANNOUNCEMENTS_TABLE]: { data: announcement, error: null },
      [DISMISSALS_TABLE]: { data: null, error: { message: "x" } },
    });
    assert.deepEqual(await loadMerchantAnnouncementPage(client, COOK, A1), { kind: "ok", announcement, dismissedAt: null });
  });
});

describe("dismissing", () => {
  it("calls the RPC with p_announcement_id and never touches a table", async () => {
    const { client, calls } = fakeClient({ [`rpc:${DISMISS_RPC}`]: { data: "2026-12-10T01:00:00Z", error: null } });
    assert.deepEqual(await dismissMerchantAnnouncement(client, A1), { ok: true, dismissedAt: "2026-12-10T01:00:00Z" });
    assert.deepEqual(calls.rpc, [{ fn: "dismiss_merchant_announcement", args: { p_announcement_id: A1 } }]);
    assert.deepEqual(calls.from, []);
  });

  it("failure, a throw, an odd reply or a bad id: not ok", async () => {
    for (const r of [{ data: null, error: { message: "no" } }, { data: "not a date", error: null }, { data: 5, error: null }]) {
      const { client } = fakeClient({ [`rpc:${DISMISS_RPC}`]: r });
      assert.deepEqual(await dismissMerchantAnnouncement(client, A1), { ok: false });
    }
    const thrower = fakeClient({ [`rpc:${DISMISS_RPC}`]: () => { throw new Error("x"); } });
    assert.deepEqual(await dismissMerchantAnnouncement(thrower.client, A1), { ok: false });
    const bad = fakeClient({});
    assert.deepEqual(await dismissMerchantAnnouncement(bad.client, "x"), { ok: false });
    assert.deepEqual(bad.calls.rpc, []);
  });

  it("no source file writes to the tables; the button goes through the RPC", () => {
    const files = [
      "src/lib/merchant-announcements.ts",
      "src/app/merchant-announcements/[id]/page.tsx",
      "src/app/merchant-announcements/page.tsx",
      "src/components/MerchantAnnouncementDismiss.tsx",
      "src/components/MerchantAnnouncementBanner.tsx",
    ];
    for (const f of files) assert.doesNotMatch(readFileSync(f, "utf8"), /\.(insert|upsert|update|delete)\s*\(/, f);
    const button = readFileSync("src/components/MerchantAnnouncementDismiss.tsx", "utf8");
    assert.match(button, /dismissMerchantAnnouncement\(/);
    assert.doesNotMatch(button, /\.from\(/);
    assert.match(button, /disabled=\{sending\}/);
  });
});

describe("announcement page content", () => {
  const page = readFileSync("src/app/merchant-announcements/[id]/page.tsx", "utf8");

  it("shows only the body and the Dismiss button; the title is a visually hidden h1", () => {
    assert.match(page, /<h1 className="sr-only">\{announcement\.title\}<\/h1>/);
    const article = /<article[^>]*>([\s\S]*?)<\/article>/.exec(page)?.[1] ?? "";
    const visible = article.replace(/\{\/\*[\s\S]*?\*\/\}/g, "").replace(/<h1 className="sr-only">[^<]*<\/h1>/, "");
    const elements = [...visible.matchAll(/<([A-Za-z][\w.]*)/g)].map((m) => m[1]);
    assert.deepEqual(elements.sort(), ["AnnouncementBody", "MerchantAnnouncementDismiss", "div"]);
    assert.doesNotMatch(page, /dangerouslySetInnerHTML/);
  });
});

describe("the list: new and past", () => {
  const list = [
    { id: A1, title: "Old", published_at: "2026-11-01T00:00:00Z" },
    { id: A2, title: "Newest", published_at: "2026-12-01T00:00:00Z" },
    { id: A3, title: "Middle", published_at: "2026-11-15T00:00:00Z" },
    { id: "bad", title: "Bad id", published_at: "2026-12-05T00:00:00Z" },
  ];

  it("splits newest first into not dismissed and dismissed (still listed)", () => {
    const { current, past } = splitAnnouncements(list, [{ announcement_id: A3, dismissed_at: "2026-12-02T00:00:00Z" }]);
    assert.deepEqual(current.map((a) => a.title), ["Newest", "Old"]);
    assert.deepEqual(past.map((a) => [a.title, a.dismissedAt]), [["Middle", "2026-12-02T00:00:00Z"]]);
  });

  it("loads for a merchant only; a missing table is an empty list, other failures are errors", async () => {
    const ok = fakeClient({
      profiles: cook,
      [MERCHANT_ANNOUNCEMENTS_TABLE]: { data: list, error: null },
      [DISMISSALS_TABLE]: { data: [{ announcement_id: A1, dismissed_at: "2026-12-02T00:00:00Z" }], error: null },
    });
    const r = await loadMerchantAnnouncementList(ok.client, COOK);
    assert.equal(r.kind, "ok");
    if (r.kind === "ok") {
      assert.deepEqual(r.current.map((a) => a.id), [A2, A3]);
      assert.deepEqual(r.past.map((a) => a.id), [A1]);
    }
    assert.deepEqual(await loadMerchantAnnouncementList(fakeClient({ profiles: cook }).client, COOK), { kind: "ok", current: [], past: [] });
    const down = fakeClient({ profiles: cook, [MERCHANT_ANNOUNCEMENTS_TABLE]: { data: null, error: { code: "57014", message: "timeout" } } });
    assert.deepEqual(await loadMerchantAnnouncementList(down.client, COOK), { kind: "error" });
    const rider = fakeClient({ profiles: { data: { role: "rider" }, error: null } });
    assert.deepEqual(await loadMerchantAnnouncementList(rider.client, COOK), { kind: "not-merchant" });
    assert.deepEqual(rider.calls.from, ["profiles"]);
  });
});

describe("dashboard banner", () => {
  it("the newest not dismissed, and how many", async () => {
    const { client } = fakeClient({
      [MERCHANT_ANNOUNCEMENTS_TABLE]: {
        data: [
          { id: A1, title: "Old", published_at: "2026-11-01T00:00:00Z" },
          { id: A2, title: "Newest", published_at: "2026-12-01T00:00:00Z" },
          { id: A3, title: "Done", published_at: "2026-12-05T00:00:00Z" },
        ],
        error: null,
      },
      [DISMISSALS_TABLE]: { data: [{ announcement_id: A3, dismissed_at: "2026-12-06T00:00:00Z" }], error: null },
    });
    const b = await loadMerchantBanner(client);
    assert.equal(b?.newest?.title, "Newest");
    assert.equal(b?.count, 2);
    assert.equal(b?.pastCount, 1);
  });

  it("everything dismissed: no newest, only the past count; nothing at all: null", async () => {
    const all = fakeClient({
      [MERCHANT_ANNOUNCEMENTS_TABLE]: { data: [{ id: A1, title: "x", published_at: null }], error: null },
      [DISMISSALS_TABLE]: { data: [{ announcement_id: A1, dismissed_at: "2026-12-06T00:00:00Z" }], error: null },
    });
    assert.deepEqual(await loadMerchantBanner(all.client), { newest: null, count: 0, pastCount: 1 });
    const none = fakeClient({ [MERCHANT_ANNOUNCEMENTS_TABLE]: { data: [], error: null }, [DISMISSALS_TABLE]: { data: [], error: null } });
    assert.equal(await loadMerchantBanner(none.client), null);
  });

  it("any failure (missing tables included) shows nothing", async () => {
    assert.equal(await loadMerchantBanner(fakeClient({}).client), null);
    assert.equal(await loadMerchantBanner(fakeClient({ [MERCHANT_ANNOUNCEMENTS_TABLE]: () => { throw new Error("x"); } }).client), null);
  });

  it("a lookup that never answers gives up (null), it doesn't hang", async () => {
    const hang = {
      from: () => {
        const b: Record<string, unknown> = {};
        for (const m of ["select", "order", "limit", "abortSignal", "returns", "eq"]) b[m] = () => b;
        b.then = () => new Promise(() => {});
        return b;
      },
    } as never;
    assert.equal(await loadMerchantBanner(hang, 20), null);
  });

  it("is on the merchant dashboard only, never the rider one", () => {
    const shell = readFileSync("src/components/PartnerShell.tsx", "utf8");
    assert.match(shell, /\{isCook && <MerchantAnnouncementBanner \/>\}/);
    assert.match(shell, /\{!isCook && <RiderAnnouncementBanner \/>\}/);
  });
});
