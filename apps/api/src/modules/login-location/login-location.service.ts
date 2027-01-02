import {
  LOGIN_LOCATION,
  distanceMeters,
  type CaretakerLoginLocation,
  type LatLng,
  type LoginLocation,
  type SessionLoginLocation,
} from '@fc/contracts';
import { getDb, type Db } from '../../config/database';
import { writeAudit } from '../../common/audit';
import type { AuthContext, RequestMeta } from '../../common/context';
import { AppError, notFound } from '../../common/errors';
import { IST_OFFSET_MS, istDate, isoDay } from '../../common/utils/ist';
import type { LoginCheckKind, LoginCheckResult } from '../../generated/prisma/enums';
import { authRepository } from '../auth/auth.repository';
import { markSessionsRevoked } from '../auth/session-revocation';
import { settingsService } from '../settings/settings.service';
import { loginLocationRepository as repo } from './login-location.repository';

/**
 * Caretaker sign-in location (ADR 0016). A caretaker locks the place they work at once; from then on they sign in,
 * and pass one check per India calendar day, only within loginRadiusMeters of it. The API alone decides.
 */

export interface LocationInput {
  location?: LoginLocation | undefined;
  lockLocation?: boolean | undefined;
}

type PlaceRow = NonNullable<Awaited<ReturnType<typeof repo.find>>>;

const num = (d: { toNumber(): number } | null) => (d === null ? null : d.toNumber());
const placeOf = (row: PlaceRow | null): LatLng | null => {
  const lat = num(row?.latitude ?? null);
  const lng = num(row?.longitude ?? null);
  return row?.lockedAt && lat !== null && lng !== null ? { lat, lng } : null;
};
const exceptionActive = (row: PlaceRow | null, now: Date) => !!row?.allowedUntil && row.allowedUntil > now;

/** The next midnight in India, as an instant: when a one-day exception (and today's check) ends. */
export function nextIndiaMidnight(now = new Date()): Date {
  return new Date(istDate(now).getTime() + 86_400_000 - IST_OFFSET_MS);
}

function refuse(code: 'LOCATION_REQUIRED' | 'LOCATION_MOCKED' | 'LOCATION_INACCURATE' | 'LOCATION_NOT_LOCKED' | 'LOCATION_OUTSIDE', details?: Record<string, unknown>): AppError {
  const text: Record<typeof code, string> = {
    LOCATION_REQUIRED: 'Your location is needed to sign in',
    LOCATION_MOCKED: 'A fake location app is turned on',
    LOCATION_INACCURATE: 'The GPS signal is too weak',
    LOCATION_NOT_LOCKED: 'Lock the location of the house where you work to continue',
    LOCATION_OUTSIDE: 'You are too far from the house where you work',
  };
  return new AppError(code, text[code], details ? { details } : {});
}

export interface CheckOutcome {
  /** India date to store on the session as its last passed check; null when the rule is switched off. */
  checkedOn: Date | null;
}

export const loginLocationService = {
  /**
   * Applies the rule to a caretaker whose password and account were already checked. Throws a 403 LOCATION_* error
   * when they may not continue; every decided result is written to the history first (committed on its own, so a
   * refusal is kept). LOCATION_REQUIRED and LOCATION_NOT_LOCKED are steps of signing in: not recorded.
   */
  async enforce(userId: string, kind: LoginCheckKind, input: LocationInput, now = new Date()): Promise<CheckOutcome> {
    const settings = await settingsService.system();
    if (!settings.loginLocationEnabled) return { checkedOn: null };
    const db = getDb();
    const today = istDate(now);
    const loc = input.location;
    const reading = loc ? { lat: loc.lat, lng: loc.lng, accuracy: loc.accuracy ?? null } : null;
    const roundedAccuracy = reading?.accuracy === null || reading?.accuracy === undefined ? null : Math.round(reading.accuracy);

    let row = await repo.find(db, userId);
    const record = async (result: LoginCheckResult, place: LatLng | null) => {
      const distance = reading && place ? distanceMeters(reading, place) : null;
      await repo.record(db, { userId, kind, result, lat: reading?.lat ?? null, lng: reading?.lng ?? null, accuracy: roundedAccuracy, distance }, now);
      return distance;
    };

    // Admin's "allow from anywhere today": no checks, but a location that was sent is kept.
    if (exceptionActive(row, now)) {
      await record('allowed_by_admin', placeOf(row));
      return { checkedOn: today };
    }

    if (!loc || !reading) throw refuse('LOCATION_REQUIRED');
    if (loc.mocked === true) {
      await record('mocked', placeOf(row));
      throw refuse('LOCATION_MOCKED');
    }
    if (reading.accuracy === null || reading.accuracy > LOGIN_LOCATION.maxAccuracyMeters) {
      await record('inaccurate', placeOf(row));
      throw refuse('LOCATION_INACCURATE', { accuracyMeters: roundedAccuracy, requiredMeters: LOGIN_LOCATION.maxAccuracyMeters });
    }

    let place = placeOf(row);
    if (!place) {
      if (input.lockLocation !== true) throw refuse('LOCATION_NOT_LOCKED');
      if (reading.accuracy > LOGIN_LOCATION.lockAccuracyMeters) {
        await record('inaccurate', null);
        throw refuse('LOCATION_INACCURATE', { accuracyMeters: roundedAccuracy, requiredMeters: LOGIN_LOCATION.lockAccuracyMeters });
      }
      if (await repo.lockIfEmpty(db, userId, { lat: reading.lat, lng: reading.lng, accuracy: roundedAccuracy }, now)) {
        await record('locked', { lat: reading.lat, lng: reading.lng });
        return { checkedOn: today };
      }
      // Another request locked it a moment ago: this reading is checked against that place.
      row = await repo.find(db, userId);
      place = placeOf(row);
      if (!place) throw refuse('LOCATION_NOT_LOCKED');
    }

    // The radius is not widened by the reading's accuracy.
    const distance = distanceMeters(reading, place);
    if (distance <= settings.loginRadiusMeters) {
      await record('passed', place);
      return { checkedOn: today };
    }
    await record('outside', place);
    throw refuse('LOCATION_OUTSIDE', { distanceMeters: distance, radiusMeters: settings.loginRadiusMeters });
  },

  /** What a caretaker's app is told with its session (never coordinates). Other roles: undefined. */
  async sessionInfo(user: { id: string; role: string }, checkedOn: Date | null, now = new Date()): Promise<SessionLoginLocation | undefined> {
    if (user.role !== 'caretaker') return undefined;
    const [settings, row] = await Promise.all([settingsService.system(), repo.find(getDb(), user.id)]);
    return {
      required: settings.loginLocationEnabled && !exceptionActive(row, now),
      lockedAt: row?.lockedAt ? row.lockedAt.toISOString() : null,
      checkedOn: checkedOn ? isoDay(checkedOn) : null,
    };
  },

  /** Refresh: is today's check (India date) still due for this session? Only while the rule is switched on. */
  async dailyCheckDue(checkedOn: Date | null, now = new Date()): Promise<boolean> {
    if (checkedOn && checkedOn.getTime() === istDate(now).getTime()) return false;
    return (await settingsService.system()).loginLocationEnabled;
  },

  /**
   * Live sockets of a caretaker session: may this session stay connected today? Yes when the rule is off, today's
   * check passed, or a one-day exception is active.
   */
  async sessionClearedToday(userId: string, checkedOn: Date | null, now = new Date()): Promise<boolean> {
    if (checkedOn && checkedOn.getTime() === istDate(now).getTime()) return true;
    if (!(await settingsService.system()).loginLocationEnabled) return true;
    return exceptionActive(await repo.find(getDb(), userId), now);
  },

  markSessionChecked(db: Db, sessionId: string, day: Date) {
    return repo.markSessionChecked(db, sessionId, day);
  },

  /* ───────────── Admin (caretakers only; anyone else is a 404) ───────────── */

  async detail(id: string, now = new Date()): Promise<CaretakerLoginLocation> {
    const db = getDb();
    await caretakerOr404(db, id);
    const [row, assignments, checks] = await Promise.all([repo.find(db, id), repo.currentPatients(db, id), repo.recent(db, id, LOGIN_LOCATION.recentChecks)]);
    const place = placeOf(row);
    const patients = assignments.map(({ patient: p }) => {
      const lat = num(p.latitude);
      const lng = num(p.longitude);
      return { _id: p.id, name: p.name, lat, lng, distanceMeters: place && lat !== null && lng !== null ? distanceMeters(place, { lat, lng }) : null };
    });
    const measured = patients.filter((p) => p.distanceMeters !== null);
    return {
      place: place && row?.lockedAt ? { lat: place.lat, lng: place.lng, accuracy: row.accuracyM, lockedAt: row.lockedAt.toISOString() } : null,
      allowedUntil: exceptionActive(row, now) && row?.allowedUntil ? row.allowedUntil.toISOString() : null,
      patients,
      farFromAllPatients: measured.length > 0 && measured.every((p) => (p.distanceMeters ?? 0) > LOGIN_LOCATION.farFromPatientsMeters),
      checks: checks.map((c) => ({
        _id: c.id,
        at: c.checkedAt.toISOString(),
        kind: c.kind,
        result: c.result,
        lat: num(c.latitude),
        lng: num(c.longitude),
        accuracy: c.accuracyM,
        distanceMeters: c.distanceM,
      })),
    };
  },

  /** Clears the place and ends the caretaker's sessions: they lock a new place at their next sign-in. */
  async reset(auth: AuthContext, id: string, reason: string, meta: RequestMeta): Promise<CaretakerLoginLocation> {
    const db = getDb();
    const target = await caretakerOr404(db, id);
    const ended = await db.$transaction(async (tx) => {
      const before = await repo.find(tx, id);
      await repo.clearPlace(tx, id);
      const sessions = await authRepository.revokeSessions(tx, id);
      await writeAudit(
        tx,
        {
          action: 'update',
          resource: 'user',
          resourceId: id,
          resourceLabel: target.name,
          performedById: auth.userId,
          // The reason and what changed; never coordinates.
          changes: { loginLocation: { from: before?.lockedAt ? 'locked' : 'not_locked', to: 'not_locked' }, reason, sessionsEnded: sessions.length },
        },
        meta,
      );
      return sessions;
    });
    await markSessionsRevoked(ended);
    return loginLocationService.detail(id);
  },

  /** "Allow from anywhere today": until the next midnight in India. */
  async allowToday(auth: AuthContext, id: string, reason: string, meta: RequestMeta, now = new Date()): Promise<CaretakerLoginLocation> {
    const db = getDb();
    const target = await caretakerOr404(db, id);
    const until = nextIndiaMidnight(now);
    await db.$transaction(async (tx) => {
      await repo.allowUntil(tx, id, until);
      await writeAudit(
        tx,
        { action: 'update', resource: 'user', resourceId: id, resourceLabel: target.name, performedById: auth.userId, changes: { loginLocation: { allowedUntil: until.toISOString() }, reason } },
        meta,
      );
    });
    return loginLocationService.detail(id, now);
  },

  /** Daily job: the history is kept for 90 days. */
  async cleanup(now = new Date()): Promise<number> {
    const before = new Date(now.getTime() - LOGIN_LOCATION.historyDays * 86_400_000);
    return (await repo.deleteOlderThan(getDb(), before)).count;
  },
};

async function caretakerOr404(db: Db, id: string): Promise<{ id: string; name: string }> {
  const user = await db.user.findUnique({ where: { id }, select: { id: true, name: true, role: true } });
  if (!user || user.role !== 'caretaker') throw notFound('Caretaker not found');
  return user;
}
