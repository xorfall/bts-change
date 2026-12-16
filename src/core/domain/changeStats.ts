/** Totals of a compared document's change items (pure). */

import type { ChangeItem, ChangeStats } from './models.ts';

const WORD = /[\p{L}\p{N}_]+/gu;
const words = (text: string): number => text.match(WORD)?.length ?? 0;

export const changeStatsOf = (items: readonly ChangeItem[]): ChangeStats => {
  const stats = { inserted: 0, deleted: 0, modified: 0, moved: 0, format: 0, wordsInserted: 0, wordsDeleted: 0 };
  for (const item of items) {
    stats[item.kind]++;
    for (const segment of item.segments) {
      if (segment.op === 'insert') stats.wordsInserted += words(segment.text);
      else if (segment.op === 'delete') stats.wordsDeleted += words(segment.text);
    }
  }
  return stats;
};
