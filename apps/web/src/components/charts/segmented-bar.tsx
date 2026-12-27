/** One whole split into parts, with the figures printed beside it. */
export function SegmentedBar({ parts, label }: { label: string; parts: { label: string; value: number; display: string; share: string; color: string }[] }) {
  const total = parts.reduce((sum, part) => sum + part.value, 0);
  return (
    <div>
      <div aria-hidden className="flex h-2 gap-0.5 overflow-hidden rounded-full">
        {total > 0 && parts.filter((part) => part.value > 0).map((part) => <div key={part.label} className="min-w-0.5" style={{ width: `${(part.value / total) * 100}%`, background: part.color }} />)}
      </div>
      <dl aria-label={label} className="mt-3 grid gap-1.5">
        {parts.map((part) => (
          <div key={part.label} className="flex items-baseline gap-2">
            <dt className="flex min-w-0 items-center gap-2">
              <span aria-hidden className="size-2 shrink-0 rounded-[2px]" style={{ background: part.color }} />
              {part.label}
            </dt>
            <dd className="num ml-auto shrink-0">
              <span className="mr-2 text-xs text-ink-2">{part.display}</span>
              {part.share}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
