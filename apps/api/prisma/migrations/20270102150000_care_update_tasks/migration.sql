-- Per-task care updates (ADR 0017). Safe for existing rows and while the previous API version is still running
-- (Railway migrates on start): every existing row becomes kind 'visit' through the column default (PostgreSQL 11+
-- adds a NOT NULL column with a constant default without rewriting the table), the old API never sets the new
-- columns, and the visit-report rule keeps exactly its old meaning for kind 'visit'.

-- CreateEnum
CREATE TYPE "CareUpdateKind" AS ENUM ('visit', 'task');

-- AlterTable
ALTER TABLE "care_updates" ADD COLUMN     "completed_at" TIMESTAMPTZ(3),
ADD COLUMN     "kind" "CareUpdateKind" NOT NULL DEFAULT 'visit',
ADD COLUMN     "plan_task_id" UUID,
ADD COLUMN     "withdrawn_at" TIMESTAMPTZ(3);

-- ===== prisma/sql/extra.sql (changed part) =====

-- One live visit report per visit: task updates no longer count (dropped and recreated in this transaction).
DROP INDEX IF EXISTS care_updates_one_per_visit;
CREATE UNIQUE INDEX care_updates_one_per_visit
  ON care_updates (visit_id) WHERE visit_id IS NOT NULL AND status <> 'rejected' AND kind = 'visit';

-- One task update per task per visit, whatever its status (a rejected one is fixed and sent again on the same row).
CREATE UNIQUE INDEX care_updates_one_per_task
  ON care_updates (visit_id, plan_task_id) WHERE kind = 'task';

-- A task update belongs to a visit and names its plan task; only a rejected task update can be withdrawn.
ALTER TABLE care_updates
  ADD CONSTRAINT care_updates_kind_shape CHECK (
    (kind = 'visit' AND plan_task_id IS NULL AND withdrawn_at IS NULL)
    OR (kind = 'task' AND plan_task_id IS NOT NULL AND visit_id IS NOT NULL)
  ),
  ADD CONSTRAINT care_updates_withdrawn_rejected CHECK (withdrawn_at IS NULL OR status = 'rejected');
