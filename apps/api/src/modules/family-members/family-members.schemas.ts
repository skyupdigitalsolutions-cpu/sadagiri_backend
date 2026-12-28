import { z } from 'zod';
import { ACCOUNT_STATUSES, RELATIONSHIPS } from '@fc/contracts';
import { familySchema, mobileSchema } from '@fc/validation';
import { accountMobileSchema, allOr, pageQueryShape } from '../../common/schemas';

/** FamilyCreateRequest: the admin form's schema (packages/validation) plus the server-only checks. */
export const familyCreateBody = familySchema;
export const familyCreateExtras = z.object({
  mobile: accountMobileSchema,
  patientId: z.string().trim().uuid('family.patient'),
  relationshipProofFileId: z
    .union([z.string().trim().uuid('register.proofRequired'), z.literal(''), z.null()])
    .optional()
    .transform((v) => v || null),
});
export type FamilyCreateInput = z.output<typeof familyCreateBody>;
export type FamilyCreateExtras = z.output<typeof familyCreateExtras>;

export const familyListQuery = z.object({
  ...pageQueryShape,
  status: allOr(ACCOUNT_STATUSES),
  relationship: allOr(RELATIONSHIPS),
});
export type FamilyListFilters = z.output<typeof familyListQuery>;

export const checkMobileQuery = z.object({ number: mobileSchema });
