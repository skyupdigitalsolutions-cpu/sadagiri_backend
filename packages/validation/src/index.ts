import { z } from 'zod';
import { GOV_ID_TYPES, RELATIONSHIPS, STAFF_ROLES, TASK_CATEGORIES, TASK_FREQUENCIES, REJECTION_CATEGORIES } from '@fc/contracts';
import { parsePhoneNumberFromString } from 'libphonenumber-js/min';
import { GENDERS, INDIAN_STATES } from '@fc/contracts';

/**
 * Messages are i18n keys in the `validation` namespace, e.g. t('validation:mobile.invalid').
 * Client validation improves usability only — the backend validates again.
 */

/** Normalises any Indian/international input to E.164, or returns null. */
export function toE164(input: string, defaultCountry: 'IN' = 'IN'): string | null {
  const phone = parsePhoneNumberFromString(input.trim(), defaultCountry);
  return phone && phone.isValid() ? phone.number : null;
}

export function formatPhone(e164: string): string {
  const phone = parsePhoneNumberFromString(e164);
  return phone ? phone.formatInternational() : e164;
}

export const mobileSchema = z
  .string()
  .trim()
  .min(1, 'required')
  .refine((v) => toE164(v) !== null, 'mobile.invalid')
  .transform((v) => toE164(v) as string);

/** 8–128 chars, upper, lower, digit, special. */
export const strongPasswordSchema = z
  .string()
  .min(8, 'password.weak')
  .max(128, 'password.weak')
  .regex(/[A-Z]/, 'password.weak')
  .regex(/[a-z]/, 'password.weak')
  .regex(/\d/, 'password.weak')
  .regex(/[^A-Za-z0-9]/, 'password.weak');

/* ---------- Auth ---------- */
export const loginSchema = z.object({
  mobile: mobileSchema,
  password: z.string().min(1, 'required').max(128, 'password.tooLong'),
  rememberMe: z.boolean(),
});
export type LoginForm = z.input<typeof loginSchema>;

/**
 * A caretaker's location reading at sign-in or at the daily check (ADR 0016). Numbers only; the API alone
 * decides what they mean. Accuracy is the reading's radius in metres (the phone's estimate).
 */
export const loginLocationSchema = z.strictObject({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
  accuracy: z.number().finite().min(0).max(100_000).nullable().optional(),
  mocked: z.boolean().optional(),
});

/** Admin: reset a caretaker's sign-in location or allow today from anywhere. */
export const loginLocationActionSchema = z.object({
  reason: z.string().trim().min(10, 'loginLocation.reason').max(500, 'loginLocation.reason'),
});

export const forgotMobileSchema = z.object({ mobile: mobileSchema });
export const otpSchema = z.object({
  otp: z.string().regex(/^\d{6}$/, 'otp.invalid'),
});
export const resetPasswordSchema = z
  .object({
    newPassword: strongPasswordSchema,
    confirmPassword: z.string().min(1, 'required'),
  })
  .refine((v) => v.newPassword === v.confirmPassword, { path: ['confirmPassword'], message: 'password.mismatch' });

/* ---------- Patients ---------- */
const nameRegex = /^[\p{L}][\p{L}\s.'-]*$/u;

export const patientSchema = z
  .object({
    name: z.string().trim().min(2, 'patient.name').max(100, 'patient.name').regex(nameRegex, 'patient.name'),
    dateOfBirth: z
      .string()
      .min(1, 'patient.dobRequired')
      .refine((v) => !Number.isNaN(Date.parse(v)), 'patient.dobRequired')
      .refine((v) => new Date(v) <= new Date(), 'patient.dobFuture')
      .refine((v) => {
        const age = (Date.now() - new Date(v).getTime()) / (365.25 * 24 * 3600 * 1000);
        return age <= 150;
      }, 'patient.dobRange'),
    gender: z.enum(GENDERS, { message: 'patient.gender' }),
    contactNumber: mobileSchema,
    address: z.object({
      street: z.string().trim().min(10, 'patient.address').max(500, 'patient.address'),
      city: z.string().trim().min(2, 'patient.city').max(100, 'patient.city'),
      state: z.enum(INDIAN_STATES, { message: 'patient.state' }),
      pinCode: z.string().regex(/^[1-9]\d{5}$/, 'patient.pinCode'),
    }),
    emergencyContact: z.object({
      name: z.string().trim().min(2, 'patient.emergencyName').max(100, 'patient.emergencyName'),
      number: mobileSchema,
    }),
    medicalConditions: z.string().max(1000, 'maxLength').optional(),
    allergies: z.string().max(500, 'maxLength').optional(),
  })
  .refine((v) => v.contactNumber !== v.emergencyContact.number, {
    path: ['emergencyContact', 'number'],
    message: 'patient.emergencySame',
  });
export type PatientFormInput = z.input<typeof patientSchema>;
export type PatientFormOutput = z.output<typeof patientSchema>;

/* ---------- Approvals ---------- */
export const rejectReasonSchema = z.object({
  reason: z.string().trim().min(10, 'reject.reasonShort').max(500, 'maxLength'),
});

/** Maps a PIN code prefix to a state where the mapping is unambiguous (used for auto-select). */
export function stateFromPin(pin: string): (typeof INDIAN_STATES)[number] | null {
  if (!/^[1-9]\d{5}$/.test(pin)) return null;
  const p2 = Number(pin.slice(0, 2));
  const p3 = Number(pin.slice(0, 3));
  if (p3 === 403) return 'Goa';
  if (p2 >= 56 && p2 <= 59) return 'Karnataka';
  if (p2 >= 60 && p2 <= 64) return 'Tamil Nadu';
  if (p2 >= 67 && p2 <= 69) return 'Kerala';
  if (p2 >= 50 && p2 <= 50) return 'Telangana';
  if (p2 >= 51 && p2 <= 53) return 'Andhra Pradesh';
  if (p2 >= 40 && p2 <= 44) return 'Maharashtra';
  if (p2 >= 11 && p2 <= 11) return 'Delhi';
  if (p2 >= 70 && p2 <= 74) return 'West Bengal';
  if (p2 >= 36 && p2 <= 39) return 'Gujarat';
  return null;
}

/* ---------- Government IDs ---------- */

export const GOV_ID_PATTERNS = {
  aadhaar: /^[2-9]\d{11}$/,
  pan: /^[A-Z]{5}\d{4}[A-Z]$/,
  driving_licence: /^[A-Z]{2}[0-9]{2}[0-9A-Z]{11,12}$/,
} as const;
const GOV_ID_MESSAGES = { aadhaar: 'govId.aadhaar', pan: 'govId.pan', driving_licence: 'govId.dl' } as const;

function withGovId<T extends z.ZodType<{ govIdType: keyof typeof GOV_ID_PATTERNS; govIdNumber: string }>>(schema: T) {
  return schema.superRefine((v, ctx) => {
    if (!v.govIdType) return;
    const value = (v.govIdNumber ?? '').replace(/\s/g, '').toUpperCase();
    if (!GOV_ID_PATTERNS[v.govIdType].test(value)) ctx.addIssue({ code: 'custom', path: ['govIdNumber'], message: GOV_ID_MESSAGES[v.govIdType] });
  });
}

const emailSchema = z.union([z.literal(''), z.string().trim().toLowerCase().email('email.invalid')]).optional();
/** Standalone email check (empty allowed). */
export const emailOnlySchema = z.union([z.literal(''), z.string().email('email.invalid')]);

/* ---------- Staff (caretaker / nurse / doctor) ---------- */
export const staffSchema = withGovId(
  z
    .object({
      name: z.string().trim().min(2, 'staff.name').max(100, 'staff.name').regex(nameRegex, 'staff.name'),
      designation: z.enum(STAFF_ROLES, { message: 'staff.designation' }),
      mobile: mobileSchema,
      email: emailSchema,
      address: z.string().trim().min(10, 'patient.address').max(500, 'patient.address'),
      govIdType: z.enum(GOV_ID_TYPES, { message: 'govId.type' }),
      govIdNumber: z.string().trim().min(1, 'required'),
      qualification: z.string().max(200, 'maxLength').optional(),
      specialization: z.string().max(120, 'maxLength').optional(),
      registrationNumber: z.string().max(40, 'maxLength').optional(),
      autoPassword: z.boolean(),
      password: z.string().optional(),
    })
    .superRefine((v, ctx) => {
      if (!v.autoPassword && !strongPasswordSchema.safeParse(v.password ?? '').success) ctx.addIssue({ code: 'custom', path: ['password'], message: 'password.weak' });
      if (v.designation === 'doctor' && !(v.registrationNumber ?? '').trim()) ctx.addIssue({ code: 'custom', path: ['registrationNumber'], message: 'staff.registration' });
    }),
);
export type StaffFormInput = z.input<typeof staffSchema>;
export type StaffFormOutput = z.output<typeof staffSchema>;

/* ---------- Family member ---------- */
export const familySchema = withGovId(
  z.object({
    name: z.string().trim().min(2, 'family.name').max(100, 'family.name'),
    mobile: mobileSchema,
    relationship: z.enum(RELATIONSHIPS, { message: 'family.relationship' }),
    govIdType: z.enum(GOV_ID_TYPES, { message: 'govId.type' }),
    govIdNumber: z.string().trim().min(1, 'required'),
    patientId: z.string().min(1, 'family.patient'),
    autoPassword: z.boolean(),
  }),
);
export type FamilyFormInput = z.input<typeof familySchema>;
export type FamilyFormOutput = z.output<typeof familySchema>;

/* ---------- Care plan ---------- */
const todayIso = () => new Date(new Date().toDateString()).getTime();
export const carePlanSchema = z
  .object({
    name: z.string().trim().min(3, 'plan.name').max(200, 'plan.name'),
    description: z.string().trim().min(10, 'plan.description').max(2000, 'maxLength'),
    patientId: z.string().min(1, 'family.patient'),
    startDate: z.string().min(1, 'required'),
    endDate: z.string().optional().nullable(),
    doctorInstructions: z.string().max(2000, 'maxLength').optional(),
    tasks: z
      .array(
        z.object({
          title: z.string().trim().min(5, 'plan.task').max(500, 'maxLength'),
          category: z.enum(TASK_CATEGORIES),
          frequency: z.enum(TASK_FREQUENCIES),
          required: z.boolean(),
          instructions: z.string().max(300, 'maxLength').optional(),
        }),
      )
      .min(1, 'plan.tasksMin'),
  })
  .superRefine((v, ctx) => {
    if (v.endDate && new Date(v.endDate) <= new Date(v.startDate)) ctx.addIssue({ code: 'custom', path: ['endDate'], message: 'plan.endBeforeStart' });
  });
export const carePlanCreateSchema = carePlanSchema.superRefine((v, ctx) => {
  if (new Date(v.startDate).getTime() < todayIso()) ctx.addIssue({ code: 'custom', path: ['startDate'], message: 'plan.startPast' });
});
export type CarePlanFormInput = z.input<typeof carePlanSchema>;

/* ---------- Visit ---------- */
export const visitSchema = z
  .object({
    patientId: z.string().min(1, 'family.patient'),
    caretakerId: z.string().min(1, 'visit.caretaker'),
    date: z.string().min(1, 'required'),
    startTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'visit.startTime'),
    endTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'visit.endTime'),
    recurring: z.boolean(),
    frequency: z.enum(['daily', 'weekdays', 'weekly']),
    until: z.string().optional(),
    notes: z.string().max(500, 'maxLength').optional(),
  })
  .superRefine((v, ctx) => {
    if (v.endTime <= v.startTime) ctx.addIssue({ code: 'custom', path: ['endTime'], message: 'visit.endTime' });
    const start = new Date(`${v.date}T${v.startTime}:00`);
    if (start.getTime() < Date.now() - 24 * 3600_000) ctx.addIssue({ code: 'custom', path: ['date'], message: 'visit.past' });
    if (v.recurring && (!v.until || v.until <= v.date)) ctx.addIssue({ code: 'custom', path: ['until'], message: 'visit.until' });
  });
export type VisitFormInput = z.input<typeof visitSchema>;

/* ---------- Approvals, alerts, messages ---------- */
/** POST /care-updates/:id/reject: a category and a clear reason are both required. */
export const rejectUpdateSchema = z.object({
  category: z.enum(REJECTION_CATEGORIES, { message: 'reject.category' }),
  reason: z.string({ message: 'reject.reasonShort' }).trim().min(10, 'reject.reasonShort').max(1000, 'maxLength'),
});
export const assignAlertSchema = z.object({
  assignedTo: z.string().min(1, 'alert.assignee'),
  note: z.string().max(500, 'maxLength').optional(),
});
export const resolveAlertSchema = z.object({
  resolutionNotes: z.string().trim().min(10, 'alert.resolution').max(2000, 'maxLength'),
});
export const messageSchema = z.object({
  body: z.string().trim().min(1, 'message.empty').max(5000, 'maxLength'),
});

/* ---------- Uploads ---------- */
export const UPLOAD_RULES = {
  document: { types: ['image/jpeg', 'image/png', 'application/pdf'], maxBytes: 10 * 1024 * 1024 },
  photo: { types: ['image/jpeg', 'image/png'], maxBytes: 5 * 1024 * 1024 },
} as const;
export function checkFile(file: File, kind: keyof typeof UPLOAD_RULES): 'upload.type' | 'upload.size' | null {
  const rule = UPLOAD_RULES[kind];
  if (!(rule.types as readonly string[]).includes(file.type)) return 'upload.type';
  if (file.size > rule.maxBytes) return 'upload.size';
  return null;
}

export const changePasswordSchema = z
  .object({
    currentPassword: z.string().min(1, 'required'),
    newPassword: strongPasswordSchema,
    confirmPassword: z.string().min(1, 'required'),
  })
  .refine((v) => v.newPassword === v.confirmPassword, { path: ['confirmPassword'], message: 'password.mismatch' });

/* ---------- Family app ---------- */
const COMMON_PASSWORDS = new Set(['password', 'password1', 'password@123', 'admin@123', 'welcome@123', 'qwerty@123', 'india@123', 'abc@1234', 'p@ssw0rd', 'passw0rd!']);
/** Live strength meter for registration / reset (weak · medium · strong). */
export function passwordStrength(pw: string): 'weak' | 'medium' | 'strong' | null {
  if (!pw) return null;
  let score = 0;
  if (pw.length >= 8) score++;
  if (pw.length >= 12) score++;
  if (/[a-z]/.test(pw) && /[A-Z]/.test(pw)) score++;
  if (/\d/.test(pw)) score++;
  if (/[^A-Za-z0-9]/.test(pw)) score++;
  if (COMMON_PASSWORDS.has(pw.toLowerCase())) return 'weak';
  return score >= 5 ? 'strong' : score >= 3 ? 'medium' : 'weak';
}
const familyPassword = strongPasswordSchema.refine((v) => !COMMON_PASSWORDS.has(v.toLowerCase()), 'password.common');

export const registerPersonalSchema = z.object({
  fullName: z.string().trim().min(1, 'register.name').min(2, 'register.nameShort').max(100, 'register.name').regex(nameRegex, 'register.name'),
  mobile: mobileSchema,
  email: z.union([z.literal(''), z.string().trim().toLowerCase().max(254, 'email.invalid').email('email.invalid')]).optional(),
});
export const registerIdentitySchema = withGovId(
  z.object({
    relationship: z.enum(RELATIONSHIPS, { message: 'register.relationship' }),
    govIdType: z.enum(GOV_ID_TYPES, { message: 'register.idType' }),
    govIdNumber: z.string().trim().min(1, 'required'),
  }),
);
export const registerPatientSchema = z.object({ patientId: z.string().min(1, 'register.patient') });
export const registerPasswordSchema = z
  .object({ password: familyPassword, confirmPassword: z.string().min(1, 'required') })
  .refine((v) => v.password === v.confirmPassword, { path: ['confirmPassword'], message: 'password.mismatch' });
export type RegisterPersonalInput = z.input<typeof registerPersonalSchema>;
export type RegisterIdentityInput = z.input<typeof registerIdentitySchema>;
export type RegisterPasswordInput = z.input<typeof registerPasswordSchema>;

export const familyChangePasswordSchema = z
  .object({
    currentPassword: z.string().min(1, 'required'),
    newPassword: familyPassword,
    confirmPassword: z.string().min(1, 'required'),
  })
  .refine((v) => v.newPassword === v.confirmPassword, { path: ['confirmPassword'], message: 'password.mismatch' })
  .refine((v) => v.newPassword !== v.currentPassword, { path: ['newPassword'], message: 'password.same' });

/** Report / filter date range: both dates, end not before start, at most one year. */
export function checkDateRange(start: string, end: string): 'range.missing' | 'range.order' | 'range.tooLong' | null {
  if (!start || !end) return 'range.missing';
  if (end < start) return 'range.order';
  if ((new Date(end).getTime() - new Date(start).getTime()) / 86_400_000 > 366) return 'range.tooLong';
  return null;
}

/* ---------- Care team mobile app (caretaker · nurse · doctor) ---------- */
const staffName = z.string().trim().min(1, 'staffReg.name').min(2, 'staffReg.name').max(100, 'staffReg.name').regex(/^[\p{L}][\p{L}\s.'-]*$/u, 'staffReg.name');

/** Step 2 of registration: fields every designation fills in. */
export const staffRegisterCommonSchema = withGovId(
  z
    .object({
      fullName: staffName,
      mobile: mobileSchema,
      address: z.string().trim().min(1, 'staffReg.address').min(10, 'patient.address').max(500, 'patient.address'),
      govIdType: z.enum(GOV_ID_TYPES, { message: 'register.idType' }),
      govIdNumber: z.string().trim().min(1, 'required'),
      govIdFile: z.string().min(1, 'register.idDocRequired'),
      photoFile: z.string().optional(),
      password: familyPassword,
      confirmPassword: z.string().min(1, 'required'),
    })
    .refine((v) => v.password === v.confirmPassword, { path: ['confirmPassword'], message: 'password.mismatch' }),
);
export type StaffRegisterCommonInput = z.input<typeof staffRegisterCommonSchema>;

/** Step 3: designation-specific fields. */
export const staffRegisterRoleSchema = z
  .object({
    role: z.enum(STAFF_ROLES, { message: 'staff.designation' }),
    registrationNumber: z.string().trim().optional(),
    specialization: z.string().trim().max(200, 'maxLength').optional(),
    clinic: z.string().trim().max(200, 'maxLength').optional(),
    qualification: z.string().trim().max(200, 'maxLength').optional(),
    experience: z.string().trim().max(200, 'maxLength').optional(),
  })
  .superRefine((v, ctx) => {
    if (v.role === 'doctor') {
      if (!/^[A-Za-z0-9]{5,20}$/.test(v.registrationNumber ?? '')) ctx.addIssue({ code: 'custom', path: ['registrationNumber'], message: 'staffReg.registration' });
      const spec = v.specialization ?? '';
      if (spec.length < 2 || spec.length > 100) ctx.addIssue({ code: 'custom', path: ['specialization'], message: 'staffReg.specialization' });
    }
    if (v.role === 'nurse' && !(v.qualification ?? '').length) ctx.addIssue({ code: 'custom', path: ['qualification'], message: 'staffReg.qualification' });
  });
export type StaffRegisterRoleInput = z.input<typeof staffRegisterRoleSchema>;

/** Vitals as typed on the phone (strings), checked against the clinical ranges in the spec. */
export type VitalsInput = Partial<Record<'temperatureF' | 'pulse' | 'systolic' | 'diastolic' | 'spo2' | 'bloodSugar' | 'weightKg', string>>;
export const VITAL_RANGES = {
  temperatureF: { min: 90, max: 110, message: 'vitals.temperature' },
  pulse: { min: 30, max: 220, message: 'vitals.pulse' },
  systolic: { min: 60, max: 250, message: 'vitals.systolic' },
  diastolic: { min: 40, max: 150, message: 'vitals.diastolic' },
  spo2: { min: 50, max: 100, message: 'vitals.spo2' },
  bloodSugar: { min: 30, max: 600, message: 'vitals.sugar' },
  weightKg: { min: 0.5, max: 300, message: 'vitals.weight' },
} as const;
/** Nurses must record these four; for caretakers every vital is optional. */
export const NURSE_REQUIRED_VITALS = ['temperatureF', 'pulse', 'systolic', 'diastolic', 'spo2'] as const;

export function parseVital(value: string | undefined): number | null {
  if (value === undefined || value.trim() === '') return null;
  const n = Number(value.replace(',', '.'));
  return Number.isFinite(n) ? n : NaN;
}

/** Returns field → message key for every problem; empty object when the vitals are fine. */
export function checkVitals(v: VitalsInput, nurse: boolean): Partial<Record<keyof typeof VITAL_RANGES, string>> {
  const errors: Partial<Record<keyof typeof VITAL_RANGES, string>> = {};
  for (const key of Object.keys(VITAL_RANGES) as Array<keyof typeof VITAL_RANGES>) {
    const n = parseVital(v[key]);
    if (n === null) {
      if (nurse && (NURSE_REQUIRED_VITALS as readonly string[]).includes(key)) errors[key] = 'vitals.required';
      continue;
    }
    const r = VITAL_RANGES[key];
    if (Number.isNaN(n) || n < r.min || n > r.max) errors[key] = r.message;
  }
  const sys = parseVital(v.systolic);
  const dia = parseVital(v.diastolic);
  if (!errors.systolic && !errors.diastolic && sys !== null && dia !== null && !Number.isNaN(sys) && !Number.isNaN(dia) && dia >= sys) errors.diastolic = 'vitals.bpOrder';
  if ((sys === null) !== (dia === null) && !errors.systolic && !errors.diastolic) errors[sys === null ? 'systolic' : 'diastolic'] = 'vitals.bpBoth';
  return errors;
}

/** Whole care update, checked before "Submit for review". Returns section → message key. */
export function checkCareUpdate(input: { tasksDone: number; notes: string; photos: number; concernOn: boolean; concernText: string }) {
  const errors: Partial<Record<'tasks' | 'notes' | 'photos' | 'concern', string>> = {};
  if (input.tasksDone < 1) errors.tasks = 'update.tasks';
  if (input.notes.length > 2000) errors.notes = 'update.notesLong';
  if (input.photos > 5) errors.photos = 'update.photos';
  if (input.concernOn && input.concernText.trim().length < 5) errors.concern = 'update.concern';
  if (input.concernText.length > 2000) errors.concern = 'update.concernLong';
  return errors;
}

export const emergencySchema = z.object({
  patientId: z.string().min(1, 'emergency.patient'),
  severity: z.enum(['low', 'medium', 'high', 'critical'], { message: 'emergency.severity' }),
  description: z.string().trim().min(10, 'emergency.description').max(2000, 'maxLength'),
});
export type EmergencyInput = z.input<typeof emergencySchema>;

const isoDay = /^\d{4}-\d{2}-\d{2}$/;
export const doctorVisitSchema = z
  .object({
    patientId: z.string().min(1, 'doctorVisit.patient'),
    visitDate: z.string().regex(isoDay, 'doctorVisit.date'),
    visitTime: z.string().regex(/^\d{2}:\d{2}$/, 'doctorVisit.time'),
    reason: z.string().trim().min(5, 'doctorVisit.reason').max(500, 'doctorVisit.reason'),
    notes: z.string().trim().min(10, 'doctorVisit.notes').max(5000, 'doctorVisit.notes'),
    followUpDate: z.string().regex(isoDay, 'doctorVisit.followUp'),
    attachments: z.array(z.string()).max(5, 'doctorVisit.attachments'),
  })
  .refine((v) => v.followUpDate > v.visitDate, { path: ['followUpDate'], message: 'doctorVisit.followUpAfter' });
export type DoctorVisitInput = z.input<typeof doctorVisitSchema>;

export const prescriptionUploadSchema = z.object({
  patientId: z.string().min(1, 'rx.patient'),
  prescribedOn: z
    .string()
    .regex(isoDay, 'rx.date')
    .refine((v) => v <= new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10), 'rx.dateFuture'),
  medicationDetails: z.string().trim().min(10, 'rx.details').max(2000, 'rx.details'),
  file: z.string().min(1, 'rx.file'),
});
export type PrescriptionUploadInput = z.input<typeof prescriptionUploadSchema>;

/** Profile change request (admin approves before it shows). */
export function checkProfileChange(field: 'mobile' | 'address' | 'qualification' | 'photo', value: string): string | null {
  if (field === 'mobile') return toE164(value) ? null : 'mobile.invalid';
  if (field === 'address') return value.trim().length >= 10 && value.length <= 500 ? null : 'patient.address';
  if (field === 'qualification') return value.trim().length >= 2 && value.length <= 200 ? null : 'staffReg.qualification';
  return value ? null : 'profileChange.photo';
}

/** Same password rules as family accounts (strong, not common, different from current). */
export const staffChangePasswordSchema = familyChangePasswordSchema;
