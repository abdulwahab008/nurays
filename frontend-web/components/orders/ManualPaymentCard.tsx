'use client';

import React, { useEffect, useState, useRef } from 'react';
import { Copy, Check, Clock, CheckCircle2, UploadCloud, X, Smartphone, Landmark, CreditCard, Wallet } from 'lucide-react';
import { orderService, SellerPaymentDetails, SellerPaymentAccount } from '@/lib/services/order.service';
import { apiClient, apiErrorMessage } from '@/lib/api-client';
import { formatPrice } from '@/lib/utils';
import { useToast } from '@/components/ui/toast';
import { Button } from '@/components/ui/button';
import { LoadError } from '@/components/ui/LoadError';
import { useT } from '@/lib/i18n';
import { commonMessages } from '@/lib/i18n/messages/common';
import { paymentsMessages } from '@/lib/i18n/messages/payments';
import { richText } from '@/lib/i18n/messages/checkout';
import { ExternalLink } from '@/components/ExternalLink';
import { openExternal } from '@/lib/open-external';

interface ManualPaymentCardProps {
  orderId: string;
  /** The kitchen's account is shown from the moment it accepts: the card reads it again when this changes. */
  orderStatus: string;
  totalAmount: number;
  paymentStatus: string;
  paymentReferenceNumber?: string | null;
  paymentSubmittedAt?: string | null;
  paymentProofUrl?: string | null;
  paymentSenderAccount?: string | null;
  onPaymentSubmitted: () => void;
}

export default function ManualPaymentCard({
  orderId,
  orderStatus,
  totalAmount,
  paymentStatus,
  paymentReferenceNumber,
  paymentSubmittedAt,
  paymentProofUrl,
  paymentSenderAccount,
  onPaymentSubmitted,
}: ManualPaymentCardProps) {
  const t = useT(paymentsMessages);
  const tc = useT(commonMessages);
  const [details, setDetails] = useState<SellerPaymentDetails | null>(null);
  const [loading, setLoading] = useState(true);
  // Why the kitchen's account details could not be read: without them the customer would be told only "please transfer Rs X",
  // with nobody to send it to.
  const [loadError, setLoadError] = useState<unknown>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Modal & Form State
  const [showSubmitModal, setShowSubmitModal] = useState(false);
  const [selectedProvider, setSelectedProvider] = useState<string>('');
  const [transactionId, setTransactionId] = useState('');
  const [senderName, setSenderName] = useState('');
  const [senderAccount, setSenderAccount] = useState('');
  const [notes, setNotes] = useState('');

  // Screenshot Upload State
  const [screenshotFile, setScreenshotFile] = useState<File | null>(null);
  const [screenshotPreview, setScreenshotPreview] = useState<string | null>(null);
  const [uploadedProofUrl, setUploadedProofUrl] = useState<string | null>(null);
  const [uploadingImage, setUploadingImage] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [submittedLocal, setSubmittedLocal] = useState(false);
  const [localTid, setLocalTid] = useState('');
  const [localMethod, setLocalMethod] = useState('');
  // The picture just sent, from this browser: the upload answers with a private reference no page can open, and the link
  // to the stored one comes with the order.
  const [localProofPreview, setLocalProofPreview] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  // Which upload is current: a removed (or replaced) screenshot's late response must not re-attach it.
  const uploadToken = useRef(0);
  const { showToast } = useToast();

  const loadDetails = async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await orderService.getSellerPaymentDetails(orderId);
      if (res.data) {
        setDetails(res.data);
        if (res.data.accounts && res.data.accounts.length > 0) {
          // Default to first account provider
          setSelectedProvider(res.data.accounts[0].provider);
        }
      }
    } catch (err) {
      console.error('Failed to load seller payment details:', err);
      setLoadError(err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadDetails();
  }, [orderId, orderStatus]);

  const copyToClipboard = (text: string, key: string) => {
    // Copying can be refused (no permission, or a page not served over https): say so instead of "copied".
    void Promise.resolve()
      .then(() => navigator.clipboard.writeText(text))
      .then(
        () => {
          setCopiedKey(key);
          showToast(t('copiedClipboard'), 'success');
          setTimeout(() => setCopiedKey(null), 2500);
        },
        () => showToast(tc('copyFailed'), 'error'),
      );
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (!file.type.startsWith('image/')) {
      showToast(t('invalidImage'), 'warning');
      return;
    }

    if (file.size > 10 * 1024 * 1024) {
      showToast(t('imageTooBig'), 'warning');
      return;
    }

    setScreenshotFile(file);
    setUploadedProofUrl(null);
    const token = ++uploadToken.current;

    // Create local preview immediately
    const reader = new FileReader();
    reader.onload = (event) => {
      const dataUrl = event.target?.result as string;
      setScreenshotPreview(dataUrl);
    };
    reader.readAsDataURL(file);

    // Asynchronously upload to backend
    setUploadingImage(true);
    try {
      const formData = new FormData();
      formData.append('proof', file);
      const res = await apiClient.post('/upload/payment-proof', formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
      });
      if (token === uploadToken.current && res.data?.success && res.data.data?.url) {
        setUploadedProofUrl(res.data.data.url);
      }
    } catch (err) {
      console.warn('Payment proof upload failed:', err);
      if (token !== uploadToken.current) return;
      setScreenshotFile(null);
      setScreenshotPreview(null);
      showToast(t('uploadFailed'), 'error');
    } finally {
      if (token === uploadToken.current) setUploadingImage(false);
    }
  };

  const removeScreenshot = () => {
    uploadToken.current++;
    setUploadingImage(false);
    setScreenshotFile(null);
    setScreenshotPreview(null);
    setUploadedProofUrl(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const handleSubmitPayment = async (e: React.FormEvent) => {
    e.preventDefault();

    // Friendly validation: user can provide screenshot OR TID OR simply indicate transfer
    // Only a proof that actually uploaded: the local preview is a base64 data URL
    // (up to the full image size) which the server rejects and must never be sent.
    const activeProofUrl = uploadedProofUrl || undefined;
    const cleanTid = transactionId.trim();

    if (!cleanTid && !activeProofUrl) {
      showToast(t('needProof'), 'warning');
      return;
    }

    setSubmitting(true);
    try {
      const activeAccountObj = details?.accounts.find((a) => a.provider === selectedProvider);
      const resolvedMethod = selectedProvider || 'Direct Transfer';
      const referenceToSave = cleanTid || `Sent via ${resolvedMethod} (Proof Attached)`;

      await orderService.submitManualPayment(orderId, {
        referenceNumber: referenceToSave,
        senderName: senderName.trim() || undefined,
        senderAccount: senderAccount.trim() || activeAccountObj?.accountNumber || selectedProvider || undefined,
        proofUrl: activeProofUrl,
        notes: notes.trim()
          ? `${resolvedMethod}: ${notes.trim()}`
          : `Payment sent to kitchen via ${resolvedMethod}`,
      });

      showToast(t('proofSubmittedToast'), 'success');
      setLocalTid(referenceToSave);
      setLocalMethod(resolvedMethod);
      setLocalProofPreview(activeProofUrl ? screenshotPreview : null);
      setSubmittedLocal(true);
      setShowSubmitModal(false);
      onPaymentSubmitted();
    } catch (err) {
      const msg = apiErrorMessage(err, t('submitFailed'));
      showToast(msg, 'error');
    } finally {
      setSubmitting(false);
    }
  };

  const providerIcon = (provider: string) => {
    const p = provider.toLowerCase();
    if (p.includes('jazz')) {
      return Smartphone;
    }
    if (p.includes('easy') || p.includes('paisa')) {
      return Wallet;
    }
    if (p.includes('alfalah') || p.includes('bank') || p.includes('raast')) {
      return Landmark;
    }
    return CreditCard;
  };

  // If order is already confirmed as paid, show clean verified card
  if (paymentStatus === 'paid') {
    return (
      <div className="bg-brand-soft text-brand-soft-ink rounded-2xl p-4 flex items-start gap-3">
        <CheckCircle2 className="mt-0.5 w-5 h-5 shrink-0" aria-hidden />
        <div>
          <h2 className="text-base font-semibold">{t('paidTitle')}</h2>
          <p className="text-sm">
            {t('paidText', { amount: formatPrice(totalAmount) })}
          </p>
        </div>
      </div>
    );
  }

  // If buyer has submitted payment proof and it's awaiting verification
  if (paymentStatus === 'payment_submitted' || submittedLocal) {
    const tidToDisplay = paymentReferenceNumber || localTid;
    const proofToDisplay = paymentProofUrl || localProofPreview;
    const methodToDisplay = paymentSenderAccount || localMethod;

    return (
      <section className="border-b border-line pb-6 space-y-3">
        <div className="bg-accent-soft text-accent-soft-ink rounded-2xl p-4 flex items-start gap-3">
          <Clock className="mt-0.5 w-5 h-5 shrink-0" aria-hidden />
          <div>
            <h2 className="text-base font-semibold">{t('proofSubmitted')}</h2>
            <p className="text-sm font-medium">{t('awaitingVerification')}</p>
            <p className="mt-1 text-sm">{t('notifiedText')}</p>
          </div>
        </div>

        <div className="divide-y divide-line">
          <div className="flex items-center justify-between flex-wrap gap-2 pb-3">
            <div>
              <span className="text-sm text-muted block">
                {t('refMethod')}
              </span>
              <span className="text-base font-semibold text-ink">
                {tidToDisplay ? <span data-ltr>{tidToDisplay}</span> : methodToDisplay ? t('transferredVia', { method: methodToDisplay }) : t('receiptAttached')}
              </span>
            </div>

            {tidToDisplay && !tidToDisplay.includes('(') && (
              <Button type="button" variant="outline" size="sm" onClick={() => copyToClipboard(tidToDisplay, 'tid')} title={t('copyReference')}>
                {copiedKey === 'tid' ? <Check className="w-4 h-4 text-brand-ink" aria-hidden /> : <Copy className="w-4 h-4" aria-hidden />}
                {t('copy')}
              </Button>
            )}
          </div>

          {proofToDisplay && (
            <div className="pt-3 flex items-center gap-3">
              <div className="w-14 h-14 rounded-xl border border-line overflow-hidden bg-raised flex items-center justify-center flex-shrink-0">
                <img
                  src={proofToDisplay}
                  alt={t('receiptAlt')}
                  className={`w-full h-full object-cover ${paymentProofUrl ? 'cursor-pointer hover:opacity-90' : ''}`}
                  onClick={paymentProofUrl ? () => openExternal(paymentProofUrl) : undefined}
                />
              </div>
              <div className="text-sm">
                <span className="font-semibold text-ink block">{t('screenshotAttached')}</span>
                {paymentProofUrl && (
                  <ExternalLink href={paymentProofUrl} className="inline-flex min-h-11 items-center text-brand-ink hover:underline font-semibold">
                    {t('viewReceipt')}
                  </ExternalLink>
                )}
              </div>
            </div>
          )}
        </div>
      </section>
    );
  }

  if (details?.awaitingAcceptance) {
    return (
      <div className="bg-raised rounded-2xl p-4 flex items-start gap-3">
        <Clock className="mt-0.5 w-5 h-5 shrink-0 text-muted" aria-hidden />
        <div>
          <h2 className="text-base font-semibold text-ink">{t('awaitingAcceptTitle', { name: details.sellerName || t('kitchen') })}</h2>
          <p className="text-sm text-muted">{t('awaitingAcceptText', { amount: formatPrice(totalAmount) })}</p>
        </div>
      </div>
    );
  }

  return (
    <section className="border-b border-line pb-6 space-y-4">
      <div>
        <h2 className="text-lg font-semibold text-ink">{t('payDirectlyTo', { name: details?.sellerName || t('kitchen') })}</h2>
        <p className="text-sm text-muted">
          {richText(t('transferExact'), { amount: <span className="font-semibold text-ink">{formatPrice(totalAmount)}</span> })}
        </p>
      </div>

      {loading ? (
        <div role="status" className="flex items-center gap-2 py-4 text-sm text-muted">
          <span className="w-4 h-4 border-2 border-brand border-t-transparent rounded-full animate-spin" aria-hidden />
          {t('fetchingAccounts')}
        </div>
      ) : loadError && !details ? (
        <LoadError compact error={loadError} onRetry={loadDetails} title={t('accountsLoadFailed')} />
      ) : details?.accounts && details.accounts.length > 0 ? (
        <ul className="divide-y divide-line border-y border-line">
          {details.accounts.map((acc: SellerPaymentAccount, idx: number) => {
            const ProviderIcon = providerIcon(acc.provider);
            return (
              <li key={idx} className="flex items-center gap-3 py-3">
                <ProviderIcon className="w-5 h-5 text-muted shrink-0" aria-hidden />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm text-muted">
                    <bdi>{acc.provider}</bdi>
                    {acc.accountTitle && <> · <bdi>{acc.accountTitle}</bdi></>}
                  </p>
                  <p className="break-all text-base font-semibold tabular-nums text-ink"><span data-ltr>{acc.accountNumber}</span></p>
                </div>
                <Button type="button" variant="outline" size="sm" className="shrink-0" onClick={() => copyToClipboard(acc.accountNumber, `acc-${idx}`)}>
                  {copiedKey === `acc-${idx}` ? <Check className="w-4 h-4 text-brand-ink" aria-hidden /> : <Copy className="w-4 h-4" aria-hidden />}
                  {copiedKey === `acc-${idx}` ? t('copied') : t('copy')}
                </Button>
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="text-sm">
          <p className="font-semibold text-ink">{t('directTransfer')}</p>
          <p className="text-muted">
            {t('pleaseTransfer', { amount: formatPrice(totalAmount) })}
          </p>
        </div>
      )}

      <Button type="button" onClick={() => setShowSubmitModal(true)} className="w-full">
        {t('iHavePaid')}
      </Button>

      {showSubmitModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 animate-in fade-in duration-200">
          <div className="relative w-full max-w-lg bg-surface rounded-2xl shadow-[var(--shadow-hover)] border border-line overflow-hidden flex flex-col max-h-[92vh]">
            {/* Modal Header */}
            <div className="ps-6 pe-3 py-3 flex items-center justify-between border-b border-line">
              <div>
                <h2 className="text-lg font-semibold text-ink">{t('submitProof')}</h2>
                <p className="text-sm text-muted">
                  {richText(t('orderTotal'), { amount: <strong className="text-ink">{formatPrice(totalAmount)}</strong> })}
                </p>
              </div>
              <button
                onClick={() => setShowSubmitModal(false)}
                aria-label={tc('close')}
                className="size-11 shrink-0 rounded-xl text-muted hover:bg-raised hover:text-ink flex items-center justify-center transition-colors"
              >
                <X className="w-5 h-5" aria-hidden />
              </button>
            </div>

            {/* Modal Form */}
            <form onSubmit={handleSubmitPayment} className="p-4 sm:p-6 space-y-4 overflow-y-auto">
              {/* Account Selection */}
              <div>
                <label className="block text-sm font-medium text-ink mb-2">
                  {t('whichAccount')} <span className="text-brand-ink">*</span>
                </label>
                {details?.accounts && details.accounts.length > 0 ? (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {details.accounts.map((acc, i) => {
                      const isSelected = selectedProvider === acc.provider;
                      const ProviderIcon = providerIcon(acc.provider);
                      return (
                        <button
                          key={i}
                          type="button"
                          onClick={() => setSelectedProvider(acc.provider)}
                          aria-pressed={isSelected}
                          className={`p-3 rounded-xl border text-start transition-colors flex items-center gap-2.5 ${
                            isSelected ? 'border-brand bg-brand-soft text-brand-soft-ink' : 'border-line-strong text-ink hover:bg-raised'
                          }`}
                        >
                          <ProviderIcon className="w-4 h-4 shrink-0" aria-hidden />
                          <div className="min-w-0 flex-1">
                            <span className="text-sm font-semibold block truncate">
                              {acc.provider}
                            </span>
                            <span className="text-xs tabular-nums block truncate"><bdi dir="ltr">{acc.accountNumber}</bdi></span>
                          </div>
                          {isSelected && <Check className="w-4 h-4 shrink-0" aria-hidden />}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <div className="text-sm text-muted">
                    {t('transferredTo', { name: details?.sellerName || t('kitchen') })}
                  </div>
                )}
              </div>

              {/* Screenshot Upload Dropzone */}
              <div>
                <p className="text-sm font-medium text-ink mb-1.5">
                  {t('screenshotLabel')} <span className="text-muted font-normal">{t('recommended')}</span>
                </p>

                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  onChange={handleFileChange}
                  className="hidden"
                />

                {!screenshotPreview ? (
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="w-full rounded-xl border border-dashed border-line-strong p-5 text-center transition-colors hover:border-brand hover:bg-raised"
                  >
                    <UploadCloud className="mx-auto mb-1.5 w-5 h-5 text-muted" aria-hidden />
                    <span className="block text-sm font-semibold text-ink">{t('tapToUpload')}</span>
                    <span className="block text-xs text-muted">{t('supportsFormats')}</span>
                  </button>
                ) : (
                  <div className="flex items-center gap-3">
                    <div className="w-16 h-16 rounded-xl border border-line overflow-hidden bg-surface flex-shrink-0 flex items-center justify-center">
                      <img
                        src={screenshotPreview}
                        alt={t('previewAlt')}
                        className="w-full h-full object-cover"
                      />
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-semibold text-ink truncate">
                        {screenshotFile?.name || 'receipt-screenshot.png'}
                      </p>
                      <p className="text-sm text-brand-ink flex items-center gap-1">
                        {uploadingImage ? (
                          <>
                            <span className="w-2.5 h-2.5 border-2 border-brand border-t-transparent rounded-full animate-spin" />
                            <span>{t('uploadingScreenshot')}</span>
                          </>
                        ) : (
                          <>
                            <Check className="w-3 h-3" aria-hidden />
                            <span>{t('screenshotReady')}</span>
                          </>
                        )}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={removeScreenshot}
                      className="size-11 shrink-0 rounded-xl text-muted hover:bg-red-50 hover:text-red-700 flex items-center justify-center transition-colors"
                      title={t('removeImage')}
                      aria-label={t('removeImage')}
                    >
                      <X className="w-4 h-4" aria-hidden />
                    </button>
                  </div>
                )}
              </div>

              {/* TID / Reference Number (Optional if screenshot is attached) */}
              <div>
                <label htmlFor="transfer-tid" className="block text-sm font-medium text-ink mb-1.5">
                  {t('tidLabel')} <span className="text-muted font-normal">{t('optionalIfScreenshot')}</span>
                </label>
                <input
                  id="transfer-tid"
                  type="text"
                  value={transactionId}
                  onChange={(e) => setTransactionId(e.target.value)}
                  placeholder={t('tidPlaceholder')}
                  dir="ltr"
                  className="w-full min-h-11 px-4 py-2.5 border border-line-strong rounded-xl bg-surface text-ink text-base sm:text-sm focus:outline-none focus:ring-2 focus:ring-brand/30 focus:border-brand"
                />
              </div>

              {/* Sender Details (Optional) */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="transfer-sender" className="block text-sm font-medium text-ink mb-1.5">
                    {t('senderName')} <span className="text-muted font-normal">{t('optional')}</span>
                  </label>
                  <input
                    id="transfer-sender"
                    type="text"
                    value={senderName}
                    onChange={(e) => setSenderName(e.target.value)}
                    placeholder={t('senderNamePlaceholder')}
                    className="w-full min-h-11 px-4 py-2.5 border border-line-strong rounded-xl bg-surface text-ink text-base sm:text-sm focus:outline-none focus:ring-2 focus:ring-brand/30 focus:border-brand"
                  />
                </div>
                <div>
                  <label htmlFor="transfer-mobile" className="block text-sm font-medium text-ink mb-1.5">
                    {t('senderMobile')} <span className="text-muted font-normal">{t('optional')}</span>
                  </label>
                  <input
                    id="transfer-mobile"
                    type="text"
                    value={senderAccount}
                    onChange={(e) => setSenderAccount(e.target.value)}
                    placeholder={t('senderMobilePlaceholder')}
                    dir="ltr"
                    className="w-full min-h-11 px-4 py-2.5 border border-line-strong rounded-xl bg-surface text-ink text-base sm:text-sm focus:outline-none focus:ring-2 focus:ring-brand/30 focus:border-brand"
                  />
                </div>
              </div>

              {/* Modal Actions */}
              <div className="pt-2 flex gap-3">
                <Button type="submit" disabled={submitting || uploadingImage || (!transactionId.trim() && !uploadedProofUrl)} className="flex-1">
                  {submitting ? t('submitting') : t('submitVerification')}
                </Button>
                <Button type="button" variant="outline" onClick={() => setShowSubmitModal(false)}>
                  {tc('cancel')}
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}
    </section>
  );
}
