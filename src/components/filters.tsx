import Link from "next/link";
import { cn } from "@/lib/utils";

type Option = { key: string; label: string };

/** One filter group rendered as links: each keeps the other filters in the URL. */
export function FilterGroup({ basePath, param, options, current, params, label }: {
  basePath: string; param: string; options: readonly Option[]; current: string; params: Record<string, string>; label: string;
}) {
  return (
    <div role="group" aria-label={label} className="inline-flex flex-wrap gap-1 rounded-lg border border-ink-200 bg-white p-1">
      {options.map((o) => {
        const qs = new URLSearchParams({ ...params, [param]: o.key }).toString();
        const active = o.key === current;
        return (
          <Link
            key={o.key} href={`${basePath}?${qs}`} aria-current={active ? "true" : undefined} scroll={false}
            className={cn("rounded-md px-2.5 py-1 text-xs font-medium transition",
              active ? "bg-ink-900 text-white" : "text-ink-600 hover:bg-ink-100 hover:text-ink-900")}
          >
            {o.label}
          </Link>
        );
      })}
    </div>
  );
}

/** The single filter row above all charts and tables of a report page. */
export function FilterRow({ children, note }: { children: React.ReactNode; note?: React.ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-center gap-2">
      {children}
      {note && <p className="ms-auto text-xs text-ink-500">{note}</p>}
    </div>
  );
}
