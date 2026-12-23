import { z } from 'zod';

export const requestOTPSchema = z.object({
  phone: z.string().min(10).max(15),
  purpose: z.enum(['registration', 'login']),
});

export const registerSchema = z.object({
  email: z.string().email('Invalid email format'),
  password: z.string().min(8, 'Password must be at least 8 characters').max(200),
  // 'admin' and 'hub_manager' are privileged roles and must never be
  // self-registerable — those accounts are provisioned out-of-band.
  // 'rider' can self-register but starts unverified (see auth.service.ts).
  user_type: z.enum(['customer', 'seller', 'rider']),
  full_name: z.string().min(2, 'Full name is required').max(255),
  phone: z.string().min(10).max(15).optional(),
  // OTP received on that phone (from /auth/otp/request, purpose 'registration'). Optional: without it the phone is saved unverified.
  phone_otp: z.string().length(6).optional(),
  city: z.string().max(100).optional(),
  area: z.string().max(100).optional(),
  business_name: z.string().min(1).max(255).optional(),
  // The person ticked "I agree to the terms and the privacy policy". The server records when, and which version.
  accept_terms: z.literal(true, { message: 'You must agree to the terms and the privacy policy' }),
});

export const loginSchema = z.object({
  phoneOrEmail: z.string().min(1, 'Phone or email is required').max(200),
  // Long enough for any password the sign-up accepts (200), not an invitation to hash a megabyte.
  otpCodeOrPassword: z.string().min(1, 'OTP code or password is required').max(200),
  loginMethod: z.enum(['otp', 'email']).default('email'),
}).refine((data) => {
  // If email login, validate email format
  if (data.loginMethod === 'email') {
    return z.string().email().safeParse(data.phoneOrEmail).success;
  }
  // If OTP login, validate phone length
  if (data.loginMethod === 'otp') {
    return data.phoneOrEmail.length >= 10 && data.phoneOrEmail.length <= 15;
  }
  return true;
}, {
  message: 'Invalid email format for email login or invalid phone for OTP login',
  path: ['phoneOrEmail'],
}).refine((data) => {
  // If OTP login, validate OTP length
  if (data.loginMethod === 'otp') {
    return data.otpCodeOrPassword.length === 6;
  }
  // If email login, validate password length
  if (data.loginMethod === 'email') {
    return data.otpCodeOrPassword.length >= 6;
  }
  return true;
}, {
  message: 'OTP must be 6 digits or password must be at least 6 characters',
  path: ['otpCodeOrPassword'],
});

export const verifyEmailSchema = z.object({
  token: z.string().min(1, 'Verification token is required'),
});

// The website sends none: its refresh token is the httpOnly cookie.
export const refreshTokenSchema = z.object({
  refreshToken: z.string().min(1).optional(),
});

export const updateProfileSchema = z.object({
  fullName: z.string().min(2).max(255).optional(),
  email: z.string().email().optional(),
  city: z.string().max(100).optional(),
  area: z.string().max(100).optional(),
  languagePreference: z.enum(['en', 'ur']).optional(),
});

export const requestPhoneVerificationSchema = z.object({
  phone: z.string().min(10).max(15),
});

export const verifyPhoneSchema = z.object({
  phone: z.string().min(10).max(15),
  otp: z.string().length(6),
  currentPassword: z.string().max(200).optional(),
});

export const forgotPasswordSchema = z.object({
  email: z.string().email('Invalid email format'),
});

// The strength of the new password is judged by the service (it knows whose password it is), which says why in `details.reason`.
export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Enter your current password').max(200),
  newPassword: z.string().min(1, 'Enter a new password').max(200),
});

export const resetPasswordSchema = z.object({
  token: z.string().min(20).max(200),
  password: z.string().min(8, 'Password must be at least 8 characters').max(200),
});

// Sign in with Apple: Apple's identity token (a signed JWT) and, at a first sign-in only, the name Apple shared.
export const appleLoginSchema = z.object({
  identityToken: z.string().min(10).max(8192),
  fullName: z.string().trim().max(100).optional(),
});

// Exactly one proof of who is signing in: the web button's access token, or a native app's ID token (a signed JWT).
export const googleLoginSchema = z
  .object({
    accessToken: z.string().min(10).max(4096).optional(),
    idToken: z.string().min(10).max(8192).optional(),
  })
  .refine((body) => (body.accessToken === undefined) !== (body.idToken === undefined), { message: 'Send either accessToken or idToken' });
