import { PendingLabel } from "./Pending";
import { formatSgTime } from "@/lib/delivery-handover";
import {
  RIDER_MONEY_COPY,
  distanceText,
  earnsBreakdown,
  formatSgd,
  itemCountText,
  type JobMoneyResult,
} from "@/lib/rider-money";

/**
 * What the rider earns on a job and what the order is worth, on the job card
 * (before accepting) and on their active job (after). From
 * get_delivery_job_money: never an address or a phone number. If the amounts
 * can't be loaded the card says so, with Retry: it never just hides them.
 * The shop's message is plain text (React escapes it; nothing is linked).
 */
export function RiderJobMoney({
  result,
  onRetry,
  retrying,
  disabled,
}: {
  result: JobMoneyResult;
  onRetry: () => void;
  retrying: boolean;
  disabled: boolean;
}) {
  if (result.status !== "ok") {
    return (
      <div role="alert" className="mt-3 rounded-xl px-3 py-2 text-xs font-semibold" style={{ background: "#FEF3C7", color: "#92400E" }} data-testid="rider-money-error">
        <p>{result.status === "error" ? RIDER_MONEY_COPY.loadFailed : RIDER_MONEY_COPY.unavailable}</p>
        <button type="button" onClick={onRetry} disabled={disabled} className="mt-1.5 rounded-lg bg-white px-3 py-1.5 font-bold disabled:opacity-60" style={{ color: "var(--kb-purple)" }}>
          <PendingLabel pending={retrying} pendingText="Loading…">{RIDER_MONEY_COPY.retry}</PendingLabel>
        </button>
      </div>
    );
  }

  const m = result.money;
  const discount = Number(m.discount_total);
  const facts = [itemCountText(m.item_count), distanceText(m.distance_km), m.ready_at ? `Food ready at ${formatSgTime(m.ready_at)}` : null].filter(Boolean);
  const note = m.merchant_note?.trim();

  return (
    <div className="mt-3 rounded-xl border p-3" style={{ borderColor: "#E8DFFF", background: "linear-gradient(135deg,#F4EEFF 0%,#FFFFFF 100%)" }} data-testid="rider-money">
      <p className="text-[10px] font-bold uppercase tracking-[0.12em]" style={{ color: "var(--kb-purple)" }}>{RIDER_MONEY_COPY.riderEarns}</p>
      <p className="text-2xl font-bold leading-tight" style={{ color: "var(--kb-purple)" }} data-testid="rider-earns">
        {formatSgd(m.rider_earns)}
      </p>
      <p className="text-[11px]" style={{ color: "var(--kb-ink-soft)" }}>{earnsBreakdown(m)}</p>

      <p className="mt-2.5 text-[10px] font-bold uppercase tracking-[0.12em]" style={{ color: "var(--kb-ink-soft)" }}>{RIDER_MONEY_COPY.orderHeading}</p>
      <div className="mt-0.5 space-y-0.5 text-xs" style={{ color: "var(--kb-ink-soft)" }}>
        <div className="flex justify-between">
          <span>{RIDER_MONEY_COPY.foodSubtotal}</span>
          <span>{formatSgd(m.food_subtotal)}</span>
        </div>
        {discount > 0 && (
          <div className="flex justify-between" style={{ color: "var(--kb-green-deep)" }}>
            <span>{RIDER_MONEY_COPY.deal}</span>
            <span>-{formatSgd(discount)}</span>
          </div>
        )}
        <div className="flex justify-between">
          <span>{RIDER_MONEY_COPY.deliveryFee}</span>
          <span>{formatSgd(m.delivery_fee)}</span>
        </div>
        <div className="flex justify-between border-t pt-1 font-bold" style={{ borderColor: "#E8DFFF", color: "var(--kb-ink)" }}>
          <span>{RIDER_MONEY_COPY.orderTotal}</span>
          <span>{formatSgd(m.order_total)}</span>
        </div>
        <p className="text-[11px]">{RIDER_MONEY_COPY.orderTotalHint}</p>
      </div>
      <p className="mt-1.5 text-xs font-semibold" style={{ color: "var(--kb-ink)" }}>{facts.join(" · ")}</p>

      {note && (
        <p className="mt-2 whitespace-pre-wrap break-words rounded-lg px-2 py-1.5 text-xs" style={{ background: "#FEF3C7", color: "#92400E" }} data-testid="rider-shop-message">
          <span className="font-semibold">{RIDER_MONEY_COPY.shopMessage}:</span> {note}
        </p>
      )}
    </div>
  );
}
