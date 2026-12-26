'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { DashboardLayout } from '@/components/layout/DashboardShell';
import { favoriteService, FavoriteSellerItem } from '@/lib/services/favorite.service';
import { useCommunityStore } from '@/lib/store/community-store';
import { useToast } from '@/components/ui/toast';
import { LoadError } from '@/components/ui/LoadError';
import { displayRating, formatPrice } from '@/lib/utils';
import { KITCHEN_LIST, KitchenCard } from '@/components/home/KitchenSections';
import type { HomeKitchen } from '@/lib/home-filters';
import { quoteOf, quoteParams, type DeliveryQuote, type QuotedSeller } from '@/components/marketplace/delivery-quote';
import type { ApiResponse } from '@/lib/api-client';
import { useT } from '@/lib/i18n';
import { useAuthStore, hasSession } from '@/lib/store/auth-store';
import { apiClient } from '@/lib/api-client';
import { loginUrlHere } from '@/lib/auth-redirect';
import { browseMessages, businessTypeKey } from '@/lib/i18n/messages/browse';
import { useShallow } from 'zustand/react/shallow';

export default function FavoritesPage() {
  const router = useRouter();
  const { isAuthenticated } = useAuthStore(useShallow((s) => ({ isAuthenticated: s.isAuthenticated })));
  const [favorites, setFavorites] = useState<FavoriteSellerItem[]>([]);
  const [loading, setLoading] = useState(true);
  // Why the list could not be read; shown instead of "no favourites yet", which would be untrue.
  const [loadError, setLoadError] = useState<unknown>(null);
  const { selectedCommunity } = useCommunityStore(useShallow((s) => ({ selectedCommunity: s.selectedCommunity })));
  const { showToast } = useToast();
  const t = useT(browseMessages);
  // Each saved kitchen's delivery fee and time to the chosen area, as on the kitchens page.
  const [quotes, setQuotes] = useState<Record<string, DeliveryQuote | null | undefined>>({});
  const areaId = selectedCommunity?.id ?? null;
  useEffect(() => {
    if (!areaId) return;
    let cancelled = false;
    apiClient
      .get<ApiResponse<QuotedSeller[]>>('/sellers', { params: { limit: 50, ...quoteParams(areaId) } })
      .then((res) => {
        if (!cancelled) setQuotes(Object.fromEntries((res.data?.data ?? []).map((k) => [k.id, k.delivery])));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [areaId]);

  const fetchFavorites = async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const lat = selectedCommunity?.centerLatitude;
      const lng = selectedCommunity?.centerLongitude;
      const items = await favoriteService.getFavorites(lat, lng);
      setFavorites(items);
    } catch (err: unknown) {
      console.error(err);
      setLoadError(err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    // Signed out: go and sign in, without first asking the server for a list it will refuse.
    if (!hasSession()) {
      router.replace(loginUrlHere());
      return;
    }
    fetchFavorites();
  }, [selectedCommunity, isAuthenticated]);

  const handleRemove = async (sellerId: string, name: string) => {
    try {
      await favoriteService.removeFavorite(sellerId);
      setFavorites((prev) => prev.filter((f) => f.sellerId !== sellerId));
      showToast(t('favRemovedQuoted', { name }), 'info');
    } catch {
      showToast(t('favRemoveFailed'), 'error');
    }
  };

  const quoteLabel = (quote: ReturnType<typeof quoteOf>) => {
    if (!quote) return null;
    if (quote.min == null || quote.max == null) return quote.fee === 0 ? t('freeDelivery') : formatPrice(quote.fee);
    return quote.fee === 0
      ? t('favFreeQuote', { min: quote.min, max: quote.max })
      : t('favQuote', { fee: formatPrice(quote.fee), min: quote.min, max: quote.max });
  };

  const asKitchen = (fav: FavoriteSellerItem): HomeKitchen => {
    const businessKey = businessTypeKey(fav.businessType);
    const business = businessKey ? t(businessKey) : '';
    return {
      id: fav.sellerId,
      name: fav.businessName,
      chef: '',
      area: '',
      rating: displayRating(fav.ratingAverage, fav.totalReviews),
      ratingValue: Number(fav.ratingAverage) || 0,
      reviewsCount: fav.totalReviews,
      prepMinutes: null,
      isOpen: fav.availability.isOpen,
      statusLabel: fav.availability.isOpen ? t('favOpen') : t('closed'),
      closesAt: null,
      opensAt: null,
      deal: null,
      deliveryFee: quoteLabel(quoteOf(quotes[fav.sellerId])),
      offersFreeDelivery: false,
      minOrder: null,
      cuisine: [fav.community?.name, business].filter((word): word is string => !!word),
      coverPhoto: fav.coverImageUrl ?? null,
      avatar: null,
      badge: business,
      hasFrozen: false,
      searchText: '',
      href: `/kitchens/${fav.sellerId}`,
    };
  };

  return (
    <DashboardLayout title={t('favTitle')} subtitle={t('favSubtitle')} userType="customer">
      <div>
        {loading ? (
          <div role="status" className="flex items-center justify-center gap-2 py-16 text-sm text-muted">
            <span className="w-4 h-4 border-2 border-brand border-t-transparent rounded-full animate-spin" aria-hidden />
            {t('favLoading')}
          </div>
        ) : loadError ? (
          <LoadError error={loadError} onRetry={fetchFavorites} title={t('favLoadFailed')} />
        ) : favorites.length === 0 ? (
          <div className="py-12 text-center">
            <p className="text-sm text-muted">{t('favNone')}</p>
            <Link
              href="/kitchens"
              className="mt-4 inline-flex items-center h-11 px-5 rounded-xl border border-line text-sm font-semibold text-ink hover:bg-raised"
            >
              {t('favBrowse')}
            </Link>
          </div>
        ) : (
          <div className={KITCHEN_LIST}>
            {favorites.map((fav) => (
              <KitchenCard key={fav.id} kitchen={asKitchen(fav)} isFav onToggleFavorite={() => void handleRemove(fav.sellerId, fav.businessName)} />
            ))}
          </div>
        )}
      </div>
    </DashboardLayout>
  );
}
