import { ArrowDownRight, ArrowRight, ArrowUpRight } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * Period-over-period change. Direction is shown by an arrow and the sign, never by colour alone.
 * `lowerIsBetter` flips the good/bad tone (average position: a smaller number is better).
 * `absolute` shows a difference (e.g. position -1.2) instead of a percentage.
 */
export function Delta({ value, lowerIsBetter = false, absolute = false, suffix = "vs previous period" }: {
  value: number | null; lowerIsBetter?: boolean; absolute?: boolean; suffix?: string;
}) {
  if (value == null || !Number.isFinite(value)) return <span className="text-xs text-ink-500">no previous data</span>;
  const flat = Math.abs(value) < (absolute ? 0.05 : 0.005);
  const up = value > 0;
  const good = flat ? null : up !== lowerIsBetter;
  const Icon = flat ? ArrowRight : up ? ArrowUpRight : ArrowDownRight;
  const text = absolute ? `${up ? "+" : ""}${value.toFixed(1)}` : `${up ? "+" : ""}${(value * 100).toFixed(1)}%`;
  return (
    <span className="inline-flex items-center gap-1 text-xs">
      <span className={cn("inline-flex items-center gap-0.5 font-medium", good === null ? "text-ink-600" : good ? "text-success" : "text-error")}>
        <Icon className="size-3.5" aria-hidden />{text}
      </span>
      <span className="text-ink-500">{suffix}</span>
    </span>
  );
}
