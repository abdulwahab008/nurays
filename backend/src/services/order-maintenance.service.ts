import prisma from '../config/database';
import adminOrderService from './admin-order.service';
import { notify } from './notify.service';
import { logger } from '../utils/logger';
import { thrown } from '../utils/thrown';
import { notificationText } from '../utils/notificationText';
import { ONLINE_GATEWAY_METHODS, SELLER_DIRECT_METHODS } from '../utils/paymentCustody';
import { pktDate } from '../utils/payoutWeek';
import { startsLater } from '../utils/preOrder';
import { orderAttemptsUnpaid } from './online-payment.service';

/**
 * Orders that nobody is moving forward release their stock and the customer's money.
 *
 *  - Not accepted by the kitchen within ORDER_ACCEPT_TIMEOUT_MINUTES (default 30) of
 *    placement, or of payment for an online checkout: cancelled, stock returned, any
 *    payment refunded. An order booked for a delivery window is not timed before the
 *    kitchen starts on it (utils/preOrder.ts).
 *  - Paid online but the payment never completed within ORDER_PAYMENT_TIMEOUT_MINUTES
 *    (default 60) of placement: cancelled, once Safepay confirms it took no money (an order
 *    Safepay reports paid is settled instead; one it can't answer for waits for the next sweep). A transfer to the kitchen can only be sent
 *    once the kitchen has accepted (the customer sees its account then), so its hour
 *    starts at acceptance.
 *  - A transfer the customer reported but the kitchen hasn't confirmed (or disputed)
 *    within PAYMENT_CONFIRM_ESCALATE_HOURS (default 6): admins are alerted once, since
 *    real money may be involved.
 *
 * Every cancel goes through the normal cancel transaction (the same one an admin
 * uses), so stock, hub batches, promo usage, rider jobs and refunds are handled the
 * same way.
 */

const minutes = (n: number) => n * 60 * 1000;
const num = (v: string | undefined, d: number) => (v && Number(v) > 0 ? Number(v) : d);

export function staleOrderRules(env: NodeJS.ProcessEnv = process.env) {
  return {
    acceptMinutes: num(env.ORDER_ACCEPT_TIMEOUT_MINUTES, 30),
    paymentMinutes: num(env.ORDER_PAYMENT_TIMEOUT_MINUTES, 60),
    confirmPaymentHours: num(env.PAYMENT_CONFIRM_ESCALATE_HOURS, 6),
  };
}

const ESCALATION_NOTE = 'Escalated to admins: the kitchen has not confirmed the reported payment';

export async function sweepStaleOrders(now: Date = new Date()) {
  const rules = staleOrderRules();
  const result = { cancelledUnpaid: 0, cancelledUnaccepted: 0, escalated: 0, failed: 0 };

  const cancel = async (orderId: string, reason: string, key: 'cancelledUnpaid' | 'cancelledUnaccepted') => {
    try {
      await adminOrderService.cancelOrder(orderId, null, reason, { by: 'system' });
      result[key]++;
    } catch (err) {
      // Moved on in the meantime (accepted, paid, cancelled by someone else): nothing to do.
      if (thrown(err).code !== 'ORDER_NOT_CANCELLABLE') {
        result.failed++;
        logger.error({ err, orderId }, 'Stale-order sweep could not cancel an order');
      }
    }
  };

  const payBefore = new Date(now.getTime() - minutes(rules.paymentMinutes));
  const unpaid = await prisma.order.findMany({
    where: {
      paymentStatus: { in: ['pending', 'failed'] },
      OR: [
        {
          paymentMethod: { notIn: ['cod', ...SELLER_DIRECT_METHODS] },
          orderStatus: { in: ['pending', 'confirmed', 'preparing'] },
          createdAt: { lt: payBefore },
        },
        {
          paymentMethod: { in: SELLER_DIRECT_METHODS },
          orderStatus: { in: ['confirmed', 'preparing'] },
          statusHistory: { none: { status: { in: ['confirmed', 'preparing'] }, createdAt: { gte: payBefore } } },
        },
      ],
    },
    select: { id: true },
    take: 200,
  });
  for (const o of unpaid) {
    // The payment's confirmation may have been lost: Safepay is asked first, and a payment it reports settles the order.
    if (!(await orderAttemptsUnpaid(o.id))) continue;
    await cancel(o.id, "The payment wasn't completed in time.", 'cancelledUnpaid');
  }

  // The kitchen's time to accept starts when it could first accept: at placement, or for an online
  // checkout once it is paid (the kitchen is told "accept within 30 minutes" at that moment). An online
  // checkout still unpaid is the payment rule's to cancel, after its own longer wait.
  const acceptBefore = new Date(now.getTime() - minutes(rules.acceptMinutes));
  // An order booked for a later day is not due yet. Within the day, the kitchen's own lead time decides (below).
  const slotDayBegan = { OR: [{ deliverySlotDate: null }, { deliverySlotDate: { lte: new Date(pktDate(acceptBefore)) } }] };
  const unaccepted = await prisma.order.findMany({
    where: {
      orderStatus: 'pending',
      AND: [slotDayBegan],
      OR: [
        { paymentMethod: { notIn: ONLINE_GATEWAY_METHODS }, createdAt: { lt: acceptBefore } },
        { paymentMethod: { in: ONLINE_GATEWAY_METHODS }, paymentStatus: 'paid', paidAt: { lt: acceptBefore } },
        { paymentMethod: { in: ONLINE_GATEWAY_METHODS }, paymentStatus: 'paid', paidAt: null, createdAt: { lt: acceptBefore } },
      ],
    },
    select: {
      id: true,
      deliverySlotDate: true,
      deliverySlotTime: true,
      items: { take: 1, select: { seller: { select: { preOrderLeadMinutes: true } } } },
    },
    // ponytail: orders booked for later today are read and skipped; sort by the start time if 200 of them ever wait at once.
    take: 200,
  });
  const due = unaccepted.filter((o) => !startsLater(o, o.items[0]?.seller.preOrderLeadMinutes, acceptBefore));
  for (const o of due) await cancel(o.id, "The kitchen didn't confirm the order in time.", 'cancelledUnaccepted');

  const unconfirmed = await prisma.order.findMany({
    where: {
      paymentStatus: 'payment_submitted',
      orderStatus: { notIn: ['cancelled', 'refunded'] },
      paymentSubmittedAt: { lt: new Date(now.getTime() - minutes(rules.confirmPaymentHours * 60)) },
      statusHistory: { none: { notes: ESCALATION_NOTE } },
    },
    select: { id: true, orderNumber: true, orderStatus: true },
    take: 100,
  });
  if (unconfirmed.length > 0) {
    const admins = await prisma.user.findMany({ where: { userType: 'admin', status: 'active' }, select: { id: true } });
    for (const o of unconfirmed) {
      await prisma.orderStatusHistory.create({ data: { orderId: o.id, status: o.orderStatus, notes: ESCALATION_NOTE } });
      for (const a of admins) {
        await notify({
          userId: a.id,
          category: 'orders',
          type: 'payment_unconfirmed',
          text: notificationText('admin.paymentUnconfirmed', { orderNumber: o.orderNumber, hours: rules.confirmPaymentHours }),
          data: { orderId: o.id },
          actionUrl: `/admin/orders/${o.id}`,
          channels: ['push', 'email'],
          dedupeKey: `order:${o.id}:escalated:${a.id}`,
        });
      }
      result.escalated++;
    }
  }

  if (result.cancelledUnpaid || result.cancelledUnaccepted || result.escalated || result.failed) {
    logger.info(result, 'Stale-order sweep');
  }
  return result;
}

/** Housekeeping: old one-time codes and expired password-reset tokens. */
export async function purgeExpiredSecrets(now: Date = new Date()) {
  const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  await prisma.otpVerification.deleteMany({ where: { createdAt: { lt: dayAgo } } });
  await prisma.passwordReset.deleteMany({ where: { OR: [{ expiresAt: { lt: dayAgo } }, { usedAt: { not: null }, createdAt: { lt: dayAgo } }] } });
}
