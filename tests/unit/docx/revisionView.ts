/**
 * Test helper: what Word shows after "Accept All Changes" or "Reject All Changes", as the list
 * of paragraph texts of one part (body paragraphs, table cell paragraphs included, in document
 * order). Written independently of the engine so the round-trip tests check the engine
 * against a second implementation of the rules:
 *
 * - accept: `w:del`/`w:moveFrom` content goes, `w:ins`/`w:moveTo` content stays, rows with
 *   `w:trPr/w:del` go, a paragraph whose mark is deleted joins the next paragraph (an emptied
 *   one before a table goes; the last paragraph of a container stays);
 * - reject: the mirror image (`w:delText` is text again).
 */

import { DOMParser } from '@xmldom/xmldom';
import type { Element, Node } from '@xmldom/xmldom';
import { partText } from './docxBuilder.ts';

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

const isW = (node: Node | null, local: string): boolean =>
  !!node && node.nodeType === 1 && (node as Element).namespaceURI === W && (node as Element).localName === local;

const all = (root: Node, local: string): Element[] => {
  const out: Element[] = [];
  const walk = (node: Node): void => {
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (c.nodeType !== 1) continue;
      if (isW(c, local)) out.push(c as Element);
      walk(c);
    }
  };
  walk(root);
  return out;
};

const child = (el: Element, local: string): Element | null => {
  for (let c = el.firstChild; c; c = c.nextSibling) if (isW(c, local)) return c as Element;
  return null;
};

const isMarker = (el: Element): boolean => isW(el.parentNode, 'rPr') || isW(el.parentNode, 'trPr');

export type ViewMode = 'accept' | 'reject';

/** Applies accept-all or reject-all to the root (in place). */
export const applyView = (root: Element, mode: ViewMode): void => {
  const gone = mode === 'accept' ? ['del', 'moveFrom'] : ['ins', 'moveTo'];
  const kept = mode === 'accept' ? ['ins', 'moveTo'] : ['del', 'moveFrom'];
  for (const tr of all(root, 'tr')) {
    const trPr = child(tr, 'trPr');
    if (trPr && gone.some((g) => child(trPr, g))) tr.parentNode?.removeChild(tr);
  }
  for (const local of gone) for (const el of all(root, local)) if (!isMarker(el)) el.parentNode?.removeChild(el);
  for (const local of kept) {
    for (const el of all(root, local)) {
      if (isMarker(el)) continue;
      const parent = el.parentNode;
      if (!parent) continue;
      while (el.firstChild) parent.insertBefore(el.firstChild, el);
      parent.removeChild(el);
    }
  }
  for (const tbl of all(root, 'tbl')) if (all(tbl, 'tr').length === 0) tbl.parentNode?.removeChild(tbl);
  for (const p of all(root, 'p')) {
    const pPr = child(p, 'pPr');
    const rPr = pPr ? child(pPr, 'rPr') : null;
    if (!rPr || !gone.some((g) => child(rPr, g))) continue;
    let next = p.nextSibling;
    while (next && next.nodeType !== 1) next = next.nextSibling;
    if (!next || !isW(next, 'p')) {
      // No paragraph to join: an emptied paragraph before a table goes; the container's last
      // paragraph always stays.
      if (next && shownText(p) === '' && all(p, 'drawing').length === 0) p.parentNode?.removeChild(p);
      continue;
    }
    const nextEl = next as Element;
    const nextPPr = child(nextEl, 'pPr');
    const at = nextPPr ? nextPPr.nextSibling : nextEl.firstChild;
    for (let c = p.firstChild; c; ) {
      const following = c.nextSibling;
      if (!isW(c, 'pPr')) nextEl.insertBefore(c, at);
      c = following;
    }
    p.parentNode?.removeChild(p);
  }
};

/** Text of a paragraph as the view shows it (text boxes excluded). */
export const shownText = (p: Element): string => {
  let out = '';
  const walk = (node: Node): void => {
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (c.nodeType !== 1) continue;
      const el = c as Element;
      if (isW(el, 'txbxContent') || isW(el, 'pPr')) continue;
      if (isW(el, 't') || isW(el, 'delText')) out += el.textContent ?? '';
      else if (isW(el, 'tab')) out += '\t';
      else if (isW(el, 'br') || isW(el, 'cr')) out += '\n';
      else walk(el);
    }
  };
  walk(p);
  return out;
};

/** Paragraph texts of `part` after accepting or rejecting every change. */
export const viewTexts = async (bytes: Uint8Array, mode: ViewMode, part = 'word/document.xml'): Promise<string[]> => {
  const doc = new DOMParser().parseFromString(await partText(bytes, part), 'application/xml');
  const root = doc.documentElement;
  if (!root) throw new Error('no root');
  applyView(root, mode);
  const inTextBox = (p: Element): boolean => {
    for (let up = p.parentNode; up; up = up.parentNode) if (isW(up, 'txbxContent')) return true;
    return false;
  };
  return all(root, 'p').filter((p) => !inTextBox(p)).map(shownText);
};
