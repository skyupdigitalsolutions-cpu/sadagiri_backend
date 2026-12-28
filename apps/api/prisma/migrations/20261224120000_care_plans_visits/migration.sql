-- Care plans and visits slice (ADR 0009).

-- Task titles: packages/validation allows 500 characters (care update tasks keep a copy of the title).
ALTER TABLE "care_plan_tasks" ALTER COLUMN "title" TYPE VARCHAR(500);
ALTER TABLE "care_update_tasks" ALTER COLUMN "title" TYPE VARCHAR(500);

-- One plan name per patient, case-insensitive (DUPLICATE_NAME; the pre-check gives the form error first).
CREATE UNIQUE INDEX "care_plans_patient_name_key" ON "care_plans" ("patient_id", lower("name"));

-- The visit sweep sends the 1-hour reminder once.
ALTER TABLE "visits" ADD COLUMN "reminder_sent_at" TIMESTAMPTZ(3);
