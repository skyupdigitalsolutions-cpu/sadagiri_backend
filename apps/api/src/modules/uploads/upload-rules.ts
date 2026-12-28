import type { UploadContext, UserRole } from '@fc/contracts';
import { ADMIN_ROLES, STAFF_ROLES } from '@fc/contracts';
import type { SniffedType } from '../../common/utils/file-sniff';

const MB = 1024 * 1024;
type Mime = SniffedType['mime'];
const PHOTO: readonly Mime[] = ['image/jpeg', 'image/png'];
const DOCUMENT: readonly Mime[] = ['image/jpeg', 'image/png', 'application/pdf'];

export interface UploadRule {
  types: readonly Mime[];
  maxBytes: number;
  /** Smallest accepted image side in px (spec: profile photos at least 200 × 200). */
  minImageSide?: number;
  /** Anyone may upload it without signing in (what the registration forms send: ID, relationship proof, staff photo). */
  anonymous: boolean;
  /** Signed-in roles that may upload it. Admins may upload every kind (they fill in forms for others). */
  roles: readonly UserRole[];
  /** Also store a small JPEG thumbnail (uploads.thumbnail_key) for lists and timelines. */
  thumbnail?: boolean;
}

const STAFF: readonly UserRole[] = STAFF_ROLES;
const EVERYONE: readonly UserRole[] = [...ADMIN_ROLES, ...STAFF_ROLES, 'family'];

/** One rule per UPLOAD_CONTEXTS entry (sizes and types from the enum comments and spec §validation). */
export const UPLOAD_RULES: Record<UploadContext, UploadRule> = {
  care_update_photo: { types: PHOTO, maxBytes: 5 * MB, anonymous: false, roles: STAFF, thumbnail: true },
  emergency_photo: { types: PHOTO, maxBytes: 5 * MB, anonymous: false, roles: STAFF },
  id_document: { types: DOCUMENT, maxBytes: 10 * MB, anonymous: true, roles: [] },
  relationship_proof: { types: DOCUMENT, maxBytes: 10 * MB, anonymous: true, roles: [] },
  // Anonymous too: staff registration has an optional photo (spec), uploaded before the account exists.
  profile_photo: { types: PHOTO, maxBytes: 5 * MB, minImageSide: 200, anonymous: true, roles: STAFF },
  prescription: { types: DOCUMENT, maxBytes: 10 * MB, anonymous: false, roles: ['doctor'] },
  medical_record: { types: DOCUMENT, maxBytes: 10 * MB, anonymous: false, roles: ['doctor'] },
  doctor_visit_attachment: { types: DOCUMENT, maxBytes: 10 * MB, anonymous: false, roles: ['doctor'] },
  message_attachment: { types: DOCUMENT, maxBytes: 10 * MB, anonymous: false, roles: EVERYONE },
};

/** Largest file any context accepts: the multipart parser stops reading beyond this. */
export const MAX_UPLOAD_BYTES = Math.max(...Object.values(UPLOAD_RULES).map((r) => r.maxBytes));
export const MAX_IMAGE_SIDE = 10_000;

export function mayUpload(rule: UploadRule, role: UserRole | null): boolean {
  if (role === null) return rule.anonymous;
  return ADMIN_ROLES.includes(role) || rule.roles.includes(role);
}
