import { z } from 'zod';
import { ACCOUNT_STATUSES, STAFF_ROLES } from '@fc/contracts';
import { mobileSchema, rejectReasonSchema, staffSchema } from '@fc/validation';
import { accountMobileSchema, allOr, pageQueryShape } from '../../common/schemas';

const optionalFileId = (key: string) => z.union([z.string().trim().uuid(key), z.literal(''), z.null()]).optional().transform((v) => v || null);

/** StaffCreateRequest: the admin form's schema (packages/validation) plus the server-only checks. */
export const staffCreateBody = staffSchema;
export const staffCreateExtras = z
  .object({
    mobile: accountMobileSchema,
    designation: z.enum(STAFF_ROLES),
    registrationNumber: z.string().trim().optional(),
    idDocumentFileId: optionalFileId('register.idDocRequired'),
    photoFileId: optionalFileId('profileChange.photo'),
  })
  .superRefine((v, ctx) => {
    // Same format as self-registration (5–20 letters/digits); unique across accounts.
    if (v.designation === 'doctor' && !/^[A-Za-z0-9]{5,20}$/.test(v.registrationNumber ?? '')) {
      ctx.addIssue({ code: 'custom', path: ['registrationNumber'], message: 'staff.registration' });
    }
  });
export type StaffCreateInput = z.output<typeof staffCreateBody>;
export type StaffCreateExtras = z.output<typeof staffCreateExtras>;

export const staffListQuery = z.object({
  ...pageQueryShape,
  status: allOr(ACCOUNT_STATUSES),
  designation: allOr(STAFF_ROLES),
});
export type StaffListFilters = z.output<typeof staffListQuery>;

export const checkMobileQuery = z.object({ number: mobileSchema });
export const staffLookupQuery = z.object({ role: allOr(STAFF_ROLES) });
export const rejectBody = rejectReasonSchema;
