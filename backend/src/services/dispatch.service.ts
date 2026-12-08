import type { Prisma } from '@prisma/client';
import prisma from '../config/database';
import { logger } from '../utils/logger';
import { AppError } from '../middleware/errorHandler';
import socketManager from '../config/socket';
import realtimeOrderService from './realtime-order.service';
import { notify } from './notify.service';
import { cashLimitOf } from './rider-ledger.service';
import { ridersWithOverdueCash } from './rider-deposit.service';
import { calculateDeliveryFeeCorridor } from '../utils/deliveryFee';
import { getPlatformDeliveryPricing } from './delivery-pricing.service';
import { cashToCollect, dropoffAreaOf, endsOf, routeMatch } from '../utils/riderJobs';
import { cashAtDoor, isCashAtDoor } from '../utils/paymentCustody';
import { ACTIVE_DELIVERY_STATUSES, BEFORE_PICKUP_STATUSES } from '../utils/deliveryStatus';
import { chooseRider, DispatchCandidate, inRiderArea, JobEnds, MAX_ACTIVE_JOBS, RIDER_POSITION_FRESH_MS } from '../utils/dispatch';
import { jobAreas } from './rider-area.service';
import { ON_DUTY_RIDER } from '../utils/riderDuty';
import { notificationText } from '../utils/notificationText';
import { dropRouteBonus, reopenDeliveryData } from './delivery-lifecycle.service';

/**
 * Automatic assignment of delivery jobs to Nuray's own riders (see utils/dispatch.ts for the rules).
 * A job that nobody can take stays in the open pool, where any rider can still claim it, and is
 * tried again every minute and whenever a rider frees up or goes on duty.
 */
export const autoAssignEnabled = () => process.env.AUTO_ASSIGN_ENABLED !== 'false';

const LIVE_ORDER_NOT = ['cancelled', 'refunded', 'delivered', 'completed'];

const JOB_INCLUDE = {
  order: {
    select: {
      orderNumber: true,
      orderStatus: true,
      paymentMethod: true,
      paymentStatus: true,
      totalAmount: true,
      deliveryAddress: { select: { communityId: true, area: true, city: true } },
      deliveryAddressSnapshot: true,
      items: { select: { status: true, seller: { select: { communityId: true } } }, take: 5 },
    },
  },
} as const;

export type JobRow = NonNullable<Awaited<ReturnType<typeof loadJob>>>;

function loadJob(deliveryId: string) {
  return prisma.delivery.findUnique({ where: { id: deliveryId }, include: JOB_INCLUDE });
}

function endsWithCommunities(d: {
  pickupLatitude: unknown;
  pickupLongitude: unknown;
  deliveryLatitude: unknown;
  deliveryLongitude: unknown;
  order: { deliveryAddress: { communityId: string | null } | null; items: Array<{ status: string; seller: { communityId: string | null } | null }> };
}): JobEnds {
  const e = endsOf(d);
  const live = d.order.items.find((i) => i.status !== 'cancelled') ?? d.order.items[0];
  return {
    pickup: { lat: e.pickupLat, lng: e.pickupLng },
    dropoff: { lat: e.deliveryLat, lng: e.deliveryLng },
    pickupCommunityId: live?.seller?.communityId ?? null,
    dropoffCommunityId: d.order.deliveryAddress?.communityId ?? null,
  };
}

export interface DispatchResult {
  assigned: boolean;
  riderId?: string;
  reason?: string;
}

/**
 * Try to give one open job to the best rider. Safe to call repeatedly and concurrently.
 * `announced` says whether the riders were already told the job is in the pool (the default); when it is
 * not, taking it needs no "gone from the pool" message to them.
 */
export async function dispatchDelivery(deliveryId: string, opts: { announced?: boolean } = {}): Promise<DispatchResult> {
  if (!autoAssignEnabled()) return { assigned: false, reason: 'disabled' };
  const job = await loadJob(deliveryId);
  if (!job || job.riderId || job.status !== 'pending') return { assigned: false, reason: 'not_open' };
  if (LIVE_ORDER_NOT.includes(job.order.orderStatus)) return { assigned: false, reason: 'order_finished' };

  const riders = await prisma.rider.findMany({
    where: { ...ON_DUTY_RIDER, id: { notIn: job.releasedRiderIds } },
    select: { id: true, userId: true, communityId: true, city: true, cashLimit: true, cashHeld: true, lastLatitude: true, lastLongitude: true, lastLocationAt: true },
  });
  // Only riders in the job's area: a rider in another city is never sent across the country.
  const area = (await jobAreas([job.orderId])).get(job.orderId);
  const local = area ? riders.filter((r) => inRiderArea(r, area)) : riders;
  if (local.length === 0) return { assigned: false, reason: riders.length ? 'no_rider_in_area' : 'no_riders' };

  const riderIds = local.map((r) => r.id);
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const [activeJobs, doneToday] = await Promise.all([
    prisma.delivery.findMany({ where: { riderId: { in: riderIds }, status: { in: ACTIVE_DELIVERY_STATUSES } }, include: JOB_INCLUDE }),
    prisma.delivery.groupBy({ by: ['riderId'], where: { riderId: { in: riderIds }, status: 'delivered', deliveryTime: { gte: startOfDay } }, _count: { _all: true } }),
  ]);

  // A rider holding cash past the deposit deadline takes no cash order: as if their cash limit were reached.
  const overdue = await ridersWithOverdueCash(local.map((r) => r.id));
  const candidates: DispatchCandidate[] = [];
  const freshSince = Date.now() - RIDER_POSITION_FRESH_MS;
  for (const r of local) {
    const fresh = r.lastLocationAt && r.lastLocationAt.getTime() >= freshSince && r.lastLatitude != null && r.lastLongitude != null;
    const mine = activeJobs.filter((d) => d.riderId === r.id);
    candidates.push({
      id: r.id,
      communityId: r.communityId,
      position: fresh ? { lat: Number(r.lastLatitude), lng: Number(r.lastLongitude) } : null,
      active: mine.map(endsWithCommunities),
      cashHeld: Number(r.cashHeld),
      cashToCollect: cashToCollect(mine),
      cashLimit: overdue.has(r.id) ? 0 : cashLimitOf(r),
      deliveriesToday: doneToday.find((d) => d.riderId === r.id)?._count._all ?? 0,
    });
  }

  const cod = isCashAtDoor(job.order);
  const choice = chooseRider(
    { ...endsWithCommunities(job), cashToTake: cashAtDoor(job.order) },
    candidates
  );
  if (!choice) {
    logger.debug({ deliveryId, candidates: local.length }, 'Delivery left in the open pool: no rider can take it');
    return { assigned: false, reason: 'no_eligible_rider' };
  }

  const rider = local.find((r) => r.id === choice.riderId)!;
  const e = endsOf(job);
  const { maxKm } = await getPlatformDeliveryPricing();
  const corridor = calculateDeliveryFeeCorridor(e.pickupLat, e.pickupLng, e.deliveryLat, e.deliveryLng, maxKm);

  // One assignment at a time per rider (their row locked), re-checking what the choice assumed.
  const done = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM riders WHERE id = ${rider.id} FOR UPDATE`;
    const fresh = await tx.rider.findUnique({ where: { id: rider.id }, select: { isAvailable: true, status: true, cashLimit: true, cashHeld: true } });
    if (!fresh || !fresh.isAvailable || fresh.status !== 'active') return false;
    const active = await tx.delivery.findMany({ where: { riderId: rider.id, status: { in: ACTIVE_DELIVERY_STATUSES } }, include: { order: { select: { paymentMethod: true, paymentStatus: true, totalAmount: true } } } });
    if (active.length >= MAX_ACTIVE_JOBS) return false;
    if (cod && Number(fresh.cashHeld) + cashToCollect(active) + Number(job.order.totalAmount) > cashLimitOf(fresh)) return false;
    const bonus = routeMatch(active.length === 1 ? active[0] : null, job)?.bonus ?? 0;
    const claimed = await tx.delivery.updateMany({
      where: { id: deliveryId, riderId: null, status: 'pending' },
      data: { riderId: rider.id, status: 'assigned', riderFee: corridor.standardFee, riderBonus: bonus, assignmentMode: 'auto' },
    });
    return claimed.count === 1 ? { bonus } : false;
  });
  if (!done) return { assigned: false, reason: 'lost_race' };

  logger.info({ deliveryId, orderId: job.orderId, riderId: rider.id, reason: choice.reason, candidates: local.length, bonus: done.bonus }, 'Delivery auto-assigned');
  await announceAssignment(job, rider.userId, corridor.standardFee + done.bonus, opts.announced !== false);
  return { assigned: true, riderId: rider.id, reason: choice.reason };
}

export async function announceAssignment(job: JobRow, riderUserId: string, riderPay: number, announced = true) {
  void realtimeOrderService.emitDeliveryClaimed(job.id, job.orderId, { toRiders: announced });
  const cash = cashAtDoor(job.order);
  const activeNow = await prisma.delivery.count({ where: { rider: { userId: riderUserId }, status: { in: ACTIVE_DELIVERY_STATUSES } } });
  socketManager.emitToUser(riderUserId, 'delivery:assigned', { deliveryId: job.id, orderId: job.orderId });
  // The rider's screen pops this up, even while they are already carrying another job.
  socketManager.emitToUser(riderUserId, 'delivery:offered', {
    deliveryId: job.id,
    orderId: job.orderId,
    orderNumber: job.order.orderNumber,
    pickupAddress: job.pickupAddress,
    deliveryAddress: job.deliveryAddress,
    cashToCollect: Math.round(cash), // the pop-up shows whole rupees
    riderFee: riderPay,
    activeJobs: activeNow,
    mode: 'auto',
  });
  await notify({
    userId: riderUserId,
    category: 'deliveries',
    type: 'delivery',
    // Stored and pushed: the area only. The street is in the job, which the rider can open while it is theirs.
    text: notificationText('delivery.assigned', {
      orderNumber: job.order.orderNumber,
      pickupAddress: job.pickupAddress,
      dropoffArea: dropoffAreaOf(job.order),
      cashToCollect: cash,
    }),
    actionUrl: '/riders/dashboard#active',
    data: { deliveryId: job.id, orderId: job.orderId },
    channels: ['push'],
    dedupeKey: `delivery-assigned:${job.id}:${riderUserId}`,
  });
}

/** An admin sets which community a rider serves (null: none). New jobs there go to them first. */
export async function setRiderCommunity(riderId: string, communityId: string | null) {
  if (communityId) {
    const community = await prisma.community.findUnique({ where: { id: communityId }, select: { id: true } });
    if (!community) throw new AppError('Community not found', 404, 'COMMUNITY_NOT_FOUND');
  }
  const updated = await prisma.rider.updateMany({ where: { id: riderId }, data: { communityId } });
  if (updated.count === 0) throw new AppError('Rider not found', 404, 'RIDER_NOT_FOUND');
  dispatchSoon();
  return { communityId };
}

/** Try every open job (oldest first). Used by the one-minute sweep and when a rider frees up. */
export async function dispatchWaiting(limit = 50): Promise<number> {
  if (!autoAssignEnabled()) return 0;
  const open = await prisma.delivery.findMany({
    where: { riderId: null, status: 'pending', order: { orderStatus: { notIn: LIVE_ORDER_NOT } } },
    orderBy: { createdAt: 'asc' },
    take: limit,
    select: { id: true },
  });
  let assigned = 0;
  for (const { id } of open) {
    try {
      if ((await dispatchDelivery(id)).assigned) assigned++;
    } catch (err) {
      logger.error({ err, deliveryId: id }, 'Dispatch failed');
    }
  }
  return assigned;
}

/** Fire and forget: dispatching must never fail what triggered it. */
export function dispatchSoon(deliveryId?: string) {
  const run = deliveryId ? dispatchDelivery(deliveryId) : dispatchWaiting();
  void run.catch((err) => logger.error({ err }, 'Dispatch failed'));
}

/**
 * A job has just joined the open pool (a new one, one handed back, one reopened by an admin). It is
 * offered to the best rider first: when a rider takes it, no other rider ever hears of it, so a busy
 * hour does not make every connected rider reload their lists twice per order. Only a job nobody
 * could take is announced to every rider, who can then claim it by hand, except the one who just handed it
 * back. The dispatcher is an option so the choice can be tested without a database.
 */
export async function postDelivery(
  deliveryId: string,
  orderId: string,
  opts: { releasedByUserId?: string; dispatch?: (id: string, o: { announced: boolean }) => Promise<DispatchResult> } = {}
): Promise<void> {
  const dispatch = opts.dispatch ?? dispatchDelivery;
  let taken = false;
  try {
    taken = (await dispatch(deliveryId, { announced: false })).assigned;
  } catch (err) {
    logger.error({ err, deliveryId }, 'Dispatch failed');
  }
  if (!taken) realtimeOrderService.emitDeliveryPosted(deliveryId, orderId, { exceptUserId: opts.releasedByUserId });
}

/** Fire and forget: posting a job must never fail what triggered it. */
export function postDeliverySoon(deliveryId: string, orderId: string, opts: { releasedByUserId?: string } = {}) {
  void postDelivery(deliveryId, orderId, opts).catch((err) => logger.error({ err, deliveryId }, 'Posting a delivery failed'));
}

/**
 * Take a job back from a rider who has not picked the food up (an admin, or the assignment timeout). It rejoins
 * the pool exactly as when the rider hands it back themselves, and the rider is told. `only` narrows the
 * compare-and-set, so a rider who did something with the job in the meantime keeps it. False when there was
 * nothing to take back.
 */
export async function takeBackDelivery(deliveryId: string, only: Prisma.DeliveryWhereInput = {}): Promise<boolean> {
  const job = await prisma.delivery.findUnique({
    where: { id: deliveryId },
    select: { orderId: true, riderId: true, rider: { select: { userId: true } }, order: { select: { orderNumber: true } } },
  });
  if (!job?.riderId || !job.rider) return false;
  const released = await prisma.delivery.updateMany({
    where: { status: { in: BEFORE_PICKUP_STATUSES }, ...only, id: deliveryId, riderId: job.riderId },
    data: reopenDeliveryData(job.riderId),
  });
  if (released.count === 0) return false;
  await dropRouteBonus(prisma, job.riderId);

  const riderUserId = job.rider.userId;
  socketManager.removeUserFromOrder(riderUserId, job.orderId);
  // The rider's screen reloads its jobs on this event.
  socketManager.emitToUser(riderUserId, 'delivery:cancelled', { deliveryId, orderId: job.orderId });
  await notify({
    userId: riderUserId,
    category: 'deliveries',
    type: 'delivery',
    text: notificationText('delivery.takenBack', { orderNumber: job.order.orderNumber }),
    actionUrl: '/riders/dashboard',
    data: { deliveryId, orderId: job.orderId },
    channels: ['push'],
    dedupeKey: `delivery-taken-back:${deliveryId}:${riderUserId}`,
  });
  postDeliverySoon(deliveryId, job.orderId, { releasedByUserId: riderUserId });
  return true;
}

export function riderAssignTimeoutMinutes(env: NodeJS.ProcessEnv = process.env): number {
  const minutes = Number(env.RIDER_ASSIGN_TIMEOUT_MINUTES);
  return Number.isFinite(minutes) && minutes > 0 ? minutes : 20;
}

/**
 * Jobs the system gave to a rider who then did nothing with them go back to the pool: assigned for the whole
 * timeout (the job row has no assignment time, but the assignment moves updatedAt), no position ever reported
 * for it, and the food ready for that long too. A rider whose phone reports nothing while it is locked, or who
 * is waiting out a long preparation, keeps the job until then. Run every minute.
 */
export async function reclaimIdleAssignments(now: Date = new Date(), limit = 50): Promise<number> {
  const cutoff = new Date(now.getTime() - riderAssignTimeoutMinutes() * 60_000);
  const idle = {
    status: 'assigned',
    assignmentMode: 'auto',
    riderLocationAt: null,
    updatedAt: { lt: cutoff },
    OR: [{ estimatedReadyAt: null }, { estimatedReadyAt: { lt: cutoff } }],
  };
  const stuck = await prisma.delivery.findMany({
    where: { ...idle, riderId: { not: null }, order: { orderStatus: { notIn: LIVE_ORDER_NOT } } },
    orderBy: { updatedAt: 'asc' },
    take: limit,
    select: { id: true },
  });
  let reclaimed = 0;
  for (const { id } of stuck) {
    try {
      if (await takeBackDelivery(id, idle)) {
        reclaimed++;
        logger.warn({ deliveryId: id }, 'Idle auto-assigned delivery returned to the pool');
      }
    } catch (err) {
      logger.error({ err, deliveryId: id }, 'Could not take back an idle delivery');
    }
  }
  return reclaimed;
}
