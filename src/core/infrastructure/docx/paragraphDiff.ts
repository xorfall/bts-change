/**
 * Word-level comparison of one paragraph pair, written into the HEAD paragraph as tracked
 * changes.
 *
 * How it works:
 *
 * 1. Both paragraphs are flattened into "units" (`linearize`): every character of every
 *    `w:t` is one unit; every other run child (`w:tab`, `w:br`, `w:drawing`, `w:fldChar`,
 *    `w:instrText`, `w:footnoteReference`, `w:sym`, `w:object`...) and every paragraph-level
 *    object (math, `m:oMath`) is one atomic "token" unit. A token's identity is its canonical
 *    XML (`canonicalKey`): ids that differ between versions without meaning anything
 *    (`w:rsid*`, `w14:paraId`, picture ids) are left out, relationship ids are replaced by what
 *    they point at (an image's bytes), note references compare equal whatever their number.
 * 2. Each token is written into the diff text as a private-use character (U+E000..U+F8FF)
 *    not present in either text, the same character for equal tokens, so `diffWordsWithSpace`
 *    keeps it as one word. The diff gives, per head unit, "equal" or "insert", and the base
 *    ranges deleted before a head position.
 * 3. The head paragraph's runs are rebuilt in place: each run is split where the edit
 *    operation changes; every piece is a shallow copy of the head run with a copy of its
 *    `w:rPr`, so equal and inserted text keep the HEAD formatting; inserted pieces are wrapped
 *    in `w:ins`. Equal text whose base run had other run properties gets `w:rPrChange` with
 *    the base properties. Deleted text is rebuilt from the BASE runs at that offset (their
 *    `w:rPr`), text as `w:delText`, wrapped in one `w:del`, and imported into the head
 *    package (`NodeImporter`). Hyperlinks, fields, content controls and bookmarks of the head
 *    paragraph stay where they were because only runs are replaced.
 * 4. Different paragraph properties (`w:pPr`, without the mark's `w:rPr` and `w:sectPr`) give
 *    `w:pPrChange` with the base properties.
 *
 * `w:lastRenderedPageBreak` (a layout cache Word rewrites) is dropped from rebuilt runs.
 */

import { diffChars, diffWordsWithSpace } from 'diff';
import type { Document, Element, Node } from '@xmldom/xmldom';
import {
  childElements,
  createW,
  docOf,
  firstChild,
  insertAfter,
  isElement,
  isRelAttributeNamespace,
  isW,
  walkParagraph,
  NS,
  TEXT_NODE,
  type DocxPackage,
} from './ooxml.ts';
import { noteKindOfReference, type NodeImporter, type NoteKind } from './importer.ts';
import { toDeletedRunContent, type RevisionMarker } from './revisions.ts';
import { createHash } from 'node:crypto';

// ------------------------------------------------------------------ canonical keys

/** Attributes that differ between saves without changing what the document says. */
const VOLATILE_ATTRIBUTES: ReadonlySet<string> = new Set([
  'rsidR', 'rsidRPr', 'rsidRDefault', 'rsidP', 'rsidDel', 'rsidSect', 'rsidTr',
  'paraId', 'textId', 'anchorId', 'editId',
]);

/** One side (base or head) of one part: resolves relationship ids to what they point at. */
export class PartSide {
  readonly pkg: DocxPackage;
  readonly part: string;
  private readonly relKeys = new Map<string, string>();

  constructor(pkg: DocxPackage, part: string) {
    this.pkg = pkg;
    this.part = part;
  }

  /** "type:sha256-of-target" for an internal relationship, "type:url" for an external one. */
  relKey(relId: string): string {
    const cached = this.relKeys.get(relId);
    if (cached !== undefined) return cached;
    const rel = this.pkg.relationships(this.part).find((r) => r.id === relId);
    let key = `missing:${relId}`;
    if (rel) {
      const type = rel.type.slice(rel.type.lastIndexOf('/') + 1);
      if (rel.external) key = `${type}:${rel.target}`;
      else {
        const target = this.pkg.targetOf(this.part, relId);
        const bytes = target ? this.pkg.bytes(target) : null;
        key = `${type}:${bytes ? createHash('sha256').update(bytes).digest('hex') : rel.target}`;
      }
    }
    this.relKeys.set(relId, key);
    return key;
  }
}

/** Canonical text of an element for equality (see the module comment). */
export const canonicalKey = (node: Node, side: PartSide): string => {
  if (node.nodeType === TEXT_NODE) return (node.nodeValue ?? '').replace(/[<>&]/g, (c) => `&#${c.charCodeAt(0)};`);
  if (!isElement(node)) return '';
  const el = node;
  const ignoreIds = noteKindOfReference(el) !== null;
  const drawingProps = (el.namespaceURI === NS.wp && el.localName === 'docPr') || el.localName === 'cNvPr';
  const attrs: string[] = [];
  for (let i = 0; i < el.attributes.length; i++) {
    const attr = el.attributes.item(i);
    if (!attr) continue;
    const local = attr.localName ?? attr.name;
    if (attr.prefix === 'xmlns' || attr.name === 'xmlns') continue;
    if (VOLATILE_ATTRIBUTES.has(local)) continue;
    if (attr.namespaceURI === NS.w14) continue;
    if (ignoreIds && local === 'id') continue;
    if (drawingProps && (local === 'id' || local === 'name')) continue;
    const value = isRelAttributeNamespace(attr.namespaceURI) ? side.relKey(attr.value) : attr.value;
    attrs.push(`${attr.namespaceURI ?? ''}:${local}=${value}`);
  }
  attrs.sort();
  let out = `<${el.namespaceURI ?? ''}:${el.localName}${attrs.length ? ` ${attrs.join(' ')}` : ''}>`;
  for (let c = el.firstChild; c; c = c.nextSibling) out += canonicalKey(c, side);
  return `${out}</>`;
};

/** Canonical run properties (without an earlier `w:rPrChange`). */
export const runPropertiesKey = (run: Element, side: PartSide): string => {
  if (!isW(run, 'r')) return '';
  const rPr = firstChild(run, 'rPr');
  if (!rPr) return '';
  return childElements(rPr).filter((c) => !isW(c, 'rPrChange')).map((c) => canonicalKey(c, side)).join('');
};

/** Canonical paragraph properties (without the mark's run properties, section properties and
 * an earlier `w:pPrChange`). */
export const paragraphPropertiesKey = (p: Element, side: PartSide): string => {
  const pPr = firstChild(p, 'pPr');
  if (!pPr) return '';
  return childElements(pPr)
    .filter((c) => !isW(c, 'rPr') && !isW(c, 'sectPr') && !isW(c, 'pPrChange'))
    .map((c) => canonicalKey(c, side))
    .join('');
};

// ------------------------------------------------------------------ units

export interface Unit {
  /** One UTF-16 code unit of `w:t` text, or null for a token. */
  readonly char: string | null;
  /** The char itself, or the token's canonical key. */
  readonly key: string;
  /** The `w:t` element (chars) or the token element. */
  readonly node: Element;
  /** The run holding it; for paragraph-level objects the object itself. */
  readonly holder: Element;
}

export interface Linear {
  readonly units: readonly Unit[];
  /** Text with "￼" for each token: for similarity. */
  readonly plain: string;
  /** Text with token keys: for exact block keys. */
  readonly exact: string;
}

export const OBJECT_MARK = '￼';

/** Flattens a paragraph's own content into units (see the module comment). */
export const linearize = (p: Element, side: PartSide): Linear => {
  const units: Unit[] = [];
  walkParagraph(p, (leaf) => {
    if (isW(leaf.node, 't')) {
      const text = leaf.node.textContent ?? '';
      for (let i = 0; i < text.length; i++) units.push({ char: text.charAt(i), key: text.charAt(i), node: leaf.node, holder: leaf.holder });
      return;
    }
    if (isW(leaf.node, 'delText')) return;
    units.push({ char: null, key: canonicalKey(leaf.node, side), node: leaf.node, holder: leaf.holder });
  });
  let plain = '';
  let exact = '';
  for (const u of units) {
    plain += u.char ?? OBJECT_MARK;
    exact += u.char ?? `\u0000${u.key}\u0000`;
  }
  return { units, plain, exact };
};

/** Everything that decides whether two paragraphs look the same: properties, text, tokens,
 * and the run properties of every unit. */
export const paragraphSignature = (p: Element, linear: Linear, side: PartSide): string => {
  const rPrKeys = new Map<Element, string>();
  const keyOf = (holder: Element): string => {
    let key = rPrKeys.get(holder);
    if (key === undefined) {
      key = runPropertiesKey(holder, side);
      rPrKeys.set(holder, key);
    }
    return key;
  };
  let out = `${paragraphPropertiesKey(p, side)}\u0001`;
  for (const u of linear.units) out += `${keyOf(u.holder)}\u0002${u.key}\u0003`;
  return out;
};

// ------------------------------------------------------------------ similarity

/** Paragraph pairs at or above this similarity are compared word by word. */
export const SIMILARITY_THRESHOLD = 0.5;

const histogramCommon = (a: string, b: string): number => {
  const counts = new Map<string, number>();
  for (const ch of a) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let common = 0;
  for (const ch of b) {
    const n = counts.get(ch) ?? 0;
    if (n > 0) {
      common += ch.length;
      counts.set(ch, n - 1);
    }
  }
  return common;
};

/** 2 * common characters / total characters (1 for two empty texts). Values below the
 * threshold may be reported as 0 (the exact figure is not computed when it cannot pass). */
export const similarity = (a: string, b: string): number => {
  if (a === b) return 1;
  const total = a.length + b.length;
  if (a.length === 0 || b.length === 0) return 0;
  if ((2 * Math.min(a.length, b.length)) / total < SIMILARITY_THRESHOLD) return 0;
  if ((2 * histogramCommon(a, b)) / total < SIMILARITY_THRESHOLD) return 0;
  // An edit script longer than total/2 cannot reach the threshold: let jsdiff stop early.
  const diff = diffChars(a, b, { maxEditLength: Math.ceil(total * (1 - SIMILARITY_THRESHOLD)) });
  if (!diff) return 0;
  let common = 0;
  for (const part of diff) if (!part.added && !part.removed) common += part.value.length;
  return (2 * common) / total;
};

interface Part {
  readonly value: string;
  readonly added: boolean;
  readonly removed: boolean;
}

const wordDiff = (a: string, b: string): Part[] => diffWordsWithSpace(a, b);

// ------------------------------------------------------------------ rebuilding

export interface ParagraphContext {
  readonly marker: RevisionMarker;
  readonly importer: NodeImporter;
  readonly baseSide: PartSide;
  readonly headSide: PartSide;
  /** Cached `linearize`. */
  linear(p: Element, side: 'base' | 'head'): Linear;
  /** A note reference of the base is the same note as one of the head. */
  onNotePair(kind: NoteKind, baseId: string, headId: string): void;
  /** A note reference in inserted head content: its note is new too. */
  onInsertedNote(kind: NoteKind, headId: string): void;
}

const PUA_START = 0xe000;
const PUA_END = 0xf8ff;

/** Assigns each distinct token key a private-use character absent from both texts. */
const placeholderTable = (base: Linear, head: Linear): Map<string, string> | null => {
  const used = new Set<string>();
  for (const u of base.units) if (u.char) used.add(u.char);
  for (const u of head.units) if (u.char) used.add(u.char);
  const table = new Map<string, string>();
  let code = PUA_START;
  for (const u of [...base.units, ...head.units]) {
    if (u.char !== null || table.has(u.key)) continue;
    while (code <= PUA_END && used.has(String.fromCharCode(code))) code++;
    if (code > PUA_END) return null;
    table.set(u.key, String.fromCharCode(code));
    code++;
  }
  return table;
};

interface HeadOp {
  readonly op: 'equal' | 'insert';
  /** For equal units: the base unit index. */
  readonly base: number;
}

interface EditScript {
  readonly headOps: HeadOp[];
  /** Head index -> base unit ranges deleted just before that head unit. */
  readonly deletions: Map<number, [number, number][]>;
}

const wholeReplacement = (base: Linear, head: Linear): EditScript => ({
  headOps: head.units.map(() => ({ op: 'insert', base: -1 })),
  deletions: base.units.length > 0 ? new Map([[0, [[0, base.units.length]]]]) : new Map(),
});

const editScript = (base: Linear, head: Linear): EditScript => {
  const table = placeholderTable(base, head);
  if (!table) return wholeReplacement(base, head);
  const text = (l: Linear): string => l.units.map((u) => u.char ?? table.get(u.key) ?? OBJECT_MARK).join('');
  const baseText = text(base);
  const headText = text(head);
  const parts = wordDiff(baseText, headText);
  const headOps: HeadOp[] = [];
  const deletions = new Map<number, [number, number][]>();
  let bi = 0;
  let hi = 0;
  for (const part of parts) {
    const len = part.value.length;
    if (part.added) {
      for (let k = 0; k < len; k++) headOps.push({ op: 'insert', base: -1 });
      hi += len;
    } else if (part.removed) {
      const list = deletions.get(hi) ?? [];
      list.push([bi, bi + len]);
      deletions.set(hi, list);
      bi += len;
    } else {
      for (let k = 0; k < len; k++) headOps.push({ op: 'equal', base: bi + k });
      hi += len;
      bi += len;
    }
  }
  if (bi !== baseText.length || hi !== headText.length) throw new Error(`word diff does not cover the texts (${bi}/${baseText.length}, ${hi}/${headText.length})`);
  return { headOps, deletions };
};

const cloneRunShell = (run: Element): Element => {
  const shell = run.cloneNode(false) as Element;
  const rPr = firstChild(run, 'rPr');
  if (rPr) shell.appendChild(rPr.cloneNode(true));
  return shell;
};

const textElement = (doc: Document, local: 't' | 'delText', text: string): Element => {
  const el = createW(doc, local);
  el.setAttributeNS(NS.xml, 'xml:space', 'preserve');
  el.appendChild(doc.createTextNode(text));
  return el;
};

/** Appends units (consecutive chars become one text element) to a run. */
const appendUnits = (run: Element, units: readonly Unit[], local: 't' | 'delText', cloneTokens: boolean): void => {
  let pending = '';
  const flush = (): void => {
    if (pending) run.appendChild(textElement(docOf(run), local, pending));
    pending = '';
  };
  for (const u of units) {
    if (u.char !== null) {
      pending += u.char;
      continue;
    }
    flush();
    run.appendChild(cloneTokens ? (u.node.cloneNode(true) as Element) : u.node);
  }
  flush();
};

export interface PairOptions {
  /** Show the pair as all base text deleted and all head text inserted (no word diff). */
  readonly wholeReplace?: boolean;
}

/**
 * Compares a paragraph pair and writes the differences into `headP`. Returns true when the
 * paragraph got any revision.
 */
export const diffParagraphPair = (baseP: Element, headP: Element, ctx: ParagraphContext, options: PairOptions = {}): boolean => {
  const base = ctx.linear(baseP, 'base');
  const head = ctx.linear(headP, 'head');
  if (!options.wholeReplace && paragraphSignature(baseP, base, ctx.baseSide) === paragraphSignature(headP, head, ctx.headSide)) {
    pairNotesInOrder(base, head, ctx);
    return false;
  }
  const script = options.wholeReplace ? wholeReplacement(base, head) : editScript(base, head);
  rebuild(baseP, headP, base, head, script, ctx);
  return true;
};

const pairNotesInOrder = (base: Linear, head: Linear, ctx: ParagraphContext): void => {
  const refs = (l: Linear): Element[] => l.units.filter((u) => u.char === null && noteKindOfReference(u.node) !== null).map((u) => u.node);
  const b = refs(base);
  const h = refs(head);
  for (let i = 0; i < Math.min(b.length, h.length); i++) reportNotePair(b[i] as Element, h[i] as Element, ctx);
};

const reportNotePair = (baseRef: Element, headRef: Element, ctx: ParagraphContext): void => {
  const kind = noteKindOfReference(headRef);
  if (!kind || noteKindOfReference(baseRef) !== kind) return;
  const baseId = baseRef.getAttributeNS(baseRef.namespaceURI, 'id') ?? baseRef.getAttribute('w:id');
  const headId = headRef.getAttributeNS(headRef.namespaceURI, 'id') ?? headRef.getAttribute('w:id');
  if (baseId && headId) ctx.onNotePair(kind, baseId, headId);
};

const rebuild = (baseP: Element, headP: Element, base: Linear, head: Linear, script: EditScript, ctx: ParagraphContext): void => {
  const { marker } = ctx;
  if (paragraphPropertiesKey(baseP, ctx.baseSide) !== paragraphPropertiesKey(headP, ctx.headSide)) {
    marker.addParagraphPropertiesChange(headP, firstChild(baseP, 'pPr'));
  }

  const baseRPrKey = new Map<Element, string>();
  const rPrKeyOf = (holder: Element, side: PartSide): string => {
    let key = baseRPrKey.get(holder);
    if (key === undefined) {
      key = runPropertiesKey(holder, side);
      baseRPrKey.set(holder, key);
    }
    return key;
  };

  const deletionNodes = (at: number): Element[] => {
    const ranges = script.deletions.get(at);
    if (!ranges?.length) return [];
    const wrapper = marker.revision('del');
    for (const [from, to] of ranges) {
      let i = from;
      while (i < to) {
        const holder = base.units[i]?.holder as Element;
        let j = i;
        while (j < to && base.units[j]?.holder === holder) j++;
        const slice = base.units.slice(i, j);
        let piece: Element;
        if (isW(holder, 'r')) {
          piece = cloneRunShell(holder);
          appendUnits(piece, slice, 'delText', true);
          toDeletedRunContent(piece);
        } else {
          piece = holder.cloneNode(true) as Element;
        }
        wrapper.appendChild(ctx.importer.import(piece));
        i = j;
      }
    }
    return [wrapper];
  };

  // Group head units by holder, in order.
  const groups: { holder: Element; start: number; end: number }[] = [];
  head.units.forEach((u, index) => {
    const last = groups[groups.length - 1];
    if (last && last.holder === u.holder && last.end === index) last.end = index + 1;
    else groups.push({ holder: u.holder, start: index, end: index + 1 });
  });

  // Note references: equal ones are the same note on both sides, inserted ones are new notes.
  script.headOps.forEach((op, index) => {
    const hu = head.units[index];
    if (!hu || hu.char !== null) return;
    if (op.op === 'insert') {
      const kind = noteKindOfReference(hu.node);
      const id = kind ? (hu.node.getAttributeNS(hu.node.namespaceURI, 'id') ?? hu.node.getAttribute('w:id')) : null;
      if (kind && id) ctx.onInsertedNote(kind, id);
      return;
    }
    const bu = base.units[op.base];
    if (bu && bu.char === null) reportNotePair(bu.node, hu.node, ctx);
  });

  let lastPlaced: Node | null = null;
  for (const group of groups) {
    const { holder } = group;
    const parent = holder.parentNode;
    if (!parent) continue;
    const anchor = holder.nextSibling;
    parent.removeChild(holder);
    const out: Element[] = [];
    if (!isW(holder, 'r')) {
      // A paragraph-level object (math): one unit.
      out.push(...deletionNodes(group.start));
      const op = script.headOps[group.start]?.op ?? 'equal';
      if (op === 'insert') {
        const wrapper = marker.revision('ins');
        wrapper.appendChild(holder);
        out.push(wrapper);
      } else out.push(holder);
    } else {
      let i = group.start;
      while (i < group.end) {
        const first = script.headOps[i] as HeadOp;
        const baseHolderOf = (k: number): Element | undefined => {
          const op = script.headOps[k];
          return op && op.op === 'equal' ? base.units[op.base]?.holder : undefined;
        };
        let j = i + 1;
        while (
          j < group.end &&
          script.headOps[j]?.op === first.op &&
          !script.deletions.has(j) &&
          (first.op !== 'equal' || baseHolderOf(j) === baseHolderOf(i))
        ) j++;
        out.push(...deletionNodes(i));
        const piece = cloneRunShell(holder);
        appendUnits(piece, head.units.slice(i, j), 't', false);
        if (first.op === 'equal') {
          const baseHolder = baseHolderOf(i);
          if (baseHolder && rPrKeyOf(baseHolder, ctx.baseSide) !== runPropertiesKey(holder, ctx.headSide)) {
            marker.addRunPropertiesChange(piece, isW(baseHolder, 'r') ? firstChild(baseHolder, 'rPr') : null);
          }
          out.push(piece);
        } else {
          const wrapper = marker.revision('ins');
          wrapper.appendChild(piece);
          out.push(wrapper);
        }
        i = j;
      }
    }
    for (const node of out) parent.insertBefore(node, anchor);
    lastPlaced = out[out.length - 1] ?? lastPlaced;
  }

  const tail = deletionNodes(head.units.length);
  if (tail.length) {
    if (lastPlaced) {
      let ref: Node = lastPlaced;
      for (const node of tail) {
        insertAfter(node, ref);
        ref = node;
      }
    } else {
      for (const node of tail) headP.appendChild(node);
    }
  }
};
