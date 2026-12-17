/**
 * Which changes of a document belong to one review item (AI), and the item's state (pure).
 *
 * A review item names where it applies ("5.1.2 Document Number", "Tablo 8.3", "Table 8-1:
 * Life-cycle Data", "Bölüm 5.6", "Figure 5.1"). A change item knows its heading path with the
 * numbers Word shows ("5 Configuration > 5.1 Identification > 5.1.2 Document Number") and the
 * caption of the table or figure it is in. They are matched in this order, and the match says
 * which rule found it (shown to the user, so a weak match is never taken for a strong one):
 *   caption   the item names a table/figure and the change is in (or is) that caption's table
 *   section   the item names a section number and the change is in that section or below it
 *   title     the item's words equal a heading title above the change
 *   none      nothing matched; the nearest changes by section number are offered instead
 */

import type { ChangeItem } from './models.ts';
import { fold } from './reviewItems.ts';

export type MatchBasis = 'caption' | 'section' | 'title' | 'none';

export interface SectionRef {
  readonly raw: string;
  /** "5.1.2" */
  readonly number: string | null;
  readonly caption: { readonly kind: 'table' | 'figure'; readonly number: string } | null;
  /** The words after the number ("Document Number"), or the whole text. */
  readonly title: string;
}

const CAPTION_WORDS: Record<string, 'table' | 'figure'> = {
  table: 'table', tablo: 'table', figure: 'figure', fig: 'figure', 'fig.': 'figure', şekil: 'figure', sekil: 'figure', resim: 'figure',
};
const CAPTION_REF = /^\s*(table|tablo|figure|fig\.?|şekil|sekil|resim)\s*([A-Z]?\d+(?:[.-]\d+)*)\s*[:.\-–]?\s*(.*)$/i;
const NUMBER_REF = /^\s*(?:bölüm|bolum|section|madde|kısım|kisim|chapter)?\s*(\d+(?:\.\d+)*)\.?\s*[:\-–]?\s*(.*)$/i;
const NUMBERED_SEGMENT = /^(\d+(?:\.\d+)*)\.?\s+(.*)$/;

const normalizeNumber = (n: string): string => n.replace(/[-–]/g, '.').replace(/\.+$/, '').toUpperCase();

export const parseSectionRef = (section: string): SectionRef => {
  const raw = (section.split('\n')[0] ?? '').trim();
  const caption = CAPTION_REF.exec(raw);
  if (caption) {
    return { raw, number: null, caption: { kind: CAPTION_WORDS[(caption[1] ?? '').toLowerCase()] ?? 'table', number: normalizeNumber(caption[2] ?? '') }, title: (caption[3] ?? '').trim() };
  }
  const numbered = NUMBER_REF.exec(raw);
  if (numbered && numbered[1]) return { raw, number: normalizeNumber(numbered[1]), caption: null, title: (numbered[2] ?? '').trim() };
  return { raw, number: null, caption: null, title: raw };
};

/** "table#8.3" for "Tablo 8.3 Yaşam döngüsü" and "Table 8-3"; null when not a caption. */
export const captionKey = (text: string | null | undefined): string | null => {
  const m = text ? CAPTION_REF.exec(text) : null;
  if (!m) return null;
  return `${CAPTION_WORDS[(m[1] ?? '').toLowerCase()] ?? 'table'}#${normalizeNumber(m[2] ?? '')}`;
};

export interface HeadingSegment {
  readonly number: string | null;
  readonly title: string;
}

export const headingSegments = (location: string): HeadingSegment[] =>
  location.split(' > ').filter(Boolean).map((segment) => {
    const m = NUMBERED_SEGMENT.exec(segment.trim());
    return m ? { number: normalizeNumber(m[1] ?? ''), title: (m[2] ?? '').trim() } : { number: null, title: segment.trim() };
  });

export interface MatchResult<T> {
  readonly basis: MatchBasis;
  readonly items: readonly T[];
}

const MIN_TITLE = 4;

export const matchChanges = <T extends Pick<ChangeItem, 'location' | 'caption'>>(ref: SectionRef, items: readonly T[]): MatchResult<T> => {
  if (ref.caption) {
    const key = `${ref.caption.kind}#${ref.caption.number}`;
    const hits = items.filter((i) => captionKey(i.caption) === key);
    if (hits.length) return { basis: 'caption', items: hits };
  }
  if (ref.number) {
    const number = ref.number;
    const hits = items.filter((i) => headingSegments(i.location).some((s) => s.number === number));
    if (hits.length) return { basis: 'section', items: hits };
  }
  const title = fold(ref.title);
  if (title.length >= MIN_TITLE) {
    const hits = items.filter((i) => headingSegments(i.location).some((s) => fold(s.title) === title) || (i.caption ? fold(i.caption).includes(title) : false));
    if (hits.length) return { basis: 'title', items: hits };
  }
  return { basis: 'none', items: [] };
};

const parts = (n: string): number[] => n.split('.').map((x) => Number.parseInt(x, 10)).filter((x) => Number.isFinite(x));

/** Changes nearest to a section number: the longest shared number prefix first, then the
 * smallest difference at the first differing level. */
export const nearestChanges = <T extends Pick<ChangeItem, 'location'>>(ref: SectionRef, items: readonly T[], limit = 3): T[] => {
  const target = ref.number ?? ref.caption?.number ?? null;
  if (!target) return items.slice(0, limit);
  const want = parts(target);
  const score = (item: T): [number, number] => {
    const numbers = headingSegments(item.location).map((s) => s.number).filter((n): n is string => Boolean(n));
    const have = parts(numbers[numbers.length - 1] ?? '');
    let shared = 0;
    while (shared < want.length && shared < have.length && want[shared] === have[shared]) shared++;
    const diff = Math.abs((want[shared] ?? 0) - (have[shared] ?? 0));
    return [shared, diff];
  };
  return [...items].sort((a, b) => {
    const [sa, da] = score(a);
    const [sb, db] = score(b);
    return sb - sa || da - db;
  }).slice(0, limit);
};

// ------------------------------------------------------------------ state of one item

export const AI_STATES = ['here', 'chosen', 'elsewhere', 'nocommit', 'notcompared', 'failed', 'nofinding', 'notype'] as const;
export type AiState = (typeof AI_STATES)[number];

export interface AiStateInput {
  readonly docType: string;
  readonly findings: readonly { readonly syncedAt: string | null; readonly commitCount: number }[];
  /** Documents of the covering findings considered for the item. */
  readonly documents: readonly { readonly status: 'ready' | 'failed' }[];
  readonly matched: number;
  /** Of the matched ones, how many only the user's choice gave to the item (outside its section). */
  readonly chosen?: number;
}

export const aiStateOf = (input: AiStateInput): AiState => {
  if (!input.docType) return 'notype';
  if (!input.findings.length) return 'nofinding';
  if (input.findings.every((f) => f.syncedAt && f.commitCount === 0)) return 'nocommit';
  if (!input.documents.length) return 'notcompared';
  if (input.matched > 0) return input.chosen === input.matched ? 'chosen' : 'here';
  if (input.documents.every((d) => d.status === 'failed')) return 'failed';
  return 'elsewhere';
};
