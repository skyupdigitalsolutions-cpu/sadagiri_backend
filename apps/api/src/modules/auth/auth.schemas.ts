import { z } from 'zod';
import {
  changePasswordSchema,
  familyChangePasswordSchema,
  forgotMobileSchema,
  loginLocationSchema,
  loginSchema,
  mobileSchema,
  otpSchema,
  resetPasswordSchema,
} from '@fc/validation';

/** Request bodies. Reuses the shared client schemas (messages are validation keys), so both sides agree. */
export const loginBody = loginSchema.extend({
  rememberMe: z.boolean().default(false),
  // Caretakers' sign-in location (ADR 0016); ignored for other roles.
  location: loginLocationSchema.optional(),
  lockLocation: z.boolean().optional(),
});

export const refreshBody = z.object({
  refreshToken: z.string().min(1).max(200).optional(),
  location: loginLocationSchema.optional(),
  lockLocation: z.boolean().optional(),
});

export const forgotPasswordBody = forgotMobileSchema;

export const verifyOtpBody = z.object({ mobile: mobileSchema, otp: otpSchema.shape.otp });

export const resetPasswordBody = z.intersection(z.object({ resetToken: z.string().min(1, 'required').max(2000) }), resetPasswordSchema);

/** Family accounts get the stricter rules of the family apps (no common passwords). */
export const changePasswordBody = (role: string) => (role === 'family' ? familyChangePasswordSchema : changePasswordSchema);
