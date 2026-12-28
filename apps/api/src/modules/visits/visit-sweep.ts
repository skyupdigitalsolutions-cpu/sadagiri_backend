import { getDb, type Tx } from '../../config/database';
import { logger } from '../../common/logger';
import { istDate, istInstant, isoDay } from '../../common/utils/ist';
import { enqueue, registerJob } from '../../jobs/queue';
import { requestOutboxPublish } from '../../infra/outbox/publisher';
import { settingsService } from '../settings/settings.service';
import { DEFAULT_ADMIN_PREFERENCES, readPreferences } from '../users/preferences';
import { visitMissed, visitReminder, type VisitFacts } from './visit-notices';
import { visitsRepository as repo } from './visits.repository';

/**
 * Every minute: (1) the 1-hour reminder for scheduled visits starting 45–60 minutes from now (once per
 * visit: reminder_sent_at); (2) scheduled visits with no check-in whose start + missedVisitGraceMinutes has
 * passed become missed (caretaker + admins notified). Each visit changes with a compare-and-set, so two
 * sweeps at once (several API processes) cannot notify twice.
 */
const EVERY_MS = 60_000;
const BATCH = 200;
const DAY_MS = 86_400_000;

const sweepSelect = {
  id: true,
  patientId: true,
  date: true,
  startTime: true,
  endTime: true,
  patient: { select: { name: true, addressArea: true, addressCity: true } },
  caretaker: { select: { id: true, name: true } },
} as const;

async function load(tx: Tx, id: string) {
  const v = await tx.visit.findUnique({ where: { id }, select: sweepSelect });
  if (!v) return null;
  const facts: VisitFacts = { id: v.id, patientId: v.patientId, patientName: v.patient.name, staffId: v.caretaker.id, staffName: v.caretaker.name, start: istInstant(v.date, v.startTime), end: istInstant(v.date, v.endTime) };
  return { facts, area: v.patient.addressArea ?? v.patient.addressCity ?? '' };
}

export async function sweepVisits(now = new Date()): Promise<{ reminded: number; missed: number }> {
  const db = getDb();
  const { missedVisitGraceMinutes: grace } = await settingsService.system();
  const today = istDate(now);
  const tomorrow = new Date(today.getTime() + DAY_MS);
  const at = now.toISOString();

  const due = await db.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM visits
    WHERE status = 'scheduled' AND reminder_sent_at IS NULL
      AND date BETWEEN ${isoDay(today)}::date AND ${isoDay(tomorrow)}::date
      AND (date + start_time) AT TIME ZONE 'Asia/Kolkata' > ${at}::timestamptz + interval '45 minutes'
      AND (date + start_time) AT TIME ZONE 'Asia/Kolkata' <= ${at}::timestamptz + interval '60 minutes'
    ORDER BY date, start_time
    LIMIT ${BATCH}`;
  let reminded = 0;
  for (const { id } of due) {
    await db.$transaction(async (tx) => {
      const marked = await tx.visit.updateMany({ where: { id, status: 'scheduled', reminderSentAt: null }, data: { reminderSentAt: now } });
      const v = marked.count ? await load(tx, id) : null;
      if (!v) return;
      await visitReminder(tx, v.facts, v.area);
      reminded += 1;
    });
  }

  const late = await db.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM visits
    WHERE status = 'scheduled' AND check_in_at IS NULL
      AND date <= ${isoDay(today)}::date
      AND (date + start_time) AT TIME ZONE 'Asia/Kolkata' + make_interval(mins => ${grace}::int) < ${at}::timestamptz
    ORDER BY date, start_time
    LIMIT ${BATCH}`;
  let missed = 0;
  if (late.length) {
    const admins = (await repo.activeAdmins(db)).filter((a) => readPreferences(a.notificationPreferences, DEFAULT_ADMIN_PREFERENCES).missedVisits).map((a) => a.id);
    for (const { id } of late) {
      await db.$transaction(async (tx) => {
        const marked = await tx.visit.updateMany({ where: { id, status: 'scheduled', checkInAt: null }, data: { status: 'missed', version: { increment: 1 } } });
        const v = marked.count ? await load(tx, id) : null;
        if (!v) return;
        await visitMissed(tx, v.facts, admins);
        missed += 1;
      });
    }
  }

  if (reminded || missed) {
    logger.info({ reminded, missed }, 'visit sweep');
    requestOutboxPublish();
  }
  return { reminded, missed };
}

registerJob('visits.sweep', async () => {
  await sweepVisits();
});

let timer: NodeJS.Timeout | undefined;
const tick = () => {
  // One job per minute across processes (BullMQ dedupes by jobId); in-process without Redis.
  enqueue('visits.sweep', {}, { jobId: `visits-sweep-${Math.floor(Date.now() / EVERY_MS)}` }).catch((err: unknown) => logger.warn({ err }, 'could not queue the visit sweep'));
};

export function startVisitSweep(): void {
  if (timer) return;
  tick();
  timer = setInterval(tick, EVERY_MS).unref();
}

export function stopVisitSweep(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
}
