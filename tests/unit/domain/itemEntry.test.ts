/** Item numbers as a person types them. */

import { describe, expect, it } from 'vitest';
import { readItemEntry } from '../../../src/core/domain/itemEntry.ts';

describe('readItemEntry', () => {
  it('should read numbers with and without the prefix and the document type', () => {
    expect(readItemEntry('63, AI-68 ve ai-70; abc AI-7\nDEF 9 and 10', 'AI-')).toEqual({
      entries: [
        { docType: null, itemNo: 63 }, { docType: null, itemNo: 68 }, { docType: null, itemNo: 70 }, { docType: 'ABC', itemNo: 7 }, { docType: 'DEF', itemNo: 9 }, { docType: null, itemNo: 10 },
      ],
      unread: [],
    });
  });

  it('should name what it could not read', () => {
    expect(readItemEntry('AI-, 63x, 99999999, 5', 'AI-')).toEqual({ entries: [{ docType: null, itemNo: 5 }], unread: ['AI-', '63x', '99999999'] });
  });
});
