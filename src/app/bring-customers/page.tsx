import Link from "next/link";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { RetryScreen } from "@/components/RetryScreen";
import { StatusScreen } from "@/components/StatusScreen";
import { TopBar } from "@/components/TopBar";
import { BottomNav } from "@/components/BottomNav";
import { loadUser } from "@/lib/partner-state";
import { LOAD_ERROR_COPY } from "@/lib/onboarding-copy";
import { loginPathFor } from "@/lib/rider-announcements";
import { BRING_CUSTOMERS_PATH, NOT_MERCHANT_MESSAGE, loadBringCustomers } from "@/lib/merchant-referrals";
import { BringCustomersComingSoon, BringCustomersPanel } from "@/lib/bring-customers-view";

/** "Bring customers": a merchant's own referral code, link and numbers. Merchants (role cook) only. */
export default async function BringCustomersPage() {
  const supabase = await createClient();
  const auth = await loadUser(supabase);
  if (!auth.ok) return <RetryScreen title={LOAD_ERROR_COPY.title} message={LOAD_ERROR_COPY.message} />;
  if (!auth.user) redirect(loginPathFor(BRING_CUSTOMERS_PATH));

  const state = await loadBringCustomers(supabase, auth.user.id);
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
        {state.kind === "on" ? <BringCustomersPanel code={state.code} stats={state.stats} /> : <BringCustomersComingSoon />}
      </main>
      <BottomNav />
    </div>
  );
}
