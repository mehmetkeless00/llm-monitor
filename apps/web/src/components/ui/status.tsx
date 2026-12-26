import { CircleAlert, LoaderCircle } from "lucide-react";
import { cn } from "@/lib/cn";

/** Healthy is plain text. Only a failure gets colour, always with an icon. */
export function RunStatus({ status, className }: { status: "running" | "ok" | "error"; className?: string }) {
  if (status === "error") {
    return (
      <span className={cn("inline-flex items-center gap-1 font-medium text-danger", className)}>
        <CircleAlert className="size-3.5" aria-hidden />
        Failed
      </span>
    );
  }
  if (status === "running") {
    return (
      <span className={cn("inline-flex items-center gap-1 text-ink-2", className)}>
        <LoaderCircle className="size-3.5" aria-hidden />
        Running
      </span>
    );
  }
  return <span className={cn("text-ink-2", className)}>OK</span>;
}

const TONES = {
  neutral: "bg-sunken text-ink-2",
  accent: "bg-accent-soft text-accent",
  warn: "bg-warn-soft text-warn",
  danger: "bg-danger-soft text-danger",
};

export function Tag({ tone = "neutral", className, ...props }: React.ComponentProps<"span"> & { tone?: keyof typeof TONES }) {
  return <span className={cn("inline-flex h-5 items-center rounded-sm px-1.5 text-xs whitespace-nowrap", TONES[tone], className)} {...props} />;
}
