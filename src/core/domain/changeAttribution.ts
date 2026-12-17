/**
 * Whose change is it? (pure)
 *
 * An exported document shows start -> end in one comparison, but the work in between was done
 * by several commits: some belong to findings, some to other work. Each commit is compared on
 * its own (parent -> commit), and every change of the whole comparison is tied to the commits
 * that made it, through the paragraph's text:
 *
 *   forward   from the paragraph's start text: the step that starts from it, then the step that
 *             starts from that step's result, and so on
 *   backward  from its end text: the step that ended in it, then the one before it, and so on
 *   content   when neither finds a step: a step in the same section whose inserted (deleted)
 *             words are in the change's inserted (deleted) words
 *
 * A change without any text (a drawing, a picture, an empty paragraph) has nothing to follow:
 *
 *   drawing   belongs to the commits that made the texts in its text boxes; a text in a box that
 *             nothing else ties belongs to its drawing's commits
 *   like      else to the commits that inserted (deleted) the same sort of thing in its section
 *
 * Equal texts in several places ("N/A" in a table) are told apart by section and table cell; a
 * short text with no step in the same section is not tied to any.
 */

import { fold } from './reviewItems.ts';
import { headingSegments } from './aiMatch.ts';
import { OBJECT_DELETED, OBJECT_INSERTED, type ChangeItem } from './models.ts';

/** The changes one commit made by itself. */
export interface ChangeStep {
  readonly commit: string;
  /** The findings the commit is linked to; empty: other work. */
  readonly findings: readonly string[];
  readonly items: readonly ChangeItem[];
}

export type Attribution =
  | { readonly by: 'findings'; readonly findings: readonly string[]; /** The findings' commits that made it. */ readonly commits: readonly string[] }
  | { readonly by: 'other' }
  | { readonly by: 'unknown' };

interface StepItem {
  readonly commit: string;
  readonly item: ChangeItem;
  readonly findings: readonly string[];
  readonly section: string;
}

/** Texts shorter than this repeat in a document; they count only in the same section. */
const SHORT_TEXT = 25;
/** Inserted or deleted words shorter than this say nothing by themselves. */
const MIN_CONTENT = 12;

const unique = <T>(values: readonly T[]): T[] => [...new Set(values)];
const squash = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** The title of the section a change is in, without its number (numbers shift between versions). */
const sectionOf = (item: ChangeItem): string => {
  const segments = headingSegments(item.location);
  return fold(segments[segments.length - 1]?.title ?? '');
};

const wordsOf = (item: ChangeItem, op: 'insert' | 'delete'): string => squash(item.segments.filter((s) => s.op === op).map((s) => s.text).join(' '));

/** A drawing, a picture or an empty paragraph: nothing to read. */
export const isTextless = (item: ChangeItem): boolean => !squash(item.before) && !squash(item.after);

/** What a change without text did: which objects came or went, else the kind of change. */
const deedsOf = (item: ChangeItem): string[] => {
  const objects = [OBJECT_INSERTED, OBJECT_DELETED].filter((deed) => item.note?.includes(deed));
  return objects.length ? objects : [item.kind];
};

const add = (map: Map<string, StepItem[]>, key: string, value: StepItem): void => {
  if (!key) return;
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};

/** Ties every change by itself, without looking at the drawing it is in. */
export const attributeEach = (changes: readonly ChangeItem[], steps: readonly ChangeStep[]): Attribution[] => {
  const byBefore = new Map<string, StepItem[]>();
  const byAfter = new Map<string, StepItem[]>();
  const bySection = new Map<string, StepItem[]>();
  for (const step of steps) {
    for (const item of step.items) {
      const entry: StepItem = { commit: step.commit, item, findings: step.findings, section: sectionOf(item) };
      add(byBefore, squash(item.before), entry);
      add(byAfter, squash(item.after), entry);
      add(bySection, entry.section || '\u0000', entry);
    }
  }

  return changes.map((change): Attribution => {
    const section = sectionOf(change);
    /** The steps in the place nearest to the change: same cell, else same section, else any
     * (for texts long enough not to repeat). */
    const nearest = (text: string, found: readonly StepItem[] | undefined): readonly StepItem[] => {
      const sameKind = (found ?? []).filter((s) => s.item.container === change.container && (change.kind !== 'format' || s.item.kind === 'format'));
      const inSection = sameKind.filter((s) => s.section === section);
      const inCell = inSection.filter((s) => s.item.cell === change.cell);
      if (inCell.length) return inCell;
      if (inSection.length) return inSection;
      return text.length >= SHORT_TEXT ? sameKind : [];
    };
    const hits = new Set<StepItem>();
    const follow = (start: string, index: ReadonlyMap<string, StepItem[]>, next: (item: ChangeItem) => string): void => {
      const seen = new Set<string>();
      const queue = [squash(start)];
      while (queue.length) {
        const text = queue.pop() as string;
        if (!text || seen.has(text)) continue;
        seen.add(text);
        for (const step of nearest(text, index.get(text))) {
          hits.add(step);
          queue.push(squash(next(step.item)));
        }
      }
    };
    follow(change.before, byBefore, (i) => i.after);
    follow(change.after, byAfter, (i) => i.before);
    if (isTextless(change)) {
      const deeds = deedsOf(change);
      const alike = (bySection.get(section || '\u0000') ?? []).filter((s) =>
        isTextless(s.item) && s.item.container === change.container && s.item.cell === change.cell && deedsOf(s.item).some((d) => deeds.includes(d)));
      for (const step of alike) hits.add(step);
    } else if (!hits.size) {
      const inserted = wordsOf(change, 'insert');
      const deleted = wordsOf(change, 'delete');
      for (const step of bySection.get(section || '\u0000') ?? []) {
        const ins = wordsOf(step.item, 'insert');
        const del = wordsOf(step.item, 'delete');
        if ((ins.length >= MIN_CONTENT && inserted.includes(ins)) || (del.length >= MIN_CONTENT && deleted.includes(del))) hits.add(step);
      }
    }
    const findings = unique([...hits].flatMap((h) => h.findings)).sort();
    if (findings.length) return { by: 'findings', findings, commits: unique([...hits].filter((h) => h.findings.length).map((h) => h.commit)) };
    return hits.size ? { by: 'other' } : { by: 'unknown' };
  });
};

/** What a drawing's texts say about it: the findings' commits that made them, else other work
 * when all of them are; null when they say nothing. */
const ofTexts = (texts: readonly Attribution[]): Attribution | null => {
  const ours = texts.filter((t) => t.by === 'findings');
  if (ours.length) return { by: 'findings', findings: unique(ours.flatMap((t) => t.findings)).sort(), commits: unique(ours.flatMap((t) => t.commits)) };
  return texts.length && texts.every((t) => t.by === 'other') ? { by: 'other' } : null;
};

/** Ties every change to the commits that made it; a drawing and its texts help each other. */
export const attributeChanges = (changes: readonly ChangeItem[], steps: readonly ChangeStep[]): Attribution[] => {
  const each = attributeEach(changes, steps);
  const texts = new Map<number, Attribution[]>();
  changes.forEach((change, i) => {
    if (change.holder !== undefined) texts.set(change.holder, [...(texts.get(change.holder) ?? []), each[i] as Attribution]);
  });
  const drawings = changes.map((change, i): Attribution => {
    const own = each[i] as Attribution;
    return isTextless(change) || own.by === 'unknown' ? (ofTexts(texts.get(change.seq) ?? []) ?? own) : own;
  });
  const bySeq = new Map(changes.map((change, i) => [change.seq, drawings[i] as Attribution]));
  return changes.map((change, i): Attribution => {
    const own = drawings[i] as Attribution;
    return own.by === 'unknown' && change.holder !== undefined ? (bySeq.get(change.holder) ?? own) : own;
  });
};
