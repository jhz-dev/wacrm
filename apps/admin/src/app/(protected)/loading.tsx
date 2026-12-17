export default function Loading() {
  return (
    <div aria-busy="true" aria-live="polite" className="animate-pulse">
      <div className="bg-muted h-8 w-48 rounded-lg" />
      <div className="bg-muted mt-3 h-4 w-96 max-w-full rounded" />
      <div className="border-border bg-card mt-8 rounded-xl border">
        <div className="border-border h-12 border-b" />
        <div className="space-y-3 p-5">
          <div className="bg-muted h-4 w-full max-w-md rounded" />
          <div className="bg-muted h-4 w-full max-w-sm rounded" />
          <div className="bg-muted h-4 w-full max-w-xs rounded" />
        </div>
      </div>
      <div className="border-border bg-card mt-8 h-48 rounded-xl border" />
      <p className="text-muted-foreground mt-4 text-sm">Loading…</p>
    </div>
  );
}
