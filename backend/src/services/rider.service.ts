import { Prisma } from '@prisma/client';
import prisma from '../config/database';
import socketManager from '../config/socket';
import { dropRouteBonus, reopenDeliveryData } from './delivery-lifecycle.service';
import { AppError } from '../middleware/errorHandler';
import realtimeOrderService from './realtime-order.service';
import ledgerService from './ledger.service';
import { dispatchSoon, postDeliverySoon } from './dispatch.service';
import { haversineKm, calculateDeliveryFeeCorridor } from '../utils/deliveryFee';
import { PAKISTAN_BOUNDS } from '../utils/geo';
import { getPlatformDeliveryPricing } from './delivery-pricing.service';
import { endsOf, cashToCollect, PAYMENT_INCLUDE, routeMatch } from '../utils/riderJobs';
import { inRiderArea } from '../utils/dispatch';
import { jobAreas } from './rider-area.service';
import { finiteOrNull } from '../utils/numbers';
import { isCashAtDoor, SELLER_DIRECT_METHODS } from '../utils/paymentCustody';
import { jobScore } from '../utils/ranking';
import { newHandoverCode, verifyHandoverCode } from './handover.service';
import { realPhoneOrNull } from '../utils/otp';
import { cashLimitOf, listRiderEntries, postDeliveryEntries, riderEarningsSummary, riderMoney } from './rider-ledger.service';
import { CASH_DUE_HOURS, ridersWithOverdueCash } from './rider-deposit.service';
import { assertOwnDocument } from '../utils/documents';
import { presentFile } from '../storage';
import { notifyApprovers } from './approvals.service';
import { ACTIVE_DELIVERY_STATUSES, BEFORE_PICKUP_STATUSES, ON_THE_WAY_STATUSES, canMoveDelivery, ORDER_STATUS_FOR_DELIVERY_STATUS, refuseDeliveryMove } from '../utils/deliveryStatus';
import { doorField } from '../utils/addressSnapshot';
import { logEvent, logger } from '../utils/logger';
import { notificationText } from '../utils/notificationText';
import { recordAudit } from '../middleware/audit';
import { pktDate } from '../utils/payoutWeek';
import { startsLater } from '../utils/preOrder';

// The delivery status machine (which status follows which, and what the order must look like) is in utils/deliveryStatus.ts.

// The kitchen a rider collects from: where it is, how to find the door and who to call there.
const PICKUP_SELLER_SELECT = {
  businessName: true,
  pickupAddress: true,
  pickupLandmark: true,
  pickupPhone: true,
  primaryCommunityName: true,
  latitude: true,
  longitude: true,
  deliveryProvider: true,
  preOrderLeadMinutes: true,
  user: { select: { phone: true } },
} as const;

// No rider job for an order that is finished or called off.
const ORDER_CLOSED_FOR_DELIVERY = ['cancelled', 'refunded', 'delivered', 'completed'];

type PickupSeller = Prisma.SellerGetPayload<{ select: typeof PICKUP_SELLER_SELECT }>;
type PickupItem = { status: string; fulfillmentType: string | null; seller: PickupSeller | null };

const text = (value: string | null | undefined) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

/** The kitchen the rider collects from: the first live item that a platform rider delivers (as when the job was made). */
function pickupSellerOf(items: PickupItem[] | undefined): PickupSeller | null {
  if (!items?.length) return null;
  return (items.find((i) => i.status !== 'cancelled' && (i.fulfillmentType === 'hub' || i.seller?.deliveryProvider !== 'self')) ?? items[0])?.seller ?? null;
}

/** The pickup line a job and its notifications carry: the kitchen's name, street address and area. */
function pickupLineOf(seller: Pick<PickupSeller, 'businessName' | 'pickupAddress' | 'primaryCommunityName'> | null | undefined): string {
  const address = text(seller?.pickupAddress);
  const area = text(seller?.primaryCommunityName);
  const areaIfNew = area && !address?.toLowerCase().includes(area.toLowerCase()) ? area : null;
  return [text(seller?.businessName), address, areaIfNew].filter(Boolean).join(', ') || 'Seller pickup';
}

// What a job reads from its order. The customer's contact and address details are only handed to
// the rider who has the job (see formatDelivery); the handover code is never part of it.
const DELIVERY_INCLUDE = {
  order: {
    select: {
      orderNumber: true,
      totalAmount: true,
      paymentMethod: true,
      paymentStatus: true,
      orderStatus: true,
      deliveryInstructions: true,
      deliveryAddressSnapshot: true,
      customer: { select: { phone: true, profile: { select: { fullName: true } } } },
      deliveryAddress: { select: { area: true, city: true, houseNumber: true, landmark: true, addressLine2: true } },
      items: { select: { status: true, fulfillmentType: true, seller: { select: PICKUP_SELLER_SELECT } } },
    },
  },
} as const;

// An open job is listed without its customer: who they are and how to reach them only go to the rider who holds the job.
const POOL_INCLUDE = { order: { select: { ...DELIVERY_INCLUDE.order.select, customer: false } } } as const;

type FullDelivery = Prisma.DeliveryGetPayload<{ include: typeof DELIVERY_INCLUDE }>;
type DeliveryWithOrder = Omit<FullDelivery, 'deliveryOtp' | 'order'> & {
  order: Omit<FullDelivery['order'], 'customer'> & { customer?: FullDelivery['order']['customer'] };
};

// Jobs a rider is working on. They share their location while on one of these.
// Jobs that are over: they leave the rider's running list and only show in the history.
const FINISHED_STATUSES = ['delivered', 'delivery_failed', 'cancelled'];
// How many finished jobs the rider's job list carries unless asked for more, and the most it will carry.
export const DEFAULT_JOB_HISTORY = 30;
export const MAX_JOB_HISTORY = 200;
// Once the food has left the kitchen, the customer can see where it is.
const GEOFENCE_KM = 0.15; // 150 m
// A phone reporting every second is stored (and passed on to the customer) at most this often.
const LOCATION_MIN_INTERVAL_MS = 3_000;
/** How often an on-duty rider's position is written to their row (dispatch only needs it to the minute or so). */
const RIDER_POSITION_MIN_INTERVAL_MS = 20_000;

const inPakistan = (lat: number, lng: number) =>
  lat >= PAKISTAN_BOUNDS.minLat && lat <= PAKISTAN_BOUNDS.maxLat && lng >= PAKISTAN_BOUNDS.minLng && lng <= PAKISTAN_BOUNDS.maxLng;

/**
 * Keep where an on-duty rider is, for dispatch to find the rider nearest a kitchen. Never for a rider off duty, and
 * never a position outside Pakistan (a bad fix, not a trip).
 */
async function rememberRiderPosition(rider: { id: string; isAvailable: boolean; lastLocationAt: Date | null }, lat: number, lng: number, now = new Date()) {
  if (!rider.isAvailable || !inPakistan(lat, lng)) return;
  if (rider.lastLocationAt && now.getTime() - rider.lastLocationAt.getTime() < RIDER_POSITION_MIN_INTERVAL_MS) return;
  await prisma.rider.updateMany({
    where: { id: rider.id, isAvailable: true },
    data: { lastLatitude: lat, lastLongitude: lng, lastLocationAt: now },
  });
}

function mapsUrl(lat: number | null, lng: number | null, place: string | null | undefined): string {
  const destination = lat != null && lng != null ? `${lat},${lng}` : encodeURIComponent(place ?? '');
  // Google Maps URLs API (https://developers.google.com/maps/documentation/urls/get-started): only its documented
  // parameters. No travelmode: the Maps app keeps the mode the rider last used (two-wheeler on a motorbike).
  return `https://www.google.com/maps/dir/?api=1&destination=${destination}`;
}

function formatDelivery(delivery: DeliveryWithOrder & {
  riderId?: string | null;
  arrivedAtPickup?: Date | null;
  arrivedAtCustomer?: Date | null;
  estimatedReadyAt?: Date | null;
  otpVerifiedAt?: Date | null;
  pickupLatitude?: unknown;
  pickupLongitude?: unknown;
  deliveryLatitude?: unknown;
  deliveryLongitude?: unknown;
  riderFee?: unknown;
  riderBonus?: unknown;
  isRouteMatch?: boolean;
  batchBonus?: number;
  corridorDistanceKm?: number;
  riderAskFee?: number | null;
  exceedsCashLimit?: boolean;
}, maxKm: number) {
  const ends = endsOf(delivery);
  const { deliveryLat, deliveryLng } = ends;
  // The fee is priced from the points saved on the job, the same ones the claim fixes the pay from.
  const corridor = calculateDeliveryFeeCorridor(ends.pickupLat, ends.pickupLng, deliveryLat, deliveryLng, maxKm);

  // Who to call and where exactly: only for the rider who holds a job that is still running.
  const o = delivery.order;
  // The kitchen as it is now: a job made before the kitchen saved its pin or street address still
  // gets them, so the rider is never sent to a search for a home kitchen's name.
  const kitchen = pickupSellerOf(o?.items);
  const kitchenLat = finiteOrNull(kitchen?.latitude);
  const kitchenLng = finiteOrNull(kitchen?.longitude);
  const hasKitchenPin = kitchenLat != null && kitchenLng != null;
  const pickupLat = hasKitchenPin ? kitchenLat : ends.pickupLat;
  const pickupLng = hasKitchenPin ? kitchenLng : ends.pickupLng;
  const pickupStreet = text(kitchen?.pickupAddress);
  const pickupLine = kitchen ? pickupLineOf(kitchen) : delivery.pickupAddress;
  // The address as it was when the order was placed (older orders have no snapshot: the live one then).
  const door = (key: 'houseNumber' | 'addressLine2' | 'landmark' | 'area' | 'city') => {
    const value = doorField(o?.deliveryAddressSnapshot, o?.deliveryAddress, key);
    return typeof value === 'string' && value.trim() !== '' ? value : null;
  };
  const reveal = Boolean(delivery.riderId) && ACTIVE_DELIVERY_STATUSES.includes(delivery.status);
  const customerPhone = reveal ? realPhoneOrNull(o?.customer?.phone) : null;
  // Before a claim (and after the job) the neighbourhood is enough to judge a job: distance and
  // pay are computed above from the exact point, which itself stays with the running job.
  const areaOnly = [door('area'), door('city')].filter(Boolean).join(', ') || null;
  const shownAddress = reveal ? delivery.deliveryAddress : areaOnly;
  const shownLat = reveal ? deliveryLat : null;
  const shownLng = reveal ? deliveryLng : null;

  return {
    id: delivery.id,
    orderId: delivery.orderId,
    orderNumber: delivery.order?.orderNumber,
    totalAmount: delivery.order?.totalAmount ? Number(delivery.order.totalAmount) : 0,
    paymentMethod: delivery.order?.paymentMethod || 'cod',
    orderStatus: delivery.order?.orderStatus,
    pickupAddress: pickupLine,
    // The kitchen's own details. Its phone, like the customer's, only goes to the rider holding the job.
    pickup: {
      name: text(kitchen?.businessName),
      address: pickupStreet,
      area: text(kitchen?.primaryCommunityName),
      landmark: text(kitchen?.pickupLandmark),
      phone: reveal ? realPhoneOrNull(text(kitchen?.pickupPhone) ?? kitchen?.user?.phone) : null,
    },
    deliveryAddress: shownAddress,
    pickupLatitude: pickupLat,
    pickupLongitude: pickupLng,
    deliveryLatitude: shownLat,
    deliveryLongitude: shownLng,
    status: delivery.status,
    pickupTime: delivery.pickupTime,
    deliveryTime: delivery.deliveryTime,
    arrivedAtPickup: delivery.arrivedAtPickup ?? null,
    arrivedAtCustomer: delivery.arrivedAtCustomer ?? null,
    estimatedReadyAt: delivery.estimatedReadyAt ?? null,
    otpVerifiedAt: delivery.otpVerifiedAt ?? null,
    createdAt: delivery.createdAt,
    // InDrive bounded price corridor
    standardFee: corridor.standardFee,
    minAskFee: corridor.minFloor,
    maxAskFee: corridor.maxCeiling,
    distanceKm: corridor.distanceKm,
    // Corridor matching & batch bonus
    assignmentMode: delivery.assignmentMode ?? null,
    isRouteMatch: Boolean(delivery.isRouteMatch),
    batchBonus: delivery.batchBonus ?? 0,
    corridorDistanceKm: delivery.corridorDistanceKm ?? corridor.distanceKm,
    riderAskFee: delivery.riderAskFee ?? null,
    // Fixed when the job is claimed: what this rider is paid for it.
    riderFee: finiteOrNull(delivery.riderFee),
    riderBonus: finiteOrNull(delivery.riderBonus),
    // A cash order that would take the rider past their cash limit.
    exceedsCashLimit: Boolean(delivery.exceedsCashLimit),
    // Handed over once the job is theirs: the customer, how to reach them, and the exact spot.
    customer: reveal ? { name: o?.customer?.profile?.fullName ?? null, phone: customerPhone } : null,
    dropoffDetails: reveal
      ? {
          houseNumber: door('houseNumber'),
          addressLine2: door('addressLine2'),
          landmark: door('landmark'),
          instructions: o?.deliveryInstructions ?? null,
        }
      : null,
    // Pass the job on to Maps by its saved coordinates when there are some (more exact than text).
    // Without a pin, only a real street address is worth a maps search; a kitchen's name alone finds nothing.
    pickupMapsUrl: pickupLat != null && pickupLng != null ? mapsUrl(pickupLat, pickupLng, null) : pickupStreet ? mapsUrl(null, null, pickupLine) : null,
    dropoffMapsUrl: reveal ? mapsUrl(deliveryLat, deliveryLng, delivery.deliveryAddress) : null,
  };
}

export class RiderService {
  /**
   * Create a pending (unclaimed) delivery job for an order.
   * Lookahead predictive dispatch: can be invoked as soon as kitchen accepts/starts prep.
   * Generates a 4-digit customer handover PIN (OTP) for fraud prevention.
   */
  async ensureDeliveryForOrder(orderId: string, estimatedPrepMinutes: number = 25) {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        items: { include: { seller: { select: PICKUP_SELLER_SELECT } } },
        deliveryAddress: true,
      },
    });
    if (!order || order.deliveryType !== 'home_delivery') return;
    if (ORDER_CLOSED_FOR_DELIVERY.includes(order.orderStatus)) return;
    // A transfer to the kitchen not confirmed yet: no rider is sent to wait for food that can't be handed over.
    // Confirming it posts the job (order-payment.service).
    if (SELLER_DIRECT_METHODS.includes(order.paymentMethod) && order.paymentStatus !== 'paid') return;
    // Booked for a later window: no rider is sent before the kitchen starts on it. createDueDeliveries posts the job then.
    if (startsLater(order, order.items[0]?.seller?.preOrderLeadMinutes)) return;

    // Sellers who deliver themselves don't post to the rider pool; they drive the
    // order to delivered / delivery_failed from their own dashboard. The provider is
    // snapshotted on the order at creation (hub stock always goes with a platform
    // rider); older orders fall back to the sellers' current settings.
    const liveItems = order.items.filter((i) => i.status !== 'cancelled');
    const needsPlatformRider = order.deliveryProvider
      ? order.deliveryProvider === 'platform' && liveItems.length > 0
      : liveItems.some((i) => i.fulfillmentType === 'hub' || i.seller?.deliveryProvider !== 'self');
    if (!needsPlatformRider) return;

    // The address the order was placed to, not the saved address as edited since (see utils/addressSnapshot).
    const deliveryAddress =
      (['addressLine1', 'area', 'city'] as const)
        .map((key) => doorField(order.deliveryAddressSnapshot, order.deliveryAddress, key))
        .filter((part): part is string => typeof part === 'string' && part.trim() !== '')
        .join(', ') || 'Address unavailable';

    const estimatedReadyAt = new Date(Date.now() + estimatedPrepMinutes * 60 * 1000);

    const pickupSeller = pickupSellerOf(order.items);
    // Unknown locations stay unknown (null): a guessed point would misprice the job.
    const pickupLat = finiteOrNull(pickupSeller?.latitude);
    const pickupLng = finiteOrNull(pickupSeller?.longitude);
    const deliveryLat = finiteOrNull(doorField(order.deliveryAddressSnapshot, order.deliveryAddress, 'latitude') as number | null | undefined);
    const deliveryLng = finiteOrNull(doorField(order.deliveryAddressSnapshot, order.deliveryAddress, 'longitude') as number | null | undefined);

    try {
      const created = await prisma.$transaction(async (tx) => {
        // The status read above was unlocked, so a reject or cancel could have committed since. Re-read it under the
        // order's row lock (which every reject and cancel takes): one that won is seen here, and one that comes after
        // finds this job and cancels it, so a cancelled order is never left with a live job.
        const [locked] = await tx.$queryRaw<Array<{ order_status: string }>>`SELECT order_status FROM orders WHERE id = ${orderId} FOR UPDATE`;
        if (!locked || ORDER_CLOSED_FOR_DELIVERY.includes(locked.order_status)) return null;
        if (await tx.delivery.findUnique({ where: { orderId }, select: { id: true } })) return null;

        // The customer's handover code lives on the order. Older orders created without
        // one get it now, before a rider can be assigned.
        await tx.order.updateMany({ where: { id: orderId, handoverCode: null }, data: { handoverCode: newHandoverCode() } });
        return tx.delivery.create({
          data: {
            orderId,
            pickupAddress: pickupLineOf(pickupSeller),
            deliveryAddress,
            pickupLatitude: pickupLat,
            pickupLongitude: pickupLng,
            deliveryLatitude: deliveryLat,
            deliveryLongitude: deliveryLng,
            status: 'pending',
            estimatedReadyAt,
          },
          select: { id: true },
        });
      });
      // Offered to the best rider first; the pool hears of it only if nobody can take it.
      if (created) postDeliverySoon(created.id, orderId);
    } catch (err) {
      const isDuplicate = err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
      if (!isDuplicate) throw err;
    }
  }

  /**
   * Rider jobs for orders that were accepted ahead of their delivery window and so got none then, once the kitchen's
   * start on them has come (utils/preOrder.ts). Run every minute.
   */
  async createDueDeliveries(now: Date = new Date()): Promise<number> {
    const today = pktDate(now);
    const booked = await prisma.order.findMany({
      where: {
        deliveryType: 'home_delivery',
        deliveryProvider: 'platform',
        orderStatus: { in: ['preparing', 'ready'] },
        deliverySlotDate: { lte: new Date(today) },
        delivery: { is: null },
      },
      orderBy: { createdAt: 'asc' },
      take: 200,
      select: {
        id: true,
        orderStatus: true,
        deliverySlotDate: true,
        deliverySlotTime: true,
        items: { take: 1, select: { seller: { select: { preOrderLeadMinutes: true } } } },
      },
    });
    const due = booked.filter((o) => !startsLater(o, o.items[0]?.seller.preOrderLeadMinutes, now));
    for (const o of due) {
      try {
        if (o.orderStatus === 'ready') await this.ensureDeliveryForOrder(o.id, 0);
        else await this.ensureDeliveryForOrder(o.id);
      } catch (err) {
        logger.error({ err, orderId: o.id }, 'Could not post the rider job for a scheduled order');
      }
    }
    return due.length;
  }

  private async requireRider(userId: string) {
    const rider = await prisma.rider.findUnique({ where: { userId } });
    if (!rider) {
      throw new AppError('Rider profile not found', 404, 'RIDER_NOT_FOUND');
    }
    if (rider.verificationStatus === 'rejected') {
      throw new AppError('Your rider application was not approved', 403, 'RIDER_REJECTED');
    }
    if (rider.verificationStatus !== 'approved') {
      throw new AppError('Your rider account is pending admin approval', 403, 'RIDER_NOT_APPROVED');
    }
    if (rider.status !== 'active') {
      throw new AppError('Your rider account is suspended', 403, 'RIDER_SUSPENDED');
    }
    return rider;
  }

  /**
   * Open jobs, best first for this rider (see jobScore in utils/ranking.ts): on the way of
   * the job they carry, close to where they are, waiting longest, paying best per km.
   * `position` is where the rider's phone says they are; without it, their last shared
   * location from the past 30 minutes is used.
   */
  async getAvailableDeliveries(userId: string, position?: { lat: number; lng: number }) {
    const rider = await this.requireRider(userId);

    // Find rider's current active orders to evaluate batching opportunities
    const activeDeliveries = await prisma.delivery.findMany({
      where: {
        riderId: rider.id,
        status: { in: ACTIVE_DELIVERY_STATUSES },
      },
      include: PAYMENT_INCLUDE,
    });

    if (position) await rememberRiderPosition(rider, position.lat, position.lng);

    const pool = await prisma.delivery.findMany({
      // Only jobs for orders still going somewhere.
      where: { riderId: null, status: 'pending', order: { orderStatus: { notIn: ['cancelled', 'refunded', 'delivered', 'completed'] } } },
      include: POOL_INCLUDE,
      orderBy: { createdAt: 'asc' },
      // The oldest open jobs; a pool deeper than this is an operations problem, not a list.
      take: 100,
    });
    // Only jobs in the rider's own area (utils/dispatch.ts inRiderArea), as automatic dispatch offers them.
    const areas = await jobAreas(pool.map((d) => d.orderId));
    const deliveries = pool.filter((d) => { const a = areas.get(d.orderId); return !a || inRiderArea(rider, a); });

    // With exactly one active job, jobs along the same route earn a bonus.
    const activeOne = activeDeliveries.length === 1 ? activeDeliveries[0] : null;
    // Cash in hand plus cash still to collect on jobs already taken, against the limit.
    const cashCommitted = Number(rider.cashHeld) + cashToCollect(activeDeliveries);
    const cashLimit = cashLimitOf(rider);
    // Cash held past the deadline: no cash job is takeable (claimDelivery refuses it with CASH_OVERDUE).
    const cashOverdue = (await ridersWithOverdueCash([rider.id])).has(rider.id);
    const { maxKm } = await getPlatformDeliveryPricing();

    let here = position ?? null;
    if (!here) {
      const recent = activeDeliveries
        .filter((d) => d.riderLatitude != null && d.riderLongitude != null && d.riderLocationAt && Date.now() - d.riderLocationAt.getTime() < 30 * 60_000)
        .sort((a, b) => b.riderLocationAt!.getTime() - a.riderLocationAt!.getTime())[0];
      if (recent) here = { lat: Number(recent.riderLatitude), lng: Number(recent.riderLongitude) };
    }

    const now = Date.now();
    const ranked = deliveries.map((d) => {
      const match = routeMatch(activeOne, d);
      const cashOrder = isCashAtDoor(d.order);
      const job = formatDelivery({
        ...d,
        isRouteMatch: !!match,
        batchBonus: match?.bonus ?? 0,
        corridorDistanceKm: match?.corridorDistanceKm,
        exceedsCashLimit: cashOrder && (cashOverdue || cashCommitted + Number(d.order.totalAmount) > cashLimit),
      }, maxKm);
      const pickupDistanceKm =
        here && job.pickupLatitude != null && job.pickupLongitude != null
          ? Math.round(haversineKm(here.lat, here.lng, job.pickupLatitude, job.pickupLongitude) * 10) / 10
          : null;
      const score = jobScore({
        routeMatch: job.isRouteMatch,
        pickupDistanceKm,
        waitingMinutes: (now - new Date(job.createdAt).getTime()) / 60_000,
        riderFee: job.standardFee + job.batchBonus,
        tripKm: job.distanceKm ?? null,
        exceedsCashLimit: job.exceedsCashLimit,
      });
      return { job: { ...job, pickupDistanceKm, handedBackByYou: d.releasedRiderIds.includes(rider.id) }, score };
    });
    // A job this rider handed back stays open to them in case they change their mind, below every other job.
    return ranked
      .sort((a, b) => Number(a.job.handedBackByYou) - Number(b.job.handedBackByYou) || b.score - a.score)
      .map((r) => r.job);
  }

  /**
   * The rider's jobs: every job still going (furthest along first), and the `history` most recent finished ones (30 unless
   * asked, 0 for none, at most 200). The dashboard reloads this every 30 seconds for every rider on duty, so it
   * carries what the screen shows and not a rider's whole career; earnings has the full ledger.
   */
  async getMyDeliveries(userId: string, history: number = DEFAULT_JOB_HISTORY) {
    const rider = await this.requireRider(userId);
    const finishedCount = Math.min(MAX_JOB_HISTORY, Math.max(0, Math.floor(history)));
    const [running, finished] = await Promise.all([
      prisma.delivery.findMany({
        where: { riderId: rider.id, status: { notIn: FINISHED_STATUSES } },
        include: DELIVERY_INCLUDE,
        orderBy: { createdAt: 'desc' },
      }),
      finishedCount === 0
        ? []
        : prisma.delivery.findMany({
            // Jobs cancelled more than a day ago are noise; a fresh cancellation stays visible.
            where: {
              riderId: rider.id,
              status: { in: FINISHED_STATUSES },
              NOT: { status: 'cancelled', updatedAt: { lt: new Date(Date.now() - 24 * 3600 * 1000) } },
            },
            include: DELIVERY_INCLUDE,
            orderBy: { createdAt: 'desc' },
            take: finishedCount,
          }),
    ]);
    // The job the rider is furthest along with first (the one they are standing at the kitchen or door for), then the
    // older one; a job handed to them a moment ago never pushes it down. Finished jobs follow, newest first.
    const step = (status: string) => ACTIVE_DELIVERY_STATUSES.indexOf(status);
    running.sort((a, b) => step(b.status) - step(a.status) || a.createdAt.getTime() - b.createdAt.getTime());
    const { maxKm } = await getPlatformDeliveryPricing();
    return [...running, ...finished].map((d) => formatDelivery(d, maxKm));
  }

  async claimDelivery(userId: string, deliveryId: string) {
    const rider = await this.requireRider(userId);
    if (!rider.isAvailable) {
      throw new AppError('You are off duty. Switch to on duty to take new jobs.', 409, 'RIDER_OFF_DUTY');
    }

    const delivery = await prisma.delivery.findUnique({ where: { id: deliveryId } });
    if (!delivery) {
      throw new AppError('Delivery not found', 404, 'DELIVERY_NOT_FOUND');
    }
    const area = (await jobAreas([delivery.orderId])).get(delivery.orderId);
    if (area && !inRiderArea(rider, area)) {
      throw new AppError(`This job is in ${area.city ?? 'another area'}, outside the area you deliver in.`, 409, 'OUTSIDE_RIDER_AREA');
    }

    // The rider's pay for this job: the standard fee, fixed now so the job's price can't change under them.
    // An ask above it is not honoured: nobody approves asks yet, so taking a job at the rider's own price
    // would just pay the highest fee on every job. Older apps still send one; it is ignored, not refused.
    const ends = endsOf(delivery);
    const { maxKm } = await getPlatformDeliveryPricing();
    const corridor = calculateDeliveryFeeCorridor(ends.pickupLat, ends.pickupLng, ends.deliveryLat, ends.deliveryLng, maxKm);

    // One claim at a time per rider (their row locked), so two quick claims can't both pass
    // the two-job and cash limits.
    const claimedOrderNumber = await prisma.$transaction(async (tx) => {
      const [locked] = await tx.$queryRaw<Array<{ cash_held: Prisma.Decimal }>>`SELECT cash_held FROM riders WHERE id = ${rider.id} FOR UPDATE`;
      if (!locked) throw new AppError('Rider profile not found', 404, 'RIDER_NOT_FOUND');

      // At most two jobs at once.
      const active = await tx.delivery.findMany({ where: { riderId: rider.id, status: { in: ACTIVE_DELIVERY_STATUSES } }, include: PAYMENT_INCLUDE });
      if (active.length >= 2) {
        throw new AppError(
          'Rider capacity limit reached (maximum 2 active orders). Deliver an ongoing run before claiming new orders.',
          409,
          'RIDER_CAPACITY_REACHED'
        );
      }

      const liveOrder = await tx.order.findFirst({
        where: { id: delivery.orderId, orderStatus: { notIn: ['cancelled', 'refunded', 'delivered', 'completed'] } },
        select: { id: true, paymentMethod: true, paymentStatus: true, totalAmount: true, orderNumber: true },
      });
      if (!liveOrder || delivery.status !== 'pending') {
        throw new AppError('This job is no longer available', 409, 'DELIVERY_UNAVAILABLE');
      }

      // No more customer cash than the rider's limit, counting what they hold and what they'll
      // collect on the jobs they already have. Prepaid jobs are always fine.
      if (isCashAtDoor(liveOrder)) {
        if ((await ridersWithOverdueCash([rider.id])).has(rider.id)) {
          throw new AppError(
            `You have held customer cash for more than ${CASH_DUE_HOURS} hours. Deposit it and submit the receipt before taking more cash orders; prepaid orders are still open to you.`,
            409,
            'CASH_OVERDUE'
          );
        }
        const cashHeld = Number(locked.cash_held);
        const toCollect = cashToCollect(active);
        const limit = cashLimitOf(rider);
        if (cashHeld + toCollect + Number(liveOrder.totalAmount) > limit) {
          const carrying = toCollect > 0
            ? `You're carrying Rs ${cashHeld.toLocaleString()} in cash and will collect Rs ${toCollect.toLocaleString()} on your current jobs`
            : `You're carrying Rs ${cashHeld.toLocaleString()} in cash`;
          throw new AppError(
            `${carrying} (limit Rs ${limit.toLocaleString()}). Hand in your cash before taking more cash orders; prepaid orders are still open to you.`,
            409,
            'CASH_LIMIT_REACHED'
          );
        }
      }

      const bonus = routeMatch(active.length === 1 ? active[0] : null, delivery)?.bonus ?? 0;
      const claim = await tx.delivery.updateMany({
        where: { id: deliveryId, riderId: null, status: 'pending' },
        data: {
          riderId: rider.id,
          status: 'assigned',
          riderFee: corridor.standardFee,
          riderBonus: bonus,
          assignmentMode: 'claimed',
        },
      });
      if (claim.count === 0) {
        throw new AppError('Delivery already claimed by another rider', 409, 'ALREADY_CLAIMED');
      }
      return liveOrder.orderNumber;
    });
    logEvent('delivery.claimed', {
      orderId: delivery.orderId,
      orderNumber: claimedOrderNumber,
      deliveryId,
      riderId: rider.id,
      actor: 'rider',
      riderFeeMinor: Math.round(corridor.standardFee * 100),
    });
    void realtimeOrderService.emitDeliveryClaimed(deliveryId, delivery.orderId);

    const updated = await prisma.delivery.findUniqueOrThrow({
      where: { id: deliveryId },
      include: DELIVERY_INCLUDE,
    });
    return formatDelivery(updated, maxKm);
  }

  async updateDeliveryStatus(
    userId: string,
    deliveryId: string,
    status: string,
    reason?: string,
    otp?: string
  ) {
    const rider = await this.requireRider(userId);
    const first = await prisma.delivery.findUnique({
      where: { id: deliveryId },
      select: { id: true, orderId: true, riderId: true, status: true, deliveryOtp: true },
    });
    if (!first) {
      throw new AppError('Delivery not found', 404, 'DELIVERY_NOT_FOUND');
    }
    if (first.riderId !== rider.id) {
      throw new AppError('This delivery is not assigned to you', 403, 'ACCESS_DENIED');
    }
    if (!canMoveDelivery(first.status, status)) {
      throw new AppError(`Cannot move from ${first.status} to ${status}`, 400, 'INVALID_TRANSITION');
    }
    // The customer's code, checked (and wrong guesses counted) before anything changes.
    if (status === 'delivered') {
      await verifyHandoverCode(first.orderId, otp, first.deliveryOtp);
    }

    // One transaction, order row locked first (the same lock order as cancels), every
    // write guarded on the state it was decided from: a double tap, or a cancel landing
    // at the same moment, can no longer apply a transition twice or half-way.
    const result = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM orders WHERE id = ${first.orderId} FOR UPDATE`;
      const delivery = await tx.delivery.findUniqueOrThrow({ where: { id: deliveryId } });
      if (delivery.riderId !== rider.id) {
        throw new AppError('This delivery is not assigned to you', 403, 'ACCESS_DENIED');
      }
      if (delivery.status === 'cancelled') {
        throw new AppError('This delivery was cancelled', 409, 'DELIVERY_CANCELLED');
      }
      if (!canMoveDelivery(delivery.status, status)) {
        throw new AppError(`Cannot move from ${delivery.status} to ${status}`, 400, 'INVALID_TRANSITION');
      }

      const order = await tx.order.findUniqueOrThrow({
        where: { id: delivery.orderId },
        select: { orderStatus: true, paymentStatus: true, paymentMethod: true, totalAmount: true, orderNumber: true },
      });
      const refusal = refuseDeliveryMove(delivery.status, status, order);
      if (refusal) throw new AppError(refusal.message, refusal.statusCode, refusal.code);

      const now = new Date();
      const updateData: Record<string, unknown> = { status };
      if (status === 'arrived_at_pickup') updateData.arrivedAtPickup = now;
      if (status === 'picked_up' || (status === 'in_transit' && !delivery.pickupTime)) updateData.pickupTime = now;
      if (status === 'arrived_at_customer') updateData.arrivedAtCustomer = now;
      if (status === 'delivered') {
        updateData.otpVerifiedAt = now;
        updateData.deliveryTime = now;
      }
      if (status === 'delivery_failed') updateData.deliveryNotes = reason;

      const claimed = await tx.delivery.updateMany({
        where: { id: deliveryId, status: delivery.status, riderId: rider.id },
        data: updateData,
      });
      if (claimed.count === 0) {
        throw new AppError('This delivery was just updated; refresh and try again', 409, 'DELIVERY_STATUS_CONFLICT');
      }

      // Cash the rider takes at the door: an unpaid cash order being delivered.
      const isCodPayment = isCashAtDoor(order);
      const newOrderStatus = ORDER_STATUS_FOR_DELIVERY_STATUS[status] ?? null;
      if (newOrderStatus && newOrderStatus !== order.orderStatus) {
        await tx.order.update({
          where: { id: delivery.orderId },
          data: {
            orderStatus: newOrderStatus,
            ...(status === 'delivered' ? { deliveredAt: now } : {}),
            ...(status === 'delivered' && isCodPayment ? { paymentStatus: 'paid', paymentCollectedBy: 'rider', paidAt: now } : {}),
          },
        });
        await tx.orderItem.updateMany({
          where: { orderId: delivery.orderId, status: { not: 'cancelled' } },
          data: { status: newOrderStatus },
        });
        await tx.orderStatusHistory.create({
          data: {
            orderId: delivery.orderId,
            status: newOrderStatus,
            notes:
              status === 'delivery_failed'
                ? `Rider reported failed delivery: ${reason}`
                : status === 'delivered'
                  ? "Rider delivered order (verified with the customer's code)"
                  : `Rider marked delivery as ${status.replace(/_/g, ' ')}`,
            changedBy: userId,
          },
        });
      }
      if (status === 'delivered') {
        // An order an admin already marked delivered still gets its cash recorded.
        if (isCodPayment && newOrderStatus === order.orderStatus) {
          await tx.order.update({ where: { id: delivery.orderId }, data: { paymentStatus: 'paid', paymentCollectedBy: 'rider', paidAt: now } });
        }
        await tx.rider.update({ where: { id: rider.id }, data: { totalDeliveries: { increment: 1 } } });
        // The rider's pay for the job, and the cash they now carry if they took it at the door.
        await postDeliveryEntries(tx, {
          riderId: rider.id,
          deliveryId,
          orderId: delivery.orderId,
          orderNumber: order.orderNumber,
          fee: Number(delivery.riderFee ?? 0),
          bonus: Number(delivery.riderBonus ?? 0),
          cashCollected: isCodPayment ? Number(order.totalAmount) : 0,
        });
      }

      const updated = await tx.delivery.findUniqueOrThrow({
        where: { id: deliveryId },
        include: DELIVERY_INCLUDE,
      });
      return { updated, newOrderStatus, orderId: delivery.orderId, orderNumber: order.orderNumber };
    });

    const orderEvent: Record<string, string> = { picked_up: 'order.picked_up', delivered: 'order.delivered', delivery_failed: 'order.delivery_failed' };
    logEvent(orderEvent[status] ?? `delivery.${status}`, {
      orderId: result.orderId,
      orderNumber: result.orderNumber,
      deliveryId,
      riderId: rider.id,
      actor: 'rider',
      orderStatus: result.newOrderStatus,
    });

    // Side effects only after the commit.
    if (result.newOrderStatus) {
      await realtimeOrderService.emitOrderStatusUpdate(result.orderId, result.newOrderStatus, userId);
    }
    // A rider with a free slot may take a waiting job.
    if (status === 'delivered' || status === 'delivery_failed') dispatchSoon();
    if (status === 'delivered') {
      try {
        await ledgerService.recordOrderCompletion(result.orderId);
      } catch (ledgerErr) {
        logger.error({ err: ledgerErr, orderId: result.orderId }, 'Failed to record financial ledger entries');
      }
    }

    return formatDelivery(result.updated, (await getPlatformDeliveryPricing()).maxKm);
  }

  /**
   * A rider hands a job back before picking the food up: it goes back to the pool for
   * other riders, with the fee and route bonus cleared (the next rider's claim sets them).
   */
  async releaseDelivery(userId: string, deliveryId: string) {
    const rider = await this.requireRider(userId);
    const delivery = await prisma.delivery.findUnique({ where: { id: deliveryId }, select: { id: true, orderId: true, riderId: true } });
    if (!delivery) throw new AppError('Delivery not found', 404, 'DELIVERY_NOT_FOUND');
    if (delivery.riderId !== rider.id) throw new AppError('This delivery is not assigned to you', 403, 'ACCESS_DENIED');
    const released = await prisma.delivery.updateMany({
      where: { id: deliveryId, riderId: rider.id, status: { in: BEFORE_PICKUP_STATUSES } },
      data: reopenDeliveryData(rider.id),
    });
    if (released.count === 0) {
      throw new AppError('You can only hand a job back before you pick up the food', 409, 'CANNOT_RELEASE');
    }
    await dropRouteBonus(prisma, rider.id);
    // No longer a party to this order: out of its live room (status and the next rider's position).
    socketManager.removeUserFromOrder(userId, delivery.orderId);
    // Offer it to another rider (never the one who handed it back); the pool hears of it only if nobody takes
    // it, and the rider who handed it back is not told about it as a new job.
    postDeliverySoon(deliveryId, delivery.orderId, { releasedByUserId: userId });
    return { released: true };
  }

  async getRiderProfile(userId: string) {
    const rider = await this.requireRider(userId);
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { profile: true },
    });

    const [{ cashHeld, balance }, overdue] = await Promise.all([riderMoney(prisma, rider.id), ridersWithOverdueCash([rider.id])]);

    return {
      id: rider.id,
      // The rider's own details only: no made-up name, phone, vehicle or rating.
      name: user?.profile?.fullName || null,
      phone: realPhoneOrNull(user?.phone),
      vehicleType: rider.vehicleType || null,
      vehicleNumber: rider.vehicleNumber || null,
      licenseNumber: rider.licenseNumber || null,
      city: rider.city || null,
      ratingAverage: Number(rider.ratingAverage) || 0,
      totalDeliveries: rider.totalDeliveries,
      isAvailable: rider.isAvailable,
      cashInHand: cashHeld,
      floatingLimit: cashLimitOf(rider),
      cashOverdue: overdue.has(rider.id),
      balance,
    };
  }

  /**
   * The rider's money: what the platform owes them, cash they carry against their limit,
   * recent earnings, and every entry behind it. Open to a suspended rider too: they may
   * still be owed money or still hold cash.
   */
  async getRiderEarnings(userId: string, page = 1) {
    const rider = await prisma.rider.findUnique({ where: { userId } });
    if (!rider) throw new AppError('Rider profile not found', 404, 'RIDER_NOT_FOUND');
    const [summary, history] = await Promise.all([riderEarningsSummary(rider), listRiderEntries(rider.id, page)]);
    return { ...summary, ...history };
  }

  /** The rider's own application: their details, documents on file and where it stands. */
  async getMyApplication(userId: string) {
    const rider = await prisma.rider.findUnique({ where: { userId }, include: { documents: { orderBy: { createdAt: 'desc' } } } });
    if (!rider) throw new AppError('Rider profile not found', 404, 'RIDER_NOT_FOUND');
    return {
      verificationStatus: rider.verificationStatus,
      rejectionReason: rider.rejectionReason,
      status: rider.status,
      city: rider.city,
      vehicleType: rider.vehicleType,
      vehicleNumber: rider.vehicleNumber,
      licenseNumber: rider.licenseNumber,
      documents: await Promise.all(rider.documents.map(async (d) => ({ type: d.documentType, url: await presentFile(d.documentUrl), uploadedAt: d.createdAt }))),
    };
  }

  /**
   * A rider sends (or, after a rejection, sends again) their application: vehicle and photos
   * of both sides of their CNIC and their driving licence, uploaded here. It goes back to the
   * admins for review. An approved rider changes their vehicle with updateVehicle, anything else through support.
   */
  async submitApplication(
    userId: string,
    data: { city: string; vehicleType: string; vehicleNumber: string; licenseNumber?: string; cnicFrontUrl?: string; cnicBackUrl?: string; licenseUrl?: string }
  ) {
    const rider = await prisma.rider.findUnique({ where: { userId }, include: { documents: { select: { documentType: true } } } });
    if (!rider) throw new AppError('Rider profile not found', 404, 'RIDER_NOT_FOUND');
    if (rider.verificationStatus === 'approved') {
      throw new AppError('Your account is already approved. Contact support to change your details.', 409, 'ALREADY_APPROVED');
    }
    const docs: Record<string, string | null> = {
      cnic_front: data.cnicFrontUrl ? assertOwnDocument(data.cnicFrontUrl, userId, 'front of your CNIC') : null,
      cnic_back: data.cnicBackUrl ? assertOwnDocument(data.cnicBackUrl, userId, 'back of your CNIC') : null,
      license: data.licenseUrl ? assertOwnDocument(data.licenseUrl, userId, 'photo of your driving licence') : null,
    };
    const onFile = new Set(rider.documents.map((d) => d.documentType));
    if (Object.entries(docs).some(([type, url]) => !url && !onFile.has(type))) {
      throw new AppError('Please upload photos of both sides of your CNIC and of your driving licence.', 400, 'DOCUMENTS_REQUIRED');
    }

    await prisma.$transaction(async (tx) => {
      for (const [documentType, documentUrl] of Object.entries(docs)) {
        if (!documentUrl) continue;
        await tx.riderDocument.deleteMany({ where: { riderId: rider.id, documentType } });
        await tx.riderDocument.create({ data: { riderId: rider.id, documentType, documentUrl } });
      }
      await tx.rider.update({
        where: { id: rider.id },
        data: {
          city: data.city.trim(),
          vehicleType: data.vehicleType,
          vehicleNumber: data.vehicleNumber.trim().toUpperCase(),
          licenseNumber: data.licenseNumber?.trim() || null,
          verificationStatus: 'pending',
          rejectionReason: null,
        },
      });
    });
    notifyApprovers({ text: notificationText('approval.riderApplication', { city: data.city.trim() }), actionUrl: '/admin/riders?tab=applications', dedupeKey: `rider-application:${rider.id}:${Date.now()}` });
    return this.getMyApplication(userId);
  }

  /**
   * An approved rider's new vehicle type or number plate. It doesn't send them back to review: the
   * vetting was of the person and their licence, which stay as they were. Each change is in the audit trail.
   */
  async updateVehicle(userId: string, data: { vehicleType: string; vehicleNumber: string }) {
    const rider = await this.requireRider(userId);
    const next = { vehicleType: data.vehicleType, vehicleNumber: data.vehicleNumber.trim().toUpperCase() };
    if (next.vehicleType !== rider.vehicleType || next.vehicleNumber !== rider.vehicleNumber) {
      // A customer waiting for this rider is shown the vehicle: it must not change under them.
      if ((await prisma.delivery.count({ where: { riderId: rider.id, status: { in: ACTIVE_DELIVERY_STATUSES } } })) > 0) {
        throw new AppError('You can change your vehicle once your current delivery is done.', 409, 'VEHICLE_LOCKED_ON_DELIVERY');
      }
      await prisma.rider.update({ where: { id: rider.id }, data: next });
      void recordAudit({
        userId,
        action: 'rider:VEHICLE_UPDATED',
        entityType: 'rider',
        entityId: rider.id,
        data: { from: { vehicleType: rider.vehicleType, vehicleNumber: rider.vehicleNumber }, to: next },
        responseStatus: 200,
      });
    }
    return next;
  }

  async toggleDutyStatus(userId: string, isAvailable?: boolean) {
    const rider = await this.requireRider(userId);
    const newStatus = isAvailable !== undefined ? isAvailable : !rider.isAvailable;
    const updated = await prisma.rider.update({
      where: { id: rider.id },
      // Off duty, the rider's position is no longer kept.
      data: newStatus ? { isAvailable: true } : { isAvailable: false, lastLatitude: null, lastLongitude: null, lastLocationAt: null },
    });
    // Pool announcements reach the riders who are on duty: this rider's open connections follow the switch.
    void socketManager.syncRiderDuty(userId);
    if (updated.isAvailable) dispatchSoon();
    return { isAvailable: updated.isAvailable };
  }

  /**
   * The rider's phone reports where they are while on a job. The position is kept on the job
   * (the customer sees it once the food is on its way) and checked against the two ends:
   * coming within 150 m of the kitchen, or of the customer's door, moves the job on by itself.
   * An end whose location isn't known is never guessed, so nothing is triggered for it.
   */
  async updateRiderLocation(userId: string, deliveryId: string, latitude: number, longitude: number) {
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
      throw new AppError('Valid numeric latitude and longitude are required', 400, 'INVALID_COORDINATES');
    }
    const rider = await this.requireRider(userId);
    const delivery = await prisma.delivery.findUnique({ where: { id: deliveryId }, include: DELIVERY_INCLUDE });
    if (!delivery) {
      throw new AppError('Delivery not found', 404, 'DELIVERY_NOT_FOUND');
    }
    if (delivery.riderId !== rider.id) {
      throw new AppError('This delivery is not assigned to you', 403, 'ACCESS_DENIED');
    }
    if (!ACTIVE_DELIVERY_STATUSES.includes(delivery.status)) {
      throw new AppError('This job is finished, so its location is no longer shared', 409, 'DELIVERY_NOT_ACTIVE');
    }

    const { pickupLat, pickupLng, deliveryLat, deliveryLng } = endsOf(delivery);
    const kmTo = (lat: number | null, lng: number | null) => (lat != null && lng != null ? haversineKm(latitude, longitude, lat, lng) : null);
    const toPickupKm = kmTo(pickupLat, pickupLng);
    const toDropoffKm = kmTo(deliveryLat, deliveryLng);

    const now = new Date();
    const store = !delivery.riderLocationAt || now.getTime() - delivery.riderLocationAt.getTime() >= LOCATION_MIN_INTERVAL_MS;
    if (store) {
      await prisma.delivery.update({
        where: { id: deliveryId },
        data: { riderLatitude: latitude, riderLongitude: longitude, riderLocationAt: now },
      });
      await rememberRiderPosition(rider, latitude, longitude, now);
    }

    let autoTriggeredStatus: string | null = null;
    if (delivery.status === 'assigned' && toPickupKm != null && toPickupKm <= GEOFENCE_KM) autoTriggeredStatus = 'arrived_at_pickup';
    else if (delivery.status === 'in_transit' && toDropoffKm != null && toDropoffKm <= GEOFENCE_KM) autoTriggeredStatus = 'arrived_at_customer';

    let current = delivery;
    if (autoTriggeredStatus) {
      try {
        await this.updateDeliveryStatus(userId, deliveryId, autoTriggeredStatus);
      } catch (err) {
        // The rider's own tap (or a cancel) got there first: nothing left to trigger.
        const raced = err instanceof AppError && ['DELIVERY_STATUS_CONFLICT', 'INVALID_TRANSITION', 'DELIVERY_CANCELLED', 'ORDER_ALREADY_TERMINAL'].includes(err.code);
        if (!raced) throw err;
        autoTriggeredStatus = null;
      }
      current = await prisma.delivery.findUniqueOrThrow({ where: { id: deliveryId }, include: DELIVERY_INCLUDE });
    }

    if (store && ON_THE_WAY_STATUSES.includes(current.status)) {
      const distanceKm = toDropoffKm != null ? Math.round(toDropoffKm * 10) / 10 : undefined;
      realtimeOrderService
        .emitDeliveryTrackingUpdate(current.orderId, { latitude, longitude }, distanceKm)
        .catch((err) => logger.error({ err, orderId: current.orderId }, 'Delivery tracking update failed'));
    }

    return {
      delivery: formatDelivery(current, (await getPlatformDeliveryPricing()).maxKm),
      currentLocation: { latitude, longitude },
      distanceToPickupMeters: toPickupKm != null ? Math.round(toPickupKm * 1000) : null,
      distanceToDeliveryMeters: toDropoffKm != null ? Math.round(toDropoffKm * 1000) : null,
      isInsidePickupGeofence: toPickupKm != null && toPickupKm <= GEOFENCE_KM,
      isInsideDeliveryGeofence: toDropoffKm != null && toDropoffKm <= GEOFENCE_KM,
      autoTriggeredStatus,
    };
  }
}

export default new RiderService();

