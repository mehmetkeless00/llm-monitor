import { CircleAlert, LoaderCircle } from "lucide-react";
import type { EvalStatus as Status } from "@/server/services/evaluations";

export function EvalStatus({ status }: { status: Status }) {
  if (status === "failed") {
    return (
      <span className="inline-flex items-center gap-1 font-medium text-danger">
        <CircleAlert aria-hidden className="size-3.5" />
        Stopped
      </span>
    );
  }
  if (status === "completed") return <span className="text-ink-2">Completed</span>;
  return (
    <span className="inline-flex items-center gap-1 text-ink-2">
      <LoaderCircle aria-hidden className="size-3.5" />
      {status === "queued" ? "Queued" : "Running"}
    </span>
  );
}

const RESULTS = {
  passed: <span className="text-ink-2">Passed</span>,
  failed: (
    <span className="inline-flex items-center gap-1 font-medium text-danger">
      <CircleAlert aria-hidden className="size-3.5" />
      Failed
    </span>
  ),
  errored: <span className="font-medium text-warn">Not scored</span>,
  pending: <span className="text-ink-2">Waiting</span>,
  missing: <span className="text-ink-2">Not in this run</span>,
};
export const ResultStatus = ({ status }: { status: keyof typeof RESULTS }) => RESULTS[status];
