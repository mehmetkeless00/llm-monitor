"use client";

import Link from "next/link";
import { useState } from "react";
import type { RunSummary } from "@/server/services/evaluations";
import { count, dateTime, MISSING, percent, plural, score } from "@/lib/format";
import { buttonStyles } from "../ui/button";
import { Table, Td, Th } from "../ui/table";
import { EvalStatus } from "./eval-status";

const SOURCES = { recorded: "Recorded answers", submitted: "Submitted answers", provider: "Asked a model" } as const;

/** The list of runs, with a choice of completed runs of one dataset to compare. */
export function RunList({ runs, max }: { runs: (RunSummary & { project: string })[]; max: number }) {
  const [chosen, setChosen] = useState<string[]>([]);
  // A run can disappear from the list when the filter changes.
  const selected = chosen.flatMap((id) => runs.filter((run) => run.id === id));
  const dataset = selected[0]?.datasetId;
  return (
    <>
      <div className="flex min-h-12 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b px-4 py-2">
        <p className="text-ink-2" role="status">
          {selected.length === 0 ? `Tick 2 to ${max} completed runs of one dataset to compare them.` : selected.length === 1 ? "Tick another run of the same dataset. The first one is the baseline." : `${count(selected.length)} runs chosen. The baseline is “${selected[0]!.name}”.`}
        </p>
        {selected.length > 0 && (
          <span className="flex gap-2">
            <button type="button" className={buttonStyles({ variant: "ghost", size: "sm" })} onClick={() => setChosen([])}>
              Clear
            </button>
            {selected.length > 1 && (
              <Link href={`/evaluations/compare?runs=${selected.map((run) => run.id).join(",")}`} className={buttonStyles({ variant: "primary", size: "sm" })}>
                Compare runs
              </Link>
            )}
          </span>
        )}
      </div>
      <Table label="Evaluation runs">
        <thead>
          <tr>
            <Th>
              <span className="sr-only">Compare</span>
            </Th>
            <Th>Run</Th>
            <Th>Status</Th>
            <Th numeric>Passed</Th>
            <Th numeric>Average score</Th>
            <Th numeric>Items</Th>
            <Th>Answers from</Th>
            <Th>Dataset</Th>
            <Th>Created</Th>
          </tr>
        </thead>
        <tbody>
          {runs.map((run) => {
            const checked = selected.includes(run);
            const why = run.status !== "completed" ? "Only completed runs can be compared" : dataset && run.datasetId !== dataset ? "Choose runs of the same dataset" : !checked && selected.length >= max ? `Compare at most ${max} runs` : undefined;
            return (
              <tr key={run.id} className="hover:bg-sunken">
                <Td className="w-8 pr-0">
                  <input
                    type="checkbox"
                    className="size-4 align-middle accent-accent"
                    aria-label={`Compare ${run.name}`}
                    title={why}
                    disabled={Boolean(why)}
                    checked={checked}
                    onChange={() => setChosen(checked ? chosen.filter((id) => id !== run.id) : [...chosen, run.id])}
                  />
                </Td>
                <Td className="max-w-72 min-w-44">
                  <Link href={`/evaluations/${run.id}`} className="block truncate font-medium underline-offset-4 hover:underline" title={run.name}>
                    {run.name}
                  </Link>
                  <span className="block truncate text-xs text-ink-2">{run.evaluators.length > 0 && plural(run.evaluators.length, "evaluator")}</span>
                </Td>
                <Td>
                  <EvalStatus status={run.status} />
                </Td>
                <Td numeric>{percent(run.passRate)}</Td>
                <Td numeric>{score(run.avgScore)}</Td>
                <Td numeric>
                  {run.finishedItems === run.totalItems ? count(run.totalItems) : `${count(run.finishedItems)} of ${count(run.totalItems)}`}
                  {run.erroredItems > 0 && <span className="block text-xs text-warn">{count(run.erroredItems)} not scored</span>}
                </Td>
                <Td className="max-w-52 min-w-32">
                  <span className="block truncate" title={run.model ?? undefined}>{run.model ?? MISSING}</span>
                  <span className="block truncate text-xs text-ink-2">{SOURCES[run.target.source]}</span>
                </Td>
                <Td className="max-w-52 min-w-32">
                  <Link href={`/datasets/${run.datasetId}`} className="block truncate underline-offset-4 hover:underline" title={run.datasetName}>{run.datasetName}</Link>
                  <span className="block truncate text-xs text-ink-2">{run.project}</span>
                </Td>
                <Td className="num whitespace-nowrap">{dateTime(run.createdAt)}</Td>
              </tr>
            );
          })}
        </tbody>
      </Table>
    </>
  );
}
