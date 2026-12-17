/**
 * Writing and accepting tracked changes (revisions) in WordprocessingML.
 *
 * Revision markup this module writes (all in the `w:` namespace):
 *
 * - `w:ins` around runs that were inserted; `w:del` around runs that were deleted. Inside a
 *   deleted run, text is `w:delText` instead of `w:t` and field codes are `w:delInstrText`
 *   instead of `w:instrText` (Word refuses a plain `w:t` under `w:del`).
 * - Paragraph mark: every paragraph ends with an invisible mark (the pilcrow). An inserted
 *   paragraph has `w:pPr/w:rPr/w:ins`, a deleted one `w:pPr/w:rPr/w:del`. Rejecting an inserted
 *   mark (or accepting a deleted one) joins the paragraph with the next paragraph, so a
 *   container's last paragraph mark must stay unmarked: `blockDiff.ts` takes care of that.
 *   Inside `w:pPr/w:rPr` the `w:ins`/`w:del` come first (schema order).
 * - Table rows: `w:trPr/w:ins` or `w:trPr/w:del` marks a whole row inserted or deleted.
 * - Formatting: `w:rPrChange` (last child of `w:rPr`) holds the old run properties,
 *   `w:pPrChange` (last child of `w:pPr`) the old paragraph properties.
 * - `w:moveFrom` / `w:moveTo` (moved text) are only read and accepted here, never written.
 *
 * Every revision element gets `w:id` (one counter for the whole package, so ids never
 * repeat), `w:author` and `w:date` (UTC, whole seconds, from the injected clock).
 *
 * `acceptAllRevisions` turns a document with tracked changes into its final state (what
 * Word's "Accept All Changes" does). Inputs are accepted before comparing, as Word does.
 */

import type { Document, Element, Node } from '@xmldom/xmldom';
import {
  ancestor,
  childElements,
  createW,
  descendants,
  docOf,
  firstChild,
  isElement,
  isW,
  removeNode,
  setWAttr,
  unwrap,
  wAttr,
  walkParagraph,
  NS,
} from './ooxml.ts';

// ------------------------------------------------------------------ ids

/** One counter for every revision id written into one package. */
export class RevisionIds {
  private nextId: number;

  constructor(start: number) {
    this.nextId = Math.max(1, Math.floor(start));
  }

  /** Starts above the largest numeric `w:id` found in the given roots. */
  static above(roots: readonly Node[]): RevisionIds {
    let max = 0;
    for (const root of roots) {
      const walk = (node: Node): void => {
        for (let c = node.firstChild; c; c = c.nextSibling) {
          if (!isElement(c)) continue;
          const id = Number.parseInt(wAttr(c, 'id') ?? '', 10);
          if (Number.isFinite(id) && id > max) max = id;
          walk(c);
        }
      };
      walk(root);
    }
    return new RevisionIds(max + 1);
  }

  next(): string {
    return String(this.nextId++);
  }

  /** The id the next call to `next` returns. */
  get peek(): number {
    return this.nextId;
  }
}

// ------------------------------------------------------------------ writing revisions

/** Run wrappers whose content is walked through when wrapping runs. */
const RUN_WRAPPERS: ReadonlySet<string> = new Set(['hyperlink', 'fldSimple', 'smartTag', 'customXml', 'dir', 'bdo']);

/** Creates revision elements for one part (document) with the shared id counter. */
export class RevisionMarker {
  readonly doc: Document;
  private readonly ids: RevisionIds;
  private readonly author: string;
  private readonly date: string;
  /** How many revision elements this marker wrote. */
  count = 0;

  constructor(doc: Document, ids: RevisionIds, author: string, date: string) {
    this.doc = doc;
    this.ids = ids;
    this.author = author;
    this.date = date;
  }

  /** A new, empty `w:<kind>` revision element with id, author and date. */
  revision(kind: 'ins' | 'del' | 'rPrChange' | 'pPrChange'): Element {
    const el = createW(this.doc, kind);
    setWAttr(el, 'id', this.ids.next());
    setWAttr(el, 'author', this.author);
    setWAttr(el, 'date', this.date);
    this.count++;
    return el;
  }

  /** Wraps `node` (a run or a paragraph-level object) in `w:ins` / `w:del` in place. */
  wrap(node: Element, kind: 'ins' | 'del'): Element {
    const wrapper = this.revision(kind);
    node.parentNode?.insertBefore(wrapper, node);
    wrapper.appendChild(node);
    return wrapper;
  }

  /** Marks the paragraph mark of `p` as inserted or deleted. */
  markParagraphMark(p: Element, kind: 'ins' | 'del'): void {
    const rPr = paragraphMarkRPr(p);
    for (const existing of childElements(rPr)) {
      if (isW(existing, 'ins') || isW(existing, 'del')) removeNode(existing);
    }
    rPr.insertBefore(this.revision(kind), rPr.firstChild);
  }

  /** Marks a table row inserted or deleted (`w:trPr/w:ins|w:del`). */
  markRow(tr: Element, kind: 'ins' | 'del'): void {
    let trPr = firstChild(tr, 'trPr');
    if (!trPr) {
      trPr = createW(this.doc, 'trPr');
      const tblPrEx = firstChild(tr, 'tblPrEx');
      tr.insertBefore(trPr, tblPrEx ? tblPrEx.nextSibling : tr.firstChild);
    }
    for (const existing of childElements(trPr)) if (isW(existing, 'ins') || isW(existing, 'del')) removeNode(existing);
    const change = firstChild(trPr, 'trPrChange');
    trPr.insertBefore(this.revision(kind), change);
  }

  /** Adds `w:rPrChange` holding the old run properties to the run's `w:rPr`. */
  addRunPropertiesChange(run: Element, oldRPr: Element | null): void {
    let rPr = firstChild(run, 'rPr');
    if (!rPr) {
      rPr = createW(this.doc, 'rPr');
      run.insertBefore(rPr, run.firstChild);
    }
    for (const existing of childElements(rPr, 'rPrChange')) removeNode(existing);
    const change = this.revision('rPrChange');
    const old = createW(this.doc, 'rPr');
    if (oldRPr) for (const child of childElements(oldRPr)) if (!isW(child, 'rPrChange')) old.appendChild(this.doc.importNode(child, true));
    change.appendChild(old);
    rPr.appendChild(change);
  }

  /** Adds `w:pPrChange` holding the old paragraph properties (without the mark's run
   * properties, section properties and earlier changes, which the schema does not allow). */
  addParagraphPropertiesChange(p: Element, oldPPr: Element | null): void {
    let pPr = firstChild(p, 'pPr');
    if (!pPr) {
      pPr = createW(this.doc, 'pPr');
      p.insertBefore(pPr, p.firstChild);
    }
    for (const existing of childElements(pPr, 'pPrChange')) removeNode(existing);
    const change = this.revision('pPrChange');
    const old = createW(this.doc, 'pPr');
    if (oldPPr) {
      for (const child of childElements(oldPPr)) {
        if (isW(child, 'rPr') || isW(child, 'sectPr') || isW(child, 'pPrChange')) continue;
        old.appendChild(this.doc.importNode(child, true));
      }
    }
    change.appendChild(old);
    pPr.appendChild(change);
  }

  /**
   * Marks everything in `root` inserted: every paragraph's runs wrapped in `w:ins`, every
   * paragraph mark inserted (except those in `keepMarks`), every table row inserted.
   */
  markInserted(root: Element, keepMarks: ReadonlySet<Element> = new Set()): void {
    this.markAll(root, 'ins', keepMarks);
  }

  /** Marks everything in `root` deleted (text becomes `w:delText`). */
  markDeleted(root: Element, keepMarks: ReadonlySet<Element> = new Set()): void {
    this.markAll(root, 'del', keepMarks);
  }

  private markAll(root: Element, kind: 'ins' | 'del', keepMarks: ReadonlySet<Element>): void {
    const paragraphs = isW(root, 'p') ? [root, ...descendants(root, 'p')] : descendants(root, 'p');
    for (const p of paragraphs) {
      for (const item of ownRunLevelItems(p)) {
        if (kind === 'del') toDeletedRunContent(item);
        this.wrap(item, kind);
      }
      if (!keepMarks.has(p)) this.markParagraphMark(p, kind);
    }
    const rows = isW(root, 'tr') ? [root, ...descendants(root, 'tr')] : descendants(root, 'tr');
    for (const tr of rows) this.markRow(tr, kind);
  }
}

/** The paragraph mark's run properties (`w:pPr/w:rPr`), created when missing. */
export const paragraphMarkRPr = (p: Element): Element => {
  const doc = docOf(p);
  let pPr = firstChild(p, 'pPr');
  if (!pPr) {
    pPr = createW(doc, 'pPr');
    p.insertBefore(pPr, p.firstChild);
  }
  let rPr = firstChild(pPr, 'rPr');
  if (!rPr) {
    rPr = createW(doc, 'rPr');
    const after = firstChild(pPr, 'sectPr') ?? firstChild(pPr, 'pPrChange');
    pPr.insertBefore(rPr, after);
  }
  return rPr;
};

/**
 * The runs and paragraph-level objects (math) that belong to this paragraph itself, walking
 * through hyperlinks, simple fields, smart tags and run content controls, but not into runs
 * (so text boxes inside pictures are left to their own paragraphs).
 */
export const ownRunLevelItems = (p: Element): Element[] => {
  const out: Element[] = [];
  const walk = (parent: Element): void => {
    for (const child of childElements(parent)) {
      if (isW(child, 'r')) out.push(child);
      else if (child.namespaceURI === NS.m) out.push(child);
      else if (isW(child, 'sdt')) {
        const content = firstChild(child, 'sdtContent');
        if (content) walk(content);
      } else if (isW(child) && RUN_WRAPPERS.has(child.localName ?? '')) walk(child);
      else if (isW(child, 'ins') || isW(child, 'del') || isW(child, 'moveFrom') || isW(child, 'moveTo')) walk(child);
    }
  };
  walk(p);
  return out;
};

/** Renames text to its deleted form inside one run (or object): `w:t` -> `w:delText`,
 * `w:instrText` -> `w:delInstrText`. Text of nested paragraphs (text boxes) is left alone. */
export const toDeletedRunContent = (item: Element): void => {
  const rename = (el: Element, local: string): void => {
    const replacement = createW(docOf(el), local);
    for (let i = 0; i < el.attributes.length; i++) {
      const attr = el.attributes.item(i);
      if (attr) replacement.setAttributeNS(attr.namespaceURI, attr.name, attr.value);
    }
    while (el.firstChild) replacement.appendChild(el.firstChild);
    el.parentNode?.replaceChild(replacement, el);
  };
  const runs = isW(item, 'r') ? [item] : [];
  for (const run of runs) {
    for (const child of childElements(run)) {
      if (isW(child, 't')) rename(child, 'delText');
      else if (isW(child, 'instrText')) rename(child, 'delInstrText');
    }
  }
};

// ------------------------------------------------------------------ accepting revisions

const CHANGE_RECORDS: ReadonlySet<string> = new Set([
  'rPrChange', 'pPrChange', 'sectPrChange', 'tblPrChange', 'tblPrExChange', 'trPrChange', 'tcPrChange', 'tblGridChange', 'numberingChange',
  'cellIns', 'cellMerge',
  'moveFromRangeStart', 'moveFromRangeEnd', 'moveToRangeStart', 'moveToRangeEnd',
  'customXmlInsRangeStart', 'customXmlInsRangeEnd', 'customXmlDelRangeStart', 'customXmlDelRangeEnd',
  'customXmlMoveFromRangeStart', 'customXmlMoveFromRangeEnd', 'customXmlMoveToRangeStart', 'customXmlMoveToRangeEnd',
]);

/** True for an empty marker `w:ins`/`w:del` inside properties (paragraph mark, row). */
export const isPropertyMarker = (el: Element): boolean => {
  const parent = el.parentNode;
  return isW(parent, 'rPr') || isW(parent, 'trPr') || isW(parent, 'tcPr');
};

/**
 * Accepts every tracked change below `root` in place: inserted content stays, deleted content
 * goes, deleted paragraph marks join their paragraph with the next one, deleted rows and
 * cells go, formatting changes keep the new formatting. Returns how many revisions it found.
 */
export const acceptAllRevisions = (root: Element): number => {
  let found = 0;
  const all = (local: string): Element[] => descendants(root, local);

  // Deleted rows and cells first (whole structures).
  for (const tr of all('tr')) {
    const trPr = firstChild(tr, 'trPr');
    if (trPr && (firstChild(trPr, 'del') || firstChild(trPr, 'moveFrom'))) {
      removeNode(tr);
      found++;
    }
  }
  for (const tc of all('tc')) {
    const tcPr = firstChild(tc, 'tcPr');
    if (tcPr && firstChild(tcPr, 'cellDel')) {
      removeNode(tc);
      found++;
    }
  }
  // Deleted content.
  for (const local of ['del', 'moveFrom']) {
    for (const el of all(local)) {
      if (isPropertyMarker(el)) continue;
      removeNode(el);
      found++;
    }
  }
  // Inserted content stays.
  for (const local of ['ins', 'moveTo']) {
    for (const el of all(local)) {
      if (isPropertyMarker(el)) continue;
      unwrap(el);
      found++;
    }
  }
  // Records of earlier properties and move ranges.
  for (const local of CHANGE_RECORDS) {
    for (const el of all(local)) {
      removeNode(el);
      found++;
    }
  }
  // Tables whose rows all went.
  for (const tbl of all('tbl')) {
    if (!descendants(tbl, 'tr').length) removeNode(tbl);
  }
  // Paragraph marks, in document order so chains of deleted marks join correctly.
  for (const p of isW(root, 'p') ? [root] : all('p')) {
    const pPr = firstChild(p, 'pPr');
    const rPr = pPr ? firstChild(pPr, 'rPr') : null;
    if (!rPr) continue;
    let joinNext = false;
    for (const marker of childElements(rPr)) {
      if (isW(marker, 'ins') || isW(marker, 'moveTo')) {
        removeNode(marker);
        found++;
      } else if (isW(marker, 'del') || isW(marker, 'moveFrom')) {
        removeNode(marker);
        joinNext = true;
        found++;
      }
    }
    if (joinNext) joinWithNextParagraph(p);
  }
  // Row markers left on kept rows.
  for (const trPr of all('trPr')) {
    for (const marker of childElements(trPr)) if (isW(marker, 'ins') || isW(marker, 'moveTo')) removeNode(marker);
  }
  return found;
};

/** Moves the paragraph's content to the start of the next sibling paragraph (the next one
 * keeps its own properties) and removes it. Without a next paragraph (a table follows, or the
 * container ends) an empty paragraph is removed and one with content is kept, as Word does. */
export const joinWithNextParagraph = (p: Element): void => {
  let next = p.nextSibling;
  while (next && !isElement(next)) next = next.nextSibling;
  if (!isW(next, 'p')) {
    let hasContent = false;
    walkParagraph(p, () => {
      hasContent = true;
    });
    if (!hasContent && isW(next)) removeNode(p);
    return;
  }
  const nextPPr = firstChild(next, 'pPr');
  const insertPoint = nextPPr ? nextPPr.nextSibling : next.firstChild;
  for (const child of childElements(p)) {
    if (isW(child, 'pPr')) continue;
    next.insertBefore(child, insertPoint);
  }
  removeNode(p);
};

/** True when the element sits inside a `w:del`/`w:moveFrom` wrapper (below `stop`). */
export const insideDeleted = (node: Node, stop?: Node): boolean =>
  !!(ancestor(node, 'del', stop) ?? ancestor(node, 'moveFrom', stop));
