// Shared semantic class tokens for the admin console. Colors, radii and
// focus rings come from the Chatteo app tokens mapped in globals.css so
// every admin surface uses the same dark + emerald system.

export const pageHeaderClass =
  'flex flex-wrap items-start justify-between gap-4';
export const pageTitleClass =
  'text-2xl font-semibold tracking-tight text-foreground';
export const pageLeadClass =
  'mt-2 max-w-2xl text-sm leading-6 text-muted-foreground';
export const sectionClass = 'mt-10';
export const sectionTitleClass =
  'text-base font-semibold tracking-tight text-foreground';
export const sectionHeaderClass =
  'flex flex-wrap items-center justify-between gap-3';

export const cardClass = 'rounded-xl border border-border bg-card';
export const cardPaddedClass = `${cardClass} p-5`;
export const panelHeaderClass =
  'flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-3.5';

export const labelClass = 'block text-sm font-medium text-foreground';
export const inputClass =
  'mt-1 block w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground transition-colors focus:border-primary focus:outline-none focus:ring-2 focus:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-60';
export const selectClass = inputClass;

export const buttonClass =
  'inline-flex items-center justify-center rounded-lg bg-primary px-3.5 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring active:bg-primary-hover disabled:cursor-not-allowed disabled:opacity-60';
export const secondaryButtonClass =
  'inline-flex items-center justify-center rounded-lg border border-border bg-card-2 px-3.5 py-2 text-sm font-medium text-foreground transition-colors hover:border-muted-foreground/30 hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring active:bg-secondary disabled:cursor-not-allowed disabled:opacity-60';
export const dangerButtonClass =
  'inline-flex items-center justify-center rounded-lg border border-status-critical/35 bg-status-critical/10 px-3.5 py-2 text-sm font-medium text-foreground transition-colors hover:bg-status-critical/20 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-status-critical active:bg-status-critical/25 disabled:cursor-not-allowed disabled:opacity-60';

export const badgeClass =
  'inline-flex items-center gap-1 rounded-full border border-border bg-muted/50 px-2 py-0.5 text-xs font-medium text-muted-foreground';
export const badgeEnabledClass =
  'inline-flex items-center gap-1 rounded-full border border-primary/35 bg-primary-soft px-2 py-0.5 text-xs font-medium text-foreground';
export const badgeWarningClass =
  'inline-flex items-center gap-1 rounded-full border border-status-warning/35 bg-status-warning/10 px-2 py-0.5 text-xs font-medium text-foreground';
export const badgeCriticalClass =
  'inline-flex items-center gap-1 rounded-full border border-status-critical/35 bg-status-critical/10 px-2 py-0.5 text-xs font-medium text-foreground';

export const monoClass = 'font-mono text-xs text-muted-foreground';
export const inlineCodeClass =
  'rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground';

export const noticeClass =
  'rounded-xl border border-primary/30 bg-primary-soft px-4 py-3 text-sm text-foreground';
export const errorClass =
  'rounded-xl border border-status-critical/40 bg-status-critical/10 px-4 py-3 text-sm text-foreground';
export const warningPanelClass =
  'rounded-xl border border-status-warning/35 bg-status-warning/10 px-4 py-3 text-sm text-foreground';
export const roleNoteClass =
  'rounded-xl border border-border bg-card-2/60 px-4 py-3 text-sm text-muted-foreground';

export const linkClass =
  'font-medium text-foreground underline decoration-border underline-offset-4 transition-colors hover:decoration-primary';
export const backLinkClass =
  'inline-flex items-center text-sm font-medium text-muted-foreground transition-colors hover:text-foreground';
export const fieldHintClass = 'mt-1 text-xs leading-5 text-muted-foreground';
export const emptyStateClass =
  'px-5 py-10 text-center text-sm text-muted-foreground';

export const formGridClass = 'grid gap-4 sm:grid-cols-2 lg:grid-cols-3';
export const tableWrapClass =
  'mt-4 overflow-x-auto rounded-xl border border-border bg-card';
export const tableClass = 'min-w-full divide-y divide-border text-sm';
export const theadClass = 'bg-card-2/60';
export const thClass =
  'px-4 py-2.5 text-left text-[11px] font-semibold tracking-wider text-muted-foreground uppercase';
export const tdClass = 'px-4 py-3 align-top text-sm text-foreground';
export const tdMutedClass =
  'px-4 py-3 align-top font-mono text-xs whitespace-nowrap text-muted-foreground';
export const codePanelClass =
  'mt-1 max-h-64 overflow-auto rounded-lg border border-border bg-background p-3 font-mono text-xs leading-5 text-foreground/90';
