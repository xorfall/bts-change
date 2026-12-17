/**
 * Review items: the rows of an imported review-comment spreadsheet, and how they meet the
 * findings of the issue tracker. Pure: rows in, items and matches out.
 *
 * Spreadsheet shape (one header row, then one item per number):
 *
 *   No | Project | Document name | Document no | Reviewer | Section | Comment | Response | <extra...>
 *   1  | ...     | ...           | ...         | ...      | 1.1 ... | text    | text     | meeting notes
 *      |         |               |             |          |         | more    |          |          <- continuation
 *   2  | ...
 *
 * A row whose No cell is empty continues the item above it (long texts are often typed over
 * several rows or in vertically merged cells): its texts are appended with a line break.
 *
 * Matching: an item belongs to a document type (chosen at import) and has a number; a finding
 * has a document type and the item numbers its title lists. They meet when both are equal.
 * The match is computed every time it is shown, never stored, so a new import, a new finding
 * or a changed title is reflected at once.
 */

export const REVIEW_FIELDS = ['no', 'project', 'documentName', 'documentNumber', 'reviewer', 'section', 'comment', 'response'] as const;
export type ReviewField = (typeof REVIEW_FIELDS)[number];

export const REVIEW_FIELD_WORDS: Record<ReviewField, string> = {
  no: 'No',
  project: 'Project',
  documentName: 'Document name',
  documentNumber: 'Document number',
  reviewer: 'Reviewer',
  section: 'Section',
  comment: 'Comment',
  response: 'Response',
};

/** Header texts recognised for each field, folded (see `fold`). Extend here for new sheets. */
export const HEADER_SYNONYMS: Record<ReviewField, readonly string[]> = {
  no: ['no', 'sirano', 'sira', 'itemno', 'item', 'aino', 'ai', 'number'],
  project: ['projeadi', 'proje', 'project', 'projectname'],
  documentName: ['dokumanadi', 'dokumanismi', 'documentname', 'document', 'dokuman'],
  documentNumber: ['dokumanno', 'dokumannumarasi', 'documentnumber', 'documentno', 'docno'],
  reviewer: ['gorusveren', 'reviewer', 'gorusuveren', 'yorumlayan'],
  section: ['bolum', 'section', 'chapter', 'kisim'],
  comment: ['gorus', 'gorusler', 'comment', 'comments', 'finding', 'bulgu'],
  response: ['yorumlari', 'yorum', 'yorumlar', 'response', 'cevap', 'yanit', 'answer'],
};

/** Lower case, Turkish letters to ASCII, only letters and digits ("Doküman No" -> "dokumanno"). */
export const fold = (text: string): string => text
  .replace(/İ/g, 'i').replace(/I/g, 'i').toLowerCase()
  .replace(/ı/g, 'i').replace(/ç/g, 'c').replace(/ğ/g, 'g').replace(/ö/g, 'o').replace(/ş/g, 's').replace(/ü/g, 'u')
  .normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .replace(/[^a-z0-9#]/g, '');

export interface ColumnMapping {
  /** Column index (0-based) of each known field; null when the sheet has no such column. */
  readonly fields: Readonly<Record<ReviewField, number | null>>;
  /** Every other non-empty header column, kept as an extra text (e.g. meeting notes). */
  readonly extra: readonly { readonly index: number; readonly header: string }[];
}

export interface HeaderGuess {
  /** 0-based row index of the header row. */
  readonly headerRow: number;
  readonly mapping: ColumnMapping;
  readonly headers: readonly string[];
}

const HEADER_SCAN_ROWS = 40;

/** Maps one header row; a header matches a field when its folded text equals a synonym. */
export const mapHeaders = (headers: readonly string[]): ColumnMapping => {
  const fields = Object.fromEntries(REVIEW_FIELDS.map((f) => [f, null])) as Record<ReviewField, number | null>;
  const used = new Set<number>();
  // Exact synonyms first, field by field in REVIEW_FIELDS order, so "Dokuman No" goes to the
  // number and never to the name, and "Gorus Veren" to the reviewer and never to the comment.
  for (const field of REVIEW_FIELDS) {
    const index = headers.findIndex((h, i) => !used.has(i) && HEADER_SYNONYMS[field].includes(fold(h)));
    if (index >= 0) {
      fields[field] = index;
      used.add(index);
    }
  }
  // Then headers that contain a field's word ("<Project> YORUMLARI" is the response column),
  // for fields still without a column.
  for (const field of REVIEW_FIELDS) {
    if (fields[field] !== null) continue;
    const words = HEADER_CONTAINS[field];
    const index = headers.findIndex((h, i) => !used.has(i) && words.some((w) => fold(h).includes(w)));
    if (index >= 0) {
      fields[field] = index;
      used.add(index);
    }
  }
  const extra = headers.map((header, index) => ({ index, header: header.trim() })).filter((h) => h.header && !used.has(h.index));
  return { fields, extra };
};

/** Words a header may contain for a field when no header equals a synonym. */
export const HEADER_CONTAINS: Record<ReviewField, readonly string[]> = {
  no: [],
  project: ['proje', 'project'],
  documentName: ['dokumanadi', 'documentname'],
  documentNumber: ['dokumanno', 'documentno', 'documentnumber'],
  reviewer: ['gorusveren', 'reviewer'],
  section: ['bolum', 'section'],
  comment: ['gorus', 'comment', 'bulgu'],
  response: ['yorum', 'response', 'cevap', 'yanit'],
};

/** The first row (within the first 40) that has both a No and a Comment column. */
export const guessHeader = (rows: readonly (readonly string[])[]): HeaderGuess | null => {
  for (let r = 0; r < Math.min(rows.length, HEADER_SCAN_ROWS); r++) {
    const headers = rows[r] ?? [];
    const mapping = mapHeaders(headers);
    if (mapping.fields.no !== null && mapping.fields.comment !== null) return { headerRow: r, mapping, headers };
  }
  return null;
};

/**
 * One spreadsheet row of an item that holds text. Reviewers enter several findings under one
 * item number as several rows next to one (merged) No cell; each such row is a part. A long
 * text in a vertically merged cell is one part (only its first row holds the text).
 */
export interface ReviewPart {
  /** 1-based spreadsheet row. */
  readonly row: number;
  readonly section: string;
  readonly reviewer: string;
  readonly comment: string;
  readonly response: string;
  readonly extra: Readonly<Record<string, string>>;
}

export interface ParsedReviewItem {
  readonly itemNo: number;
  readonly project: string;
  readonly documentName: string;
  readonly documentNumber: string;
  readonly reviewer: string;
  readonly section: string;
  readonly comment: string;
  readonly response: string;
  /** Extra columns by header text. */
  readonly extra: Readonly<Record<string, string>>;
  /** 1-based spreadsheet rows the item spans. */
  readonly firstRow: number;
  readonly lastRow: number;
  /** The rows of the item that hold text, in order; the fields above join them. */
  readonly parts: readonly ReviewPart[];
}

export interface ParseProblem {
  /** 1-based spreadsheet row. */
  readonly row: number;
  readonly message: string;
}

const TEXT_FIELDS = ['project', 'documentName', 'documentNumber', 'reviewer', 'section', 'comment', 'response'] as const;

const join = (a: string, b: string): string => (!a ? b : !b || a === b ? a : `${a}\n${b}`);

/** Reads the items below the header row. */
export const parseReviewRows = (rows: readonly (readonly string[])[], headerRow: number, mapping: ColumnMapping): { items: ParsedReviewItem[]; problems: ParseProblem[] } => {
  const items: ParsedReviewItem[] = [];
  const problems: ParseProblem[] = [];
  const cell = (row: readonly string[], index: number | null): string => (index === null ? '' : (row[index] ?? '').trim());
  let current: { -readonly [K in keyof ParsedReviewItem]: ParsedReviewItem[K] } | null = null;
  const seen = new Map<string, number>();
  for (let r = headerRow + 1; r < rows.length; r++) {
    const row = rows[r] ?? [];
    if (row.every((c) => !c.trim())) continue;
    const no = cell(row, mapping.fields.no);
    if (no) {
      const parsed = /^(?:[A-Za-z]+[-\s]?)?(\d+)\.?$/.exec(no);
      if (!parsed) {
        problems.push({ row: r + 1, message: `No "${no}" is not a number; the row was skipped` });
        current = null;
        continue;
      }
      const itemNo = Number(parsed[1]);
      const key = `${documentKeyOf(cell(row, mapping.fields.documentNumber), cell(row, mapping.fields.documentName))}#${itemNo}`;
      if (seen.has(key)) problems.push({ row: r + 1, message: `No ${itemNo} of the same document appears again (first at row ${seen.get(key)}); the later row is kept` });
      seen.set(key, r + 1);
      current = {
        itemNo, project: '', documentName: '', documentNumber: '', reviewer: '', section: '', comment: '', response: '', extra: {}, firstRow: r + 1, lastRow: r + 1, parts: [],
      };
      items.push(current);
    } else if (!current) {
      problems.push({ row: r + 1, message: 'Text before the first numbered row was skipped' });
      continue;
    }
    const target = current as NonNullable<typeof current>;
    for (const field of TEXT_FIELDS) target[field] = join(target[field], cell(row, mapping.fields[field]));
    const extra: Record<string, string> = { ...target.extra };
    for (const column of mapping.extra) {
      const text = cell(row, column.index);
      if (text) extra[column.header] = join(extra[column.header] ?? '', text);
    }
    target.extra = extra;
    target.lastRow = r + 1;
    const part: ReviewPart = {
      row: r + 1,
      section: cell(row, mapping.fields.section),
      reviewer: cell(row, mapping.fields.reviewer),
      comment: cell(row, mapping.fields.comment),
      response: cell(row, mapping.fields.response),
      extra: Object.fromEntries(mapping.extra.map((c) => [c.header, cell(row, c.index)]).filter(([, text]) => text)),
    };
    if (part.comment || part.response || Object.keys(part.extra).length) target.parts = [...target.parts, part];
  }
  // A number seen twice for the same document: keep the later item only.
  const keyOf = (item: ParsedReviewItem): string => `${documentKeyOf(item.documentNumber, item.documentName)}#${item.itemNo}`;
  const last = new Map(items.map((item, i) => [keyOf(item), i]));
  return { items: items.filter((item, i) => last.get(keyOf(item)) === i), problems };
};

/** Which document a row belongs to: its number, else its name (first line), upper case. */
export const documentKeyOf = (documentNumber: string, documentName: string): string =>
  (documentNumber.split('\n')[0] || documentName.split('\n')[0] || '').trim().toUpperCase();

/**
 * The document type of one item: a configured type written as a word of the document name
 * ("... DLP SCMP" -> SCMP, the last such word wins), else the type a finding component that
 * starts with the document number ends with, else null.
 */
export const resolveItemType = (item: Pick<ParsedReviewItem, 'documentName' | 'documentNumber'>, docTypes: readonly string[], components: readonly string[]): string | null => {
  const words = item.documentName.toUpperCase().split(/[^A-Z0-9ÇĞİÖŞÜ]+/).filter(Boolean);
  for (let i = words.length - 1; i >= 0; i--) {
    const type = docTypes.find((t) => t.toUpperCase() === words[i]);
    if (type) return type;
  }
  const number = item.documentNumber.split('\n')[0]?.trim().toUpperCase() ?? '';
  if (number) {
    const fromNumber = docTypes.find((t) => number.endsWith(`-${t.toUpperCase()}`));
    if (fromNumber) return fromNumber;
    const component = components.find((c) => c.toUpperCase().startsWith(number));
    const suffix = component?.split('-').pop()?.toUpperCase();
    const type = docTypes.find((t) => t.toUpperCase() === suffix);
    if (type) return type;
  }
  return null;
};

// ------------------------------------------------------------------ document type guess

/** A document type for the rows: the document name if it is a configured type, else the type a
 * finding component starting with the document number ends with, else null (the user picks). */
export const guessDocumentType = (items: readonly ParsedReviewItem[], docTypes: readonly string[], components: readonly string[]): string | null => {
  const byName = new Map<string, number>();
  for (const item of items) {
    const name = item.documentName.trim().toUpperCase();
    const type = docTypes.find((t) => t.toUpperCase() === name || name.endsWith(`-${t.toUpperCase()}`) || name.split(/\s+/).includes(t.toUpperCase()));
    if (type) byName.set(type, (byName.get(type) ?? 0) + 1);
  }
  const best = [...byName.entries()].sort((a, b) => b[1] - a[1])[0];
  if (best) return best[0];
  const numbers = [...new Set(items.map((i) => i.documentNumber.trim()).filter(Boolean))];
  for (const number of numbers) {
    const component = components.find((c) => c.toUpperCase().startsWith(number.toUpperCase()));
    const suffix = component?.split('-').pop()?.toUpperCase();
    const type = docTypes.find((t) => t.toUpperCase() === suffix);
    if (type) return type;
  }
  return null;
};

// ------------------------------------------------------------------ changes between imports

export interface ItemChange {
  readonly docType: string;
  readonly itemNo: number;
  readonly kind: 'added' | 'removed' | 'changed';
  /** For "changed": which fields differ. */
  readonly fields: readonly string[];
}

type Comparable = Pick<ParsedReviewItem, 'itemNo' | (typeof TEXT_FIELDS)[number] | 'extra'> & { readonly docType: string };

const itemKey = (i: { docType: string; itemNo: number }): string => `${i.docType}#${i.itemNo}`;

export const diffItems = (before: readonly Comparable[], after: readonly Comparable[]): ItemChange[] => {
  const old = new Map(before.map((i) => [itemKey(i), i]));
  const now = new Map(after.map((i) => [itemKey(i), i]));
  const changes: ItemChange[] = [];
  for (const [key, item] of now) {
    const prior = old.get(key);
    if (!prior) {
      changes.push({ docType: item.docType, itemNo: item.itemNo, kind: 'added', fields: [] });
      continue;
    }
    const fields: string[] = TEXT_FIELDS.filter((f) => prior[f] !== item[f]).map((f) => REVIEW_FIELD_WORDS[f]);
    const extraKeys = new Set([...Object.keys(prior.extra), ...Object.keys(item.extra)]);
    for (const key of extraKeys) if ((prior.extra[key] ?? '') !== (item.extra[key] ?? '')) fields.push(key);
    if (fields.length) changes.push({ docType: item.docType, itemNo: item.itemNo, kind: 'changed', fields });
  }
  for (const [key, item] of old) if (!now.has(key)) changes.push({ docType: item.docType, itemNo: item.itemNo, kind: 'removed', fields: [] });
  return changes.sort((a, b) => a.docType.localeCompare(b.docType) || a.itemNo - b.itemNo);
};

// ------------------------------------------------------------------ matching

export interface MatchableFinding {
  readonly key: string;
  readonly docType: string | null;
  readonly items: readonly number[];
}

export type CoverState = 'covered' | 'uncovered' | 'several';

export interface ItemCover<F extends MatchableFinding> {
  readonly state: CoverState;
  readonly findings: readonly F[];
}

interface ItemKey {
  readonly docType: string;
  readonly itemNo: number;
}

/**
 * The document type of the item a cited number means. Normally the finding's own type. When the
 * spreadsheet has no such number under that type but exactly one other type has it, that one: a
 * finding opened for another document may answer the same item there.
 */
export const citationResolver = (items: readonly ItemKey[]): ((docType: string, itemNo: number) => string) => {
  const types = new Map<number, string[]>();
  for (const item of items) {
    const known = types.get(item.itemNo) ?? [];
    if (item.docType && !known.some((t) => t.toUpperCase() === item.docType.toUpperCase())) types.set(item.itemNo, [...known, item.docType]);
  }
  return (docType, itemNo) => {
    const known = types.get(itemNo) ?? [];
    return known.some((t) => t.toUpperCase() === docType.toUpperCase()) || known.length !== 1 ? docType : known[0] as string;
  };
};

/** Which findings cover each (document type, item number). */
export const coverItems = <F extends MatchableFinding>(items: readonly ItemKey[], findings: readonly F[]): ItemCover<F>[] => {
  const typeOf = citationResolver(items);
  const index = new Map<string, F[]>();
  for (const finding of findings) {
    if (!finding.docType) continue;
    for (const no of finding.items) {
      const key = `${typeOf(finding.docType, no).toUpperCase()}#${no}`;
      index.set(key, [...(index.get(key) ?? []), finding]);
    }
  }
  return items.map((item) => {
    const found = index.get(`${item.docType.toUpperCase()}#${item.itemNo}`) ?? [];
    return { state: found.length === 0 ? 'uncovered' : found.length === 1 ? 'covered' : 'several', findings: found };
  });
};

/** Findings that cite item numbers no import of their document type has. Only for document
 * types that have an import (without one, nothing can be said). */
export const findingsCitingMissingItems = <F extends MatchableFinding>(findings: readonly F[], items: readonly ItemKey[]): { finding: F; missing: number[] }[] => {
  const typeOf = citationResolver(items);
  const known = new Set(items.map((i) => `${i.docType.toUpperCase()}#${i.itemNo}`));
  const types = new Set(items.map((i) => i.docType.toUpperCase()));
  return findings.flatMap((finding) => {
    const type = finding.docType;
    if (!type || !types.has(type.toUpperCase())) return [];
    const missing = finding.items.filter((n) => !known.has(`${typeOf(type, n).toUpperCase()}#${n}`));
    return missing.length ? [{ finding, missing }] : [];
  });
};
