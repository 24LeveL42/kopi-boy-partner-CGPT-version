import { createElement, Fragment, type ReactNode } from "react";
import { parseAnnouncementBody, type InlinePart } from "./rider-announcements.ts";

/**
 * Renders an announcement body (the Markdown subset parsed in
 * rider-announcements.ts) as React elements. Every piece of text is passed
 * to React as a string child, so it is always escaped: the database text is
 * never treated as HTML (no raw-HTML injection anywhere).
 *
 * The page title is the <h1>, so body headings start one level down:
 * "#" → h2, "##" → h3, "###" → h4.
 *
 * Plain .ts (createElement, no JSX) so `node --test` can render it.
 */

const HEADING_TAG = { h1: "h2", h2: "h3", h3: "h4" } as const;
const HEADING_CLASS = {
  h1: "mt-6 font-display text-xl font-bold tracking-tight first:mt-0",
  h2: "mt-5 font-display text-lg font-bold first:mt-0",
  h3: "mt-4 text-base font-bold first:mt-0",
} as const;

function inline(parts: InlinePart[]): ReactNode[] {
  return parts.map((p, i) => (p.kind === "bold" ? createElement("strong", { key: i }, p.text) : createElement(Fragment, { key: i }, p.text)));
}

export function AnnouncementBody({ body }: { body: string | null | undefined }) {
  const blocks = parseAnnouncementBody(body);
  return createElement(
    "div",
    { className: "announcement-body break-words text-base leading-7", style: { color: "var(--kb-ink)" } },
    blocks.map((block, i) => {
      if (block.kind === "p") {
        const children: ReactNode[] = [];
        block.lines.forEach((line, j) => {
          if (j > 0) children.push(createElement("br", { key: `br${j}` }));
          children.push(createElement(Fragment, { key: `l${j}` }, ...inline(line)));
        });
        return createElement("p", { key: i, className: "mt-4 first:mt-0" }, ...children);
      }
      return createElement(HEADING_TAG[block.kind], { key: i, className: HEADING_CLASS[block.kind] }, ...inline(block.parts));
    }),
  );
}
