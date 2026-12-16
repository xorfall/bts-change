import { describe, expect, it } from 'vitest';
import { aiStateOf, captionKey, matchChanges, nearestChanges, parseSectionRef } from '../../../src/core/domain/aiMatch.ts';

const change = (location: string, caption: string | null = null) => ({ location, caption });

describe('parseSectionRef', () => {
  it('should read a section number with its title', () => {
    // Arrange / Act / Assert
    expect(parseSectionRef('5.1.2 Document Number')).toMatchObject({ number: '5.1.2', title: 'Document Number', caption: null });
    expect(parseSectionRef('Bölüm 5.6')).toMatchObject({ number: '5.6' });
  });

  it('should read a table or figure caption in Turkish or English', () => {
    // Arrange / Act / Assert
    expect(parseSectionRef('Tablo 8.3')).toMatchObject({ caption: { kind: 'table', number: '8.3' } });
    expect(parseSectionRef('Table 8-1: Life-cycle Data')).toMatchObject({ caption: { kind: 'table', number: '8.1' }, title: 'Life-cycle Data' });
    expect(parseSectionRef('Şekil 5.1')).toMatchObject({ caption: { kind: 'figure', number: '5.1' } });
  });

  it('should keep a free text as the title', () => {
    // Arrange / Act / Assert
    expect(parseSectionRef('General')).toMatchObject({ number: null, caption: null, title: 'General' });
  });
});

describe('matchChanges', () => {
  const items = [
    change('5 Configuration > 5.1 Identification > 5.1.2 Document Number'),
    change('5 Configuration > 5.1 Identification > 5.1.2 Document Number > 5.1.2.1 Letters'),
    change('5 Configuration > 5.8 Software Load Control'),
    change('8 Data', 'Table 8.3 Life-cycle data'),
  ];

  it('should take changes in the section and below it when the item names a number', () => {
    // Arrange / Act
    const result = matchChanges(parseSectionRef('5.1.2 Document Number'), items);
    // Assert
    expect(result.basis).toBe('section');
    expect(result.items).toHaveLength(2);
  });

  it('should match a caption whatever its language and separator', () => {
    // Arrange / Act
    const result = matchChanges(parseSectionRef('Tablo 8-3'), items);
    // Assert
    expect(result).toMatchObject({ basis: 'caption', items: [items[3]] });
    expect(captionKey('Tablo 8.3 Yaşam döngüsü')).toBe('table#8.3');
  });

  it('should fall back to the heading title when the number differs', () => {
    // Arrange / Act
    const result = matchChanges(parseSectionRef('6.2 Software Load Control'), items);
    // Assert
    expect(result).toMatchObject({ basis: 'title', items: [items[2]] });
  });

  it('should say none when nothing matches and offer the nearest by number', () => {
    // Arrange
    const ref = parseSectionRef('5.9 Problem Reporting');
    // Act
    const result = matchChanges(ref, items);
    // Assert
    expect(result.basis).toBe('none');
    expect(nearestChanges(ref, items, 1)).toEqual([items[2]]);
  });
});

describe('aiStateOf', () => {
  it('should name the reason an item shows no change', () => {
    // Arrange
    const finding = { syncedAt: 'x', commitCount: 2 };
    // Act / Assert
    expect(aiStateOf({ docType: '', findings: [finding], documents: [], matched: 0 })).toBe('notype');
    expect(aiStateOf({ docType: 'ABC', findings: [], documents: [], matched: 0 })).toBe('nofinding');
    expect(aiStateOf({ docType: 'ABC', findings: [{ syncedAt: 'x', commitCount: 0 }], documents: [], matched: 0 })).toBe('nocommit');
    expect(aiStateOf({ docType: 'ABC', findings: [finding], documents: [], matched: 0 })).toBe('notcompared');
    expect(aiStateOf({ docType: 'ABC', findings: [finding], documents: [{ status: 'failed' }], matched: 0 })).toBe('failed');
    expect(aiStateOf({ docType: 'ABC', findings: [finding], documents: [{ status: 'ready' }], matched: 0 })).toBe('elsewhere');
    expect(aiStateOf({ docType: 'ABC', findings: [finding], documents: [{ status: 'ready' }], matched: 3 })).toBe('here');
  });
});
