/** What a customer receives about their own order is an explicit list of fields (audit API-01). */
import { customerOrder, customerOrderItem } from '../src/utils/customerOrderView';

const item = { id: 'i1', orderId: 'o1', productName: 'Biryani', quantity: 2, unitPrice: '300', totalPrice: '600', promoDiscount: '0', commissionRate: '0.15', commissionAmount: '90', sellerPayoutAmount: '510', seller: { businessName: 'K' } };
const order = {
  id: 'o1', orderNumber: 'FN1', orderStatus: 'delivered', paymentStatus: 'paid', idempotencyKey: 'key-1', paymentTransactionId: 'tx-1',
  deliveryFeeBreakdown: [{ sellerId: 's1', fee: 50 }], deliveryAddressSnapshot: { addressLine1: 'x' }, paymentCollectedBy: 'platform', columnAddedLater: 'secret',
};

it('gives the dish and its price, never the commission or the payout', () => {
  expect(customerOrderItem(item)).toEqual({ id: 'i1', orderId: 'o1', productName: 'Biryani', quantity: 2, unitPrice: 300, totalPrice: 600, promoDiscount: 0, seller: { businessName: 'K' } });
});

it("leaves out internal keys, the kitchen's address and pin, who changed the status, and any column added later", () => {
  const seen = customerOrder(order, {
    items: [item],
    statusHistory: [{ id: 'h1', status: 'delivered', notes: null, createdAt: 'now', changedBy: 'user-9' }],
    delivery: { id: 'd1', status: 'delivered', pickupAddress: 'House 4', pickupLatitude: 24.8, pickupLongitude: 67, sellerDeliveryCharge: 40, riderLocation: null },
  });
  expect(seen).toMatchObject({ id: 'o1', orderNumber: 'FN1', paymentStatus: 'paid', delivery: { id: 'd1', status: 'delivered', riderLocation: null } });
  const text = JSON.stringify(seen);
  for (const key of ['idempotencyKey', 'paymentTransactionId', 'deliveryFeeBreakdown', 'deliveryAddressSnapshot', 'columnAddedLater', 'changedBy', 'pickupAddress', 'pickupLatitude', 'sellerDeliveryCharge', 'commission', 'sellerPayout']) {
    expect(text).not.toContain(key);
  }
});
