/**
 * Reads a workbook into plain grids of displayed text, one per sheet, with its merged ranges.
 * The SpreadsheetML concepts used are explained in `index.ts`.
 */

import type { Document, Element } from '@xmldom/xmldom';
import { AppError } from '../../errors.ts';
import { getLogger } from '../../observability/log.ts';
import { attr, childElements, firstChild, REL, relIdOf, relTypeIs, resolveTarget, XlsxPackage, type ReadLimits } from './package.ts';
import { columnName, decodeEscapes, formatIsoDate, formatNumber, formatSerialDate, isDateFormat, parseCellRef, stringItemText } from './values.ts';

const log = getLogger('xlsx');

// ------------------------------------------------------------------ public shapes

/** A merged range, 0-based and inclusive. */
export interface MergeRange {
  readonly top: number;
  readonly left: number;
  readonly bottom: number;
  readonly right: number;
}

export interface SheetData {
  readonly name: string;
  /** True for a sheet the workbook hides (`state="hidden"` or `"veryHidden"`). */
  readonly hidden: boolean;
  /**
   * rows[r][c] = the cell's displayed text ('' when empty). Row 0 = spreadsheet row 1. Trailing
   * empty rows and columns are trimmed; every row has the same length (the last column that
   * holds text anywhere in the sheet), so a gap in the sheet is a row of ''.
   */
  readonly rows: readonly (readonly string[])[];
  /** Merged ranges, 0-based inclusive, in the order the sheet lists them. */
  readonly merges: readonly MergeRange[];
}

/** The sheets in workbook order (the order of the tabs), hidden ones included. */
export interface WorkbookData {
  readonly sheets: readonly SheetData[];
}

// ------------------------------------------------------------------ limits

/** Published limits of the import: 256 MiB uncompressed, 200 000 rows, Excel's 16 384 columns. */
export const XLSX_LIMITS = {
  maxUncompressedBytes: 256 * 1024 * 1024,
  maxRows: 200_000,
  maxColumns: 16_384,
  /**
   * Memory guard, chosen here rather than published: a sheet's grid (rows x columns, including
   * the cells a non-empty merged range covers) may span 20 million cells, about 160 MB of
   * references. A full 200 000-row sheet stays under it up to 100 columns; a stray cell at
   * XFD200000 does not.
   */
  maxGridCells: 20_000_000,
} as const satisfies Required<ReadLimits>;

// ------------------------------------------------------------------ workbook parts

interface SheetEntry {
  readonly name: string;
  readonly hidden: boolean;
  readonly relId: string | null;
}

interface CellContext {
  readonly sheet: string;
  readonly shared: readonly string[];
  readonly dateStyles: readonly boolean[];
  readonly date1904: boolean;
}

const TRUE_VALUES: ReadonlySet<string> = new Set(['1', 'true']);
const HIDDEN_STATES: ReadonlySet<string> = new Set(['hidden', 'veryHidden']);
const DEFAULT_SHARED_STRINGS = 'xl/sharedStrings.xml';
const DEFAULT_STYLES = 'xl/styles.xml';

const workbookRoot = (doc: Document, part: string): Element => {
  const root = doc.documentElement;
  if (!root || root.localName !== 'workbook') throw new AppError('E-IMP-001', `${part} is not a SpreadsheetML workbook`, { part });
  return root;
};

const sheetEntriesOf = (root: Element): SheetEntry[] => {
  const sheets = firstChild(root, 'sheets');
  if (!sheets) return [];
  return childElements(sheets, 'sheet').map((el) => ({
    name: attr(el, 'name') ?? '',
    hidden: HIDDEN_STATES.has(attr(el, 'state') ?? ''),
    relId: relIdOf(el),
  }));
};

const isDate1904 = (root: Element): boolean => {
  const props = firstChild(root, 'workbookPr');
  return props !== null && TRUE_VALUES.has((attr(props, 'date1904') ?? '').trim().toLowerCase());
};

const readSharedStrings = async (pkg: XlsxPackage): Promise<string[]> => {
  const part = await pkg.partByType(pkg.workbookPart, REL.sharedStrings, DEFAULT_SHARED_STRINGS);
  const doc = part ? await pkg.xml(part) : null;
  if (!doc?.documentElement) return [];
  return childElements(doc.documentElement, 'si').map(stringItemText);
};

/** For each cell style (`cellXfs` index), whether its number format shows a date or time. */
const readDateStyles = async (pkg: XlsxPackage): Promise<boolean[]> => {
  const part = await pkg.partByType(pkg.workbookPart, REL.styles, DEFAULT_STYLES);
  const doc = part ? await pkg.xml(part) : null;
  if (!doc?.documentElement) return [];
  const custom = new Map<number, string>();
  const numFmts = firstChild(doc.documentElement, 'numFmts');
  for (const fmt of numFmts ? childElements(numFmts, 'numFmt') : []) {
    const id = Number(attr(fmt, 'numFmtId'));
    if (Number.isInteger(id)) custom.set(id, attr(fmt, 'formatCode') ?? '');
  }
  const cellXfs = firstChild(doc.documentElement, 'cellXfs');
  return (cellXfs ? childElements(cellXfs, 'xf') : []).map((xf) => {
    const id = Number(attr(xf, 'numFmtId') ?? '0');
    return Number.isInteger(id) && isDateFormat(id, custom);
  });
};

// ------------------------------------------------------------------ cells

const valueOf = (c: Element): string | null => {
  const v = firstChild(c, 'v');
  return v ? (v.textContent ?? '') : null;
};

const sharedStringText = (c: Element, raw: string, ctx: CellContext): string => {
  const index = Number(raw.trim());
  const text = Number.isInteger(index) ? ctx.shared[index] : undefined;
  if (text === undefined) {
    throw new AppError('E-IMP-003', `Cell ${attr(c, 'r') ?? '?'} of sheet "${ctx.sheet}" names shared string ${raw.trim()}, but the workbook has ${ctx.shared.length}`,
      { sheet: ctx.sheet, cell: attr(c, 'r'), index: raw.trim(), shared: ctx.shared.length });
  }
  return text;
};

const numberText = (c: Element, raw: string, ctx: CellContext): string => {
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  const value = Number(trimmed);
  if (!Number.isFinite(value)) return trimmed;
  const style = Number(attr(c, 's') ?? '0');
  if (Number.isInteger(style) && ctx.dateStyles[style] === true) return formatSerialDate(value, ctx.date1904) ?? formatNumber(value);
  return formatNumber(value);
};

/** The displayed text of one cell (`c`), by its type `t`; a formula cell shows its cached value. */
const cellText = (c: Element, ctx: CellContext): string => {
  const type = attr(c, 't') ?? 'n';
  const raw = valueOf(c);
  const inline = firstChild(c, 'is');
  switch (type) {
    case 's':
      return raw === null ? '' : sharedStringText(c, raw, ctx);
    case 'inlineStr':
      return inline ? stringItemText(inline) : raw === null ? '' : decodeEscapes(raw);
    case 'str':
      return raw === null ? '' : decodeEscapes(raw);
    case 'b':
      return raw === null || raw.trim() === '' ? '' : TRUE_VALUES.has(raw.trim().toLowerCase()) ? 'TRUE' : 'FALSE';
    case 'e':
      return raw === null ? '' : raw.trim();
    case 'd':
      return raw === null ? '' : formatIsoDate(raw);
    case 'n':
      if (raw === null) return inline ? stringItemText(inline) : '';
      return numberText(c, raw, ctx);
    default:
      return raw === null ? '' : decodeEscapes(raw);
  }
};

// ------------------------------------------------------------------ sheets

const tooLarge = (sheet: string, detail: string, context: Record<string, unknown>): AppError =>
  new AppError('E-IMP-003', `Sheet "${sheet}" ${detail}`, { sheet, ...context });

const rowIndexOf = (row: Element, previous: number, sheet: string): number => {
  const r = attr(row, 'r');
  if (r !== null) {
    const number = Number(r.trim());
    if (!Number.isInteger(number) || number < 1) throw new AppError('E-IMP-003', `Sheet "${sheet}" has a row numbered "${r}"`, { sheet, row: r });
    return number - 1;
  }
  // A writer that leaves rows unnumbered may still number its cells; else the row follows the last.
  for (const c of childElements(row, 'c')) {
    const ref = attr(c, 'r');
    const parsed = ref === null ? null : parseCellRef(ref);
    if (parsed) return parsed.row;
  }
  return previous + 1;
};

const mergesOf = (root: Element, sheet: string, limits: Required<ReadLimits>): MergeRange[] => {
  const container = firstChild(root, 'mergeCells');
  if (!container) return [];
  return childElements(container, 'mergeCell').map((el) => {
    const ref = attr(el, 'ref') ?? '';
    const [from, to = from] = ref.split(':');
    const a = from === undefined ? null : parseCellRef(from);
    const b = parseCellRef(to ?? '');
    if (!a || !b) throw new AppError('E-IMP-003', `Sheet "${sheet}" has a merged range "${ref}" that is no cell range`, { sheet, ref });
    const range = { top: Math.min(a.row, b.row), left: Math.min(a.col, b.col), bottom: Math.max(a.row, b.row), right: Math.max(a.col, b.col) };
    if (range.right >= limits.maxColumns) throw tooLarge(sheet, `has a merged range ${ref} past column ${columnName(limits.maxColumns - 1)}`, { ref, limit: limits.maxColumns });
    if (range.bottom >= limits.maxRows) throw tooLarge(sheet, `has a merged range ${ref} past row ${limits.maxRows}`, { ref, limit: limits.maxRows });
    return range;
  });
};

interface ParsedSheet {
  readonly sheet: SheetData;
  readonly cells: number;
}

const parseWorksheet = (doc: Document, entry: SheetEntry, ctx: CellContext, limits: Required<ReadLimits>): ParsedSheet => {
  const root = doc.documentElement;
  const sheetData = root ? firstChild(root, 'sheetData') : null;
  const values = new Map<number, Map<number, string>>();
  let height = 0;
  let width = 0;
  let cells = 0;
  let previousRow = -1;
  for (const row of sheetData ? childElements(sheetData, 'row') : []) {
    const rowIndex = rowIndexOf(row, previousRow, entry.name);
    previousRow = rowIndex;
    let previousCol = -1;
    for (const c of childElements(row, 'c')) {
      const ref = attr(c, 'r');
      const parsed = ref === null ? null : parseCellRef(ref);
      if (ref !== null && !parsed) throw new AppError('E-IMP-003', `Sheet "${entry.name}" has a cell named "${ref}"`, { sheet: entry.name, cell: ref });
      const col = parsed ? parsed.col : previousCol + 1;
      previousCol = col;
      if (col >= limits.maxColumns) throw tooLarge(entry.name, `has a cell past column ${columnName(limits.maxColumns - 1)} (${ref ?? `row ${rowIndex + 1}`})`, { cell: ref, limit: limits.maxColumns });
      const text = cellText(c, ctx);
      if (text === '') continue;
      if (rowIndex >= limits.maxRows) throw tooLarge(entry.name, `has text in row ${rowIndex + 1}, past the limit of ${limits.maxRows} rows`, { row: rowIndex + 1, limit: limits.maxRows });
      let rowValues = values.get(rowIndex);
      if (!rowValues) values.set(rowIndex, (rowValues = new Map()));
      if (!rowValues.has(col)) cells++;
      rowValues.set(col, text);
      height = Math.max(height, rowIndex + 1);
      width = Math.max(width, col + 1);
    }
  }
  const merges = root ? mergesOf(root, entry.name, limits) : [];
  let spanRows = height;
  let spanCols = width;
  for (const m of merges) {
    if (values.get(m.top)?.get(m.left) === undefined) continue;
    spanRows = Math.max(spanRows, m.bottom + 1);
    spanCols = Math.max(spanCols, m.right + 1);
  }
  if (spanRows * spanCols > limits.maxGridCells) {
    throw tooLarge(entry.name, `spans ${spanRows} rows x ${spanCols} columns, more than ${limits.maxGridCells} cells`, { rows: spanRows, columns: spanCols, limit: limits.maxGridCells });
  }
  const rows = Array.from({ length: height }, (_, r) => {
    const out = new Array<string>(width).fill('');
    for (const [col, text] of values.get(r) ?? []) out[col] = text;
    return out;
  });
  return { sheet: { name: entry.name, hidden: entry.hidden, rows, merges }, cells };
};

const readSheet = async (pkg: XlsxPackage, entry: SheetEntry, ctx: CellContext, limits: Required<ReadLimits>): Promise<ParsedSheet> => {
  const rels = await pkg.relationships(pkg.workbookPart);
  const rel = rels.find((r) => r.id === entry.relId);
  if (!rel || rel.external) {
    throw new AppError('E-IMP-003', `Sheet "${entry.name}" points at relationship ${entry.relId ?? '(none)'}, which the workbook does not have`, { sheet: entry.name, relId: entry.relId });
  }
  // Chart sheets, dialog sheets and macro sheets hold no cells; they keep their place as empty sheets.
  if (!relTypeIs(rel.type, REL.worksheet)) return { sheet: { name: entry.name, hidden: entry.hidden, rows: [], merges: [] }, cells: 0 };
  const doc = await pkg.xml(resolveTarget(pkg.workbookPart, rel.target));
  return parseWorksheet(doc, entry, { ...ctx, sheet: entry.name }, limits);
};

// ------------------------------------------------------------------ entry points

/**
 * Reads every sheet of an .xlsx workbook as displayed text. Throws E-IMP-001 when the bytes are
 * no .xlsx workbook (an old .xls is named so in the detail) and E-IMP-003 when a part is
 * malformed or a limit is exceeded.
 *
 * @param bytes the file's bytes
 * @param limits lower limits for tests; the defaults are `XLSX_LIMITS`
 */
export const readWorkbook = (bytes: Uint8Array, limits: ReadLimits = {}): Promise<WorkbookData> =>
  log.span('read', { bytes: bytes.length }, async (sp) => {
    const effective: Required<ReadLimits> = { ...XLSX_LIMITS, ...limits };
    const pkg = await XlsxPackage.open(bytes, effective.maxUncompressedBytes);
    const root = workbookRoot(await pkg.xml(pkg.workbookPart), pkg.workbookPart);
    const entries = sheetEntriesOf(root);
    const ctx: CellContext = { sheet: '', shared: await readSharedStrings(pkg), dateStyles: await readDateStyles(pkg), date1904: isDate1904(root) };
    const parsed: ParsedSheet[] = [];
    for (const entry of entries) parsed.push(await readSheet(pkg, entry, ctx, effective));
    const sheets = parsed.map((p) => p.sheet);
    sp.note({
      sheets: sheets.length,
      rows: sheets.reduce((sum, s) => sum + s.rows.length, 0),
      cells: parsed.reduce((sum, p) => sum + p.cells, 0),
      merges: sheets.reduce((sum, s) => sum + s.merges.length, 0),
    });
    return { sheets };
  });

/**
 * Copies each merged range's top-left text into every cell of the range (a view for callers that
 * read row by row). The grid grows to hold a range that reaches past it when the range has text;
 * merges and every other field stay as they were.
 */
export const fillMerges = (sheet: SheetData): SheetData => {
  let height = sheet.rows.length;
  let width = sheet.rows.reduce((max, row) => Math.max(max, row.length), 0);
  const anchors = sheet.merges.map((m) => sheet.rows[m.top]?.[m.left] ?? '');
  sheet.merges.forEach((m, i) => {
    if (anchors[i] === '') return;
    height = Math.max(height, m.bottom + 1);
    width = Math.max(width, m.right + 1);
  });
  const rows = Array.from({ length: height }, (_, r) => {
    const source = sheet.rows[r] ?? [];
    return Array.from({ length: width }, (_, c) => source[c] ?? '');
  });
  sheet.merges.forEach((m, i) => {
    const text = anchors[i] ?? '';
    for (let r = m.top; r <= Math.min(m.bottom, height - 1); r++) {
      const row = rows[r];
      if (!row) continue;
      for (let c = m.left; c <= Math.min(m.right, width - 1); c++) row[c] = text;
    }
  });
  return { ...sheet, rows };
};
