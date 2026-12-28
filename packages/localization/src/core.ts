/**
 * Platform-neutral parts of the localisation package: language list, namespaces and formatters.
 * Safe to import from React Native (no Vite, DOM or browser-detector code here).
 */
export const LANGUAGES = [
  { code: 'en', label: 'English', native: 'English' },
  { code: 'kn', label: 'Kannada', native: 'ಕನ್ನಡ' },
  { code: 'tcy', label: 'Tulu', native: 'ತುಳು' },
  { code: 'hi', label: 'Hindi', native: 'हिन्दी' },
  { code: 'ta', label: 'Tamil', native: 'தமிழ்' },
  { code: 'te', label: 'Telugu', native: 'తెలుగు' },
] as const;
export type LanguageCode = (typeof LANGUAGES)[number]['code'];

/** Loaded on start; everything else is lazy-loaded when its route mounts. */
export const CORE_NAMESPACES = ['common', 'errors', 'validation'] as const;

/** Locale-aware formatting helpers (never inline locale logic in components). */
export function formatDate(value: string | Date, lng: string, opts: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short', year: 'numeric' }) {
  return new Intl.DateTimeFormat(intlLocale(lng), { timeZone: 'Asia/Kolkata', ...opts }).format(new Date(value));
}
export function formatTime(value: string | Date, lng: string) {
  return new Intl.DateTimeFormat(intlLocale(lng), { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit' }).format(new Date(value));
}
export function formatNumber(value: number, lng: string, opts?: Intl.NumberFormatOptions) {
  return new Intl.NumberFormat(intlLocale(lng), opts).format(value);
}
export function formatRelative(value: string | Date, lng: string, now = Date.now()) {
  const diff = (new Date(value).getTime() - now) / 1000;
  const rtf = new Intl.RelativeTimeFormat(intlLocale(lng), { numeric: 'auto' });
  const abs = Math.abs(diff);
  if (abs < 60) return rtf.format(Math.round(diff), 'second');
  if (abs < 3600) return rtf.format(Math.round(diff / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(diff / 3600), 'hour');
  return rtf.format(Math.round(diff / 86400), 'day');
}
/** Tulu has no CLDR data; format dates and numbers with Kannada conventions. */
export function intlLocale(lng: string) {
  const map: Record<string, string> = { en: 'en-IN', kn: 'kn-IN', tcy: 'kn-IN', hi: 'hi-IN', ta: 'ta-IN', te: 'te-IN' };
  return map[lng] ?? 'en-IN';
}
