'use client';

/**
 * The night band at the top of the home page, joined to the header above it. A signed-in customer gets the question; a
 * visitor gets what Nuray is, the two ways in (kitchens or dishes) and, on a desktop, the real photos of up to three
 * popular dishes. On a phone the band also carries the search box, which the header has from `sm`.
 */
import { useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ChevronRight, Search } from 'lucide-react';
import { CoverImage } from '@/components/ui/CoverImage';
import { useT } from '@/lib/i18n';
import { homeMessages } from '@/lib/i18n/messages/home';
import { siteMessages } from '@/lib/i18n/messages/site';
import type { HomeDish } from '@/lib/home-filters';

function PhoneSearch() {
  const t = useT(siteMessages);
  const router = useRouter();
  const [query, setQuery] = useState('');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const q = query.trim();
    if (q) router.push(`/products?search=${encodeURIComponent(q)}`);
  };
  return (
    <form role="search" onSubmit={submit} className="mt-4 sm:hidden">
      <label className="relative flex items-center">
        <span className="sr-only">{t('searchLabel')}</span>
        <Search className="pointer-events-none absolute start-3.5 h-[18px] w-[18px] text-muted" aria-hidden />
        <input
          type="search"
          enterKeyHint="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('searchPlaceholder')}
          className="h-12 w-full rounded-xl border border-line bg-raised ps-11 pe-4 text-base font-medium text-ink outline-none placeholder:text-muted focus:border-brand focus:ring-3 focus:ring-brand/30"
        />
      </label>
    </form>
  );
}

export default function HomeHero({ dishes, signedIn }: { dishes: HomeDish[]; signedIn: boolean }) {
  const t = useT(homeMessages);
  const shown = signedIn ? [] : dishes.filter((d) => d.photo).slice(0, 3);
  return (
    <section className="night rounded-b-3xl bg-surface text-ink">
      <div className="mx-auto max-w-[1280px] px-4 pt-3 pb-5 sm:px-8 sm:pt-8 sm:pb-10">
        {signedIn ? (
          <h1 className="text-[28px] leading-8 font-bold tracking-tight sm:text-4xl rtl:leading-[1.7]">{t('heroTitlePhone')}</h1>
        ) : (
          <div className={`grid items-center gap-8 ${shown.length ? 'lg:grid-cols-[6fr_5fr]' : ''}`}>
            <div className="flex flex-col gap-4 sm:gap-5">
              <p className="text-sm font-medium text-brand-ink">{t('heroBadge')}</p>
              <h1 className="text-[28px] leading-[1.15] font-bold tracking-tight sm:text-5xl sm:leading-[1.05] lg:text-[56px] rtl:leading-[1.7] sm:rtl:leading-[1.7]">
                <span className="sm:hidden">{t('heroTitlePhone')}</span>
                <span className="hidden sm:inline">{t('heroTitle')}</span>
              </h1>
              <p className="max-w-[560px] text-[15px] leading-relaxed text-muted sm:text-lg">{t('heroBody')}</p>
              <div className="flex flex-wrap gap-3 pt-1">
                <a href="#kitchens" className="inline-flex h-12 items-center gap-1.5 rounded-xl bg-brand px-5 text-[15px] font-semibold text-on-brand transition-colors hover:bg-brand-500">
                  {t('heroFind')}
                  <ChevronRight className="h-4 w-4 rtl:-scale-x-100" aria-hidden />
                </a>
                <Link href="/products?view=dishes" className="inline-flex h-12 items-center rounded-xl border border-line-strong px-5 text-[15px] font-bold text-ink transition-colors hover:bg-raised">
                  {t('heroDishes')}
                </Link>
              </div>
            </div>

            {shown.length > 0 && (
              <div className="hidden h-[400px] grid-cols-2 grid-rows-2 gap-4 lg:grid" aria-hidden>
                {shown.map((d, i) => (
                  <Link
                    key={d.id}
                    href={`/products/${d.id}`}
                    tabIndex={-1}
                    className={`relative overflow-hidden rounded-2xl bg-raised ${i === 0 ? 'row-span-2' : ''} ${shown.length === 2 && i === 1 ? 'row-span-2' : ''}`}
                  >
                    <CoverImage src={d.photo} alt="" label={d.name} size="lg" className="h-full w-full" />
                    <span className="absolute start-3 end-3 bottom-3 rounded-2xl bg-surface/95 px-3 py-2 shadow-[var(--shadow-card)]">
                      <span className="block truncate text-sm font-semibold text-ink">{d.name}</span>
                      <span className="block truncate text-xs text-muted">{t('heroFrom', { kitchen: d.kitchenName })}</span>
                    </span>
                  </Link>
                ))}
              </div>
            )}
          </div>
        )}
        <PhoneSearch />
      </div>
    </section>
  );
}
