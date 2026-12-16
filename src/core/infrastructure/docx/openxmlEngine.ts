/**
 * The built-in redline engine: compares two .docx files without Word and writes the HEAD
 * package with the differences as Word tracked changes, so Word shows base -> head as
 * insertions (`w:ins`), deletions (`w:del` / `w:delText`), inserted and deleted paragraph
 * marks (`w:pPr/w:rPr/w:ins|w:del`), inserted and deleted table rows
 * (`w:trPr/w:ins|w:del`) and formatting changes (`w:rPrChange`, `w:pPrChange`). It never
 * writes moves (`w:moveFrom`/`w:moveTo`); Word's engine does.
 *
 * What is compared:
 * - the body (`blockDiff.ts`, `paragraphDiff.ts`);
 * - headers and footers present on both sides, paired by the section and type that use them
 *   (`w:headerReference w:type="default"` of section 1...), else by part name; a header only
 *   the head has is shown inserted;
 * - footnotes, endnotes and comments, paired through their references in the text: a note
 *   whose reference is equal on both sides is compared inside; a note referenced only from
 *   inserted text is shown inserted; one referenced only from deleted text is copied from the
 *   base, shown deleted.
 *
 * Existing tracked changes in either input are accepted first (Word does the same when it
 * compares). Every revision gets a `w:id` unique across all parts written, `w:author` and
 * `w:date` (UTC, from the injected clock). `w:trackRevisions` in settings.xml is not touched.
 */

import { readFile, writeFile } from 'node:fs/promises';
import type { Document, Element } from '@xmldom/xmldom';
import type { EngineAvailability, RedlineEngine } from '../../application/ports.ts';
import { AppError } from '../../errors.ts';
import { getLogger } from '../../observability/log.ts';
import { diffContainer, type BlockContext, type BlockCounts } from './blockDiff.ts';
import {
  NOTE_KINDS,
  NOTE_KIND_NAMES,
  NodeImporter,
  PackageImporter,
  declareUsedNamespaces,
  isSeparatorNote,
  maxDrawingId,
  notesById,
  notesRootOf,
  type ImportSession,
  type NoteKind,
} from './importer.ts';
import {
  bodyOf,
  childElements,
  createW,
  descendants,
  isW,
  isRelAttributeNamespace,
  loadDocx,
  naturalCompare,
  parseXml,
  relativeTarget,
  resolveTarget,
  revisionDate,
  serializeXml,
  setWAttr,
  wAttr,
  REL,
  type DocxPackage,
} from './ooxml.ts';
import { PartSide, linearize, type Linear } from './paragraphDiff.ts';
import { RevisionIds, RevisionMarker, acceptAllRevisions } from './revisions.ts';

const log = getLogger('docx');

export interface OpenXmlEngineOptions {
  /** Clock for revision dates; defaults to the system clock. */
  readonly now?: () => Date;
}

export interface RedlineOptions {
  readonly author: string;
  readonly date: Date;
}

export interface RedlineCounts {
  readonly blocksInserted: number;
  readonly blocksDeleted: number;
  readonly blocksModified: number;
  /** Revision elements written (w:ins, w:del, w:rPrChange, w:pPrChange). */
  readonly revisions: number;
  readonly headersCompared: number;
  readonly notesCompared: number;
  readonly partsCopied: number;
  /** Revisions found (and accepted) in the inputs before comparing. */
  readonly inputRevisionsAccepted: number;
}

export interface RedlineResult {
  readonly bytes: Uint8Array;
  readonly counts: RedlineCounts;
}

// ------------------------------------------------------------------ parts of a package

interface StoryParts {
  readonly headers: string[];
  readonly footers: string[];
  readonly notes: Partial<Record<NoteKind, string>>;
}

const storyParts = (pkg: DocxPackage): StoryParts => {
  const notes: Partial<Record<NoteKind, string>> = {};
  for (const kind of NOTE_KIND_NAMES) {
    const [part] = pkg.relatedParts(pkg.mainPart, NOTE_KINDS[kind].rel);
    if (part) notes[kind] = part;
  }
  return {
    headers: pkg.relatedParts(pkg.mainPart, REL.header).sort(naturalCompare),
    footers: pkg.relatedParts(pkg.mainPart, REL.footer).sort(naturalCompare),
    notes,
  };
};

const rootOf = (pkg: DocxPackage, part: string): Element => {
  const root = pkg.xml(part).documentElement;
  if (!root) throw new AppError('E-DOC-001', `${part} has no root element`, { part });
  return root;
};

/** "header:1:default" for every header/footer reference of every section, by part. */
const sectionKeys = (pkg: DocxPackage): Map<string, string[]> => {
  const out = new Map<string, string[]>();
  descendants(bodyOf(pkg), 'sectPr').forEach((sectPr, index) => {
    for (const ref of childElements(sectPr)) {
      if (!isW(ref, 'headerReference') && !isW(ref, 'footerReference')) continue;
      let relId: string | null = null;
      for (let i = 0; i < ref.attributes.length; i++) {
        const attr = ref.attributes.item(i);
        if (attr && isRelAttributeNamespace(attr.namespaceURI) && attr.localName === 'id') relId = attr.value;
      }
      const part = relId ? pkg.targetOf(pkg.mainPart, relId) : null;
      if (!part) continue;
      const kind = ref.localName === 'headerReference' ? 'header' : 'footer';
      const key = `${kind}:${index}:${wAttr(ref, 'type') ?? 'default'}`;
      out.set(part, [...(out.get(part) ?? []), key]);
    }
  });
  return out;
};

/** Pairs head header/footer parts with base ones (see the module comment). */
const pairStoryParts = (base: DocxPackage, head: DocxPackage, baseParts: string[], headParts: string[]): Map<string, string | null> => {
  const baseKeys = sectionKeys(base);
  const headKeys = sectionKeys(head);
  const baseByKey = new Map<string, string>();
  for (const part of baseParts) for (const key of baseKeys.get(part) ?? []) if (!baseByKey.has(key)) baseByKey.set(key, part);
  const used = new Set<string>();
  const result = new Map<string, string | null>();
  const take = (headPart: string, basePart: string | undefined): boolean => {
    if (!basePart || used.has(basePart)) return false;
    used.add(basePart);
    result.set(headPart, basePart);
    return true;
  };
  for (const headPart of headParts) {
    const keys = headKeys.get(headPart) ?? [];
    if (keys.some((key) => take(headPart, baseByKey.get(key)))) continue;
    if (baseParts.includes(headPart) && take(headPart, headPart)) continue;
    const loose = keys.map((key) => key.replace(/:\d+:/, ':*:'));
    const candidate = baseParts.find((part) => !used.has(part) && (baseKeys.get(part) ?? []).some((key) => loose.includes(key.replace(/:\d+:/, ':*:'))));
    if (take(headPart, candidate)) continue;
    result.set(headPart, null);
  }
  return result;
};

// ------------------------------------------------------------------ the comparison

class CompareSession implements ImportSession {
  readonly base: DocxPackage;
  readonly head: DocxPackage;
  readonly parts: PackageImporter;
  readonly ids: RevisionIds;
  readonly counts: BlockCounts = { inserted: 0, deleted: 0, modified: 0 };
  readonly touched = new Set<string>();
  private readonly author: string;
  private readonly date: string;
  private drawingId: number;
  private readonly markers = new Map<string, RevisionMarker>();
  private readonly importedNotes = new Map<string, string | null>();
  private readonly noteIds = new Map<NoteKind, number>();
  readonly notePairs = new Map<NoteKind, Map<string, string>>();
  readonly insertedNotes = new Map<NoteKind, Set<string>>();
  private readonly baseStories: StoryParts;

  constructor(base: DocxPackage, head: DocxPackage, options: RedlineOptions, ids: RevisionIds, drawingStart: number) {
    this.base = base;
    this.head = head;
    this.parts = new PackageImporter(base, head);
    this.ids = ids;
    this.author = options.author;
    this.date = revisionDate(options.date);
    this.drawingId = drawingStart;
    this.baseStories = storyParts(base);
  }

  get revisions(): number {
    let n = 0;
    for (const marker of this.markers.values()) n += marker.count;
    return n;
  }

  markerFor(headPart: string): RevisionMarker {
    let marker = this.markers.get(headPart);
    if (!marker) {
      marker = new RevisionMarker(this.head.xml(headPart), this.ids, this.author, this.date);
      this.markers.set(headPart, marker);
    }
    this.touched.add(headPart);
    return marker;
  }

  nextDrawingId(): number {
    return this.drawingId++;
  }

  /** A block context for one base part compared into one head part. */
  context(basePart: string, headPart: string): BlockContext {
    const baseSide = new PartSide(this.base, basePart);
    const headSide = new PartSide(this.head, headPart);
    const cache = new WeakMap<Element, Linear>();
    const marker = this.markerFor(headPart);
    return {
      marker,
      importer: new NodeImporter(this, basePart, headPart, this.head.xml(headPart)),
      baseSide,
      headSide,
      counts: this.counts,
      linear: (p, side) => {
        let linear = cache.get(p);
        if (!linear) {
          linear = linearize(p, side === 'base' ? baseSide : headSide);
          cache.set(p, linear);
        }
        return linear;
      },
      onNotePair: (kind, baseId, headId) => {
        const pairs = this.notePairs.get(kind) ?? new Map<string, string>();
        if (!pairs.has(baseId) && ![...pairs.values()].includes(headId)) pairs.set(baseId, headId);
        this.notePairs.set(kind, pairs);
      },
      onInsertedNote: (kind, headId) => {
        const set = this.insertedNotes.get(kind) ?? new Set<string>();
        set.add(headId);
        this.insertedNotes.set(kind, set);
      },
    };
  }

  /** The head notes part of a kind; created (from the base one's frame) when asked to. */
  headNotesPart(kind: NoteKind, create: boolean): string | null {
    const [existing] = this.head.relatedParts(this.head.mainPart, NOTE_KINDS[kind].rel);
    if (existing) return existing;
    const basePart = this.baseStories.notes[kind];
    if (!create || !basePart) return null;
    const name = this.head.freePartName(NOTE_KINDS[kind].defaultPart);
    const doc = parseXml(serializeXml(this.base.xml(basePart)), name);
    const root = notesRootOf(doc, kind);
    if (!root) return null;
    for (const note of childElements(root)) if (!isSeparatorNote(note)) root.removeChild(note);
    this.head.putXml(name, doc);
    const contentType = this.base.contentTypeOf(basePart);
    if (contentType) this.head.declareContentType(name, contentType);
    const rel = this.base.relationships(this.base.mainPart).find((r) => !r.external && resolveTarget(this.base.mainPart, r.target) === basePart);
    if (rel) this.head.addRelationship(this.head.mainPart, rel.type, relativeTarget(this.head.mainPart, name), false);
    this.touched.add(name);
    return name;
  }

  importNote(kind: NoteKind, baseId: string): string | null {
    const cacheKey = `${kind}:${baseId}`;
    if (this.importedNotes.has(cacheKey)) return this.importedNotes.get(cacheKey) ?? null;
    this.importedNotes.set(cacheKey, null);
    const basePart = this.baseStories.notes[kind];
    const baseNote = basePart ? notesById(this.base.xml(basePart), kind).get(baseId) : undefined;
    const headPart = basePart && baseNote ? this.headNotesPart(kind, true) : null;
    if (!basePart || !baseNote || !headPart) return null;
    const headDoc = this.head.xml(headPart);
    const root = notesRootOf(headDoc, kind);
    if (!root) return null;
    let next = this.noteIds.get(kind);
    if (next === undefined) {
      next = 1 + Math.max(0, ...[...notesById(headDoc, kind).keys()].map((id) => Number.parseInt(id, 10)).filter(Number.isFinite));
    }
    const newId = String(next);
    this.noteIds.set(kind, next + 1);
    const node = new NodeImporter(this, basePart, headPart, headDoc).import(baseNote);
    setWAttr(node, 'id', newId);
    this.markerFor(headPart).markDeleted(node);
    root.appendChild(node);
    this.importedNotes.set(cacheKey, newId);
    return newId;
  }
}

/**
 * Compares two .docx packages (bytes) and returns the redline package (bytes): the head
 * document with base -> head as tracked changes.
 */
export const redlineDocx = async (baseBytes: Uint8Array, headBytes: Uint8Array, options: RedlineOptions): Promise<RedlineResult> => {
  const [base, head] = await Promise.all([loadDocx(baseBytes), loadDocx(headBytes)]);
  const baseStories = storyParts(base);
  const headStories = storyParts(head);

  // 1. Accept tracked changes already in the inputs.
  const storyList = (s: StoryParts): string[] => [...s.headers, ...s.footers, ...Object.values(s.notes)];
  let accepted = 0;
  for (const [pkg, stories] of [[base, baseStories], [head, headStories]] as const) {
    for (const part of [pkg.mainPart, ...storyList(stories)]) accepted += acceptAllRevisions(rootOf(pkg, part));
  }
  const headRoots = [head.mainPart, ...storyList(headStories)].map((part) => rootOf(head, part));
  const session = new CompareSession(base, head, options, RevisionIds.above(headRoots), maxDrawingId(headRoots) + 1);
  for (const part of [head.mainPart, ...storyList(headStories)]) session.touched.add(part);

  // 2. The body.
  diffContainer(bodyOf(base), bodyOf(head), session.context(base.mainPart, head.mainPart));

  // 3. Headers and footers.
  let headersCompared = 0;
  for (const kind of ['headers', 'footers'] as const) {
    const pairs = pairStoryParts(base, head, baseStories[kind], headStories[kind]);
    for (const [headPart, basePart] of pairs) {
      const headRoot = rootOf(head, headPart);
      if (basePart) {
        diffContainer(rootOf(base, basePart), headRoot, session.context(basePart, headPart));
        headersCompared++;
      } else {
        // Only the head has it: everything in it is new.
        const empty = createW(head.xml(headPart), headRoot.localName ?? 'hdr');
        diffContainer(empty, headRoot, session.context(headPart, headPart));
      }
    }
  }

  // 4. Footnotes, endnotes, comments.
  let notesCompared = 0;
  for (const kind of NOTE_KIND_NAMES) {
    const headPart = headStories.notes[kind];
    if (!headPart) continue;
    const headNotes = notesById(head.xml(headPart), kind);
    const basePart = baseStories.notes[kind];
    const pairedHeads = new Set<string>();
    if (basePart) {
      const baseNotes = notesById(base.xml(basePart), kind);
      const ctx = session.context(basePart, headPart);
      for (const [baseId, headId] of session.notePairs.get(kind) ?? []) {
        const baseNote = baseNotes.get(baseId);
        const headNote = headNotes.get(headId);
        if (!baseNote || !headNote) continue;
        diffContainer(baseNote, headNote, ctx);
        pairedHeads.add(headId);
        notesCompared++;
      }
    }
    const marker = session.markerFor(headPart);
    for (const headId of session.insertedNotes.get(kind) ?? []) {
      const headNote = headNotes.get(headId);
      if (headNote && !pairedHeads.has(headId)) marker.markInserted(headNote);
    }
  }

  // 5. Write.
  for (const part of session.touched) {
    const doc: Document = head.xml(part);
    declareUsedNamespaces(doc);
    head.touch(part);
  }
  const bytes = await head.save();
  return {
    bytes,
    counts: {
      blocksInserted: session.counts.inserted,
      blocksDeleted: session.counts.deleted,
      blocksModified: session.counts.modified,
      revisions: session.revisions,
      headersCompared,
      notesCompared,
      partsCopied: session.parts.copiedParts,
      inputRevisionsAccepted: accepted,
    },
  };
};

const messageOf = (error: unknown): string => (error instanceof Error ? `${error.name}: ${error.message}` : String(error));

/** The built-in engine ("openxml"): always available, no Word needed. */
export class OpenXmlRedlineEngine implements RedlineEngine {
  readonly name = 'openxml';
  private readonly now: () => Date;

  constructor(options: OpenXmlEngineOptions = {}) {
    this.now = options.now ?? (() => new Date());
  }

  async availability(): Promise<EngineAvailability> {
    return { available: true, reason: 'Built-in engine (no Word needed)', version: null };
  }

  async compare(basePath: string, headPath: string, outPath: string, author: string): Promise<void> {
    const read = async (path: string, role: string): Promise<Uint8Array> => {
      try {
        return new Uint8Array(await readFile(path));
      } catch (error) {
        throw new AppError('E-DOC-005', `Cannot read the ${role} document: ${messageOf(error)}`, { role }, { cause: error });
      }
    };
    const baseBytes = await read(basePath, 'base');
    const headBytes = await read(headPath, 'head');
    await log.span('compare', { engine: this.name, baseBytes: baseBytes.length, headBytes: headBytes.length }, async (sp) => {
      let result: RedlineResult;
      try {
        result = await redlineDocx(baseBytes, headBytes, { author, date: this.now() });
      } catch (error) {
        if (error instanceof AppError) throw error;
        throw new AppError('E-DOC-005', messageOf(error), {}, { cause: error });
      }
      try {
        await writeFile(outPath, result.bytes);
      } catch (error) {
        throw new AppError('E-DOC-005', `Cannot write the redline: ${messageOf(error)}`, {}, { cause: error });
      }
      sp.note({ ...result.counts, outBytes: result.bytes.length });
    });
  }
}
