"use client";

import { useState } from "react";
import { Area, Bar, CartesianGrid, ComposedChart, Line, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { compact, count, duration, percent, usd } from "@/lib/format";
import { Table, Td, Th } from "../ui/table";

const FORMATS = { count, compact, duration, percent, usd } as const;
export type Format = keyof typeof FORMATS;

export type Series = {
  key: string;
  label: string;
  /** A CSS variable, such as `var(--s1)`. Tie it to the entity, not to its position. */
  color: string;
};
export type TimePoint = { t: string } & Record<string, number | string | null>;

type Props = {
  title: string;
  data: TimePoint[];
  series: Series[];
  kind: "line" | "area" | "bar";
  format: Format;
  bucket: "hour" | "day" | "month";
  height?: number;
  reference?: { value: number; label: string };
};

const LABELS: Record<Props["bucket"], Intl.DateTimeFormat> = {
  hour: new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }),
  day: new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric", month: "short" }),
  month: new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", month: "short", year: "numeric" }),
};
/** Axis numbers are round, so "$1.50" stays but "4.00 s" becomes "4 s". */
const axisLabel = (format: Format, value: number) =>
  value === 0 ? "0" : format === "count" ? compact(value) : FORMATS[format](value).replace(/\.0+(?=\D|$)/, "").replace(/^(\$0\.\d\d)0+$/, "$1").replace(/(\.\d*[1-9])0+ s$/, "$1 s");
const tick = { fill: "var(--ink-2)", fontSize: 11 };

/** One measure over time, on one axis, with a table of the same numbers. */
export function TimeChart({ title, data, series, kind, format, bucket, height = 220, reference }: Props) {
  const [asTable, setAsTable] = useState(false);
  const show = FORMATS[format];
  const at = (value: string) => LABELS[bucket].format(new Date(value));

  // An axis with an invented scale would look like a measurement of zero.
  if (data.every((point) => series.every((s) => point[s.key] == null))) return <p className="text-ink-2">Nothing to draw: no value is known in this period.</p>;

  return (
    <figure className="min-w-0">
      <div className="mb-2 flex min-h-5 flex-wrap items-center gap-x-4 gap-y-1 text-xs text-ink-2">
        {series.length > 1 &&
          series.map((s) => (
            <span key={s.key} className="inline-flex min-w-0 items-center gap-1.5">
              <span aria-hidden className="size-2 shrink-0 rounded-[2px]" style={{ background: s.color }} />
              <span className="truncate">{s.label}</span>
            </span>
          ))}
        <button type="button" onClick={() => setAsTable(!asTable)} aria-pressed={asTable} className="ml-auto rounded-sm underline-offset-4 hover:text-ink hover:underline">
          {asTable ? "Show chart" : "Show table"}
        </button>
      </div>
      {asTable ? (
        <div className="overflow-y-auto" style={{ height }}>
          <Table label={title}>
            <thead>
              <tr>
                <Th>Time (UTC)</Th>
                {series.map((s) => (
                  <Th key={s.key} numeric>
                    {s.label}
                  </Th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.map((point) => (
                <tr key={point.t}>
                  <Td>{at(point.t)}</Td>
                  {series.map((s) => (
                    <Td key={s.key} numeric>
                      {show(point[s.key] as number | null)}
                    </Td>
                  ))}
                </tr>
              ))}
            </tbody>
          </Table>
        </div>
      ) : (
        <div role="img" aria-label={`${title}. Use “Show table” to read the values.`} style={{ height }}>
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={data} margin={{ top: 6, right: 8, bottom: 0, left: 0 }} accessibilityLayer={false}>
              <CartesianGrid vertical={false} stroke="var(--line)" />
              <XAxis dataKey="t" tickFormatter={at} tick={tick} tickLine={false} axisLine={{ stroke: "var(--line-strong)" }} minTickGap={36} />
              <YAxis tickFormatter={(value: number) => axisLabel(format, value)} tick={tick} tickLine={false} axisLine={false} width={58} allowDecimals={format !== "count" && format !== "compact"} />
              <Tooltip
                isAnimationActive={false}
                cursor={kind === "bar" ? { fill: "var(--sunken)" } : { stroke: "var(--line-strong)" }}
                content={({ active, label, payload }) =>
                  active && payload?.length ? (
                    <div className="rounded-md border bg-raised px-3 py-2 text-xs shadow-pop">
                      <p className="mb-1 text-ink-2">{at(String(label))} UTC</p>
                      {series.map((s) => (
                        <p key={s.key} className="flex items-center gap-2">
                          <span aria-hidden className="size-2 rounded-[2px]" style={{ background: s.color }} />
                          <span className="max-w-48 truncate text-ink-2">{s.label}</span>
                          <span className="num ml-auto pl-3 font-medium">{show(payload[0]?.payload?.[s.key] as number | null)}</span>
                        </p>
                      ))}
                    </div>
                  ) : null
                }
              />
              {series.map((s, i) =>
                kind === "bar" ? (
                  <Bar key={s.key} dataKey={s.key} stackId="all" fill={s.color} stroke="var(--surface)" strokeWidth={series.length > 1 ? 1 : 0} maxBarSize={24} radius={i === series.length - 1 ? [3, 3, 0, 0] : 0} isAnimationActive={false} />
                ) : kind === "area" ? (
                  <Area key={s.key} dataKey={s.key} type="linear" stroke={s.color} strokeWidth={2} fill={s.color} fillOpacity={0.1} dot={data.length === 1} activeDot={{ r: 4, stroke: "var(--surface)", strokeWidth: 2 }} isAnimationActive={false} />
                ) : (
                  // A gap means no calls. Joining across it would invent a value.
                  <Line key={s.key} dataKey={s.key} type="linear" stroke={s.color} strokeWidth={2} dot={isolated(data, s.key, s.color)} activeDot={{ r: 4, stroke: "var(--surface)", strokeWidth: 2 }} connectNulls={false} isAnimationActive={false} />
                ),
              )}
              {reference && (
                <ReferenceLine y={reference.value} stroke="var(--ink-2)" strokeWidth={1.5} strokeDasharray="6 4" ifOverflow="extendDomain" label={{ value: `${reference.label} ${show(reference.value)}`, position: "insideTopRight", fill: "var(--ink-2)", fontSize: 11 }} />
              )}
            </ComposedChart>
          </ResponsiveContainer>
        </div>
      )}
    </figure>
  );
}

/** A point with no neighbour draws no line, so it needs a dot to be seen at all. */
function isolated(data: TimePoint[], key: string, color: string) {
  return function Dot({ cx, cy, index }: { cx?: number; cy?: number; index?: number }) {
    const i = index ?? 0;
    const alone = data[i]?.[key] != null && data[i - 1]?.[key] == null && data[i + 1]?.[key] == null;
    return alone && cx != null && cy != null ? <circle key={i} cx={cx} cy={cy} r={3} fill={color} /> : <g key={i} />;
  };
}
