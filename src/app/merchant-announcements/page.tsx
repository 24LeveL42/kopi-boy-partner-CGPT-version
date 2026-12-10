import Link from "next/link";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { RetryScreen } from "@/components/RetryScreen";
import { StatusScreen } from "@/components/StatusScreen";
import { TopBar } from "@/components/TopBar";
import { BottomNav } from "@/components/BottomNav";
import { loadUser } from "@/lib/partner-state";
import { LOAD_ERROR_COPY } from "@/lib/onboarding-copy";
import { formatSgtDateTime, loginPathFor } from "@/lib/rider-announcements";
import {
  LIST_TITLE,
  MERCHANT_ANNOUNCEMENTS_PATH,
  NOTHING_NEW_MESSAGE,
  NOTHING_PAST_MESSAGE,
  NOT_MERCHANT_MESSAGE,
  PAST_TITLE,
  loadMerchantAnnouncementList,
  merchantAnnouncementPath,
  type ListedAnnouncement,
} from "@/lib/merchant-announcements";

function Row({ a }: { a: ListedAnnouncement }) {
  return (
    <li>
      <Link
        href={merchantAnnouncementPath(a.id)}
        className="flex min-h-12 items-center justify-between gap-3 rounded-2xl border px-4 py-3"
        style={{ borderColor: "rgba(124,58,237,0.14)", color: "var(--kb-ink)" }}
      >
        <span className="min-w-0">
          <span className="block truncate font-semibold">{a.title}</span>
          <span className="block text-xs" style={{ color: "var(--kb-ink-soft)" }}>
            {a.dismissedAt ? `Dismissed ${formatSgtDateTime(a.dismissedAt)}` : formatSgtDateTime(a.published_at)}
          </span>
        </span>
        <span aria-hidden="true" className="shrink-0 font-bold" style={{ color: "var(--kb-purple)" }}>›</span>
      </Link>
    </li>
  );
}

/** New announcements (not dismissed) and Past announcements (dismissed; still readable). */
export default async function MerchantAnnouncementsPage() {
  const supabase = await createClient();
  const auth = await loadUser(supabase);
  if (!auth.ok) return <RetryScreen title={LOAD_ERROR_COPY.title} message={LOAD_ERROR_COPY.message} />;
  if (!auth.user) redirect(loginPathFor(MERCHANT_ANNOUNCEMENTS_PATH));

  const state = await loadMerchantAnnouncementList(supabase, auth.user.id);
  if (state.kind === "error") return <RetryScreen title={LOAD_ERROR_COPY.title} message={LOAD_ERROR_COPY.message} />;
  if (state.kind === "not-merchant") {
    return (
      <StatusScreen title={NOT_MERCHANT_MESSAGE}>
        <Link href="/" className="font-semibold underline" style={{ color: "var(--kb-purple)" }}>
          Back to home
        </Link>
      </StatusScreen>
    );
  }

  return (
    <div className="partner-dashboard min-h-page pb-28">
      <header className="mx-auto max-w-2xl px-4 pt-3 sm:px-6">
        <TopBar isCook />
      </header>
      <main className="mx-auto max-w-2xl space-y-5 px-4 pb-8 pt-4 sm:px-6">
        <section className="partner-surface rounded-[28px] p-5 sm:p-7">
          <h1 className="font-display text-xl font-bold" style={{ color: "var(--kb-ink)" }}>{LIST_TITLE}</h1>
          {state.current.length === 0 ? (
            <p className="mt-3 text-sm" style={{ color: "var(--kb-ink-soft)" }}>{NOTHING_NEW_MESSAGE}</p>
          ) : (
            <ul className="mt-4 space-y-2">
              {state.current.map((a) => (
                <Row key={a.id} a={a} />
              ))}
            </ul>
          )}
        </section>
        <section className="partner-surface rounded-[28px] p-5 sm:p-7">
          <h2 className="font-display text-lg font-bold" style={{ color: "var(--kb-ink)" }}>{PAST_TITLE}</h2>
          {state.past.length === 0 ? (
            <p className="mt-3 text-sm" style={{ color: "var(--kb-ink-soft)" }}>{NOTHING_PAST_MESSAGE}</p>
          ) : (
            <ul className="mt-4 space-y-2">
              {state.past.map((a) => (
                <Row key={a.id} a={a} />
              ))}
            </ul>
          )}
        </section>
      </main>
      <BottomNav />
    </div>
  );
}
