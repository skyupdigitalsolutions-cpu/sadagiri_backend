import { z } from 'zod';
import { GOV_ID_TYPES, RELATIONSHIPS, STAFF_ROLES, type GovIdType } from '@fc/contracts';
import { mobileSchema, registerPasswordSchema, registerPersonalSchema } from '@fc/validation';
import { accountMobileSchema } from '../../common/schemas';
import { GOV_ID_ERROR_KEY, isValidGovId, normalizeGovId } from '../../common/utils/gov-id';

/** Same rules as the apps' registration forms (packages/validation), re-checked here. */
const password = registerPasswordSchema.shape.password;
const nameRegex = /^[\p{L}][\p{L}\s.'-]*$/u;
const fileId = (key: string) => z.string({ message: key }).trim().min(1, key).max(64, key);

function checkGovId(ctx: z.RefinementCtx, type: GovIdType, number: string, path: string): void {
  if (!isValidGovId(type, normalizeGovId(number))) ctx.addIssue({ code: 'custom', path: [path], message: GOV_ID_ERROR_KEY[type] });
}

/** GET /auth/check-mobile?number= */
export const checkMobileQuery = z.object({ number: mobileSchema });
/** GET /auth/check-email?email= */
export const checkEmailQuery = z.object({ email: z.string().trim().toLowerCase().max(254, 'email.invalid').email('email.invalid') });
/** GET /auth/check-registration?number= (doctor's medical council registration number) */
export const checkRegistrationQuery = z.object({
  number: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9]{5,20}$/, 'staffReg.registration')
    .transform((v) => v.toUpperCase()),
});
/** GET /auth/registration-status?mobile= */
export const registrationStatusQuery = z.object({ mobile: mobileSchema });

/** POST /auth/register (FamilyRegisterRequest) */
export const familyRegisterBody = z
  .object({
    fullName: registerPersonalSchema.shape.fullName,
    mobile: accountMobileSchema,
    email: registerPersonalSchema.shape.email,
    relationship: z.enum(RELATIONSHIPS, { message: 'register.relationship' }),
    governmentIdType: z.enum(GOV_ID_TYPES, { message: 'register.idType' }),
    governmentIdNumber: z.string({ message: 'required' }).trim().min(1, 'required').max(30, 'maxLength'),
    idDocumentFileId: fileId('register.idDocRequired'),
    relationshipProofFileId: fileId('register.proofRequired'),
    patientId: fileId('register.patient'),
    password,
    confirmPassword: z.string({ message: 'required' }).min(1, 'required'),
  })
  .superRefine((v, ctx) => {
    if (v.password !== v.confirmPassword) ctx.addIssue({ code: 'custom', path: ['confirmPassword'], message: 'password.mismatch' });
    checkGovId(ctx, v.governmentIdType, v.governmentIdNumber, 'governmentIdNumber');
  });
export type FamilyRegisterInput = z.output<typeof familyRegisterBody>;

const optionalText = (max: number) => z.string().trim().max(max, 'maxLength').optional();

/** POST /auth/register/staff (StaffRegisterRequest). Field errors use the form's flat field names. */
export const staffRegisterBody = z
  .object({
    role: z.enum(STAFF_ROLES, { message: 'staff.designation' }),
    fullName: z.string({ message: 'staffReg.name' }).trim().min(2, 'staffReg.name').max(100, 'staffReg.name').regex(nameRegex, 'staffReg.name'),
    mobile: accountMobileSchema,
    address: z.string({ message: 'staffReg.address' }).trim().min(1, 'staffReg.address').min(10, 'patient.address').max(500, 'patient.address'),
    govIdType: z.enum(GOV_ID_TYPES, { message: 'register.idType' }),
    govIdNumber: z.string({ message: 'required' }).trim().min(1, 'required').max(30, 'maxLength'),
    govIdFileId: fileId('register.idDocRequired'),
    photoFileId: z.string().trim().max(64).nullish(),
    password,
    doctor: z.object({ registrationNumber: z.string().trim(), specialization: z.string().trim(), clinic: optionalText(200) }).optional(),
    nurse: z.object({ qualification: z.string().trim(), specialization: optionalText(120) }).optional(),
    caretaker: z.object({ qualification: optionalText(200), experience: optionalText(200) }).optional(),
  })
  .superRefine((v, ctx) => {
    checkGovId(ctx, v.govIdType, v.govIdNumber, 'govIdNumber');
    if (v.role === 'doctor') {
      if (!/^[A-Za-z0-9]{5,20}$/.test(v.doctor?.registrationNumber ?? '')) ctx.addIssue({ code: 'custom', path: ['registrationNumber'], message: 'staffReg.registration' });
      const spec = v.doctor?.specialization ?? '';
      if (spec.length < 2 || spec.length > 100) ctx.addIssue({ code: 'custom', path: ['specialization'], message: 'staffReg.specialization' });
    }
    if (v.role === 'nurse') {
      const q = v.nurse?.qualification ?? '';
      if (q.length < 2 || q.length > 200) ctx.addIssue({ code: 'custom', path: ['qualification'], message: 'staffReg.qualification' });
    }
  });
export type StaffRegisterInput = z.output<typeof staffRegisterBody>;
