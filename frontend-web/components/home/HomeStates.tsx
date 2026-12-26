'use client';

/** The home page's loading, empty and error states: a section says it could not load, with Try again, never "none". */
import type { ReactNode } from 'react';
import { RefreshCw } from 'lucide-react';
import { useT } from '@/lib/i18n';
import { homeMessages } from '@/lib/i18n/messages/home';

export function SectionNotice({
  title,
  message,
  action,
  role,
}: {
  title: string;
  message?: string;
  action?: ReactNode;
  role?: 'alert' | 'status';
}) {
  return (
    <div role={role} className="rounded-2xl border border-dashed border-line-strong bg-surface px-6 py-10 text-center">
      <p className="text-sm font-bold text-ink">{title}</p>
      {message && <p className="text-xs text-muted font-medium mt-1 max-w-md mx-auto">{message}</p>}
      {action && <div className="mt-4 flex justify-center">{action}</div>}
    </div>
  );
}

export function RetryButton({ onClick }: { onClick: () => void }) {
  const t = useT(homeMessages);
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex items-center gap-1.5 bg-ink hover:bg-ink/90 text-page px-3.5 py-2 rounded-xl text-xs font-semibold transition-colors shadow-sm"
    >
      <RefreshCw className="w-3.5 h-3.5" />
      <span>{t('tryAgain')}</span>
    </button>
  );
}

export function KitchenCardSkeleton() {
  return (
    <div aria-hidden="true" className="flex items-center gap-3 border-t border-line py-3 sm:block sm:overflow-hidden sm:rounded-[20px] sm:border sm:bg-surface sm:py-0">
      <div className="size-18 shrink-0 rounded-[14px] bg-line animate-pulse sm:aspect-[16/10] sm:h-auto sm:w-full sm:rounded-none" />
      <div className="flex-1 space-y-2 sm:space-y-3 sm:p-4">
        <div className="h-3 w-2/3 rounded bg-line animate-pulse" />
        <div className="h-2.5 w-1/2 rounded bg-raised animate-pulse" />
        <div className="h-2.5 w-3/4 rounded bg-raised animate-pulse" />
      </div>
    </div>
  );
}

export function DishCardSkeleton() {
  return (
    <div aria-hidden="true">
      <div className="aspect-square rounded-2xl bg-line animate-pulse" />
      <div className="space-y-2 px-0.5 pt-2">
        <div className="h-3 w-full rounded bg-line animate-pulse" />
        <div className="h-2.5 w-2/3 rounded bg-raised animate-pulse" />
        <div className="h-3 w-1/3 rounded bg-line animate-pulse" />
      </div>
    </div>
  );
}
