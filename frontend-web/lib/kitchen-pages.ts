/** GET /sellers answers with at most 50 kitchens a page. */
export const KITCHENS_PER_PAGE = 50;

/**
 * Every kitchen the API lists, one page after another. `onRows` gets all that has been read so far after each page, so a
 * screen can show the first kitchens at once. A kitchen that moves between pages while they are read is kept once.
 * When a later page fails, what was read stays and the promise is rejected.
 */
export async function readKitchenPages<T extends { id: string }>(
  readPage: (page: number) => Promise<{ rows: T[]; totalPages: number }>,
  onRows: (rows: T[]) => void,
  isCancelled: () => boolean = () => false,
): Promise<void> {
  const byId = new Map<string, T>();
  for (let page = 1; ; page += 1) {
    const { rows, totalPages } = await readPage(page);
    if (isCancelled()) return;
    for (const row of rows) if (!byId.has(row.id)) byId.set(row.id, row);
    onRows([...byId.values()]);
    if (page >= totalPages || rows.length === 0) return;
  }
}
