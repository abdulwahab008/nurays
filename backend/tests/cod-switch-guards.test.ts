/**
 * Switching an unpaid order to cash on delivery (POST /payments/process) meets the same rules as a cash order at
 * checkout: a verified phone, a kitchen that may take cash itself, and a total some rider may carry. The database is a
 * double.
 */
const mockDb = {
  order: { findUnique: jest.fn(), updateMany: jest.fn(async () => ({ count: 1 })) },
  user: { findUnique: jest.fn() },
  orderItem: { findFirst: jest.fn(async () => ({ sellerId: 's1' })) },
};
jest.mock('../src/config/database', () => ({ __esModule: true, default: mockDb }));
jest.mock('../src/gateways', () => ({ getGateway: jest.fn() }));
jest.mock('../src/services/wallet.service', () => ({ debitWallet: jest.fn(), getWallet: jest.fn(), listWalletTransactions: jest.fn() }));
jest.mock('../src/services/online-payment.service', () => ({ onlinePaymentsAvailable: jest.fn(() => false), startOrderCheckout: jest.fn() }));
jest.mock('../src/services/kitchen-owing.service', () => ({ assertKitchenTakesCash: jest.fn() }));
jest.mock('../src/services/rider-ledger.service', () => ({ assertARiderCanCarry: jest.fn() }));

import paymentService from '../src/services/payment.service';
import { assertKitchenTakesCash } from '../src/services/kitchen-owing.service';
import { assertARiderCanCarry } from '../src/services/rider-ledger.service';
import { AppError } from '../src/middleware/errorHandler';

const order = (over: Record<string, unknown> = {}) => ({ id: 'o1', customerId: 'c1', orderNumber: 'FN1', paymentStatus: 'pending', orderStatus: 'pending', paymentMethod: 'jazzcash', deliveryType: 'home_delivery', deliveryProvider: 'platform', totalAmount: 900, ...over });
const codeOf = (p: Promise<unknown>) => p.then(() => 'OK', (e: { code?: string }) => e.code);

beforeEach(() => {
  jest.clearAllMocks();
  mockDb.order.findUnique.mockResolvedValue(order());
  mockDb.user.findUnique.mockResolvedValue({ phoneVerified: true });
});

describe('switching an order to cash on delivery', () => {
  it('is refused without a verified phone, and the order is left as it was', async () => {
    mockDb.user.findUnique.mockResolvedValue({ phoneVerified: false });
    expect(await codeOf(paymentService.processPayment('o1', 'c1', 'cod'))).toBe('PHONE_VERIFICATION_REQUIRED');
    expect(mockDb.order.updateMany).not.toHaveBeenCalled();
  });

  it('goes through with a verified phone when a Nuray rider takes the cash, without asking about the kitchen', async () => {
    expect(await codeOf(paymentService.processPayment('o1', 'c1', 'cod'))).toBe('OK');
    expect(assertKitchenTakesCash).not.toHaveBeenCalled();
    expect(mockDb.order.updateMany).toHaveBeenCalledTimes(1);
  });

  it('asks whether the kitchen may take cash when the kitchen is the one collecting (a pickup, its own delivery)', async () => {
    for (const shape of [{ deliveryType: 'self_pickup', deliveryProvider: null }, { deliveryType: 'home_delivery', deliveryProvider: 'self' }]) {
      mockDb.order.findUnique.mockResolvedValue(order(shape));
      expect(await codeOf(paymentService.processPayment('o1', 'c1', 'cod'))).toBe('OK');
    }
    expect(assertKitchenTakesCash).toHaveBeenCalledTimes(2);
    expect(assertKitchenTakesCash).toHaveBeenCalledWith('s1');
  });

  it('is refused when the total is more than any rider may carry, and the order is left as it was', async () => {
    (assertARiderCanCarry as jest.Mock).mockRejectedValueOnce(new AppError('too large', 409, 'CASH_ORDER_TOO_LARGE'));
    expect(await codeOf(paymentService.processPayment('o1', 'c1', 'cod'))).toBe('CASH_ORDER_TOO_LARGE');
    expect(assertARiderCanCarry).toHaveBeenCalledWith(900);
    expect(mockDb.order.updateMany).not.toHaveBeenCalled();
  });

  it('is refused when that kitchen is paused for cash, and the order is left as it was', async () => {
    mockDb.order.findUnique.mockResolvedValue(order({ deliveryType: 'self_pickup', deliveryProvider: null }));
    (assertKitchenTakesCash as jest.Mock).mockRejectedValueOnce(new AppError('paused', 409, 'CASH_UNAVAILABLE'));
    expect(await codeOf(paymentService.processPayment('o1', 'c1', 'cod'))).toBe('CASH_UNAVAILABLE');
    expect(mockDb.order.updateMany).not.toHaveBeenCalled();
  });
});
