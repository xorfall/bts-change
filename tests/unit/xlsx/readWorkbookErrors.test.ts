import { describe, expect, it } from 'vitest';
import { AppError } from '../../../src/core/errors.ts';
import { readWorkbook } from '../../../src/core/infrastructure/xlsx/index.ts';
import { buildXlsx, zipParts } from './xlsxBuilder.ts';

const failureOf = async (bytes: Uint8Array, limits?: Parameters<typeof readWorkbook>[1]): Promise<AppError> => {
  try {
    await readWorkbook(bytes, limits);
  } catch (error) {
    if (error instanceof AppError) return error;
    throw error;
  }
  throw new Error('readWorkbook did not fail');
};

const OLE_HEADER = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';

const oleFile = (streamName?: string): Uint8Array => {
  const bytes = new Uint8Array(1024);
  bytes.set(OLE_HEADER);
  if (streamName) for (let i = 0; i < streamName.length; i++) bytes[512 + i * 2] = streamName.charCodeAt(i);
  return bytes;
};

describe('readWorkbook: files that are no workbook (E-IMP-001)', () => {
  it('should name an old .xls when the bytes are an OLE compound file', async () => {
    // Arrange
    const bytes = oleFile('Workbook');
    // Act
    const error = await failureOf(bytes);
    // Assert
    expect(error.code).toBe('E-IMP-001');
    expect(error.detail).toContain('.xls');
  });

  it('should name a password when the OLE file holds an encrypted package', async () => {
    // Arrange
    const bytes = oleFile('EncryptedPackage');
    // Act
    const error = await failureOf(bytes);
    // Assert
    expect(error.code).toBe('E-IMP-001');
    expect(error.detail).toContain('password');
  });

  it('should fail with E-IMP-001 when the bytes are text such as a CSV', async () => {
    // Arrange
    const bytes = new TextEncoder().encode('No;Gorus\n1;text\n');
    // Act
    const error = await failureOf(bytes);
    // Assert
    expect(error.code).toBe('E-IMP-001');
    expect(error.detail).toContain('not a ZIP');
  });

  it('should fail with E-IMP-001 when the ZIP has no workbook part', async () => {
    // Arrange
    const bytes = await zipParts(new Map([['word/document.xml', '<document/>']]));
    // Act
    const error = await failureOf(bytes);
    // Assert
    expect(error.code).toBe('E-IMP-001');
    expect(error.detail).toContain('Word document');
  });

  it('should name .xlsb when the ZIP holds a binary workbook', async () => {
    // Arrange
    const bytes = await zipParts(new Map([['xl/workbook.bin', new Uint8Array([1, 2, 3])]]));
    // Act
    const error = await failureOf(bytes);
    // Assert
    expect(error.code).toBe('E-IMP-001');
    expect(error.detail).toContain('.xlsb');
  });

  it('should fail with E-IMP-001 when the workbook part is not a SpreadsheetML workbook', async () => {
    // Arrange
    const bytes = await buildXlsx({ sheets: [{ name: 'A' }], parts: { 'xl/workbook.xml': '<document/>' } });
    // Act
    const error = await failureOf(bytes);
    // Assert
    expect(error.code).toBe('E-IMP-001');
  });
});

describe('readWorkbook: damaged workbooks and limits (E-IMP-003)', () => {
  it('should fail with E-IMP-003 naming the part when a sheet is not well-formed XML', async () => {
    // Arrange
    const bytes = await buildXlsx({ sheets: [{ name: 'Broken', rawXml: `<worksheet xmlns="${MAIN}"><sheetData><row>` }] });
    // Act
    const error = await failureOf(bytes);
    // Assert
    expect(error.code).toBe('E-IMP-003');
    expect(error.detail).toContain('xl/worksheets/sheet1.xml');
  });

  it('should refuse a DOCTYPE when a part declares one', async () => {
    // Arrange
    const bytes = await buildXlsx({ sheets: [{ name: 'A' }], parts: { 'xl/sharedStrings.xml': '<!DOCTYPE x [<!ENTITY a "aaaa">]><sst/>' } });
    // Act
    const error = await failureOf(bytes);
    // Assert
    expect(error.code).toBe('E-IMP-003');
    expect(error.detail).toContain('DOCTYPE');
  });

  it('should fail with E-IMP-003 when a cell names a shared string that does not exist', async () => {
    // Arrange
    const bytes = await buildXlsx({ sheets: [{ name: 'S', rows: [['only', { v: '5', t: 's' }]] }] });
    // Act
    const error = await failureOf(bytes);
    // Assert
    expect(error.code).toBe('E-IMP-003');
    expect(error.detail).toContain('shared string 5');
  });

  it('should fail with E-IMP-003 when a sheet part is missing', async () => {
    // Arrange
    const bytes = await buildXlsx({ sheets: [{ name: 'A', rows: [['x']] }], omit: ['xl/worksheets/sheet1.xml'] });
    // Act
    const error = await failureOf(bytes);
    // Assert
    expect(error.code).toBe('E-IMP-003');
    expect(error.detail).toContain('missing');
  });

  it('should fail with E-IMP-003 when a sheet names a relationship the workbook does not have', async () => {
    // Arrange
    const rels = '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>';
    const bytes = await buildXlsx({ sheets: [{ name: 'Orphan', rows: [['x']] }], parts: { 'xl/_rels/workbook.xml.rels': rels } });
    // Act
    const error = await failureOf(bytes);
    // Assert
    expect(error.code).toBe('E-IMP-003');
    expect(error.detail).toContain('rId1');
  });

  it('should fail with E-IMP-003 when the package expands beyond the size limit', async () => {
    // Arrange
    const bytes = await buildXlsx({ sheets: [{ name: 'Big', rows: [['x'.repeat(64 * 1024)]] }] });
    // Act
    const error = await failureOf(bytes, { maxUncompressedBytes: 16 * 1024 });
    // Assert
    expect(error.code).toBe('E-IMP-003');
    expect(error.detail).toContain('zip bomb');
  });

  it('should fail with E-IMP-003 when text sits past the row limit', async () => {
    // Arrange
    const bytes = await buildXlsx({ sheets: [{ name: 'Tall', rows: [['top'], { r: 200_001, cells: ['far'] }] }] });
    // Act
    const error = await failureOf(bytes);
    // Assert
    expect(error.code).toBe('E-IMP-003');
    expect(error.detail).toContain('200001');
  });

  it('should read empty rows past the row limit when they hold no text', async () => {
    // Arrange
    const bytes = await buildXlsx({ sheets: [{ name: 'Styled', rows: [['top'], { r: 1_048_576, cells: [null] }] }] });
    // Act
    const { sheets } = await readWorkbook(bytes);
    // Assert
    expect(sheets[0]?.rows).toEqual([['top']]);
  });

  it('should fail with E-IMP-003 when a cell sits past column XFD', async () => {
    // Arrange
    const bytes = await buildXlsx({ sheets: [{ name: 'Wide', rows: [[{ xml: '<c r="XFE1" t="inlineStr"><is><t>x</t></is></c>' }]] }] });
    // Act
    const error = await failureOf(bytes);
    // Assert
    expect(error.code).toBe('E-IMP-003');
    expect(error.detail).toContain('XFD');
  });

  it('should fail with E-IMP-003 when a merged range reaches past the limits', async () => {
    // Arrange
    const bytes = await buildXlsx({ sheets: [{ name: 'M', rows: [['x']], merges: ['A1:A300000'] }] });
    // Act
    const error = await failureOf(bytes);
    // Assert
    expect(error.code).toBe('E-IMP-003');
    expect(error.detail).toContain('A1:A300000');
  });

  it('should fail with E-IMP-003 when the grid would span more cells than the limit', async () => {
    // Arrange
    const bytes = await buildXlsx({ sheets: [{ name: 'Huge', rows: [[{ xml: '<c r="XFD1" t="inlineStr"><is><t>far</t></is></c>' }], { r: 2000, cells: ['low'] }] }] });
    // Act
    const error = await failureOf(bytes);
    // Assert
    expect(error.code).toBe('E-IMP-003');
    expect(error.detail).toContain('2000 rows x 16384 columns');
  });

  it('should fail with E-IMP-003 when a cell reference is malformed', async () => {
    // Arrange
    const bytes = await buildXlsx({ sheets: [{ name: 'Bad', rows: [[{ xml: '<c r="1A"><v>1</v></c>' }]] }] });
    // Act
    const error = await failureOf(bytes);
    // Assert
    expect(error.code).toBe('E-IMP-003');
    expect(error.detail).toContain('"1A"');
  });
});
