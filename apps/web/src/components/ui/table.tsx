import { cn } from "@/lib/cn";

/** Scrolls sideways inside its own box, so a wide table never widens the page. */
export function Table({ label, className, children }: { label: string; className?: string; children: React.ReactNode }) {
  return (
    <div role="region" aria-label={label} tabIndex={0} className="relative overflow-x-auto">
      <table className={cn("w-full border-collapse text-left text-sm", className)}>{children}</table>
    </div>
  );
}

type Align = { numeric?: boolean };

export function Th({ numeric, className, ...props }: React.ComponentProps<"th"> & Align) {
  return (
    <th
      scope="col"
      className={cn("border-b px-3 py-2 text-xs font-medium whitespace-nowrap text-ink-2 first:pl-4 last:pr-4", numeric && "text-right", className)}
      {...props}
    />
  );
}

export function Td({ numeric, className, ...props }: React.ComponentProps<"td"> & Align) {
  return <td className={cn("border-b px-3 py-2 align-middle first:pl-4 last:pr-4 in-[tr:last-child]:border-b-0", numeric && "num text-right whitespace-nowrap", className)} {...props} />;
}
