/**
 * Block-level comparison: the paragraphs, tables and content controls of one container
 * (the body, a table cell, a header, a footnote, a comment), written into the HEAD container
 * as tracked changes.
 *
 * 1. Alignment: every block gets a key (a paragraph its text with its objects, a table the
 *    texts of its cells, a content control its text) and jsdiff's `diffArrays` aligns the two
 *    key lists. Equal blocks stay as they are (a paragraph whose formatting differs still gets
 *    format revisions, see `paragraphDiff.ts`).
 * 2. Replaced regions (base blocks removed, head blocks added at the same place): blocks of
 *    the same kind are paired greedily in order when similar enough (`SIMILARITY_THRESHOLD`;
 *    tables also when they have the same number of columns). Pairs are compared inside;
 *    unpaired head blocks are inserted (runs in `w:ins`, paragraph marks inserted, rows
 *    inserted with `w:trPr/w:ins`), unpaired base blocks are imported as deleted (runs in
 *    `w:del` with `w:delText`, marks deleted, rows `w:trPr/w:del`). Deletions come before
 *    insertions, as Word writes them.
 * 3. Paragraph marks at the end of a container: rejecting an inserted mark (or accepting a
 *    deleted one) joins the paragraph with the NEXT paragraph (an emptied paragraph before a
 *    table simply goes), but the last paragraph of a container (body, cell, header, note)
 *    cannot go. So when inserted (or deleted) paragraphs reach that end, the mark of the
 *    paragraph before them is marked instead and the last one's mark stays unmarked; when both
 *    inserted and deleted paragraphs reach it, the last deleted and the last inserted one are
 *    shown as one paragraph whose text is replaced. Accepting all then gives exactly the head
 *    text and rejecting all exactly the base text.
 * 4. Tables: rows are aligned by their text the same way; paired rows with the same number of
 *    cells are compared cell by cell (each cell is a container, so nested tables work too).
 */

import { diffArrays } from 'diff';
import type { Element } from '@xmldom/xmldom';
import {
  blocksOf,
  cellsOf,
  columnCountOf,
  descendants,
  firstChild,
  insertAfter,
  isW,
  rowsOf,
} from './ooxml.ts';
import { diffParagraphPair, similarity, SIMILARITY_THRESHOLD, type ParagraphContext } from './paragraphDiff.ts';
import { noteKindOfReference, allElements } from './importer.ts';

export interface BlockCounts {
  inserted: number;
  deleted: number;
  modified: number;
}

export interface BlockContext extends ParagraphContext {
  readonly counts: BlockCounts;
}

type ItemState = 'equal' | 'modified' | 'inserted' | 'deleted';

interface Item {
  state: ItemState;
  base: Element | null;
  head: Element | null;
  /** Show as all text replaced (a forced pair at a container's end). */
  wholeReplace: boolean;
  /** Leave this paragraph's own mark unmarked. */
  keepMark: boolean;
  /** Mark this (equal or modified) head paragraph's mark. */
  markMark: 'ins' | 'del' | null;
}

const item = (state: ItemState, base: Element | null, head: Element | null): Item => ({ state, base, head, wholeReplace: false, keepMark: false, markMark: null });

const kindOf = (block: Element): string => block.localName ?? '';

// ------------------------------------------------------------------ keys

const blockTexts = (ctx: BlockContext, block: Element, side: 'base' | 'head', plain: boolean): string => {
  if (isW(block, 'p')) {
    const linear = ctx.linear(block, side);
    return plain ? linear.plain : linear.exact;
  }
  return [...descendants(block, 'p')]
    .map((p) => {
      const linear = ctx.linear(p, side);
      return plain ? linear.plain : linear.exact;
    })
    .join('\n');
};

const tableKey = (ctx: BlockContext, tbl: Element, side: 'base' | 'head', plain: boolean): string =>
  rowsOf(tbl)
    .map((tr) => cellsOf(tr).map((tc) => blockTexts(ctx, tc, side, plain)).join('\u0001'))
    .join('\u0002');

const blockKey = (ctx: BlockContext, block: Element, side: 'base' | 'head'): string => {
  if (isW(block, 'tbl')) return `tbl\u0000${tableKey(ctx, block, side, false)}`;
  return `${kindOf(block)}\u0000${blockTexts(ctx, block, side, false)}`;
};

const pairScore = (ctx: BlockContext, base: Element, head: Element): number => {
  if (kindOf(base) !== kindOf(head)) return 0;
  if (isW(base, 'tbl')) {
    const sim = similarity(tableKey(ctx, base, 'base', true), tableKey(ctx, head, 'head', true));
    return Math.max(sim, columnCountOf(base) === columnCountOf(head) ? SIMILARITY_THRESHOLD : 0);
  }
  if (isW(base, 'p') || isW(base, 'sdt') || isW(base, 'customXml')) {
    return similarity(blockTexts(ctx, base, 'base', true), blockTexts(ctx, head, 'head', true));
  }
  return 0;
};

// ------------------------------------------------------------------ alignment

/** Pairs similar blocks of a replaced region greedily in order. */
const pairRegion = (bases: Element[], heads: Element[], score: (b: Element, h: Element) => number): Item[] => {
  if (bases.length === 0) return heads.map((h) => item('inserted', null, h));
  if (heads.length === 0) return bases.map((b) => item('deleted', b, null));
  const pairs: [number, number][] = [];
  let nextBase = 0;
  heads.forEach((head, j) => {
    let best = -1;
    let bestScore = -1;
    for (let k = nextBase; k < bases.length; k++) {
      const s = score(bases[k] as Element, head);
      if (s >= SIMILARITY_THRESHOLD && s > bestScore) {
        best = k;
        bestScore = s;
        if (s === 1) break;
      }
    }
    if (best >= 0) {
      pairs.push([best, j]);
      nextBase = best + 1;
    }
  });
  const out: Item[] = [];
  let bi = 0;
  let hi = 0;
  for (const [k, j] of pairs) {
    while (bi < k) out.push(item('deleted', bases[bi++] as Element, null));
    while (hi < j) out.push(item('inserted', null, heads[hi++] as Element));
    out.push(item('modified', bases[k] as Element, heads[j] as Element));
    bi = k + 1;
    hi = j + 1;
  }
  while (bi < bases.length) out.push(item('deleted', bases[bi++] as Element, null));
  while (hi < heads.length) out.push(item('inserted', null, heads[hi++] as Element));
  return out;
};

/** Aligns two block lists (`keyOf` for exact equality, `score` for pairing). */
const align = (
  bases: Element[],
  heads: Element[],
  keyOf: (block: Element, side: 'base' | 'head') => string,
  score: (b: Element, h: Element) => number,
): Item[] => {
  const changes = diffArrays(bases.map((b) => keyOf(b, 'base')), heads.map((h) => keyOf(h, 'head')));
  const items: Item[] = [];
  let bi = 0;
  let hi = 0;
  let pendingBase: Element[] = [];
  let pendingHead: Element[] = [];
  const flush = (): void => {
    if (pendingBase.length || pendingHead.length) items.push(...pairRegion(pendingBase, pendingHead, score));
    pendingBase = [];
    pendingHead = [];
  };
  for (const change of changes) {
    const n = change.value.length;
    if (change.removed) {
      pendingBase.push(...bases.slice(bi, bi + n));
      bi += n;
    } else if (change.added) {
      pendingHead.push(...heads.slice(hi, hi + n));
      hi += n;
    } else {
      flush();
      for (let k = 0; k < n; k++) items.push(item('equal', bases[bi + k] as Element, heads[hi + k] as Element));
      bi += n;
      hi += n;
    }
  }
  flush();
  return items;
};

// ------------------------------------------------------------------ paragraph marks at the end

const isParagraphItem = (it: Item): boolean => isW(it.head ?? it.base, 'p');

/** Applies the end rule (module comment, point 3) to the paragraphs at the container's end.
 * A wholly inserted or deleted paragraph before a table needs nothing: once its content is
 * gone, Word removes the empty paragraph with its mark. */
const applyEndRule = (items: Item[]): Item[] => {
  let start = items.length;
  while (start > 0 && isParagraphItem(items[start - 1] as Item)) start--;
  const earlier = items.slice(0, start);
  return [...earlier, ...settleSegment(items.slice(start), earlier)];
};

/** Settles the paragraphs at the container's end; `earlier` are the items before them. */
const settleSegment = (segment: Item[], earlier: readonly Item[]): Item[] => {
  let tailStart = segment.length;
  while (tailStart > 0) {
    const state = segment[tailStart - 1]?.state;
    if (state !== 'inserted' && state !== 'deleted') break;
    tailStart--;
  }
  if (tailStart === segment.length) return segment;
  const tail = segment.slice(tailStart);
  const lastDeleted = tail.map((t) => t.state).lastIndexOf('deleted');
  const lastInserted = tail.map((t) => t.state).lastIndexOf('inserted');
  if (lastDeleted >= 0 && lastInserted >= 0) {
    const forced = item('modified', tail[lastDeleted]?.base ?? null, tail[lastInserted]?.head ?? null);
    forced.wholeReplace = true;
    const rest = tail.filter((_, i) => i !== lastDeleted && i !== lastInserted);
    return [...segment.slice(0, tailStart), ...rest, forced];
  }
  const last = tail[tail.length - 1] as Item;
  last.keepMark = true;
  // The paragraph whose mark takes the change: the nearest one before the tail that stays in
  // the view where the tail goes (tables inserted or deleted with the tail go with it).
  const before = [...earlier, ...segment.slice(0, tailStart)];
  for (let k = before.length - 1; k >= 0; k--) {
    const candidate = before[k] as Item;
    if (candidate.state === last.state) continue;
    if (isParagraphItem(candidate) && candidate.head) candidate.markMark = last.state === 'inserted' ? 'ins' : 'del';
    break;
  }
  return segment;
};

// ------------------------------------------------------------------ applying

const noteInsertedContent = (ctx: BlockContext, root: Element): void => {
  for (const el of [root, ...allElements(root)]) {
    const kind = noteKindOfReference(el);
    if (!kind) continue;
    const id = el.getAttributeNS(el.namespaceURI, 'id') ?? el.getAttribute('w:id');
    if (id) ctx.onInsertedNote(kind, id);
  }
};

/** Where a deleted block goes when nothing was placed before it in this container. */
const insertAtStart = (container: Element, node: Element, firstHead: Element | null): void => {
  const ref = firstHead ?? firstChild(container, 'sectPr');
  container.insertBefore(node, ref);
};

/** Compares two containers of blocks and writes the result into `headContainer`. */
export const diffContainer = (baseContainer: Element, headContainer: Element, ctx: BlockContext): void => {
  const bases = blocksOf(baseContainer);
  const heads = blocksOf(headContainer);
  const items = applyEndRule(
    align(
      bases,
      heads,
      (block, side) => blockKey(ctx, block, side),
      (b, h) => pairScore(ctx, b, h),
    ),
  );
  let cursor: Element | null = null;
  const firstHead = heads[0] ?? null;
  for (const it of items) {
    if (it.state === 'inserted' && it.head) {
      ctx.marker.markInserted(it.head, it.keepMark ? new Set([it.head]) : new Set());
      noteInsertedContent(ctx, it.head);
      ctx.counts.inserted++;
      cursor = it.head;
    } else if (it.state === 'deleted' && it.base) {
      const node = ctx.importer.import(it.base);
      ctx.marker.markDeleted(node, it.keepMark ? new Set([node]) : new Set());
      if (cursor) insertAfter(node, cursor);
      else insertAtStart(headContainer, node, firstHead);
      ctx.counts.deleted++;
      cursor = node;
    } else if (it.base && it.head) {
      if (diffPair(it.base, it.head, ctx, it.wholeReplace) || it.state === 'modified') ctx.counts.modified++;
      cursor = it.head;
    }
    if (it.markMark && it.head) ctx.marker.markParagraphMark(it.head, it.markMark);
  }
};

/** Compares a pair of blocks of the same kind; true when something changed inside. */
const diffPair = (base: Element, head: Element, ctx: BlockContext, wholeReplace: boolean): boolean => {
  if (isW(head, 'p') && isW(base, 'p')) return diffParagraphPair(base, head, ctx, { wholeReplace });
  if (isW(head, 'tbl') && isW(base, 'tbl')) return diffTable(base, head, ctx);
  if (isW(head, 'sdt') && isW(base, 'sdt')) {
    const baseContent = firstChild(base, 'sdtContent');
    const headContent = firstChild(head, 'sdtContent');
    if (!baseContent || !headContent) return false;
    const before = ctx.marker.count;
    diffContainer(baseContent, headContent, ctx);
    return ctx.marker.count > before;
  }
  if (isW(head, 'customXml') && isW(base, 'customXml')) {
    const before = ctx.marker.count;
    diffContainer(base, head, ctx);
    return ctx.marker.count > before;
  }
  return false;
};

const rowKey = (ctx: BlockContext, tr: Element, side: 'base' | 'head', plain: boolean): string =>
  cellsOf(tr).map((tc) => blockTexts(ctx, tc, side, plain)).join('\u0001');

/** Compares two tables row by row, cell by cell. */
export const diffTable = (baseTbl: Element, headTbl: Element, ctx: BlockContext): boolean => {
  const before = ctx.marker.count;
  const bases = rowsOf(baseTbl);
  const heads = rowsOf(headTbl);
  const items = align(
    bases,
    heads,
    (tr, side) => rowKey(ctx, tr, side, false),
    (b, h) => (cellsOf(b).length === cellsOf(h).length ? similarity(rowKey(ctx, b, 'base', true), rowKey(ctx, h, 'head', true)) : 0),
  );
  let cursor: Element | null = null;
  const firstHead = heads[0] ?? null;
  for (const it of items) {
    const sameShape = it.base && it.head && cellsOf(it.base).length === cellsOf(it.head).length;
    if ((it.state === 'equal' || it.state === 'modified') && it.base && it.head && sameShape) {
      const baseCells = cellsOf(it.base);
      const headCells = cellsOf(it.head);
      headCells.forEach((tc, k) => diffContainer(baseCells[k] as Element, tc, ctx));
      cursor = it.head;
      continue;
    }
    if (it.base) {
      const node = ctx.importer.import(it.base);
      ctx.marker.markDeleted(node);
      if (cursor) insertAfter(node, cursor);
      else if (firstHead) firstHead.parentNode?.insertBefore(node, firstHead);
      else headTbl.appendChild(node);
      cursor = node;
    }
    if (it.head) {
      // The head row already stands after the rows placed before it.
      ctx.marker.markInserted(it.head);
      noteInsertedContent(ctx, it.head);
      cursor = it.head;
    }
  }
  return ctx.marker.count > before;
};
