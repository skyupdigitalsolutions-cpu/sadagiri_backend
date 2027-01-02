-- Caretaker sign-in location (ADR 0016). Adds only: two enums, two tables, one nullable column. Safe to apply
-- while the previous API version is still running (Railway migrates on start).

-- CreateEnum
CREATE TYPE "LoginCheckKind" AS ENUM ('sign_in', 'daily');

-- CreateEnum
CREATE TYPE "LoginCheckResult" AS ENUM ('passed', 'locked', 'outside', 'inaccurate', 'mocked', 'allowed_by_admin');

-- AlterTable
ALTER TABLE "sessions" ADD COLUMN     "location_checked_on" DATE;

-- CreateTable
CREATE TABLE "caretaker_login_locations" (
    "user_id" UUID NOT NULL,
    "latitude" DECIMAL(9,6),
    "longitude" DECIMAL(9,6),
    "accuracy_m" INTEGER,
    "locked_at" TIMESTAMPTZ(3),
    "allowed_until" TIMESTAMPTZ(3),
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "caretaker_login_locations_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "login_location_checks" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "user_id" UUID NOT NULL,
    "checked_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "kind" "LoginCheckKind" NOT NULL,
    "result" "LoginCheckResult" NOT NULL,
    "latitude" DECIMAL(9,6),
    "longitude" DECIMAL(9,6),
    "accuracy_m" INTEGER,
    "distance_m" INTEGER,

    CONSTRAINT "login_location_checks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "login_location_checks_user_id_checked_at_idx" ON "login_location_checks"("user_id", "checked_at" DESC);

-- CreateIndex
CREATE INDEX "login_location_checks_checked_at_idx" ON "login_location_checks"("checked_at");

-- AddForeignKey
ALTER TABLE "caretaker_login_locations" ADD CONSTRAINT "caretaker_login_locations_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "login_location_checks" ADD CONSTRAINT "login_location_checks_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- The place is either fully set (locked) or fully empty (not locked / reset by an admin).
ALTER TABLE "caretaker_login_locations" ADD CONSTRAINT "caretaker_login_locations_place_chk" CHECK (
  ("latitude" IS NULL AND "longitude" IS NULL AND "accuracy_m" IS NULL AND "locked_at" IS NULL)
  OR ("latitude" IS NOT NULL AND "longitude" IS NOT NULL AND "locked_at" IS NOT NULL)
);
ALTER TABLE "caretaker_login_locations" ADD CONSTRAINT "caretaker_login_locations_range_chk" CHECK (
  ("latitude" IS NULL OR "latitude" BETWEEN -90 AND 90) AND ("longitude" IS NULL OR "longitude" BETWEEN -180 AND 180)
  AND ("accuracy_m" IS NULL OR "accuracy_m" >= 0)
);
ALTER TABLE "login_location_checks" ADD CONSTRAINT "login_location_checks_range_chk" CHECK (
  ("latitude" IS NULL OR "latitude" BETWEEN -90 AND 90) AND ("longitude" IS NULL OR "longitude" BETWEEN -180 AND 180)
  AND ("accuracy_m" IS NULL OR "accuracy_m" >= 0) AND ("distance_m" IS NULL OR "distance_m" >= 0)
);
