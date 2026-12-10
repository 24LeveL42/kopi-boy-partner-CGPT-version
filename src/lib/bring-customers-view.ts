"use client";

import { createElement, useState } from "react";
import { copyText, legacyCopy } from "./copy-link.ts";
import {
  COMING_SOON_MESSAGE,
  COMING_SOON_TITLE,
  EXPLANATION,
  PAGE_TITLE,
  TILES,
  shareLink,
  whatsappUrl,
  type ReferralStats,
} from "./merchant-referrals.ts";

/**
 * The /bring-customers cards. Plain .ts (createElement, no JSX) so
 * `node --test` can render both states. Only the merchant's own code and
 * numbers are shown: never any customer name or detail.
 */

const ink = { color: "var(--kb-ink)" };
const soft = { color: "var(--kb-ink-soft)" };
const purple = { color: "var(--kb-purple)" };

function Heading() {
  return createElement("h1", { className: "font-display text-xl font-bold", style: ink }, PAGE_TITLE);
}

/** Feature switched off: a friendly card, never an error. */
export function BringCustomersComingSoon() {
  return createElement(
    "section",
    { className: "partner-surface rounded-[28px] p-5 sm:p-7", "data-testid": "referrals-coming-soon" },
    createElement(Heading),
    createElement(
      "div",
      { className: "mt-4 rounded-2xl p-4", style: { background: "var(--kb-tint)" } },
      createElement("p", { className: "text-xs font-bold uppercase tracking-[0.14em]", style: purple }, COMING_SOON_TITLE),
      createElement("p", { className: "mt-2 text-base leading-7", style: ink }, COMING_SOON_MESSAGE),
    ),
  );
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  async function copy() {
    const ok = await copyText(text, { clipboard: typeof navigator !== "undefined" ? navigator.clipboard : null, legacyCopy });
    setState(ok ? "copied" : "failed");
    setTimeout(() => setState("idle"), 2000);
  }
  return createElement(
    "button",
    {
      type: "button",
      onClick: copy,
      "aria-label": label,
      className: "inline-flex min-h-11 shrink-0 items-center justify-center rounded-2xl border bg-white px-4 text-sm font-bold",
      style: { color: "var(--kb-purple)", borderColor: "var(--kb-line)" },
    },
    state === "copied" ? "Copied" : state === "failed" ? "Couldn't copy" : "Copy",
  );
}

export function BringCustomersPanel({ code, stats }: { code: string; stats: ReferralStats }) {
  const link = shareLink(code);
  return createElement(
    "div",
    { className: "space-y-5", "data-testid": "referrals-on" },
    createElement(
      "section",
      { className: "partner-surface rounded-[28px] p-5 sm:p-7" },
      createElement(Heading),
      createElement("p", { className: "mt-3 text-base leading-7", style: soft, "data-testid": "referrals-explanation" }, EXPLANATION),

      createElement("p", { className: "mt-5 text-xs font-bold uppercase tracking-[0.14em]", style: purple }, "Your code"),
      createElement(
        "div",
        { className: "mt-2 flex items-center justify-between gap-3" },
        createElement("p", { className: "font-display text-4xl font-bold tracking-widest sm:text-5xl", style: ink, "data-testid": "referral-code" }, code),
        createElement(CopyButton, { text: code, label: "Copy code" }),
      ),

      createElement("p", { className: "mt-5 text-xs font-bold uppercase tracking-[0.14em]", style: purple }, "Your link"),
      createElement(
        "div",
        { className: "mt-2 flex items-center justify-between gap-3 rounded-2xl border px-4 py-2", style: { borderColor: "var(--kb-line)" } },
        createElement("p", { className: "min-w-0 break-all text-sm font-semibold", style: ink, "data-testid": "referral-link" }, link),
        createElement(CopyButton, { text: link, label: "Copy link" }),
      ),

      createElement(
        "a",
        {
          href: whatsappUrl(code),
          target: "_blank",
          rel: "noopener noreferrer",
          className: "partner-primary mt-5 inline-flex min-h-12 w-full items-center justify-center rounded-2xl px-5 text-base font-bold",
          "data-testid": "share-whatsapp",
        },
        "Share on WhatsApp",
      ),
    ),

    createElement(
      "section",
      { className: "partner-surface rounded-[28px] p-5 sm:p-7" },
      createElement(
        "ul",
        { className: "grid grid-cols-2 gap-3" },
        TILES.map((t) =>
          createElement(
            "li",
            { key: t.key, className: "rounded-2xl border p-4", style: { borderColor: "var(--kb-line)" }, "data-testid": `tile-${t.key}` },
            createElement("p", { className: "text-xs font-bold uppercase tracking-[0.12em]", style: purple }, t.label),
            createElement("p", { className: "mt-1 font-display text-3xl font-bold", style: ink }, String(stats[t.key])),
          ),
        ),
      ),
      createElement(
        "ul",
        { className: "mt-4 space-y-1 text-xs leading-5", style: soft },
        TILES.map((t) => createElement("li", { key: t.key }, t.note)),
      ),
    ),
  );
}
