import { deliveryDestination, formatScheduledFor, isExpress, type OrderDeliveryDetails } from "@/lib/order-delivery";
import { SELF_COLLECT_COPY, isPickup } from "@/lib/self-collect";

/**
 * Express badge, requested time, drop-off address/unit and the customer's notes.
 * A self collect order shows its "Self collect" badge instead, with no address.
 * `deliverTo` (a rider before handover: "090001 · Telok Blangah Crescent")
 * replaces the address and leaves out the unit and notes.
 */
export function OrderDeliveryInfo({
  details,
  deliverTo,
}: {
  details: OrderDeliveryDetails & { fulfilment?: string | null };
  deliverTo?: string;
}) {
  const scheduled = Boolean(details.scheduled_for);
  const time = (
    <span className="font-semibold" style={{ color: scheduled ? "var(--kb-purple)" : "var(--kb-ink-soft)" }}>
      🕒 {formatScheduledFor(details.scheduled_for)}
    </span>
  );
  const notes = details.delivery_notes?.trim();

  if (isPickup(details)) {
    return (
      <div className="mt-3 rounded-xl p-3 text-xs" style={{ background: "var(--kb-field)", color: "var(--kb-ink)" }} data-testid="self-collect-info">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="rounded-full px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-white" style={{ background: "var(--kb-green-deep)" }}>
            🛍️ {SELF_COLLECT_COPY.badge}
          </span>
          {time}
        </div>
        {notes && (
          <p className="mt-2 rounded-lg px-2 py-1.5 font-semibold" style={{ background: "#FEF3C7", color: "#92400E" }}>
            Note: {notes}
          </p>
        )}
      </div>
    );
  }

  const destination = deliveryDestination(details);
  const address = deliverTo ?? destination.address;
  const unit = deliverTo ? null : destination.unit;
  const deliveryNotes = deliverTo ? null : destination.notes;
  return (
    <div className="mt-3 rounded-xl p-3 text-xs" style={{ background: "var(--kb-field)", color: "var(--kb-ink)" }}>
      <div className="flex flex-wrap items-center gap-1.5">
        {isExpress(details) ? (
          <span className="rounded-full px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-white" style={{ background: "var(--kb-danger)" }}>
            ⚡ Express
          </span>
        ) : (
          <span className="rounded-full bg-white px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide" style={{ color: "var(--kb-ink-soft)" }}>
            Normal delivery
          </span>
        )}
        {time}
      </div>
      <p className="mt-2 text-[10px] font-bold uppercase tracking-[0.12em]" style={{ color: "var(--kb-ink-soft)" }}>Deliver to</p>
      <p className="font-semibold">{address}</p>
      {unit && <p>Unit {unit}</p>}
      {deliveryNotes && (
        <p className="mt-1.5 rounded-lg px-2 py-1.5 font-semibold" style={{ background: "#FEF3C7", color: "#92400E" }}>
          Note: {deliveryNotes}
        </p>
      )}
    </div>
  );
}
