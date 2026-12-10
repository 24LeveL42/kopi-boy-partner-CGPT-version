"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { MERCHANT_ANNOUNCEMENTS_PATH, PAST_TITLE, bannerLabel, loadMerchantBanner, merchantAnnouncementPath, type MerchantBanner } from "@/lib/merchant-announcements";

/**
 * A small link to the newest merchant announcement not yet dismissed (or to
 * the list when there are several); when all are dismissed, a quiet link to
 * Past announcements. Read in the browser after the dashboard
 * has rendered, so it never delays the page or the orders panel. Any failure
 * (or nothing new) shows nothing.
 */
export function MerchantAnnouncementBanner() {
  const [banner, setBanner] = useState<MerchantBanner | null>(null);

  useEffect(() => {
    let cancelled = false;
    loadMerchantBanner(createClient())
      .then((b) => {
        if (!cancelled) setBanner(b);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  if (!banner) return null;

  if (!banner.newest) {
    // Everything dismissed: only a quiet way back to Past announcements.
    return (
      <Link href={MERCHANT_ANNOUNCEMENTS_PATH} className="block px-1 text-sm font-semibold underline" style={{ color: "var(--kb-purple)" }}>
        {PAST_TITLE}
      </Link>
    );
  }

  return (
    <Link
      href={banner.count > 1 ? MERCHANT_ANNOUNCEMENTS_PATH : merchantAnnouncementPath(banner.newest.id)}
      className="flex min-h-11 items-center justify-between gap-3 rounded-[18px] border px-4 py-2.5 text-sm"
      style={{ borderColor: "rgba(124,58,237,0.18)", background: "rgba(124,58,237,0.05)", color: "var(--kb-ink)" }}
    >
      <span className="min-w-0 truncate">
        <span className="font-bold" style={{ color: "var(--kb-purple)" }}>{bannerLabel(banner.count)}:</span> {banner.newest.title}
      </span>
      <span aria-hidden="true" className="shrink-0 font-bold" style={{ color: "var(--kb-purple)" }}>›</span>
    </Link>
  );
}
