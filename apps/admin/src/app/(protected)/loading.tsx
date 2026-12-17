export default function Loading() {
  return (
    <div aria-busy="true" aria-live="polite" className="animate-pulse">
      <div className="h-8 w-48 rounded bg-slate-200" />
      <div className="mt-4 h-4 w-96 max-w-full rounded bg-slate-200" />
      <div className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <div className="h-28 rounded-lg border border-slate-200 bg-white" />
        <div className="h-28 rounded-lg border border-slate-200 bg-white" />
        <div className="h-28 rounded-lg border border-slate-200 bg-white" />
      </div>
      <p className="mt-4 text-sm text-slate-500">Loading…</p>
    </div>
  );
}
