import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Migration 20270102150000_care_update_tasks on a real PostgreSQL engine (PGlite, the embedded PostgreSQL that
 * Prisma ships for `prisma dev`): every earlier migration first, then care updates written the old way, then the
 * new migration. Checks that existing rows become visit reports, that the visit-report rule still holds, and the
 * new one-update-per-task rule. Skipped if PGlite is not installed.
 */
type PG = {
  exec(sql: string): Promise<unknown>;
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  close(): Promise<void>;
};

const MIGRATIONS = join(__dirname, '..', 'prisma', 'migrations');
const NEW = '20270102150000_care_update_tasks';

async function openPglite(): Promise<PG | null> {
  try {
    const { PGlite } = await import('@electric-sql/pglite');
    const { pg_trgm } = await import('@electric-sql/pglite/contrib/pg_trgm');
    const { btree_gist } = await import('@electric-sql/pglite/contrib/btree_gist');
    return (await PGlite.create({ extensions: { pg_trgm, btree_gist } })) as unknown as PG;
  } catch {
    return null;
  }
}

const P = '11111111-1111-4111-8111-111111111111';
const S = '22222222-2222-4222-8222-222222222222';
const V1 = '44444444-4444-4444-8444-000000000001';
const V2 = '44444444-4444-4444-8444-000000000002';
const T1 = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000001';
const T2 = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000002';

/** A care update as the previous API version inserts it (no kind, no task columns). Foreign keys are off (replica mode). */
const oldInsert = (visit: string, status: string, extra = '') =>
  `INSERT INTO care_updates (patient_id, caretaker_id, visit_id, visit_date, notes, status, updated_at${extra ? ', rejection_reason' : ''})
   VALUES ('${P}', '${S}', '${visit}', '2026-12-24', 'old report', '${status}', now()${extra ? `, '${extra}'` : ''})`;
const taskInsert = (visit: string, task: string | null, status = 'pending_approval', more = '') =>
  `INSERT INTO care_updates (patient_id, caretaker_id, visit_id, visit_date, notes, status, updated_at, kind, plan_task_id${more ? ', rejection_reason, withdrawn_at' : ''})
   VALUES ('${P}', '${S}', '${visit}', '2026-12-24', '', '${status}', now(), 'task', ${task ? `'${task}'` : 'NULL'}${more})`;

async function fails(db: PG, sql: string): Promise<string> {
  try {
    await db.exec(sql);
  } catch (e) {
    return (e as Error).message;
  }
  return '';
}

describe(`migration ${NEW}`, () => {
  it('applies on a database with existing care updates; old rows become visit reports; both unique rules and the checks hold', { timeout: 120_000 }, async () => {
    const db = await openPglite();
    if (!db) {
      console.warn('PGlite not installed: migration test skipped');
      return;
    }
    const dirs = readdirSync(MIGRATIONS, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
    expect(dirs.at(-1)).toBe(NEW);
    for (const d of dirs.slice(0, -1)) await db.exec(readFileSync(join(MIGRATIONS, d, 'migration.sql'), 'utf8'));

    // Existing data, written the old way: a pending report on V1, a rejected and an approved one on V2.
    await db.exec(`SET session_replication_role = replica;`);
    await db.exec(oldInsert(V1, 'pending_approval'));
    await db.exec(oldInsert(V2, 'rejected', 'Please re-check'));
    await db.exec(oldInsert(V2, 'approved'));

    await db.exec(readFileSync(join(MIGRATIONS, NEW, 'migration.sql'), 'utf8'));

    const rows = (await db.query<{ kind: string; plan_task_id: string | null; withdrawn_at: Date | null; completed_at: Date | null }>('SELECT kind, plan_task_id, withdrawn_at, completed_at FROM care_updates')).rows;
    expect(rows).toHaveLength(3);
    for (const r of rows) expect(r).toEqual({ kind: 'visit', plan_task_id: null, withdrawn_at: null, completed_at: null });

    // The previous API (no kind) can still insert: default visit. One live visit report per visit still holds.
    expect(await fails(db, oldInsert(V1, 'pending_approval'))).toMatch(/care_updates_one_per_visit/);
    // A task update next to a live visit report is fine; a second one for the same task is not, whatever the status.
    expect(await fails(db, taskInsert(V1, T1))).toBe('');
    expect(await fails(db, taskInsert(V1, T2, 'approved'))).toBe('');
    await db.exec(`UPDATE care_updates SET status = 'rejected', rejection_reason = 'Photo unclear' WHERE kind = 'task' AND plan_task_id = '${T1}'`);
    expect(await fails(db, taskInsert(V1, T1))).toMatch(/care_updates_one_per_task/);
    // V2 already has an approved visit report: a task update is still allowed, a second live visit report is not.
    expect(await fails(db, taskInsert(V2, T1))).toBe('');
    expect(await fails(db, oldInsert(V2, 'pending_approval'))).toMatch(/care_updates_one_per_visit/);

    // Shape checks: a task names its plan task; only a rejected task update can be withdrawn; a visit report is never withdrawn.
    expect(await fails(db, taskInsert(V2, null))).toMatch(/care_updates_kind_shape/);
    expect(await fails(db, `UPDATE care_updates SET withdrawn_at = now() WHERE kind = 'task' AND status = 'approved'`)).toMatch(/care_updates_withdrawn_rejected/);
    expect(await fails(db, `UPDATE care_updates SET withdrawn_at = now() WHERE kind = 'visit' AND status = 'rejected'`)).toMatch(/care_updates_kind_shape/);
    expect(await fails(db, `UPDATE care_updates SET withdrawn_at = now() WHERE kind = 'task' AND status = 'rejected'`)).toBe('');

    const idx = (await db.query<{ indexname: string; indexdef: string }>("SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'care_updates' AND indexname LIKE 'care_updates_one_per_%' ORDER BY 1")).rows;
    expect(idx.map((i) => i.indexname)).toEqual(['care_updates_one_per_task', 'care_updates_one_per_visit']);
    expect(idx[1]!.indexdef).toMatch(/kind = 'visit'/);
    await db.close();
  });
});
