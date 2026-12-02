"use client";

import { useRef, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { ACK_BUTTON_LABEL, ACK_FAILED_MESSAGE, acknowledgeAnnouncement, acknowledgedLine } from "@/lib/rider-announcements";

/**
 * The acknowledge button. Its only write is the
 * acknowledge_rider_announcement RPC (acknowledgeAnnouncement); once it
 * succeeds, or if the rider had already acknowledged, the button is replaced
 * by "Acknowledged on …" (Singapore time).
 */
export function AnnouncementAcknowledge({ announcementId, initialAcknowledgedAt }: { announcementId: string; initialAcknowledgedAt: string | null }) {
  const [acknowledgedAt, setAcknowledgedAt] = useState<string | null>(initialAcknowledgedAt);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Blocks a second tap before React re-renders with the button disabled.
  const inFlight = useRef(false);

  async function acknowledge() {
    if (inFlight.current || acknowledgedAt) return;
    inFlight.current = true;
    setSending(true);
    setError(null);
    const result = await acknowledgeAnnouncement(createClient(), announcementId);
    if (result.ok) setAcknowledgedAt(result.acknowledgedAt);
    else setError(ACK_FAILED_MESSAGE);
    setSending(false);
    inFlight.current = false;
  }

  if (acknowledgedAt) {
    return (
      <p role="status" className="rounded-2xl px-4 py-3 text-center text-sm font-bold" style={{ background: "var(--kb-mint)", color: "var(--kb-green-deep)" }}>
        {acknowledgedLine(acknowledgedAt)}
      </p>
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
        onClick={acknowledge}
        disabled={sending}
        aria-busy={sending}
        className="partner-primary inline-flex min-h-12 w-full items-center justify-center rounded-2xl px-5 text-base font-bold disabled:opacity-60"
      >
        {ACK_BUTTON_LABEL}
      </button>
    </div>
  );
}
