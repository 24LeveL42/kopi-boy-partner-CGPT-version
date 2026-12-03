/** A plain on/off switch: a button with role="switch", so it never counts as a form change. */
export function Toggle({ label, checked, disabled, onChange }: { label: string; checked: boolean; disabled?: boolean; onChange: () => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={onChange}
      className="flex min-h-11 items-center gap-2 text-sm font-semibold disabled:opacity-60"
      style={{ color: "var(--kb-ink)" }}
    >
      <span className="relative h-6 w-11 shrink-0 rounded-full transition-colors" style={{ background: checked ? "var(--kb-gradient)" : "#DCD8E5" }}>
        <span
          className="absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition-all"
          style={{ left: checked ? "1.375rem" : "0.125rem" }}
        />
      </span>
      {label}
    </button>
  );
}
