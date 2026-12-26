import { cn } from "@/lib/cn";
import { percent } from "@/lib/format";

/** `better` says which direction is good, so a falling error rate is not shown as bad news. */
export function Delta({ now, before, better }: { now: number | null; before: number | null; better: "up" | "down" | "neither" }) {
  if (now == null || before == null || before === 0) return null;
  const change = (now - before) / before;
  if (Math.abs(change) < 0.005) return <span className="text-xs text-ink-2">No change</span>;
  const good = better === "neither" ? null : change > 0 === (better === "up");
  return (
    <span className={cn("num text-xs", good === null ? "text-ink-2" : good ? "text-good" : "text-danger")}>
      {change > 0 ? "+" : "−"}
      {percent(Math.abs(change), 0)}
      <span className="sr-only"> compared with the previous period</span>
    </span>
  );
}

export function Stat({ label, value, delta, note, className }: { label: string; value: string; delta?: React.ReactNode; note?: React.ReactNode; className?: string }) {
  return (
    <div className={cn("min-w-0", className)}>
      <dt className="text-xs text-ink-2">{label}</dt>
      <dd className="mt-0.5">
        <span className="flex flex-wrap items-baseline gap-x-2">
          <span className="text-xl font-semibold tracking-tight">{value}</span>
          {delta}
        </span>
        {note && <span className="block text-xs text-ink-2">{note}</span>}
      </dd>
    </div>
  );
}

/** Spend against a limit. The marker shows the projection when there is one. */
export function Meter({ value, max, projected, label }: { value: number; max: number; projected?: number; label: string }) {
  const ratio = max > 0 ? value / max : 0;
  const tone = ratio >= 1 ? "bg-danger" : ratio >= 0.8 ? "bg-s2" : "bg-s1";
  return (
    <div role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={max} aria-valuenow={Math.min(value, max)} aria-valuetext={percent(ratio)} className="relative h-2 rounded-full bg-sunken">
      <div className={cn("h-full rounded-full", tone)} style={{ width: `${Math.min(100, ratio * 100)}%` }} />
      {projected != null && max > 0 && (
        <div aria-hidden className="absolute -top-1 h-4 w-0.5 bg-ink" style={{ left: `min(${(projected / max) * 100}%, calc(100% - 2px))` }} />
      )}
    </div>
  );
}
