import prisma from '../config/database';
import { getPlatformDeliveryPricing } from './delivery-pricing.service';
import { AppError } from '../middleware/errorHandler';
import { OUTSIDE_AREAS_MESSAGE, getDeliveryFeeForSeller } from '../utils/deliveryFee';
import { splitDeliveryFees } from '../utils/orderPricing';
import { isOnMenu } from '../utils/menu';
import { assertInLiveArea } from '../utils/liveArea';
import { SELLER_COMMUNITY_DELIVERY_SELECT } from '../utils/sellerDeliverySelect';
import { communityService } from './community.service';
import promotionService from './promotion.service';
import { MAX_PLAUSIBLE_TRIP_KM, estimateDeliveryMinutes } from './product.service';
import { sellableBatchWhere } from '../utils/hubStock';
import { thrown } from '../utils/thrown';

// What a cart line says about its dish. The whole row also holds the kitchen's cost price, moderation notes and ranking
// scores, which are not the customer's to see.
const CART_PRODUCT_FIELDS = {
  id: true,
  name: true,
  nameUrdu: true,
  slug: true,
  price: true,
  images: { where: { isPrimary: true }, take: 1 },
} as const;

const offersPickup = (modes: string[] | null | undefined) => (modes ?? []).includes('pickup');

export class CartService {
  /**
   * Get or create cart for user
   */
  private async getOrCreateCart(userId: string) {
    let cart = await prisma.cart.findUnique({
      where: { userId },
    });

    if (!cart) {
      try {
        cart = await prisma.cart.create({
          data: {
            userId,
          },
        });
      } catch (err) {
        // A user's first two requests can race to create the cart (userId is unique):
        // the loser just uses the winner's row.
        if (thrown(err).code !== 'P2002') throw err;
        cart = await prisma.cart.findUniqueOrThrow({ where: { userId } });
      }
    }

    return cart;
  }

  /**
   * Get cart with items
   */
  async getCart(userId: string) {
    const cart = await this.getOrCreateCart(userId);

    const items = await prisma.cartItem.findMany({
      where: { cartId: cart.id },
      include: {
        product: {
          include: {
            images: {
              orderBy: { sortOrder: 'asc' },
              take: 1,
            },
            seller: {
              select: {
                id: true,
                businessName: true,
                businessNameUrdu: true,
                isVerified: true,
                ratingAverage: true,
              },
            },
          },
        },
        variant: true,
        seller: {
          select: {
            id: true,
            businessName: true,
            businessNameUrdu: true,
            isVerified: true,
            communityId: true,
            primaryCommunityName: true,
            bankAccountNumber: true,
            jazzcashNumber: true,
            easypaisaNumber: true,
            deliveryModes: true,
            pickupAddress: true,
            pickupLandmark: true,
            preOrderOnly: true,
            advanceBookingMinDays: true,
            advanceBookingMaxDays: true,
            status: true,
            community: {
              select: {
                id: true,
                name: true,
                slug: true,
                isActive: true,
              },
            },
          },
        },
        hub: {
          select: {
            id: true,
            name: true,
            area: true,
          },
        },
      },
    });

    // Calculate summary
    let subtotal = 0;
    const sellers = new Set<string>();
    let totalItems = 0;

    items.forEach((item) => {
      const price = Number(item.priceSnapshot);
      subtotal += price * item.quantity;
      sellers.add(item.sellerId);
      totalItems += item.quantity;
    });

    const baseUrl = process.env.BASE_URL || 'http://localhost:3001';
    return {
      items: items.map((item) => {
        const rawImage = item.product.images[0]?.imageUrl || null;
        const image = rawImage
          ? rawImage.startsWith('http')
            ? rawImage
            : `${baseUrl}${rawImage}`
          : null;
        return {
        id: item.id,
        product: {
          id: item.product.id,
          name: item.product.name,
          nameUrdu: item.product.nameUrdu,
          slug: item.product.slug,
          price: Number(item.product.price),
          image,
          allergens: item.product.allergens,
          dietaryInfo: item.product.dietaryInfo,
        },
        variant: item.variant
          ? { id: item.variant.id, name: item.variant.name, price: Number(item.variant.price) }
          : null,
        seller: {
          id: item.seller.id,
          businessName: item.seller.businessName,
          businessNameUrdu: item.seller.businessNameUrdu,
          isVerified: item.seller.isVerified,
        },
        quantity: item.quantity,
        stockType: item.stockType,
        hub: item.hub
          ? {
              id: item.hub.id,
              name: item.hub.name,
              area: item.hub.area,
            }
          : null,
        subtotal: Number(item.priceSnapshot) * item.quantity,
        priceSnapshot: Number(item.priceSnapshot),
      };
      }),
      // What the tray holds at the kitchens' prices. Delivery, discounts and tax are worked out where they are known:
      // GET /cart/delivery-estimate for the fee, and at checkout for the rest.
      summary: {
        subtotal,
        totalItems,
        totalSellers: sellers.size,
      },
      activeSeller: items[0]
        ? {
            id: items[0].seller.id,
            businessName: items[0].seller.businessName,
            businessNameUrdu: items[0].seller.businessNameUrdu,
            // Which transfers the kitchen can take. The account numbers themselves are shown on the order, once the
            // kitchen has accepted it (order-payment.service.ts), never to someone who only filled a tray.
            transferMethods: [
              items[0].seller.bankAccountNumber?.trim() ? 'bank' : null,
              items[0].seller.jazzcashNumber?.trim() ? 'jazzcash' : null,
              items[0].seller.easypaisaNumber?.trim() ? 'easypaisa' : null,
            ].filter((m): m is string => m !== null),
            deliveryModes: items[0].seller.deliveryModes,
            // A home kitchen's street address: only once it says customers may collect from it.
            pickupAddress: offersPickup(items[0].seller.deliveryModes) ? items[0].seller.pickupAddress : null,
            pickupLandmark: offersPickup(items[0].seller.deliveryModes) ? items[0].seller.pickupLandmark : null,
            preOrderOnly: items[0].seller.preOrderOnly,
            advanceBookingMinDays: items[0].seller.advanceBookingMinDays,
            advanceBookingMaxDays: items[0].seller.advanceBookingMaxDays,
            community: items[0].seller.community || (items[0].seller.primaryCommunityName ? { name: items[0].seller.primaryCommunityName } : null),
            // Why the kitchen can't take this order now, so the tray can say so before checkout (order placement refuses it too).
            unavailableReason:
              items[0].seller.status !== 'active'
                ? 'suspended'
                : items[0].seller.community?.isActive === false
                  ? 'outside_area'
                  : null,
          }
        : null,
    };
  }

  /**
   * Get delivery fee estimate for the current cart when delivered to the given address.
   * Fee is the sum of each seller's delivery fee (seller-controlled: free in their areas, fixed or distance-based outside).
   */
  async getDeliveryFeeEstimate(userId: string, addressId: string) {
    const cart = await this.getOrCreateCart(userId);
    const items = await prisma.cartItem.findMany({
      where: { cartId: cart.id },
      include: {
        product: { select: { price: true } },
        variant: { select: { price: true } },
        seller: {
          select: {
            id: true,
            businessName: true,
            freeDeliveryAreas: true,
            freeDeliveryRadiusKm: true,
            latitude: true,
            longitude: true,
            deliveryFeeType: true,
            deliveryFeeFixed: true,
            deliveryFeeBase: true,
            deliveryFeePerKm: true,
            distancePricingTiers: true,
            maxDeliveryDistanceKm: true,
            minOrderAmountForDelivery: true,
            minPrepTimeMinutes: true,
            freeDeliveryThreshold: true,
            allowedPostalCodes: true,
            deliveryZones: true,
            ...SELLER_COMMUNITY_DELIVERY_SELECT,
          },
        },
        hub: { select: { id: true, latitude: true, longitude: true } },
      },
    });
    if (items.length === 0) {
      return { deliveryFee: 0, isFree: true, isDeliverable: true, reason: null, freeDeliveryThreshold: null, deliverySubtotal: 0 };
    }
    const address = await prisma.userAddress.findFirst({
      where: { id: addressId, userId },
    });
    if (!address) {
      throw new AppError('Address not found', 404, 'ADDRESS_NOT_FOUND');
    }
    // A pin outside every community is not delivered to (DELIV-3): say so before the order is tried.
    if (await communityService.pinOutsideEveryCommunity(address.latitude, address.longitude)) {
      return { deliveryFee: 0, isFree: false, isDeliverable: false, reason: OUTSIDE_AREAS_MESSAGE, outsideServiceArea: true, freeDeliveryThreshold: null, deliverySubtotal: 0 };
    }
    const resolvedCommunityId = address.communityId ?? (await communityService.resolveCommunityIdForAddress(address, userId));
    const addr = {
      area: address.area,
      city: address.city,
      postalCode: address.postalCode,
      latitude: address.latitude != null ? Number(address.latitude) : null,
      longitude: address.longitude != null ? Number(address.longitude) : null,
      communityId: resolvedCommunityId,
      communityUnresolved: !resolvedCommunityId,
    };
    // The amount the kitchen's rules are checked against is the one checkout checks them against (createOrder): the dishes
    // at today's prices, after the kitchen's own deals, before any voucher code.
    const { discountedUnitPrices } = await promotionService.computeOrderCatalogDiscounts(
      userId,
      items.map((item) => ({
        productId: item.productId,
        sellerId: item.sellerId,
        unitPrice: Number(item.variant?.price ?? item.product.price),
        quantity: item.quantity,
      }))
    );
    const sellerSubtotals = new Map<string, number>();
    items.forEach((item, i) => {
      sellerSubtotals.set(item.sellerId, (sellerSubtotals.get(item.sellerId) ?? 0) + discountedUnitPrices[i] * item.quantity);
    });
    const pricing = await getPlatformDeliveryPricing();
    const sellerResults = new Map<string, ReturnType<typeof getDeliveryFeeForSeller>>();
    const undeliverable: string[] = [];
    // The time the kitchen's card shows; none for a trip too long to be real (a pin in the wrong city). The slowest kitchen counts.
    let minutes: { minMinutes: number; maxMinutes: number } | null = null;
    let timeKnown = true;
    // Any hub line makes the kitchen's whole part a Nuray delivery from that hub, as at checkout (audit R1-04).
    const hubLineOf = new Map<string, (typeof items)[number]>();
    for (const item of items) if (item.hub && !hubLineOf.has(item.sellerId)) hubLineOf.set(item.sellerId, item);
    for (const line of items) {
      if (sellerResults.has(line.sellerId)) continue;
      const item = hubLineOf.get(line.sellerId) ?? line;
      const originLat = item.hub?.latitude != null ? Number(item.hub.latitude) : (item.seller.latitude != null ? Number(item.seller.latitude) : null);
      const originLng = item.hub?.longitude != null ? Number(item.hub.longitude) : (item.seller.longitude != null ? Number(item.seller.longitude) : null);
      const result = getDeliveryFeeForSeller(
        item.seller as Parameters<typeof getDeliveryFeeForSeller>[0],
        addr,
        originLat,
        originLng,
        sellerSubtotals.get(item.sellerId),
        { pricing, forcePlatform: !!item.hub }
      );
      sellerResults.set(item.sellerId, result);
      if (result.distanceKm != null && result.distanceKm > MAX_PLAUSIBLE_TRIP_KM) timeKnown = false;
      else {
        const eta = estimateDeliveryMinutes(item.seller.minPrepTimeMinutes, result.distanceKm ?? null);
        if (!minutes || eta.maxMinutes > minutes.maxMinutes) minutes = eta;
      }
      if (!result.deliverable) undeliverable.push(`${item.seller.businessName}: ${result.reason}`);
    }
    if (undeliverable.length > 0) {
      return { deliveryFee: 0, isFree: false, isDeliverable: false, reason: undeliverable.join('; '), freeDeliveryThreshold: null, deliverySubtotal: [...sellerSubtotals.values()].reduce((a, b) => a + b, 0) };
    }
    // A fee priced by Nuray is for a Nuray rider and is paid by the kitchen, not the customer.
    const all = [...sellerResults.values()];
    const { deliveryFee, sellerDeliveryCharge: paidByKitchen } = splitDeliveryFees(
      [...sellerResults].map(([sellerId, r]) => ({ sellerId, fee: r.fee, pricedByPlatform: r.pricing != null }))
    );
    const isFree = deliveryFee === 0;
    let reason: string | null = null;
    if (isFree && sellerResults.size > 0) {
      reason = paidByKitchen > 0 ? 'Free delivery: the kitchen covers it' : (all.find((r) => r.freeAbove != null)?.reason ?? 'Free delivery to your area');
    }
    // The order amount at which a kitchen's own fee goes away, when a rule says so: still to reach while the fee is
    // charged, reached once it is waived (a tray holds one kitchen's dishes; with more, the nearest amount). It is
    // compared with deliverySubtotal, the amount counted above.
    const thresholds = all.filter((r) => r.pricing == null && r.freeAbove != null).map((r) => r.freeAbove as number);
    const freeDeliveryThreshold = thresholds.length > 0 ? Math.min(...thresholds) : null;
    const deliverySubtotal = [...sellerSubtotals.values()].reduce((a, b) => a + b, 0);
    return { deliveryFee, isFree, isDeliverable: true, reason, kitchenPaysDelivery: paidByKitchen > 0, freeDeliveryThreshold, deliverySubtotal,
      estimatedMinMinutes: timeKnown ? (minutes?.minMinutes ?? null) : null, estimatedMaxMinutes: timeKnown ? (minutes?.maxMinutes ?? null) : null };
  }

  /**
   * Add item to cart
   */
  async addToCart(
    userId: string,
    data: {
      productId: string;
      variantId?: string;
      quantity: number;
      stockType?: string;
      hubId?: string;
      clearAndAdd?: boolean;
    }
  ) {
    // Get or create cart
    const cart = await this.getOrCreateCart(userId);

    // Get product by ID or slug
    const product = await prisma.product.findFirst({
      where: {
        OR: [{ id: data.productId }, { slug: data.productId }],
      },
      include: {
        seller: { include: { community: { select: { isActive: true } } } },
      },
    });

    if (!product) {
      throw new AppError('Product not found', 404, 'PRODUCT_NOT_FOUND');
    }

    if (!product.isActive || product.approvalStatus !== 'approved') {
      throw new AppError('Product is not available', 400, 'PRODUCT_UNAVAILABLE');
    }
    // A suspended kitchen shows no dishes and takes no orders; one of its dishes (from a page opened earlier, or a
    // saved link) must not be put in a tray either, to be refused only at checkout.
    if (product.seller.status !== 'active') {
      throw new AppError(`${product.seller.businessName} is not available right now`, 400, 'SELLER_UNAVAILABLE');
    }
    assertInLiveArea(product.seller);
    // Weekly and daily dishes can only be ordered on the days they are on the menu.
    if (!isOnMenu(product)) {
      throw new AppError(`${product.name} is not on the menu today`, 400, 'NOT_ON_MENU_TODAY');
    }

    // A dish kept only at a hub needs a hub (and hub stock is not kept per option). The order would be refused for
    // this (order-placement.service.ts): say so now, before the tray is touched, not at checkout.
    if (product.stockType === 'hub' && (data.variantId || !data.hubId)) {
      throw new AppError(`${product.name} comes from a Nuray hub. Open the dish and choose a hub to order it.`, 400, 'HUB_REQUIRED');
    }

    // Rule 8: A cart belongs to one seller at a time.
    const existingItems = await prisma.cartItem.findMany({
      where: { cartId: cart.id },
      include: {
        seller: { select: { id: true, businessName: true } },
      },
    });

    if (existingItems.length > 0) {
      const currentSeller = existingItems[0].seller;
      if (currentSeller.id !== product.sellerId) {
        if (!data.clearAndAdd) {
          // The names are what the "start an order from a new kitchen?" window shows the customer.
          throw new AppError(
            `Your cart contains items from "${currentSeller.businessName}". You can only order from one seller at a time.`,
            409,
            'CART_SELLER_MISMATCH',
            {
              existingSeller: { id: currentSeller.id, name: currentSeller.businessName },
              newSeller: { id: product.sellerId, name: product.seller.businessName },
            }
          );
        } else {
          // User confirmed clearing the cart to order from new seller
          await prisma.cartItem.deleteMany({
            where: { cartId: cart.id },
          });
        }
      }
    }

    const productId = product.id;

    // Resolve the variant, if one was requested — it drives price + stock instead of the base product.
    let variant = null;
    if (data.variantId) {
      variant = await prisma.productVariant.findFirst({
        where: { id: data.variantId, productId, isActive: true },
      });
      if (!variant) {
        throw new AppError('Product variant not found', 404, 'VARIANT_NOT_FOUND');
      }
    }

    // HubInventory only tracks stock per product, not per variant — a variant
    // has no hub-scoped stock to validate against, so force direct fulfillment
    // rather than silently checking the variant's total stock as if it were
    // this hub's stock.
    const effectiveStockType = variant ? 'direct' : (data.stockType || product.stockType);
    const effectiveHubId = variant ? null : (data.hubId || null);

    // Resolve available stock: variant stock takes priority, then hub inventory, else product stock
    let availableStock = variant ? variant.stockQuantity : product.stockQuantity;
    if (!variant && effectiveStockType === 'hub' && effectiveHubId) {
      const hubStock = await prisma.hubInventory.aggregate({
        // Only stock that can actually be sold: expired or nearly-expired batches
        // used to be counted as available here.
        where: {
          productId,
          hubId: effectiveHubId,
          ...sellableBatchWhere(),
        },
        _sum: { quantity: true },
      });
      const hubQty = hubStock._sum.quantity ?? 0;
      if (hubQty >= 0) availableStock = hubQty;
    }

    // Check stock for new add
    if (availableStock < data.quantity) {
      throw new AppError(
        `Insufficient stock. Available: ${availableStock} (you requested ${data.quantity})`,
        400,
        'INSUFFICIENT_STOCK'
      );
    }

    const priceSnapshot = variant ? variant.price : product.price;

    // Find-then-create is not atomic, and nullable columns (variant, hub) mean the
    // database can't enforce one line per product here, so two quick "add to cart"
    // taps used to create duplicate lines. Serialise adds per cart.
    return prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${cart.id}))`;

      // Find existing cart line by resolved product id + variant (so slug vs uuid doesn't create
      // duplicates, and different variants of the same product stay separate lines)
      const existingItem = await tx.cartItem.findFirst({
        where: {
          cartId: cart.id,
          productId,
          variantId: variant?.id ?? null,
          stockType: effectiveStockType,
          hubId: effectiveHubId,
        },
      });

      if (existingItem) {
        const newQuantity = existingItem.quantity + data.quantity;

        if (availableStock < newQuantity) {
          throw new AppError(
            `Insufficient stock. Available: ${availableStock}. You already have ${existingItem.quantity} in your cart (adding ${data.quantity} would make ${newQuantity}).`,
            400,
            'INSUFFICIENT_STOCK'
          );
        }

        const updatedItem = await tx.cartItem.update({
          where: { id: existingItem.id },
          data: {
            quantity: newQuantity,
            priceSnapshot, // Update price snapshot
          },
          include: {
            product: { select: CART_PRODUCT_FIELDS },
          },
        });

        return updatedItem;
      }

      // Create new cart item (use resolved productId so slug/uuid never duplicates)
      const cartItem = await tx.cartItem.create({
        data: {
          cartId: cart.id,
          productId,
          variantId: variant?.id,
          sellerId: product.seller.id,
          quantity: data.quantity,
          stockType: effectiveStockType,
          hubId: effectiveHubId,
          priceSnapshot,
        },
        include: {
          product: { select: CART_PRODUCT_FIELDS },
          seller: {
            select: {
              id: true,
              businessName: true,
            },
          },
        },
      });

        return cartItem;
    });
  }

  /**
   * Update cart item
   */
  async updateCartItem(
    userId: string,
    itemId: string,
    data: {
      quantity?: number;
      stockType?: string;
      hubId?: string;
    }
  ) {
    // Verify cart item belongs to user
    const cart = await this.getOrCreateCart(userId);
    const cartItem = await prisma.cartItem.findFirst({
      where: {
        id: itemId,
        cartId: cart.id,
      },
      include: {
        product: true,
        variant: { select: { price: true } },
      },
    });

    if (!cartItem) {
      throw new AppError('Cart item not found', 404, 'CART_ITEM_NOT_FOUND');
    }

    // If quantity is being updated, check stock
    if (data.quantity !== undefined) {
      if (data.quantity <= 0) {
        // Remove item if quantity is 0 or less
        await prisma.cartItem.delete({
          where: { id: itemId },
        });
        return null;
      }

      // Check stock — variant stock takes priority over the base product's
      if (cartItem.variantId) {
        const variant = await prisma.productVariant.findUnique({ where: { id: cartItem.variantId } });
        if (!variant) {
          throw new AppError('Product variant not found', 404, 'VARIANT_NOT_FOUND');
        }
        if (variant.stockQuantity < data.quantity) {
          throw new AppError(
            `Insufficient stock. Available: ${variant.stockQuantity}`,
            400,
            'INSUFFICIENT_STOCK'
          );
        }
      } else {
        const product = await prisma.product.findUnique({
          where: { id: cartItem.productId },
        });

        if (!product) {
          throw new AppError('Product not found', 404, 'PRODUCT_NOT_FOUND');
        }

        if (product.stockQuantity < data.quantity) {
          throw new AppError(
            `Insufficient stock. Available: ${product.stockQuantity}`,
            400,
            'INSUFFICIENT_STOCK'
          );
        }
      }
    }

    // Update cart item
    const updatedItem = await prisma.cartItem.update({
      where: { id: itemId },
      data: {
        quantity: data.quantity,
        stockType: data.stockType,
        hubId: data.hubId,
        priceSnapshot: cartItem.variant?.price ?? cartItem.product.price,
      },
      include: {
        product: { select: CART_PRODUCT_FIELDS },
      },
    });

    return updatedItem;
  }

  /**
   * Remove item from cart
   */
  async removeFromCart(userId: string, itemId: string) {
    // Verify cart item belongs to user
    const cart = await this.getOrCreateCart(userId);
    const cartItem = await prisma.cartItem.findFirst({
      where: {
        id: itemId,
        cartId: cart.id,
      },
    });

    if (!cartItem) {
      throw new AppError('Cart item not found', 404, 'CART_ITEM_NOT_FOUND');
    }

    await prisma.cartItem.delete({
      where: { id: itemId },
    });

    return { message: 'Item removed from cart' };
  }

  /**
   * Clear cart
   */
  async clearCart(userId: string) {
    const cart = await this.getOrCreateCart(userId);

    await prisma.cartItem.deleteMany({
      where: { cartId: cart.id },
    });

    return { message: 'Cart cleared' };
  }

  /**
   * Validate cart before checkout
   */
  async validateCart(userId: string) {
    const cart = await this.getOrCreateCart(userId);
    const items = await prisma.cartItem.findMany({
      where: { cartId: cart.id },
      include: {
        product: { include: { seller: { select: { businessName: true, status: true, community: { select: { isActive: true } } } } } },
        variant: true,
      },
    });

    if (items.length === 0) {
      throw new AppError('Cart is empty', 400, 'CART_EMPTY');
    }

    const errors: string[] = [];

    for (const item of items) {
      const seller = item.product.seller;
      if (seller.status !== 'active') {
        errors.push(`${seller.businessName} is not available right now`);
        continue;
      }
      if (seller.community && !seller.community.isActive) {
        errors.push(`${seller.businessName} is not taking orders: Nuray isn't in its area yet`);
        continue;
      }
      // Check if product still exists and is active
      if (!item.product.isActive || item.product.approvalStatus !== 'approved') {
        errors.push(`${item.product.name} is no longer available`);
        continue;
      }
      if (!isOnMenu(item.product)) {
        errors.push(`${item.product.name} is not on the menu today`);
        continue;
      }

      if (item.variant) {
        if (!item.variant.isActive) {
          errors.push(`${item.product.name} (${item.variant.name}) is no longer available`);
          continue;
        }
        if (item.variant.stockQuantity < item.quantity) {
          errors.push(
            `Insufficient stock for ${item.product.name} (${item.variant.name}). Available: ${item.variant.stockQuantity}`
          );
          continue;
        }
        if (Number(item.variant.price) !== Number(item.priceSnapshot)) {
          errors.push(`Price changed for ${item.product.name} (${item.variant.name})`);
        }
        continue;
      }

      // Check stock
      if (item.product.stockQuantity < item.quantity) {
        errors.push(
          `Insufficient stock for ${item.product.name}. Available: ${item.product.stockQuantity}`
        );
        continue;
      }

      // Check if price changed
      if (Number(item.product.price) !== Number(item.priceSnapshot)) {
        errors.push(`Price changed for ${item.product.name}`);
      }
    }

    if (errors.length > 0) {
      throw new AppError('Cart validation failed', 400, 'CART_VALIDATION_FAILED', errors);
    }

    return { valid: true };
  }
}

export default new CartService();

