import type { CheckInResponse } from '@fc/contracts';
import { getDb, type Db, type Tx } from '../../config/database';
import { writeAudit } from '../../common/audit';
import type { AuthContext, RequestMeta } from '../../common/context';
import { AppError, isExclusionViolation, notFound } from '../../common/errors';
import { istInstant, isoDay } from '../../common/utils/ist';
import { requestOutboxPublish } from '../../infra/outbox/publisher';
import { settingsService } from '../settings/settings.service';
import { visitCompleted, visitStatusChanged, type VisitFacts } from './visit-notices';
import { visitsRepository as repo, type OwnVisitRow } from './visits.repository';
import type { CheckInInput } from './visits.schemas';

/** Check-in opens this long before the start (and closes at the end). */
export const CHECK_IN_OPENS_MS = 30 * 60_000;
/** Phone clocks drift: a check-in "at" up to this far ahead of the server is accepted. */
const CLOCK_SKEW_MS = 5 * 60_000;

interface Point {
  lat: number;
  lng: number;
}

/** Great-circle distance in metres (haversine). */
export function distanceMeters(a: Point, b: Point): number {
  const R = 6_371_000;
  const rad = (x: number) => (x * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(s)));
}

const pointOf = (lat: { toNumber(): number } | null, lng: { toNumber(): number } | null): Point | null => (lat && lng ? { lat: lat.toNumber(), lng: lng.toNumber() } : null);

function facts(v: OwnVisitRow): VisitFacts {
  return { id: v.id, patientId: v.patientId, patientName: v.patient.name, staffId: v.caretaker.id, staffName: v.caretaker.name, start: istInstant(v.date, v.startTime), end: istInstant(v.date, v.endTime) };
}

/**
 * Distance from the patient's home, when GPS check is on (settings.app.checkIn.gpsEnabled), the phone sent a
 * location and the patient has coordinates. Outside the radius is recorded (withinRadius = false), never blocked.
 */
async function measure(v: OwnVisitRow, location: CheckInInput['location']): Promise<{ distance: number | null; within: boolean | null; store: Point | null }> {
  const config = await settingsService.appConfig();
  if (!config.checkIn.gpsEnabled || !location) return { distance: null, within: null, store: null };
  const home = pointOf(v.patient.latitude, v.patient.longitude);
  if (!home) return { distance: null, within: null, store: location };
  const distance = distanceMeters(location, home);
  return { distance, within: distance <= config.checkIn.radiusMeters, store: location };
}

function badTime(): AppError {
  return new AppError('VALIDATION_ERROR', 'The time isn’t valid', { fieldErrors: { at: 'visit.checkInTime' } });
}

const closed = (status: string) => new AppError('VISIT_CLOSED', 'This visit is closed', { details: { status } });

async function familyIds(db: Db | Tx, patientId: string): Promise<string[]> {
  return (await repo.familyOf(db, patientId)).map((l) => l.familyUserId);
}

export const visitAttendance = {
  /**
   * scheduled → in_progress, from 30 minutes before the start until the end, judged by `at` (the phone's time:
   * check-ins queued offline arrive later). A visit the sweep already marked missed is still accepted when `at`
   * is inside that window. Checking in again returns the first check-in unchanged.
   */
  async checkIn(auth: AuthContext, id: string, input: CheckInInput, meta: RequestMeta): Promise<CheckInResponse> {
    const db = getDb();
    const v = await repo.findOwn(db, id, auth.userId);
    if (!v) throw notFound();
    if ((v.status === 'in_progress' || v.status === 'completed') && v.checkInAt) {
      return { at: v.checkInAt.toISOString(), withinRadius: v.withinRadius, distanceMeters: v.checkInDistanceM };
    }
    if (v.status !== 'scheduled' && v.status !== 'missed') throw closed(v.status);

    const at = input.at;
    const start = istInstant(v.date, v.startTime);
    const end = istInstant(v.date, v.endTime);
    if (at.getTime() > Date.now() + CLOCK_SKEW_MS) throw badTime();
    if (at.getTime() < start.getTime() - CHECK_IN_OPENS_MS) {
      throw new AppError('CONFLICT', 'Check-in opens 30 minutes before the visit', { details: { opensAt: new Date(start.getTime() - CHECK_IN_OPENS_MS).toISOString() } });
    }
    if (at.getTime() > end.getTime()) throw closed(v.status);

    const m = await measure(v, input.location);
    try {
      await db.$transaction(async (tx) => {
        const done = await tx.visit.updateMany({
          where: { id, status: v.status, checkInAt: null },
          data: {
            status: 'in_progress',
            checkInAt: at,
            checkInLatitude: m.store?.lat ?? null,
            checkInLongitude: m.store?.lng ?? null,
            checkInDistanceM: m.distance,
            withinRadius: m.within,
            version: { increment: 1 },
          },
        });
        if (!done.count) throw new AppError('CONFLICT', 'The visit changed; refresh and try again', { details: { status: v.status } });
        await visitStatusChanged(tx, facts(v), 'in_progress');
        await writeAudit(
          tx,
          {
            action: 'status_change',
            resource: 'visit',
            resourceId: id,
            resourceLabel: `${v.patient.name} · ${isoDay(v.date)}`,
            performedById: auth.userId,
            changes: { status: { from: v.status, to: 'in_progress' }, checkInAt: at.toISOString(), withinRadius: m.within, distanceMeters: m.distance },
          },
          meta,
        );
      });
    } catch (err) {
      // A missed visit's slot was given to another visit meanwhile.
      if (isExclusionViolation(err, 'visits_no_caretaker_overlap')) throw new AppError('VISIT_OVERLAP', 'Another visit is scheduled at this time');
      throw err;
    }
    requestOutboxPublish();
    return { at: at.toISOString(), withinRadius: m.within, distanceMeters: m.distance };
  },

  /** in_progress → completed. Checking out again returns the first check-out; before check-in → CONFLICT. */
  async checkOut(auth: AuthContext, id: string, input: CheckInInput, meta: RequestMeta): Promise<CheckInResponse> {
    const db = getDb();
    const v = await repo.findOwn(db, id, auth.userId);
    if (!v) throw notFound();
    const home = pointOf(v.patient.latitude, v.patient.longitude);
    if (v.status === 'completed' && v.checkOutAt) {
      const out = pointOf(v.checkOutLatitude, v.checkOutLongitude);
      const config = await settingsService.appConfig();
      const distance = out && home ? distanceMeters(out, home) : null;
      return { at: v.checkOutAt.toISOString(), withinRadius: distance === null ? null : distance <= config.checkIn.radiusMeters, distanceMeters: distance };
    }
    if (v.status === 'scheduled' || v.status === 'missed') throw new AppError('CONFLICT', 'Check in before checking out', { details: { status: v.status } });
    if (v.status !== 'in_progress' || !v.checkInAt) throw closed(v.status);

    const at = input.at;
    if (at.getTime() > Date.now() + CLOCK_SKEW_MS || at.getTime() < v.checkInAt.getTime()) throw badTime();
    const m = await measure(v, input.location);

    await db.$transaction(async (tx) => {
      const done = await tx.visit.updateMany({
        where: { id, status: 'in_progress' },
        data: { status: 'completed', checkOutAt: at, checkOutLatitude: m.store?.lat ?? null, checkOutLongitude: m.store?.lng ?? null, version: { increment: 1 } },
      });
      if (!done.count) throw new AppError('CONFLICT', 'The visit changed; refresh and try again', { details: { status: v.status } });
      await visitCompleted(tx, facts(v), at, await familyIds(tx, v.patientId));
      await writeAudit(
        tx,
        {
          action: 'status_change',
          resource: 'visit',
          resourceId: id,
          resourceLabel: `${v.patient.name} · ${isoDay(v.date)}`,
          performedById: auth.userId,
          changes: { status: { from: 'in_progress', to: 'completed' }, checkOutAt: at.toISOString(), distanceMeters: m.distance },
        },
        meta,
      );
    });
    requestOutboxPublish();
    return { at: at.toISOString(), withinRadius: m.within, distanceMeters: m.distance };
  },
};

