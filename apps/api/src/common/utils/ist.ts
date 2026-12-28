/**
 * Visits are stored as an IST calendar date (`date`, DATE) plus wall-clock times (`start_time`/`end_time`,
 * TIME). The API exposes ISO instants (`start`/`end`), so conversions live here. India has no DST.
 */
export const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/** The IST calendar date of an instant, as a DATE value (midnight UTC of that day). */
export function istDate(at = new Date()): Date {
  const ist = new Date(at.getTime() + IST_OFFSET_MS);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()));
}

/** First day of the current and the next month in India, as DATE values. */
export function istMonthBounds(now = new Date()): [Date, Date] {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  const y = ist.getUTCFullYear();
  const m = ist.getUTCMonth();
  return [new Date(Date.UTC(y, m, 1)), new Date(Date.UTC(y, m + 1, 1))];
}

/** DATE (IST day) + TIME (IST wall clock, as Prisma returns it: 1970-01-01T<time>Z) → the instant. */
export function istInstant(date: Date, time: Date): Date {
  const ms = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), time.getUTCHours(), time.getUTCMinutes(), time.getUTCSeconds());
  return new Date(ms - IST_OFFSET_MS);
}

/** Whole years between the date of birth and today (IST). */
export function ageOn(dob: Date, today = istDate()): number {
  let age = today.getUTCFullYear() - dob.getUTCFullYear();
  const beforeBirthday = today.getUTCMonth() < dob.getUTCMonth() || (today.getUTCMonth() === dob.getUTCMonth() && today.getUTCDate() < dob.getUTCDate());
  if (beforeBirthday) age -= 1;
  return Math.max(0, age);
}

/** "YYYY-MM-DD" of a DATE value. */
export const isoDay = (d: Date) => d.toISOString().slice(0, 10);

/** "HH:mm" (IST wall clock) → a TIME value as Prisma stores it (1970-01-01T<time>Z). */
export function timeOf(hhmm: string): Date {
  const [h, m] = hhmm.split(':').map(Number);
  return new Date(Date.UTC(1970, 0, 1, h ?? 0, m ?? 0));
}

/** "YYYY-MM-DD" → a DATE value (midnight UTC of that day). */
export const dayOf = (day: string) => new Date(`${day}T00:00:00Z`);

/** The IST date and wall-clock time of an instant, as DATE and TIME values. */
export function istParts(at: Date): { date: Date; time: Date } {
  const ist = new Date(at.getTime() + IST_OFFSET_MS);
  return {
    date: new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate())),
    time: new Date(Date.UTC(1970, 0, 1, ist.getUTCHours(), ist.getUTCMinutes(), ist.getUTCSeconds())),
  };
}

const DATE_FMT = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
const TIME_FMT = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' });
/** "24 Dec 2026" in India (notification texts). */
export const formatIstDate = (at: Date) => DATE_FMT.format(at);
/** "9:30 AM" in India (notification texts). */
export const formatIstTime = (at: Date) => TIME_FMT.format(at);
