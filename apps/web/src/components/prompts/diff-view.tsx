import type { DiffLine } from "@/server/domain/diff";
import { cn } from "@/lib/cn";

/** Added and removed lines carry a sign, so the difference does not depend on colour. */
export function DiffView({ lines, label }: { lines: DiffLine[]; label: string }) {
  return (
    <div role="region" aria-label={label} tabIndex={0} className="max-h-[40rem] overflow-auto rounded-md border font-mono text-xs leading-relaxed">
      {lines.map((line, i) => (
        <div key={i} className={cn("grid grid-cols-[2.25rem_2.25rem_1.25rem_minmax(0,1fr)]", line.kind === "added" && "bg-accent-soft", line.kind === "removed" && "bg-danger-soft")}>
          <span aria-hidden className="num pr-2 text-right text-ink-2 select-none">{line.before}</span>
          <span aria-hidden className="num pr-2 text-right text-ink-2 select-none">{line.after}</span>
          <span aria-hidden className={cn("text-center select-none", line.kind === "added" && "text-accent", line.kind === "removed" && "text-danger")}>
            {line.kind === "added" ? "+" : line.kind === "removed" ? "−" : ""}
          </span>
          <span className="pr-3 [overflow-wrap:anywhere] whitespace-pre-wrap">
            {line.kind !== "same" && <span className="sr-only">{line.kind === "added" ? "Added: " : "Removed: "}</span>}
            {line.text || " "}
          </span>
        </div>
      ))}
    </div>
  );
}
