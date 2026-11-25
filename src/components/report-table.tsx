import { EmptyState } from "@/components/ui";

/** Report table: first column is the label (start-aligned), the rest are numbers (end-aligned, tabular). */
export function ReportTable({ head, rows, empty }: {
  head: string[]; empty: string;
  rows: { key: string; first: React.ReactNode; cells: React.ReactNode[] }[];
}) {
  if (!rows.length) return <div className="p-5"><EmptyState title={empty} /></div>;
  return (
    <table className="w-full min-w-[420px] text-sm">
      <thead className="border-b border-ink-100 text-xs uppercase tracking-wide text-ink-500">
        <tr>{head.map((h, i) => <th key={h} className={`px-3 py-2.5 font-medium ${i === 0 ? "text-start" : "text-end"}`}>{h}</th>)}</tr>
      </thead>
      <tbody className="divide-y divide-ink-100">
        {rows.map((r) => (
          <tr key={r.key} className="hover:bg-ink-50">
            <td className="px-3 py-2">{r.first}</td>
            {r.cells.map((c, i) => <td key={i} className="px-3 py-2 text-end tabular-nums text-ink-700">{c}</td>)}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
