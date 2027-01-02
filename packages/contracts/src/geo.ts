/**
 * Shared location helpers and the numbers of the caretaker sign-in location rule (ADR 0016).
 * Used by the API (the only place that decides), and by the apps and their demo mocks to explain a result.
 */

export interface LatLng {
  lat: number;
  lng: number;
}

/** Great-circle distance in whole metres (haversine, mean Earth radius). */
export function distanceMeters(a: LatLng, b: LatLng): number {
  const R = 6_371_000;
  const rad = (x: number) => (x * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(Math.min(1, s))));
}

export const LOGIN_LOCATION = {
  /** A reading less precise than this (metres) is refused: LOCATION_INACCURATE. */
  maxAccuracyMeters: 100,
  /** Locking the place needs a better reading than an ordinary check. */
  lockAccuracyMeters: 50,
  /** System settings: loginRadiusMeters default and allowed range. */
  defaultRadiusMeters: 100,
  minRadiusMeters: 50,
  maxRadiusMeters: 500,
  /** Admin card: warn when the locked place is further than this from every current patient's home. */
  farFromPatientsMeters: 200,
  /** Admin card: how many recent checks it lists. */
  recentChecks: 30,
  /** History is deleted after this many days. */
  historyDays: 90,
  /** The calendar day that counts (a new check each day). */
  timeZone: 'Asia/Kolkata',
} as const;

/** "YYYY-MM-DD" of an instant in India (Asia/Kolkata has no daylight saving: UTC+05:30). */
export function indiaDay(at: Date = new Date()): string {
  return new Date(at.getTime() + 5.5 * 3_600_000).toISOString().slice(0, 10);
}
