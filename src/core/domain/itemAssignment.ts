/**
 * Which review items a change belongs to (pure).
 *
 * One work item may answer several review items ("AI-63, 68"), and one review item may be
 * answered by several work items (one opened for AI-63 alone, a later one for AI-63 and AI-68,
 * perhaps in another document). So a change is given to items one by one, never a whole commit:
 *
 *   only      there is one candidate
 *   chosen    the user said so; nothing overrides it
 *   section   the item's section (from the spreadsheet) holds the change; when a commit message
 *             names one of those items, that one
 *   message   no item's section holds it, but the commit messages name some of the items
 *   shared    nothing tells the candidates apart: it stays with all of them, and says so
 */

import { headingSegments } from './aiMatch.ts';
import type { ChangeItem } from './models.ts';
import { fold } from './reviewItems.ts';

/** A review item: its number is unique within a document type. */
export interface ItemRef {
  readonly docType: string;
  readonly itemNo: number;
}

export type AssignmentBasis = 'only' | 'chosen' | 'section' | 'message' | 'shared';

export interface Assignment {
  readonly items: readonly ItemRef[];
  readonly basis: AssignmentBasis;
}

export const itemId = (ref: ItemRef): string => `${ref.docType.toUpperCase()}#${ref.itemNo}`;

export const uniqueItems = (refs: readonly ItemRef[]): ItemRef[] => [...new Map(refs.map((r) => [itemId(r), r])).values()]
  .sort((a, b) => a.docType.localeCompare(b.docType) || a.itemNo - b.itemNo);

export const assignItems = (candidates: readonly ItemRef[], evidence: {
  /** The user's choice (possibly none of them); undefined: no choice made. */
  readonly chosen?: readonly ItemRef[] | undefined;
  readonly inSection: (item: ItemRef) => boolean;
  /** Item numbers the commit messages name. */
  readonly named: readonly number[];
}): Assignment => {
  if (evidence.chosen) return { items: evidence.chosen, basis: 'chosen' };
  if (candidates.length < 2) return { items: candidates, basis: 'only' };
  const section = candidates.filter(evidence.inSection);
  const message = candidates.filter((c) => evidence.named.includes(c.itemNo));
  const both = section.filter((c) => message.includes(c));
  if (both.length) return { items: both, basis: 'section' };
  if (section.length) return { items: section, basis: 'section' };
  if (message.length && message.length < candidates.length) return { items: message, basis: 'message' };
  return { items: candidates, basis: 'shared' };
};

/**
 * Names a change by what it is, not by its position, so the user's choice survives a new
 * comparison as long as the change itself is the same.
 */
export const changeKey = (change: Pick<ChangeItem, 'container' | 'cell' | 'location' | 'before' | 'after'>): string => {
  const segments = headingSegments(change.location);
  const squash = (text: string): string => text.replace(/\s+/g, ' ').trim();
  return JSON.stringify([change.container, change.cell ?? '', fold(segments[segments.length - 1]?.title ?? ''), squash(change.before), squash(change.after)]);
};
