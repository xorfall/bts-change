/**
 * Change activity: a tracked-changes .docx whose every change says which review item made it,
 * and nothing else.
 *
 * Input: a redline (Word's or ours) and a label per change item (`seq` as trackedChanges.ts
 * numbers them). For each changed paragraph:
 *   label     its revision marks get the label as `w:author`, and a comment with the label as
 *             its whole text is anchored on the changed words. Neighbouring changed paragraphs
 *             with the same label share one comment.
 *   null      the change is accepted: the new text stays without marks (other work).
 *
 * Every revision and every comment written carries only the label: `w:date` and Word's
 * `w16du:dateUtc` are removed, so neither this program's name nor the time of comparing is in
 * the file. Comments the document already had are left as they are.
 *
 * Details:
 * - A table row inserted or deleted as a whole is one unit: it takes the first label found in
 *   its cells, and is accepted only when every change in it is.
 * - Table, row, cell and section property changes have no paragraph of their own: they take the
 *   nearest label in their row or table, else they are accepted.
 * - Word allows comments only in the document's body: a change in a header, footer or note is
 *   labelled through its marks' author alone; one in a text box is commented at the paragraph
 *   that holds the box, whose comment then names every label of the drawing once.
 * - A drawing keeps a copy for old programs (`mc:Fallback`): its marks get the drawing's label.
 * - When some changes are accepted, moves (`w:moveFrom`/`w:moveTo`) are first turned into
 *   deletions and insertions, because half a move is not valid.
 */

import { readFile, writeFile } from 'node:fs/promises';
import type { Element, Node } from '@xmldom/xmldom';
import { LABEL_SEPARATOR, type ChangeActivityResult, type ChangeActivityWriter } from '../../application/ports.ts';
import { AppError } from '../../errors.ts';
import { getLogger } from '../../observability/log.ts';
import { NOTE_KINDS, notesById } from './importer.ts';
import {
  ancestor, bodyOf, childElements, createW, descendants, docOf, firstChild, insertAfter, isElement, isW, loadDocx, parseXml, relativeTarget,
  removeNode, setWAttr, wAttr, wNamespaceOf, NS, type DocxPackage,
} from './ooxml.ts';
import { acceptAllRevisions, isPropertyMarker, toDeletedRunContent } from './revisions.ts';
import { trackedParagraphsOf } from './trackedChanges.ts';

const log = getLogger('docx');

const COMMENTS_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml';
const COMMENTS_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments';
const RANGE_MARKERS = ['moveFromRangeStart', 'moveFromRangeEnd', 'moveToRangeStart', 'moveToRangeEnd'] as const;
/** Property changes outside paragraphs: accepted by removing the record of the old value. */
const PROPERTY_CHANGES: ReadonlySet<string> = new Set(['tblPrChange', 'tblPrExChange', 'trPrChange', 'tcPrChange', 'sectPrChange', 'numberingChange']);

export type ChangeActivityCounts = ChangeActivityResult;

/** Every element with a `w:author` below `root`, comments themselves left out. */
const authored = (root: Node): Element[] => {
  const out: Element[] = [];
  const walk = (node: Node): void => {
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (!isElement(c)) continue;
      if (isW(c) && c.localName !== 'comment' && wAttr(c, 'author') !== null) out.push(c);
      walk(c);
    }
  };
  walk(root);
  return out;
};

const sign = (el: Element, label: string): void => {
  setWAttr(el, 'author', label);
  for (let i = el.attributes.length - 1; i >= 0; i--) {
    const attr = el.attributes.item(i);
    if (attr && (attr.localName === 'date' || attr.localName === 'dateUtc' || attr.name === 'w:date')) el.removeAttributeNode(attr);
  }
};

const rowMark = (tr: Element): Element | null => {
  const trPr = firstChild(tr, 'trPr');
  if (!trPr) return null;
  return firstChild(trPr, 'ins') ?? firstChild(trPr, 'del') ?? firstChild(trPr, 'moveTo') ?? firstChild(trPr, 'moveFrom');
};

const renamed = (el: Element, local: string): Element => {
  const next = createW(docOf(el), local);
  for (let i = 0; i < el.attributes.length; i++) {
    const attr = el.attributes.item(i);
    if (attr) next.setAttributeNS(attr.namespaceURI, attr.name, attr.value);
  }
  while (el.firstChild) next.appendChild(el.firstChild);
  el.parentNode?.replaceChild(next, el);
  return next;
};

const movesToPlainChanges = (root: Element): void => {
  for (const el of descendants(root, 'moveFrom')) {
    const del = renamed(el, 'del');
    if (!isPropertyMarker(del)) for (const run of descendants(del, 'r')) toDeletedRunContent(run);
  }
  for (const el of descendants(root, 'moveTo')) renamed(el, 'ins');
  for (const marker of RANGE_MARKERS) for (const el of descendants(root, marker)) removeNode(el);
};

/** True when `el` is in the fallback copy of a drawing that `p` itself holds. */
const inFallbackOf = (el: Element, p: Element): boolean => {
  let inside = false;
  for (let up: Node | null = el.parentNode; up && up !== p; up = up.parentNode) {
    if (!isElement(up)) return false;
    if (up.namespaceURI === NS.mc && up.localName === 'Fallback') inside = true;
    else if (inside && isW(up, 'p')) return false;
  }
  return inside;
};

/** The paragraph a comment for `p` can be anchored on: itself, or the one holding its text box. */
const anchorOf = (p: Element): Element => {
  let anchor = p;
  for (let box = ancestor(anchor, 'txbxContent'); box; box = ancestor(anchor, 'txbxContent')) {
    const outer = ancestor(box, 'p');
    if (!outer) break;
    anchor = outer;
  }
  return anchor;
};

const attached = (node: Node, root: Node): boolean => {
  for (let up: Node | null = node; up; up = up.parentNode) if (up === root) return true;
  return false;
};

/** The paragraph's children that hold a revision mark (not its properties). */
const changedChildren = (p: Element): Element[] =>
  childElements(p).filter((c) => !isW(c, 'pPr') && (wAttr(c, 'author') !== null || authored(c).length > 0));

// ------------------------------------------------------------------ comments

class Comments {
  count = 0;
  private readonly pkg: DocxPackage;
  private root: Element | null = null;
  private part = '';
  private nextId = 0;

  constructor(pkg: DocxPackage) {
    this.pkg = pkg;
  }

  private open(): Element {
    if (this.root) return this.root;
    const [existing] = this.pkg.relatedParts(this.pkg.mainPart, NOTE_KINDS.comment.rel);
    if (existing) {
      this.part = existing;
      for (const id of notesById(this.pkg.xml(existing), 'comment').keys()) this.nextId = Math.max(this.nextId, Number(id) + 1 || 0);
    } else {
      const { ns, prefix } = wNamespaceOf(this.pkg.xml(this.pkg.mainPart));
      const name = prefix ? `${prefix}:comments` : 'comments';
      this.part = this.pkg.freePartName(NOTE_KINDS.comment.defaultPart);
      this.pkg.putXml(this.part, parseXml(`<${name} xmlns${prefix ? `:${prefix}` : ''}="${ns}"/>`, this.part));
      this.pkg.declareContentType(this.part, COMMENTS_TYPE);
      this.pkg.addRelationship(this.pkg.mainPart, COMMENTS_REL, relativeTarget(this.pkg.mainPart, this.part), false);
    }
    const root = this.pkg.xml(this.part).documentElement;
    if (!root) throw new AppError('E-DOC-001', `${this.part} has no root element`);
    this.root = root;
    return root;
  }

  /** One comment over the changed words of `first`..`last`. */
  add(label: string, first: Element, last: Element): void {
    const root = this.open();
    const id = String(this.nextId++);
    const doc = docOf(root);
    const comment = createW(doc, 'comment');
    setWAttr(comment, 'id', id);
    setWAttr(comment, 'author', label);
    const p = createW(doc, 'p');
    const r = createW(doc, 'r');
    const t = createW(doc, 't');
    t.appendChild(doc.createTextNode(label));
    r.appendChild(t);
    p.appendChild(r);
    comment.appendChild(p);
    root.appendChild(comment);
    this.pkg.touch(this.part);

    const main = docOf(first);
    const start = createW(main, 'commentRangeStart');
    setWAttr(start, 'id', id);
    const startAt = changedChildren(first)[0] ?? null;
    const pPr = firstChild(first, 'pPr');
    first.insertBefore(start, startAt ?? (pPr ? pPr.nextSibling : first.firstChild));
    const end = createW(main, 'commentRangeEnd');
    setWAttr(end, 'id', id);
    const endAfter = changedChildren(last).at(-1);
    if (endAfter) insertAfter(end, endAfter);
    else last.appendChild(end);
    const run = createW(main, 'r');
    const reference = createW(main, 'commentReference');
    setWAttr(reference, 'id', id);
    run.appendChild(reference);
    insertAfter(run, end);
    this.count++;
  }
}

// ------------------------------------------------------------------ the document

export const writeChangeActivity = async (bytes: Uint8Array, labels: ReadonlyMap<number, string | null>): Promise<{ bytes: Uint8Array; counts: ChangeActivityCounts }> => {
  const pkg = await loadDocx(bytes);
  const tracked = trackedParagraphsOf(pkg);
  const parts = [pkg.mainPart, ...['header', 'footer', 'footnotes', 'endnotes', 'comments'].flatMap((rel) => pkg.relatedParts(pkg.mainPart, rel))];
  const roots = parts.map((part) => pkg.xml(part).documentElement).filter((r): r is Element => r !== null);
  const labelOf = new Map<Element, string | null>();
  for (const { item, paragraph } of tracked) {
    const label = labels.get(item.seq);
    if (label === undefined) throw new AppError('E-DOC-006', `change ${item.seq} has no label`);
    labelOf.set(paragraph, label);
  }
  const accepted = [...labelOf.values()].filter((l) => l === null).length;
  if (accepted) for (const root of roots) movesToPlainChanges(root);

  // 1. Rows inserted or deleted as a whole.
  for (const root of roots) {
    for (const tr of descendants(root, 'tr')) {
      const mark = rowMark(tr);
      if (!mark) continue;
      const inside = descendants(tr, 'p').filter((p) => labelOf.has(p));
      const label = inside.map((p) => labelOf.get(p)).find((l): l is string => typeof l === 'string');
      if (label) {
        for (const p of inside) if (labelOf.get(p) === null) labelOf.set(p, label);
        sign(mark, label);
      } else if (isW(mark, 'del')) {
        const table = ancestor(tr, 'tbl');
        removeNode(tr);
        if (table && !descendants(table, 'tr').length) removeNode(table);
      } else removeNode(mark);
    }
  }

  // 2. Changed paragraphs: sign the labelled ones, accept the others.
  const inParagraph = (el: Element): Element | null => ancestor(el, 'p');
  for (const [p, label] of labelOf) {
    if (label !== null) for (const el of authored(p)) if (inParagraph(el) === p || inFallbackOf(el, p)) sign(el, label);
  }
  for (const [p, label] of labelOf) {
    if (label !== null || !roots.some((root) => attached(p, root))) continue;
    // A paragraph holding a text box with labelled changes keeps its marks, under that label.
    const nested = descendants(p, 'p').map((q) => labelOf.get(q)).find((l): l is string => typeof l === 'string');
    if (nested) {
      labelOf.set(p, nested);
      for (const el of authored(p)) if (inParagraph(el) === p || inFallbackOf(el, p)) sign(el, nested);
    } else acceptAllRevisions(p);
  }

  // 3. Property changes outside paragraphs.
  const firstLabelIn = (scope: Element | null): string | null =>
    (scope ? descendants(scope, 'p').map((p) => labelOf.get(p)).find((l): l is string => typeof l === 'string') ?? null : null);
  for (const root of roots) {
    for (const el of authored(root)) {
      const local = el.localName ?? '';
      const owner = inParagraph(el);
      if (!PROPERTY_CHANGES.has(local) && !local.startsWith('cell')) continue;
      if (owner && typeof labelOf.get(owner) === 'string') continue;
      const label = firstLabelIn(ancestor(el, 'tr')) ?? firstLabelIn(ancestor(el, 'tbl'));
      if (label) sign(el, label);
      else if (PROPERTY_CHANGES.has(local) || local !== 'cellDel') removeNode(el);
      else removeNode(ancestor(el, 'tc') ?? el);
    }
  }

  // 4. Comments, in document order.
  const body = bodyOf(pkg);
  const anchors = new Map<Element, readonly string[]>();
  for (const [p, label] of labelOf) {
    if (label === null || !attached(p, body)) continue;
    const anchor = anchorOf(p);
    anchors.set(anchor, [...new Set([...(anchors.get(anchor) ?? []), ...label.split(LABEL_SEPARATOR)])]);
  }
  const comments = new Comments(pkg);
  const groups: { readonly label: string; readonly first: Element; last: Element }[] = [];
  let neighbour = false;
  for (const p of descendants(body, 'p')) {
    if (ancestor(p, 'txbxContent')) continue;
    const label = anchors.get(p)?.join(LABEL_SEPARATOR);
    const open = groups.at(-1);
    if (label && neighbour && open?.label === label) open.last = p;
    else if (label) groups.push({ label, first: p, last: p });
    neighbour = label !== undefined;
  }
  for (const g of groups) comments.add(g.label, g.first, g.last);

  for (const part of parts) pkg.touch(part);
  return { bytes: await pkg.save(), counts: { comments: comments.count, marked: labelOf.size - accepted, accepted } };
};

/** The writer port: a redline file on disk -> a labelled file on disk. */
export class DocxChangeActivityWriter implements ChangeActivityWriter {
  async write(redlinePath: string, outPath: string, labels: ReadonlyMap<number, string | null>): Promise<ChangeActivityResult> {
    return log.span('change_activity', { labels: labels.size }, async (sp) => {
      try {
        const result = await writeChangeActivity(new Uint8Array(await readFile(redlinePath)), labels);
        await writeFile(outPath, result.bytes);
        sp.note({ ...result.counts, outBytes: result.bytes.length });
        return result.counts;
      } catch (error) {
        if (error instanceof AppError) throw error;
        throw new AppError('E-DOC-006', error instanceof Error ? `${error.name}: ${error.message}` : String(error), {}, { cause: error });
      }
    });
  }
}
