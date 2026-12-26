'use client';

import { useEffect, useState } from 'react';
import { apiClient } from '@/lib/api-client';

interface Answer {
  code: string;
  key: string;
  discount: number;
  error: unknown;
}

const NOTHING = { discount: 0, error: null, pending: false };

/**
 * What a promo code takes off the signed-in customer's tray, as the server works it out. `goods` is the tray after its
 * menu deals, which is what the code is measured on, so the answer is asked for again whenever it changes. `error` says
 * why the code takes nothing off (ended, below its minimum order). `version` must change whenever the tray changed on the
 * server: a kitchen's code is worked out from the tray saved there, which is behind `goods` until then. While the new answer is on its way the previous one
 * for the same code is returned, with `pending` true.
 */
export function usePromoDiscount({ enabled, code, goods, version }: { enabled: boolean; code: string | null; goods: number; version: number }): {
  discount: number;
  error: unknown;
  pending: boolean;
} {
  const [answer, setAnswer] = useState<Answer | null>(null);
  const wanted = enabled && !!code && goods > 0;
  const key = `${code}:${goods}:${version}`;

  useEffect(() => {
    if (!wanted || !code) return;
    let cancelled = false;
    // The server allows 20 checks a minute: a run of taps on "+" is one check, once they stop.
    const timer = setTimeout(async () => {
      let next: Answer = { code, key, discount: 0, error: null };
      try {
        const res = await apiClient.post<{ data: { discountAmount: number } }>('/promotions/validate', { code, cartTotal: goods });
        next = { ...next, discount: res.data.data.discountAmount };
      } catch (error) {
        next = { ...next, error };
      }
      if (!cancelled) setAnswer(next);
    }, 400);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [wanted, code, goods, key]);

  if (!wanted) return NOTHING;
  if (!answer || answer.code !== code) return { ...NOTHING, pending: true };
  return { discount: answer.discount, error: answer.error, pending: answer.key !== key };
}
