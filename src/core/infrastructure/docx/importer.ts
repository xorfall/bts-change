/**
 * Bringing content of the BASE package into the HEAD package.
 *
 * The redline is the head package with base content added back as deletions. A base node
 * cannot simply be copied: it may point at things that only exist in the base package.
 *
 * - Relationship ids: attributes in the relationships namespace (`r:id` on a hyperlink,
 *   `r:embed` on a picture's `a:blip`, `r:link`...) name an entry of the base part's
 *   `_rels/*.rels`. The entry is added to the head part's relationships (a new `rIdN`) and the
 *   target part (an image, a chart with its own relationships) is copied into the head
 *   package when the head has no identical part, with its content type in
 *   `[Content_Types].xml`.
 * - Notes: `w:footnoteReference`, `w:endnoteReference` and `w:commentReference` carry the
 *   `w:id` of a note in footnotes.xml, endnotes.xml or comments.xml. The base note is copied
 *   into the head notes part with a new id, marked deleted, and the reference renumbered.
 * - Ids that must be unique in a document: `w14:paraId` / `w14:textId` are removed,
 *   picture ids (`wp:docPr/@id`) renumbered, a content control's `w:sdtPr/w:id` removed.
 * - Range markers (`w:bookmarkStart`/`End`, `w:commentRangeStart`/`End`, `w:permStart`/`End`,
 *   move ranges) and `w:proofErr` are dropped: their partners live in the base document.
 *   Section breaks (`w:pPr/w:sectPr`) of deleted paragraphs are dropped too, because they
 *   would bring base headers and page setup into the head.
 * - Namespace prefixes: `declareUsedNamespaces` adds every prefix an imported node uses to the
 *   head part's root element, so the written XML declares every prefix it uses.
 */

import { createHash } from 'node:crypto';
import type { Document, Element, Node } from '@xmldom/xmldom';
import {
  childElements,
  isElement,
  isRelAttributeNamespace,
  isW,
  parseXml,
  relativeTarget,
  relsPartOf,
  removeNode,
  resolveTarget,
  setWAttr,
  wAttr,
  NS,
  PARAGRAPH_MARKERS,
  type DocxPackage,
} from './ooxml.ts';

export const NOTE_KINDS = {
  footnote: { rel: 'footnotes', root: 'footnotes', element: 'footnote', reference: 'footnoteReference', defaultPart: 'word/footnotes.xml' },
  endnote: { rel: 'endnotes', root: 'endnotes', element: 'endnote', reference: 'endnoteReference', defaultPart: 'word/endnotes.xml' },
  comment: { rel: 'comments', root: 'comments', element: 'comment', reference: 'commentReference', defaultPart: 'word/comments.xml' },
} as const;
export type NoteKind = keyof typeof NOTE_KINDS;
export const NOTE_KIND_NAMES = Object.keys(NOTE_KINDS) as NoteKind[];

/** The note kind a reference element points at, or null. */
export const noteKindOfReference = (el: Element): NoteKind | null => {
  for (const kind of NOTE_KIND_NAMES) if (isW(el, NOTE_KINDS[kind].reference)) return kind;
  return null;
};

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** Copies parts and relationships from the base package into the head package. */
export class PackageImporter {
  readonly base: DocxPackage;
  readonly head: DocxPackage;
  private readonly parts = new Map<string, string | null>();
  private readonly rels = new Map<string, string | null>();
  /** How many parts were copied. */
  copiedParts = 0;

  constructor(base: DocxPackage, head: DocxPackage) {
    this.base = base;
    this.head = head;
  }

  /** The head part holding the content of base part `baseName` (copied when needed). */
  importPart(baseName: string): string | null {
    if (this.parts.has(baseName)) return this.parts.get(baseName) ?? null;
    const bytes = this.base.bytes(baseName);
    if (!bytes) {
      this.parts.set(baseName, null);
      return null;
    }
    const baseRels = relsPartOf(baseName);
    const hasRels = this.base.has(baseRels);
    if (!hasRels) {
      const same = this.head.partWithDigest(sha256(bytes));
      if (same) {
        this.parts.set(baseName, same);
        return same;
      }
    }
    const name = this.head.has(baseName) ? this.head.freePartName(baseName) : baseName;
    this.parts.set(baseName, name);
    this.head.putBytes(name, bytes);
    this.copiedParts++;
    const contentType = this.base.contentTypeOf(baseName);
    if (contentType) this.head.declareContentType(name, contentType);
    if (hasRels) {
      const doc = parseXml(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${NS.rels}"/>`, relsPartOf(name));
      for (const rel of this.base.relationships(baseName)) {
        let target = rel.target;
        if (!rel.external) {
          const imported = this.importPart(resolveTarget(baseName, rel.target));
          if (imported) target = relativeTarget(name, imported);
        }
        const el = doc.createElementNS(NS.rels, 'Relationship');
        el.setAttribute('Id', rel.id);
        el.setAttribute('Type', rel.type);
        el.setAttribute('Target', target);
        if (rel.external) el.setAttribute('TargetMode', 'External');
        doc.documentElement?.appendChild(el);
      }
      this.head.putXml(relsPartOf(name), doc);
    }
    return name;
  }

  /** The head relationship id (of `headPart`) for base relationship `relId` of `basePart`. */
  importRelationship(basePart: string, headPart: string, relId: string): string | null {
    const cacheKey = `${basePart}\u0000${headPart}\u0000${relId}`;
    if (this.rels.has(cacheKey)) return this.rels.get(cacheKey) ?? null;
    const rel = this.base.relationships(basePart).find((r) => r.id === relId);
    let result: string | null = null;
    if (rel?.external) {
      const existing = this.head.relationships(headPart).find((r) => r.external && r.type === rel.type && r.target === rel.target);
      result = existing?.id ?? this.head.addRelationship(headPart, rel.type, rel.target, true);
    } else if (rel) {
      const targetHead = this.importPart(resolveTarget(basePart, rel.target));
      if (targetHead) {
        const existing = this.head.relationships(headPart).find((r) => !r.external && r.type === rel.type && resolveTarget(headPart, r.target) === targetHead);
        result = existing?.id ?? this.head.addRelationship(headPart, rel.type, relativeTarget(headPart, targetHead), false);
      }
    }
    this.rels.set(cacheKey, result);
    return result;
  }
}

/** What a node importer needs from the comparison as a whole. */
export interface ImportSession {
  readonly parts: PackageImporter;
  /** Copies a base note into the head (marked deleted) and returns its new id; null when the
   * base note does not exist. */
  importNote(kind: NoteKind, baseId: string): string | null;
  /** A picture id (`wp:docPr/@id`) not used in the head package. */
  nextDrawingId(): number;
}

const UNIQUE_ATTRIBUTES: ReadonlySet<string> = new Set(['paraId', 'textId']);

/** Imports base nodes of one part into the matching head part. */
export class NodeImporter {
  private readonly session: ImportSession;
  readonly basePart: string;
  readonly headPart: string;
  readonly headDoc: Document;

  constructor(session: ImportSession, basePart: string, headPart: string, headDoc: Document) {
    this.session = session;
    this.basePart = basePart;
    this.headPart = headPart;
    this.headDoc = headDoc;
  }

  /** A copy of `baseNode` that belongs to the head document and points only at head things. */
  import(baseNode: Element): Element {
    const clone = baseNode.cloneNode(true) as Element;
    sanitize(clone);
    const imported = this.headDoc.importNode(clone, true) as Element;
    this.remapRelationships(imported);
    this.remapNotes(imported);
    this.renumberDrawings(imported);
    return imported;
  }

  private remapRelationships(root: Element): void {
    const visit = (el: Element): void => {
      const attrs: { ns: string; name: string; value: string }[] = [];
      for (let i = 0; i < el.attributes.length; i++) {
        const attr = el.attributes.item(i);
        if (attr && isRelAttributeNamespace(attr.namespaceURI)) attrs.push({ ns: attr.namespaceURI ?? '', name: attr.name, value: attr.value });
      }
      for (const attr of attrs) {
        const mapped = this.session.parts.importRelationship(this.basePart, this.headPart, attr.value);
        if (mapped) el.setAttributeNS(attr.ns, attr.name, mapped);
      }
      for (const child of childElements(el)) visit(child);
    };
    visit(root);
  }

  private remapNotes(root: Element): void {
    const refs = [root, ...allElements(root)].filter((el) => noteKindOfReference(el) !== null);
    for (const ref of refs) {
      const kind = noteKindOfReference(ref);
      const id = wAttr(ref, 'id');
      if (!kind || id === null) continue;
      const mapped = this.session.importNote(kind, id);
      if (mapped === null) {
        // The base document points at a note it does not have; nothing to show.
        removeNode(ref);
        continue;
      }
      setWAttr(ref, 'id', mapped);
    }
  }

  private renumberDrawings(root: Element): void {
    for (const el of [root, ...allElements(root)]) {
      if (el.namespaceURI === NS.wp && el.localName === 'docPr') el.setAttribute('id', String(this.session.nextDrawingId()));
    }
  }
}

/** Every element below `root` (document order). */
export const allElements = (root: Node): Element[] => {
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

/** Removes from a base copy what must not travel into the head (see the module comment). */
const sanitize = (root: Element): void => {
  for (const el of [root, ...allElements(root)]) {
    if (isW(el) && PARAGRAPH_MARKERS.has(el.localName ?? '') && el !== root) {
      removeNode(el);
      continue;
    }
    if (isW(el, 'sectPr') && isW(el.parentNode, 'pPr')) {
      removeNode(el);
      continue;
    }
    if (isW(el, 'id') && isW(el.parentNode, 'sdtPr')) {
      removeNode(el);
      continue;
    }
    const drop: { ns: string | null; local: string }[] = [];
    for (let i = 0; i < el.attributes.length; i++) {
      const attr = el.attributes.item(i);
      if (attr && attr.namespaceURI === NS.w14 && UNIQUE_ATTRIBUTES.has(attr.localName ?? '')) drop.push({ ns: attr.namespaceURI, local: attr.localName ?? '' });
    }
    for (const d of drop) el.removeAttributeNS(d.ns, d.local);
  }
};

/** Largest numeric `wp:docPr/@id` in the given roots. */
export const maxDrawingId = (roots: readonly Node[]): number => {
  let max = 0;
  for (const root of roots) {
    for (const el of allElements(root)) {
      if (el.namespaceURI === NS.wp && el.localName === 'docPr') {
        const id = Number.parseInt(el.getAttribute('id') ?? '', 10);
        if (Number.isFinite(id) && id > max) max = id;
      }
    }
  }
  return max;
};

/**
 * Declares on the root element every namespace prefix used below it that the root does not
 * declare yet. A prefix the root binds to another namespace is left to the serializer, which
 * declares it where it is used.
 */
export const declareUsedNamespaces = (doc: Document): number => {
  const root = doc.documentElement;
  if (!root) return 0;
  const declared = new Map<string, string>();
  for (let i = 0; i < root.attributes.length; i++) {
    const attr = root.attributes.item(i);
    if (!attr) continue;
    if (attr.prefix === 'xmlns' && attr.localName) declared.set(attr.localName, attr.value);
  }
  if (root.prefix && root.namespaceURI && !declared.has(root.prefix)) declared.set(root.prefix, root.namespaceURI);
  let added = 0;
  const need = (prefix: string | null, uri: string | null): void => {
    if (!prefix || !uri || prefix === 'xml' || prefix === 'xmlns' || declared.has(prefix)) return;
    root.setAttributeNS(NS.xmlns, `xmlns:${prefix}`, uri);
    declared.set(prefix, uri);
    added++;
  };
  for (const el of allElements(root)) {
    need(el.prefix, el.namespaceURI);
    for (let i = 0; i < el.attributes.length; i++) {
      const attr = el.attributes.item(i);
      if (attr) need(attr.prefix, attr.namespaceURI);
    }
  }
  return added;
};

/** The notes root (`w:footnotes`...) of a part. */
export const notesRootOf = (doc: Document, kind: NoteKind): Element | null => {
  const root = doc.documentElement;
  return root && isW(root, NOTE_KINDS[kind].root) ? root : null;
};

/** Notes of a kind by id (separators included). */
export const notesById = (doc: Document | null, kind: NoteKind): Map<string, Element> => {
  const out = new Map<string, Element>();
  const root = doc ? notesRootOf(doc, kind) : null;
  if (!root) return out;
  for (const el of childElements(root, NOTE_KINDS[kind].element)) {
    const id = wAttr(el, 'id');
    if (id !== null) out.set(id, el);
  }
  return out;
};

/** True for footnote/endnote separators (not real notes). */
export const isSeparatorNote = (el: Element): boolean => {
  const type = wAttr(el, 'type');
  return type !== null && type !== 'normal';
};

