"use client";

import { useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { Spinner } from "./Pending";
import { Toggle } from "./Toggle";
import { PAUSE_NOT_FOUND, SHOP_PAUSE_COPY, describeQuickSaveResult } from "@/lib/shop-availability";

/**
 * "Taking orders" / "Paused" at the top of the cook's kitchen page. Saves at
 * once with its own update of kitchens.accepting_orders only: never through
 * the kitchen form's save (which always sets is_live back to true). Only
 * rendered when accepting_orders could be read (see loadAcceptingOrders).
 */
export function ShopPauseSwitch({ userId, initial }: { userId: string; initial: boolean }) {
  const supabase = createClient();
  const [accepting, setAccepting] = useState(initial);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function toggle() {
    if (pending) return;
    const next = !accepting;
    setPending(true);
    setError(null);
    const { data, error: updateError } = await supabase
      .from("kitchens")
      .update({ accepting_orders: next })
      .eq("id", userId)
      .select("id");
    setPending(false);
    const message = describeQuickSaveResult(updateError, data, PAUSE_NOT_FOUND);
    if (message) {
      if (updateError) console.error("ShopPauseSwitch: couldn't change accepting_orders", updateError);
      setError(message);
      return;
    }
    setAccepting(next);
  }

  return (
    <section
      aria-label="Taking orders"
      data-testid="shop-pause"
      className="mb-5 rounded-[22px] border p-4 text-left"
      style={
        accepting
          ? { borderColor: "var(--kb-line)", background: "white" }
          : { borderColor: "rgba(239,68,68,0.45)", background: "rgba(239,68,68,0.08)" }
      }
    >
      <div className="flex items-center gap-2">
        <Toggle label={accepting ? SHOP_PAUSE_COPY.on : SHOP_PAUSE_COPY.off} checked={accepting} disabled={pending} onChange={() => void toggle()} />
        {pending && <Spinner size={12} />}
      </div>
      <p className="mt-1 text-sm leading-6" style={{ color: "var(--kb-ink-soft)" }}>
        {accepting ? SHOP_PAUSE_COPY.hintOn : SHOP_PAUSE_COPY.hintOff}
      </p>
      {error && (
        <p role="alert" className="mt-1 text-sm font-medium" style={{ color: "var(--kb-danger)" }}>
          {error}
        </p>
      )}
    </section>
  );
}
