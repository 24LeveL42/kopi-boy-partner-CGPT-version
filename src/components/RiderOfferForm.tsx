"use client";

import { useState } from "react";
import { PendingLabel } from "./Pending";
import {
  EXTRA_PRESETS_CENTS,
  MAX_EXTRA_CENTS,
  NOTE_MAX_CHARS,
  RIDER_MONEY_COPY,
  addStep,
  cleanNote,
  formatCents,
  offerError,
  parseExtraInput,
  shopPaysRiderCents,
  type RiderOffer,
} from "@/lib/rider-money";

/** "Delivery fee S$4.50 + Extra S$5.00 = You pay the rider S$9.50". Never part of the customer's total. */
function PaySummary({ deliveryFee, extraCents, locked }: { deliveryFee: number; extraCents: number; locked?: boolean }) {
  return (
    <div className="mt-2 rounded-lg bg-white px-2.5 py-2 text-xs" data-testid="rider-pay-summary">
      <div className="flex justify-between" style={{ color: "var(--kb-ink-soft)" }}>
        <span>{RIDER_MONEY_COPY.deliveryFee}</span>
        <span>{formatCents(shopPaysRiderCents(deliveryFee, 0))}</span>
      </div>
      <div className="flex justify-between" style={{ color: "var(--kb-ink-soft)" }}>
        <span>
          + {RIDER_MONEY_COPY.extraLabel}
          {locked ? " (locked)" : ""}
        </span>
        <span>{formatCents(extraCents)}</span>
      </div>
      <div className="mt-1 flex justify-between border-t pt-1 font-bold" style={{ borderColor: "#E8DFFF", color: "var(--kb-ink)" }}>
        <span>= {RIDER_MONEY_COPY.youPayRider}</span>
        <span style={{ color: "var(--kb-purple)" }}>{formatCents(shopPaysRiderCents(deliveryFee, extraCents))}</span>
      </div>
      <p className="mt-1 text-[11px]" style={{ color: "var(--kb-ink-soft)" }}>{RIDER_MONEY_COPY.customerUnchanged}</p>
    </div>
  );
}

/**
 * The shop picks an extra and writes a message to riders.
 * mode "request": before asking for a rider (any extra from S$0).
 * mode "raise": while looking for a rider; the extra can't go below floorCents
 * (riders were already alerted with it). The message can always be edited.
 */
export function RiderOfferForm({
  mode,
  initial,
  floorCents = 0,
  deliveryFee,
  busy,
  pending,
  onSubmit,
  onCancel,
}: {
  mode: "request" | "raise";
  initial: RiderOffer;
  floorCents?: number;
  deliveryFee: number;
  busy: boolean;
  pending: boolean;
  onSubmit: (offer: RiderOffer) => void;
  onCancel: () => void;
}) {
  const startCents = Math.max(initial.extraCents, floorCents);
  const isPreset = (EXTRA_PRESETS_CENTS as readonly number[]).includes(startCents);
  const [extraCents, setExtraCents] = useState(startCents);
  const [otherOpen, setOtherOpen] = useState(!isPreset);
  const [otherText, setOtherText] = useState(isPreset ? "" : (startCents / 100).toFixed(2));
  const [note, setNote] = useState(initial.note ?? "");
  const [problem, setProblem] = useState<string | null>(null);

  function chosenCents(): { ok: true; cents: number } | { ok: false; error: string } {
    return otherOpen ? parseExtraInput(otherText) : { ok: true, cents: extraCents };
  }

  function submit() {
    const chosen = chosenCents();
    if (!chosen.ok) {
      setProblem(chosen.error);
      return;
    }
    const offer = { extraCents: chosen.cents, note: cleanNote(note) };
    const error = offerError(offer, floorCents);
    if (error) {
      setProblem(error);
      return;
    }
    setProblem(null);
    onSubmit(offer);
  }

  const preview = chosenCents();
  const chip = (selected: boolean) =>
    selected ? { background: "var(--kb-purple)", color: "#fff" } : { background: "#fff", color: "var(--kb-ink)" };

  return (
    <div className="mt-3 rounded-2xl p-3" style={{ background: "var(--kb-tint)" }} data-testid="rider-offer-form">
      <p className="text-sm font-bold">{RIDER_MONEY_COPY.extraLabel}</p>
      <p className="mt-0.5 text-[11px]" style={{ color: "var(--kb-ink-soft)" }}>{RIDER_MONEY_COPY.extraHelp}</p>
      {mode === "raise" && floorCents > 0 && (
        <p className="mt-0.5 text-[11px]" style={{ color: "var(--kb-ink-soft)" }}>{RIDER_MONEY_COPY.raiseOnly}</p>
      )}
      <div className="mt-2 flex flex-wrap gap-1.5" role="group" aria-label={RIDER_MONEY_COPY.extraLabel}>
        {EXTRA_PRESETS_CENTS.map((cents) => (
          <button
            key={cents}
            type="button"
            onClick={() => {
              setOtherOpen(false);
              setExtraCents(cents);
              setProblem(null);
            }}
            disabled={busy || cents < floorCents}
            aria-pressed={!otherOpen && extraCents === cents}
            className="min-h-[40px] rounded-xl border px-3 text-sm font-semibold disabled:opacity-40"
            style={{ ...chip(!otherOpen && extraCents === cents), borderColor: "#E8DFFF" }}
          >
            {cents === 0 ? RIDER_MONEY_COPY.noExtra : `S$${cents / 100}`}
          </button>
        ))}
        <button
          type="button"
          onClick={() => {
            setOtherOpen(true);
            setProblem(null);
          }}
          disabled={busy}
          aria-pressed={otherOpen}
          className="min-h-[40px] rounded-xl border px-3 text-sm font-semibold disabled:opacity-40"
          style={{ ...chip(otherOpen), borderColor: "#E8DFFF" }}
        >
          {RIDER_MONEY_COPY.otherAmount}
        </button>
      </div>
      {otherOpen && (
        <label className="mt-2 flex items-center gap-2 text-sm">
          <span className="font-semibold">S$</span>
          <input
            type="text"
            inputMode="decimal"
            value={otherText}
            onChange={(e) => {
              setOtherText(e.target.value);
              setProblem(null);
            }}
            placeholder={RIDER_MONEY_COPY.otherPlaceholder}
            aria-label={`${RIDER_MONEY_COPY.otherAmount} (up to ${formatCents(MAX_EXTRA_CENTS)})`}
            className="w-32 rounded-xl border bg-white px-3 py-2"
            style={{ borderColor: "#E8DFFF" }}
          />
          <span className="text-[11px]" style={{ color: "var(--kb-ink-soft)" }}>up to {formatCents(MAX_EXTRA_CENTS)}</span>
        </label>
      )}

      <label className="mt-3 block text-sm font-bold" htmlFor="rider-note">
        {RIDER_MONEY_COPY.noteLabel}
      </label>
      <textarea
        id="rider-note"
        value={note}
        onChange={(e) => setNote(e.target.value.slice(0, NOTE_MAX_CHARS))}
        maxLength={NOTE_MAX_CHARS}
        rows={2}
        placeholder={RIDER_MONEY_COPY.notePlaceholder}
        className="mt-1 w-full rounded-xl border bg-white px-3 py-2 text-sm"
        style={{ borderColor: "#E8DFFF" }}
      />
      <div className="flex justify-between gap-2 text-[11px]" style={{ color: "var(--kb-ink-soft)" }}>
        <span>{RIDER_MONEY_COPY.noteHelp}</span>
        <span className="shrink-0">
          {note.length}/{NOTE_MAX_CHARS}
        </span>
      </div>

      <PaySummary deliveryFee={deliveryFee} extraCents={preview.ok ? preview.cents : 0} />

      {problem && (
        <p role="alert" className="mt-2 rounded-lg px-2 py-1.5 text-xs font-semibold" style={{ background: "#FEF0F0", color: "#B42318" }}>
          {problem}
        </p>
      )}
      <div className="mt-3 flex gap-2">
        <button
          type="button"
          onClick={submit}
          disabled={busy}
          className="min-h-[44px] flex-1 rounded-xl py-2.5 text-sm font-semibold text-white disabled:opacity-60"
          style={{ background: "var(--kb-purple)" }}
        >
          <PendingLabel pending={pending} pendingText="Saving…">
            {mode === "request" ? RIDER_MONEY_COPY.send : RIDER_MONEY_COPY.save}
          </PendingLabel>
        </button>
        <button
          type="button"
          onClick={onCancel}
          disabled={busy}
          className="min-h-[44px] rounded-xl bg-white px-4 py-2.5 text-sm font-semibold disabled:opacity-60"
          style={{ color: "var(--kb-ink)" }}
        >
          {RIDER_MONEY_COPY.cancel}
        </button>
      </div>
    </div>
  );
}

/**
 * The shop's view of the offer once riders know about it.
 * editable (looking for a rider): "Add S$5 more" in one tap, or change it.
 * locked (a rider accepted): the amount and message, read only.
 */
export function RiderOfferStatus({
  offer,
  editable,
  deliveryFee,
  busy,
  addPending,
  onAddMore,
  onChange,
  notice,
}: {
  offer: RiderOffer;
  editable: boolean;
  deliveryFee: number;
  busy: boolean;
  addPending: boolean;
  onAddMore: () => void;
  onChange: () => void;
  notice?: { ok: boolean; text: string } | null;
}) {
  const atMax = addStep(offer.extraCents) === offer.extraCents;
  return (
    <div className="mt-3 rounded-2xl p-3" style={{ background: "var(--kb-tint)" }} data-testid={editable ? "rider-offer-looking" : "rider-offer-locked"}>
      <p className="text-sm font-bold">{editable ? RIDER_MONEY_COPY.looking : RIDER_MONEY_COPY.extraLabel}</p>
      {!editable && <p className="text-[11px]" style={{ color: "var(--kb-ink-soft)" }}>{RIDER_MONEY_COPY.locked}</p>}
      <PaySummary deliveryFee={deliveryFee} extraCents={offer.extraCents} locked={!editable} />
      {offer.note && (
        <p className="mt-2 whitespace-pre-wrap break-words rounded-lg px-2 py-1.5 text-xs" style={{ background: "#FEF3C7", color: "#92400E" }}>
          <span className="font-semibold">{RIDER_MONEY_COPY.noteLabel.replace(" (optional)", "")}:</span> {offer.note}
        </p>
      )}
      {editable && (
        <div className="mt-2 flex gap-2">
          <button
            type="button"
            onClick={onAddMore}
            disabled={busy || atMax}
            className="min-h-[44px] flex-1 rounded-xl py-2.5 text-sm font-semibold text-white disabled:opacity-60"
            style={{ background: "var(--kb-purple)" }}
          >
            <PendingLabel pending={addPending} pendingText="Saving…">{RIDER_MONEY_COPY.addMore}</PendingLabel>
          </button>
          <button
            type="button"
            onClick={onChange}
            disabled={busy}
            className="min-h-[44px] flex-1 rounded-xl bg-white py-2.5 text-sm font-semibold disabled:opacity-60"
            style={{ color: "var(--kb-purple)" }}
          >
            {RIDER_MONEY_COPY.change}
          </button>
        </div>
      )}
      {notice && (
        <p
          role={notice.ok ? "status" : "alert"}
          className="mt-2 rounded-lg px-2 py-1.5 text-xs font-semibold"
          style={notice.ok ? { background: "#E5F7EF", color: "var(--kb-green-deep)" } : { background: "#FEF0F0", color: "#B42318" }}
        >
          {notice.text}
        </p>
      )}
    </div>
  );
}
