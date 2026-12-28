import { ADMIN_ROLES, type FamilyNotificationPreferences, type FamilyProfile, type NotificationPreferences, type ProfileChangeRequest, type StaffProfile } from '@fc/contracts';
import { checkProfileChange, toE164 } from '@fc/validation';
import type { z } from 'zod';
import { getDb } from '../../config/database';
import { writeAudit } from '../../common/audit';
import type { AuthContext, RequestMeta } from '../../common/context';
import { AppError, isUniqueViolation, notFound } from '../../common/errors';
import { parse } from '../../common/validation';
import { uploadClaims } from '../uploads/uploads.service';
import {
  adminPreferencesBody,
  DEFAULT_ADMIN_PREFERENCES,
  DEFAULT_FAMILY_PREFERENCES,
  familyPreferencesBody,
  readPreferences,
} from './preferences';
import type { changeRequestBody, deviceBody, updateMeBody } from './users.schemas';
import { istMonthBounds } from '../../common/utils/ist';
import { toChangeRequest, toFamilyProfile, toStaffProfile } from './users.serializer';
import { usersRepository as repo } from './users.repository';

const isAdmin = (auth: AuthContext) => ADMIN_ROLES.includes(auth.role);

export const usersService = {
  async familyProfile(auth: AuthContext): Promise<FamilyProfile> {
    const row = await repo.findFamilyProfile(getDb(), auth.userId);
    if (!row) throw notFound();
    const link = row.familyLinks[0];
    // A family account without an active link has lost access to the patient.
    if (!link) throw new AppError('ACCESS_REVOKED', 'Your access to this patient was removed');
    return toFamilyProfile(row, link);
  },

  async staffProfile(auth: AuthContext): Promise<StaffProfile> {
    const db = getDb();
    const row = await repo.findStaffProfile(db, auth.userId);
    if (!row) throw notFound();
    const [from, to] = istMonthBounds();
    return toStaffProfile(row, await repo.staffStats(db, auth.userId, from, to));
  },

  /** Admins edit their own name and email; the change is audited. */
  async updateMe(auth: AuthContext, body: z.output<typeof updateMeBody>, meta: RequestMeta): Promise<{ fullName: string; email: string }> {
    const db = getDb();
    const email = body.email || null;
    const duplicate = () => new AppError('DUPLICATE_EMAIL', 'This email is already registered', { fieldErrors: { email: 'register.emailTaken' } });
    if (email && (await repo.emailUsedByOther(db, email, auth.userId)) > 0) throw duplicate();

    const before = await repo.findNameAndEmail(db, auth.userId);
    if (!before) throw notFound();
    try {
      const after = await db.$transaction(async (tx) => {
        const updated = await repo.updateNameAndEmail(tx, auth.userId, { name: body.fullName, email });
        await writeAudit(
          tx,
          {
            action: 'update',
            resource: 'user',
            resourceId: auth.userId,
            resourceLabel: updated.name,
            performedById: auth.userId,
            changes: { before: { fullName: before.name, email: before.email }, after: { fullName: updated.name, email: updated.email } },
          },
          meta,
        );
        return updated;
      });
      return { fullName: after.name, email: after.email ?? '' };
    } catch (err) {
      if (isUniqueViolation(err)) throw duplicate();
      throw err;
    }
  },

  /** Staff ask admin to change mobile, address, qualification or photo. One open request at a time. */
  async requestChange(auth: AuthContext, body: z.output<typeof changeRequestBody>): Promise<ProfileChangeRequest> {
    const db = getDb();
    let value = body.value;

    if (body.field === 'photo') {
      if (!body.fileId) throw new AppError('VALIDATION_ERROR', 'Upload the new photo first', { fieldErrors: { fileId: 'profileChange.photo' } });
    } else {
      const key = checkProfileChange(body.field, value);
      if (key) throw new AppError('VALIDATION_ERROR', 'Request validation failed', { fieldErrors: { value: key } });
    }
    if (body.field === 'mobile') {
      value = toE164(value) as string;
      if ((await repo.mobileUsedByOther(db, value, auth.userId)) > 0) {
        throw new AppError('DUPLICATE_MOBILE', 'This mobile number is already registered', { fieldErrors: { value: 'mobile.taken' } });
      }
    }

    const row = await db.$transaction(async (tx) => {
      const upload =
        body.field === 'photo' && body.fileId
          ? await uploadClaims.require(tx, body.fileId, { ownerId: auth.userId, contexts: ['profile_photo'], field: 'fileId', errorKey: 'profileChange.photo' })
          : null;
      await repo.supersedePending(tx, auth.userId);
      const created = await repo.createChangeRequest(tx, { userId: auth.userId, field: body.field, value: upload ? value || upload.fileName : value, uploadId: upload?.id ?? null });
      if (upload) await uploadClaims.attach(tx, [upload.id], auth.userId);
      return created;
    });
    return toChangeRequest(row);
  },

  async preferences(auth: AuthContext): Promise<NotificationPreferences | FamilyNotificationPreferences> {
    const row = await repo.findPreferences(getDb(), auth.userId);
    if (!row) throw notFound();
    return isAdmin(auth) ? readPreferences(row.notificationPreferences, DEFAULT_ADMIN_PREFERENCES) : readPreferences(row.notificationPreferences, DEFAULT_FAMILY_PREFERENCES);
  },

  /** The body must be the full preference object of the caller's kind (admin or family). */
  async savePreferences(auth: AuthContext, input: unknown): Promise<NotificationPreferences | FamilyNotificationPreferences> {
    const prefs = isAdmin(auth) ? parse(adminPreferencesBody, input) : parse(familyPreferencesBody, input);
    const row = await repo.savePreferences(getDb(), auth.userId, prefs);
    return isAdmin(auth) ? readPreferences(row.notificationPreferences, DEFAULT_ADMIN_PREFERENCES) : readPreferences(row.notificationPreferences, DEFAULT_FAMILY_PREFERENCES);
  },

  async registerDevice(auth: AuthContext, body: z.output<typeof deviceBody>): Promise<void> {
    await repo.upsertDevice(getDb(), auth.userId, { token: body.token, platform: body.platform, deviceName: body.deviceName ?? null, appVersion: body.appVersion });
  },

  /** Idempotent: removing a token that is not (or no longer) the caller's is not an error. */
  async unregisterDevice(auth: AuthContext, token: string): Promise<void> {
    await repo.deleteDevice(getDb(), auth.userId, token);
  },
};
