"use client";

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { fmtCompact, fmtInt, fmtLongDate, fmtShortDate } from "@/lib/format";

export interface Point { date: string; value: number | null }

const HEIGHT = 200;
const PAD = { top: 12, right: 16, bottom: 26, left: 48 };
const SERIES = "#d4001c"; // brand red, validated as a series colour on white (dataviz validator: all checks pass)
const GRID = "#edeaea";   // ink-100: hairline grid, one step off the surface
const MIN_LABEL_GAP = 64; // px between a date label and the last one, so they never overlap

/** Round, readable axis ticks from 0 to just above the maximum. */
export function niceTicks(max: number, count = 4): number[] {
  if (!(max > 0)) return [0, 1];
  const raw = max / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? 10 * mag;
  const ticks: number[] = [];
  for (let v = 0; v <= max + step * 0.0001; v += step) ticks.push(Number(v.toFixed(6)));
  if (ticks[ticks.length - 1] < max) ticks.push(Number((ticks[ticks.length - 1] + step).toFixed(6)));
  return ticks;
}

/** Rankings start at 1: label the top "1" and drop the next tick if it would sit cramped right under it. */
export function rankTicks(raw: number[]): number[] {
  const step = raw[1] - raw[0];
  return [1, ...raw.slice(1).filter((t, i) => i > 0 || t - 1 >= step * 0.75)];
}

/**
 * Single-series daily line chart (one measure per chart: two measures of different scale get two charts).
 * Hover or arrow keys move a crosshair that snaps to the nearest day; the tooltip shows the value.
 * A table view of the same numbers is always available below the chart.
 */
const FORMATS = { int: fmtInt, decimal: (n: number) => n.toFixed(1), percent: (n: number) => `${Math.round(n)}%` } as const;

export function LineChart({ data, label, valueFormat = "int", invert = false, summary }: {
  data: Point[]; label: string;
  /** What the table-view summary shows: a sum for counts (clicks, sessions), the latest value for scores
   *  (Domain Authority), the best value for rankings. Defaults to "best" when inverted, else "total". */
  summary?: "total" | "latest" | "best";
  /** A name, not a function: server pages cannot pass functions to this client component. */
  valueFormat?: keyof typeof FORMATS;
  /** For rankings: 1 at the top, larger (worse) numbers further down. */
  invert?: boolean;
}) {
  const format = FORMATS[valueFormat];
  const wrap = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(640);
  const [active, setActive] = useState<number | null>(null);
  const tableId = useId();

  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setWidth(Math.max(280, Math.floor(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const { ticks, x, y, path } = useMemo(() => {
    const values = data.map((d) => d.value ?? 0);
    const raw = niceTicks(Math.max(...values, 0));
    const ticks = invert ? rankTicks(raw) : raw;
    const top = raw[raw.length - 1] || 1;
    const innerW = width - PAD.left - PAD.right;
    const innerH = HEIGHT - PAD.top - PAD.bottom;
    const x = (i: number) => PAD.left + (data.length <= 1 ? innerW / 2 : (i / (data.length - 1)) * innerW);
    const y = invert
      ? (v: number) => PAD.top + ((v - 1) / Math.max(top - 1, 1)) * innerH
      : (v: number) => PAD.top + innerH - (v / top) * innerH;
    let path = "";
    data.forEach((d, i) => {
      if (d.value == null) return;
      path += `${path && data[i - 1]?.value != null ? "L" : "M"}${x(i).toFixed(1)},${y(d.value).toFixed(1)}`;
    });
    return { ticks, x, y, path };
  }, [data, width, invert]);

  if (!data.length) return <p className="py-8 text-center text-sm text-ink-500">No data for this period.</p>;

  const xLabelEvery = Math.max(1, Math.ceil(data.length / Math.max(2, Math.floor(width / 90))));
  const onMove = (e: PointerEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const px = ((e.clientX - rect.left) / rect.width) * width;
    const innerW = width - PAD.left - PAD.right;
    const i = Math.round(((px - PAD.left) / innerW) * (data.length - 1));
    setActive(Math.min(Math.max(i, 0), data.length - 1));
  };
  const onKey = (e: KeyboardEvent<SVGSVGElement>) => {
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      setActive((a) => Math.min(Math.max((a ?? (e.key === "ArrowRight" ? -1 : data.length)) + (e.key === "ArrowRight" ? 1 : -1), 0), data.length - 1));
    } else if (e.key === "Escape") setActive(null);
  };
  const a = active != null ? data[active] : null;
  const total = data.reduce((s, d) => s + (d.value ?? 0), 0);
  const known = data.filter((d) => d.value != null);
  const mode = summary ?? (invert ? "best" : "total");
  const summaryText = !known.length ? "no data"
    : mode === "total" ? `total ${format(total)}`
    : mode === "latest" ? `latest ${format(known[known.length - 1].value!)}`
    : `best ${format(invert ? Math.min(...known.map((d) => d.value!)) : Math.max(...known.map((d) => d.value!)))}`;
  const last = data[data.length - 1];

  return (
    <div ref={wrap} className="relative w-full">
      <svg
        width={width} height={HEIGHT} role="img" tabIndex={0}
        aria-label={`${label}, daily from ${fmtLongDate(data[0].date)} to ${fmtLongDate(last.date)}. Use the left and right arrow keys to read each day.`}
        aria-describedby={tableId}
        className="block touch-pan-y outline-none focus-visible:ring-2 focus-visible:ring-red-200"
        onPointerMove={onMove} onPointerLeave={() => setActive(null)} onKeyDown={onKey} onBlur={() => setActive(null)}
      >
        {ticks.map((t) => (
          <g key={t}>
            <line x1={PAD.left} x2={width - PAD.right} y1={y(t)} y2={y(t)} stroke={GRID} strokeWidth={1} />
            <text x={PAD.left - 8} y={y(t)} dy="0.32em" textAnchor="end" className="fill-ink-500 text-[11px] tabular-nums">{fmtCompact(t)}</text>
          </g>
        ))}
        {data.map((d, i) => (i === data.length - 1 || (i % xLabelEvery === 0 && x(data.length - 1) - x(i) >= MIN_LABEL_GAP)) ? (
          <text key={d.date} x={x(i)} y={HEIGHT - 8} textAnchor={i === 0 ? "start" : i === data.length - 1 ? "end" : "middle"} className="fill-ink-500 text-[11px]">
            {fmtShortDate(d.date)}
          </text>
        ) : null)}
        <path d={path} fill="none" stroke={SERIES} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
        {data.map((d, i) => d.value != null && data[i - 1]?.value == null && data[i + 1]?.value == null
          ? <circle key={`p${d.date}`} cx={x(i)} cy={y(d.value)} r={3} fill={SERIES} /> : null)}
        {a && active != null && (
          <g pointerEvents="none">
            <line x1={x(active)} x2={x(active)} y1={PAD.top} y2={HEIGHT - PAD.bottom} stroke="#8f8888" strokeWidth={1} />
            {a.value != null && <circle cx={x(active)} cy={y(a.value)} r={5} fill={SERIES} stroke="#ffffff" strokeWidth={2} />}
          </g>
        )}
      </svg>
      {a && active != null && (
        <div
          role="status"
          className="pointer-events-none absolute top-1 z-10 min-w-32 rounded-lg border border-ink-200 bg-white px-3 py-2 shadow-md"
          style={{ left: Math.min(Math.max(x(active) - 64, 0), width - 140) }}
        >
          <p className="text-base font-semibold tabular-nums text-ink-950">{a.value == null ? "–" : format(a.value)}</p>
          <p className="flex items-center gap-1.5 text-xs text-ink-500">
            <span className="inline-block h-0.5 w-3 rounded" style={{ background: SERIES }} aria-hidden />{label}
          </p>
          <p className="mt-0.5 text-xs text-ink-500">{fmtLongDate(a.date)}</p>
        </div>
      )}
      <details className="mt-1 text-xs text-ink-500">
        <summary className="cursor-pointer select-none hover:text-ink-700">Table view · {summaryText}</summary>
        <div className="mt-2 max-h-56 overflow-y-auto">
          <table id={tableId} className="w-full text-start">
            <thead><tr><th className="py-1 text-start font-medium">Date</th><th className="py-1 text-end font-medium">{label}</th></tr></thead>
            <tbody>
              {data.map((d) => (
                <tr key={d.date} className="border-t border-ink-100">
                  <td className="py-1">{fmtLongDate(d.date)}</td>
                  <td className="py-1 text-end tabular-nums text-ink-800">{d.value == null ? "–" : format(d.value)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}
