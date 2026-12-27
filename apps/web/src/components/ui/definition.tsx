import { cn } from "@/lib/cn";

/** Label and value pairs. Entries without a value are left out by the caller, not shown as blanks. */
export function Facts({ items, className }: { items: [label: string, value: React.ReactNode][]; className?: string }) {
  return (
    <dl className={cn("grid grid-cols-[repeat(auto-fill,minmax(8rem,1fr))] gap-x-4 gap-y-3", className)}>
      {items.map(([label, value]) => (
        <div key={label} className="min-w-0">
          <dt className="text-xs text-ink-2">{label}</dt>
          <dd className="num [overflow-wrap:anywhere]">{value}</dd>
        </div>
      ))}
    </dl>
  );
}
