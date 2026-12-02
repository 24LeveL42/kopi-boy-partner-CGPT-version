"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { announcementPath, loadUnacknowledgedAnnouncement, type BannerAnnouncement } from "@/lib/rider-announcements";

/**
 * A small link to the newest published announcement the rider hasn't
 * acknowledged. Read in the browser after the dashboard has rendered, so it
 * never delays the page, the deliveries panel or order notifications. Any
 * failure (or nothing to acknowledge) shows nothing.
 */
export function RiderAnnouncementBanner() {
  const [announcement, setAnnouncement] = useState<BannerAnnouncement | null>(null);

  useEffect(() => {
    let cancelled = false;
    loadUnacknowledgedAnnouncement(createClient())
      .then((a) => {
        if (!cancelled) setAnnouncement(a);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  if (!announcement) return null;

  return (
    <Link
      href={announcementPath(announcement.id)}
      className="flex min-h-11 items-center justify-between gap-3 rounded-[18px] border px-4 py-2.5 text-sm"
      style={{ borderColor: "rgba(124,58,237,0.18)", background: "rgba(124,58,237,0.05)", color: "var(--kb-ink)" }}
    >
      <span className="min-w-0 truncate">
        <span className="font-bold" style={{ color: "var(--kb-purple)" }}>New announcement:</span> {announcement.title}
      </span>
      <span aria-hidden="true" className="shrink-0 font-bold" style={{ color: "var(--kb-purple)" }}>›</span>
    </Link>
  );
}
