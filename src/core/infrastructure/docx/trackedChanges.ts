/**
 * Reads the tracked changes of any .docx (Word's compare output and ours) as structured
 * change items, one per changed paragraph.
 *
 * Revision markup it understands (namespace `w:`):
 * - `w:ins` / `w:del` around runs: inserted / deleted text; deleted text is `w:delText`.
 *   Content inside both (inserted, then deleted by a later edit) is in neither version.
 * - `w:moveFrom` / `w:moveTo` around runs: text moved away from / to this place (the item's
 *   kind is "moved"; moveFrom text counts as removed here, moveTo text as added).
 * - Paragraph mark: `w:pPr/w:rPr/w:ins|w:del|w:moveFrom|w:moveTo`. A deleted mark joins the
 *   paragraph with the next one when accepted; an inserted mark means the paragraph break is new.
 * - Table rows: `w:trPr/w:ins|w:del` marks the whole row (its paragraphs count as having an
 *   inserted / deleted mark).
 * - Formatting: `w:rPrChange` in a run's (or the mark's) `w:rPr`, `w:pPrChange` in `w:pPr`.
 * - Every revision element has `w:author` (collected per item) and `w:id` / `w:date`.
 *
 * Kinds: "inserted" = the paragraph is wholly new (all its content inserted and its mark
 * inserted, or it is the last paragraph before a table or the container's end, whose mark
 * cannot be marked); "deleted" likewise; "moved" = it has moved content; "format" = only
 * formatting changed; "modified" otherwise (including a paragraph whose only change is its
 * mark, which the item's note says).
 *
 * Order (`seq`): the body first, then headers, footers, footnotes, endnotes, comments, each in
 * document order. `location` is the path of headings above the paragraph, built from the
 * headings' text after the changes ("Introduction > Scope"); a note or comment takes the
 * location of its reference. `cell` is "T<n> R<r> C<c>" (1-based; tables counted in document
 * order per part, nested tables included).
 */

import { readFile } from 'node:fs/promises';
import type { Element, Node } from '@xmldom/xmldom';
import type { TrackedChangeReader } from '../../application/ports.ts';
import { OBJECT_DELETED, OBJECT_INSERTED, type ChangeContainer, type ChangeItem, type ChangeKind, type ChangeStats, type Segment, type SegmentOp } from '../../domain/models.ts';
import { AppError } from '../../errors.ts';
import { getLogger } from '../../observability/log.ts';
import {
  BLOCK_NAMES,
  HeadingPath,
  HeadingResolver,
  bodyOf,
  cellsOf,
  childElements,
  firstChild,
  isElement,
  isW,
  leafText,
  loadDocx,
  naturalCompare,
  rowsOf,
  stylesOf,
  walkParagraph,
  wAttr,
  NS,
  REL,
  type DocxPackage,
} from './ooxml.ts';
import { NOTE_KINDS, NOTE_KIND_NAMES, isSeparatorNote, noteKindOfReference, notesById, type NoteKind } from './importer.ts';

const log = getLogger('docx');

/** Run content that is an object rather than text (pictures, embedded objects, note marks). */
const OBJECT_LOCALS: ReadonlySet<string> = new Set(['drawing', 'pict', 'object', 'footnoteReference', 'endnoteReference', 'AlternateContent']);

const MARK_LOCALS = { ins: 'ins', del: 'del', moveFrom: 'moveFrom', moveTo: 'moveTo' } as const;

interface WalkState {
  readonly container: ChangeContainer;
  /** True while walking the body (headings build the location there). */
  readonly body: boolean;
  /** Location for parts outside the body (the reference's location). */
  readonly location: string;
  readonly cell: string | null;
  readonly row: { readonly mark: 'ins' | 'del' | null; readonly author: string | null } | null;
  /** Table counter of the part being walked. */
  readonly tables: { count: number };
  /** Inside a text box: the `seq` of the change of the paragraph holding it, if it changed. */
  readonly holder?: number | undefined;
}

type Draft = Omit<ChangeItem, 'seq'>;

/** "Table 8.3", "Tablo 8-1", "Figure 5.1", "Şekil 2" at the start of a paragraph. */
const CAPTION = /^\s*(table|tablo|figure|fig\.|şekil|sekil|resim)\s*[A-Z]?\d+([.\-]\d+)*/i;
const CONTEXT_CHARS = 400;
const MANUAL_NUMBER = /^\s*\d+(\.\d+)*\.?\s/;

const clip = (text: string): string | null => {
  const trimmed = text.trim();
  if (!trimmed) return null;
  return trimmed.length > CONTEXT_CHARS ? `${trimmed.slice(0, CONTEXT_CHARS)}…` : trimmed;
};

/** Numbers headings a list numbers, as Word shows them ("5.1.2 Title"), in document order. */
export class HeadingNumbers {
  private readonly headings: HeadingResolver;
  /** Counters per level (1-9). */
  private readonly counters: number[] = new Array(10).fill(0);

  constructor(headings: HeadingResolver) {
    this.headings = headings;
  }

  textOf(p: Element, level: number): string {
    const text = paragraphText(p).trim();
    if (!this.headings.numbered(p)) return text;
    this.counters[level] = (this.counters[level] ?? 0) + 1;
    for (let deeper = level + 1; deeper < this.counters.length; deeper++) this.counters[deeper] = 0;
    if (MANUAL_NUMBER.test(text)) return text;
    const number = this.counters.slice(1, level + 1).map((n) => Math.max(n, 1)).join('.');
    return `${number} ${text}`;
  }
}

class Walker {
  readonly items: Draft[] = [];
  /** The paragraph of each item, by the same index. */
  readonly paragraphs: Element[] = [];
  private readonly headings: HeadingResolver;
  private readonly path = new HeadingPath();
  readonly noteLocations = new Map<string, string>();
  private readonly numbers: HeadingNumbers;
  /** Body context: the last unchanged paragraph, and changes waiting for the next one. */
  private lastPlain: string | null = null;
  private waitingAfter: Draft[] = [];
  /** The caption of the table being walked (set while inside it). */
  private tableCaption: string | null = null;

  constructor(headings: HeadingResolver) {
    this.headings = headings;
    this.numbers = new HeadingNumbers(headings);
  }

  private isCaption(p: Element): string | null {
    const text = paragraphText(p).trim();
    if (!text) return null;
    const style = this.headings.styleNameOf(p);
    if (style === 'caption' || style.includes('resim yaz') || CAPTION.test(text)) return CAPTION.test(text) || style === 'caption' ? text : null;
    return null;
  }

  /** The caption written just before a table (or just after it, Word's default for figures). */
  private captionAround(tbl: Element): string | null {
    const near = (start: Node | null, step: (n: Node) => Node | null): string | null => {
      let seen = 0;
      for (let n = start; n && seen < 2; n = step(n)) {
        if (!isElement(n) || !isW(n)) continue;
        if (!isW(n, 'p')) return null;
        seen++;
        const caption = this.isCaption(n);
        if (caption) return caption;
        if (paragraphText(n).trim()) return null;
      }
      return null;
    };
    return near(tbl.previousSibling, (n) => n.previousSibling) ?? near(tbl.nextSibling, (n) => n.nextSibling);
  }

  blocks(container: Element, state: WalkState): void {
    for (const child of childElements(container)) {
      if (isW(child, 'p')) this.paragraph(child, state);
      else if (isW(child, 'tbl')) this.table(child, state);
      else if (isW(child, 'sdt')) {
        const content = firstChild(child, 'sdtContent');
        if (content) this.blocks(content, state);
      } else if (isW(child, 'customXml')) this.blocks(child, state);
    }
  }

  private table(tbl: Element, state: WalkState): void {
    state.tables.count++;
    const n = state.tables.count;
    const outerCaption = this.tableCaption;
    if (state.body && state.cell === null) {
      this.tableCaption = this.captionAround(tbl);
      this.closeContext();
    }
    rowsOf(tbl).forEach((tr, r) => {
      const trPr = firstChild(tr, 'trPr');
      const insMark = trPr ? (firstChild(trPr, 'ins') ?? firstChild(trPr, 'moveTo')) : null;
      const delMark = trPr ? (firstChild(trPr, 'del') ?? firstChild(trPr, 'moveFrom')) : null;
      const row = insMark
        ? { mark: 'ins' as const, author: wAttr(insMark, 'author') }
        : delMark
          ? { mark: 'del' as const, author: wAttr(delMark, 'author') }
          : null;
      cellsOf(tr).forEach((tc, c) => {
        this.blocks(tc, {
          ...state,
          container: state.container === 'body' ? 'table' : state.container,
          cell: `T${n} R${r + 1} C${c + 1}`,
          row,
        });
      });
    });
    this.tableCaption = outerCaption;
  }

  /** A section or table boundary: context does not cross it. */
  private closeContext(): void {
    this.waitingAfter = [];
    this.lastPlain = null;
  }

  private paragraph(p: Element, state: WalkState): void {
    const location = state.body ? this.path.current : state.location;
    const level = state.body && state.cell === null ? this.headings.levelOf(p) : null;
    let draft = analyzeParagraph(p, state, location);
    let seq: number | undefined;
    if (draft) {
      if (state.holder !== undefined) draft = { ...draft, holder: state.holder };
      const ownCaption = this.isCaption(p);
      const caption = state.cell !== null ? this.tableCaption : ownCaption;
      draft = caption ? { ...draft, caption } : draft;
      if (state.body && state.cell === null && level === null) {
        draft = { ...draft, contextBefore: this.lastPlain };
        this.waitingAfter.push(draft);
      }
      this.items.push(draft);
      this.paragraphs.push(p);
      seq = this.items.length;
    } else if (state.body && state.cell === null && level === null) {
      const text = clip(paragraphText(p));
      if (text) {
        // Fill in the context after the changes that waited for an unchanged paragraph.
        for (const waiting of this.waitingAfter) {
          const index = this.items.indexOf(waiting);
          if (index >= 0) this.items[index] = { ...waiting, contextAfter: text };
        }
        this.waitingAfter = [];
        this.lastPlain = text;
      }
    }
    if (state.body) {
      for (const el of allIn(p)) {
        const kind = noteKindOfReference(el);
        const id = kind ? wAttr(el, 'id') : null;
        if (kind && id !== null && !this.noteLocations.has(`${kind}:${id}`)) this.noteLocations.set(`${kind}:${id}`, location);
      }
      if (level !== null) {
        this.path.push(level, this.numbers.textOf(p, level));
        this.closeContext();
      }
    }
    // Paragraphs in text boxes are paragraphs of their own.
    for (const box of textBoxesOf(p)) this.blocks(box, { ...state, holder: seq ?? state.holder });
  }
}

/** Every element below `root`. */
const allIn = (root: Node): Element[] => {
  const out: Element[] = [];
  const walk = (node: Node): void => {
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (!isElement(c)) continue;
      out.push(c);
      walk(c);
    }
  };
  walk(root);
  return out;
};

/** Text boxes (`w:txbxContent`) directly inside the paragraph's content (not in fallbacks,
 * not inside another text box). */
export const textBoxesOf = (p: Element): Element[] => {
  const out: Element[] = [];
  const walk = (node: Node): void => {
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (!isElement(c)) continue;
      if (c.namespaceURI === NS.mc && c.localName === 'Fallback') continue;
      if (isW(c, 'txbxContent')) {
        out.push(c);
        continue;
      }
      if (isW(c, 'p')) continue;
      walk(c);
    }
  };
  walk(p);
  return out;
};

/** A paragraph's text with its changes accepted (texts in its drawings left out). */
export const paragraphText = (p: Element): string => {
  let out = '';
  walkParagraph(p, (leaf) => {
    if (leaf.revision.deleted) return;
    if (isW(leaf.node, 'delText')) return;
    out += leafText(leaf.node, false);
  });
  return out;
};

/** The next block after `p` in its container is a paragraph. */
const followedByParagraph = (p: Element): boolean => {
  for (let next = p.nextSibling; next; next = next.nextSibling) {
    if (!isElement(next)) continue;
    if (isW(next) && BLOCK_NAMES.has(next.localName ?? '')) return isW(next, 'p');
  }
  return false;
};

class SegmentList {
  readonly list: { op: SegmentOp; text: string }[] = [];

  push(op: SegmentOp, text: string): void {
    if (!text) return;
    const last = this.list[this.list.length - 1];
    if (last && last.op === op) last.text += text;
    else this.list.push({ op, text });
  }
}

const analyzeParagraph = (p: Element, state: WalkState, location: string): Draft | null => {
  const authors: string[] = [];
  const addAuthor = (el: Element | null): void => {
    const author = el ? wAttr(el, 'author') : null;
    if (author && !authors.includes(author)) authors.push(author);
  };
  const segments = new SegmentList();
  let hasIns = false;
  let hasDel = false;
  let hasMove = false;
  let hasFormat = false;
  let equalContent = false;
  let objectInserted = false;
  let objectDeleted = false;
  /** Inserted and then deleted again: in neither version, but still a revision. */
  let hasTransient = false;

  walkParagraph(p, (leaf) => {
    const { node, holder, revision } = leaf;
    if (revision.inserted) addAuthor(revision.inserted);
    if (revision.deleted) addAuthor(revision.deleted);
    if (revision.moved) hasMove = true;
    const rPr = isW(holder, 'r') ? firstChild(holder, 'rPr') : null;
    const rPrChange = rPr ? firstChild(rPr, 'rPrChange') : null;
    if (rPrChange) {
      hasFormat = true;
      addAuthor(rPrChange);
    }
    const isObject = node.namespaceURI === NS.m || OBJECT_LOCALS.has(node.localName ?? '');
    const deletedForm = isW(node, 'delText') || isW(node, 'delInstrText');
    if (revision.inserted && revision.deleted) {
      hasTransient = true;
      return;
    }
    if (revision.deleted || deletedForm) {
      hasDel = true;
      if (isObject) objectDeleted = true;
      segments.push('delete', leafText(node, true));
    } else if (revision.inserted) {
      hasIns = true;
      if (isObject) objectInserted = true;
      segments.push('insert', leafText(node, false));
    } else {
      const text = leafText(node, false);
      if (text || isObject) equalContent = true;
      segments.push('equal', text);
    }
  });

  const pPr = firstChild(p, 'pPr');
  const markRPr = pPr ? firstChild(pPr, 'rPr') : null;
  const mark = (local: string): Element | null => (markRPr ? firstChild(markRPr, local) : null);
  const markIns = mark(MARK_LOCALS.ins) ?? mark(MARK_LOCALS.moveTo);
  const markDel = mark(MARK_LOCALS.del) ?? mark(MARK_LOCALS.moveFrom);
  const markMoved = !!(mark(MARK_LOCALS.moveTo) ?? mark(MARK_LOCALS.moveFrom));
  addAuthor(markIns);
  addAuthor(markDel);
  const pPrChange = pPr ? firstChild(pPr, 'pPrChange') : null;
  const markRPrChange = markRPr ? firstChild(markRPr, 'rPrChange') : null;
  if (pPrChange || markRPrChange) {
    hasFormat = true;
    addAuthor(pPrChange);
    addAuthor(markRPrChange);
  }
  const rowIns = state.row?.mark === 'ins';
  const rowDel = state.row?.mark === 'del';
  if (state.row?.mark && state.row.author && !authors.includes(state.row.author)) authors.push(state.row.author);

  const anyRevision = hasTransient || hasIns || hasDel || hasMove || hasFormat || !!markIns || !!markDel || rowIns || rowDel;
  if (!anyRevision) return null;

  const before = segments.list.filter((s) => s.op !== 'insert').map((s) => s.text).join('');
  const after = segments.list.filter((s) => s.op !== 'delete').map((s) => s.text).join('');
  const lastOfContainer = !followedByParagraph(p);
  let kind: ChangeKind;
  if (hasMove || markMoved) kind = 'moved';
  else if ((hasIns || markIns || rowIns) && !hasDel && !markDel && !rowDel && !equalContent && (!!markIns || rowIns || lastOfContainer)) kind = 'inserted';
  else if ((hasDel || markDel || rowDel) && !hasIns && !markIns && !rowIns && !equalContent && (!!markDel || rowDel || lastOfContainer)) kind = 'deleted';
  else if (!hasTransient && !hasIns && !hasDel && !markIns && !markDel && !rowIns && !rowDel) kind = 'format';
  else kind = 'modified';

  const notes: string[] = [];
  if (kind === 'modified' && markIns) notes.push('Paragraph mark inserted');
  if (kind === 'modified' && markDel) notes.push('Paragraph mark deleted');
  if (objectInserted) notes.push(OBJECT_INSERTED);
  if (objectDeleted) notes.push(OBJECT_DELETED);
  if (kind === 'format' && pPrChange) notes.push('Paragraph formatting changed');
  if (hasTransient) notes.push('Text inserted and deleted again');

  const segmentList: Segment[] = segments.list.map((s) => ({ op: s.op, text: s.text }));
  return {
    kind,
    location,
    container: state.container,
    cell: state.cell,
    before,
    after,
    segments: segmentList,
    authors,
    note: notes.length ? notes.join('; ') : null,
  };
};

const STORY_CONTAINERS: readonly { readonly rel: string; readonly container: ChangeContainer }[] = [
  { rel: REL.header, container: 'header' },
  { rel: REL.footer, container: 'footer' },
];

const NOTE_CONTAINERS: Record<NoteKind, ChangeContainer> = { footnote: 'footnote', endnote: 'endnote', comment: 'comment' };

/** A change item with the paragraph it was read from (in the package's parsed parts). */
export interface TrackedParagraph {
  readonly item: ChangeItem;
  readonly paragraph: Element;
}

/** Every tracked change of a package, in order (see the module comment). */
export const readTrackedChangesFrom = (pkg: DocxPackage): ChangeItem[] => trackedParagraphsOf(pkg).map((t) => t.item);

export const trackedParagraphsOf = (pkg: DocxPackage): TrackedParagraph[] => {
  const walker = new Walker(new HeadingResolver(stylesOf(pkg)));
  walker.blocks(bodyOf(pkg), { container: 'body', body: true, location: '', cell: null, row: null, tables: { count: 0 } });
  for (const story of STORY_CONTAINERS) {
    for (const part of pkg.relatedParts(pkg.mainPart, story.rel).sort(naturalCompare)) {
      const root = pkg.xml(part).documentElement;
      if (root) walker.blocks(root, { container: story.container, body: false, location: '', cell: null, row: null, tables: { count: 0 } });
    }
  }
  for (const kind of NOTE_KIND_NAMES) {
    const [part] = pkg.relatedParts(pkg.mainPart, NOTE_KINDS[kind].rel);
    if (!part) continue;
    const tables = { count: 0 };
    for (const [id, note] of notesById(pkg.xml(part), kind)) {
      if (kind !== 'comment' && isSeparatorNote(note)) continue;
      const location = walker.noteLocations.get(`${kind}:${id}`) ?? '';
      walker.blocks(note, { container: NOTE_CONTAINERS[kind], body: false, location, cell: null, row: null, tables });
    }
  }
  return walker.items.map((item, index) => ({ item: { seq: index + 1, ...item }, paragraph: walker.paragraphs[index] as Element }));
};

/** Reads every tracked change from .docx bytes. */
export const readTrackedChanges = async (bytes: Uint8Array): Promise<ChangeItem[]> => readTrackedChangesFrom(await loadDocx(bytes));

/** The reader port: a redline file on disk -> change items. */
export class DocxTrackedChangeReader implements TrackedChangeReader {
  async read(redlinePath: string): Promise<ChangeItem[]> {
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await readFile(redlinePath));
    } catch (error) {
      throw new AppError('E-DOC-001', `Cannot read the redline: ${error instanceof Error ? error.message : String(error)}`, {}, { cause: error });
    }
    return log.span('read', { bytes: bytes.length }, async (sp) => {
      const items = await readTrackedChanges(bytes);
      const stats = statsOf(items);
      sp.note({ items: items.length, ...stats });
      return items;
    });
  }
}

const WORD = /[\p{L}\p{N}_]+/gu;
const countWords = (text: string): number => text.match(WORD)?.length ?? 0;

/** Counts by kind and the words inserted and deleted (letters, digits and "_" make a word). */
export const statsOf = (items: readonly ChangeItem[]): ChangeStats => {
  const stats = { inserted: 0, deleted: 0, modified: 0, moved: 0, format: 0, wordsInserted: 0, wordsDeleted: 0 };
  for (const item of items) {
    stats[item.kind]++;
    for (const segment of item.segments) {
      if (segment.op === 'insert') stats.wordsInserted += countWords(segment.text);
      else if (segment.op === 'delete') stats.wordsDeleted += countWords(segment.text);
    }
  }
  return stats;
};
