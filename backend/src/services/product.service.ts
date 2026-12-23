import { Prisma } from '@prisma/client';
import type { z } from 'zod';
import type { updateProductSchema } from '../validators/product.validator';

type UpdateProductInput = z.infer<typeof updateProductSchema>;
import { logger } from '../utils/logger';
import prisma from '../config/database';
import { pageArgs } from '../utils/pagination';
import { getPlatformDeliveryPricing } from './delivery-pricing.service';
import { searchRankedProductIds } from './ranking.service';
import { AppError } from '../middleware/errorHandler';
import { computeSellerAvailability, isAcceptingOrders, type SellerAvailabilityInput } from './availability.service';
import { blurredPin, getDeliveryFeeForSeller, haversineKm, PIN_GRID_DEG, type PlatformDeliveryPricing, type SellerDeliveryPolicy } from '../utils/deliveryFee';
import { splitDeliveryFees } from '../utils/orderPricing';
import { HAS_COVER_PHOTO, HAS_PHOTO, IN_LIVE_AREA, RESTAURANT_RADIUS_KM, buyerPoint, restaurantReaches, restaurantsNearWhere, type BuyerPoint } from '../utils/liveArea';
import { isOnMenu, menuNote, normalizeMenuInput, onMenuWhere } from '../utils/menu';
import { notifyApprovers } from './approvals.service';
import { notifySeller } from './notify.service';
import { SELLER_COMMUNITY_DELIVERY_SELECT } from '../utils/sellerDeliverySelect';
import { isUploadedBy } from '../utils/uploadPaths';
import { isStoredFile } from '../storage';
import { thrown } from '../utils/thrown';
import { notificationText } from '../utils/notificationText';
import { cachedCatalogRead, catalogKey, invalidateCatalogCache } from '../utils/catalogCache';

const SELLER_AVAILABILITY_SELECT = {
  status: true,
  scheduleMode: true,
  operatingHours: true,
  availabilityOverride: true,
  availabilityOverrideUntil: true,
  availabilityNote: true,
} as const;

// Everything isAcceptingOrders/getDeliveryFeeForSeller need, on top of
// SELLER_AVAILABILITY_SELECT — selected once here so the customer-facing
// listing/detail endpoints can show real "Accepting Orders", delivery fee,
// distance, and ETA instead of guessing or hardcoding them.
const SELLER_ORDERING_SELECT = {
  id: true,
  orderCutoffTime: true,
  maxDailyOrders: true,
  maxOpenOrders: true,
  preOrderOnly: true,
  minPrepTimeMinutes: true,
  latitude: true,
  longitude: true,
  freeDeliveryAreas: true,
  freeDeliveryRadiusKm: true,
  deliveryFeeType: true,
  deliveryFeeFixed: true,
  deliveryFeeBase: true,
  deliveryFeePerKm: true,
  distancePricingTiers: true,
  maxDeliveryDistanceKm: true,
  minOrderAmountForDelivery: true,
  freeDeliveryThreshold: true,
  allowedPostalCodes: true,
  deliveryZones: true,
  deliveryModes: true,
  primaryCommunityName: true,
  communityId: true,
  allowCrossCommunity: true,
  deliveryProvider: true,
  communityDeliveries: SELLER_COMMUNITY_DELIVERY_SELECT.communityDeliveries,
  community: {
    select: {
      id: true,
      name: true,
      slug: true,
      deliveryBaseFee: true,
      crossCommunityEnabled: true,
    },
  },
} as const;

/**
 * The kitchen as shoppers may see it on a product card: identity, rating, community and how it
 * sells. Never its exact coordinates (a home kitchen is someone's house), delivery-pricing
 * configuration or zone lists: fee, distance and ETA are computed server-side into `delivery`.
 */
const PUBLIC_SELLER_CARD_KEYS = [
  'id', 'businessName', 'businessNameUrdu', 'businessType', 'coverImageUrl', 'ratingAverage', 'totalReviews', 'isVerified',
  'mealCategories', 'status', 'deliveryModes', 'deliveryProvider', 'freeDeliveryThreshold', 'minOrderAmountForDelivery',
  'communityId', 'allowCrossCommunity', 'primaryCommunityName', 'community', 'scheduleMode', 'operatingHours',
  'availabilityOverride', 'availabilityOverrideUntil', 'availabilityNote', 'orderCutoffTime', 'maxDailyOrders',
  'preOrderOnly', 'minPrepTimeMinutes', 'createdAt',
] as const;
function publicSellerCard<T extends Record<string, unknown>>(seller: T): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of PUBLIC_SELLER_CARD_KEYS) if (key in seller) out[key] = seller[key];
  return out;
}

function availabilityOf(seller: SellerAvailabilityInput) {
  const availability = computeSellerAvailability(seller);
  return {
    status: availability.status,
    isOpen: availability.isOpen,
    opensAt: availability.opensAt,
    closesAt: availability.closesAt,
    nextOpenAt: availability.nextOpenAt,
    reason: availability.reason,
  };
}

function attachAvailability<T extends SellerAvailabilityInput>(seller: T) {
  return { ...seller, availability: availabilityOf(seller) };
}

/**
 * A simple, honest delivery-time estimate — prep time plus travel time at an
 * assumed ~20km/h average urban delivery speed. Not a routing engine; this is
 * a customer-facing range, not a logistics guarantee.
 */
const FAST_DELIVERY_MAX_MINUTES = 45;

export function estimateDeliveryMinutes(
  minPrepTimeMinutes: number | null | undefined,
  distanceKm: number | null
): { minMinutes: number; maxMinutes: number } {
  const prep = minPrepTimeMinutes ?? 20;
  if (distanceKm == null) {
    return { minMinutes: prep + 20, maxMinutes: prep + 45 };
  }
  const travel = Math.max(10, Math.round((distanceKm / 20) * 60));
  return { minMinutes: prep + travel, maxMinutes: prep + travel + 15 };
}

/** Deepest catalog page served; nobody pages this far, and it bounds the database's OFFSET work. */
const MAX_PAGE = 500;

const KM_PER_DEGREE_LATITUDE = 111.32;

/**
 * Ids of the sellers matching `sellerWhere` that are open now, within `maxDistanceKm` of the
 * customer, and/or able to deliver within FAST_DELIVERY_MAX_MINUTES, as requested. A
 * latitude/longitude box narrows the distance check in SQL; the exact distance is checked here.
 */
async function sellersPassingComputedFilters(
  sellerWhere: Prisma.SellerWhereInput,
  opts: {
    openNow: boolean;
    fastDelivery: boolean;
    maxDistanceKm?: number;
    customerLat?: number;
    customerLng?: number;
    /** Only kitchens that deliver to the customer (their area and/or address) for no charge to the customer. */
    freeDelivery?: boolean;
    /** Only kitchens that deliver to the customer's area (or are in it): a Lahore area never lists Karachi kitchens. */
    deliversHere?: boolean;
    customerCommunityId?: string;
  }
): Promise<string[]> {
  const hasLocation = opts.customerLat != null && opts.customerLng != null;
  const box: Prisma.SellerWhereInput[] = [];
  if (opts.maxDistanceKm != null && hasLocation) {
    const lat = opts.customerLat!;
    const lng = opts.customerLng!;
    // Widened by half a grid cell: the distance below is measured from the cell's centre, up to that far from the pin.
    const latDelta = opts.maxDistanceKm / KM_PER_DEGREE_LATITUDE + PIN_GRID_DEG / 2;
    box.push({ latitude: { gte: lat - latDelta, lte: lat + latDelta } });
    const cosLat = Math.cos((lat * Math.PI) / 180);
    const lngDelta = cosLat > 0.01 ? opts.maxDistanceKm / (KM_PER_DEGREE_LATITUDE * cosLat) + PIN_GRID_DEG / 2 : 360;
    // Skip the longitude bound where the box would wrap around the antimeridian.
    if (lng - lngDelta >= -180 && lng + lngDelta <= 180) {
      box.push({ longitude: { gte: lng - lngDelta, lte: lng + lngDelta } });
    }
  }

  const sellers = await prisma.seller.findMany({
    where: box.length > 0 ? { AND: [sellerWhere, ...box] } : sellerWhere,
    select: { ...SELLER_ORDERING_SELECT, ...SELLER_AVAILABILITY_SELECT },
  });
  const pricing = opts.freeDelivery || opts.deliversHere ? await getPlatformDeliveryPricing() : null;

  return sellers
    .filter((seller) => {
      if (opts.openNow && !computeSellerAvailability(seller).isOpen) return false;
      const pin = blurredPin(seller);
      if (pricing) {
        const quote = customerDeliveryQuote(pin, opts.customerLat, opts.customerLng, opts.customerCommunityId, pricing);
        if (opts.freeDelivery && (!quote.deliverable || quote.fee > 0)) return false;
        // The area's own kitchens stay (one may only offer pick-up); others only when they deliver here.
        if (opts.deliversHere && !quote.deliverable && seller.communityId !== opts.customerCommunityId) return false;
      }
      const distanceKm =
        hasLocation && pin.latitude != null && pin.longitude != null
          ? haversineKm(opts.customerLat!, opts.customerLng!, pin.latitude, pin.longitude)
          : null;
      if (opts.maxDistanceKm != null && hasLocation && (distanceKm == null || distanceKm > opts.maxDistanceKm)) {
        return false;
      }
      if (opts.fastDelivery && estimateDeliveryMinutes(seller.minPrepTimeMinutes, distanceKm).maxMinutes > FAST_DELIVERY_MAX_MINUTES) {
        return false;
      }
      return true;
    })
    .map((seller) => seller.id);
}

/**
 * Per-seller "what should the customer see" bundle: whether new orders are
 * actually being accepted right now (distinct from just isOpen — folds in
 * cutoff time and daily cap), and — only when we know where the customer is —
 * delivery fee, distance, eligibility, and an ETA.
 */
/** The farthest a delivery can go: the most an admin can set as the Nuray rider range (admin.validator deliveryMaxKm). */
export const MAX_PLAUSIBLE_TRIP_KM = 200;
/** Kitchens in other areas that deliver to this one, by the dish list's rule: their ids. */
export async function kitchensDeliveringTo(communityId: string, customer: BuyerPoint = null): Promise<string[]> {
  const near = await restaurantsNearWhere(customer ?? (await buyerPoint(null, null, communityId)));
  return sellersPassingComputedFilters(
    { isVerified: true, status: 'active', verificationStatus: 'approved', ...IN_LIVE_AREA, ...HAS_COVER_PHOTO, AND: [near], OR: [{ communityId: null }, { communityId: { not: communityId } }] },
    { openNow: false, fastDelivery: false, deliversHere: true, customerCommunityId: communityId }
  );
}

/** How far past an area's radius a customer's own address still counts as being in it (an address on its edge). */
export const AREA_EDGE_KM = 2;

/** Whether a point is in an area: within its radius, or just past its edge. */
export function inArea(lat: number, lng: number, area: { centerLatitude: unknown; centerLongitude: unknown; radiusKm: number }): boolean {
  return haversineKm(lat, lng, Number(area.centerLatitude), Number(area.centerLongitude)) <= area.radiusKm + AREA_EDGE_KM;
}

/**
 * The kitchen's delivery to this customer, with `fee` the amount the customer pays for it: the rule the order charges by
 * (splitDeliveryFees), where a Nuray rider's fee is the kitchen's to pay and only a kitchen's own fee is the customer's.
 */
function customerDeliveryQuote(
  seller: SellerDeliveryPolicy & { id: string },
  customerLat: number | null | undefined,
  customerLng: number | null | undefined,
  customerCommunityId: string | null | undefined,
  pricing: PlatformDeliveryPricing
) {
  const result = getDeliveryFeeForSeller(
    seller,
    { latitude: customerLat, longitude: customerLng, communityId: customerCommunityId },
    seller.latitude != null ? Number(seller.latitude) : null,
    seller.longitude != null ? Number(seller.longitude) : null,
    undefined,
    { pricing }
  );
  const { deliveryFee } = splitDeliveryFees([{ sellerId: seller.id, fee: result.fee, pricedByPlatform: result.pricing != null }]);
  return { ...result, fee: deliveryFee };
}

export async function computeCustomerFacingSellerInfo(
  seller: Parameters<typeof isAcceptingOrders>[0] &
    SellerDeliveryPolicy & {
      latitude: unknown;
      longitude: unknown;
      minPrepTimeMinutes: number | null;
      businessType?: string;
    },
  customerLat?: number | null,
  customerLng?: number | null,
  customerCommunityId?: string | null
) {
  const accepting = await isAcceptingOrders(seller);
  if ((customerLat == null || customerLng == null) && !customerCommunityId) {
    return { isAcceptingOrders: accepting.accepting, acceptingReason: accepting.reason, delivery: null };
  }
  const quote = customerDeliveryQuote(blurredPin(seller), customerLat, customerLng, customerCommunityId, await getPlatformDeliveryPricing());
  // A restaurant reaches only customers within 5 km (their location, else their area's centre).
  const tooFar =
    seller.businessType === 'restaurant' &&
    !restaurantReaches({ businessType: seller.businessType, latitude: seller.latitude, longitude: seller.longitude }, await buyerPoint(customerLat, customerLng, customerCommunityId));
  const feeResult = tooFar ? { ...quote, deliverable: false, reason: `Only delivers within ${RESTAURANT_RADIUS_KM} km` } : quote;
  const eta = estimateDeliveryMinutes(seller.minPrepTimeMinutes, feeResult.distanceKm);
  // A community fee is quoted whatever the distance, so a kitchen pinned in the wrong city still quotes one; the trip
  // time from that pin is not real, so none is given.
  const plausibleTrip = feeResult.distanceKm == null || feeResult.distanceKm <= MAX_PLAUSIBLE_TRIP_KM;
  return {
    isAcceptingOrders: accepting.accepting,
    acceptingReason: accepting.reason,
    delivery: {
      deliverable: feeResult.deliverable,
      fee: feeResult.fee,
      distanceKm: feeResult.distanceKm != null ? Math.round(feeResult.distanceKm * 10) / 10 : null,
      reason: feeResult.reason,
      tooFar,
      // A time for a trip the kitchen will not make is worse than none: a buyer in another city was told "3,094 min".
      estimatedMinMinutes: feeResult.deliverable && plausibleTrip ? eta.minMinutes : null,
      estimatedMaxMinutes: feeResult.deliverable && plausibleTrip ? eta.maxMinutes : null,
    },
  };
}

// Common Roman-Urdu food terms mapped to their English equivalents / spelling variants,
// so a search for "murgh" also matches products named "chicken", etc.
const SEARCH_SYNONYMS: Record<string, string[]> = {
  murgh: ['chicken'],
  morgh: ['chicken'],
  moorg: ['chicken'],
  gosht: ['mutton', 'beef', 'meat'],
  bakra: ['mutton', 'goat'],
  machli: ['fish'],
  machhli: ['fish'],
  sabzi: ['vegetable'],
  subzi: ['vegetable'],
  kabab: ['kebab'],
  kebab: ['kabab'],
  shami: ['shaami'],
  shaami: ['shami'],
  handi: ['karahi'],
  karahi: ['handi', 'kadai'],
  keema: ['qeema', 'mince'],
  qeema: ['keema', 'mince'],
  aloo: ['potato'],
  daal: ['dal', 'lentil'],
  dal: ['daal', 'lentil'],
  paratha: ['parantha'],
  parantha: ['paratha'],
  biryani: ['biriyani', 'briyani'],
  biriyani: ['biryani'],
  roti: ['bread', 'chapati'],
  chapati: ['roti'],
  anda: ['egg'],
  dahi: ['yogurt', 'yoghurt'],
  doodh: ['milk'],
};

/** Expand a search string into itself plus any Roman-Urdu/English synonym terms for its words. */
function expandSearchTerms(search: string): string[] {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const terms = new Set<string>([search]);
  for (const word of words) {
    for (const synonym of SEARCH_SYNONYMS[word] ?? []) {
      terms.add(synonym);
    }
  }
  return Array.from(terms);
}

/** Edits to these change what customers are told about the dish, so an approved dish goes back to review. */
const REVIEWED_FIELDS = ['name', 'nameUrdu', 'description', 'descriptionUrdu', 'categoryId', 'productType', 'ingredients', 'allergens', 'heatingInstructions', 'heatingInstructionsUrdu'] as const;
const fileName = (url: string) => decodeURIComponent(url.split('?')[0].split('/').pop() ?? url);

export function contentChanged(existing: Record<string, unknown>, data: Record<string, unknown>, existingImageUrls: string[]): boolean {
  for (const f of REVIEWED_FIELDS) {
    if (data[f] !== undefined && String(data[f] ?? '') !== String(existing[f] ?? '')) return true;
  }
  if (data.dietaryInfo !== undefined && JSON.stringify([...((data.dietaryInfo as string[] | null) ?? [])].sort()) !== JSON.stringify([...((existing.dietaryInfo as string[] | null) ?? [])].sort())) return true;
  if (data.images !== undefined) {
    const next = (data.images as string[]).map(fileName).sort();
    const prev = existingImageUrls.map(fileName).sort();
    if (JSON.stringify(next) !== JSON.stringify(prev)) return true;
  }
  return false;
}

/** Approved reviews and order lines per dish, counted only for these dishes. */
async function productCounts(ids: string[]) {
  const counts = new Map(ids.map((id) => [id, { reviews: 0, orderItems: 0 }]));
  if (ids.length === 0) return counts;
  const [reviews, orderItems] = await Promise.all([
    prisma.review.groupBy({ by: ['productId'], where: { productId: { in: ids }, isApproved: true }, _count: { _all: true } }),
    prisma.orderItem.groupBy({ by: ['productId'], where: { productId: { in: ids } }, _count: { _all: true } }),
  ]);
  for (const r of reviews) {
    const c = r.productId ? counts.get(r.productId) : undefined;
    if (c) c.reviews = r._count._all;
  }
  for (const r of orderItems) {
    const c = r.productId ? counts.get(r.productId) : undefined;
    if (c) c.orderItems = r._count._all;
  }
  return counts;
}

/*
 * Dish views are counted in memory and written in one statement every VIEW_FLUSH_MS. A per-view
 * UPDATE queued behind the stock-decrement row locks of order placement and held a pool
 * connection while it waited; the batch skips rows an order has locked and retries them next time.
 */
const VIEW_FLUSH_MS = 30_000;
const pendingViews = new Map<string, number>();
let viewFlushTimer: NodeJS.Timeout | null = null;

function scheduleViewFlush() {
  if (!viewFlushTimer) viewFlushTimer = setTimeout(() => void flushProductViews(), VIEW_FLUSH_MS).unref();
}

export function recordProductView(productId: string) {
  pendingViews.set(productId, (pendingViews.get(productId) ?? 0) + 1);
  scheduleViewFlush();
}

export async function flushProductViews() {
  if (viewFlushTimer) clearTimeout(viewFlushTimer);
  viewFlushTimer = null;
  if (pendingViews.size === 0) return;
  const batch = [...pendingViews];
  pendingViews.clear();
  const ids = batch.map(([id]) => id);
  let retry: Set<string>;
  try {
    const written = await prisma.$queryRaw<Array<{ id: string }>>`
      WITH v AS (SELECT * FROM unnest(${ids}::text[], ${batch.map(([, n]) => n)}::int[]) AS v(id, n)),
      free AS (SELECT p.id FROM products p JOIN v ON v.id = p.id FOR UPDATE OF p SKIP LOCKED)
      UPDATE products p SET views_count = p.views_count + v.n
      FROM v JOIN free ON free.id = v.id
      WHERE p.id = v.id
      RETURNING p.id`;
    const done = new Set(written.map((r) => r.id));
    const missed = ids.filter((id) => !done.has(id));
    // Only rows that still exist were skipped for a lock; a deleted dish's views are dropped.
    retry = new Set(missed.length === 0 ? [] : (await prisma.product.findMany({ where: { id: { in: missed } }, select: { id: true } })).map((p) => p.id));
  } catch (err) {
    logger.warn({ err, products: ids.length }, 'view counts not recorded, retrying');
    retry = new Set(ids);
  }
  for (const [id, n] of batch) {
    if (retry.has(id)) pendingViews.set(id, (pendingViews.get(id) ?? 0) + n);
  }
  if (pendingViews.size > 0) scheduleViewFlush();
}

export class ProductService {
  /**
   * Get all products with filters and pagination
   */
  async getProducts(filters: {
    page?: number;
    limit?: number;
    categoryId?: string;
    sellerId?: string;
    city?: string;
    area?: string;
    minPrice?: number;
    maxPrice?: number;
    dietary?: string[];
    stockType?: string;
    productType?: string;  // frozen, fresh, ready_to_eat, ready_to_cook
    search?: string;
    sort?: string;
    isActive?: boolean;
    mealCategory?: string;
    openNow?: boolean;
    open247?: boolean;
    deliveryAvailable?: boolean;
    pickupAvailable?: boolean;
    offersAvailable?: boolean;
    freeDelivery?: boolean;
    businessType?: string; // restaurant, home_kitchen, bakery, cafe, cloud_kitchen
    preOrderOnly?: boolean;
    currentlyBusy?: boolean;
    newKitchens?: boolean; // seller registered within the last 30 days
    fastDelivery?: boolean; // estimated max delivery time under FAST_DELIVERY_MAX_MINUTES
    // When present, distance/fee/ETA are computed and attached per product;
    // combined with maxDistanceKm, also filters out sellers beyond that range.
    customerLat?: number;
    customerLng?: number;
    maxDistanceKm?: number;
    communityId?: string;
    /** Only these dishes, in this order (recommendations, "order again"). */
    rankedIds?: string[];
  }) {
    const page = Math.min(Math.max(Math.trunc(filters.page || 1), 1), MAX_PAGE);
    const limit = Math.min(Math.max(Math.trunc(filters.limit || 20), 1), 100);
    const skip = (page - 1) * limit;

    // Build where clause
    const where: Prisma.ProductWhereInput = {};

    if (filters.categoryId) {
      where.categoryId = filters.categoryId;
    }

    if (filters.sellerId) {
      where.sellerId = filters.sellerId;
    }

    if (filters.minPrice || filters.maxPrice) {
      where.price = {};
      if (filters.minPrice) where.price.gte = filters.minPrice;
      if (filters.maxPrice) where.price.lte = filters.maxPrice;
    }

    if (filters.dietary && filters.dietary.length > 0) {
      where.dietaryInfo = {
        hasSome: filters.dietary,
      };
    }

    if (filters.stockType) {
      where.stockType = filters.stockType;
    }

    if (filters.productType) {
      where.productType = filters.productType;
    }

    // Public catalog: only products the seller has switched on (a seller's own hidden
    // products are listed by getSellerProducts, an admin's by admin.service.ts)...
    where.isActive = true;
    // ...that have cleared admin moderation...
    where.approvalStatus = 'approved';
    // ...nor a product from a suspended/inactive seller, or one outside the areas Nuray is live in.
    // ...and only dishes with a photo, from kitchens with a cover photo.
    Object.assign(where, HAS_PHOTO);
    where.seller = { status: 'active', ...IN_LIVE_AREA, ...HAS_COVER_PHOTO };
    // ...and only dishes that are on the menu today (fixed, today's weekday, or today's daily menu).
    where.AND = [...(Array.isArray(where.AND) ? where.AND : where.AND ? [where.AND] : []), onMenuWhere()];

    if (filters.mealCategory) {
      where.seller.mealCategories = { has: filters.mealCategory };
    }
    const requiredDeliveryModes: string[] = [];
    if (filters.deliveryAvailable) requiredDeliveryModes.push('delivery');
    if (filters.pickupAvailable) requiredDeliveryModes.push('pickup');
    if (requiredDeliveryModes.length > 0) {
      // hasEvery (not two separate assignments) so requesting both
      // deliveryAvailable and pickupAvailable together actually requires
      // both, instead of the second filter silently overwriting the first.
      where.seller.deliveryModes = { hasEvery: requiredDeliveryModes };
    }
    if (filters.offersAvailable) {
      const now = new Date();
      where.seller.promotions = { some: { isActive: true, validFrom: { lte: now }, validUntil: { gte: now } } };
    }
    if (filters.open247) {
      where.seller.scheduleMode = '24_7';
    }
    if (filters.businessType) {
      where.seller.businessType = filters.businessType;
    }
    if (filters.preOrderOnly) {
      where.seller.preOrderOnly = true;
    }
    if (filters.currentlyBusy) {
      where.seller.availabilityOverride = 'busy';
    }
    if (filters.newKitchens) {
      where.seller.createdAt = { gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) };
    }

    // Search: matching dishes ranked by relevance (typos tolerated, see ranking.service.ts).
    // Without another sort chosen, results come in that order.
    let rankedIds = filters.rankedIds;
    if (filters.search) {
      const matches = await searchRankedProductIds(expandSearchTerms(filters.search));
      if (filters.sort) where.id = { in: matches };
      else rankedIds = rankedIds ? matches.filter((id) => rankedIds!.includes(id)) : matches;
    }
    if (rankedIds) where.id = { in: rankedIds };

    const targetCommunity = filters.communityId
      ? await prisma.community.findFirst({
          where: { OR: [{ id: filters.communityId }, { slug: filters.communityId }] },
          select: { id: true, neighborCommunityIds: true, centerLatitude: true, centerLongitude: true, radiusKm: true },
        })
      : null;
    // A saved address in another area says nothing about delivering to the area chosen (a Karachi home while browsing
    // Lahore): distances and fees are then worked out for the area itself.
    if (targetCommunity && filters.customerLat != null && filters.customerLng != null && !inArea(filters.customerLat, filters.customerLng, targetCommunity)) {
      filters = { ...filters, customerLat: undefined, customerLng: undefined };
    }
    const hasCustomerLocation = filters.customerLat != null && filters.customerLng != null;
    // Restaurants only for a customer within 5 km of them (their address or location, else the chosen area's centre).
    where.seller.AND = [
      await restaurantsNearWhere(
        hasCustomerLocation
          ? { lat: filters.customerLat!, lng: filters.customerLng! }
          : targetCommunity ? { lat: Number(targetCommunity.centerLatitude), lng: Number(targetCommunity.centerLongitude) } : null,
      ),
    ];

    // "Open now", "within X km", "fast delivery" and free delivery to the customer depend on opening hours, distance,
    // the delivery-time estimate and the delivery fee, which are worked out in code. They are worked out over the
    // matching sellers (far fewer than their products), and the product query keeps only
    // the sellers that pass, so filtering, counting and paging all stay in the database.
    const freeDeliveryHere = !!filters.freeDelivery && (!!targetCommunity || hasCustomerLocation);
    if (filters.freeDelivery && !freeDeliveryHere) {
      // Without the customer's area or address: kitchens whose delivery costs the customer nothing somewhere. A Nuray
      // rider's fee is always the kitchen's (splitDeliveryFees); a kitchen delivering itself has to waive its own fee.
      where.seller.OR = [
        { deliveryProvider: { not: 'self' } },
        { freeDeliveryRadiusKm: { not: null } },
        { deliveryFeeType: 'fixed', deliveryFeeFixed: 0 },
        { AND: [{ freeDeliveryAreas: { not: Prisma.AnyNull } }, { NOT: { freeDeliveryAreas: { equals: [] } } }] },
      ];
    }
    if (targetCommunity || filters.openNow || filters.fastDelivery || freeDeliveryHere || (filters.maxDistanceKm != null && hasCustomerLocation)) {
      where.sellerId = {
        in: await sellersPassingComputedFilters(
          { ...where.seller, ...(filters.sellerId ? { id: filters.sellerId } : {}) },
          {
            openNow: !!filters.openNow,
            fastDelivery: !!filters.fastDelivery,
            maxDistanceKm: hasCustomerLocation ? filters.maxDistanceKm : undefined,
            customerLat: filters.customerLat,
            customerLng: filters.customerLng,
            freeDelivery: freeDeliveryHere,
            deliversHere: !!targetCommunity,
            customerCommunityId: targetCommunity?.id,
          }
        ),
      };
    }

    // Order. Every ordering ends with the id so pages never overlap or skip rows that tie.
    const sort = filters.sort;
    // "Popular" is what's ordered now (trend score: recent orders, fading over days; see
    // utils/ranking.ts), then all-time orders. Ratings use the review-count-aware score, so one
    // 5-star review doesn't beat two hundred 4.8s.
    const orderBy: Prisma.ProductOrderByWithRelationInput[] =
      sort === 'popular' || sort === 'trending'
        ? [{ trendScore: 'desc' }, { totalOrders: 'desc' }, { ratingScore: 'desc' }, { id: 'asc' }]
        : sort === 'price_low'
        ? [{ price: 'asc' }, { id: 'asc' }]
        : sort === 'price_high'
        ? [{ price: 'desc' }, { id: 'asc' }]
        : sort === 'rating'
        ? [{ ratingScore: 'desc' }, { totalReviews: 'desc' }, { id: 'asc' }]
        : sort === 'newest' || !targetCommunity
        ? [{ createdAt: 'desc' }, { id: 'asc' }]
        : // Default order within a community: best rated first.
          [{ ratingScore: 'desc' }, { trendScore: 'desc' }, { createdAt: 'desc' }, { id: 'asc' }];

    const productInclude = {
      category: {
        select: {
          id: true,
          name: true,
          nameUrdu: true,
          slug: true,
        },
      },
      seller: {
        select: {
          businessName: true,
          businessNameUrdu: true,
          businessType: true,
          ratingAverage: true,
          isVerified: true,
          mealCategories: true,
          createdAt: true,
          ...SELLER_AVAILABILITY_SELECT,
          ...SELLER_ORDERING_SELECT,
        },
      },
      images: {
        where: { isPrimary: true },
        take: 1,
        select: {
          imageUrl: true,
        },
      },
    } as const satisfies Prisma.ProductInclude;

    // With a community chosen and the default or "popular" order, the buyer's own community
    // comes first, then its neighbours, then everywhere else. Each tier is its own query,
    // counted and paged by the database: the page is cut from the tiers in order.
    const tiers: Prisma.ProductWhereInput[] = [];
    if (!rankedIds && targetCommunity && (!sort || sort === 'popular')) {
      const neighbourIds = targetCommunity.neighborCommunityIds.filter((id) => id !== targetCommunity.id);
      tiers.push({ AND: [where, { seller: { communityId: targetCommunity.id } }] });
      if (neighbourIds.length > 0) tiers.push({ AND: [where, { seller: { communityId: { in: neighbourIds } } }] });
      tiers.push({
        AND: [
          where,
          {
            seller: {
              OR: [{ communityId: null }, { communityId: { notIn: [targetCommunity.id, ...neighbourIds] } }],
            },
          },
        ],
      });
    } else {
      tiers.push(where);
    }

    let total: number;
    let products: Array<Prisma.ProductGetPayload<{ include: typeof productInclude }>>;
    if (rankedIds) {
      // A given order: find which of the ranked dishes pass the filters, page through them in
      // rank order, and load just that page.
      const position = new Map(rankedIds.map((id, i) => [id, i]));
      const passing = (await prisma.product.findMany({ where, select: { id: true } }))
        .map((p) => p.id)
        .sort((a, b) => position.get(a)! - position.get(b)!);
      total = passing.length;
      const pageIds = passing.slice(skip, skip + limit);
      const rows = await prisma.product.findMany({ where: { id: { in: pageIds } }, include: productInclude });
      const byId = new Map(rows.map((r) => [r.id, r]));
      products = pageIds.map((id) => byId.get(id)!).filter(Boolean);
    } else {
      // Cached briefly, keyed by the whole filter: a count of public dishes says nothing beyond the filter itself.
      // A stale count can shift a tier boundary by a dish for a few seconds; the rows themselves are always live.
      const counts = await Promise.all(
        tiers.map((tierWhere) => cachedCatalogRead(catalogKey('count', tierWhere), () => prisma.product.count({ where: tierWhere })))
      );
      total = counts.reduce((sum, n) => sum + n, 0);
      const slices: Array<{ where: Prisma.ProductWhereInput; skip: number; take: number }> = [];
      let offset = skip;
      let remaining = limit;
      tiers.forEach((tierWhere, i) => {
        if (remaining <= 0) return;
        if (offset >= counts[i]) {
          offset -= counts[i];
          return;
        }
        const take = Math.min(remaining, counts[i] - offset);
        slices.push({ where: tierWhere, skip: offset, take });
        remaining -= take;
        offset = 0;
      });
      products = (
        await Promise.all(
          slices.map((slice) =>
            prisma.product.findMany({ where: slice.where, orderBy, include: productInclude, skip: slice.skip, take: slice.take })
          )
        )
      ).flat();
    }

    // Compute accepting-orders/delivery-fee/distance/ETA once per UNIQUE seller
    // in this page of results, not once per product, to avoid redundant work
    // (and the DB query isAcceptingOrders makes) when several products share a seller.
    const sellerInfoById = new Map<string, Awaited<ReturnType<typeof computeCustomerFacingSellerInfo>>>();
    const uniqueSellers = Array.from(
      new Map(products.map((p) => [p.seller.id, p.seller])).values()
    );
    await Promise.all(
      uniqueSellers.map(async (seller) => {
        const info = await computeCustomerFacingSellerInfo(seller, filters.customerLat, filters.customerLng, targetCommunity?.id);
        sellerInfoById.set(seller.id, info);
      })
    );

    // Format products
    const baseUrl = process.env.BASE_URL || 'http://localhost:3001';
    const formattedProducts = products.map((product) => {
      const imageUrl = product.images[0]?.imageUrl || null;
      const seller = product.seller;
      const sellerInfo = sellerInfoById.get(seller.id)!;
      const sellerCommunity = seller.community || (seller.primaryCommunityName ? { name: seller.primaryCommunityName } : null);

      let communityBadge = 'Community Seller';
      let isSameCommunity = false;
      let isCrossCommunity = false;

      if (targetCommunity) {
        if (seller.communityId === targetCommunity.id) {
          communityBadge = 'Same Community';
          isSameCommunity = true;
        } else if (seller.communityId && targetCommunity.neighborCommunityIds.includes(seller.communityId)) {
          communityBadge = 'Nearby Community';
          isCrossCommunity = true;
        } else {
          communityBadge = 'Cross-Community';
          isCrossCommunity = true;
        }
      }

      return {
        id: product.id,
        name: product.name,
        nameUrdu: product.nameUrdu,
        slug: product.slug,
        price: Number(product.price),
        originalPrice: product.originalPrice ? Number(product.originalPrice) : null,
        unit: product.unit,
        unitUrdu: product.unitUrdu,
        ratingAverage: Number(product.ratingAverage),
        totalReviews: product.totalReviews,
        trendScore: Math.round(product.trendScore * 100) / 100,
        primaryImage: imageUrl ? (imageUrl.startsWith('http') ? imageUrl : `${baseUrl}${imageUrl}`) : null,
        category: product.category,
        community: sellerCommunity,
        communityBadge,
        isSameCommunity,
        isCrossCommunity,
        seller: {
          ...publicSellerCard(product.seller),
          availability: availabilityOf(product.seller),
          community: sellerCommunity,
          isAcceptingOrders: sellerInfo.isAcceptingOrders,
          acceptingOrdersReason: sellerInfo.acceptingReason,
        },
        delivery: sellerInfo.delivery,
        estimatedDeliveryMinMinutes: sellerInfo.delivery?.estimatedMinMinutes ?? null,
        estimatedDeliveryMaxMinutes: sellerInfo.delivery?.estimatedMaxMinutes ?? null,
        minOrderAmountForDelivery: product.seller.minOrderAmountForDelivery != null
          ? Number(product.seller.minOrderAmountForDelivery)
          : null,
        stockQuantity: product.stockQuantity,
        stockType: product.stockType,
        productType: product.productType,
        shelfLifeHours: product.shelfLifeHours,
        preparationTime: product.preparationTime,
        isActive: product.isActive,
        createdAt: product.createdAt,
      };
    });

    return {
      products: formattedProducts,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Get product by ID or slug. Public visitors only ever see approved
   * products from active sellers; the product's own seller can always see
   * it regardless of moderation state (so they can view/edit a pending or
   * rejected listing on their own dashboard).
   */
  async getProductByIdentifier(
    identifier: string,
    requestingUserId?: string,
    customerLat?: number,
    customerLng?: number,
    customerCommunityIdOrSlug?: string
  ) {
    // The listing page accepts an id or a slug; the delivery check below compares ids.
    let customerCommunityId: string | undefined;
    if (customerCommunityIdOrSlug) {
      const c = await prisma.community.findFirst({
        where: { OR: [{ id: customerCommunityIdOrSlug }, { slug: customerCommunityIdOrSlug }] },
        select: { id: true },
      });
      customerCommunityId = c?.id;
    }
    const product = await prisma.product.findFirst({
      where: {
        OR: [{ id: identifier }, { slug: identifier }],
      },
      include: {
        category: true,
        seller: {
          include: {
            community: { select: { id: true, name: true, slug: true, crossCommunityEnabled: true, isActive: true } },
            communityDeliveries: SELLER_COMMUNITY_DELIVERY_SELECT.communityDeliveries,
          },
        },
        images: {
          orderBy: {
            sortOrder: 'asc',
          },
        },
        tags: true,
        variants: {
          where: { isActive: true },
          orderBy: { sortOrder: 'asc' },
        },
      },
    });

    const isOwner = requestingUserId != null && product?.seller.userId === requestingUserId;
    // A dish with no photo, or from a kitchen with no cover photo, is hidden until one is added (its kitchen still sees it).
    const isPubliclyVisible =
      product?.approvalStatus === 'approved' &&
      product?.seller.status === 'active' &&
      product.seller.community?.isActive !== false &&
      product.images.length > 0 &&
      !!product.seller.coverImageUrl;

    if (!product || (!isPubliclyVisible && !isOwner)) {
      throw new AppError('Product not found', 404, 'PRODUCT_NOT_FOUND');
    }

    // Count the view without holding the response or rewriting the row (updated_at stays
    // what the kitchen last changed); a kitchen looking at its own dish is not a view.
    if (!isOwner) recordProductView(product.id);

    // Format images with full URLs
    const baseUrl = process.env.BASE_URL || 'http://localhost:3001';
    // Scoped by product: Prisma's relation _count aggregates the whole child table before joining.
    const [sellerInfo, reviewCount, orderItemCount] = await Promise.all([
      computeCustomerFacingSellerInfo(product.seller, customerLat, customerLng, customerCommunityId),
      prisma.review.count({ where: { productId: product.id, isApproved: true } }),
      prisma.orderItem.count({ where: { productId: product.id } }),
    ]);

    // This endpoint is public. `product.seller` is the full Seller row (bank and
    // wallet numbers, commission rate, home coordinates, the seller's phone), so
    // expose only an explicit public subset, and the product's cost price only
    // to its owner.
    const { seller: fullSeller, costPrice: rawCostPrice, ...productFields } = product;
    const availableToday = isOnMenu(product);
    const menuLabel = menuNote(product);
    const publicSeller = {
      id: fullSeller.id,
      businessName: fullSeller.businessName,
      businessNameUrdu: fullSeller.businessNameUrdu,
      description: fullSeller.description,
      coverImageUrl: fullSeller.coverImageUrl,
      ratingAverage: fullSeller.ratingAverage,
      totalReviews: fullSeller.totalReviews,
      isVerified: fullSeller.isVerified,
      businessType: fullSeller.businessType,
      mealCategories: fullSeller.mealCategories,
      status: fullSeller.status,
      deliveryModes: fullSeller.deliveryModes,
      freeDeliveryThreshold: fullSeller.freeDeliveryThreshold,
      minOrderAmountForDelivery: fullSeller.minOrderAmountForDelivery,
      communityId: fullSeller.communityId,
      allowCrossCommunity: fullSeller.allowCrossCommunity,
      primaryCommunityName: fullSeller.primaryCommunityName,
      community: fullSeller.community,
      scheduleMode: fullSeller.scheduleMode,
      operatingHours: fullSeller.operatingHours,
      availabilityOverride: fullSeller.availabilityOverride,
      availabilityOverrideUntil: fullSeller.availabilityOverrideUntil,
      availabilityNote: fullSeller.availabilityNote,
      orderCutoffTime: fullSeller.orderCutoffTime,
      maxDailyOrders: fullSeller.maxDailyOrders,
      preOrderOnly: fullSeller.preOrderOnly,
      minPrepTimeMinutes: fullSeller.minPrepTimeMinutes,
    };

    return {
      ...productFields,
      _count: { reviews: reviewCount, orderItems: orderItemCount },
      // Whether the dish can be ordered today, and when it is on the menu (for the page to say so).
      availableToday,
      menuLabel,
      price: Number(product.price),
      originalPrice: product.originalPrice ? Number(product.originalPrice) : null,
      ...(isOwner ? { costPrice: rawCostPrice ? Number(rawCostPrice) : null } : {}),
      ratingAverage: Number(product.ratingAverage),
      seller: {
        ...attachAvailability(publicSeller),
        isAcceptingOrders: sellerInfo.isAcceptingOrders,
        acceptingOrdersReason: sellerInfo.acceptingReason,
      },
      delivery: sellerInfo.delivery,
      estimatedDeliveryMinMinutes: sellerInfo.delivery?.estimatedMinMinutes ?? null,
      estimatedDeliveryMaxMinutes: sellerInfo.delivery?.estimatedMaxMinutes ?? null,
      minOrderAmountForDelivery: product.seller.minOrderAmountForDelivery != null
        ? Number(product.seller.minOrderAmountForDelivery)
        : null,
      images: product.images.map((img) => ({
        ...img,
        imageUrl: img.imageUrl.startsWith('http') ? img.imageUrl : `${baseUrl}${img.imageUrl}`,
      })),
      variants: product.variants.map((v) => ({
        id: v.id,
        name: v.name,
        nameUrdu: v.nameUrdu,
        price: Number(v.price),
        originalPrice: v.originalPrice ? Number(v.originalPrice) : null,
        stockQuantity: v.stockQuantity,
        isDefault: v.isDefault,
      })),
    };
  }

  /**
   * Create product (seller only)
   */
  async createProduct(sellerId: string, data: {
    name: string;
    nameUrdu?: string;
    description?: string;
    descriptionUrdu?: string;
    categoryId?: string;
    price: number;
    originalPrice?: number;
    costPrice?: number;  // Seller's cost to make/buy the product
    unit: string;
    unitUrdu?: string;
    weightGrams?: number;
    ingredients?: string;
    allergens?: string;
    dietaryInfo?: string[];
    storageDays?: number;
    heatingInstructions?: string;
    heatingInstructionsUrdu?: string;
    minOrderQuantity?: number;
    maxOrderQuantity?: number;
    stockQuantity: number;
    stockType: string;
    productType?: string;  // frozen, fresh, ready_to_eat, ready_to_cook
    shelfLifeHours?: number;  // For fresh items
    preparationTime?: number;  // Minutes for made-to-order items
    images?: string[];
    tags?: string[];
    menuType?: string;
    availableDays?: number[];
    menuDate?: string | null;
  }) {
    // Verify seller exists
    const seller = await prisma.seller.findUnique({
      where: { userId: sellerId },
    });

    if (!seller) {
      throw new AppError('Seller not found', 404, 'SELLER_NOT_FOUND');
    }

    // Generate a slug that is unique across the whole catalog. Another seller may
    // legitimately sell "Biryani" too, so a clash with someone else's product gets a
    // suffix; only a duplicate within the seller's own products is an error.
    if (data.images?.length) await this.assertImageUrlsAllowed(data.images, sellerId, seller.id);

    // Create product - awaits admin moderation before it appears on the public catalog
    const createRow = (slug: string) => prisma.product.create({
      data: {
        sellerId: seller.id,
        name: data.name,
        nameUrdu: data.nameUrdu,
        slug,
        description: data.description,
        descriptionUrdu: data.descriptionUrdu,
        categoryId: data.categoryId,
        price: data.price,
        originalPrice: data.originalPrice,
        costPrice: data.costPrice,  // Seller's cost for profit tracking
        unit: data.unit,
        unitUrdu: data.unitUrdu,
        weightGrams: data.weightGrams,
        ingredients: data.ingredients,
        allergens: data.allergens,
        dietaryInfo: data.dietaryInfo || [],
        storageDays: data.storageDays || 30,
        heatingInstructions: data.heatingInstructions,
        heatingInstructionsUrdu: data.heatingInstructionsUrdu,
        minOrderQuantity: data.minOrderQuantity || 1,
        maxOrderQuantity: data.maxOrderQuantity,
        stockQuantity: data.stockQuantity,
        stockType: data.stockType,
        productType: data.productType || 'frozen',  // Default to frozen for backward compatibility
        shelfLifeHours: data.shelfLifeHours,  // For fresh items
        preparationTime: data.preparationTime,  // For made-to-order items
        ...normalizeMenuInput({ menuType: data.menuType, availableDays: data.availableDays, menuDate: data.menuDate }),
        approvalStatus: 'pending', // Awaits admin moderation
        isActive: false, // Not visible to customers until approved
        images: data.images
          ? {
              create: data.images.map((url, index) => ({
                imageUrl: url,
                isPrimary: index === 0,
                sortOrder: index,
              })),
            }
          : undefined,
        tags: data.tags
          ? {
              create: data.tags.map((tag) => ({ tag })),
            }
          : undefined,
      },
      include: {
        category: true,
        images: true,
        tags: true,
      },
    });

    // The slug check and the insert aren't atomic: two requests for the same name can
    // pick the same slug, and the unique index then rejects one — which just draws again.
    for (let attempt = 1; ; attempt++) {
      const slug = await this.uniqueSlug(data.name, seller.id);
      try {
        const created = await createRow(slug);
        notifyApprovers({ text: notificationText('approval.newDish', { name: created.name }), actionUrl: '/admin/products', dedupeKey: `product-new:${created.id}` });
        return created;
      } catch (err) {
        const target = String(thrown(err).meta?.target ?? '');
        if (thrown(err).code !== 'P2002' || !/slug/i.test(target) || attempt >= 5) throw err;
      }
    }
  }

  /**
   * Update product (seller only)
   */
  async updateProduct(productId: string, sellerId: string, data: UpdateProductInput) {
    // Verify product belongs to seller
    const product = await prisma.product.findFirst({
      where: {
        id: productId,
        seller: {
          userId: sellerId,
        },
      },
    });

    if (!product) {
      throw new AppError('Product not found or access denied', 404, 'PRODUCT_NOT_FOUND');
    }

    // A kitchen may hide a dish at any time, but only the administrator's approval makes one visible: turning on a dish that is not
    // approved is refused (it would otherwise be a way around the review). Sending "on" for a dish that is already on, as the edit
    // form does with every save, changes nothing.
    if (data.isActive === true && !product.isActive && product.approvalStatus !== 'approved') {
      throw new AppError('This dish has to be approved before it can be shown to customers', 409, 'PRODUCT_NOT_APPROVED');
    }

    // An approved (or rejected) dish whose content changed goes back to review; the kitchen's price, stock
    // and menu changes do not need one.
    const existingImages = data.images !== undefined ? await prisma.productImage.findMany({ where: { productId }, select: { imageUrl: true } }) : [];
    const needsReview =
      (product.approvalStatus === 'approved' || product.approvalStatus === 'rejected') &&
      contentChanged(product, data, existingImages.map((i) => i.imageUrl));

    // If name changed, update slug
    let slug = product.slug;
    if (data.name && data.name !== product.name) {
      slug = await this.uniqueSlug(data.name, product.sellerId, productId);
    }

    // Handle image updates
    if (data.images !== undefined) {
      if (data.images?.length) await this.assertImageUrlsAllowed(data.images, sellerId, product.sellerId);
      // Delete existing images
      await prisma.productImage.deleteMany({
        where: { productId },
      });
      
      // Create new images if provided
      if (data.images && data.images.length > 0) {
        await prisma.productImage.createMany({
          data: data.images.map((url: string, index: number) => ({
            productId,
            imageUrl: url,
            isPrimary: index === 0,
            sortOrder: index,
          })),
        });
      }
      
    }

    // Menu type, days and date are checked together and saved as columns.
    // Images (handled above) and tags are rows of their own, not columns.
    const { menuType, availableDays, menuDate, tags, images, ...rest } = data;
    const menu = menuType !== undefined || availableDays !== undefined || menuDate !== undefined ? normalizeMenuInput({ menuType, availableDays, menuDate }, product) : {};

    // Update product - no re-approval needed
    const changes: Prisma.ProductUncheckedUpdateInput = {
        ...rest,
        // An edit that sends tags replaces them (they were passed through as a column, which Prisma refused: a 500).
        ...(tags !== undefined ? { tags: { deleteMany: {}, create: tags.map((tag) => ({ tag })) } } : {}),
        ...menu,
        ...(needsReview ? { approvalStatus: 'pending', rejectionReason: null } : {}),
        slug,
        // Keep current approval status and active state
        // Unless explicitly changed via isActive field
    };
    const updatedProduct = await prisma.product.update({
      where: { id: productId },
      data: changes,
      include: {
        category: true,
        images: true,
        tags: true,
      },
    });
    await invalidateCatalogCache();

    if (needsReview) {
      notifyApprovers({ text: notificationText('approval.dishChanged', { name: updatedProduct.name }), actionUrl: '/admin/products', dedupeKey: `product-review:${productId}:${Date.now()}` });
      void notifySeller(product.sellerId, { text: notificationText('dish.underReview', { name: updatedProduct.name }), actionUrl: '/sellers/products' });
    }
    return updatedProduct;
  }

  /**
   * Delete product (seller only)
   */
  async deleteProduct(productId: string, sellerId: string) {
    // Verify product belongs to seller
    const product = await prisma.product.findFirst({
      where: {
        id: productId,
        seller: {
          userId: sellerId,
        },
      },
    });

    if (!product) {
      throw new AppError('Product not found or access denied', 404, 'PRODUCT_NOT_FOUND');
    }

    await prisma.product.delete({
      where: { id: productId },
    });
    await invalidateCatalogCache();

    return { message: 'Product deleted successfully' };
  }

  /**
   * Get seller's products
   */
  async getSellerProducts(sellerId: string, filters: {
    page?: number;
    limit?: number;
    isActive?: boolean;
    approvalStatus?: string;
  }) {
    const { page, limit, skip } = pageArgs(filters.page, filters.limit);

    const seller = await prisma.seller.findUnique({
      where: { userId: sellerId },
    });

    if (!seller) {
      throw new AppError('Seller not found', 404, 'SELLER_NOT_FOUND');
    }

    const where: Prisma.ProductWhereInput = {
      sellerId: seller.id,
    };

    if (filters.isActive !== undefined) {
      where.isActive = filters.isActive;
    }

    if (filters.approvalStatus) {
      where.approvalStatus = filters.approvalStatus;
    }

    const [products, total] = await Promise.all([
      prisma.product.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          category: true,
          images: true,
        },
      }),
      prisma.product.count({ where }),
    ]);
    const counts = await productCounts(products.map((p) => p.id));

    // Format products with full image URLs
    const baseUrl = process.env.BASE_URL || 'http://localhost:3001';
    const formattedProducts = products.map((product) => ({
      ...product,
      _count: counts.get(product.id) ?? { reviews: 0, orderItems: 0 },
      price: Number(product.price),
      originalPrice: product.originalPrice ? Number(product.originalPrice) : null,
      images: product.images.map((img) => ({
        ...img,
        imageUrl: img.imageUrl.startsWith('http') ? img.imageUrl : `${baseUrl}${img.imageUrl}`,
      })),
    }));

    return {
      products: formattedProducts,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Product image links must be ones the seller may attach. A link into our own /uploads is only
   * accepted if the seller uploaded that file (named "<theirUserId>_...") or it is already attached
   * to one of THEIR products (legacy files predate owner-named uploads). Otherwise a seller could
   * attach another seller's image path to their own product — the public product page shows the
   * filename — and then use the "delete my own product image" endpoint to unlink the victim's file.
   * Links to other sites are fine (nothing local can be deleted through them).
   */
  private async assertImageUrlsAllowed(urls: string[], userId: string, sellerId: string) {
    // Product photos must be uploaded through the app (resized, stored, moderated with the
    // product): hot-linked external images could change after approval or track viewers.
    const local: string[] = [];
    for (const url of urls) {
      let value = url;
      // Older clients sent absolute links to legacy uploads; keep accepting those as paths.
      if (/^https?:\/\//i.test(url) && !isStoredFile(url, { public: 'products' })) {
        try {
          value = new URL(url).pathname;
        } catch {
          throw new AppError('Invalid image link', 400, 'INVALID_IMAGE_URL');
        }
      }
      if (!isStoredFile(value, { public: 'products' })) {
        throw new AppError('Please upload product photos through the app', 400, 'INVALID_IMAGE_URL');
      }
      local.push(value);
    }
    if (local.length === 0) return;

    const foreign = local.filter((p) => !isUploadedBy(p, userId));
    if (foreign.length === 0) return;
    const mine = await prisma.productImage.findMany({
      where: { product: { sellerId }, OR: foreign.flatMap((p) => [{ imageUrl: p }, { imageUrl: { endsWith: p } }]) },
      select: { imageUrl: true },
    });
    const owned = new Set(mine.flatMap((m) => foreign.filter((p) => m.imageUrl === p || m.imageUrl.endsWith(p))));
    if (foreign.some((p) => !owned.has(p))) {
      throw new AppError('You can only use images you uploaded', 403, 'IMAGE_NOT_OWNED');
    }
  }

  /**
   * A slug no other product uses. Throws PRODUCT_EXISTS only when the same seller
   * already has a product with this name; a clash with another seller's product (or a
   * name with no URL-safe characters, e.g. Urdu-only) gets a short random suffix.
   */
  private async uniqueSlug(name: string, sellerId: string, excludeProductId?: string): Promise<string> {
    const base = this.generateSlug(name) || 'product';
    for (let attempt = 0; attempt < 6; attempt++) {
      const candidate = attempt === 0 && this.generateSlug(name) ? base : `${base}-${Math.random().toString(36).slice(2, 7)}`;
      const clash = await prisma.product.findFirst({
        where: { slug: candidate, ...(excludeProductId ? { id: { not: excludeProductId } } : {}) },
        select: { sellerId: true },
      });
      if (!clash) return candidate;
      if (clash.sellerId === sellerId && attempt === 0) {
        throw new AppError('Product with this name already exists', 409, 'PRODUCT_EXISTS');
      }
    }
    throw new AppError('Could not generate a unique product URL; try a different name', 409, 'PRODUCT_EXISTS');
  }

  /**
   * Generate URL-friendly slug
   */
  private generateSlug(name: string): string {
    return name
      .toLowerCase()
      .trim()
      .replace(/[^\w\s-]/g, '')
      .replace(/[\s_-]+/g, '-')
      .replace(/^-+|-+$/g, '');
  }
}

export default new ProductService();

