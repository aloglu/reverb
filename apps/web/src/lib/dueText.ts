import { STUDY_DAY_START_HOUR } from '@reverb/shared';

const DAY_MS = 86_400_000;

function startOfDay(t: number) {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function studyDayEnd(now: number) {
  const d = new Date(now);
  d.setHours(STUDY_DAY_START_HOUR, 0, 0, 0);
  if (d.getTime() <= now) d.setDate(d.getDate() + 1);
  return d.getTime();
}

/** "Due at 6:40 PM", "Due tomorrow" or "Due Dec 9". */
export function dueText(at: number, now = Date.now(), locale?: string): string {
  const days = Math.round((startOfDay(at) - startOfDay(now)) / DAY_MS);
  if (days <= 0 || at < studyDayEnd(now)) {
    return `Due at ${new Date(at).toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' })}`;
  }
  if (days === 1) return 'Due tomorrow';
  return `Due ${new Date(at).toLocaleDateString(locale, { month: 'short', day: 'numeric' })}`;
}
