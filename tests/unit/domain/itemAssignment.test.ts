/** Giving a change to review items, and the number a finding of another type means. */

import { describe, expect, it } from 'vitest';
import { assignItems, changeKey, type ItemRef } from '../../../src/core/domain/itemAssignment.ts';
import { citationResolver, coverItems, findingsCitingMissingItems } from '../../../src/core/domain/reviewItems.ts';

const ref = (itemNo: number): ItemRef => ({ docType: 'ABC', itemNo });
const both = [ref(63), ref(68)];
const inSection = (...numbers: number[]) => (i: ItemRef): boolean => numbers.includes(i.itemNo);

describe('assignItems', () => {
  it('should give the change to the item whose section holds it', () => {
    expect(assignItems(both, { inSection: inSection(68), named: [63, 68] })).toEqual({ items: [ref(68)], basis: 'section' });
  });

  it('should let the commit message decide when both sections hold it', () => {
    expect(assignItems(both, { inSection: inSection(63, 68), named: [63] })).toEqual({ items: [ref(63)], basis: 'section' });
  });

  it('should use the commit message when no section holds it', () => {
    expect(assignItems(both, { inSection: inSection(), named: [68] })).toEqual({ items: [ref(68)], basis: 'message' });
  });

  it('should stay with all and say shared when nothing tells them apart', () => {
    expect(assignItems(both, { inSection: inSection(), named: [63, 68] })).toEqual({ items: both, basis: 'shared' });
    expect(assignItems(both, { inSection: inSection(), named: [] })).toEqual({ items: both, basis: 'shared' });
  });

  it('should let the user\'s choice override everything, none included', () => {
    expect(assignItems(both, { chosen: [ref(63)], inSection: inSection(68), named: [68] })).toEqual({ items: [ref(63)], basis: 'chosen' });
    expect(assignItems([ref(63)], { chosen: [], inSection: inSection(63), named: [] })).toEqual({ items: [], basis: 'chosen' });
  });
});

describe('changeKey', () => {
  it('should stay the same when only the section number shifts', () => {
    // Arrange
    const change = { container: 'body' as const, cell: null, location: '5 Test > 5.1 Inputs', before: 'a  b', after: 'c' };
    // Act / Assert
    expect(changeKey(change)).toBe(changeKey({ ...change, location: '6 Test > 6.1 Inputs', before: 'a b' }));
    expect(changeKey(change)).not.toBe(changeKey({ ...change, after: 'd' }));
  });
});

describe('a finding opened for another document', () => {
  const items = [{ docType: 'ABC', itemNo: 63 }, { docType: 'ABC', itemNo: 7 }, { docType: 'DEF', itemNo: 7 }];

  it('should mean the only item of that number when its own type has none', () => {
    // Arrange
    const resolve = citationResolver(items);
    // Act / Assert
    expect([resolve('DEF', 63), resolve('DEF', 7), resolve('GHI', 7), resolve('DEF', 99)]).toEqual(['ABC', 'DEF', 'GHI', 'DEF']);
  });

  it('should cover the item and not be reported as citing a missing one', () => {
    // Arrange
    const findings = [{ key: 'DEMO-1', docType: 'ABC', items: [63] }, { key: 'DEMO-2', docType: 'DEF', items: [63, 99] }];
    // Act
    const [cover] = coverItems(items, findings);
    // Assert
    expect(cover?.findings.map((f) => f.key)).toEqual(['DEMO-1', 'DEMO-2']);
    expect(findingsCitingMissingItems(findings, items).map((c) => [c.finding.key, c.missing])).toEqual([['DEMO-2', [99]]]);
  });
});
