import { z } from 'zod';
import { PROFILE_CHANGE_FIELDS } from '@fc/contracts';

const nameRegex = /^[\p{L}][\p{L}\s.'-]*$/u;

/** PUT /users/me (admin): own name and email. Empty email clears it. */
export const updateMeBody = z.object({
  fullName: z.string({ message: 'register.name' }).trim().min(2, 'register.nameShort').max(100, 'register.name').regex(nameRegex, 'register.name'),
  email: z.union([z.literal(''), z.string().trim().toLowerCase().max(254, 'email.invalid').email('email.invalid')], { message: 'email.invalid' }),
});

/** POST /users/me/change-requests (ProfileChangeRequest). Field-specific checks happen in the service. */
export const changeRequestBody = z.object({
  field: z.enum(PROFILE_CHANGE_FIELDS, { message: 'VALIDATION_ERROR' }),
  value: z.string({ message: 'required' }).trim().max(500, 'maxLength'),
  fileId: z.string().trim().max(64).nullish(),
});

/** POST /users/me/fcm-token (DeviceRegistration) */
export const deviceBody = z.object({
  token: z.string({ message: 'required' }).trim().min(1, 'required').max(512, 'maxLength'),
  platform: z.enum(['ios', 'android', 'web'], { message: 'VALIDATION_ERROR' }),
  deviceName: z.string().trim().max(100, 'maxLength').nullish(),
  appVersion: z.string({ message: 'required' }).trim().min(1, 'required').max(20, 'maxLength'),
});

export const deviceTokenParam = z.object({ token: z.string().min(1, 'required').max(512, 'maxLength') });
