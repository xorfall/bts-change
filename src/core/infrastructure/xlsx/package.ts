/**
 * The .xlsx package: a ZIP of XML parts, opened safely.
 *
 * Safety (the same approach as the docx engine's `ooxml.ts`, copied here so the two readers stay
 * independent): only the parts the reader needs are inflated, each through a streaming budget
 * shared by the whole read, so a zip bomb stops at `maxUncompressedBytes`; XML that declares a
 * DOCTYPE is refused (entity expansion), and XML that is not well-formed fails with E-IMP-003.
 *
 * What is not a workbook fails with E-IMP-001: bytes that are not a ZIP at all (an OLE compound
 * file, D0 CF 11 E0, is named as an old .xls or a password-protected workbook), a ZIP without a
 * workbook part (with a word for Word and PowerPoint packages) and a binary workbook (.xlsb).
 */

import JSZip from 'jszip';
import { DOMParser } from '@xmldom/xmldom';
import type { Document, Element, Node } from '@xmldom/xmldom';
import { posix } from 'node:path';
import { AppError } from '../../errors.ts';

export const NS = {
  /** Relationship-id attributes (`r:id`), Transitional and ISO 29500 Strict. */
  r: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  rStrict: 'http://purl.oclc.org/ooxml/officeDocument/relationships',
  xml: 'http://www.w3.org/XML/1998/namespace',
} as const;

const R_NAMESPACES: ReadonlySet<string> = new Set([NS.r, NS.rStrict]);

/** Relationship type suffixes (the part after the last "/"), the same in Transitional and Strict. */
export const REL = {
  officeDocument: 'officeDocument',
  worksheet: 'worksheet',
  sharedStrings: 'sharedStrings',
  styles: 'styles',
} as const;

export const ELEMENT_NODE = 1;

/** The fixed eight bytes every OLE compound file (old .xls, encrypted .xlsx) starts with. */
const OLE_SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] as const;
/** The stream name an encrypted (password-protected) Office file keeps its package in. */
const ENCRYPTED_STREAM = 'EncryptedPackage';
const DEFAULT_WORKBOOK_PART = 'xl/workbook.xml';
const BINARY_WORKBOOK_PART = 'xl/workbook.bin';

// ------------------------------------------------------------------ XML

/** Parses one part; throws E-IMP-003 for anything that is not well-formed XML. */
export const parseXml = (text: string, partName: string): Document => {
  if (/<!DOCTYPE/i.test(text)) throw new AppError('E-IMP-003', `${partName} declares a DOCTYPE, which workbooks never do`, { part: partName });
  const problems: string[] = [];
  let doc: Document;
  try {
    doc = new DOMParser({
      onError: (level, message) => {
        if (level !== 'warning') problems.push(String(message));
      },
    }).parseFromString(text, 'application/xml');
  } catch (error) {
    throw new AppError('E-IMP-003', `${partName} is not well-formed XML: ${error instanceof Error ? error.message : String(error)}`, { part: partName }, { cause: error });
  }
  if (problems.length > 0 || !doc.documentElement) {
    throw new AppError('E-IMP-003', `${partName} is not well-formed XML: ${problems[0] ?? 'no root element'}`, { part: partName });
  }
  return doc;
};

const decodeText = (bytes: Uint8Array): string => {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  return new TextDecoder('utf-8', { ignoreBOM: false }).decode(bytes);
};

// ------------------------------------------------------------------ element helpers

export const isElement = (node: Node | null | undefined): node is Element => !!node && node.nodeType === ELEMENT_NODE;

/** Child elements by local name, whatever the namespace (Transitional and Strict alike). */
export const childElements = (parent: Node, local?: string): Element[] => {
  const out: Element[] = [];
  for (let n = parent.firstChild; n; n = n.nextSibling) {
    if (isElement(n) && (local === undefined || n.localName === local)) out.push(n);
  }
  return out;
};

export const firstChild = (parent: Node, local: string): Element | null => {
  for (let n = parent.firstChild; n; n = n.nextSibling) if (isElement(n) && n.localName === local) return n;
  return null;
};

/** An unqualified attribute, or null. */
export const attr = (el: Element, name: string): string | null => (el.hasAttribute(name) ? el.getAttribute(name) : null);

/** The relationship id of an element (`r:id`), whatever prefix the namespace was given. */
export const relIdOf = (el: Element): string | null => {
  const attributes = el.attributes;
  for (let i = 0; i < attributes.length; i++) {
    const a = attributes.item(i);
    if (a && a.localName === 'id' && a.namespaceURI !== null && R_NAMESPACES.has(a.namespaceURI)) return a.value;
  }
  return null;
};

// ------------------------------------------------------------------ relationships

export interface Relationship {
  readonly id: string;
  /** Full relationship type URI. */
  readonly type: string;
  readonly target: string;
  readonly external: boolean;
}

export const relTypeIs = (type: string, suffix: string): boolean => type.endsWith(`/${suffix}`);

/** `xl/workbook.xml` -> `xl/_rels/workbook.xml.rels`; "" (package root) -> `_rels/.rels`. */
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

// ------------------------------------------------------------------ package

/** Limits of one read. Defaults are the published limits of the import (see `index.ts`). */
export interface ReadLimits {
  /** Sum of the uncompressed sizes of every part read. */
  readonly maxUncompressedBytes?: number;
  /** Highest row number (1-based) that may hold a non-empty cell. */
  readonly maxRows?: number;
  /** Highest column number (1-based) a cell or merged range may name. */
  readonly maxColumns?: number;
  /** Most cells (rows x columns) the grid of one sheet may span. */
  readonly maxGridCells?: number;
}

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
          reject(new AppError('E-IMP-003', `The workbook expands beyond ${limit} bytes (possible zip bomb)`, { entry: file.name, limit }));
          return;
        }
        chunks.push(chunk);
      })
      .on('error', (error) => {
        if (settled) return;
        settled = true;
        reject(new AppError('E-IMP-003', `Part ${file.name} cannot be read: ${error.message}`, { entry: file.name }, { cause: error }));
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

const startsWith = (bytes: Uint8Array, prefix: readonly number[]): boolean =>
  bytes.length >= prefix.length && prefix.every((b, i) => bytes[i] === b);

/** True when the UTF-16LE name of an OLE stream occurs in the bytes (directory entries are UTF-16LE). */
const containsUtf16 = (bytes: Uint8Array, text: string): boolean => {
  const needle = new Uint8Array(text.length * 2);
  for (let i = 0; i < text.length; i++) needle[i * 2] = text.charCodeAt(i);
  outer: for (let i = 0; i + needle.length <= bytes.length; i++) {
    for (let j = 0; j < needle.length; j++) if (bytes[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
};

const notZipDetail = (bytes: Uint8Array, reason: string): string => {
  if (startsWith(bytes, OLE_SIGNATURE)) {
    return containsUtf16(bytes, ENCRYPTED_STREAM)
      ? 'The file is a password-protected workbook (an encrypted OLE container); remove the password in Excel and save it as .xlsx'
      : 'The file is an old Excel 97-2003 workbook (.xls, an OLE compound file); open it in Excel and save it as .xlsx';
  }
  if (bytes.length === 0) return 'The file is empty';
  return `The file is not a ZIP package (${reason}); it may be a .csv or another format`;
};

/** A ZIP that is not a workbook, said in words the operator recognises. */
const notWorkbookDetail = (names: ReadonlySet<string>): string => {
  if (names.has(BINARY_WORKBOOK_PART)) return 'The file is a binary workbook (.xlsb); save it as .xlsx (Excel Workbook)';
  if (names.has('word/document.xml')) return 'The file is a Word document, not a workbook (no xl/workbook.xml)';
  if (names.has('ppt/presentation.xml')) return 'The file is a PowerPoint presentation, not a workbook (no xl/workbook.xml)';
  return 'The ZIP package has no workbook part (xl/workbook.xml)';
};

/** An opened .xlsx: parts are inflated and parsed on demand, under one size budget. */
export class XlsxPackage {
  private readonly zip: JSZip;
  private readonly names: ReadonlySet<string>;
  private readonly budget: { left: number };
  private readonly limit: number;
  private readonly relCache = new Map<string, Relationship[]>();
  private workbook = DEFAULT_WORKBOOK_PART;

  private constructor(zip: JSZip, names: ReadonlySet<string>, limit: number) {
    this.zip = zip;
    this.names = names;
    this.limit = limit;
    this.budget = { left: limit };
  }

  /** The workbook part, e.g. `xl/workbook.xml`. */
  get workbookPart(): string {
    return this.workbook;
  }

  /** Opens a package; throws E-IMP-001 when it is not an .xlsx workbook. */
  static async open(bytes: Uint8Array, maxUncompressedBytes: number): Promise<XlsxPackage> {
    let zip: JSZip;
    try {
      zip = await new JSZip().loadAsync(bytes, { checkCRC32: true });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new AppError('E-IMP-001', notZipDetail(bytes, reason), { bytes: bytes.length }, { cause: error });
    }
    const names = new Set(Object.values(zip.files).filter((f) => !f.dir).map((f) => f.name));
    const pkg = new XlsxPackage(zip, names, maxUncompressedBytes);
    const workbookPart = await pkg.findWorkbookPart();
    if (!workbookPart) throw new AppError('E-IMP-001', notWorkbookDetail(names), { entries: names.size });
    pkg.workbook = workbookPart;
    return pkg;
  }

  private async findWorkbookPart(): Promise<string | null> {
    if (this.names.has('_rels/.rels')) {
      const rel = (await this.relationships('')).find((r) => relTypeIs(r.type, REL.officeDocument) && !r.external);
      if (rel) {
        const part = resolveTarget('', rel.target);
        if (part.endsWith('.bin')) return null;
        if (this.names.has(part)) return part;
      }
    }
    return this.names.has(DEFAULT_WORKBOOK_PART) ? DEFAULT_WORKBOOK_PART : null;
  }

  has(name: string): boolean {
    return this.names.has(name);
  }

  /** The parsed XML of a part; E-IMP-003 when it is missing or malformed. */
  async xml(name: string): Promise<Document> {
    const file = this.names.has(name) ? this.zip.file(name) : null;
    if (!file) throw new AppError('E-IMP-003', `Part ${name} is missing`, { part: name });
    const bytes = await readEntry(file, this.budget, this.limit);
    return parseXml(decodeText(bytes), name);
  }

  /** The parsed XML, or null when the part does not exist. */
  async xmlIfExists(name: string): Promise<Document | null> {
    return this.names.has(name) ? this.xml(name) : null;
  }

  /** The relationships of a part (`""` for the package root); none when it has no rels part. */
  async relationships(sourcePart: string): Promise<Relationship[]> {
    const cached = this.relCache.get(sourcePart);
    if (cached) return cached;
    const doc = await this.xmlIfExists(relsPartOf(sourcePart));
    const rels: Relationship[] = [];
    if (doc?.documentElement) {
      for (const el of childElements(doc.documentElement, 'Relationship')) {
        rels.push({
          id: el.getAttribute('Id') ?? '',
          type: el.getAttribute('Type') ?? '',
          target: el.getAttribute('Target') ?? '',
          external: el.getAttribute('TargetMode') === 'External',
        });
      }
    }
    this.relCache.set(sourcePart, rels);
    return rels;
  }

  /** The part a relationship of `sourcePart` with this type suffix leads to, else `fallback` when it exists. */
  async partByType(sourcePart: string, typeSuffix: string, fallback: string): Promise<string | null> {
    const rel = (await this.relationships(sourcePart)).find((r) => relTypeIs(r.type, typeSuffix) && !r.external);
    if (rel) {
      const part = resolveTarget(sourcePart, rel.target);
      if (this.names.has(part)) return part;
    }
    return this.names.has(fallback) ? fallback : null;
  }
}
