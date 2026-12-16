import { describe, expect, it } from 'vitest';
import { defaultJql, matchTitle, type TitlePattern } from '../../../src/core/domain/titlePattern.ts';

const pattern: TitlePattern = { prefix: 'Sample Review', docTypes: ['ABC', 'DEF', 'GHI'], separator: '//', itemPrefix: 'AI-' };

describe('matchTitle', () => {
  it('should read the document type and several items when the title lists them', () => {
    // Arrange / Act
    const match = matchTitle(pattern, 'Sample Review ABC//AI-12, 13');
    // Assert
    expect(match).toEqual({ docType: 'ABC', items: [12, 13], note: null });
  });

  it('should tolerate spacing, case and a repeated item prefix when the title is written loosely', () => {
    // Arrange / Act
    const match = matchTitle(pattern, '  sample   review def // AI-4; AI-5 ve 6 ');
    // Assert
    expect(match).toEqual({ docType: 'DEF', items: [4, 5, 6], note: null });
  });

  it('should expand a range when items are given as from-to', () => {
    // Arrange / Act
    const match = matchTitle(pattern, 'Sample Review GHI//AI-7-9');
    // Assert
    expect(match?.items).toEqual([7, 8, 9]);
  });

  it('should keep a note when part of the item list cannot be read', () => {
    // Arrange / Act
    const match = matchTitle(pattern, 'Sample Review ABC//AI-12, see comment');
    // Assert
    expect(match?.items).toEqual([12]);
    expect(match?.note).toContain('see comment');
  });

  it('should return null when the document type or separator is unknown', () => {
    // Arrange / Act / Assert
    expect(matchTitle(pattern, 'Sample Review XYZ//AI-1')).toBeNull();
    expect(matchTitle(pattern, 'Sample Review planning')).toBeNull();
    expect(matchTitle(pattern, 'Something else')).toBeNull();
  });

  it('should quote the prefix as a phrase when building the default query', () => {
    // Arrange / Act
    const jql = defaultJql(pattern);
    // Assert
    expect(jql).toBe('summary ~ "\\"Sample Review\\"" ORDER BY updated DESC');
  });
});
