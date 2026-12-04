import Link from "next/link";
import { cn } from "@/lib/utils";

export const PAGE_SIZE = 50;

/** Page number from ?page= (1 when missing or invalid). */
export function parsePage(sp: Record<string, string | string[] | undefined>): number {
  const n = Number(Array.isArray(sp.page) ? sp.page[0] : sp.page);
  return Number.isInteger(n) && n > 1 ? Math.min(n, 100_000) : 1;
}

/** One page of rows (the page number is clamped to the last page). */
export function pageSlice<T>(rows: T[], page: number, size = PAGE_SIZE): { rows: T[]; page: number; pages: number } {
  const pages = Math.max(1, Math.ceil(rows.length / size));
  const p = Math.min(page, pages);
  return { rows: rows.slice((p - 1) * size, p * size), page: p, pages };
}

/** Offsets for a database range query (Supabase .range(from, to) is inclusive). */
export function pageRange(page: number, size = PAGE_SIZE): { from: number; to: number } {
  return { from: (page - 1) * size, to: page * size - 1 };
}

/** Page numbers to show: first, last, and two either side of the current page; null marks a gap. */
export function pageNumbers(page: number, pages: number): (number | null)[] {
  const out: (number | null)[] = [];
  for (let p = 1; p <= pages; p++) {
    if (p === 1 || p === pages || Math.abs(p - page) <= 2) out.push(p);
    else if (out[out.length - 1] !== null) out.push(null);
  }
  return out;
}

/** "Showing 51–100 of 752" with previous / next and page links. Keeps the other query parameters. */
export function Pager({ basePath, params = {}, page, total, size = PAGE_SIZE, label = "rows", className }: {
  basePath: string; params?: Record<string, string>; page: number; total: number; size?: number; label?: string; className?: string;
}) {
  const pages = Math.max(1, Math.ceil(total / size));
  if (total <= size) return null;
  const href = (p: number) => {
    const qs = new URLSearchParams({ ...params, ...(p > 1 ? { page: String(p) } : {}) }).toString();
    return qs ? `${basePath}?${qs}` : basePath;
  };
  const first = (page - 1) * size + 1, last = Math.min(page * size, total);
  const btn = "inline-flex h-8 min-w-8 items-center justify-center rounded-lg border px-2 text-xs font-medium";
  return (
    <nav aria-label="Pagination" className={cn("flex flex-wrap items-center justify-between gap-3 border-t border-ink-100 px-4 py-3 text-xs text-ink-600", className)}>
      <p>Showing <b>{first.toLocaleString("en")}–{last.toLocaleString("en")}</b> of <b>{total.toLocaleString("en")}</b> {label}</p>
      <div className="flex flex-wrap items-center gap-1">
        {page > 1 ? <Link href={href(page - 1)} className={cn(btn, "border-ink-200 bg-white hover:bg-ink-50")} rel="prev">Previous</Link>
          : <span className={cn(btn, "border-ink-100 text-ink-300")} aria-disabled="true">Previous</span>}
        {pageNumbers(page, pages).map((p, i) => p === null
          ? <span key={`gap-${i}`} className="px-1 text-ink-400">…</span>
          : <Link key={p} href={href(p)} aria-current={p === page ? "page" : undefined}
              className={cn(btn, p === page ? "border-ink-900 bg-ink-900 text-white" : "border-ink-200 bg-white hover:bg-ink-50")}>{p}</Link>)}
        {page < pages ? <Link href={href(page + 1)} className={cn(btn, "border-ink-200 bg-white hover:bg-ink-50")} rel="next">Next</Link>
          : <span className={cn(btn, "border-ink-100 text-ink-300")} aria-disabled="true">Next</span>}
      </div>
    </nav>
  );
}
