import { OrderDeliveryInfo } from "@/components/OrderDeliveryInfo";
import { PendingLabel } from "@/components/Pending";
import { RiderJobDestination } from "@/components/RiderJobDestination";
import { DROP_OFF_COPY, type RiderDropOff as RiderDropOffState } from "@/lib/rider-dropoff";
import type { JobDestination } from "@/lib/rider-destination";

/**
 * The rider's own accepted job: "Deliver to" locked, unlocked or failed (see rider-dropoff.ts).
 * While locked, `destination` (postal code and street) is shown when it loaded.
 */
export function RiderDropOff({
  dropOff,
  destination,
  onRetry,
  retrying,
  disabled,
}: {
  dropOff: RiderDropOffState;
  destination?: JobDestination | null;
  onRetry: () => void;
  retrying: boolean;
  disabled: boolean;
}) {
  if (dropOff.state === "failed") {
    return (
      <div className="mt-3 rounded-xl p-3 text-xs" style={{ background: "#FEF0F0", color: "#B42318" }} role="alert" data-testid="rider-dropoff-failed">
        <p className="font-semibold">{DROP_OFF_COPY.failed}</p>
        <button
          type="button"
          onClick={onRetry}
          disabled={disabled}
          className="mt-2 rounded-full bg-white px-3 py-1.5 text-xs font-semibold disabled:opacity-60"
          style={{ color: "#B42318" }}
        >
          <PendingLabel pending={retrying} pendingText="Loading…">{DROP_OFF_COPY.retry}</PendingLabel>
        </button>
      </div>
    );
  }

  if (dropOff.state === "locked") {
    return (
      <div data-testid="rider-dropoff-locked">
        <RiderJobDestination
          details={destination || dropOff.showArea ? dropOff.area : null}
          destination={destination ?? null}
          fallbackNote={
            <p className="mt-2 rounded-xl px-3 py-2 text-xs" style={{ background: "var(--kb-cream)", color: "var(--kb-ink-soft)" }} role="status">
              🔒 {DROP_OFF_COPY.locked}
            </p>
          }
        />
      </div>
    );
  }

  return (
    <div data-testid="rider-dropoff-unlocked">
      <OrderDeliveryInfo details={dropOff.details} />
      {dropOff.mapsUrl && (
        // Same look as the kitchen's "Open in Google Maps" link above it.
        <p className="mt-1">
          <a href={dropOff.mapsUrl} target="_blank" rel="noopener noreferrer" className="text-xs font-semibold" style={{ color: "var(--kb-purple)" }}>
            {DROP_OFF_COPY.maps}
          </a>
        </p>
      )}
    </div>
  );
}
