/**
 * Test helper: builds small but complete .xlsx packages from a spec, so tests never need binary
 * fixtures or Excel.
 *
 *   await buildXlsx({
 *     sheets: [{
 *       name: 'Comments',
 *       rows: [
 *         ['No', 'Gorus'],                                  // strings go to sharedStrings.xml
 *         [1, { shared: [{ text: 'Bold ', bold: true }, { text: 'rest' }] }],
 *         { r: 7, cells: [2, { serial: 46307, format: 14 }] }, // a gap in row numbers, a date
 *       ],
 *       merges: ['B2:B4'],
 *     }],
 *   });
 *
 * Cell specs: a string is a shared string, a number a number cell, a boolean a `t="b"` cell,
 * null an empty position (no element, or `<c/>` when the row leaves out cell references).
 * Objects: `shared` / `inline` text (plain or rich runs, with `space` to force or drop
 * `xml:space="preserve"`), `formula` with a cached value, `error`, `serial` with a number format
 * (built-in id or custom code), `iso` for a `t="d"` cell, `v` for a raw value with any `t`/`s`,
 * and `xml` for a raw `<c>` element.
 */

import JSZip from 'jszip';

export interface RichRun {
  readonly text: string;
  readonly bold?: boolean;
  /** `preserve` writes xml:space="preserve", `none` leaves it out; default: preserve when needed. */
  readonly space?: 'preserve' | 'none';
}

export type StringSpec = string | readonly RichRun[];

export type CellSpec =
  | null
  | string
  | number
  | boolean
  | { readonly shared: StringSpec; readonly phonetic?: string; readonly space?: 'preserve' | 'none' }
  | { readonly inline: StringSpec; readonly space?: 'preserve' | 'none' }
  | { readonly formula: string; readonly cached?: string | number | boolean; readonly cachedError?: string }
  | { readonly error: string }
  | { readonly serial: number; readonly format: number | string }
  | { readonly iso: string }
  | { readonly v: string; readonly t?: string; readonly s?: number }
  | { readonly xml: string };

export interface RowSpec {
  /** Row number (1-based); default the previous row's + 1. `null` leaves the attribute out. */
  readonly r?: number | null;
  readonly cells: readonly CellSpec[];
  /** Leave the `r` attribute out of every cell. */
  readonly noCellRefs?: boolean;
}

export interface SheetSpec {
  readonly name: string;
  readonly rows?: readonly (readonly CellSpec[] | RowSpec)[];
  readonly merges?: readonly string[];
  readonly state?: 'hidden' | 'veryHidden';
  /** The sheet's part name; default `xl/worksheets/sheet<n>.xml`. */
  readonly part?: string;
  /** A chart sheet (no cells). */
  readonly chart?: boolean;
  /** Raw worksheet XML replacing the generated part. */
  readonly rawXml?: string;
}

export interface WorkbookSpec {
  readonly sheets: readonly SheetSpec[];
  readonly date1904?: boolean;
  /** Write sheet targets as absolute part names (`/xl/worksheets/...`). */
  readonly absoluteTargets?: boolean;
  /** Number relationship ids against the sheet order and list them in reverse. */
  readonly shuffleRelationships?: boolean;
  /** Parts written as given, replacing generated ones (raw XML text). */
  readonly parts?: Readonly<Record<string, string>>;
  /** Parts left out of the package. */
  readonly omit?: readonly string[];
}

const DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n';
const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL_BASE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKG_RELS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const FIRST_CUSTOM_FORMAT = 164;

export const escapeXml = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export const columnLetters = (col: number): string => {
  let name = '';
  for (let n = col + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
};

const needsPreserve = (text: string): boolean => /^\s|\s$/.test(text);

const tXml = (text: string, space?: 'preserve' | 'none'): string => {
  const preserve = space === 'preserve' || (space === undefined && needsPreserve(text));
  return `<t${preserve ? ' xml:space="preserve"' : ''}>${escapeXml(text)}</t>`;
};

const stringItemXml = (spec: StringSpec, space?: 'preserve' | 'none', phonetic?: string): string => {
  const body = typeof spec === 'string'
    ? tXml(spec, space)
    : spec.map((run) => `<r>${run.bold ? '<rPr><b/><sz val="11"/></rPr>' : '<rPr><sz val="11"/></rPr>'}${tXml(run.text, run.space)}</r>`).join('');
  return body + (phonetic === undefined ? '' : `<rPh sb="0" eb="1"><t>${escapeXml(phonetic)}</t></rPh>`);
};

interface BuildState {
  readonly shared: string[];
  readonly sharedIndex: Map<string, number>;
  /** Format key ("14" or "code:dd.mm.yyyy") -> cellXfs index. */
  readonly styles: Map<string, number>;
  readonly customFormats: Map<string, number>;
}

const sharedRef = (state: BuildState, xml: string): number => {
  let index = state.sharedIndex.get(xml);
  if (index === undefined) {
    index = state.shared.length;
    state.shared.push(xml);
    state.sharedIndex.set(xml, index);
  }
  return index;
};

const styleRef = (state: BuildState, format: number | string): number => {
  const key = typeof format === 'number' ? String(format) : `code:${format}`;
  let index = state.styles.get(key);
  if (index === undefined) {
    if (typeof format === 'string' && !state.customFormats.has(format)) state.customFormats.set(format, FIRST_CUSTOM_FORMAT + state.customFormats.size);
    index = state.styles.size + 1;
    state.styles.set(key, index);
  }
  return index;
};

const cellXml = (cell: CellSpec, ref: string, state: BuildState): string => {
  const r = ref ? ` r="${ref}"` : '';
  if (cell === null) return ref ? '' : '<c/>';
  if (typeof cell === 'string') return `<c${r} t="s"><v>${sharedRef(state, stringItemXml(cell))}</v></c>`;
  if (typeof cell === 'number') return `<c${r}><v>${cell}</v></c>`;
  if (typeof cell === 'boolean') return `<c${r} t="b"><v>${cell ? 1 : 0}</v></c>`;
  if ('xml' in cell) return cell.xml;
  if ('shared' in cell) return `<c${r} t="s"><v>${sharedRef(state, stringItemXml(cell.shared, cell.space, cell.phonetic))}</v></c>`;
  if ('inline' in cell) return `<c${r} t="inlineStr"><is>${stringItemXml(cell.inline, cell.space)}</is></c>`;
  if ('formula' in cell) {
    const f = `<f>${escapeXml(cell.formula)}</f>`;
    if (cell.cachedError !== undefined) return `<c${r} t="e">${f}<v>${escapeXml(cell.cachedError)}</v></c>`;
    if (cell.cached === undefined) return `<c${r}>${f}</c>`;
    if (typeof cell.cached === 'string') return `<c${r} t="str">${f}<v>${escapeXml(cell.cached)}</v></c>`;
    if (typeof cell.cached === 'boolean') return `<c${r} t="b">${f}<v>${cell.cached ? 1 : 0}</v></c>`;
    return `<c${r}>${f}<v>${cell.cached}</v></c>`;
  }
  if ('error' in cell) return `<c${r} t="e"><v>${escapeXml(cell.error)}</v></c>`;
  if ('serial' in cell) return `<c${r} s="${styleRef(state, cell.format)}"><v>${cell.serial}</v></c>`;
  if ('iso' in cell) return `<c${r} t="d"><v>${escapeXml(cell.iso)}</v></c>`;
  const t = cell.t ? ` t="${cell.t}"` : '';
  const s = cell.s !== undefined ? ` s="${cell.s}"` : '';
  return `<c${r}${t}${s}><v>${escapeXml(cell.v)}</v></c>`;
};

const isRowSpec = (row: readonly CellSpec[] | RowSpec): row is RowSpec => !Array.isArray(row);

const worksheetXml = (sheet: SheetSpec, state: BuildState): string => {
  let previous = 0;
  const rows = (sheet.rows ?? []).map((row) => {
    const spec: RowSpec = isRowSpec(row) ? row : { cells: row };
    const number = spec.r === null || spec.r === undefined ? previous + 1 : spec.r;
    previous = number;
    const rAttr = spec.r === null ? '' : ` r="${number}"`;
    const cells = spec.cells.map((cell, col) => cellXml(cell, spec.noCellRefs ? '' : `${columnLetters(col)}${number}`, state)).join('');
    return `<row${rAttr}>${cells}</row>`;
  }).join('');
  const merges = sheet.merges?.length
    ? `<mergeCells count="${sheet.merges.length}">${sheet.merges.map((m) => `<mergeCell ref="${m}"/>`).join('')}</mergeCells>`
    : '';
  return `${DECL}<worksheet xmlns="${MAIN}" xmlns:r="${R}"><sheetViews><sheetView workbookViewId="0"/></sheetViews>`
    + `<sheetFormatPr defaultRowHeight="15"/><sheetData>${rows}</sheetData>${merges}<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/></worksheet>`;
};

const stylesXml = (state: BuildState): string => {
  const numFmts = state.customFormats.size
    ? `<numFmts count="${state.customFormats.size}">${[...state.customFormats].map(([code, id]) => `<numFmt numFmtId="${id}" formatCode="${escapeXml(code)}"/>`).join('')}</numFmts>`
    : '';
  const xfs = ['<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>',
    ...[...state.styles.keys()].map((key) => {
      const id = key.startsWith('code:') ? state.customFormats.get(key.slice(5)) : Number(key);
      return `<xf numFmtId="${id}" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>`;
    })];
  return `${DECL}<styleSheet xmlns="${MAIN}">${numFmts}<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>`
    + '<fills count="1"><fill><patternFill patternType="none"/></fill></fills><borders count="1"><border/></borders>'
    + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
    + `<cellXfs count="${xfs.length}">${xfs.join('')}</cellXfs></styleSheet>`;
};

/** Builds the package as bytes. */
export const buildXlsx = async (spec: WorkbookSpec): Promise<Uint8Array> => {
  const state: BuildState = { shared: [], sharedIndex: new Map(), styles: new Map(), customFormats: new Map() };
  const count = spec.sheets.length;
  const sheetParts = spec.sheets.map((sheet, i) => {
    const part = sheet.part ?? (sheet.chart ? `xl/chartsheets/sheet${i + 1}.xml` : `xl/worksheets/sheet${i + 1}.xml`);
    const relId = spec.shuffleRelationships ? `rId${count - i}` : `rId${i + 1}`;
    const xml = sheet.rawXml ?? (sheet.chart
      ? `${DECL}<chartsheet xmlns="${MAIN}" xmlns:r="${R}"><sheetViews><sheetView workbookViewId="0"/></sheetViews></chartsheet>`
      : worksheetXml(sheet, state));
    return { sheet, part, relId, xml };
  });

  const sheetsXml = sheetParts.map(({ sheet, relId }, i) =>
    `<sheet name="${escapeXml(sheet.name)}" sheetId="${i + 1}"${sheet.state ? ` state="${sheet.state}"` : ''} r:id="${relId}"/>`).join('');
  const workbook = `${DECL}<workbook xmlns="${MAIN}" xmlns:r="${R}"><workbookPr${spec.date1904 ? ' date1904="1"' : ''}/>`
    + `<bookViews><workbookView/></bookViews><sheets>${sheetsXml}</sheets><calcPr calcId="191029"/></workbook>`;

  const sheetRels = sheetParts.map(({ sheet, part, relId }) => {
    const target = spec.absoluteTargets ? `/${part}` : part.replace(/^xl\//, '');
    return `<Relationship Id="${relId}" Type="${REL_BASE}/${sheet.chart ? 'chartsheet' : 'worksheet'}" Target="${target}"/>`;
  });
  if (spec.shuffleRelationships) sheetRels.reverse();
  const workbookRels = `${DECL}<Relationships xmlns="${PKG_RELS}">${sheetRels.join('')}`
    + `<Relationship Id="rIdStyles" Type="${REL_BASE}/styles" Target="styles.xml"/>`
    + `<Relationship Id="rIdStrings" Type="${REL_BASE}/sharedStrings" Target="sharedStrings.xml"/></Relationships>`;

  const sharedStrings = `${DECL}<sst xmlns="${MAIN}" count="${state.shared.length}" uniqueCount="${state.shared.length}">`
    + `${state.shared.map((item) => `<si>${item}</si>`).join('')}</sst>`;

  const overrides = [
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
    ...sheetParts.map(({ part, sheet }) => `<Override PartName="/${part}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.${sheet.chart ? 'chartsheet' : 'worksheet'}+xml"/>`),
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>',
    '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>',
  ].join('');

  const parts = new Map<string, string>([
    ['[Content_Types].xml', `${DECL}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + `<Default Extension="xml" ContentType="application/xml"/>${overrides}</Types>`],
    ['_rels/.rels', `${DECL}<Relationships xmlns="${PKG_RELS}"><Relationship Id="rId1" Type="${REL_BASE}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ['xl/workbook.xml', workbook],
    ['xl/_rels/workbook.xml.rels', workbookRels],
    ...sheetParts.map(({ part, xml }): [string, string] => [part, xml]),
    ['xl/styles.xml', stylesXml(state)],
    ['xl/sharedStrings.xml', sharedStrings],
  ]);
  for (const [name, xml] of Object.entries(spec.parts ?? {})) parts.set(name, xml);
  for (const name of spec.omit ?? []) parts.delete(name);

  return zipParts(parts);
};

/** Zips parts (name -> text or bytes) as Excel would, deflated. */
export const zipParts = async (parts: ReadonlyMap<string, string | Uint8Array>): Promise<Uint8Array> => {
  const zip = new JSZip();
  for (const [name, content] of parts) zip.file(name, content);
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
};
