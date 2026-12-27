import { Skeleton } from "./ui/panel";

const times = (n: number) => Array.from({ length: n }, (_, i) => i);

export function PageSkeleton({ filters = 0, children }: { filters?: number; children: React.ReactNode }) {
  return (
    <div role="status">
      <span className="sr-only">Loading</span>
      <Skeleton className="h-7 w-44" />
      <Skeleton className="mt-2 mb-5 h-4 w-72 max-w-full" />
      {filters > 0 && (
        <div className="mb-4 flex flex-wrap gap-2">
          {times(filters).map((i) => (
            <Skeleton key={i} className="h-8 w-36 max-sm:h-10 max-sm:w-[calc(50%-0.25rem)]" />
          ))}
        </div>
      )}
      {children}
    </div>
  );
}

export function TableSkeleton({ rows = 8 }: { rows?: number }) {
  return (
    <div className="rounded-lg border bg-surface px-4">
      {times(rows).map((i) => (
        <div key={i} className="flex h-13 items-center gap-6 border-b last:border-b-0">
          <Skeleton className="h-4 w-2/5" />
          <Skeleton className="ml-auto h-4 w-16" />
          <Skeleton className="hidden h-4 w-16 sm:block" />
          <Skeleton className="hidden h-4 w-24 md:block" />
        </div>
      ))}
    </div>
  );
}

export function PanelsSkeleton({ count = 3, className = "h-96", columns = "lg:grid-cols-3" }: { count?: number; className?: string; columns?: string }) {
  return (
    <div className={`mt-4 grid gap-4 ${columns}`}>
      {times(count).map((i) => (
        <div key={i} className={`rounded-lg border bg-surface p-4 ${className}`}>
          <Skeleton className="h-4 w-24" />
          <Skeleton className="mt-5 h-6 w-32" />
          <Skeleton className="mt-8 h-1/2" />
        </div>
      ))}
    </div>
  );
}
