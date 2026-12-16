import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fillMerges, readWorkbook, type SheetData } from '../../../src/core/infrastructure/xlsx/index.ts';
import { configureLogging, type LogRecord } from '../../../src/core/observability/log.ts';
import { buildXlsx } from './xlsxBuilder.ts';

const only = (sheets: readonly SheetData[]): SheetData => {
  const [sheet] = sheets;
  if (!sheet) throw new Error('no sheet');
  return sheet;
};

describe('readWorkbook: cell values', () => {
  it('should show shared strings, numbers and booleans when a sheet mixes them', async () => {
    // Arrange
    const bytes = await buildXlsx({ sheets: [{ name: 'Data', rows: [['Name', 'Count', 'Done'], ['Alpha', 3, true], ['Beta', 0.1 + 0.2, false]] }] });
    // Act
    const { sheets } = await readWorkbook(bytes);
    // Assert
    expect(only(sheets)).toEqual({
      name: 'Data',
      hidden: false,
      rows: [['Name', 'Count', 'Done'], ['Alpha', '3', 'TRUE'], ['Beta', '0.3', 'FALSE']],
      merges: [],
    });
  });

  it('should concatenate rich text runs and leave phonetic readings out when a string is rich', async () => {
    // Arrange
    const bytes = await buildXlsx({
      sheets: [{
        name: 'Rich',
        rows: [[
          { shared: [{ text: 'Bold ', bold: true }, { text: 'and plain' }] },
          { shared: 'Kanji', phonetic: 'kana' },
          { inline: [{ text: 'Inline ' }, { text: 'rich', bold: true }] },
          { inline: 'Inline plain' },
        ]],
      }],
    });
    // Act
    const { sheets } = await readWorkbook(bytes);
    // Assert
    expect(only(sheets).rows).toEqual([['Bold and plain', 'Kanji', 'Inline rich', 'Inline plain']]);
  });

  it('should show cached values when cells hold formulas', async () => {
    // Arrange
    const bytes = await buildXlsx({
      sheets: [{
        name: 'Formulas',
        rows: [[
          { formula: 'SUM(1,2)', cached: 3 },
          { formula: 'A1&"x"', cached: '3x' },
          { formula: 'A1>2', cached: true },
          { formula: 'VLOOKUP(1,B:B,1,0)', cachedError: '#N/A' },
          { formula: 'NOW()' },
          { error: '#DIV/0!' },
        ]],
      }],
    });
    // Act
    const { sheets } = await readWorkbook(bytes);
    // Assert
    expect(only(sheets).rows).toEqual([['3', '3x', 'TRUE', '#N/A', '', '#DIV/0!']]);
  });

  it('should show numbers without float noise when the stored text carries it', async () => {
    // Arrange
    const bytes = await buildXlsx({
      sheets: [{ name: 'N', rows: [[{ v: '1.0' }, { v: '0.30000000000000004' }, { v: '1.5E-3' }, { v: '12' , t: 'n' }, { v: '-0' }]] }],
    });
    // Act
    const { sheets } = await readWorkbook(bytes);
    // Assert
    expect(only(sheets).rows).toEqual([['1', '0.3', '0.0015', '12', '0']]);
  });

  it('should show dates when numbers have built-in or custom date formats', async () => {
    // Arrange
    const bytes = await buildXlsx({
      sheets: [{
        name: 'Dates',
        rows: [[
          { serial: 46307, format: 14 },
          { serial: 46307.5, format: 22 },
          { serial: 46307, format: 'dd.mm.yyyy;@' },
          { serial: 0.75, format: 20 },
          { serial: 46307, format: '#,##0.00' },
          { serial: 46307, format: 4 },
          { iso: '2026-10-12T09:45:00' },
        ]],
      }],
    });
    // Act
    const { sheets } = await readWorkbook(bytes);
    // Assert
    expect(only(sheets).rows).toEqual([['2026-10-12', '2026-10-12 12:00', '2026-10-12', '18:00', '46307', '46307', '2026-10-12 09:45']]);
  });

  it('should count serial days from 1904 when the workbook uses the 1904 date system', async () => {
    // Arrange
    const bytes = await buildXlsx({ date1904: true, sheets: [{ name: 'Mac', rows: [[{ serial: 44845, format: 14 }]] }] });
    // Act
    const { sheets } = await readWorkbook(bytes);
    // Assert
    expect(only(sheets).rows).toEqual([['2026-10-12']]);
  });

  it('should keep line breaks and decode escapes when texts span several lines', async () => {
    // Arrange
    const bytes = await buildXlsx({
      sheets: [{
        name: 'Lines',
        rows: [[
          'Birinci satır\nİkinci satır',
          { shared: 'CR LF_x000D__x000A_escaped' },
          { inline: 'literal _x005F_x000D_ stays' },
          { formula: 'A1', cached: 'from_x000A_formula' },
        ]],
      }],
    });
    // Act
    const { sheets } = await readWorkbook(bytes);
    // Assert
    expect(only(sheets).rows).toEqual([['Birinci satır\nİkinci satır', 'CR LF\nescaped', 'literal _x000D_ stays', 'from\nformula']]);
  });

  it('should keep edge whitespace only when xml:space is preserve', async () => {
    // Arrange
    const bytes = await buildXlsx({
      sheets: [{
        name: 'Space',
        rows: [[
          { shared: '  kept  ', space: 'preserve' },
          { shared: '  trimmed\n', space: 'none' },
          { shared: [{ text: 'Run ', space: 'preserve' }, { text: ' trimmed ', space: 'none' }] },
        ]],
      }],
    });
    // Act
    const { sheets } = await readWorkbook(bytes);
    // Assert
    expect(only(sheets).rows).toEqual([['  kept  ', 'trimmed', 'Run trimmed']]);
  });
});

describe('readWorkbook: layout', () => {
  it('should trim trailing empty rows and columns and give empty cells as empty text', async () => {
    // Arrange
    const bytes = await buildXlsx({
      sheets: [{
        name: 'Sparse',
        rows: [['A', null, 'C', null], [null, 'B2', null, ''], [null, null, null, ''], [{ formula: 'X()' }]],
      }],
    });
    // Act
    const { sheets } = await readWorkbook(bytes);
    // Assert
    expect(only(sheets).rows).toEqual([['A', '', 'C'], ['', 'B2', '']]);
  });

  it('should give empty rows in between when row numbers have a gap', async () => {
    // Arrange
    const bytes = await buildXlsx({ sheets: [{ name: 'Gap', rows: [['first'], { r: 4, cells: ['fourth'] }, ['fifth']] }] });
    // Act
    const { sheets } = await readWorkbook(bytes);
    // Assert
    expect(only(sheets).rows).toEqual([['first'], [''], [''], ['fourth'], ['fifth']]);
  });

  it('should place cells by position when rows and cells have no r attribute', async () => {
    // Arrange
    const bytes = await buildXlsx({
      sheets: [{
        name: 'NoRefs',
        rows: [
          { r: null, noCellRefs: true, cells: ['A1', null, 'C1'] },
          { r: null, noCellRefs: true, cells: [null, 'B2'] },
          { r: 5, cells: ['A5'] },
          { r: null, noCellRefs: true, cells: ['A6'] },
        ],
      }],
    });
    // Act
    const { sheets } = await readWorkbook(bytes);
    // Assert
    expect(only(sheets).rows).toEqual([['A1', '', 'C1'], ['', 'B2', ''], ['', '', ''], ['', '', ''], ['A5', '', ''], ['A6', '', '']]);
  });

  it('should take the row from its cells when only the row has no r attribute', async () => {
    // Arrange
    const bytes = await buildXlsx({
      sheets: [{ name: 'CellRefs', rawXml: '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row><c r="B3" t="inlineStr"><is><t>B3</t></is></c></row></sheetData></worksheet>' }],
    });
    // Act
    const { sheets } = await readWorkbook(bytes);
    // Assert
    expect(only(sheets).rows).toEqual([['', ''], ['', ''], ['', 'B3']]);
  });

  it('should report merged ranges 0-based and inclusive when a sheet has them', async () => {
    // Arrange
    const bytes = await buildXlsx({ sheets: [{ name: 'M', rows: [['a', 'b'], ['c']], merges: ['A2:A5', '$B$1:$C$1', 'D4'] }] });
    // Act
    const { sheets } = await readWorkbook(bytes);
    // Assert
    expect(only(sheets).merges).toEqual([
      { top: 1, left: 0, bottom: 4, right: 0 },
      { top: 0, left: 1, bottom: 0, right: 2 },
      { top: 3, left: 3, bottom: 3, right: 3 },
    ]);
  });

  it('should list sheets in workbook order when parts and relationships are out of order', async () => {
    // Arrange
    const bytes = await buildXlsx({
      shuffleRelationships: true,
      absoluteTargets: true,
      sheets: [
        { name: 'First', part: 'xl/worksheets/sheet3.xml', rows: [['one']] },
        { name: 'Second', part: 'xl/worksheets/sheet1.xml', rows: [['two']] },
        { name: 'Third', part: 'xl/worksheets/sheet2.xml', rows: [['three']] },
      ],
    });
    // Act
    const { sheets } = await readWorkbook(bytes);
    // Assert
    expect(sheets.map((s) => [s.name, s.rows[0]?.[0]])).toEqual([['First', 'one'], ['Second', 'two'], ['Third', 'three']]);
  });

  it('should flag hidden sheets and keep chart sheets as empty sheets when a workbook has them', async () => {
    // Arrange
    const bytes = await buildXlsx({
      sheets: [
        { name: 'Visible', rows: [['v']] },
        { name: 'Hidden', state: 'hidden', rows: [['h']] },
        { name: 'Very', state: 'veryHidden', rows: [['vh']] },
        { name: 'Chart', chart: true },
        { name: 'Empty' },
      ],
    });
    // Act
    const { sheets } = await readWorkbook(bytes);
    // Assert
    expect(sheets.map((s) => ({ name: s.name, hidden: s.hidden, rows: s.rows.length }))).toEqual([
      { name: 'Visible', hidden: false, rows: 1 },
      { name: 'Hidden', hidden: true, rows: 1 },
      { name: 'Very', hidden: true, rows: 1 },
      { name: 'Chart', hidden: false, rows: 0 },
      { name: 'Empty', hidden: false, rows: 0 },
    ]);
  });

  it('should read a workbook when it has no shared strings, no styles and no package relationships', async () => {
    // Arrange
    const bytes = await buildXlsx({
      omit: ['xl/sharedStrings.xml', 'xl/styles.xml', '_rels/.rels'],
      sheets: [{ name: 'Bare', rows: [[{ inline: 'only inline' }, 7]] }],
    });
    // Act
    const { sheets } = await readWorkbook(bytes);
    // Assert
    expect(only(sheets).rows).toEqual([['only inline', '7']]);
  });
});

describe('readWorkbook: review-comment spreadsheet', () => {
  const header = ['No', 'Proje Adı', 'Doküman Adı', 'Doküman No', 'Görüş Veren', 'Bölüm', 'Görüş', 'Yorumları', '12.10.2026 Toplantı Notları'];
  const longText = 'Şartnamenin 4.2 maddesinde belirtilen\ngereksinim karşılanmamıştır.';

  const reviewWorkbook = (): Promise<Uint8Array> => buildXlsx({
    sheets: [{
      name: 'Görüşler',
      rows: [
        header,
        [1, 'Proje X', 'Sistem Tasarım Dokümanı', 'STD-001', 'Ayşe', '4.2', { shared: [{ text: 'Önemli: ', bold: true }, { text: longText }] }, 'Kabul edildi', { serial: 46307, format: 14 }],
        [2, null, null, null, 'Mehmet', '4.3', 'Kısa görüş', null, null],
        [3, null, null, null, 'Ayşe', '5.1', 'Başka görüş', 'Reddedildi', 'Not'],
      ],
      merges: ['B2:B4', 'C2:C4', 'D2:D4', 'H2:H3', 'I2:I3'],
    }],
  });

  it('should read the header, merged texts and dates when a review sheet is imported', async () => {
    // Arrange
    const bytes = await reviewWorkbook();
    // Act
    const { sheets } = await readWorkbook(bytes);
    // Assert
    const sheet = only(sheets);
    expect(sheet.name).toBe('Görüşler');
    expect(sheet.rows[0]).toEqual(header);
    expect(sheet.rows[1]).toEqual(['1', 'Proje X', 'Sistem Tasarım Dokümanı', 'STD-001', 'Ayşe', '4.2', `Önemli: ${longText}`, 'Kabul edildi', '2026-10-12']);
    expect(sheet.rows[2]).toEqual(['2', '', '', '', 'Mehmet', '4.3', 'Kısa görüş', '', '']);
    expect(sheet.merges).toHaveLength(5);
  });

  it('should repeat each merged text in every row of its range when merges are filled', async () => {
    // Arrange
    const { sheets } = await readWorkbook(await reviewWorkbook());
    // Act
    const filled = fillMerges(only(sheets));
    // Assert
    expect(filled.rows[2]).toEqual(['2', 'Proje X', 'Sistem Tasarım Dokümanı', 'STD-001', 'Mehmet', '4.3', 'Kısa görüş', 'Kabul edildi', '2026-10-12']);
    expect(filled.rows[3]).toEqual(['3', 'Proje X', 'Sistem Tasarım Dokümanı', 'STD-001', 'Ayşe', '5.1', 'Başka görüş', 'Reddedildi', 'Not']);
    expect(filled.merges).toEqual(only(sheets).merges);
  });
});

describe('fillMerges', () => {
  it('should grow the grid when a merged range with text reaches past the last row', () => {
    // Arrange
    const sheet: SheetData = { name: 'S', hidden: false, rows: [['a', 'b'], ['c', '']], merges: [{ top: 1, left: 0, bottom: 3, right: 0 }, { top: 0, left: 1, bottom: 0, right: 2 }] };
    // Act
    const filled = fillMerges(sheet);
    // Assert
    expect(filled.rows).toEqual([['a', 'b', 'b'], ['c', '', ''], ['c', '', ''], ['c', '', '']]);
  });

  it('should not grow the grid when a merged range past it has no text', () => {
    // Arrange
    const sheet: SheetData = { name: 'S', hidden: true, rows: [['a', '']], merges: [{ top: 0, left: 1, bottom: 5, right: 4 }] };
    // Act
    const filled = fillMerges(sheet);
    // Assert
    expect(filled).toEqual({ name: 'S', hidden: true, rows: [['a', '']], merges: sheet.merges });
  });
});

describe('readWorkbook: logging', () => {
  const records: LogRecord[] = [];
  beforeEach(() => {
    records.length = 0;
    configureLogging([(r) => records.push(r)]);
  });
  afterEach(() => configureLogging([]));

  it('should note sheets, rows, cells and merges when a read span ends', async () => {
    // Arrange
    const bytes = await buildXlsx({ sheets: [{ name: 'A', rows: [['x', 'y'], [null, 'z']], merges: ['A1:A2'] }, { name: 'B', rows: [['w']] }] });
    // Act
    await readWorkbook(bytes);
    // Assert
    const end = records.find((r) => r.comp === 'xlsx' && r.event === 'read.end');
    expect(end?.fields).toMatchObject({ sheets: 2, rows: 3, cells: 4, merges: 1 });
  });
});
