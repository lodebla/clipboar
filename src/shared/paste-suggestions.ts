/** Reorder only the unpinned positions of the opening page, never the source catalog. */
export function prioritizeSuggestions<T extends { id: string; isPinned: boolean }>(
  items: T[],
  suggestedIds: readonly string[] | undefined,
  limit = items.length,
): T[] {
  if (!suggestedIds?.length) return items;
  const end = Math.min(items.length, limit);
  const movable: T[] = [];
  for (let i = 0; i < end; i++) {
    if (!items[i].isPinned) movable.push(items[i]);
  }
  const rank = (item: T) => {
    const index = suggestedIds.indexOf(item.id);
    return index === -1 ? suggestedIds.length : index;
  };
  movable.sort((a, b) => rank(a) - rank(b));
  let result = items;
  let next = 0;
  for (let i = 0; i < end; i++) {
    if (items[i].isPinned) continue;
    const item = movable[next++];
    if (item === items[i]) continue;
    if (result === items) result = items.slice();
    result[i] = item;
  }
  return result;
}
