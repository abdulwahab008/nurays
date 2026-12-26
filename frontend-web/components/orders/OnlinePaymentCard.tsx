'use client';

import { useCallback, useEffect, useState } from 'react';
import { paymentService, OrderPaymentStatus } from '@/lib/services/payment.service';
import { useToast } from '@/components/ui/toast';
import { Button } from '@/components/ui/button';
import { LoadError } from '@/components/ui/LoadError';
import { formatPrice } from '@/lib/utils';
import { useT } from '@/lib/i18n';
import { paymentsMessages } from '@/lib/i18n/messages/payments';
import { apiErrorMessage } from '@/lib/api-client';

interface Props {
  orderId: string;
  totalAmount: number;
}

/**
 * For an order placed for online payment that isn't paid yet: a way to (re)open the payment
 * page. The order is paid once the payment provider confirms it; this page then updates by itself.
 */
export default function OnlinePaymentCard({ orderId, totalAmount }: Props) {
  const t = useT(paymentsMessages);
  const { showToast } = useToast();
  const [status, setStatus] = useState<OrderPaymentStatus | null>(null);
  // Whether a payment page was opened in the last half hour, decided when the status arrives (the time is not read while rendering).
  const [recentAttempt, setRecentAttempt] = useState(false);
  const [opening, setOpening] = useState(false);
  // Why the payment status could not be read. Without it the card used to disappear, and a customer with an unpaid order saw
  // no way to pay and no word about why.
  const [statusError, setStatusError] = useState<unknown>(null);

  const loadStatus = useCallback(() => {
    paymentService
      .getOrderPaymentStatus(orderId)
      .then((next) => {
        setStatus(next);
        setStatusError(null);
        setRecentAttempt(next.lastAttempt?.status === 'pending' && Date.now() - new Date(next.lastAttempt.createdAt).getTime() < 30 * 60 * 1000);
      })
      .catch((err) => {
        setStatus(null);
        setStatusError(err);
      });
  }, [orderId]);

  useEffect(() => {
    loadStatus();
  }, [loadStatus]);

  if (!status && statusError) {
    return <LoadError compact error={statusError} onRetry={loadStatus} title={t('paymentStatusFailed')} />;
  }
  if (!status || status.paymentStatus === 'paid') return null;

  const pay = async () => {
    try {
      setOpening(true);
      window.location.href = await paymentService.startOrderPayment(orderId);
    } catch (err) {
      showToast(apiErrorMessage(err, t('payPageFailed')), 'error');
      setOpening(false);
    }
  };

  return (
    <section className="border-b border-line pb-6">
      <h2 className="text-lg font-semibold text-ink">{t('completePayment', { amount: formatPrice(totalAmount) })}</h2>
      <p className="text-sm text-muted">{t('onlineText')}</p>
      {recentAttempt && <p className="mt-2 text-sm text-muted">{t('alreadyPaid')}</p>}
      {status.canPayOnline ? (
        <Button type="button" disabled={opening} onClick={pay} className="mt-4 w-full">
          {opening ? t('openingPayPage') : recentAttempt ? t('openAgain') : t('payNow')}
        </Button>
      ) : (
        <p className="mt-3 text-sm font-medium text-ink">{t('onlineUnavailable')}</p>
      )}
    </section>
  );
}
