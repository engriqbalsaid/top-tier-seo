// Shown at once while a dashboard page loads its data, so navigating feels instant (the sidebar stays as it is).
export default function Loading() {
  const bar = "animate-pulse rounded-lg bg-ink-100";
  return (
    <div role="status" aria-live="polite" aria-label="Loading">
      <div className={`${bar} h-7 w-64`} />
      <div className={`${bar} mt-3 h-4 w-full max-w-2xl`} />
      <div className="mt-6 grid grid-cols-2 gap-4 lg:grid-cols-4">
        {[0, 1, 2, 3].map((i) => <div key={i} className="h-24 animate-pulse rounded-xl border border-ink-100 bg-white" />)}
      </div>
      <div className="mt-6 space-y-2 rounded-xl border border-ink-100 bg-white p-5">
        {[0, 1, 2, 3, 4, 5, 6, 7].map((i) => <div key={i} className={`${bar} h-5`} style={{ width: `${92 - (i % 3) * 14}%` }} />)}
      </div>
      <span className="sr-only">Loading…</span>
    </div>
  );
}
