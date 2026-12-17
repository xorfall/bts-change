/**
 * OOXML (Office Open XML) basics for Word documents: the package, its XML parts, text and
 * headings. Every other module of the docx engine builds on this one.
 *
 * Concepts a maintainer needs:
 *
 * - A .docx is a ZIP "package" of "parts". `[Content_Types].xml` names the content type of
 *   every part; `_rels/.rels` points at the main document part (normally `word/document.xml`);
 *   each part may have a relationships part beside it (`word/_rels/document.xml.rels`) that
 *   maps relationship ids (`r:id="rId5"`) to other parts (headers, footers, footnotes,
 *   comments, images) or to external addresses (hyperlinks).
 * - WordprocessingML lives in the namespace `NS.w` (prefix `w:`). The body (`w:body`) holds
 *   block-level content in document order: paragraphs (`w:p`), tables (`w:tbl`, rows `w:tr`,
 *   cells `w:tc`) and block content controls (`w:sdt` with `w:sdtContent`). The body ends with
 *   the final section properties (`w:sectPr`).
 * - A paragraph holds runs (`w:r`), each with optional run properties (`w:rPr`: bold `w:b`,
 *   italic `w:i`, style...) and run content: text (`w:t`), tabs (`w:tab`), breaks (`w:br`,
 *   `w:cr`), non-breaking hyphens (`w:noBreakHyphen`), symbols (`w:sym`), pictures
 *   (`w:drawing`, `w:pict`), field characters (`w:fldChar`, `w:instrText`) and note references
 *   (`w:footnoteReference`). Runs may sit inside wrappers: hyperlinks (`w:hyperlink`), simple
 *   fields (`w:fldSimple`), run content controls (`w:sdt`), smart tags and custom XML.
 * - Paragraph properties (`w:pPr`) carry the style (`w:pStyle`), the outline level
 *   (`w:outlineLvl`, 0 = heading 1) and the paragraph mark's own run properties (`w:pPr/w:rPr`).
 * - Tracked changes (revisions): `w:ins` wraps inserted runs, `w:del` wraps deleted runs whose
 *   text is stored as `w:delText` (and field codes as `w:delInstrText`), `w:moveFrom` /
 *   `w:moveTo` wrap moved text. A paragraph mark inserted or deleted is an empty `w:ins` /
 *   `w:del` inside `w:pPr/w:rPr`. A table row inserted or deleted is `w:ins` / `w:del` inside
 *   `w:trPr`. Formatting changes keep the old properties in `w:rPrChange` (inside `w:rPr`) and
 *   `w:pPrChange` (inside `w:pPr`). Every revision element carries `w:id` (unique number),
 *   `w:author` and `w:date` (ISO 8601, UTC).
 *
 * Safety: packages come from repositories, so `loadDocx` limits the total uncompressed size
 * (zip bombs) and refuses XML with a DOCTYPE (entity expansion). Parts we never parse keep
 * their bytes exactly.
 */

import JSZip from 'jszip';
import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import type { Document, Element, Node } from '@xmldom/xmldom';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { AppError } from '../../errors.ts';

// ------------------------------------------------------------------ namespaces

export const NS = {
  w: 'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  /** ISO 29500 Strict uses other namespace names; we read them too. */
  wStrict: 'http://purl.oclc.org/ooxml/wordprocessingml/main',
  r: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  rStrict: 'http://purl.oclc.org/ooxml/officeDocument/relationships',
  rels: 'http://schemas.openxmlformats.org/package/2006/relationships',
  contentTypes: 'http://schemas.openxmlformats.org/package/2006/content-types',
  wp: 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing',
  a: 'http://schemas.openxmlformats.org/drawingml/2006/main',
  pic: 'http://schemas.openxmlformats.org/drawingml/2006/picture',
  m: 'http://schemas.openxmlformats.org/officeDocument/2006/math',
  mc: 'http://schemas.openxmlformats.org/markup-compatibility/2006',
  v: 'urn:schemas-microsoft-com:vml',
  w14: 'http://schemas.microsoft.com/office/word/2010/wordml',
  xml: 'http://www.w3.org/XML/1998/namespace',
  xmlns: 'http://www.w3.org/2000/xmlns/',
} as const;

const W_NAMESPACES: ReadonlySet<string> = new Set([NS.w, NS.wStrict]);
const R_NAMESPACES: ReadonlySet<string> = new Set([NS.r, NS.rStrict]);

/** Relationship type suffixes (the part after the last "/"), the same in Transitional and Strict. */
export const REL = {
  officeDocument: 'officeDocument',
  header: 'header',
  footer: 'footer',
  footnotes: 'footnotes',
  endnotes: 'endnotes',
  comments: 'comments',
  styles: 'styles',
} as const;

export const ELEMENT_NODE = 1;
export const TEXT_NODE = 3;

// ------------------------------------------------------------------ limits

/** Sum of uncompressed part sizes a package may have. Real documents with many pictures stay
 * far below; a zip bomb does not. */
export const MAX_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;
/** Number of entries a package may have. */
export const MAX_ENTRIES = 20_000;

export interface LoadLimits {
  readonly maxUncompressedBytes?: number;
  readonly maxEntries?: number;
}

// ------------------------------------------------------------------ XML

const XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n';

/** Parses one part; throws E-DOC-001 for anything that is not well-formed XML. */
export const parseXml = (text: string, partName: string): Document => {
  if (/<!DOCTYPE/i.test(text)) throw new AppError('E-DOC-001', `${partName} declares a DOCTYPE, which Word documents never do`, { part: partName });
  const problems: string[] = [];
  let doc: Document;
  try {
    doc = new DOMParser({
      onError: (level, message) => {
        if (level !== 'warning') problems.push(String(message));
      },
    }).parseFromString(text, 'application/xml');
  } catch (error) {
    throw new AppError('E-DOC-001', `${partName} is not well-formed XML: ${error instanceof Error ? error.message : String(error)}`, { part: partName }, { cause: error });
  }
  if (problems.length > 0 || !doc.documentElement) {
    throw new AppError('E-DOC-001', `${partName} is not well-formed XML: ${problems[0] ?? 'no root element'}`, { part: partName });
  }
  return doc;
};

/** Serialises a part; adds the XML declaration Word writes when the source had none. */
export const serializeXml = (doc: Document): string => {
  const text = new XMLSerializer().serializeToString(doc);
  return text.startsWith('<?xml') ? text : XML_DECLARATION + text;
};

const decodeText = (bytes: Uint8Array): string => {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  return new TextDecoder('utf-8', { ignoreBOM: false }).decode(bytes);
};

// ------------------------------------------------------------------ element helpers

declare const W_BRAND: unique symbol;
/** An element known to be WordprocessingML. The brand only exists for the type checker: it
 * lets `isW` narrow in its true branch without making the false branch `never`. */
export type WElement = Element & { readonly [W_BRAND]: true };

/** True when `node` is a WordprocessingML element (optionally with that local name). */
export const isW = (node: Node | null | undefined, local?: string): node is WElement =>
  !!node && node.nodeType === ELEMENT_NODE && W_NAMESPACES.has((node as Element).namespaceURI ?? '') &&
  (local === undefined || (node as Element).localName === local);

export const isElement = (node: Node | null | undefined): node is Element => !!node && node.nodeType === ELEMENT_NODE;

export const isRelAttributeNamespace = (namespace: string | null): boolean => namespace !== null && R_NAMESPACES.has(namespace);

/** Element children, optionally only `w:<local>` ones. */
export const childElements = (parent: Node, local?: string): Element[] => {
  const out: Element[] = [];
  for (let child = parent.firstChild; child; child = child.nextSibling) {
    if (!isElement(child)) continue;
    if (local === undefined || isW(child, local)) out.push(child);
  }
  return out;
};

export const firstChild = (parent: Node, local: string): Element | null => {
  for (let child = parent.firstChild; child; child = child.nextSibling) if (isW(child, local)) return child;
  return null;
};

/** Every `w:<local>` element below `root` (document order, root excluded). */
export const descendants = (root: Node, local: string): Element[] => {
  const out: Element[] = [];
  const walk = (node: Node): void => {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (!isElement(child)) continue;
      if (isW(child, local)) out.push(child);
      walk(child);
    }
  };
  walk(root);
  return out;
};

/** Reads `w:<local>` (any WordprocessingML namespace, or the plain prefixed name as a fallback). */
export const wAttr = (el: Element, local: string): string | null => {
  for (const ns of W_NAMESPACES) {
    const value = el.getAttributeNS(ns, local);
    if (value !== null && value !== '') return value;
  }
  const plain = el.getAttribute(`w:${local}`);
  return plain === '' ? null : plain;
};

/** The namespace and prefix this document uses for WordprocessingML. */
export const wNamespaceOf = (doc: Document): { readonly ns: string; readonly prefix: string } => {
  const root = doc.documentElement;
  const ns = root && W_NAMESPACES.has(root.namespaceURI ?? '') ? (root.namespaceURI as string) : NS.w;
  const prefix = (root?.lookupPrefix(ns) as string | null) ?? 'w';
  return { ns, prefix };
};

/** Creates `w:<local>` in the document's WordprocessingML namespace. */
export const createW = (doc: Document, local: string): Element => {
  const { ns, prefix } = wNamespaceOf(doc);
  return doc.createElementNS(ns, prefix ? `${prefix}:${local}` : local);
};

/** The document a node belongs to. */
export const docOf = (node: Node): Document => {
  const doc = node.ownerDocument;
  if (!doc) throw new Error('node has no owner document');
  return doc;
};

export const setWAttr = (el: Element, local: string, value: string): void => {
  const doc = docOf(el);
  const { ns, prefix } = wNamespaceOf(doc);
  el.setAttributeNS(ns, prefix ? `${prefix}:${local}` : local, value);
};

/** Inserts `node` right after `ref` in ref's parent. */
export const insertAfter = (node: Node, ref: Node): void => {
  const parent = ref.parentNode;
  if (!parent) throw new Error('insertAfter: reference node has no parent');
  parent.insertBefore(node, ref.nextSibling);
};

export const removeNode = (node: Node): void => {
  node.parentNode?.removeChild(node);
};

/** Replaces `el` by its children (keeps their order). */
export const unwrap = (el: Element): void => {
  const parent = el.parentNode;
  if (!parent) return;
  while (el.firstChild) parent.insertBefore(el.firstChild, el);
  parent.removeChild(el);
};

/** The nearest ancestor `w:<local>` (not the node itself), stopping at `stop`. */
export const ancestor = (node: Node, local: string, stop?: Node): Element | null => {
  for (let up = node.parentNode; up && up !== stop; up = up.parentNode) if (isW(up, local)) return up;
  return null;
};

// ------------------------------------------------------------------ paragraph content walk

/** Wrappers whose children are paragraph content (runs), walked through transparently. */
const RUN_WRAPPERS: ReadonlySet<string> = new Set(['hyperlink', 'fldSimple', 'smartTag', 'customXml', 'dir', 'bdo', 'sdtContent']);
/** Revision wrappers. */
const INSERT_WRAPPERS: ReadonlySet<string> = new Set(['ins', 'moveTo']);
const DELETE_WRAPPERS: ReadonlySet<string> = new Set(['del', 'moveFrom']);
/** Zero-width markers inside a paragraph: never text, never content. */
export const PARAGRAPH_MARKERS: ReadonlySet<string> = new Set([
  'bookmarkStart', 'bookmarkEnd', 'commentRangeStart', 'commentRangeEnd', 'permStart', 'permEnd', 'proofErr',
  'moveFromRangeStart', 'moveFromRangeEnd', 'moveToRangeStart', 'moveToRangeEnd',
  'customXmlInsRangeStart', 'customXmlInsRangeEnd', 'customXmlDelRangeStart', 'customXmlDelRangeEnd',
  'customXmlMoveFromRangeStart', 'customXmlMoveFromRangeEnd', 'customXmlMoveToRangeStart', 'customXmlMoveToRangeEnd',
]);
/** Run children that hold no content of their own. */
export const RUN_IGNORABLE: ReadonlySet<string> = new Set(['rPr', 'lastRenderedPageBreak']);

export interface RevisionScope {
  /** Innermost `w:ins` / `w:moveTo` around the content, if any. */
  readonly inserted: Element | null;
  /** Innermost `w:del` / `w:moveFrom` around the content, if any. */
  readonly deleted: Element | null;
  /** True when the wrapper was a move (`w:moveFrom` / `w:moveTo`). */
  readonly moved: boolean;
}

const NO_REVISION: RevisionScope = { inserted: null, deleted: null, moved: false };

export interface ParagraphLeaf {
  /** A run child (`w:t`, `w:tab`, `w:drawing`...) or a paragraph-level object (`m:oMath`). */
  readonly node: Element;
  /** The `w:r` holding it; for paragraph-level objects the object itself. */
  readonly holder: Element;
  readonly revision: RevisionScope;
}

/**
 * Visits the paragraph's own content in document order: every run child except `w:rPr`, and
 * paragraph-level objects (math). Nested paragraphs (text boxes inside drawings) are not
 * visited: they are paragraphs of their own. `mc:Fallback` copies are skipped.
 */
export const walkParagraph = (p: Element, visit: (leaf: ParagraphLeaf) => void): void => {
  const walk = (parent: Node, revision: RevisionScope): void => {
    for (let child = parent.firstChild; child; child = child.nextSibling) {
      if (!isElement(child)) continue;
      const el = child;
      if (isW(el)) {
        const local = el.localName ?? '';
        if (local === 'pPr' || PARAGRAPH_MARKERS.has(local)) continue;
        if (local === 'r') {
          for (let rc = el.firstChild; rc; rc = rc.nextSibling) {
            if (!isElement(rc)) continue;
            if (isW(rc) && RUN_IGNORABLE.has(rc.localName ?? '')) continue;
            visit({ node: rc, holder: el, revision });
          }
          continue;
        }
        if (INSERT_WRAPPERS.has(local)) {
          walk(el, { inserted: el, deleted: revision.deleted, moved: revision.moved || local === 'moveTo' });
          continue;
        }
        if (DELETE_WRAPPERS.has(local)) {
          walk(el, { inserted: revision.inserted, deleted: el, moved: revision.moved || local === 'moveFrom' });
          continue;
        }
        if (local === 'sdt') {
          const content = firstChild(el, 'sdtContent');
          if (content) walk(content, revision);
          continue;
        }
        if (RUN_WRAPPERS.has(local)) {
          walk(el, revision);
          continue;
        }
        // Unknown WordprocessingML wrapper: look inside for runs.
        walk(el, revision);
        continue;
      }
      if (el.namespaceURI === NS.m) {
        visit({ node: el, holder: el, revision });
        continue;
      }
      if (el.namespaceURI === NS.mc) {
        if (el.localName === 'AlternateContent') {
          const choice = childElements(el).find((c) => c.namespaceURI === NS.mc && c.localName === 'Choice');
          if (choice) walk(choice, revision);
        }
        continue;
      }
      // Foreign wrapper (e.g. a newer Office namespace): look inside for runs.
      walk(el, revision);
    }
  };
  walk(p, NO_REVISION);
};

export interface TextOptions {
  /** Include deleted text (`w:delText`, content of `w:del` / `w:moveFrom`). Default false. */
  readonly deleted?: boolean;
  /** Include inserted text (content of `w:ins` / `w:moveTo`). Default true. */
  readonly inserted?: boolean;
}

/** Text of math: every `m:t` below the node. */
const mathText = (node: Element): string => {
  let out = '';
  const walk = (n: Node): void => {
    for (let c = n.firstChild; c; c = c.nextSibling) {
      if (!isElement(c)) continue;
      if (c.namespaceURI === NS.m && c.localName === 't') out += c.textContent ?? '';
      else walk(c);
    }
  };
  walk(node);
  return out;
};

/**
 * The text one leaf shows: `w:t` its text, `w:tab` "\t", `w:br`/`w:cr` "\n",
 * `w:noBreakHyphen` U+2011, `w:sym` its character, math its `m:t` text; everything else "".
 * `w:delText` only counts when `deleted` is asked.
 */
export const leafText = (node: Element, deleted: boolean): string => {
  if (node.namespaceURI === NS.m) return mathText(node);
  if (!isW(node)) return '';
  switch (node.localName) {
    case 't':
      return node.textContent ?? '';
    case 'delText':
      return deleted ? (node.textContent ?? '') : '';
    case 'tab':
    case 'ptab':
      return '\t';
    case 'br':
    case 'cr':
      return '\n';
    case 'noBreakHyphen':
      return '‑';
    case 'sym': {
      const code = Number.parseInt(wAttr(node, 'char') ?? '', 16);
      return Number.isFinite(code) && code > 0 ? String.fromCharCode(code) : '';
    }
    default:
      return '';
  }
};

/** The paragraph's text (own content only). */
export const paragraphText = (p: Element, options: TextOptions = {}): string => {
  const withDeleted = options.deleted ?? false;
  const withInserted = options.inserted ?? true;
  let out = '';
  walkParagraph(p, (leaf) => {
    if (leaf.revision.deleted && !withDeleted) return;
    if (leaf.revision.inserted && !withInserted) return;
    if (leaf.revision.inserted && leaf.revision.deleted) return;
    out += leafText(leaf.node, withDeleted);
  });
  return out;
};

// ------------------------------------------------------------------ blocks

/** Block-level elements of a container (body, cell, header, footnote, comment, sdtContent). */
export const BLOCK_NAMES: ReadonlySet<string> = new Set(['p', 'tbl', 'sdt', 'customXml', 'altChunk']);

/** The container's blocks in document order; markers and `w:sectPr` are not blocks. */
export const blocksOf = (container: Element): Element[] =>
  childElements(container).filter((el) => isW(el) && BLOCK_NAMES.has(el.localName ?? ''));

/** Rows of a table (rows inside row-level content controls included). */
export const rowsOf = (tbl: Element): Element[] => {
  const out: Element[] = [];
  const walk = (parent: Element): void => {
    for (const child of childElements(parent)) {
      if (isW(child, 'tr')) out.push(child);
      else if (isW(child, 'sdt')) {
        const content = firstChild(child, 'sdtContent');
        if (content) walk(content);
      } else if (isW(child, 'customXml')) walk(child);
    }
  };
  walk(tbl);
  return out;
};

/** Cells of a row (cells inside cell-level content controls included). */
export const cellsOf = (tr: Element): Element[] => {
  const out: Element[] = [];
  const walk = (parent: Element): void => {
    for (const child of childElements(parent)) {
      if (isW(child, 'tc')) out.push(child);
      else if (isW(child, 'sdt')) {
        const content = firstChild(child, 'sdtContent');
        if (content) walk(content);
      } else if (isW(child, 'customXml')) walk(child);
    }
  };
  walk(tr);
  return out;
};

/** Number of grid columns a table declares (`w:tblGrid/w:gridCol`), else its widest row. */
export const columnCountOf = (tbl: Element): number => {
  const grid = firstChild(tbl, 'tblGrid');
  if (grid) {
    const cols = childElements(grid, 'gridCol').length;
    if (cols > 0) return cols;
  }
  return Math.max(0, ...rowsOf(tbl).map((tr) => cellsOf(tr).length));
};

// ------------------------------------------------------------------ headings

const HEADING_NAME = /^heading\s*([1-9])$/i;
const HEADING_ID = /^heading([1-9])$/i;
const MAX_OUTLINE_LEVEL = 8;

/**
 * Tells which paragraphs are headings and at which level (1-9), from styles.xml:
 * a style's `w:outlineLvl` (inherited through `w:basedOn`), a style named "heading N" in any
 * case, or the built-in ids Heading1..Heading9. A paragraph's own `w:outlineLvl` wins
 * (value 9 means body text).
 */
export class HeadingResolver {
  private readonly levels = new Map<string, number | null>();
  private readonly styles = new Map<string, Element>();

  constructor(stylesDoc: Document | null) {
    if (!stylesDoc?.documentElement) return;
    for (const style of childElements(stylesDoc.documentElement, 'style')) {
      const id = wAttr(style, 'styleId');
      if (id) this.styles.set(id, style);
    }
  }

  private styleLevel(id: string, seen: Set<string>): number | null {
    if (this.levels.has(id)) return this.levels.get(id) ?? null;
    if (seen.has(id)) return null;
    seen.add(id);
    const style = this.styles.get(id);
    let level: number | null = null;
    if (style) {
      const pPr = firstChild(style, 'pPr');
      const outline = pPr ? firstChild(pPr, 'outlineLvl') : null;
      const outlineValue = outline ? Number.parseInt(wAttr(outline, 'val') ?? '', 10) : Number.NaN;
      const name = firstChild(style, 'name');
      const nameMatch = HEADING_NAME.exec((name && wAttr(name, 'val')) ?? '');
      if (Number.isInteger(outlineValue)) level = outlineValue >= 0 && outlineValue <= MAX_OUTLINE_LEVEL ? outlineValue + 1 : null;
      else if (nameMatch) level = Number(nameMatch[1]);
      else if (HEADING_ID.test(id)) level = Number(HEADING_ID.exec(id)?.[1]);
      else {
        const basedOn = firstChild(style, 'basedOn');
        const parent = basedOn ? wAttr(basedOn, 'val') : null;
        level = parent ? this.styleLevel(parent, seen) : null;
      }
    } else if (HEADING_ID.test(id)) {
      level = Number(HEADING_ID.exec(id)?.[1]);
    }
    this.levels.set(id, level);
    return level;
  }

  /** True when the paragraph is numbered by a list (its own w:numPr or its style's), as numbered
   * headings are ("5.1.2 Document Number" shows "5.1.2" but the text holds only the title). */
  numbered(p: Element): boolean {
    const pPr = firstChild(p, 'pPr');
    const own = pPr ? firstChild(pPr, 'numPr') : null;
    if (own) return wAttr(firstChild(own, 'numId') ?? own, 'val') !== '0';
    const styleRef = pPr ? firstChild(pPr, 'pStyle') : null;
    let id = styleRef ? wAttr(styleRef, 'val') : null;
    const seen = new Set<string>();
    while (id && !seen.has(id)) {
      seen.add(id);
      const style = this.styles.get(id);
      if (!style) return false;
      const stylePPr = firstChild(style, 'pPr');
      const numPr = stylePPr ? firstChild(stylePPr, 'numPr') : null;
      if (numPr) return wAttr(firstChild(numPr, 'numId') ?? numPr, 'val') !== '0';
      const basedOn = firstChild(style, 'basedOn');
      id = basedOn ? wAttr(basedOn, 'val') : null;
    }
    return false;
  }

  /** The style's display name ("caption", "Heading 1"), lower case; '' when none. */
  styleNameOf(p: Element): string {
    const pPr = firstChild(p, 'pPr');
    const styleRef = pPr ? firstChild(pPr, 'pStyle') : null;
    const id = styleRef ? wAttr(styleRef, 'val') : null;
    const style = id ? this.styles.get(id) : undefined;
    const name = style ? firstChild(style, 'name') : null;
    return ((name && wAttr(name, 'val')) ?? id ?? '').toLowerCase();
  }

  /** Heading level 1-9 of the paragraph, or null for body text. */
  levelOf(p: Element): number | null {
    const pPr = firstChild(p, 'pPr');
    if (!pPr) return null;
    const outline = firstChild(pPr, 'outlineLvl');
    if (outline) {
      const value = Number.parseInt(wAttr(outline, 'val') ?? '', 10);
      if (Number.isInteger(value)) return value >= 0 && value <= MAX_OUTLINE_LEVEL ? value + 1 : null;
    }
    const pStyle = firstChild(pPr, 'pStyle');
    const id = pStyle ? wAttr(pStyle, 'val') : null;
    return id ? this.styleLevel(id, new Set()) : null;
  }
}

/** Keeps the path of headings above the current paragraph ("Introduction > Scope"). */
export class HeadingPath {
  private readonly stack: { level: number; text: string }[] = [];

  /** The path above the current position. */
  get current(): string {
    return this.stack.map((h) => h.text).join(' > ');
  }

  push(level: number, text: string): void {
    const clean = text.replace(/\s+/g, ' ').trim();
    if (!clean) return;
    while (this.stack.length > 0 && (this.stack[this.stack.length - 1]?.level ?? 0) >= level) this.stack.pop();
    this.stack.push({ level, text: clean });
  }
}

// ------------------------------------------------------------------ relationships

export interface Relationship {
  readonly id: string;
  /** Full relationship type URI. */
  readonly type: string;
  readonly target: string;
  readonly external: boolean;
}

export const relTypeIs = (type: string, suffix: string): boolean => type.endsWith(`/${suffix}`);

/** `word/document.xml` -> `word/_rels/document.xml.rels`; "" (package root) -> `_rels/.rels`. */
export const relsPartOf = (partName: string): string => {
  if (partName === '') return '_rels/.rels';
  const dir = posix.dirname(partName);
  const base = posix.basename(partName);
  return dir === '.' ? `_rels/${base}.rels` : `${dir}/_rels/${base}.rels`;
};

/** Resolves a relationship target relative to its source part into a part name. */
export const resolveTarget = (sourcePart: string, target: string): string => {
  const clean = target.replace(/\\/g, '/');
  if (clean.startsWith('/')) return posix.normalize(clean).replace(/^\/+/, '');
  const dir = sourcePart === '' ? '' : posix.dirname(sourcePart);
  return posix.normalize(posix.join(dir === '.' ? '' : dir, clean)).replace(/^\/+/, '');
};

/** The target written in a relationships part for `targetPart`, relative to `sourcePart`. */
export const relativeTarget = (sourcePart: string, targetPart: string): string => {
  const dir = sourcePart === '' ? '' : posix.dirname(sourcePart);
  return posix.relative(dir === '.' ? '' : dir, targetPart) || posix.basename(targetPart);
};

// ------------------------------------------------------------------ package

interface StreamHelper {
  on(event: 'data', callback: (chunk: Uint8Array) => void): StreamHelper;
  on(event: 'end', callback: () => void): StreamHelper;
  on(event: 'error', callback: (error: Error) => void): StreamHelper;
  resume(): StreamHelper;
  pause(): StreamHelper;
}

const readEntry = (file: JSZip.JSZipObject, budget: { left: number }, limit: number): Promise<Uint8Array> =>
  new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let size = 0;
    let settled = false;
    const stream = (file as unknown as { internalStream(type: 'uint8array'): StreamHelper }).internalStream('uint8array');
    stream
      .on('data', (chunk) => {
        if (settled) return;
        size += chunk.length;
        budget.left -= chunk.length;
        if (budget.left < 0) {
          settled = true;
          stream.pause();
          reject(new AppError('E-DOC-001', `The package expands beyond ${limit} bytes (possible zip bomb)`, { entry: file.name }));
          return;
        }
        chunks.push(chunk);
      })
      .on('error', (error) => {
        if (settled) return;
        settled = true;
        reject(new AppError('E-DOC-001', `Entry ${file.name} cannot be read: ${error.message}`, { entry: file.name }, { cause: error }));
      })
      .on('end', () => {
        if (settled) return;
        settled = true;
        const out = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          out.set(chunk, offset);
          offset += chunk.length;
        }
        resolve(out);
      });
    stream.resume();
  });

/**
 * A loaded .docx: every part's bytes in the original order, XML parts parsed on demand.
 * Parts never asked for (or asked for but not changed) are written back unchanged.
 */
export class DocxPackage {
  private readonly entries: Map<string, Uint8Array>;
  private readonly parsed = new Map<string, Document>();
  private readonly dirty = new Set<string>();
  private readonly relCache = new Map<string, Relationship[]>();
  private digestIndex: Map<string, string> | null = null;
  /** The main document part, e.g. `word/document.xml`. */
  readonly mainPart: string;

  private constructor(entries: Map<string, Uint8Array>, mainPart: string) {
    this.entries = entries;
    this.mainPart = mainPart;
  }

  /** Loads and validates a package; throws E-DOC-001 when it is not a usable .docx. */
  static async load(bytes: Uint8Array, limits: LoadLimits = {}): Promise<DocxPackage> {
    const maxBytes = limits.maxUncompressedBytes ?? MAX_UNCOMPRESSED_BYTES;
    const maxEntries = limits.maxEntries ?? MAX_ENTRIES;
    let zip: JSZip;
    try {
      zip = await new JSZip().loadAsync(bytes, { checkCRC32: true });
    } catch (error) {
      throw new AppError('E-DOC-001', `Not a ZIP package: ${error instanceof Error ? error.message : String(error)}`, {}, { cause: error });
    }
    const files = Object.values(zip.files).filter((f) => !f.dir);
    if (files.length > maxEntries) throw new AppError('E-DOC-001', `The package has ${files.length} entries (more than ${maxEntries})`);
    const budget = { left: maxBytes };
    const entries = new Map<string, Uint8Array>();
    for (const file of files) entries.set(file.name.replace(/^\/+/, ''), await readEntry(file, budget, maxBytes));
    const pkg = new DocxPackage(entries, '');
    const main = pkg.findMainPart();
    if (!main || !entries.has(main)) throw new AppError('E-DOC-001', 'The package has no main document part (word/document.xml)');
    const result = new DocxPackage(entries, main);
    const root = result.xml(main).documentElement;
    if (!root || !isW(root, 'document') || !firstChild(root, 'body')) {
      throw new AppError('E-DOC-001', `${main} is not a WordprocessingML document`, { part: main });
    }
    return result;
  }

  private findMainPart(): string | null {
    if (this.entries.has('_rels/.rels')) {
      const rel = this.relationships('').find((r) => relTypeIs(r.type, REL.officeDocument) && !r.external);
      if (rel) return resolveTarget('', rel.target);
    }
    return this.entries.has('word/document.xml') ? 'word/document.xml' : null;
  }

  /** Part names in package order. */
  get partNames(): string[] {
    return [...this.entries.keys()];
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  bytes(name: string): Uint8Array | null {
    const doc = this.parsed.get(name);
    if (doc && this.dirty.has(name)) return new TextEncoder().encode(serializeXml(doc));
    return this.entries.get(name) ?? null;
  }

  /** The parsed XML of a part (cached; changes to it are saved when `touch` was called). */
  xml(name: string): Document {
    const cached = this.parsed.get(name);
    if (cached) return cached;
    const bytes = this.entries.get(name);
    if (!bytes) throw new AppError('E-DOC-001', `Part ${name} is missing`, { part: name });
    const doc = parseXml(decodeText(bytes), name);
    this.parsed.set(name, doc);
    return doc;
  }

  /** The parsed XML, or null when the part does not exist. */
  xmlIfExists(name: string): Document | null {
    return this.entries.has(name) || this.parsed.has(name) ? this.xml(name) : null;
  }

  /** Marks a parsed part as changed so `save` serialises it. */
  touch(name: string): void {
    if (!this.parsed.has(name)) throw new Error(`touch: part ${name} was not parsed`);
    this.dirty.add(name);
    this.relCache.delete(name);
    this.digestIndex = null;
  }

  /** Adds a new XML part (or replaces one) from a document. */
  putXml(name: string, doc: Document): void {
    if (!this.entries.has(name)) this.entries.set(name, new Uint8Array());
    this.parsed.set(name, doc);
    this.dirty.add(name);
    this.digestIndex = null;
  }

  /** Adds a new binary part (or replaces one). */
  putBytes(name: string, bytes: Uint8Array): void {
    this.entries.set(name, bytes);
    this.parsed.delete(name);
    this.dirty.delete(name);
    this.digestIndex = null;
  }

  /** Relationships of a part ("" for the package's own `_rels/.rels`). */
  relationships(partName: string): Relationship[] {
    const relsName = relsPartOf(partName);
    const cached = this.relCache.get(relsName);
    if (cached && !this.dirty.has(relsName)) return cached;
    const doc = this.xmlIfExists(relsName);
    const out: Relationship[] = [];
    if (doc?.documentElement) {
      for (let c = doc.documentElement.firstChild; c; c = c.nextSibling) {
        if (!isElement(c) || c.localName !== 'Relationship') continue;
        out.push({
          id: c.getAttribute('Id') ?? '',
          type: c.getAttribute('Type') ?? '',
          target: c.getAttribute('Target') ?? '',
          external: (c.getAttribute('TargetMode') ?? '').toLowerCase() === 'external',
        });
      }
    }
    this.relCache.set(relsName, out);
    return out;
  }

  /** Part names a part points at with relationships of this type suffix. */
  relatedParts(partName: string, typeSuffix: string): string[] {
    return this.relationships(partName)
      .filter((r) => !r.external && relTypeIs(r.type, typeSuffix))
      .map((r) => resolveTarget(partName, r.target))
      .filter((name) => this.entries.has(name));
  }

  /** The part a relationship id of `partName` points at (null when external or unknown). */
  targetOf(partName: string, relId: string): string | null {
    const rel = this.relationships(partName).find((r) => r.id === relId);
    if (!rel || rel.external) return null;
    return resolveTarget(partName, rel.target);
  }

  /** Adds a relationship and returns its new id. */
  addRelationship(partName: string, type: string, target: string, external: boolean): string {
    const relsName = relsPartOf(partName);
    let doc = this.xmlIfExists(relsName);
    if (!doc) {
      doc = parseXml(`${XML_DECLARATION}<Relationships xmlns="${NS.rels}"/>`, relsName);
      this.putXml(relsName, doc);
    }
    const used = new Set(this.relationships(partName).map((r) => r.id));
    let n = used.size + 1;
    while (used.has(`rId${n}`)) n++;
    const id = `rId${n}`;
    const el = doc.createElementNS(NS.rels, 'Relationship');
    el.setAttribute('Id', id);
    el.setAttribute('Type', type);
    el.setAttribute('Target', target);
    if (external) el.setAttribute('TargetMode', 'External');
    doc.documentElement?.appendChild(el);
    this.touch(relsName);
    return id;
  }

  /** The content type declared for a part (Override first, then Default by extension). */
  contentTypeOf(partName: string): string | null {
    const doc = this.xmlIfExists('[Content_Types].xml');
    const root = doc?.documentElement;
    if (!root) return null;
    const ext = posix.extname(partName).slice(1).toLowerCase();
    let byDefault: string | null = null;
    for (let c = root.firstChild; c; c = c.nextSibling) {
      if (!isElement(c)) continue;
      if (c.localName === 'Override' && (c.getAttribute('PartName') ?? '').replace(/^\/+/, '').toLowerCase() === partName.toLowerCase()) {
        return c.getAttribute('ContentType');
      }
      if (c.localName === 'Default' && (c.getAttribute('Extension') ?? '').toLowerCase() === ext) byDefault = c.getAttribute('ContentType');
    }
    return byDefault;
  }

  /** Makes sure the part has the content type: as a Default for its extension when the
   * extension has none, else as an Override. */
  declareContentType(partName: string, contentType: string): void {
    if (this.contentTypeOf(partName) === contentType) return;
    const doc = this.xml('[Content_Types].xml');
    const root = doc.documentElement;
    if (!root) throw new AppError('E-DOC-001', '[Content_Types].xml has no root element');
    const ext = posix.extname(partName).slice(1).toLowerCase();
    const hasDefault = childElements(root).some((c) => c.localName === 'Default' && (c.getAttribute('Extension') ?? '').toLowerCase() === ext);
    const el = doc.createElementNS(NS.contentTypes, hasDefault || !ext ? 'Override' : 'Default');
    if (hasDefault || !ext) {
      el.setAttribute('PartName', `/${partName}`);
    } else {
      el.setAttribute('Extension', ext);
    }
    el.setAttribute('ContentType', contentType);
    root.appendChild(el);
    this.touch('[Content_Types].xml');
  }

  /** SHA-256 of a part's current bytes. */
  digestOf(name: string): string | null {
    const bytes = this.bytes(name);
    return bytes ? createHash('sha256').update(bytes).digest('hex') : null;
  }

  /** A part with exactly these bytes, if the package has one. */
  partWithDigest(digest: string): string | null {
    if (!this.digestIndex) {
      this.digestIndex = new Map();
      for (const name of this.entries.keys()) {
        if (name.endsWith('.rels') || name.endsWith('.xml')) continue;
        const d = this.digestOf(name);
        if (d && !this.digestIndex.has(d)) this.digestIndex.set(d, name);
      }
    }
    return this.digestIndex.get(digest) ?? null;
  }

  /** A part name not used yet, close to `wanted`. */
  freePartName(wanted: string): string {
    if (!this.entries.has(wanted)) return wanted;
    const ext = posix.extname(wanted);
    const stem = wanted.slice(0, wanted.length - ext.length);
    let n = 1;
    while (this.entries.has(`${stem}-${n}${ext}`)) n++;
    return `${stem}-${n}${ext}`;
  }

  /** Writes the package: changed XML parts serialised, every other part as it was. */
  async save(): Promise<Uint8Array> {
    const zip = new JSZip();
    for (const name of this.entries.keys()) {
      const doc = this.parsed.get(name);
      if (doc && this.dirty.has(name)) zip.file(name, serializeXml(doc), { createFolders: false });
      else zip.file(name, this.entries.get(name) ?? new Uint8Array(), { createFolders: false });
    }
    return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', compressionOptions: { level: 6 } });
  }
}

/** Loads a .docx from bytes (E-DOC-001 when it is not one). */
export const loadDocx = (bytes: Uint8Array, limits?: LoadLimits): Promise<DocxPackage> => DocxPackage.load(bytes, limits);

/** The body element of the main document. */
export const bodyOf = (pkg: DocxPackage): Element => {
  const root = pkg.xml(pkg.mainPart).documentElement;
  const body = root ? firstChild(root, 'body') : null;
  if (!body) throw new AppError('E-DOC-001', `${pkg.mainPart} has no body`);
  return body;
};

/** styles.xml of the main document, if any. */
export const stylesOf = (pkg: DocxPackage): Document | null => {
  const [styles] = pkg.relatedParts(pkg.mainPart, REL.styles);
  return styles ? pkg.xml(styles) : null;
};

/** Revision date as Word writes it: UTC, whole seconds ("2026-12-16T10:00:00Z"). */
export const revisionDate = (date: Date): string => date.toISOString().replace(/\.\d{3}Z$/, 'Z');

/** Natural order for part names: header2 before header10. */
export const naturalCompare = (a: string, b: string): number => a.localeCompare(b, 'en', { numeric: true });
