import { randomUUID } from 'crypto';
import prisma from '../config/database';
import { AppError } from '../middleware/errorHandler';
import { createSafepayCheckout, fetchSafepayPayment, safepayGateway } from '../gateways/safepay.gateway';
import { issueRefund } from './refund.service';
import { creditWallet } from './wallet.service';
import realtimeOrderService from './realtime-order.service';
import sellerOrderService from './seller-order.service';
import { notify, notifyMany } from './notify.service';
import { ONLINE_GATEWAY_METHODS, PAYABLE_STATUSES } from '../utils/paymentCustody';
import { logEvent, logger } from '../utils/logger';
import { reportError } from '../config/sentry';
import { roundMoney } from '../utils/pricing';
import { notificationText } from '../utils/notificationText';

/**
 * Online payments through Safepay's hosted checkout, for orders and wallet top-ups.
 *
 * Every checkout session (Safepay "tracker") is recorded in payment_attempts with what it pays
 * for and its amount, which Safepay fixes when the session starts. A session is settled
 * exactly once, by whichever confirmation arrives first: the customer's signed return from
 * Safepay (once Safepay itself says the money was taken), a verified webhook, or (when neither came) Safepay's own record, asked before the
 * session is closed or its order cancelled as unpaid (reconcileAttempt). Since the session's amount and purpose come from our own
 * record, a confirmation can never be applied to a different order or amount.
 */

const apiUrl = () => (process.env.BASE_URL || `http://localhost:${process.env.PORT || 3001}`).replace(/\/+$/, '');
const webUrl = () => (process.env.FRONTEND_URL || 'http://localhost:3000').replace(/\/+$/, '');
const returnUrl = () => `${apiUrl()}/api/${process.env.API_VERSION || 'v1'}/payments/safepay/return`;

export const TOPUP_MIN = 100;
export const TOPUP_MAX = Number(process.env.WALLET_TOPUP_MAX) || 50_000;
/** A session nobody completed within this long is closed (a late confirmation still settles). */
const ATTEMPT_TTL_MS = 2 * 60 * 60 * 1000;

export function onlinePaymentsAvailable(): boolean {
  return safepayGateway.isConfigured();
}

function requireGateway() {
  if (!onlinePaymentsAvailable()) throw AppError.expected('Online payment is not available right now', 503, 'GATEWAY_UNAVAILABLE');
}

/** Start paying an order online. The order must have been placed for online payment. */
export async function startOrderCheckout(orderId: string, userId: string) {
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order) throw new AppError('Order not found', 404, 'ORDER_NOT_FOUND');
  if (order.customerId !== userId) throw new AppError('Access denied', 403, 'ACCESS_DENIED');
  if (order.paymentStatus === 'paid') throw new AppError('Order already paid', 400, 'PAYMENT_ALREADY_PAID');
  if (['refund_pending', 'refunded'].includes(order.paymentStatus)) throw new AppError('This order has been refunded', 400, 'ORDER_REFUNDED');
  if (['cancelled', 'refunded'].includes(order.orderStatus)) throw new AppError('Cannot pay for cancelled order', 400, 'ORDER_CANCELLED');
  requireGateway();
  if (!ONLINE_GATEWAY_METHODS.includes(order.paymentMethod)) {
    throw new AppError('This order was not placed for online payment', 400, 'NOT_AN_ONLINE_ORDER');
  }

  const amount = roundMoney(Number(order.totalAmount));
  const checkout = await createSafepayCheckout({
    amount,
    reference: order.id,
    returnUrl: returnUrl(),
    cancelUrl: `${webUrl()}/payment/return?order=${encodeURIComponent(order.id)}&result=cancelled`,
  }).catch((err: Error) => {
    logger.error({ err, orderId }, 'Safepay checkout could not be started');
    throw new AppError('Online payment could not be started. Please try again in a moment.', 502, 'GATEWAY_ERROR');
  });

  await prisma.$transaction([
    prisma.paymentAttempt.create({
      data: { purpose: 'order', orderId: order.id, userId, tracker: checkout.tracker, amount },
    }),
    prisma.order.update({ where: { id: order.id }, data: { paymentMethod: 'safepay', paymentTransactionId: checkout.tracker } }),
  ]);
  return { redirectUrl: checkout.redirectUrl, tracker: checkout.tracker, amount };
}

/** Start a wallet top-up of `amount` rupees. */
export async function startWalletTopup(userId: string, amountInput: number) {
  const amount = roundMoney(Number(amountInput));
  if (!Number.isFinite(amount) || amount < TOPUP_MIN || amount > TOPUP_MAX) {
    throw new AppError(`Top up between Rs ${TOPUP_MIN} and Rs ${TOPUP_MAX.toLocaleString()}.`, 400, 'INVALID_TOPUP_AMOUNT');
  }
  requireGateway();
  const wallet = await prisma.wallet.findUnique({ where: { userId } });
  if (wallet?.isLocked) throw new AppError('Your wallet is locked. Please contact support.', 400, 'WALLET_LOCKED');

  const attemptId = randomUUID();
  const checkout = await createSafepayCheckout({
    amount,
    reference: attemptId,
    returnUrl: returnUrl(),
    cancelUrl: `${webUrl()}/wallet?topup=cancelled`,
  }).catch((err: Error) => {
    logger.error({ err, userId }, 'Safepay top-up could not be started');
    throw new AppError('Online payment could not be started. Please try again in a moment.', 502, 'GATEWAY_ERROR');
  });
  await prisma.paymentAttempt.create({
    data: { id: attemptId, purpose: 'wallet_topup', userId, tracker: checkout.tracker, amount },
  });
  return { redirectUrl: checkout.redirectUrl, tracker: checkout.tracker, amount };
}

export type SettleOutcome = 'paid' | 'already_settled' | 'duplicate' | 'unknown';

export interface SettleResult {
  outcome: SettleOutcome;
  purpose?: 'order' | 'wallet_topup';
  orderId?: string | null;
}

/**
 * Apply a confirmed payment for a checkout session, once. Safe to call again for the same
 * session (later calls change nothing).
 *  - order still awaiting payment: marked paid. If it was cancelled meanwhile, the money is
 *    refunded (queued for the admin, like other online refunds). An amount above the order's
 *    current total (items cancelled while the customer paid) is credited to the wallet.
 *  - order already paid another way: this second payment is credited to the wallet.
 *  - wallet top-up: the wallet is credited.
 */
export async function settleAttempt(tracker: string, via: 'return' | 'webhook' | 'lookup', reference?: string | null): Promise<SettleResult> {
  // For the event log line only: the attempt id stands in for the gateway's tracker.
  let settledAttempt = undefined as { id: string; amount: number } | undefined;
  const result = await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM payment_attempts WHERE tracker = ${tracker} FOR UPDATE`;
    if (locked.length === 0) return { outcome: 'unknown' as const };
    const attempt = await tx.paymentAttempt.findUniqueOrThrow({ where: { id: locked[0].id } });
    settledAttempt = { id: attempt.id, amount: Number(attempt.amount) };
    const purpose = attempt.purpose as 'order' | 'wallet_topup';
    if (['paid', 'duplicate'].includes(attempt.status)) return { outcome: 'already_settled' as const, purpose, orderId: attempt.orderId };

    const amount = Number(attempt.amount);
    const settled = { settledVia: via, reference: reference?.slice(0, 200) || null, paidAt: new Date() };

    if (purpose === 'wallet_topup') {
      await tx.paymentAttempt.update({ where: { id: attempt.id }, data: { status: 'paid', ...settled } });
      await creditWallet(tx, {
        userId: attempt.userId,
        amount,
        type: 'topup',
        description: 'Wallet top-up (online payment)',
        referenceId: tracker,
      });
      return { outcome: 'paid' as const, purpose };
    }

    if (!attempt.orderId) {
      // The order was deleted; the money is still the customer's.
      await tx.paymentAttempt.update({ where: { id: attempt.id }, data: { status: 'duplicate', ...settled } });
      await creditWallet(tx, { userId: attempt.userId, amount, type: 'credit', description: 'Online payment for an order that no longer exists', referenceId: tracker });
      return { outcome: 'duplicate' as const, purpose };
    }

    await tx.$queryRaw`SELECT id FROM orders WHERE id = ${attempt.orderId} FOR UPDATE`;
    const order = await tx.order.findUniqueOrThrow({ where: { id: attempt.orderId } });
    const total = roundMoney(Number(order.totalAmount));

    if (!PAYABLE_STATUSES.includes(order.paymentStatus) || amount < total) {
      // Paid already (or being refunded), or somehow short of the total: the order is left as
      // it is and this money goes to the customer's wallet rather than being lost.
      await tx.paymentAttempt.update({ where: { id: attempt.id }, data: { status: 'duplicate', ...settled } });
      await creditWallet(tx, {
        userId: attempt.userId,
        amount,
        type: 'credit',
        orderId: order.id,
        description: `Online payment for order ${order.orderNumber} that wasn't needed, credited to your wallet`,
        referenceId: tracker,
      });
      await tx.orderStatusHistory.create({
        data: {
          orderId: order.id,
          status: order.orderStatus,
          // Kitchens read this history: the gateway's tracker stays in payment_attempts and the wallet entry.
          notes: `An extra online payment of Rs ${amount} was credited back to the customer`,
          changedBy: null,
        },
      });
      return { outcome: 'duplicate' as const, purpose, orderId: order.id };
    }

    await tx.paymentAttempt.update({ where: { id: attempt.id }, data: { status: 'paid', ...settled } });
    await tx.order.update({
      where: { id: order.id },
      data: {
        paymentStatus: 'paid',
        paymentMethod: 'safepay',
        paymentCollectedBy: 'platform',
        paidAt: new Date(),
        paymentTransactionId: tracker,
      },
    });
    await tx.orderStatusHistory.create({
      data: {
        orderId: order.id,
        status: order.orderStatus,
        // No tracker or gateway reference here: kitchens read this history (they are kept in payment_attempts).
        notes: `Paid online: Rs ${amount}`,
        changedBy: null,
      },
    });
    if (amount > total) {
      await creditWallet(tx, {
        userId: attempt.userId,
        amount: roundMoney(amount - total),
        type: 'credit',
        orderId: order.id,
        description: `Order ${order.orderNumber} costs less than you paid (items were cancelled): the difference is in your wallet`,
        referenceId: tracker,
      });
    }
    if (['cancelled', 'refunded'].includes(order.orderStatus)) {
      await issueRefund(tx, order.id, { reason: 'Payment received after the order was cancelled', createdBy: null });
    }
    return { outcome: 'paid' as const, purpose, orderId: order.id };
  });

  if (result.outcome !== 'unknown') {
    logEvent(
      result.outcome === 'paid' ? 'payment.succeeded' : result.outcome === 'duplicate' ? 'payment.duplicate_credited' : 'payment.duplicate_ignored',
      {
        attemptId: settledAttempt?.id,
        orderId: result.orderId,
        purpose: result.purpose,
        via,
        amountMinor: settledAttempt ? Math.round(settledAttempt.amount * 100) : undefined,
      }
    );
  }

  // After commit: tell the order's parties (never fails the settlement).
  if (result.purpose === 'order' && result.orderId && result.outcome !== 'already_settled') {
    try {
      const order = await prisma.order.findUnique({
        where: { id: result.orderId },
        select: { orderStatus: true, orderNumber: true, customerId: true, items: { select: { seller: { select: { userId: true } } } } },
      });
      if (order) {
        await realtimeOrderService.emitOrderStatusUpdate(result.orderId, order.orderStatus, 'payment');
        if (result.outcome === 'paid') {
          // Paid: now the kitchen should start (the new-order alert waited for this).
          await realtimeOrderService.emitKitchenNewOrder(result.orderId);
          await sellerOrderService.autoAccept(result.orderId);
          await notifyMany(
            order.items.map((i) => i.seller.userId).filter(Boolean),
            (sellerUserId) => ({
              category: 'orders',
              type: 'order',
              text: notificationText('kitchen.newPaidOrder', { orderNumber: order.orderNumber }),
              actionUrl: `/sellers/orders/${result.orderId}`,
              data: { orderId: result.orderId },
              channels: ['push', 'email', 'sms'],
              dedupeKey: `order:${result.orderId}:paid:${sellerUserId}`,
            })
          );
          if (order.customerId) {
            await notify({
              userId: order.customerId,
              category: 'payments',
              type: 'payment',
              text: notificationText('payment.received', { orderNumber: order.orderNumber }),
              actionUrl: `/orders/${result.orderId}`,
              data: { orderId: result.orderId },
              channels: ['email'],
              dedupeKey: `order:${result.orderId}:paid:customer`,
            });
          }
        } else if (order.customerId) {
          await notify({
            userId: order.customerId,
            category: 'payments',
            type: 'payment',
            text: notificationText('payment.creditedToWallet', { orderNumber: order.orderNumber }),
            actionUrl: '/wallet',
            data: { orderId: result.orderId },
            channels: ['push', 'email'],
          });
        }
      }
    } catch (err) {
      logger.error({ err, orderId: result.orderId }, 'Payment notifications failed');
    }
  }
  if (result.purpose === 'wallet_topup' && result.outcome === 'paid') {
    // Mostly for a payment confirmed after the customer closed the page.
    const attempt = await prisma.paymentAttempt.findUnique({ where: { tracker }, select: { userId: true, amount: true } });
    if (attempt) {
      await notify({
        userId: attempt.userId,
        category: 'payments',
        type: 'payment',
        text: notificationText('wallet.toppedUp', { amount: `Rs ${Number(attempt.amount).toLocaleString()}` }),
        actionUrl: '/wallet',
        channels: ['push', 'email'],
        dedupeKey: `topup:${tracker}`,
      });
    }
  }
  if (result.outcome === 'unknown') {
    logger.warn({ tracker, via }, 'Payment confirmation for an unknown checkout session');
    reportError(new Error('Safepay confirmation for an unknown tracker'), { tracker, via });
  }
  return result;
}

/** Where to send the customer after Safepay returns them. */
export function landingUrlFor(result: SettleResult, ok: boolean): string {
  if (result.purpose === 'wallet_topup') return `${webUrl()}/wallet?topup=${ok ? 'paid' : 'failed'}`;
  if (result.purpose === 'order' && result.orderId) {
    if (!ok) return `${webUrl()}/payment/return?order=${encodeURIComponent(result.orderId)}&result=failed`;
    return `${webUrl()}/orders/${encodeURIComponent(result.orderId)}?payment=${result.outcome === 'duplicate' ? 'duplicate' : 'paid'}`;
  }
  return `${webUrl()}/payment/return?result=${ok ? 'unknown' : 'failed'}`;
}

/** The session a tracker belongs to (to send someone back to the right page). */
export async function attemptByTracker(tracker: string) {
  return prisma.paymentAttempt.findUnique({ where: { tracker }, select: { purpose: true, orderId: true } });
}

/**
 * The checkout session a webhook is about, when it reports a successful payment. Payload
 * formats differ between Safepay's API versions, so both shapes are read; anything that isn't
 * clearly a success is ignored.
 */
/** A Safepay webhook body, in either API version's shape; every field may be missing. */
interface SafepayWebhookBody {
  type?: unknown;
  event?: unknown;
  data?: { tracker?: string | { token?: string; state?: string }; token?: string; state?: string };
}

export function successfulTrackerFromWebhook(rawBody: unknown): string | null {
  const body = (rawBody ?? {}) as SafepayWebhookBody;
  const type = String(body.type ?? body.event ?? '').toLowerCase();
  const data = body.data ?? {};
  const trackerObject = typeof data.tracker === 'object' ? data.tracker : undefined;
  const tracker = typeof data.tracker === 'string' ? data.tracker : trackerObject?.token ?? data.token ?? null;
  const state = String(trackerObject?.state ?? data.state ?? '').toUpperCase();
  const successType = /^payment[.:](created|succeeded|success|paid|completed)$/.test(type);
  const successState = state === 'TRACKER_PAID';
  return tracker && (successType || successState) ? String(tracker) : null;
}

/**
 * Tracker states that mean the money was taken. TRACKER_ENDED is the state in Safepay's documented payment.succeeded
 * example; TRACKER_PAID is what the webhook check has always accepted. Neither is proven against a real sandbox payment
 * yet (audit R1-02): confirm before taking real payments.
 */
const PAID_TRACKER_STATES = ['TRACKER_ENDED', 'TRACKER_PAID'];

export type ReconcileOutcome = 'paid' | 'unpaid' | 'unknown';

/** Where Safepay says a session stands: 'unknown' when it cannot be asked. */
export async function trackerState(tracker: string): Promise<ReconcileOutcome> {
  if (!safepayGateway.isConfigured()) {
    logger.warn({ tracker }, 'A payment cannot be checked: Safepay is not configured');
    return 'unknown';
  }
  try {
    const { state } = await fetchSafepayPayment(tracker);
    return PAID_TRACKER_STATES.includes(state) ? 'paid' : 'unpaid';
  } catch (err) {
    logger.warn({ err, tracker }, 'Safepay could not be asked about a payment');
    return 'unknown';
  }
}

/**
 * A session nobody confirmed (the customer never came back and the webhook was lost): ask Safepay where it stands, and
 * settle it if the money was taken, so a lost confirmation never loses a customer's payment. 'unknown' when Safepay
 * cannot be asked: the caller keeps the session and its order as they are and asks again next time.
 */
export async function reconcileAttempt(tracker: string): Promise<ReconcileOutcome> {
  const state = await trackerState(tracker);
  if (state === 'paid') await settleAttempt(tracker, 'lookup');
  return state;
}

/** Before an online order is cancelled as unpaid: true when Safepay says none of its open sessions took money. */
export async function orderAttemptsUnpaid(orderId: string): Promise<boolean> {
  const open = await prisma.paymentAttempt.findMany({ where: { orderId, status: 'pending' }, select: { tracker: true } });
  let unpaid = true;
  for (const a of open) if ((await reconcileAttempt(a.tracker)) !== 'unpaid') unpaid = false;
  return unpaid;
}

/** Close sessions nobody completed, once Safepay confirms no money was taken; returns how many were closed. */
export async function expireAbandonedAttempts(now = new Date()): Promise<number> {
  // ponytail: 200 per run, oldest first; sessions Safepay can't answer for stay at the front until it can.
  const stale = await prisma.paymentAttempt.findMany({
    where: { status: 'pending', createdAt: { lt: new Date(now.getTime() - ATTEMPT_TTL_MS) } },
    select: { id: true, tracker: true },
    orderBy: { createdAt: 'asc' },
    take: 200,
  });
  let closed = 0;
  for (const a of stale) {
    if ((await reconcileAttempt(a.tracker)) !== 'unpaid') continue;
    closed += (await prisma.paymentAttempt.updateMany({ where: { id: a.id, status: 'pending' }, data: { status: 'expired' } })).count;
  }
  return closed;
}

/** Where an order's online payment stands, for the customer's pages. */
export async function orderPaymentStatus(orderId: string, userId: string) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: { customerId: true, paymentStatus: true, paymentMethod: true, paidAt: true, orderStatus: true },
  });
  if (!order || order.customerId !== userId) throw new AppError('Order not found', 404, 'ORDER_NOT_FOUND');
  const latest = await prisma.paymentAttempt.findFirst({
    where: { orderId },
    orderBy: { createdAt: 'desc' },
    select: { status: true, createdAt: true, amount: true },
  });
  return {
    paymentStatus: order.paymentStatus,
    paymentMethod: order.paymentMethod,
    orderStatus: order.orderStatus,
    paidAt: order.paidAt,
    canPayOnline: onlinePaymentsAvailable() && ONLINE_GATEWAY_METHODS.includes(order.paymentMethod) && PAYABLE_STATUSES.includes(order.paymentStatus) && !['cancelled', 'refunded'].includes(order.orderStatus),
    lastAttempt: latest ? { status: latest.status, createdAt: latest.createdAt, amount: Number(latest.amount) } : null,
  };
}
