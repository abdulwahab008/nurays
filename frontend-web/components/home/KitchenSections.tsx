'use client';

/** The home page's kitchens: trending now, and the list of kitchens with its states. */
import Link from 'next/link';
import { Flame, ChevronRight, ChefHat, Heart, Clock, ShieldCheck, MapPin, Star, Bike } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { CoverImage } from '@/components/ui/CoverImage';
import { useT } from '@/lib/i18n';
import { homeMessages } from '@/lib/i18n/messages/home';
import { countLabel } from '@/lib/home-feed';
import { formatCount, type HomeKitchen, type LoadState } from '@/lib/home-filters';
import { KitchenCardSkeleton, RetryButton, SectionNotice } from './HomeStates';

type ToggleFavorite = (kitchenId: string, e: React.MouseEvent) => void;

/** One column of divided rows on a phone, a grid of cards from `sm`. */
export const KITCHEN_LIST = 'grid grid-cols-1 max-sm:border-b max-sm:border-line sm:grid-cols-2 sm:gap-6 lg:grid-cols-3';

/** Most ordered from right now (recent orders count most; see backend utils/ranking.ts). Hidden until there is real recent demand. */
export function TrendingKitchens({ kitchens: trendingKitchens }: { kitchens: HomeKitchen[] }) {
  const t = useT(homeMessages);
  if (trendingKitchens.length === 0) return null;
  return (
    <section className="max-w-[1280px] mx-auto px-4 sm:px-8 pt-6" data-testid="trending-kitchens">
      <div className="mb-3">
        <h3 className="text-lg sm:text-[22px] font-semibold text-ink tracking-tight flex items-center gap-1.5">
          <Flame className="w-5 h-5 text-brand-ink" />
          {t('trendingKitchens')}
        </h3>
        <p className="text-xs text-muted font-medium mt-0.5">{t('trendingKitchensSub')}</p>
      </div>
      <div className="flex items-stretch gap-3 overflow-x-auto scrollbar-none py-1 px-0.5">
        {trendingKitchens.map((k, i) => (
          <Link
            key={k.id}
            href={k.href}
            className="flex-shrink-0 w-56 flex items-center gap-3 p-2.5 rounded-2xl bg-surface border border-line hover:border-line-strong transition-colors group"
          >
            <span className="w-6 text-center text-lg font-semibold text-brand-ink">{i + 1}</span>
            <div className="relative w-12 h-12 rounded-full overflow-hidden border border-line flex-shrink-0">
              <CoverImage src={k.avatar || k.coverPhoto} alt={k.name} label={k.name} size="sm" className="w-full h-full" />
            </div>
            <div className="min-w-0">
              <span className="block text-sm font-bold text-ink truncate group-hover:text-brand-ink">{k.name}</span>
              <span className="block text-[11px] text-muted truncate">
                {[k.rating ? `★ ${k.rating}` : t('newBadge'), k.statusLabel].filter(Boolean).join(' · ')}
              </span>
            </div>
          </Link>
        ))}
      </div>
    </section>
  );
}

/** A kitchen: a row with a thumbnail on a phone, a card under its cover photo from `sm`. */
export function KitchenCard({
  kitchen,
  isFav,
  onToggleFavorite,
}: {
  kitchen: HomeKitchen;
  isFav: boolean;
  onToggleFavorite: ToggleFavorite;
}) {
  const t = useT(homeMessages);
  // The real rating, or "New" before any reviews: beside the name on a card, in the line under it on a phone row.
  const rating = kitchen.rating ? (
    <span
      className="flex-shrink-0 flex items-center gap-1 text-sm font-semibold text-ink"
      title={countLabel(t, kitchen.reviewsCount, 'reviewsOne', 'reviewsMany')}
    >
      <Star className="w-4 h-4 fill-accent text-accent" aria-hidden />
      <span>{kitchen.rating}</span>
      <span className="text-xs font-semibold text-muted">({formatCount(kitchen.reviewsCount)})</span>
    </span>
  ) : (
    <span className="flex-shrink-0 px-2 py-0.5 rounded-full bg-accent-soft text-accent-soft-ink text-[11px] font-semibold">
      {t('newBadge')}
    </span>
  );
  // Deal: only when one of its dishes is really discounted.
  const deal = kitchen.deal && <span className="px-2.5 py-1 rounded-full bg-accent text-on-accent text-[11px] font-semibold">{kitchen.deal}</span>;

  return (
    <div className="group relative flex items-center gap-3 border-t border-line py-3 sm:flex-col sm:items-stretch sm:gap-0 sm:overflow-hidden sm:rounded-[20px] sm:border sm:bg-surface sm:py-0 sm:transition-colors sm:hover:border-line-strong">
      {/* The kitchen's own cover photo, nothing laid over it but the deal and the heart */}
      <div className="relative size-18 shrink-0 overflow-hidden rounded-[14px] bg-raised sm:aspect-[16/10] sm:h-auto sm:w-full sm:rounded-none">
        <CoverImage
          src={kitchen.coverPhoto}
          alt={kitchen.name}
          label={kitchen.name}
          size="md"
          className="w-full h-full"
        />
        {deal && <span className="absolute top-3 start-3 max-sm:hidden">{deal}</span>}
      </div>

      <div className="flex min-w-0 flex-1 flex-col gap-1 sm:gap-2 sm:p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="text-base font-semibold text-ink flex items-center gap-1 min-w-0">
              <Link
                href={kitchen.href}
                className="truncate after:absolute after:inset-0 sm:after:rounded-[20px] focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-brand"
              >
                {kitchen.name}
              </Link>
              {/* Every listed kitchen is verified */}
              <ShieldCheck className="w-4 h-4 shrink-0 text-brand-ink" aria-label={kitchen.badge} />
            </h3>
            {(kitchen.chef || kitchen.area) && (
              <p className="text-[13px] text-muted truncate flex items-center gap-1 max-sm:hidden">
                {kitchen.chef && <span>{kitchen.chef}</span>}
                {kitchen.chef && kitchen.area && <span aria-hidden>·</span>}
                {kitchen.area && (
                  <>
                    <MapPin className="w-3 h-3 inline flex-shrink-0" aria-hidden />
                    <span>{kitchen.area}</span>
                  </>
                )}
              </p>
            )}
          </div>
          <div className="max-sm:hidden">{rating}</div>
        </div>

        {/* The meal categories the kitchen chose */}
        {kitchen.cuisine.length > 0 && <p className="text-[13px] text-muted truncate">{kitchen.cuisine.join(' · ')}</p>}

        <div className="mt-auto flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs font-semibold sm:pt-1">
          <div className="sm:hidden">{rating}</div>
          {deal && <span className="sm:hidden">{deal}</span>}
          {/* Open or closed, from the kitchen's real schedule */}
          {kitchen.statusLabel && (
            <span className="flex items-center gap-1.5">
              <span
                className={`px-2 py-0.5 rounded-full font-semibold ${
                  kitchen.isOpen ? 'bg-brand-soft text-brand-soft-ink' : 'bg-raised text-muted'
                }`}
              >
                {kitchen.statusLabel}
              </span>
              {kitchen.isOpen && kitchen.closesAt && <span className="text-muted max-sm:hidden">{t('closesAt', { time: kitchen.closesAt })}</span>}
              {!kitchen.isOpen && kitchen.opensAt && <span className="text-muted">{t('opensAt', { time: kitchen.opensAt })}</span>}
            </span>
          )}
          {kitchen.prepMinutes != null && (
            <span className="flex items-center gap-1 text-muted max-sm:hidden">
              <Clock className="w-3.5 h-3.5" aria-hidden />
              <span>{t('minPrep', { n: kitchen.prepMinutes })}</span>
            </span>
          )}
          {kitchen.deliveryFee && (
            <span className="flex items-center gap-1 text-muted">
              <Bike className="w-3.5 h-3.5" aria-hidden />
              <span>{kitchen.deliveryFee}</span>
            </span>
          )}
          {kitchen.minOrder && <span className="text-muted max-sm:hidden">{t('minOrder', { amount: kitchen.minOrder })}</span>}
        </div>
      </div>

      {/* 36px to look at, 44px to tap: at the end of a phone row, over the photo on a card */}
      <button
        type="button"
        onClick={(e) => onToggleFavorite(kitchen.id, e)}
        className="relative z-10 flex h-11 w-11 shrink-0 items-center justify-center sm:absolute sm:top-1 sm:end-1"
        aria-label={isFav ? t('removeSaved') : t('saveFav')}
        aria-pressed={isFav}
      >
        <span className="flex h-9 w-9 items-center justify-center rounded-full sm:bg-surface/95 sm:shadow-xs">
          <Heart className={`h-5 w-5 transition-colors sm:h-4 sm:w-4 ${isFav ? 'fill-red-500 text-red-500' : 'text-muted'}`} aria-hidden />
        </span>
      </button>
    </div>
  );
}

/** Every verified kitchen the filters let through, or why there are none: loading, could not load, none yet, none match. */
export function KitchenGrid({
  title,
  areaPrompt,
  kitchens,
  filteredKitchens,
  state,
  onRetry,
  onClearFilters,
  isAuthenticated,
  favoriteKitchenIds,
  onToggleFavorite,
}: {
  /** The heading; "Home kitchens" when no area is chosen. */
  title?: string;
  /** Shown above the kitchens while no area is chosen: they are then every kitchen, not the ones that deliver to you. */
  areaPrompt?: { text: string; action: string; onChoose: () => void };
  kitchens: HomeKitchen[];
  filteredKitchens: HomeKitchen[];
  state: LoadState;
  onRetry: () => void;
  onClearFilters: () => void;
  isAuthenticated: boolean;
  favoriteKitchenIds: Set<string>;
  onToggleFavorite: ToggleFavorite;
}) {
  const t = useT(homeMessages);
  return (
    <section id="kitchens" className="max-w-[1280px] mx-auto px-4 sm:px-8 pt-2 pb-6 scroll-mt-[calc(var(--header-offset)+4.5rem)]">
      <div className="flex items-end justify-between gap-3 mb-2 sm:mb-4">
        <h2 className="text-[22px] sm:text-[28px] font-semibold text-ink tracking-tight">{title ?? t('browseHomeKitchens')}</h2>
        <Link href="/kitchens" className="shrink-0 min-h-11 text-sm font-bold text-brand-ink hover:underline flex items-center gap-1">
          <span>{t('viewAll')}</span>
          <ChevronRight className="rtl:-scale-x-100 w-4 h-4" aria-hidden />
        </Link>
      </div>

      {areaPrompt && (
        <div className="mb-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-2xl bg-brand-soft p-4">
          <p className="flex items-start gap-2 text-sm text-brand-soft-ink">
            <MapPin className="w-4 h-4 mt-0.5 shrink-0" aria-hidden />
            <span>{areaPrompt.text}</span>
          </p>
          <Button onClick={areaPrompt.onChoose} className="h-11 shrink-0 rounded-xl">
            {areaPrompt.action}
          </Button>
        </div>
      )}

      {state === 'loading' ? (
        <div role="status" className={KITCHEN_LIST}>
          <span className="sr-only">{t('loadingKitchens')}</span>
          {Array.from({ length: 6 }, (_, i) => (
            <KitchenCardSkeleton key={i} />
          ))}
        </div>
      ) : state === 'error' ? (
        <SectionNotice role="alert" title={t('kitchensError')} message={t('checkConnection')} action={<RetryButton onClick={onRetry} />} />
      ) : kitchens.length === 0 ? (
        <SectionNotice
          title={t('noKitchens')}
          message={t('noKitchensBody')}
          action={
            <Link
              href="/sellers/register"
              className="inline-flex items-center gap-1.5 bg-ink hover:bg-ink/90 text-page px-3.5 py-2 rounded-xl text-xs font-semibold transition-colors shadow-sm"
            >
              <ChefHat className="w-3.5 h-3.5" />
              <span>{t('openHomeKitchen')}</span>
            </Link>
          }
        />
      ) : filteredKitchens.length === 0 ? (
        <SectionNotice
          title={t('noMatch')}
          message={t('noMatchBody')}
          action={
            <button
              type="button"
              onClick={onClearFilters}
              className="inline-flex items-center gap-1.5 bg-ink hover:bg-ink/90 text-page px-3.5 py-2 rounded-xl text-xs font-semibold transition-colors shadow-sm"
            >
              {t('clearFilters')}
            </button>
          }
        />
      ) : (
        <div className={KITCHEN_LIST}>
          {filteredKitchens.map((kitchen) => (
            <KitchenCard
              key={kitchen.id}
              kitchen={kitchen}
              isFav={isAuthenticated && favoriteKitchenIds.has(kitchen.id)}
              onToggleFavorite={onToggleFavorite}
            />
          ))}
        </div>
      )}
    </section>
  );
}
