"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { useLiveRefresh } from "@/lib/use-live-refresh";
import { usePendingAction } from "@/lib/use-pending-action";
import { PendingLabel } from "./Pending";
import { PanelLoadError } from "./PanelLoadError";
import { retryOnce, withTimeout } from "@/lib/load-timeout";
import { SkeletonCards } from "./Skeleton";
import type { OrderWithItems } from "@/lib/types-orders";
import type { DeliveryRiderDetails } from "@/lib/types-delivery";
import { OrderDeliveryInfo } from "./OrderDeliveryInfo";
import { CookOrderCard, OrderAmounts, OrderLines, proofState, shortId, type OrderWithDelivery } from "./CookOrderCard";
import { cookCardStage, riderView } from "@/lib/cook-order-card";
import { cancelNoShow as cancelNoShowWrite, cancelReasonText, markHandedOver as markHandedOverWrite } from "@/lib/self-collect";
import { requestRider as requestRiderAction } from "@/lib/cook-order-actions";
import { markDeliveryHandedOver } from "@/lib/delivery-handover";
import { probeRiderMoney, riderMoneyInstalled, saveRiderOffer, savedOfferText, type RiderOffer } from "@/lib/rider-money";
import { cookOrderFinishedAt, cookOrderOutcome, formatFinishedAt, isCookOrderFinished, isMissingHiddenColumn, newestFirst } from "@/lib/past-orders";
import { hideAllCookOrders, hideCookOrder } from "@/lib/past-orders-actions";
import { PastOrdersSection } from "./PastOrdersSection";
import { orderTotal } from "@/lib/order-amounts";
import { isOrderOptionsUnavailable } from "@/lib/order-lines";

const PAYMENT_PROOF_BUCKET = "payment-proofs";
const PAYMENT_PROOF_URL_TTL_SECONDS = 60 * 60;

export function CookOrdersPanel({ kitchenId }: { kitchenId: string }) {
  const supabase = createClient();
  const [newOrders, setNewOrders] = useState<OrderWithItems[]>([]);
  // Every accepted order, one card each (CookOrderCard), from payment to delivery.
  const [activeOrders, setActiveOrders] = useState<OrderWithDelivery[]>([]);
  // Waiting for "Payment received" (delivery orders only: self collect pays at the shop).
  const awaitingPayment = useMemo(() => activeOrders.filter((o) => cookCardStage(o) === "unpaid"), [activeOrders]);
  // Orders the kitchen can work on: paid delivery orders, and every accepted self collect order.
  const workableOrders = activeOrders.filter((o) => cookCardStage(o) !== "unpaid");
  const [pastOrders, setPastOrders] = useState<OrderWithDelivery[]>([]);
  const [riderDetails, setRiderDetails] = useState<Record<string, DeliveryRiderDetails>>({});
  const [openChatId, setOpenChatId] = useState<string | null>(null);
  const [trackingId, setTrackingId] = useState<string | null>(null);
  const [proofUrls, setProofUrls] = useState<Record<string, string>>({});
  const requestedProofsRef = useRef(new Set<string>());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const { busy, isRunning, run } = usePendingAction();
  // Ticks so a scheduled order's "Request rider" enables on time. Only
  // drives the button — the server action and the database check the real clock.
  const [now, setNow] = useState(() => Date.now());
  // docs/supabase-rider-money.sql installed? Until then the extra / message
  // panel stays hidden and "Request rider" works exactly as before.
  const [riderMoneyReady, setRiderMoneyReady] = useState(false);

  // `silent` = live refresh: update in place without flashing the loading state.
  // One attempt; throws when the orders can't be read (see `load` below).
  const loadOnce = useCallback(async (silent?: boolean) => {
    if (silent !== true) setLoading(true);

    // Every order the cook hasn't removed from their list (cook_hidden_at,
    // docs/supabase-hide-past-orders.sql). Before that SQL runs the column
    // doesn't exist, so load without the filter rather than break the screen.
    // Likewise the add-ons picked (order_item_options): if the cook can't
    // read them, lines show without their add-on names (totals still right).
    const query = (hiddenFilter: boolean, withOptions: boolean) => {
      let q = supabase
        .from("orders")
        .select(withOptions ? "*, order_items(*, order_item_options(*)), delivery_requests(*)" : "*, order_items(*), delivery_requests(*)")
        .eq("kitchen_id", kitchenId);
      if (hiddenFilter) q = q.is("cook_hidden_at", null);
      return q.order("created_at", { ascending: true }).returns<OrderWithDelivery[]>();
    };
    let hiddenFilter = true;
    let withOptions = true;
    let { data, error: loadError } = await query(hiddenFilter, withOptions);
    for (let retry = 0; retry < 2 && loadError; retry++) {
      if (hiddenFilter && isMissingHiddenColumn(loadError, "cook_hidden_at")) hiddenFilter = false;
      else if (withOptions && isOrderOptionsUnavailable(loadError)) withOptions = false;
      else break;
      ({ data, error: loadError } = await query(hiddenFilter, withOptions));
    }

    if (loadError) throw new Error(loadError.message);

    // Finished (delivered and paid, cancelled, rejected) goes to "Past orders".
    const all = data ?? [];
    const rows = all.filter((o) => !isCookOrderFinished(o));
    setPastOrders(newestFirst(all.filter((o) => isCookOrderFinished(o)), cookOrderFinishedAt));
    setNewOrders(rows.filter((o) => o.order_status === "placed"));
    setActiveOrders(rows.filter((o) => o.order_status === "accepted"));

    // A loaded request row shows whether the columns exist; with none to look at, ask once.
    const anyRequest = all.flatMap((o) => o.delivery_requests ?? [])[0];
    setRiderMoneyReady(anyRequest ? riderMoneyInstalled(anyRequest) : await probeRiderMoney(supabase));

    // Rider profile data is intentionally protected by RLS. The RPC exposes
    // only the minimum rider details to the cook who owns this delivery.
    const acceptedRequests = rows
      .flatMap((o) => o.delivery_requests ?? [])
      .filter((r) => r.status === "accepted");
    const detailPairs = await Promise.all(acceptedRequests.map(async (r) => {
      const { data: rider } = await supabase
        .rpc("get_delivery_rider", { p_delivery_request_id: r.id })
        .maybeSingle<DeliveryRiderDetails>();
      return [r.id, rider] as const;
    }));
    const nextDetails: Record<string, DeliveryRiderDetails> = {};
    for (const [requestId, rider] of detailPairs) {
      if (rider) nextDetails[requestId] = rider;
    }
    setRiderDetails(nextDetails);
    setLoading(false);
  }, [supabase, kitchenId]);

  // Every load gets a time limit and one automatic retry. Whatever happens,
  // the skeleton ends: a load that still fails shows a message with Retry.
  const [loadFailed, setLoadFailed] = useState(false);
  const load = useCallback(async (silent?: boolean) => {
    try {
      await retryOnce(() => withTimeout(() => loadOnce(silent)));
      setLoadFailed(false);
    } catch (e) {
      console.error("CookOrdersPanel: couldn't load", e);
      setLoadFailed(true);
    } finally {
      setLoading(false);
    }
  }, [loadOnce]);

  useEffect(() => {
    // Deferred so the initial setLoading(true) inside load() doesn't run
    // synchronously as part of the effect's own commit.
    const timer = setTimeout(() => void load(), 0);
    return () => clearTimeout(timer);
  }, [load]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  useLiveRefresh(
    [
      { table: "orders", filter: `kitchen_id=eq.${kitchenId}` },
      { table: "delivery_requests", filter: `kitchen_id=eq.${kitchenId}` },
    ],
    () => void load(true)
  );

  // Sign any current payment proofs we haven't signed yet, in one batch. A
  // re-upload is a new key, so it gets signed (and shown) on the next refresh.
  useEffect(() => {
    const missing = awaitingPayment
      .filter((o) => proofState(o) === "current")
      .map((o) => o.payment_proof_path!)
      .filter((p) => !requestedProofsRef.current.has(p));
    if (missing.length === 0) return;
    for (const p of missing) requestedProofsRef.current.add(p);
    let cancelled = false;
    void supabase.storage
      .from(PAYMENT_PROOF_BUCKET)
      .createSignedUrls(missing, PAYMENT_PROOF_URL_TTL_SECONDS)
      .then(({ data }) => {
        if (cancelled || !data) return;
        const signed: Record<string, string> = {};
        for (const item of data) if (item.path && item.signedUrl) signed[item.path] = item.signedUrl;
        setProofUrls((prev) => ({ ...prev, ...signed }));
      });
    return () => {
      cancelled = true;
    };
  }, [supabase, awaitingPayment]);

  // Every order action is one guarded write, then a silent reload so the card
  // has moved on before its button re-enables.
  function act(key: string, write: () => PromiseLike<{ error: { message: string } | null }>) {
    run(key, async () => {
      setError(null);
      const { error: writeError } = await write();
      if (writeError) {
        setError(writeError.message);
        return;
      }
      await load(true);
    });
  }

  function decide(orderId: string, decision: "accepted" | "rejected") {
    act(`${orderId}:${decision}`, () =>
      supabase
        .from("orders")
        .update({ order_status: decision, decided_at: new Date().toISOString() })
        .eq("id", orderId)
        .eq("order_status", "placed") // can't decide an already-decided order
    );
  }

  function markPaid(orderId: string) {
    act(`${orderId}:paid`, () =>
      supabase
        .from("orders")
        .update({ payment_status: "paid", paid_at: new Date().toISOString() })
        .eq("id", orderId)
        .eq("order_status", "accepted")
        .eq("payment_status", "unpaid") // can't mark paid before accepted / twice
    );
  }

  // Tells the customer the money didn't arrive; they can then upload a new proof.
  function rejectProof(orderId: string) {
    act(`${orderId}:proof-rejected`, () =>
      supabase
        .from("orders")
        .update({ payment_proof_rejected_at: new Date().toISOString() })
        .eq("id", orderId)
        .eq("order_status", "accepted")
        .eq("payment_status", "unpaid") // can't reject a proof once the order is paid
    );
  }

  function startCooking(orderId: string) {
    act(`${orderId}:cook`, () =>
      supabase
        .from("orders")
        .update({ preparation_status: "preparing" })
        .eq("id", orderId)
        .eq("order_status", "accepted")
        .eq("preparation_status", "not_started") // can't start cooking before accepted / twice
    );
  }

  function markReady(orderId: string) {
    act(`${orderId}:ready`, () =>
      supabase
        .from("orders")
        .update({ preparation_status: "ready", ready_at: new Date().toISOString() })
        .eq("id", orderId)
        .eq("order_status", "accepted")
        .eq("preparation_status", "preparing") // can't skip straight from not_started / twice
    );
  }

  // Self collect writes: the database quietly keeps the old value for a change
  // it doesn't allow, so these read the row back and return a message unless
  // the change really happened (src/lib/self-collect.ts).
  function actChecked(key: string, write: () => Promise<string | null>) {
    run(key, async () => {
      setError(null);
      const message = await write();
      if (message) {
        setError(message);
        return;
      }
      await load(true);
    });
  }

  // One update: collected_at + payment received. The order then moves to Past orders.
  function markHandedOver(orderId: string) {
    actChecked(`${orderId}:collected`, () => markHandedOverWrite(supabase, kitchenId, orderId));
  }

  // The customer never came: cancel (the database records 'pickup_not_collected').
  function cancelNoShow(orderId: string) {
    actChecked(`${orderId}:no-show`, () => cancelNoShowWrite(supabase, kitchenId, orderId));
  }

  // Server action, not a browser insert: a scheduled order can only get a
  // rider from 45 minutes before its time (see rider-request.ts).
  // offer: the shop's "Extra for the rider" and message, saved with the request.
  function requestRider(orderId: string, offer?: RiderOffer) {
    run(`${orderId}:rider`, async () => {
      setError(null);
      const result = await requestRiderAction(orderId, offer ?? null);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      await load(true);
    });
  }

  // The shop confirms it handed the food to the rider. Counts only once the
  // row reads back with handed_over_at set (src/lib/delivery-handover.ts);
  // otherwise the message shows on that order's card and nothing moves.
  const [handoverErrors, setHandoverErrors] = useState<Record<string, string>>({});
  function handOver(orderId: string, requestId: string) {
    run(`${orderId}:handover`, async () => {
      setHandoverErrors((prev) => {
        const next = { ...prev };
        delete next[orderId];
        return next;
      });
      const result = await markDeliveryHandedOver(supabase, kitchenId, requestId);
      if (!result.ok) {
        setHandoverErrors((prev) => ({ ...prev, [orderId]: result.message }));
        return;
      }
      await load(true);
    });
  }

  // Raise the extra / edit the message while no rider has accepted. The
  // database re-alerts on-duty riders once per raise (at most 3 times).
  const [offerNotices, setOfferNotices] = useState<Record<string, { ok: boolean; text: string }>>({});
  function saveOffer(orderId: string, requestId: string, offer: RiderOffer, floorCents: number) {
    run(`${orderId}:offer`, async () => {
      const result = await saveRiderOffer(supabase, requestId, offer, floorCents);
      const notice = result.ok
        ? { ok: true, text: savedOfferText(result, result.extraCents > floorCents) }
        : { ok: false, text: result.message };
      setOfferNotices((prev) => ({ ...prev, [orderId]: notice }));
      await load(true);
    });
  }

  function refresh() {
    run("refresh", () => load(true));
  }

  if (loading) {
    return <SkeletonCards count={3} />;
  }

  return (
    <div className="space-y-4">
      {loadFailed && <PanelLoadError onRetry={() => run("reload", () => load())} pending={isRunning("reload")} disabled={busy} />}
      <div className="grid grid-cols-3 gap-2 sm:gap-3" aria-label="Current order summary">
        <Metric label="Needs attention" value={newOrders.length + awaitingPayment.length} tone="purple" />
        <Metric label="Preparing" value={workableOrders.filter((o) => o.preparation_status === "preparing").length} tone="teal" />
        <Metric label="Ready" value={workableOrders.filter((o) => o.preparation_status === "ready").length} tone="neutral" />
      </div>
      {error && (
        <p className="rounded-xl px-3 py-2 text-xs" style={{ background: "#FEF0F0", color: "#B42318" }}>
          {error}
        </p>
      )}

      <section>
        <h3 className="text-xs font-bold uppercase tracking-[0.12em]" style={{ color: "var(--kb-ink-soft)" }}>
          New orders
        </h3>
        {newOrders.length === 0 ? (
          <p className="mt-2 rounded-2xl bg-white p-4 text-sm" style={{ color: "var(--kb-ink-soft)" }}>
            No new orders right now.
          </p>
        ) : (
          <div className="mt-2 space-y-2">
            {newOrders.map((o) => (
              <div key={o.id} className="partner-order-card rounded-2xl bg-white p-4" style={{ color: "var(--kb-ink)" }}>
                <div className="flex items-center justify-between">
                  <p className="text-sm font-semibold">Order #{shortId(o.id)}</p>
                  <p className="text-sm font-semibold">S${orderTotal(o).toFixed(2)}</p>
                </div>
                <OrderLines order={o} />
                <OrderDeliveryInfo details={o} />
                <OrderAmounts order={o} />
                <div className="mt-3 flex gap-2">
                  <button
                    onClick={() => decide(o.id, "accepted")}
                    disabled={busy}
                    className="flex-1 rounded-xl py-2.5 text-sm font-semibold text-white disabled:opacity-60"
                    style={{ background: "var(--kb-green-deep)" }}
                  >
                    <PendingLabel pending={isRunning(`${o.id}:accepted`)} pendingText="Accepting…">Accept</PendingLabel>
                  </button>
                  <button
                    onClick={() => decide(o.id, "rejected")}
                    disabled={busy}
                    className="flex-1 rounded-xl py-2.5 text-sm font-semibold text-white disabled:opacity-60"
                    style={{ background: "var(--kb-danger)" }}
                  >
                    <PendingLabel pending={isRunning(`${o.id}:rejected`)} pendingText="Rejecting…">Reject</PendingLabel>
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <section>
        <h3 className="text-xs font-bold uppercase tracking-[0.12em]" style={{ color: "var(--kb-ink-soft)" }}>
          Orders in progress
        </h3>
        {activeOrders.length === 0 ? (
          <p className="mt-2 rounded-2xl bg-white p-4 text-sm" style={{ color: "var(--kb-ink-soft)" }}>
            No accepted orders right now.
          </p>
        ) : (
          <div className="mt-2 space-y-2">
            {activeOrders.map((o) => {
              // The request the rider panel's chat and map are about.
              const riderRequestId = riderView(o.delivery_requests).request?.id ?? null;
              return (
                <CookOrderCard
                  key={o.id}
                  order={o}
                  kitchenId={kitchenId}
                  riderDetails={riderDetails}
                  proofUrl={proofState(o) === "current" ? proofUrls[o.payment_proof_path!] : undefined}
                  now={now}
                  busy={busy}
                  isRunning={isRunning}
                  onMarkPaid={() => markPaid(o.id)}
                  onRejectProof={() => rejectProof(o.id)}
                  onStartCooking={() => startCooking(o.id)}
                  onMarkReady={() => markReady(o.id)}
                  onRequestRider={(offer) => requestRider(o.id, offer)}
                  riderMoneyReady={riderMoneyReady}
                  onSaveOffer={(requestId, offer, floorCents) => saveOffer(o.id, requestId, offer, floorCents)}
                  offerNotice={offerNotices[o.id] ?? null}
                  onHandedOver={() => markHandedOver(o.id)}
                  onCancelNoShow={() => cancelNoShow(o.id)}
                  onHandOver={(requestId) => handOver(o.id, requestId)}
                  handoverError={handoverErrors[o.id] ?? null}
                  chatOpen={riderRequestId !== null && openChatId === riderRequestId}
                  onToggleChat={() => setOpenChatId(openChatId === riderRequestId ? null : riderRequestId)}
                  trackingOpen={riderRequestId !== null && trackingId === riderRequestId}
                  onToggleTracking={() => setTrackingId(trackingId === riderRequestId ? null : riderRequestId)}
                />
              );
            })}
          </div>
        )}
      </section>

      <PastOrdersSection
        items={pastOrders}
        getId={(o) => o.id}
        renderItem={(o) => <CookPastOrder order={o} />}
        removeOne={hideCookOrder}
        removeAll={hideAllCookOrders}
        onRemoved={() => load(true)}
        pending={{ busy, isRunning, run }}
      />

      <button
        onClick={refresh}
        disabled={busy}
        className="w-full rounded-2xl py-2.5 text-sm font-semibold disabled:opacity-60"
        style={{ background: "#F1EDFA", color: "var(--kb-purple)" }}
      >
        <PendingLabel pending={isRunning("refresh")} pendingText="Refreshing…">Refresh</PendingLabel>
      </button>
    </div>
  );
}

function Metric({ label, value, tone }: { label: string; value: number; tone: "purple" | "teal" | "neutral" }) {
  const colors = tone === "purple" ? ["#F1EDFA", "var(--kb-purple)"] : tone === "teal" ? ["#E5F7EF", "var(--kb-green-deep)"] : ["#F5F4F7", "var(--kb-ink)"];
  return <div className="rounded-2xl border border-[#eceaf1] p-3 sm:p-4" style={{ background: colors[0] }}><span className="block text-xl font-bold sm:text-2xl" style={{ color: colors[1] }}>{value}</span><span className="mt-1 block text-[10px] font-semibold leading-tight sm:text-xs" style={{ color: "var(--kb-ink-soft)" }}>{label}</span></div>;
}

function CookPastOrder({ order }: { order: OrderWithDelivery }) {
  const outcome = cookOrderOutcome(order);
  // Why it was cancelled, when the database recorded a reason; otherwise just "Cancelled", as before.
  const reason = outcome === "Cancelled" ? cancelReasonText(order.cancel_reason) : null;
  return (
    <>
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-sm font-semibold">Order #{shortId(order.id)}</p>
          <p className="text-[11px]" style={{ color: "var(--kb-ink-soft)" }}>{formatFinishedAt(cookOrderFinishedAt(order))}</p>
        </div>
        <div className="text-right">
          <p className="text-sm font-semibold">S${orderTotal(order).toFixed(2)}</p>
          <span
            className="mt-0.5 inline-block rounded-full px-2 py-0.5 text-[10px] font-bold uppercase"
            style={outcome === "Delivered" || outcome === "Collected" ? { background: "#E5F7EF", color: "var(--kb-green-deep)" } : { background: "#FEF0F0", color: "#B42318" }}
          >
            {outcome}
          </span>
        </div>
      </div>
      {reason && (
        <p className="mt-1 text-xs font-semibold" style={{ color: "#B42318" }} data-testid="cancel-reason">
          {reason}
        </p>
      )}
      <OrderLines order={order} />
      <OrderDeliveryInfo details={order} />
    </>
  );
}
