export interface PagedLegacyItems<T> {
  readonly totalPages: number;
  readonly items: readonly T[];
}

export function pickAtMostOne<T>(
  items: readonly T[],
  random: () => number,
): readonly T[] {
  if (items.length === 0) {
    return [];
  }
  const index = Math.floor(random() * items.length);
  return items.slice(index, index + 1);
}

export async function fetchRandomPagedItem<T>(
  fetchPage: (page: number) => Promise<PagedLegacyItems<T>>,
  random: () => number,
): Promise<readonly T[]> {
  const first = await fetchPage(1);
  if (first.items.length === 0) {
    return [];
  }
  const targetPage = Math.floor(random() * first.totalPages) + 1;
  if (targetPage === 1) {
    return pickAtMostOne(first.items, random);
  }
  const selected = await fetchPage(targetPage);
  // Fall back to page 1 when the upstream bank shrinks between the two calls.
  return selected.items.length === 0
    ? pickAtMostOne(first.items, random)
    : pickAtMostOne(selected.items, random);
}
