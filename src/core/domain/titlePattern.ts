/**
 * Reading a finding's title.
 *
 * Titles look like `<prefix> <DOC_TYPE>//<ITEM_PREFIX><n>[, <n>...]`, e.g.
 * `Example Audit ABC//AI-12, 13`. Prefix, document types, separator and item prefix all come
 * from the local settings (never from this repository), so the code stays generic.
 *
 * Tolerated variations: extra or doubled spaces, any letter case, spaces around the
 * separator, a repeated item prefix (`AI-12, AI-13`), list separators `,` `;` `&` `+` `and`
 * `ve`, and ranges `12-14` / `12..14` / `12–14`. Anything left over becomes `TitleMatch.note`.
 */

import type { TitleMatch } from './models.ts';

export interface TitlePattern {
  readonly prefix: string;
  readonly docTypes: readonly string[];
  readonly separator: string;
  readonly itemPrefix: string;
}

const RANGE = /^(\d+)\s*(?:-|\.\.|–|—)\s*(\d+)$/;
const SPLIT = /\s*(?:,|;|&|\+|\band\b|\bve\b)\s*/i;
/** A wider "range" is almost surely a typo; it is kept as a note instead. */
const MAX_RANGE = 200;

const squash = (text: string): string => text.trim().split(/\s+/).join(' ');

/** Why a summary is not a finding of the pattern; shown beside every skipped hit. */
export type TitleRejection =
  | { readonly reason: 'prefix' }
  | { readonly reason: 'separator' }
  | { readonly reason: 'doc_type'; readonly found: string };

export const REJECTION_WORDS: Record<TitleRejection['reason'], string> = {
  prefix: 'Does not start with the title prefix',
  separator: 'No separator after the document type',
  doc_type: 'Document type is not one of the configured types',
};

/** The match, or why there is none. */
export const explainTitle = (pattern: TitlePattern, summary: string): { match: TitleMatch } | { rejection: TitleRejection } => {
  const text = squash(summary);
  const prefix = squash(pattern.prefix);
  if (!prefix || !text.toLowerCase().startsWith(prefix.toLowerCase())) return { rejection: { reason: 'prefix' } };
  const rest = text.slice(prefix.length).trim();
  const at = rest.indexOf(pattern.separator);
  if (at < 0) return { rejection: { reason: 'separator' } };
  const typePart = rest.slice(0, at).trim().toUpperCase();
  const docType = pattern.docTypes.find((t) => t.toUpperCase() === typePart);
  if (!docType) return { rejection: { reason: 'doc_type', found: rest.slice(0, at).trim() } };
  const { items, leftovers } = parseItems(rest.slice(at + pattern.separator.length), pattern.itemPrefix);
  let note: string | null = null;
  if (leftovers.length) note = `Not read as item numbers: ${leftovers.map((x) => `'${x}'`).join(', ')}`;
  else if (!items.length) note = 'No item numbers after the separator';
  return { match: { docType, items, note } };
};

/** null when the summary is not a finding of this pattern at all. */
export const matchTitle = (pattern: TitlePattern, summary: string): TitleMatch | null => {
  const result = explainTitle(pattern, summary);
  return 'match' in result ? result.match : null;
};

export const parseItems = (text: string, itemPrefix: string): { items: number[]; leftovers: string[] } => {
  const items: number[] = [];
  const leftovers: string[] = [];
  const prefix = itemPrefix.trim().toLowerCase();
  for (const part of text.trim().split(SPLIT)) {
    let token = part.trim();
    if (!token) continue;
    if (prefix && token.toLowerCase().startsWith(prefix)) token = token.slice(prefix.length).trim();
    if (/^\d+$/.test(token)) {
      items.push(Number(token));
      continue;
    }
    const ranged = RANGE.exec(token);
    if (ranged) {
      const low = Number(ranged[1]);
      const high = Number(ranged[2]);
      if (low <= high && high - low <= MAX_RANGE) {
        for (let n = low; n <= high; n++) items.push(n);
        continue;
      }
    }
    leftovers.push(part.trim());
  }
  return { items: [...new Set(items)], leftovers };
};

/** The JQL that finds candidates; the pattern then filters them exactly on this side. */
export const defaultJql = (pattern: TitlePattern): string =>
  `summary ~ "\\"${squash(pattern.prefix).replace(/["\\]/g, ' ')}\\"" ORDER BY updated DESC`;
