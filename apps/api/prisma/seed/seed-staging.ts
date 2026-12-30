/**
 * Sample data for a TEST deployment (APP_ENV=staging): sign-in accounts for every role, three sample patients
 * with care teams, family links, care plans and a week of visits. Every row is marked is_demo. Never real people.
 *   Container (Railway):  railway ssh --service api -- node dist/seed-staging.js
 *   Source:               npm run db:seed:staging -w @fc/api
 *
 * Reads SAMPLE_PASSWORD: the one sign-in password of every sample account. It must be strong and must not be a
 * password published anywhere (the public demo shows Admin@123 / Family@123 / Care@123). Set it on the API
 * service before running, and remove it afterwards. Connects with DIRECT_DATABASE_URL (or DATABASE_URL).
 *
 * Refuses to run in real production (NODE_ENV=production without APP_ENV=staging), on a database that
 * already has patients, and when one of the sample mobile numbers is taken. Everything is written in one
 * transaction, so a failure leaves nothing behind. The password is never printed.
 */
import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { strongPasswordSchema } from '@fc/validation';
import { PrismaClient, type Prisma } from '../../src/generated/prisma/client';
import { hashPassword } from '../../src/modules/auth/password';
import { APP_DEFAULTS, SYSTEM_DEFAULTS } from '../../src/modules/settings/settings.defaults';
import { istDate, timeOf } from '../../src/common/utils/ist';

/** Passwords that appear in this repository, its demo builds or its examples. */
const KNOWN_PASSWORDS = new Set(['Admin@123', 'Family@123', 'Care@123', 'ChangeMe@123', 'Password@123']);

export interface StagingSeedInput {
  password: string;
}

/** Checks the mode and SAMPLE_PASSWORD; returns the problems (empty when ready). Never echoes the password. */
export function checkStagingInput(e: Record<string, string | undefined>): { input?: StagingSeedInput; problems: string[] } {
  const problems: string[] = [];
  if (e.NODE_ENV === 'production' && e.APP_ENV !== 'staging') {
    problems.push('Refusing to load sample data in production: this script is only for a test deployment (APP_ENV=staging)');
  }
  const password = e.SAMPLE_PASSWORD ?? '';
  if (!strongPasswordSchema.safeParse(password).success || password.length < 12) {
    problems.push('SAMPLE_PASSWORD must be at least 12 characters with upper and lower case letters, a digit and a symbol');
  } else if (KNOWN_PASSWORDS.has(password) || password === e.SEED_SUPER_ADMIN_PASSWORD || password === e.PROD_SUPER_ADMIN_PASSWORD) {
    problems.push('SAMPLE_PASSWORD must not be a published, demo or example password');
  }
  return problems.length ? { problems } : { problems, input: { password } };
}

/** The sample accounts (mobiles in one block so they're easy to recognise; SMS is off on a test deployment). */
export const SAMPLE_USERS = [
  { key: 'superAdmin', name: 'Sample Super Admin', mobile: '+919000200001', role: 'super_admin' },
  { key: 'admin', name: 'Sample Admin', mobile: '+919000200002', role: 'admin' },
  { key: 'caretaker1', name: 'Sample Caretaker One', mobile: '+919000200011', role: 'caretaker', qualification: 'GNM diploma (sample)', experience: '4 years in home care' },
  { key: 'caretaker2', name: 'Sample Caretaker Two', mobile: '+919000200012', role: 'caretaker', qualification: 'ANM certificate (sample)', experience: '2 years in home care' },
  { key: 'nurse', name: 'Sample Nurse', mobile: '+919000200013', role: 'nurse', qualification: 'B.Sc Nursing (sample)' },
  { key: 'doctor', name: 'Dr. Sample Doctor', mobile: '+919000200014', role: 'doctor', specialisation: 'General Medicine', registrationNumber: 'SAMPLE-REG-0001', clinic: 'Sample Clinic' },
  { key: 'family1', name: 'Sample Family One', mobile: '+919000200021', role: 'family' },
  { key: 'family2', name: 'Sample Family Two', mobile: '+919000200022', role: 'family' },
] as const;
type UserKey = (typeof SAMPLE_USERS)[number]['key'];

const SAMPLE_PATIENTS = [
  { name: 'Sample Patient One', gender: 'female', dob: '1946-03-14', area: 'Jayanagar', street: 'No. 1, Sample Street', conditions: 'Type 2 diabetes, hypertension (sample)' },
  { name: 'Sample Patient Two', gender: 'male', dob: '1951-08-02', area: 'Malleswaram', street: 'No. 2, Sample Road', conditions: 'Recovering from knee surgery (sample)' },
  { name: 'Sample Patient Three', gender: 'female', dob: '1939-11-25', area: 'Indiranagar', street: 'No. 3, Sample Cross', conditions: 'Mild dementia (sample)' },
] as const;

const PLAN_TASKS: Array<{ title: string; category: 'personal_care' | 'food_nutrition' | 'mobility' | 'medication' | 'vitals'; required: boolean }> = [
  { title: 'Check blood pressure and pulse', category: 'vitals', required: true },
  { title: 'Morning medicines with breakfast', category: 'medication', required: true },
  { title: 'Short assisted walk', category: 'mobility', required: false },
  { title: 'Sponge bath and fresh clothes', category: 'personal_care', required: false },
];

type SeedDb = Pick<PrismaClient, 'patient' | 'user' | '$transaction'>;
type SeedTx = Pick<Prisma.TransactionClient, 'user' | 'setting' | 'patient' | 'patientAssignment' | 'familyLink' | 'carePlan' | 'visit'>;

const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86_400_000);

export async function seedStaging(db: SeedDb, input: StagingSeedInput, log: (line: string) => void = console.log, today = istDate()): Promise<void> {
  const patients = await db.patient.count();
  if (patients > 0) throw new Error(`The database already has ${patients} patient(s): sample data is only loaded into an empty database`);
  const taken = await db.user.findMany({ where: { mobile: { in: SAMPLE_USERS.map((u) => u.mobile) } }, select: { mobile: true } });
  if (taken.length) throw new Error(`Sample mobile number(s) already in use: ${taken.map((u) => u.mobile).join(', ')}`);

  // Hashed before the transaction (Argon2id is deliberately slow); every account gets its own salt.
  const hashes = await Promise.all(SAMPLE_USERS.map(() => hashPassword(input.password)));

  await db.$transaction(
    async (txRaw) => {
      const tx = txRaw as SeedTx;
      const rows: [string, Prisma.InputJsonObject][] = [
        ['system', { ...SYSTEM_DEFAULTS } as Prisma.InputJsonObject],
        ['app', { ...APP_DEFAULTS } as Prisma.InputJsonObject],
      ];
      for (const [key, value] of rows) await tx.setting.createMany({ data: [{ key, value }], skipDuplicates: true });

      const id = {} as Record<UserKey, string>;
      const now = new Date();
      for (const [i, u] of SAMPLE_USERS.entries()) {
        const staff = u.role === 'caretaker' || u.role === 'nurse' || u.role === 'doctor';
        const created = await tx.user.create({
          data: {
            name: u.name,
            mobile: u.mobile,
            passwordHash: hashes[i] as string,
            role: u.role,
            accountStatus: 'active',
            approvedAt: now,
            isDemo: true,
            // Accounts "added by an admin": registration documents are not required for them.
            createdById: u.key === 'superAdmin' ? null : id.superAdmin,
            approvedById: u.key === 'superAdmin' ? null : id.superAdmin,
            ...(staff ? { designation: u.role, addressStreet: 'Sample address, Bengaluru 560001' } : {}),
            ...('qualification' in u ? { qualification: u.qualification } : {}),
            ...('experience' in u ? { experience: u.experience } : {}),
            ...('specialisation' in u ? { specialisation: u.specialisation, registrationNumber: u.registrationNumber, clinic: u.clinic } : {}),
          },
          select: { id: true },
        });
        id[u.key] = created.id;
      }

      const patientIds: string[] = [];
      for (const [i, p] of SAMPLE_PATIENTS.entries()) {
        const created = await tx.patient.create({
          data: {
            name: p.name,
            gender: p.gender,
            dateOfBirth: new Date(`${p.dob}T00:00:00Z`),
            addressStreet: p.street,
            addressArea: p.area,
            addressCity: 'Bengaluru',
            addressState: 'Karnataka',
            addressPincode: `56000${i + 1}`,
            emergencyContactName: 'Sample Contact',
            emergencyContactMobile: `+91900020009${i + 1}`,
            emergencyContactRelation: 'Neighbour',
            medicalConditions: p.conditions,
            allergies: 'None known (sample)',
            createdById: id.admin,
            isDemo: true,
          },
          select: { id: true },
        });
        patientIds.push(created.id);
      }
      const [p1, p2, p3] = patientIds as [string, string, string];

      const team: Array<[string, UserKey, 'caretaker' | 'nurse' | 'doctor']> = [
        [p1, 'caretaker1', 'caretaker'], [p2, 'caretaker1', 'caretaker'], [p3, 'caretaker2', 'caretaker'],
        [p1, 'nurse', 'nurse'], [p3, 'nurse', 'nurse'],
        [p1, 'doctor', 'doctor'], [p2, 'doctor', 'doctor'], [p3, 'doctor', 'doctor'],
      ];
      for (const [patientId, staff, role] of team) {
        await tx.patientAssignment.create({ data: { patientId, staffId: id[staff], role, assignedById: id.admin, isDemo: true } });
      }

      const links: Array<[string, UserKey, 'son' | 'daughter']> = [[p1, 'family1', 'daughter'], [p2, 'family2', 'son']];
      for (const [patientId, user, relationship] of links) {
        await tx.familyLink.create({ data: { patientId, familyUserId: id[user], relationship, status: 'active', approvedById: id.admin, linkedAt: now, isDemo: true } });
      }

      for (const patientId of patientIds) {
        await tx.carePlan.create({
          data: {
            patientId,
            name: 'Daily care plan (sample)',
            description: 'Sample care plan for the test deployment.',
            status: 'active',
            startDate: addDays(today, -7),
            createdById: id.admin,
            isDemo: true,
            tasks: { create: PLAN_TASKS.map((t, sortOrder) => ({ ...t, frequency: 'every_visit' as const, sortOrder })) },
          },
        });
      }

      // A week of visits from today (IST). Times never overlap for one staff member.
      const slots: Array<{ patientId: string; staff: UserKey; start: string; end: string; days: (d: number) => boolean }> = [
        { patientId: p1, staff: 'caretaker1', start: '09:00', end: '10:00', days: () => true },
        { patientId: p2, staff: 'caretaker1', start: '11:00', end: '12:00', days: () => true },
        { patientId: p3, staff: 'caretaker2', start: '10:00', end: '11:30', days: () => true },
        { patientId: p1, staff: 'nurse', start: '15:00', end: '15:45', days: (d) => d % 2 === 0 },
        { patientId: p3, staff: 'nurse', start: '16:30', end: '17:15', days: (d) => d % 2 === 1 },
        { patientId: p2, staff: 'doctor', start: '17:30', end: '18:00', days: (d) => d === 2 },
      ];
      let visits = 0;
      for (let d = 0; d < 7; d++) {
        for (const s of slots.filter((x) => x.days(d))) {
          await tx.visit.create({
            data: { patientId: s.patientId, caretakerId: id[s.staff], date: addDays(today, d), startTime: timeOf(s.start), endTime: timeOf(s.end), status: 'scheduled', createdById: id.admin, isDemo: true },
          });
          visits++;
        }
      }
      log(`Created ${SAMPLE_USERS.length} sample accounts, ${patientIds.length} patients, ${team.length} care-team assignments, ${links.length} family links, ${patientIds.length} care plans and ${visits} visits`);
    },
    { timeout: 60_000 },
  );
  for (const u of SAMPLE_USERS) log(`  ${u.role.padEnd(11)} ${u.mobile}  ${u.name}`);
  log('All sample accounts use SAMPLE_PASSWORD. Remove that variable from the service now.');
}

async function main() {
  const { input, problems } = checkStagingInput(process.env);
  if (!input) {
    for (const p of problems) console.error(`✗ ${p}`);
    process.exit(1);
  }
  const url = process.env.DIRECT_DATABASE_URL || process.env.DATABASE_URL;
  if (!url) throw new Error('DIRECT_DATABASE_URL (or DATABASE_URL) is not set');
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
  try {
    await seedStaging(db, input);
  } finally {
    await db.$disconnect();
  }
}

// Run only when executed directly (tests import the functions).
const entry = process.argv[1]?.replace(/\\/g, '/') ?? '';
if (/seed-staging\.(ts|js)$/.test(entry)) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
