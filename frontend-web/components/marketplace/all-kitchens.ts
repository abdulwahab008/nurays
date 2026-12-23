import { apiClient } from '@/lib/api-client';
import { KITCHENS_PER_PAGE, readKitchenPages } from '@/lib/kitchen-pages';
import { quoteParams, type QuotedSeller } from '@/components/marketplace/delivery-quote';

/** Every listed kitchen, with its quote for the area: see readKitchenPages. */
export const readAllKitchens = (communityId: string | null, onRows: (rows: QuotedSeller[]) => void, isCancelled: () => boolean) =>
  readKitchenPages(
    async (page) => {
      const res = await apiClient.get<{ data?: QuotedSeller[]; pagination?: { totalPages?: number } }>('/sellers', {
        params: { page, limit: KITCHENS_PER_PAGE, ...quoteParams(communityId) },
      });
      return { rows: res.data?.data ?? [], totalPages: res.data?.pagination?.totalPages ?? 1 };
    },
    onRows,
    isCancelled,
  );
