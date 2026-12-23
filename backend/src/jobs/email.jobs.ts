import { createHash } from 'crypto';
import prisma from '../config/database';
import emailService from '../services/email.service';
import { generateVerificationToken } from '../utils/email-verification';
import { defineJob, enqueue } from './queue';

/**
 * Account emails, sent in the background so a slow or briefly unavailable mail server neither
 * holds up the request nor loses the email (queued jobs are retried with backoff).
 *
 * Job payloads are stored in Redis, so they carry ids only, never a link token: the
 * verification job reads the current token when it runs, and the reset job creates the
 * single-use reset token itself (the database keeps only its hash).
 */

const RESET_LINK_TTL_MS = 60 * 60 * 1000;
/** A reset link is not replaced for this long after it was made. */
const RESET_LINK_RESEND_AFTER_MS = 60 * 1000;

defineJob<{ userId: string }>('email.verification', async ({ userId }) => {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { emailVerified: true, profile: { select: { fullName: true } }, emailVerification: true },
  });
  const pending = user?.emailVerification;
  if (!user || user.emailVerified || !pending || pending.expiresAt < new Date()) return;
  await emailService.sendVerificationEmail(pending.email, user.profile?.fullName || 'there', pending.token);
});

defineJob<{ userId: string }>('email.password-reset', async ({ userId }) => {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { email: true, status: true, emailVerified: true, profile: { select: { fullName: true } } },
  });
  if (!user?.email || user.status !== 'active' || !user.emailVerified) return;

  // A link sent in the last minute is still on its way to the inbox: asking again must not cancel it
  // (anyone can ask for any address), so it stands and no second one is made.
  const justSent = await prisma.passwordReset.findFirst({
    where: { userId, usedAt: null, createdAt: { gt: new Date(Date.now() - RESET_LINK_RESEND_AFTER_MS) } },
    select: { id: true },
  });
  if (justSent) return;

  // Only the most recent link works.
  const token = generateVerificationToken();
  const { email } = user;
  const link = await prisma.$transaction(async (tx) => {
    // The account row is locked and its address read again: a change of address cancels the links that exist, so one made
    // a moment later for the old address would outlive it and mark the new address as verified (audit SEC-01).
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
    const current = await tx.user.findUnique({ where: { id: userId }, select: { email: true } });
    if (current?.email !== email) return null;
    await tx.passwordReset.deleteMany({ where: { userId, usedAt: null } });
    return tx.passwordReset.create({
      data: {
        userId,
        tokenHash: createHash('sha256').update(token).digest('hex'),
        expiresAt: new Date(Date.now() + RESET_LINK_TTL_MS),
      },
    });
  });
  if (!link) return;
  try {
    await emailService.sendPasswordResetEmail(email, user.profile?.fullName || 'there', token);
  } catch (err) {
    // The link never left: without this the retry would find it above, take it for one on its way, and send nothing.
    await prisma.passwordReset.deleteMany({ where: { id: link.id } });
    throw err;
  }
});

defineJob<{ to: string; subject: string; html: string; text?: string; stockAlertId?: string }>('email.send', async (job) => {
  await emailService.sendEmail({ to: job.to, subject: job.subject, html: job.html, text: job.text });
  if (job.stockAlertId) {
    await prisma.stockAlert.update({ where: { id: job.stockAlertId }, data: { emailSent: true } }).catch(() => undefined);
  }
});

/** Email the user's pending verification link. */
export const queueVerificationEmail = (userId: string) =>
  enqueue('email.verification', { userId }, { jobId: `verify-${userId}-${Date.now()}`, lane: 'email' });

/** Create a fresh password-reset link for the user and email it. */
export const queuePasswordResetEmail = (userId: string) =>
  enqueue('email.password-reset', { userId }, { jobId: `reset-${userId}-${Date.now()}`, lane: 'email' });

/** Any other email (content is not secret). */
export const queueEmail = (email: { to: string; subject: string; html: string; text?: string; stockAlertId?: string }) =>
  enqueue('email.send', email, { lane: 'email' });
