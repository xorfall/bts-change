import { describe, expect, it } from 'vitest';
import {
  coverItems,
  diffItems,
  findingsCitingMissingItems,
  fold,
  guessDocumentType,
  guessHeader,
  mapHeaders,
  parseReviewRows,
} from '../../../src/core/domain/reviewItems.ts';

const HEADER = ['No', 'Proje Adı', 'Doküman Adı', 'Doküman No', 'Görüş Veren', 'Bölüm', 'Görüş', 'Yorumları', '12.10.2026 Toplantı Notları'];

describe('review spreadsheet rows', () => {
  it('should fold Turkish header texts to plain letters', () => {
    // Arrange / Act / Assert
    expect(fold('Doküman No')).toBe('dokumanno');
    expect(fold('GÖRÜŞ VEREN')).toBe('gorusveren');
    expect(fold('Yorumları')).toBe('yorumlari');
  });

  it('should map every known column and keep the others as extra when the header is Turkish', () => {
    // Arrange / Act
    const mapping = mapHeaders(HEADER);
    // Assert
    expect(mapping.fields).toEqual({ no: 0, project: 1, documentName: 2, documentNumber: 3, reviewer: 4, section: 5, comment: 6, response: 7 });
    expect(mapping.extra).toEqual([{ index: 8, header: '12.10.2026 Toplantı Notları' }]);
  });

  it('should find the header row below a title row', () => {
    // Arrange
    const rows = [['Ek-A Görüş ve Yorumlar'], [], HEADER, ['1', 'x']];
    // Act / Assert
    expect(guessHeader(rows)?.headerRow).toBe(2);
    expect(guessHeader([['a', 'b'], ['c']])).toBeNull();
  });

  it('should join continuation rows into the item above when the No cell is empty', () => {
    // Arrange
    const rows = [
      HEADER,
      ['1', 'P', 'ABC', '603-7U0', 'Y', '1.1 Identification', 'First line.', 'Will be deleted.', ''],
      ['', '', '', '', '', '', 'Second line.', '', 'Agreed'],
      ['2', 'P', 'ABC', '603-7U0', 'Y', '6.3 Levels', 'Add the reference.', 'Added.', ''],
    ];
    // Act
    const { items, problems } = parseReviewRows(rows, 0, mapHeaders(HEADER));
    // Assert
    expect(problems).toEqual([]);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ itemNo: 1, comment: 'First line.\nSecond line.', response: 'Will be deleted.', firstRow: 2, lastRow: 3 });
    expect(items[0]?.extra).toEqual({ '12.10.2026 Toplantı Notları': 'Agreed' });
    expect(items[0]?.parts.map((p) => [p.row, p.comment, p.response, p.extra])).toEqual([
      [2, 'First line.', 'Will be deleted.', {}],
      [3, 'Second line.', '', { '12.10.2026 Toplantı Notları': 'Agreed' }],
    ]);
  });

  it('should make one part of a text in a vertically merged cell', () => {
    // Arrange: the comment is typed once in a cell merged over three rows; the others are empty.
    const rows = [HEADER, ['4', '', '', '', '', '6.4', 'Long comment.', 'Long response.'], ['', '', '', '', '', '', '', ''], ['', '', '', '', '', '', '', '']];
    // Act
    const { items } = parseReviewRows(rows, 0, mapHeaders(HEADER));
    // Assert
    expect(items[0]?.parts).toHaveLength(1);
  });

  it('should report a row whose No is not a number and skip it', () => {
    // Arrange
    const rows = [HEADER, ['x', '', '', '', '', '', 'text'], ['AI-3', '', '', '', '', '', 'kept']];
    // Act
    const { items, problems } = parseReviewRows(rows, 0, mapHeaders(HEADER));
    // Assert
    expect(problems[0]?.row).toBe(2);
    expect(items.map((i) => i.itemNo)).toEqual([3]);
  });

  it('should guess the document type from the name, else from a finding component', () => {
    // Arrange
    const item = { itemNo: 1, project: '', documentName: 'x', documentNumber: '603309-00000-00-7U7', reviewer: '', section: '', comment: '', response: '', extra: {}, firstRow: 1, lastRow: 1, parts: [] };
    // Act / Assert
    expect(guessDocumentType([{ ...item, documentName: 'ABC' }], ['ABC', 'DEF'], [])).toBe('ABC');
    expect(guessDocumentType([item], ['ABC', 'DEF'], ['603309-00000-00-7U7-DEF'])).toBe('DEF');
    expect(guessDocumentType([item], ['ABC'], [])).toBeNull();
  });
});

describe('changes between imports', () => {
  it('should list added, removed and changed items with the changed fields', () => {
    // Arrange
    const base = { docType: 'ABC', project: '', documentName: '', documentNumber: '', reviewer: '', section: 's', comment: 'c', response: '', extra: {} };
    const before = [{ ...base, itemNo: 1 }, { ...base, itemNo: 2 }];
    const after = [{ ...base, itemNo: 1, response: 'done' }, { ...base, itemNo: 3 }];
    // Act / Assert
    expect(diffItems(before, after)).toEqual([
      { docType: 'ABC', itemNo: 1, kind: 'changed', fields: ['Response'] },
      { docType: 'ABC', itemNo: 2, kind: 'removed', fields: [] },
      { docType: 'ABC', itemNo: 3, kind: 'added', fields: [] },
    ]);
  });
});

describe('matching items and findings', () => {
  const findings = [
    { key: 'DEMO-1', docType: 'ABC', items: [12, 13] },
    { key: 'DEMO-9', docType: 'ABC', items: [13, 40] },
    { key: 'DEMO-2', docType: 'DEF', items: [4] },
  ];

  it('should say covered, several or uncovered per item', () => {
    // Arrange
    const items = [{ docType: 'ABC', itemNo: 12 }, { docType: 'ABC', itemNo: 13 }, { docType: 'ABC', itemNo: 14 }, { docType: 'abc', itemNo: 12 }];
    // Act
    const covers = coverItems(items, findings);
    // Assert
    expect(covers.map((c) => c.state)).toEqual(['covered', 'several', 'uncovered', 'covered']);
    expect(covers[1]?.findings.map((f) => f.key)).toEqual(['DEMO-1', 'DEMO-9']);
  });

  it('should name findings citing items the sheet lacks only for types that were imported', () => {
    // Arrange
    const items = [{ docType: 'ABC', itemNo: 12 }, { docType: 'ABC', itemNo: 13 }];
    // Act
    const citations = findingsCitingMissingItems(findings, items);
    // Assert
    expect(citations.map((c) => [c.finding.key, c.missing])).toEqual([['DEMO-9', [40]]]);
  });
});
