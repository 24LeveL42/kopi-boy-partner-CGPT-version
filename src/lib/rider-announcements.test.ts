import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AnnouncementBody } from "./announcement-body.ts";
import { safeRedirectPath } from "./safe-redirect.ts";
import {
  ACKNOWLEDGE_RPC,
  ACKS_TABLE,
  ACK_BUTTON_LABEL,
  ANNOUNCEMENTS_TABLE,
  NOT_AVAILABLE_MESSAGE,
  NOT_RIDER_MESSAGE,
  acknowledgeAnnouncement,
  acknowledgedLine,
  announcementPath,
  formatSgtDateTime,
  loadAnnouncementPage,
  loadUnacknowledgedAnnouncement,
  loginPathFor,
  parseAnnouncementBody,
  pickUnacknowledged,
} from "./rider-announcements.ts";

const A1 = "11111111-1111-4111-8111-111111111111";
const A2 = "22222222-2222-4222-8222-222222222222";
const A3 = "33333333-3333-4333-8333-333333333333";
const RIDER = "99999999-9999-4999-8999-999999999999";

const render = (body: string | null) => renderToStaticMarkup(createElement(AnnouncementBody, { body }));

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

/* ---------------------------------------------------------------- */

describe("announcement Markdown subset", () => {
  it("parses # ## ### headings, paragraphs on blank lines, and **bold**", () => {
    const blocks = parseAnnouncementBody("# Big\n## Medium\n### Small\nLine one **bold** end\nline two\n\n\nNext para");
    assert.deepEqual(blocks, [
      { kind: "h1", parts: [{ kind: "text", text: "Big" }] },
      { kind: "h2", parts: [{ kind: "text", text: "Medium" }] },
      { kind: "h3", parts: [{ kind: "text", text: "Small" }] },
      {
        kind: "p",
        lines: [
          [
            { kind: "text", text: "Line one " },
            { kind: "bold", text: "bold" },
            { kind: "text", text: " end" },
          ],
          [{ kind: "text", text: "line two" }],
        ],
      },
      { kind: "p", lines: [[{ kind: "text", text: "Next para" }]] },
    ]);
  });

  it("renders headings (one level below the page title), bold and paragraphs", () => {
    const html = render("# Safety first\n\nRide **slowly** in rain.\n\n## Tips\n### Small print");
    assert.equal(
      html.replace(/ class="[^"]*"/g, "").replace(/ style="[^"]*"/g, ""),
      "<div><h2>Safety first</h2><p>Ride <strong>slowly</strong> in rain.</p><h3>Tips</h3><h4>Small print</h4></div>",
    );
  });

  it("keeps single line breaks inside a paragraph and handles Windows newlines", () => {
    const html = render("one\r\ntwo\r\n\r\nthree");
    assert.match(html, /<p[^>]*>one<br\/>two<\/p><p[^>]*>three<\/p>/);
  });

  it("never renders HTML from the database: tags come out as text", () => {
    const evil = '<script>alert(1)</script>\n\n# <img src=x onerror=alert(1)>\n\n**<b onclick="x()">hi</b>** <a href="javascript:alert(1)">x</a>';
    const html = render(evil);
    assert.doesNotMatch(html, /<script/i);
    assert.doesNotMatch(html, /<img/i);
    assert.doesNotMatch(html, /<a /i);
    assert.doesNotMatch(html, /<b /i);
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(html, /<h2[^>]*>&lt;img src=x onerror=alert\(1\)&gt;<\/h2>/);
    assert.match(html, /<strong>&lt;b onclick=&quot;x\(\)&quot;&gt;hi&lt;\/b&gt;<\/strong>/);
  });

  it("only the allowed tags ever appear", () => {
    const html = render("# a\n## b\n### c\n#### d\n**e** <i>f</i>\n\ng");
    const tags = new Set([...html.matchAll(/<\/?([a-z0-9]+)/g)].map((m) => m[1]));
    for (const t of tags) assert.ok(["div", "h2", "h3", "h4", "p", "strong", "br"].includes(t), `unexpected <${t}>`);
  });

  it("shows emoji as written", () => {
    const html = render("# 🛵 Rain alert ☔\n\nStay safe 🙏🏽 **👍**");
    assert.match(html, /🛵 Rain alert ☔/);
    assert.match(html, /Stay safe 🙏🏽 <strong>👍<\/strong>/);
  });

  it("treats #### and #NoSpace as plain text, unclosed ** as literal", () => {
    assert.deepEqual(parseAnnouncementBody("#### four\n#tag\n**open"), [
      { kind: "p", lines: [[{ kind: "text", text: "#### four" }], [{ kind: "text", text: "#tag" }], [{ kind: "text", text: "**open" }]] },
    ]);
  });

  it("empty or missing body renders nothing", () => {
    assert.deepEqual(parseAnnouncementBody(null), []);
    assert.deepEqual(parseAnnouncementBody("\n\n  \n"), []);
  });

  it("the page never uses dangerouslySetInnerHTML", () => {
    for (const f of ["src/lib/announcement-body.ts", "src/app/announcements/[id]/page.tsx", "src/components/AnnouncementAcknowledge.tsx"]) {
      assert.doesNotMatch(readFileSync(f, "utf8"), /dangerouslySetInnerHTML|innerHTML/, f);
    }
  });
});

describe("announcement page content", () => {
  const page = readFileSync("src/app/announcements/[id]/page.tsx", "utf8");

  it("the title is only a visually hidden h1 (the body carries its own headline)", () => {
    const titles = [...page.matchAll(/\{announcement\.title\}/g)];
    assert.equal(titles.length, 1, "title rendered exactly once");
    assert.match(page, /<h1 className="sr-only">\{announcement\.title\}<\/h1>/);
    assert.equal([...page.matchAll(/<h1\b/g)].length, 1, "no other h1");
  });

  it("shows only the body and the acknowledge button", () => {
    const article = /<article[^>]*>([\s\S]*?)<\/article>/.exec(page)?.[1] ?? "";
    const visible = article.replace(/\{\/\*[\s\S]*?\*\/\}/g, "").replace(/<h1 className="sr-only">[^<]*<\/h1>/, "");
    const elements = [...visible.matchAll(/<([A-Za-z][\w.]*)/g)].map((m) => m[1]);
    assert.deepEqual(elements.sort(), ["AnnouncementAcknowledge", "AnnouncementBody", "div"]);
    assert.doesNotMatch(visible, /published_at|announcement\.title/);
  });
});

describe("wording", () => {
  it("button label is exactly as specified", () => {
    assert.equal(ACK_BUTTON_LABEL, "I HAVE READ & ACKNOWLEDGED");
  });

  it("acknowledged line is Singapore time", () => {
    // 08:05 UTC = 4:05 pm in Singapore.
    assert.equal(acknowledgedLine("2026-12-03T08:05:00Z"), "Acknowledged on 3 Dec 2026, 4:05 pm");
    // 17:30 UTC on the 31st = 1:30 am on 1 Jan in Singapore.
    assert.equal(formatSgtDateTime("2026-12-31T17:30:00+00:00"), "1 Jan 2027, 1:30 am");
    assert.equal(formatSgtDateTime("2026-06-01T04:00:00Z"), "1 Jun 2026, 12:00 pm");
    assert.equal(formatSgtDateTime("2026-06-01T16:00:00Z"), "2 Jun 2026, 12:00 am");
    assert.equal(formatSgtDateTime("not a date"), "");
  });
});

describe("redirect after login", () => {
  it("sends a signed-out rider to /login carrying this page", () => {
    const path = loginPathFor(announcementPath(A1));
    assert.equal(path, `/login?next=${encodeURIComponent(`/announcements/${A1}`)}`);
    // What the login page receives (searchParams are decoded) passes its own check unchanged.
    const next = new URL(path, "https://partner.example").searchParams.get("next");
    assert.equal(safeRedirectPath(next, "/"), `/announcements/${A1}`);
  });

  it("only ever carries an internal path", () => {
    for (const bad of ["https://evil.com", "//evil.com", "/\\evil.com", "@evil.com", "javascript:alert(1)", "/%2F%2Fevil.com", "", null, 42]) {
      assert.equal(loginPathFor(bad), "/login", String(bad));
    }
  });

  it("an id with odd characters can't escape the site", () => {
    for (const id of ["../../evil", "x@evil.com", "//evil.com", "a b"]) {
      const path = loginPathFor(announcementPath(id));
      const next = new URL(path, "https://partner.example").searchParams.get("next");
      const target = new URL(safeRedirectPath(next, "/"), "https://partner.example");
      assert.equal(target.host, "partner.example", id);
    }
  });
});

describe("loadAnnouncementPage", () => {
  const announcement = { id: A1, title: "Hello", body: "Body", published_at: "2026-12-01T00:00:00Z" };

  it("signed in but not a rider: not-rider, and the announcement is never read", async () => {
    for (const role of ["customer", "cook", "admin"]) {
      const { client, calls } = fakeClient({ profiles: { data: { role }, error: null } });
      assert.deepEqual(await loadAnnouncementPage(client, RIDER, A1), { kind: "not-rider" });
      assert.deepEqual(calls.from, ["profiles"]);
    }
    const { client } = fakeClient({ profiles: { data: null, error: null } });
    assert.deepEqual(await loadAnnouncementPage(client, RIDER, A1), { kind: "not-rider" });
    assert.equal(NOT_RIDER_MESSAGE, "This page is for riders");
  });

  it("profile read failing: error (Try again), not a wrong answer", async () => {
    const { client } = fakeClient({ profiles: { data: null, error: { message: "down" } } });
    assert.deepEqual(await loadAnnouncementPage(client, RIDER, A1), { kind: "error" });
  });

  it("no row (wrong id, unpublished, not for them): unavailable", async () => {
    const { client } = fakeClient({
      profiles: { data: { role: "rider" }, error: null },
      [ANNOUNCEMENTS_TABLE]: { data: null, error: null },
      [ACKS_TABLE]: { data: null, error: null },
    });
    assert.deepEqual(await loadAnnouncementPage(client, RIDER, A1), { kind: "unavailable" });
    assert.equal(NOT_AVAILABLE_MESSAGE, "This announcement isn't available.");
  });

  it("table doesn't exist yet: the same unavailable state, no crash", async () => {
    const { client } = fakeClient({ profiles: { data: { role: "rider" }, error: null } }); // both tables → PGRST205
    assert.deepEqual(await loadAnnouncementPage(client, RIDER, A1), { kind: "unavailable" });
    const throwing = fakeClient({
      profiles: { data: { role: "rider" }, error: null },
      [ANNOUNCEMENTS_TABLE]: () => {
        throw new Error("x");
      },
    });
    assert.deepEqual(await loadAnnouncementPage(throwing.client, RIDER, A1), { kind: "unavailable" });
  });

  it("not a uuid: unavailable without querying the table", async () => {
    const { client, calls } = fakeClient({ profiles: { data: { role: "rider" }, error: null } });
    assert.deepEqual(await loadAnnouncementPage(client, RIDER, "not-an-id"), { kind: "unavailable" });
    assert.deepEqual(calls.from, ["profiles"]);
  });

  it("found: shows it, with the rider's own acknowledgement if any", async () => {
    const { client, calls } = fakeClient({
      profiles: { data: { role: "rider" }, error: null },
      [ANNOUNCEMENTS_TABLE]: { data: announcement, error: null },
      [ACKS_TABLE]: { data: { acknowledged_at: "2026-12-02T01:00:00Z" }, error: null },
    });
    assert.deepEqual(await loadAnnouncementPage(client, RIDER, A1), { kind: "ok", announcement, acknowledgedAt: "2026-12-02T01:00:00Z" });
    assert.ok(calls.filters.includes(`${ACKS_TABLE}.rider_id=${RIDER}`));
    assert.deepEqual(calls.writes, []);
  });

  it("found, ack read fails: still shows it, with the button", async () => {
    const { client } = fakeClient({
      profiles: { data: { role: "rider" }, error: null },
      [ANNOUNCEMENTS_TABLE]: { data: announcement, error: null },
    });
    assert.deepEqual(await loadAnnouncementPage(client, RIDER, A1), { kind: "ok", announcement, acknowledgedAt: null });
  });
});

describe("acknowledging", () => {
  it("calls the RPC with p_announcement_id and never touches a table", async () => {
    const { client, calls } = fakeClient({ [`rpc:${ACKNOWLEDGE_RPC}`]: { data: "2026-12-03T08:05:00+00:00", error: null } });
    assert.deepEqual(await acknowledgeAnnouncement(client, A1), { ok: true, acknowledgedAt: "2026-12-03T08:05:00+00:00" });
    assert.deepEqual(calls.rpc, [{ fn: "acknowledge_rider_announcement", args: { p_announcement_id: A1 } }]);
    assert.deepEqual(calls.from, []);
    assert.deepEqual(calls.writes, []);
  });

  it("already acknowledged: the RPC's first time comes back as success", async () => {
    const { client } = fakeClient({ [`rpc:${ACKNOWLEDGE_RPC}`]: { data: "2026-11-30T02:00:00Z", error: null } });
    const r = await acknowledgeAnnouncement(client, A1);
    assert.ok(r.ok);
    assert.equal(acknowledgedLine(r.acknowledgedAt), "Acknowledged on 30 Nov 2026, 10:00 am");
  });

  it("failure, a throw, or an odd reply: not ok (the button stays)", async () => {
    for (const r of [{ data: null, error: { message: "nope" } }, { data: null, error: null }, { data: "garbage", error: null }]) {
      const { client } = fakeClient({ [`rpc:${ACKNOWLEDGE_RPC}`]: r });
      assert.deepEqual(await acknowledgeAnnouncement(client, A1), { ok: false });
    }
    const throwing = fakeClient({
      [`rpc:${ACKNOWLEDGE_RPC}`]: () => {
        throw new Error("x");
      },
    });
    assert.deepEqual(await acknowledgeAnnouncement(throwing.client, A1), { ok: false });
    const bad = fakeClient({});
    assert.deepEqual(await acknowledgeAnnouncement(bad.client, "x"), { ok: false });
    assert.deepEqual(bad.calls.rpc, []);
  });

  it("no source file writes to the acks table; the button goes through the RPC", () => {
    const files = [
      "src/lib/rider-announcements.ts",
      "src/lib/announcement-body.ts",
      "src/app/announcements/[id]/page.tsx",
      "src/components/AnnouncementAcknowledge.tsx",
      "src/components/RiderAnnouncementBanner.tsx",
    ];
    for (const f of files) {
      const src = readFileSync(f, "utf8");
      assert.doesNotMatch(src, /\.(insert|upsert|update|delete)\s*\(/, f);
    }
    const button = readFileSync("src/components/AnnouncementAcknowledge.tsx", "utf8");
    assert.match(button, /acknowledgeAnnouncement\(/);
    assert.doesNotMatch(button, /\.from\(/);
    assert.doesNotMatch(button, /disabled=\{false\}/);
    assert.match(button, /disabled=\{sending\}/);
  });
});

describe("home banner", () => {
  const list = [
    { id: A1, title: "Old", published_at: "2026-11-01T00:00:00Z" },
    { id: A2, title: "Newest", published_at: "2026-12-01T00:00:00Z" },
    { id: A3, title: "Middle", published_at: "2026-11-15T00:00:00Z" },
  ];

  it("picks the newest unacknowledged announcement", () => {
    assert.equal(pickUnacknowledged(list, [])?.id, A2);
    assert.equal(pickUnacknowledged(list, [A2])?.id, A3);
    assert.equal(pickUnacknowledged(list, [A2, A3])?.id, A1);
  });

  it("nothing when all are acknowledged or there are none", () => {
    assert.equal(pickUnacknowledged(list, [A1, A2, A3]), null);
    assert.equal(pickUnacknowledged([], []), null);
    assert.equal(pickUnacknowledged(null, null), null);
  });

  it("loads via RLS-limited reads and returns the one to show", async () => {
    const { client, calls } = fakeClient({
      [ANNOUNCEMENTS_TABLE]: { data: list, error: null },
      [ACKS_TABLE]: { data: [{ announcement_id: A2 }], error: null },
    });
    assert.equal((await loadUnacknowledgedAnnouncement(client))?.id, A3);
    assert.deepEqual(calls.writes, []);
  });

  it("any failed lookup shows nothing", async () => {
    const missing = fakeClient({}); // tables not there yet
    assert.equal(await loadUnacknowledgedAnnouncement(missing.client), null);
    const acksFail = fakeClient({ [ANNOUNCEMENTS_TABLE]: { data: list, error: null }, [ACKS_TABLE]: { data: null, error: { message: "x" } } });
    assert.equal(await loadUnacknowledgedAnnouncement(acksFail.client), null);
    const throwing = fakeClient({
      [ANNOUNCEMENTS_TABLE]: () => {
        throw new Error("x");
      },
      [ACKS_TABLE]: { data: [], error: null },
    });
    assert.equal(await loadUnacknowledgedAnnouncement(throwing.client), null);
  });

  it("a lookup that never answers gives up (null), it doesn't hang", async () => {
    const hanging = {
      from: () => {
        const b: Record<string, unknown> = {};
        for (const m of ["select", "order", "limit", "abortSignal", "returns", "eq"]) b[m] = () => b;
        b.then = () => new Promise(() => {});
        return b;
      },
    };
    assert.equal(await loadUnacknowledgedAnnouncement(hanging as never, 20), null);
  });

  it("is loaded in the browser after render, only on the rider dashboard", () => {
    const banner = readFileSync("src/components/RiderAnnouncementBanner.tsx", "utf8");
    assert.match(banner, /^"use client";/);
    assert.match(banner, /useEffect\(/);
    const shell = readFileSync("src/components/PartnerShell.tsx", "utf8");
    assert.match(shell, /\{!isCook && <RiderAnnouncementBanner \/>\}/);
    // The home page itself doesn't wait on it.
    assert.doesNotMatch(readFileSync("src/app/page.tsx", "utf8"), /announcement/i);
  });
});
