/**
 * Use case: import a review-comment spreadsheet.
 *
 * Preview first (nothing written): which sheets the file has, the detected header row and
 * column mapping, the document type guessed for the rows, how many items, what changed against
 * the current import of that document type, and the rows that could not be read. The user may
 * change sheet, header row, mapping and document type; the preview is computed again. Import
 * then writes exactly what the last preview showed.
 *
 * Every import is kept; the newest of a document type is the current one. Matching to findings
 * is never stored (see domain/reviewItems.ts), so it follows new imports and tracker changes.
 */

import { createHash } from 'node:crypto';
import {
  diffItems,
  guessDocumentType,
  guessHeader,
  mapHeaders,
  parseReviewRows,
  REVIEW_FIELD_WORDS,
  type ColumnMapping,
  type ItemChange,
  type ParsedReviewItem,
  type ParseProblem,
  type ReviewField,
} from '../domain/reviewItems.ts';
import { AppError } from '../errors.ts';
import { currentRef, getLogger } from '../observability/log.ts';
import type { FindingStore, ReviewImportSummary } from './findingStore.ts';
import type { Clock, WorkbookReader, WorkbookSheet } from './ports.ts';
import type { Settings } from './settings.ts';

const log = getLogger('review');
const SAMPLE_ITEMS = 3;
const REQUIRED: readonly ReviewField[] = ['no', 'comment'];

export interface ReviewImportOptions {
  readonly sheet?: string | undefined;
  /** 0-based header row; absent: detected. */
  readonly headerRow?: number | undefined;
  /** Field -> column index (0-based) or null; absent: from the header texts. */
  readonly fields?: Partial<Record<ReviewField, number | null>> | undefined;
  readonly docType?: string | undefined;
}

export interface ReviewImportPreview {
  readonly fileName: string;
  readonly digest: string;
  readonly sheets: readonly { readonly name: string; readonly rows: number; readonly hidden: boolean }[];
  readonly sheet: string;
  /** 0-based; null when no header row was found. */
  readonly headerRow: number | null;
  readonly headers: readonly string[];
  readonly mapping: ColumnMapping | null;
  /** Required fields with no column. */
  readonly missing: readonly string[];
  readonly guessedDocType: string | null;
  readonly docType: string | null;
  readonly docTypes: readonly string[];
  readonly itemCount: number;
  readonly sample: readonly ParsedReviewItem[];
  readonly problems: readonly ParseProblem[];
  /** Against the current import of the same document type; null when there is none. */
  readonly changes: readonly ItemChange[] | null;
  readonly sameFileAsCurrent: boolean;
  /** True when importing would write something sensible. */
  readonly ready: boolean;
}

interface Computed {
  readonly preview: ReviewImportPreview;
  readonly items: readonly ParsedReviewItem[];
}

const compute = (sheets: readonly WorkbookSheet[], bytes: Uint8Array, fileName: string, options: ReviewImportOptions, store: FindingStore, settings: Settings): Computed => {
  const digest = createHash('sha256').update(bytes).digest('hex');
  const visible = sheets.filter((s) => !s.hidden);
  // Default sheet: the first visible one with a recognisable header.
  const chosen = sheets.find((s) => s.name === options.sheet)
    ?? visible.find((s) => guessHeader(s.rows) !== null) ?? visible[0] ?? sheets[0];
  if (!chosen) throw new AppError('E-IMP-002', 'the workbook has no sheet');
  const guess = guessHeader(chosen.rows);
  const headerRow = options.headerRow ?? guess?.headerRow ?? null;
  const headers = headerRow === null ? [] : [...(chosen.rows[headerRow] ?? [])];
  let mapping: ColumnMapping | null = headerRow === null ? null : mapHeaders(headers);
  if (mapping && options.fields) {
    const fields = { ...mapping.fields, ...options.fields };
    const used = new Set(Object.values(fields).filter((v): v is number => v !== null));
    mapping = { fields, extra: headers.map((header, index) => ({ index, header: header.trim() })).filter((h) => h.header && !used.has(h.index)) };
  }
  const missing = mapping ? REQUIRED.filter((f) => mapping?.fields[f] === null).map((f) => REVIEW_FIELD_WORDS[f]) : REQUIRED.map((f) => REVIEW_FIELD_WORDS[f]);
  const parsed = mapping && headerRow !== null && !missing.length ? parseReviewRows(chosen.rows, headerRow, mapping) : { items: [], problems: [] };
  const docTypes = settings.titlePattern.docTypes;
  const components = store.findingFacts().length ? store.listFindings({}).rows.flatMap((r) => r.components) : [];
  const guessedDocType = guessDocumentType(parsed.items, docTypes, components);
  const docType = options.docType ?? guessedDocType;
  const current = docType ? store.reviewImports().find((i) => i.current && i.docType === docType) ?? null : null;
  const changes = docType && current ? diffItems(store.currentReviewItems(docType), parsed.items) : null;
  return {
    items: parsed.items,
    preview: {
      fileName, digest,
      sheets: sheets.map((s) => ({ name: s.name, rows: s.rows.length, hidden: s.hidden })),
      sheet: chosen.name, headerRow, headers, mapping, missing,
      guessedDocType, docType, docTypes,
      itemCount: parsed.items.length, sample: parsed.items.slice(0, SAMPLE_ITEMS), problems: parsed.problems,
      changes, sameFileAsCurrent: current?.fileDigest === digest,
      ready: Boolean(docType) && !missing.length && parsed.items.length > 0,
    },
  };
};

export interface ReviewImportDeps {
  readonly workbooks: WorkbookReader;
  readonly store: FindingStore;
  readonly clock: Clock;
}

export const previewReviewImport = (deps: ReviewImportDeps, settings: Settings, bytes: Uint8Array, fileName: string, options: ReviewImportOptions): Promise<ReviewImportPreview> =>
  log.span('preview', { fileName, bytes: bytes.byteLength, ...options, fields: undefined }, async (sp) => {
    const sheets = await deps.workbooks.read(bytes);
    const { preview } = compute(sheets, bytes, fileName, options, deps.store, settings);
    sp.note({ sheet: preview.sheet, headerRow: preview.headerRow, items: preview.itemCount, problems: preview.problems.length, docType: preview.docType, missing: preview.missing });
    return preview;
  });

export const importReview = (deps: ReviewImportDeps, settings: Settings, bytes: Uint8Array, fileName: string, options: ReviewImportOptions): Promise<ReviewImportSummary> =>
  log.span('import', { fileName, bytes: bytes.byteLength }, async (sp) => {
    const sheets = await deps.workbooks.read(bytes);
    const { preview, items } = compute(sheets, bytes, fileName, options, deps.store, settings);
    if (preview.headerRow === null || !preview.mapping) throw new AppError('E-IMP-002', `no row in "${preview.sheet}" has both a No and a comment column`, { sheet: preview.sheet });
    if (preview.missing.length) throw new AppError('E-IMP-002', `columns not found: ${preview.missing.join(', ')}`, { sheet: preview.sheet });
    if (!preview.docType) throw new AppError('E-APP-400', 'choose the document type of these items');
    if (!items.length) throw new AppError('E-IMP-002', 'the sheet has no numbered rows below the header');
    const id = deps.store.saveReviewImport({
      at: deps.clock.nowIso(), fileName, fileDigest: preview.digest, sheet: preview.sheet, docType: preview.docType,
      headerRow: preview.headerRow, mapping: preview.mapping, items, changes: preview.changes ?? [], problems: preview.problems, ref: currentRef(),
    });
    for (const problem of preview.problems) log.warn('import.row', problem.message, { row: problem.row, sheet: preview.sheet });
    sp.note({ id, items: items.length, docType: preview.docType, changes: preview.changes?.length ?? null });
    const saved = deps.store.reviewImports().find((i) => i.id === id);
    if (!saved) throw new AppError('E-STO-001', 'the import was written but cannot be read back');
    return saved;
  });
