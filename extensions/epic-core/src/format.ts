/**
 * Shared row-reason rendering: `finished(exit N)` prints as `finished exit N`
 * (the row's machine-facing status and its `also`-list rendering must never
 * drift — index.ts and pipeline.ts both render the same statuses).
 */
export function statusBracket(status: string | null): string {
  const finished = status?.match(/^finished\(exit (.*)\)$/);
  return finished ? `finished exit ${finished[1]}` : (status ?? "unknown");
}
