/** Whole calendar days between a time and now, on this device: 0 is today, 1 is yesterday. */
export function daysAgo(at: number, now = new Date()): number {
  const d = new Date(at);
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const that = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  // Rounded: a day with a clock change has 23 or 25 hours.
  return Math.round((day - that) / 86_400_000);
}
