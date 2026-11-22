import { Item, Sale } from '../types';

/**
 * Calculates the next strictly available and collision-free RITA-XXX item ID.
 * Finds the highest numerical RITA-XXX identifier across both active stock and sales ledger,
 * ensuring no primary key collision occurs even if items were deleted.
 */
export function getNextAvailableItemId(
  items: Item[] = [],
  sales: Sale[] = [],
  extraKnownIds: string[] = []
): string {
  const allIds: string[] = [
    ...items.map(i => i.id),
    ...sales.map(s => s.itemId).filter(Boolean) as string[],
    ...sales.map(s => s.id),
    ...extraKnownIds
  ];

  let maxNum = 0;

  for (const id of allIds) {
    if (!id) continue;
    const match = id.match(/RITA-(\d+)/i);
    if (match) {
      const num = parseInt(match[1], 10);
      if (!isNaN(num) && num > maxNum) {
        maxNum = num;
      }
    }
  }

  // Safety floor based on total items count
  const floorNum = items.length + sales.length;
  const nextNum = Math.max(maxNum + 1, floorNum + 1);

  return `RITA-${String(nextNum).padStart(3, '0')}`;
}
