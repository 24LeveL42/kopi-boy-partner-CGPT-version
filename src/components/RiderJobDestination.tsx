import { OrderDeliveryInfo } from "@/components/OrderDeliveryInfo";
import type { OrderDeliveryDetails } from "@/lib/order-delivery";
import { DESTINATION_NOTE, destinationLabel, type JobDestination } from "@/lib/rider-destination";

/**
 * "Deliver to" before the shop hands over the food (open job cards, and the
 * rider's own job until "Handed to rider"): the postal code and street, then
 * the note that the rest comes later. Without a destination (SQL not
 * installed, load failed, old order) it shows exactly what it showed before:
 * the postal sector from `details`, or nothing.
 */
export function RiderJobDestination({
  details,
  destination,
  fallbackNote,
}: {
  details: OrderDeliveryDetails | null;
  destination: JobDestination | null;
  /** Shown under the old sector-only view (the rider's own job had its own note before). */
  fallbackNote?: React.ReactNode;
}) {
  if (!destination) {
    return (
      <>
        {details && <OrderDeliveryInfo details={details} />}
        {fallbackNote}
      </>
    );
  }

  const label = destinationLabel(destination);
  return (
    <div data-testid="rider-job-destination">
      {details ? (
        <OrderDeliveryInfo details={details} deliverTo={label} />
      ) : (
        <div className="mt-3 rounded-xl p-3 text-xs" style={{ background: "var(--kb-field)", color: "var(--kb-ink)" }}>
          <p className="text-[10px] font-bold uppercase tracking-[0.12em]" style={{ color: "var(--kb-ink-soft)" }}>Deliver to</p>
          <p className="font-semibold">{label}</p>
        </div>
      )}
      <p className="mt-2 rounded-xl px-3 py-2 text-xs" style={{ background: "var(--kb-cream)", color: "var(--kb-ink-soft)" }} role="status">
        🔒 {DESTINATION_NOTE}
      </p>
    </div>
  );
}
