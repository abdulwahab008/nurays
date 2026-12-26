'use client';

/** The home page's one raised card: a kitchen that is open now and one of its dishes, ready to add to the tray. */
import Link from 'next/link';
import { Clock } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { CoverImage } from '@/components/ui/CoverImage';
import { formatPrice } from '@/lib/utils';
import { useT } from '@/lib/i18n';
import { homeMessages } from '@/lib/i18n/messages/home';
import type { CookingNowPick } from '@/lib/home-filters';
import { TrayStepper, type DishTray } from './DishSections';

export function CookingNow({ pick, tray }: { pick: CookingNowPick | null; tray: DishTray }) {
  const t = useT(homeMessages);
  if (!pick) return null;
  const { kitchen, dish } = pick;
  const quantity = tray.quantityOf(dish.id);
  const ready = kitchen.prepMinutes != null ? t('readyInAbout', { n: kitchen.prepMinutes }) : kitchen.statusLabel;
  return (
    <section className="max-w-[1280px] mx-auto px-4 sm:px-8 pt-6" data-testid="cooking-now">
      <h2 className="text-lg sm:text-[22px] font-semibold text-ink tracking-tight mb-3">{t('cookingNow')}</h2>
      <div className="relative flex flex-col overflow-hidden rounded-[20px] border border-line bg-surface shadow-[var(--shadow-card)] sm:min-h-64 sm:flex-row">
        {/* From sm the photo fills the side of the card whatever its own shape, so a long dish name can make the card taller. */}
        <div className="relative aspect-video w-full shrink-0 bg-raised sm:aspect-auto sm:w-[42%]">
          <CoverImage src={dish.photo ?? kitchen.coverPhoto} alt={dish.name} label={dish.name} size="lg" eager className="h-full w-full sm:absolute sm:inset-0" />
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-3 p-4 sm:justify-center sm:gap-4 sm:p-8">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <h3 className="truncate text-lg font-bold text-ink sm:text-2xl">
                <Link
                  href={kitchen.href}
                  className="after:absolute after:inset-0 after:rounded-[20px] focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-brand"
                >
                  {kitchen.name}
                </Link>
              </h3>
              {kitchen.chef && <p className="truncate text-sm text-muted">{t('byChef', { name: kitchen.chef })}</p>}
            </div>
            {ready && (
              <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-brand-soft px-2.5 py-1.5 text-[13px] leading-4 font-semibold text-brand-soft-ink">
                <Clock className="h-3.5 w-3.5" aria-hidden />
                {ready}
              </span>
            )}
          </div>
          <div className="flex items-baseline justify-between gap-3">
            <p className="min-w-0 text-[15px] text-ink sm:text-base">{dish.name}</p>
            <p className="flex shrink-0 items-baseline gap-1.5">
              {dish.originalPrice != null && <span className="text-xs text-muted line-through">{formatPrice(dish.originalPrice)}</span>}
              <span className="text-base font-bold text-ink">{formatPrice(dish.price)}</span>
            </p>
          </div>
          {quantity > 0 ? (
            <div className="relative z-10 self-start">
              <TrayStepper dish={dish} tray={tray} quantity={quantity} />
            </div>
          ) : (
            <Button size="lg" onClick={(e) => tray.add(dish, e)} className="relative z-10 w-full sm:w-auto sm:self-start sm:px-8">
              {t('addToTray')}
            </Button>
          )}
        </div>
      </div>
    </section>
  );
}
