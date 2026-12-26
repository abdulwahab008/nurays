/**
 * A cash order some rider can carry is taken; one over every approved rider's cash limit is refused before it is cooked.
 * The database is a double.
 */
const mockDb = { rider: { findMany: jest.fn() } };
jest.mock('../src/config/database', () => ({ __esModule: true, default: mockDb }));

import { DEFAULT_CASH_LIMIT, assertARiderCanCarry } from '../src/services/rider-ledger.service';

const riders = (...limits: Array<number | null>) => mockDb.rider.findMany.mockResolvedValue(limits.map((cashLimit) => ({ cashLimit })));
const answer = (cash: number) => assertARiderCanCarry(cash).then(() => 'OK', (e: { code?: string }) => e.code);

describe('the largest cash order', () => {
  it('is the default limit when riders have no limit of their own, up to the rupee', async () => {
    riders(null);
    expect(await answer(DEFAULT_CASH_LIMIT)).toBe('OK');
    expect(await answer(DEFAULT_CASH_LIMIT + 1)).toBe('CASH_ORDER_TOO_LARGE');
  });

  it('is the highest limit any rider has, higher or lower than the default', async () => {
    riders(null, DEFAULT_CASH_LIMIT * 3);
    expect(await answer(DEFAULT_CASH_LIMIT * 2)).toBe('OK');
    riders(2000, 500);
    expect(await answer(2000)).toBe('OK');
    expect(await answer(2001)).toBe('CASH_ORDER_TOO_LARGE');
  });

  it('is the default limit before there are any riders', async () => {
    riders();
    expect(await answer(DEFAULT_CASH_LIMIT)).toBe('OK');
    expect(await answer(DEFAULT_CASH_LIMIT + 1)).toBe('CASH_ORDER_TOO_LARGE');
  });

  it('counts only approved, active riders', async () => {
    riders(null);
    await answer(1);
    expect(mockDb.rider.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { verificationStatus: 'approved', status: 'active' } }));
  });
});
