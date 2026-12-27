import { cn } from "@/lib/cn";

export function Checkbox({ label, hint, className, ...props }: { label: string; hint?: React.ReactNode } & Omit<React.ComponentProps<"input">, "type">) {
  return (
    <label className={cn("flex items-start gap-2.5", className)}>
      <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-accent" {...props} />
      <span className="min-w-0">
        <span className="font-medium">{label}</span>
        {hint && <span className="block text-xs text-ink-2">{hint}</span>}
      </span>
    </label>
  );
}
