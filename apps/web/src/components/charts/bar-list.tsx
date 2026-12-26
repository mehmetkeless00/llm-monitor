import Link from "next/link";

export type BarRow = { id: string; label: string; value: number; display: string; note?: string; href?: string; color?: string };

/** Ranked amounts. Every value is printed, so it needs no axis and no hover. */
export function BarList({ rows, label }: { rows: BarRow[]; label: string }) {
  const max = Math.max(...rows.map((row) => row.value), 0);
  return (
    <ul aria-label={label} className="grid gap-3">
      {rows.map((row) => (
        <li key={row.id}>
          <div className="flex items-baseline justify-between gap-3">
            {row.href ? (
              <Link href={row.href} className="truncate underline-offset-4 hover:underline" title={row.label}>
                {row.label}
              </Link>
            ) : (
              <span className="truncate" title={row.label}>
                {row.label}
              </span>
            )}
            <span className="num shrink-0">
              {row.note && <span className="mr-2 text-xs text-ink-2">{row.note}</span>}
              {row.display}
            </span>
          </div>
          <div aria-hidden className="mt-1 h-1.5 rounded-r-sm bg-sunken">
            <div className="h-full rounded-r-sm" style={{ width: `${max > 0 ? Math.max((row.value / max) * 100, row.value > 0 ? 0.5 : 0) : 0}%`, background: row.color ?? "var(--s1)" }} />
          </div>
        </li>
      ))}
    </ul>
  );
}
