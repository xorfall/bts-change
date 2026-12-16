/**
 * Cell values as text: string items (shared and inline, rich text), numbers, dates, cell
 * references. Pure functions over xmldom nodes and plain values; `workbook.ts` applies them.
 */

import type { Element, Node } from '@xmldom/xmldom';
import { childElements, ELEMENT_NODE, NS } from './package.ts';

// ------------------------------------------------------------------ text

/** `_xHHHH_`: a UTF-16 code unit escaped by SpreadsheetML (`_x000D_` CR, `_x000A_` LF,
 * `_x005F_` a literal "_", so `_x005F_x000D_` is the text "_x000D_"). */
const ESCAPE = /_x([0-9A-Fa-f]{4})_/g;
/** Whitespace an XML processor may drop at the ends of a text without `xml:space="preserve"`. */
const XML_EDGE_SPACE = /^[ \t\r\n]+|[ \t\r\n]+$/g;

/** Decodes `_xHHHH_` escapes and turns every line break (CR LF, lone CR) into "\n". */
export const decodeEscapes = (text: string): string =>
  text.replace(ESCAPE, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))).replace(/\r\n?/g, '\n');

/** True when `xml:space="preserve"` is in force on the element (on it or on an ancestor). */
const preservesSpace = (el: Element): boolean => {
  for (let node: Node | null = el; node && node.nodeType === ELEMENT_NODE; node = node.parentNode) {
    const element = node as Element;
    const value = element.getAttributeNS(NS.xml, 'space') || element.getAttribute('xml:space');
    if (value === 'preserve') return true;
    if (value === 'default') return false;
  }
  return false;
};

/** The text of one `t` element: its edges kept only under `xml:space="preserve"` (Excel drops
 * them otherwise), then its escapes decoded. */
export const tText = (t: Element): string => {
  const raw = t.textContent ?? '';
  return decodeEscapes(preservesSpace(t) ? raw : raw.replace(XML_EDGE_SPACE, ''));
};

/**
 * The text of a string item (`si` in sharedStrings.xml, `is` in a cell): a plain `t`, or rich
 * text runs (`r`, each with its own `t`) concatenated. Phonetic runs (`rPh`) are readings for
 * East Asian text, not part of the value, and are left out.
 */
export const stringItemText = (item: Element): string => {
  let out = '';
  for (const child of childElements(item)) {
    if (child.localName === 't') out += tText(child);
    else if (child.localName === 'r') for (const t of childElements(child, 't')) out += tText(t);
  }
  return out;
};

// ------------------------------------------------------------------ numbers

/** Significant digits Excel keeps and shows; beyond them a double carries only noise. */
export const SIGNIFICANT_DIGITS = 15;

/** A number as Excel's General format would show its value: 1 not 1.0, 0.3 not 0.30000000000000004. */
export const formatNumber = (value: number): string => {
  if (!Number.isFinite(value)) return String(value);
  const rounded = Number(value.toPrecision(SIGNIFICANT_DIGITS));
  return Object.is(rounded, -0) ? '0' : String(rounded);
};

// ------------------------------------------------------------------ dates

/** Built-in number formats that show a date or a time (ECMA-376 Part 1, 18.8.30):
 * 14-17 dates, 18-21 times, 22 date and time, 45-47 minutes and elapsed times. */
const BUILT_IN_DATE_FORMATS: ReadonlySet<number> = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47]);

/** Parts of a format code that are never date tokens: quoted text, escaped characters, fill and
 * padding characters, and bracketed sections other than elapsed time ([Red], [$-41F], [>=100]). */
const NON_TOKENS = /"[^"]*"|\\.|[_*]./g;
const BRACKETS = /\[([^\]]*)\]/g;
const ELAPSED = /^(h+|m+|s+)$/i;
const DATE_TOKENS = /[dmyhse]/i;
/** "General" holds an "e" but is no date; it is the one word a format code may hold bare. */
const GENERAL = /general/gi;

/** True when a custom format code shows a date or time (it holds d, m, y, h, s or e tokens). */
export const isDateFormatCode = (code: string): boolean => {
  const firstSection = code.split(';')[0] ?? '';
  const withoutText = firstSection.replace(NON_TOKENS, '').replace(GENERAL, '');
  let elapsed = false;
  const withoutBrackets = withoutText.replace(BRACKETS, (_, inner: string) => {
    if (ELAPSED.test(inner)) elapsed = true;
    return '';
  });
  return elapsed || DATE_TOKENS.test(withoutBrackets.replace(/E[+-]/gi, ''));
};

/** True when a cell with this number format shows its number as a date or time. */
export const isDateFormat = (numFmtId: number, customCodes: ReadonlyMap<number, string>): boolean => {
  const custom = customCodes.get(numFmtId);
  if (custom !== undefined) return isDateFormatCode(custom);
  return BUILT_IN_DATE_FORMATS.has(numFmtId);
};

const DAY_MS = 86_400_000;
const DAY_SECONDS = 86_400;
/** Excel's last serial date, 9999-12-31; larger numbers are not shown as dates. */
const MAX_SERIAL = 2_958_465;
/** Serial 60 is 1900-02-29, a day that never existed, kept by Excel for Lotus 1-2-3. */
const FAKE_LEAP_DAY = 60;
const EPOCH_1900_BEFORE_LEAP = Date.UTC(1899, 11, 31);
const EPOCH_1900_AFTER_LEAP = Date.UTC(1899, 11, 30);
const EPOCH_1904 = Date.UTC(1904, 0, 1);

const pad = (value: number, width = 2): string => String(value).padStart(width, '0');

const clock = (seconds: number): string => `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor((seconds % 3600) / 60))}`;

/**
 * A serial date as "YYYY-MM-DD", "YYYY-MM-DD HH:MM" when it has a time of day, or "HH:MM" for a
 * time alone (a serial below 1). Null for a serial no date can show (negative, past 9999).
 */
export const formatSerialDate = (serial: number, date1904: boolean): string | null => {
  if (!Number.isFinite(serial) || serial < 0 || serial > MAX_SERIAL) return null;
  const totalSeconds = Math.round(serial * DAY_SECONDS);
  const days = Math.floor(totalSeconds / DAY_SECONDS);
  const seconds = totalSeconds - days * DAY_SECONDS;
  if (days === 0 && !date1904) return clock(seconds);
  let day: string;
  if (!date1904 && days === FAKE_LEAP_DAY) day = '1900-02-29';
  else {
    const epoch = date1904 ? EPOCH_1904 : days < FAKE_LEAP_DAY ? EPOCH_1900_BEFORE_LEAP : EPOCH_1900_AFTER_LEAP;
    const d = new Date(epoch + days * DAY_MS);
    day = `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  }
  return seconds === 0 ? day : `${day} ${clock(seconds)}`;
};

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?)?(?:Z|[+-]\d{2}:?\d{2})?$/;
const ISO_TIME = /^T?(\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/;

/** An ISO 8601 value of a `t="d"` cell in the same shape as a serial date; the text itself when
 * it is no ISO date. */
export const formatIsoDate = (value: string): string => {
  const text = value.trim();
  const date = ISO_DATE.exec(text);
  if (date) {
    const [, y, mo, d, h, mi] = date;
    const day = `${y}-${mo}-${d}`;
    return h !== undefined && mi !== undefined && (h !== '00' || mi !== '00') ? `${day} ${h}:${mi}` : day;
  }
  const time = ISO_TIME.exec(text);
  return time ? `${time[1]}:${time[2]}` : text;
};

// ------------------------------------------------------------------ references

export interface CellRef {
  /** 0-based row. */
  readonly row: number;
  /** 0-based column. */
  readonly col: number;
}

const CELL_REF = /^\$?([A-Za-z]{1,3})\$?(\d{1,7})$/;

/** "B12" -> { row: 11, col: 1 }; "$A$1" too. Null when it is no A1-style reference. */
export const parseCellRef = (ref: string): CellRef | null => {
  const match = CELL_REF.exec(ref.trim());
  if (!match) return null;
  const [, letters, digits] = match;
  if (letters === undefined || digits === undefined) return null;
  const row = Number(digits) - 1;
  if (row < 0) return null;
  let col = 0;
  for (const ch of letters.toUpperCase()) col = col * 26 + (ch.charCodeAt(0) - 64);
  return { row, col: col - 1 };
};

/** The column letters of a 0-based column: 0 -> "A", 26 -> "AA". */
export const columnName = (col: number): string => {
  let name = '';
  for (let n = col + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
};
