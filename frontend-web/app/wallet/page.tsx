'use client';

import { Suspense, useCallback, useEffect, useState } from 'react';
import { loginUrlHere } from '@/lib/auth-redirect';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Lock } from 'lucide-react';
import { DashboardLayout } from '@/components/layout/DashboardShell';
import { Button } from '@/components/ui/button';
import { LoadError } from '@/components/ui/LoadError';
import { useToast } from '@/components/ui/toast';
import { apiErrorMessage } from '@/lib/api-client';
import { useAuthStore, hasSession } from '@/lib/store/auth-store';
import { paymentService, WalletSummary, WalletTransaction } from '@/lib/services/payment.service';
import { formatPrice, formatDateTime } from '@/lib/utils';
import { useT } from '@/lib/i18n';
import { paymentsMessages } from '@/lib/i18n/messages/payments';
import { accountMessages } from '@/lib/i18n/messages/account';
import { useShallow } from 'zustand/react/shallow';

const PRESETS = [500, 1000, 2000, 5000];

const TOPUP_MESSAGES: Record<string, { tone: 'success' | 'error' | 'info'; text: keyof typeof paymentsMessages.en }> = {
  paid: { tone: 'success', text: 'topup.paid' },
  failed: { tone: 'error', text: 'topup.failed' },
  cancelled: { tone: 'info', text: 'topup.cancelled' },
};

export default function WalletPage() {
  return (
    <Suspense fallback={null}>
      <WalletContent />
    </Suspense>
  );
}

function WalletContent() {
  const t = useT(paymentsMessages);
  const ta = useT(accountMessages);
  const router = useRouter();
  const searchParams = useSearchParams();
  const { isAuthenticated } = useAuthStore(useShallow((s) => ({ isAuthenticated: s.isAuthenticated })));
  const { showToast } = useToast();
  const [wallet, setWallet] = useState<WalletSummary | null>(null);
  const [transactions, setTransactions] = useState<WalletTransaction[]>([]);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [amount, setAmount] = useState<number>(1000);
  const [custom, setCustom] = useState('');
  const [starting, setStarting] = useState(false);

  const load = useCallback(async () => {
    try {
      setLoadError(null);
      const [summary, history] = await Promise.all([paymentService.getWallet(), paymentService.getWalletTransactions(1)]);
      setWallet(summary);
      setTransactions(history.transactions);
      setPage(1);
      setTotalPages(history.pagination.totalPages || 1);
    } catch (error) {
      setLoadError(error);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!hasSession()) {
      router.replace(loginUrlHere());
      return;
    }
    load();
  }, [isAuthenticated, router, load]);

  const loadMore = async () => {
    try {
      const next = await paymentService.getWalletTransactions(page + 1);
      setTransactions((prev) => [...prev, ...next.transactions]);
      setPage(page + 1);
      setTotalPages(next.pagination.totalPages || 1);
    } catch {
      showToast(t('loadMoreFailed'), 'error');
    }
  };

  const chosen = custom.trim() ? Number(custom) : amount;
  const min = wallet?.topUp.min ?? 100;
  const max = wallet?.topUp.max ?? 50000;
  const validAmount = Number.isFinite(chosen) && chosen >= min && chosen <= max;
  // A typed amount outside the limits says why the button is off, instead of only greying it.
  const customOutOfRange = custom.trim() !== '' && !validAmount;

  const startTopUp = async () => {
    if (!validAmount) return;
    try {
      setStarting(true);
      const url = await paymentService.startTopUp(chosen);
      window.location.href = url;
    } catch (err) {
      showToast(apiErrorMessage(err, t('topUpFailed')), 'error');
      setStarting(false);
    }
  };

  const topupResult = TOPUP_MESSAGES[searchParams.get('topup') ?? ''];

  return (
    <DashboardLayout title={t('nurayWallet')} subtitle={t('walletSubtitle')} userType="customer">
      <div className="space-y-6 pb-16">
        {topupResult && (
          <div
            role="status"
            className={`rounded-2xl px-4 py-3 text-sm font-medium ${
              topupResult.tone === 'success'
                ? 'bg-brand-soft text-brand-soft-ink'
                : topupResult.tone === 'error'
                ? 'bg-red-50 text-red-800'
                : 'bg-raised text-ink'
            }`}
          >
            {t(topupResult.text)}
          </div>
        )}

        {loading ? (
          <div className="h-64 rounded-[20px] bg-raised motion-safe:animate-pulse" aria-hidden />
        ) : loadError || !wallet ? (
          <LoadError error={loadError} onRetry={load} title={t('walletLoadError')} />
        ) : (
          <div className="grid grid-cols-1 gap-8 lg:grid-cols-5 lg:gap-10 items-start">
            <section className="rounded-[20px] border border-line bg-surface shadow-[var(--shadow-card)] p-5 sm:p-6 lg:col-span-2 lg:order-last">
              <h2 className="text-sm font-medium text-muted">{t('balance')}</h2>
              <p className="mt-1 text-4xl font-bold tracking-tight text-ink tabular-nums">
                <bdi dir="ltr">{formatPrice(wallet.balance)}</bdi>
              </p>
              {wallet.isLocked && (
                <p className="mt-3 flex items-center gap-2 text-sm font-medium text-accent-soft-ink">
                  <Lock className="w-4 h-4 shrink-0" aria-hidden /> {t('walletLocked')}
                </p>
              )}
              <p className="mt-2 text-sm text-muted">{t('walletInfo')}</p>

              <h3 className="mt-5 border-t border-line pt-5 text-base font-semibold text-ink">{t('topUpHeading')}</h3>
              {wallet.topUp.available && !wallet.isLocked ? (
                <>
                  <p className="mt-1 text-sm text-muted">
                    {t('topUpHint', { min: formatPrice(min), max: formatPrice(max) })}
                  </p>
                  <div className="mt-4 grid grid-cols-2 gap-2">
                    {PRESETS.filter((p) => p >= min && p <= max).map((p) => (
                      <button
                        key={p}
                        type="button"
                        onClick={() => {
                          setAmount(p);
                          setCustom('');
                        }}
                        className={`min-h-11 px-4 rounded-xl border text-sm font-semibold ${
                          !custom && amount === p ? 'border-brand bg-brand-soft text-brand-soft-ink' : 'border-line text-ink hover:border-line-strong'
                        }`}
                      >
                        {formatPrice(p)}
                      </button>
                    ))}
                    <input
                      type="number"
                      inputMode="numeric"
                      min={min}
                      max={max}
                      placeholder={t('otherAmount')}
                      dir="ltr"
                      value={custom}
                      onChange={(e) => setCustom(e.target.value)}
                      className={`col-span-2 min-h-11 px-3 rounded-xl border bg-surface text-ink text-base sm:text-sm ${customOutOfRange ? 'border-red-700' : 'border-line-strong'}`}
                      aria-label={t('otherAmountAria')}
                      aria-invalid={customOutOfRange}
                      aria-describedby={customOutOfRange ? 'topup-range-error' : undefined}
                    />
                  </div>
                  {customOutOfRange && (
                    <p id="topup-range-error" role="alert" className="mt-2 text-sm text-red-700" data-testid="topup-range-error">
                      {ta('topUpRange', { min: formatPrice(min), max: formatPrice(max) })}
                    </p>
                  )}
                  <Button type="button" disabled={!validAmount || starting} onClick={startTopUp} className="mt-4 w-full">
                    {starting ? t('openingPayPage') : t('topUpButton', { amount: validAmount ? formatPrice(chosen) : '' })}
                  </Button>
                </>
              ) : (
                <p className="mt-1 text-sm text-muted">
                  {wallet.isLocked ? t('topUpPaused') : t('topUpUnavailable')}
                </p>
              )}
            </section>

            <section className="lg:col-span-3">
              <h2 className="text-lg font-semibold tracking-tight text-ink">{t('history')}</h2>
              {transactions.length === 0 ? (
                <p className="py-3 text-sm text-muted">{t('noActivity')}</p>
              ) : (
                <ul className="mt-2 divide-y divide-line border-y border-line">
                  {transactions.map((tx) => {
                    const incoming = tx.type !== 'debit';
                    return (
                      <li key={tx.id} className="py-3.5 flex items-start gap-3">
                        <div className="flex-1 min-w-0">
                          <p className="text-base font-semibold text-ink break-words">
                            {tx.description || (tx.type === 'topup' ? t('tx.topup') : incoming ? t('tx.credit') : t('tx.payment'))}
                          </p>
                          <p className="text-sm text-muted">
                            {formatDateTime(tx.createdAt)}
                            {tx.orderId && (
                              <>
                                {' · '}
                                <Link href={`/orders/${tx.orderId}`} className="underline">
                                  {tx.orderNumber ? t('orderNumber', { number: tx.orderNumber }) : t('viewOrder')}
                                </Link>
                              </>
                            )}
                          </p>
                        </div>
                        <div className="text-end">
                          <p className={`text-base font-semibold tabular-nums ${incoming ? 'text-brand-soft-ink' : 'text-ink'}`}>
                            <bdi dir="ltr">{incoming ? '+' : '−'}{formatPrice(tx.amount)}</bdi>
                          </p>
                          <p className="text-xs text-muted">{t('balanceAfter', { amount: formatPrice(tx.balanceAfter) })}</p>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
              {page < totalPages && (
                <div className="pt-4 text-center">
                  <Button type="button" variant="outline" onClick={loadMore}>
                    {t('showOlder')}
                  </Button>
                </div>
              )}
            </section>
          </div>
        )}
      </div>
    </DashboardLayout>
  );
}
