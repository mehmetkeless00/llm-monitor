import { cn } from "@/lib/cn";

/** Three nested spans: the shape of a trace. */
export function Mark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 20 20" aria-hidden className={cn("size-5", className)}>
      <rect x="1" y="3" width="18" height="3.4" rx="1" fill="currentColor" />
      <rect x="5" y="8.3" width="10" height="3.4" rx="1" fill="var(--s1)" />
      <rect x="9" y="13.6" width="7" height="3.4" rx="1" fill="var(--s2)" />
    </svg>
  );
}

export function Wordmark({ className }: { className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-2 font-semibold tracking-tight", className)}>
      <Mark />
      LLM Monitor
    </span>
  );
}
