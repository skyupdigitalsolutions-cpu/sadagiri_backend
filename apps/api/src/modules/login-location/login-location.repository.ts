import type { Db, Tx } from '../../config/database';
import type { LoginCheckKind, LoginCheckResult } from '../../generated/prisma/enums';

type Client = Db | Tx;

export interface CheckRow {
  userId: string;
  kind: LoginCheckKind;
  result: LoginCheckResult;
  lat: number | null;
  lng: number | null;
  accuracy: number | null;
  distance: number | null;
}

const placeSelect = { userId: true, latitude: true, longitude: true, accuracyM: true, lockedAt: true, allowedUntil: true } as const;

/** Caretaker sign-in places and the check history (ADR 0016). Coordinates never leave this module unserialized. */
export const loginLocationRepository = {
  find(db: Client, userId: string) {
    return db.caretakerLoginLocation.findUnique({ where: { userId }, select: placeSelect });
  },

  /**
   * Locks the place if none is locked yet, in one statement each, so two requests at the same moment can't both
   * lock: the row is created only if missing, or filled only while its place is still empty. Returns true when
   * this call locked it.
   */
  async lockIfEmpty(db: Client, userId: string, place: { lat: number; lng: number; accuracy: number | null }, at: Date): Promise<boolean> {
    const data = { latitude: place.lat, longitude: place.lng, accuracyM: place.accuracy, lockedAt: at };
    const created = await db.caretakerLoginLocation.createMany({ data: [{ userId, ...data }], skipDuplicates: true });
    if (created.count === 1) return true;
    const filled = await db.caretakerLoginLocation.updateMany({ where: { userId, lockedAt: null }, data });
    return filled.count === 1;
  },

  /** Admin reset: the place becomes empty (the row stays, with any one-day exception). */
  clearPlace(db: Client, userId: string) {
    return db.caretakerLoginLocation.updateMany({ where: { userId }, data: { latitude: null, longitude: null, accuracyM: null, lockedAt: null } });
  },

  allowUntil(db: Client, userId: string, until: Date) {
    return db.caretakerLoginLocation.upsert({ where: { userId }, create: { userId, allowedUntil: until }, update: { allowedUntil: until }, select: placeSelect });
  },

  record(db: Client, c: CheckRow, at: Date) {
    return db.loginLocationCheck.create({
      data: { userId: c.userId, checkedAt: at, kind: c.kind, result: c.result, latitude: c.lat, longitude: c.lng, accuracyM: c.accuracy, distanceM: c.distance },
      select: { id: true },
    });
  },

  recent(db: Client, userId: string, take: number) {
    return db.loginLocationCheck.findMany({
      where: { userId },
      orderBy: { checkedAt: 'desc' },
      take,
      select: { id: true, checkedAt: true, kind: true, result: true, latitude: true, longitude: true, accuracyM: true, distanceM: true },
    });
  },

  /** The caretaker's current patients with their home coordinates (for the admin card's distance column). */
  currentPatients(db: Client, userId: string) {
    return db.patientAssignment.findMany({
      where: { staffId: userId, unassignedAt: null },
      select: { patient: { select: { id: true, name: true, latitude: true, longitude: true } } },
      orderBy: { assignedAt: 'asc' },
    });
  },

  markSessionChecked(db: Client, sessionId: string, day: Date) {
    return db.session.update({ where: { id: sessionId }, data: { locationCheckedOn: day }, select: { id: true } });
  },

  deleteOlderThan(db: Client, before: Date) {
    return db.loginLocationCheck.deleteMany({ where: { checkedAt: { lt: before } } });
  },
};
