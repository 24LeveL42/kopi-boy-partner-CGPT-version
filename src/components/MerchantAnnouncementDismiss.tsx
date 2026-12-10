"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import {
  DISMISS_BUTTON_LABEL,
  DISMISS_FAILED_MESSAGE,
  MERCHANT_ANNOUNCEMENTS_PATH,
  PAST_TITLE,
  dismissMerchantAnnouncement,
  dismissedLine,
} from "@/lib/merchant-announcements";

/**
 * The Dismiss button. Its only write is the dismiss_merchant_announcement
 * RPC (dismissMerchantAnnouncement); once it succeeds, or if the merchant
 * had already dismissed it, the button is replaced by "Dismissed on …"
 * (Singapore time). The announcement stays readable under Past announcements.
 */
export function MerchantAnnouncementDismiss({ announcementId, initialDismissedAt }: { announcementId: string; initialDismissedAt: string | null }) {
  const [dismissedAt, setDismissedAt] = useState<string | null>(initialDismissedAt);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Blocks a second tap before React re-renders with the button disabled.
  const inFlight = useRef(false);

  async function dismiss() {
    if (inFlight.current || dismissedAt) return;
    inFlight.current = true;
    setSending(true);
    setError(null);
    const result = await dismissMerchantAnnouncement(createClient(), announcementId);
    if (result.ok) setDismissedAt(result.dismissedAt);
    else setError(DISMISS_FAILED_MESSAGE);
    setSending(false);
    inFlight.current = false;
  }

  if (dismissedAt) {
    return (
      <div className="space-y-3 text-center">
        <p role="status" className="rounded-2xl px-4 py-3 text-sm font-bold" style={{ background: "var(--kb-mint)", color: "var(--kb-green-deep)" }}>
          {dismissedLine(dismissedAt)}
        </p>
        <Link href={MERCHANT_ANNOUNCEMENTS_PATH} className="text-sm font-semibold underline" style={{ color: "var(--kb-purple)" }}>
          {PAST_TITLE}
        </Link>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {error && (
        <p role="alert" className="rounded-2xl px-4 py-3 text-sm font-semibold" style={{ background: "rgba(239,68,68,0.08)", color: "var(--kb-danger)" }}>
          {error}
        </p>
      )}
      <button
        type="button"
        onClick={dismiss}
        disabled={sending}
        aria-busy={sending}
        className="partner-primary inline-flex min-h-12 w-full items-center justify-center rounded-2xl px-5 text-base font-bold disabled:opacity-60"
      >
        {DISMISS_BUTTON_LABEL}
      </button>
    </div>
  );
}
