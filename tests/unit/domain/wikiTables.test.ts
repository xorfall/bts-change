import { describe, expect, it } from 'vitest';
import { parseWikiTables } from '../../../src/core/domain/wikiTables.ts';

describe('parseWikiTables', () => {
  it('should read header and rows when a description holds a wiki table', () => {
    // Arrange
    const markup = 'Intro\n||No||Text||\n|12|line one\nline two|\n|13|[link|http://x/y]|\n\nAfter';
    // Act
    const tables = parseWikiTables(markup);
    // Assert
    expect(tables).toEqual([{ header: ['No', 'Text'], rows: [['12', 'line one\nline two'], ['13', '[link|http://x/y]']] }]);
  });

  it('should keep escaped pipes inside a cell when they are written as \\|', () => {
    // Arrange / Act
    const tables = parseWikiTables('|a \\| b|c|');
    // Assert
    expect(tables[0]?.rows[0]).toEqual(['a | b', 'c']);
  });

  it('should return no tables when the description has none', () => {
    // Arrange / Act / Assert
    expect(parseWikiTables('just text')).toEqual([]);
  });
});
