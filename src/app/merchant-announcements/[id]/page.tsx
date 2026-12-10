import Link from "next/link";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { RetryScreen } from "@/components/RetryScreen";
import { StatusScreen } from "@/components/StatusScreen";
import { TopBar } from "@/components/TopBar";
import { BottomNav } from "@/components/BottomNav";
import { MerchantAnnouncementDismiss } from "@/components/MerchantAnnouncementDismiss";
import { AnnouncementBody } from "@/lib/announcement-body";
import { loadUser } from "@/lib/partner-state";
import { LOAD_ERROR_COPY } from "@/lib/onboarding-copy";
import { loginPathFor } from "@/lib/rider-announcements";
import {
  NOT_AVAILABLE_MESSAGE,
  NOT_MERCHANT_MESSAGE,
  loadMerchantAnnouncementPage,
  merchantAnnouncementPath,
} from "@/lib/merchant-announcements";

export default async function MerchantAnnouncementPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const supabase = await createClient();
  const auth = await loadUser(supabase);
  if (!auth.ok) return <RetryScreen title={LOAD_ERROR_COPY.title} message={LOAD_ERROR_COPY.message} />;

  // Signed out: sign in, then come straight back here (/login?next=, checked by safeRedirectPath).
  if (!auth.user) redirect(loginPathFor(merchantAnnouncementPath(id)));

  const state = await loadMerchantAnnouncementPage(supabase, auth.user.id, id);
  const home = (
    <Link href="/" className="font-semibold underline" style={{ color: "var(--kb-purple)" }}>
      Back to home
    </Link>
  );

  switch (state.kind) {
    case "error":
      return <RetryScreen title={LOAD_ERROR_COPY.title} message={LOAD_ERROR_COPY.message} />;
    case "not-merchant":
      return <StatusScreen title={NOT_MERCHANT_MESSAGE}>{home}</StatusScreen>;
    case "unavailable":
      return <StatusScreen title={NOT_AVAILABLE_MESSAGE}>{home}</StatusScreen>;
    case "ok": {
      const { announcement, dismissedAt } = state;
      return (
        <div className="partner-dashboard min-h-page pb-28">
          <header className="mx-auto max-w-2xl px-4 pt-3 sm:px-6">
            <TopBar isCook />
          </header>
          <main className="mx-auto max-w-2xl px-4 pb-8 pt-4 sm:px-6">
            <article className="partner-surface rounded-[28px] p-5 sm:p-7">
              {/* The body carries its own headline: the title is for screen readers only. */}
              <h1 className="sr-only">{announcement.title}</h1>
              <AnnouncementBody body={announcement.body} />
              <div className="mt-8">
                <MerchantAnnouncementDismiss announcementId={announcement.id} initialDismissedAt={dismissedAt} />
              </div>
            </article>
          </main>
          <BottomNav />
        </div>
      );
    }
  }
}
