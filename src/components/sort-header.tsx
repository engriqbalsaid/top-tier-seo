import Link from "next/link";
import { ArrowDown, ArrowUp, ArrowUpDown } from "lucide-react";
import { cn } from "@/lib/utils";

export type SortDir = "asc" | "desc";

/** Reads ?sort=&dir= against the allowed columns; falls back to the default. */
export function parseSort<T extends string>(sp: Record<string, string | string[] | undefined>, columns: readonly T[], fallback: T, fallbackDir: SortDir) {
  const sort = columns.find((c) => c === sp.sort) ?? fallback;
  const dir: SortDir = sp.dir === "asc" || sp.dir === "desc" ? sp.dir : sort === fallback ? fallbackDir : "desc";
  return { sort, dir };
}

/**
 * A table header that sorts by its column: the first click uses `firstDir`, the next click reverses it.
 * Plain links, so it works without client JavaScript and keeps the other filters (params).
 */
export function SortHeader({ label, column, sort, dir, firstDir = "desc", basePath, params, align = "end" }: {
  label: string; column: string; sort: string; dir: SortDir; firstDir?: SortDir; basePath: string;
  params: Record<string, string>; align?: "start" | "end";
}) {
  const active = sort === column;
  const next: SortDir = active ? (dir === "asc" ? "desc" : "asc") : firstDir;
  const qs = new URLSearchParams({ ...params, sort: column, dir: next }).toString();
  const Icon = !active ? ArrowUpDown : dir === "asc" ? ArrowUp : ArrowDown;
  return (
    <th scope="col" aria-sort={active ? (dir === "asc" ? "ascending" : "descending") : "none"}
      className={cn("px-3 py-2.5 font-medium", align === "end" ? "text-end" : "text-start")}>
      <Link href={`${basePath}?${qs}`} title={`Sort by ${label.toLowerCase()} (${next === "asc" ? "ascending" : "descending"})`}
        className={cn("inline-flex items-center gap-1 uppercase hover:text-ink-900", active && "text-ink-900")}>
        {label}<Icon className={cn("size-3.5", !active && "opacity-40")} aria-hidden />
      </Link>
    </th>
  );
}
