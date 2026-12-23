/**
 * What a customer may see of their own order (audit API-01).
 *
 * Like the kitchen's view (utils/kitchenOrderView.ts) it is an explicit list of fields: a column added to these tables
 * later stays out of the customer's view until someone adds it here. In particular a customer never receives where the
 * home kitchen is (its pin and street address; a self-pickup order says where to collect it through the item's seller),
 * what Nuray takes or the kitchen earns, or the checkout's internal keys.
 */

type Row = Record<string, unknown>;

const pick = <K extends string>(row: Row, keys: readonly K[]): Record<K, unknown> =>
  Object.fromEntries(keys.filter((k) => k in row).map((k) => [k, row[k]])) as Record<K, unknown>;

const ORDER_FIELDS = [
  'id', 'orderNumber', 'customerId', 'orderStatus', 'createdAt', 'updatedAt', 'estimatedDeliveryAt', 'deliveredAt',
  'cancellationReason', 'cancelledBy', 'notes',
  'paymentMethod', 'paymentStatus', 'paidAt', 'paymentReferenceNumber', 'paymentSenderName', 'paymentSenderAccount',
  'paymentSubmittedAt', 'paymentNotes', 'paymentConfirmedBy', 'paymentConfirmedAt', 'paymentDisputeReason',
  'deliveryType', 'deliveryProvider', 'deliveryAddressId', 'deliverySlotDate', 'deliverySlotTime', 'deliveryInstructions',
  'hubId', 'hub', 'reviews',
] as const;

const ITEM_FIELDS = [
  'id', 'orderId', 'productId', 'variantId', 'sellerId', 'productName', 'variantName', 'productImage', 'quantity',
  'fulfillmentType', 'hubId', 'status', 'createdAt', 'product', 'seller',
] as const;

const DELIVERY_FIELDS = [
  'id', 'status', 'pickupTime', 'deliveryTime', 'arrivedAtPickup', 'arrivedAtCustomer', 'estimatedReadyAt',
  'deliveryAddress', 'deliveryLatitude', 'deliveryLongitude', 'rider', 'riderLocation', 'createdAt', 'updatedAt',
] as const;

const HISTORY_FIELDS = ['id', 'status', 'notes', 'createdAt'] as const;

/** One dish of the order: what it is and what the customer paid for it. */
export function customerOrderItem(item: object) {
  const row = item as Row;
  return {
    ...pick(row, ITEM_FIELDS),
    unitPrice: Number(row.unitPrice),
    totalPrice: Number(row.totalPrice),
    promoDiscount: Number(row.promoDiscount ?? 0),
  };
}

/** The order's own columns, its dishes, history and delivery. `delivery` is the row as already presented (order-queries.service.ts). */
export function customerOrder(order: object, parts: { items: object[]; statusHistory: object[]; delivery: object | null }) {
  const row = order as Row;
  return {
    ...pick(row, ORDER_FIELDS),
    tipAmount: Number(row.tipAmount ?? 0),
    items: parts.items.map(customerOrderItem),
    statusHistory: parts.statusHistory.map((h) => pick(h as Row, HISTORY_FIELDS)),
    delivery: parts.delivery ? pick(parts.delivery as Row, DELIVERY_FIELDS) : null,
  };
}
