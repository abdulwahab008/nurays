import prisma from '../config/database';
import socketManager from '../config/socket';
import { notify } from './notify.service';
import { notificationText } from '../utils/notificationText';
import { ACTIVE_DELIVERY_STATUSES } from '../utils/deliveryStatus';

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

export interface CancelledDelivery {
  deliveryId: string;
  orderId: string;
  riderUserId: string | null;
}

/**
 * Close the rider job of an order that has been called off, inside the caller's
 * transaction. A cancelled order used to leave its delivery 'pending' (still in the
 * rider pool) or 'assigned' forever, where it counted against the rider's two-job
 * limit and could never be finished. Returns who to tell (see notifyDeliveryCancelled).
 */
export async function cancelOpenDelivery(tx: Tx, orderId: string, reason: string): Promise<CancelledDelivery | null> {
  const delivery = await tx.delivery.findUnique({
    where: { orderId },
    select: { id: true, status: true, rider: { select: { userId: true } } },
  });
  if (!delivery || ['delivered', 'cancelled'].includes(delivery.status)) return null;
  await tx.delivery.update({
    where: { id: delivery.id },
    data: { status: 'cancelled', deliveryNotes: `Cancelled: ${reason}`.slice(0, 500) },
  });
  return { deliveryId: delivery.id, orderId, riderUserId: delivery.rider?.userId ?? null };
}

/** After the commit: tell the assigned rider (and the rider pool) the job is gone. */
/**
 * What a job looks like when it goes back to the pool: no rider, no pay or bonus set for one,
 * nothing of the previous rider's trip (arrival times, last position, pickup time) left on it,
 * and the rider who had it on the list of riders it is not offered to again.
 */
export function reopenDeliveryData(previousRiderId?: string | null) {
  return {
    riderId: null,
    status: 'pending' as const,
    riderFee: null,
    riderBonus: null,
    assignmentMode: null,
    arrivedAtPickup: null,
    arrivedAtCustomer: null,
    pickupTime: null,
    riderLatitude: null,
    riderLongitude: null,
    riderLocationAt: null,
    ...(previousRiderId ? { releasedRiderIds: { push: previousRiderId } } : {}),
  };
}

/**
 * A route bonus is for two jobs carried together. When a rider gives one back, the job they keep is a single
 * delivery again; claiming the other back earns the bonus once more, so it must not stay on both (audit R1-06).
 */
export async function dropRouteBonus(db: Tx | typeof prisma, riderId: string | null | undefined): Promise<void> {
  if (!riderId) return;
  await db.delivery.updateMany({ where: { riderId, status: { in: ACTIVE_DELIVERY_STATUSES }, riderBonus: { gt: 0 } }, data: { riderBonus: 0 } });
}

export function notifyDeliveryCancelled(cancelled: CancelledDelivery | null): void {
  if (!cancelled) return;
  try {
    const payload = { deliveryId: cancelled.deliveryId, orderId: cancelled.orderId };
    if (cancelled.riderUserId) socketManager.emitToUser(cancelled.riderUserId, 'delivery:cancelled', payload);
    socketManager.emitToOnDutyRiders('delivery:removed', payload);
  } catch {
    // Realtime is best-effort; the rider's next refresh shows it anyway.
  }
  // The assigned rider may be on the road towards it: tell their phone too.
  if (cancelled.riderUserId) {
    const riderUserId = cancelled.riderUserId;
    void prisma.order
      .findUnique({ where: { id: cancelled.orderId }, select: { orderNumber: true } })
      .then((order) =>
        notify({
          userId: riderUserId,
          category: 'deliveries',
          type: 'delivery',
          text: notificationText('delivery.cancelled', { orderNumber: order?.orderNumber ?? '' }),
          actionUrl: '/riders/dashboard',
          data: { orderId: cancelled.orderId, deliveryId: cancelled.deliveryId },
          channels: ['push'],
          dedupeKey: `delivery:${cancelled.deliveryId}:cancelled`,
        })
      )
      .catch(() => undefined);
  }
}
