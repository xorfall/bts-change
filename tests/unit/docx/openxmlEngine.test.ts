import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DOMParser } from '@xmldom/xmldom';
import type { Element, Node } from '@xmldom/xmldom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppError } from '../../../src/core/errors.ts';
import { OpenXmlRedlineEngine, makeEmptyBase, readTrackedChanges, redlineDocx, statsOf } from '../../../src/core/infrastructure/docx/index.ts';
import type { ChangeItem } from '../../../src/core/domain/models.ts';
import { buildDocx, partNames, partText, type DocSpec } from './docxBuilder.ts';
import { viewTexts } from './revisionView.ts';

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const DATE = new Date('2026-12-16T10:00:00.000Z');
const AUTHOR = 'Reviewer';

const redline = async (base: DocSpec, head: DocSpec): Promise<{ out: Uint8Array; baseBytes: Uint8Array; headBytes: Uint8Array; items: ChangeItem[] }> => {
  const baseBytes = await buildDocx({ rsid: '00A1B2C3', ...base });
  const headBytes = await buildDocx({ rsid: '00D4E5F6', ...head });
  const { bytes } = await redlineDocx(baseBytes, headBytes, { author: AUTHOR, date: DATE });
  return { out: bytes, baseBytes, headBytes, items: await readTrackedChanges(bytes) };
};

const parse = (xml: string): Element => {
  const root = new DOMParser().parseFromString(xml, 'application/xml').documentElement;
  if (!root) throw new Error('no root');
  return root;
};

const elements = (root: Node, local: string): Element[] => {
  const out: Element[] = [];
  const walk = (node: Node): void => {
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (c.nodeType !== 1) continue;
      const el = c as Element;
      if (el.namespaceURI === W && el.localName === local) out.push(el);
      walk(el);
    }
  };
  walk(root);
  return out;
};

const runsWithText = (root: Element, text: string, local: 't' | 'delText' = 't'): Element[] =>
  elements(root, local).filter((t) => (t.textContent ?? '').includes(text)).map((t) => t.parentNode as Element);

const hasChild = (run: Element, local: string): boolean => elements(run, local).length > 0;
const wrapperOf = (run: Element): string | null => {
  const parent = run.parentNode as Element | null;
  return parent && parent.namespaceURI === W ? (parent.localName ?? null) : null;
};

describe('OpenXmlRedlineEngine', () => {
  it('should mark an inserted paragraph when the head adds one', async () => {
    // Arrange
    const base: DocSpec = { body: ['First paragraph.', 'Last paragraph.'] };
    const head: DocSpec = { body: ['First paragraph.', 'A new paragraph in the middle.', 'Last paragraph.'] };

    // Act
    const { items } = await redline(base, head);

    // Assert
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ seq: 1, kind: 'inserted', before: '', after: 'A new paragraph in the middle.', container: 'body', authors: [AUTHOR] });
  });

  it('should mark a deleted paragraph when the head drops one', async () => {
    // Arrange
    const base: DocSpec = { body: ['Keep this.', 'Remove this sentence.', 'Keep that.'] };
    const head: DocSpec = { body: ['Keep this.', 'Keep that.'] };

    // Act
    const { items, out } = await redline(base, head);

    // Assert
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'deleted', before: 'Remove this sentence.', after: '' });
    expect(await partText(out, 'word/document.xml')).toContain('<w:delText xml:space="preserve">Remove this sentence.</w:delText>');
  });

  it('should show a word-level modification when a paragraph is edited', async () => {
    // Arrange
    const base: DocSpec = { body: ['The quick brown fox jumps over the lazy dog.'] };
    const head: DocSpec = { body: ['The quick red fox leaps over the lazy dog.'] };

    // Act
    const { items } = await redline(base, head);

    // Assert
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ kind: 'modified', before: 'The quick brown fox jumps over the lazy dog.', after: 'The quick red fox leaps over the lazy dog.' });
    expect(item?.segments).toEqual([
      { op: 'equal', text: 'The quick ' },
      { op: 'delete', text: 'brown' },
      { op: 'insert', text: 'red' },
      { op: 'equal', text: ' fox ' },
      { op: 'delete', text: 'jumps' },
      { op: 'insert', text: 'leaps' },
      { op: 'equal', text: ' over the lazy dog.' },
    ]);
    expect(statsOf(items)).toMatchObject({ modified: 1, wordsInserted: 2, wordsDeleted: 2 });
  });

  it('should keep head formatting on equal and inserted text when the head formats it', async () => {
    // Arrange
    const base: DocSpec = { body: [{ runs: ['Hello world'] }] };
    const head: DocSpec = { body: [{ runs: [{ text: 'Hello', bold: true }, ' ', { text: 'big ', italic: true }, 'world'] }] };

    // Act
    const { out, items } = await redline(base, head);
    const root = parse(await partText(out, 'word/document.xml'));

    // Assert
    const [hello] = runsWithText(root, 'Hello');
    expect(hello && hasChild(hello, 'b')).toBe(true);
    expect(hello && wrapperOf(hello)).toBe('p');
    expect(hello && hasChild(hello, 'rPrChange')).toBe(true);
    const [big] = runsWithText(root, 'big');
    expect(big && hasChild(big, 'i')).toBe(true);
    expect(big && wrapperOf(big)).toBe('ins');
    expect(items[0]).toMatchObject({ kind: 'modified', before: 'Hello world', after: 'Hello big world' });
  });

  it('should keep the base formatting on deleted text when bold text is removed', async () => {
    // Arrange
    const base: DocSpec = { body: [{ runs: ['Keep ', { text: 'gone', bold: true }, ' text'] }] };
    const head: DocSpec = { body: [{ runs: ['Keep text'] }] };

    // Act
    const { out, items } = await redline(base, head);
    const root = parse(await partText(out, 'word/document.xml'));

    // Assert
    const [gone] = runsWithText(root, 'gone', 'delText');
    expect(gone).toBeDefined();
    expect(gone && hasChild(gone, 'b')).toBe(true);
    expect(gone && wrapperOf(gone)).toBe('del');
    expect(items[0]).toMatchObject({ kind: 'modified', before: 'Keep gone text', after: 'Keep text' });
  });

  it('should report a format change when only the formatting differs', async () => {
    // Arrange
    const base: DocSpec = { body: ['Same words here.'] };
    const head: DocSpec = { body: [{ runs: [{ text: 'Same words here.', bold: true }] }] };

    // Act
    const { items } = await redline(base, head);

    // Assert
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'format', before: 'Same words here.', after: 'Same words here.' });
  });

  it('should report a paragraph style change as a format change', async () => {
    // Arrange
    const base: DocSpec = { body: ['Becomes a heading'] };
    const head: DocSpec = { body: [{ heading: 2, text: 'Becomes a heading' }] };

    // Act
    const { items, out } = await redline(base, head);

    // Assert
    expect(items[0]).toMatchObject({ kind: 'format', note: 'Paragraph formatting changed' });
    expect(await partText(out, 'word/document.xml')).toContain('w:pPrChange');
  });

  it('should compare table cells when a cell text changes', async () => {
    // Arrange
    const base: DocSpec = { body: ['Intro', { table: [['Name', 'Value'], ['Limit', '10 units']] }, 'End'] };
    const head: DocSpec = { body: ['Intro', { table: [['Name', 'Value'], ['Limit', '20 units']] }, 'End'] };

    // Act
    const { items } = await redline(base, head);

    // Assert
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'modified', container: 'table', cell: 'T1 R2 C2', before: '10 units', after: '20 units' });
  });

  it('should mark the row inserted when a table gains a row', async () => {
    // Arrange
    const base: DocSpec = { body: [{ table: [['Name', 'Value'], ['Alpha', '1']] }, 'After'] };
    const head: DocSpec = { body: [{ table: [['Name', 'Value'], ['Alpha', '1'], ['Beta', '2']] }, 'After'] };

    // Act
    const { items, out, headBytes, baseBytes } = await redline(base, head);
    const root = parse(await partText(out, 'word/document.xml'));

    // Assert
    const trPrIns = elements(root, 'trPr').filter((trPr) => elements(trPr, 'ins').length > 0);
    expect(trPrIns).toHaveLength(1);
    expect(items.map((i) => [i.kind, i.cell, i.after])).toEqual([
      ['inserted', 'T1 R3 C1', 'Beta'],
      ['inserted', 'T1 R3 C2', '2'],
    ]);
    expect(await viewTexts(out, 'accept')).toEqual(await viewTexts(headBytes, 'accept'));
    expect(await viewTexts(out, 'reject')).toEqual(await viewTexts(baseBytes, 'accept'));
  });

  it('should mark the row deleted when a table loses a row', async () => {
    // Arrange
    const base: DocSpec = { body: [{ table: [['Name', 'Value'], ['Alpha', '1'], ['Beta', '2']] }, 'After'] };
    const head: DocSpec = { body: [{ table: [['Name', 'Value'], ['Beta', '2']] }, 'After'] };

    // Act
    const { items, out, headBytes, baseBytes } = await redline(base, head);

    // Assert
    expect(items.map((i) => [i.kind, i.cell, i.before])).toEqual([
      ['deleted', 'T1 R2 C1', 'Alpha'],
      ['deleted', 'T1 R2 C2', '1'],
    ]);
    expect(await viewTexts(out, 'accept')).toEqual(await viewTexts(headBytes, 'accept'));
    expect(await viewTexts(out, 'reject')).toEqual(await viewTexts(baseBytes, 'accept'));
  });

  it('should delete and insert the whole table when the column count and contents differ', async () => {
    // Arrange
    const base: DocSpec = { body: ['Before', { table: [['a', 'b']] }, 'After'] };
    const head: DocSpec = { body: ['Before', { table: [['x', 'y', 'z']] }, 'After'] };

    // Act
    const { items, out, headBytes, baseBytes } = await redline(base, head);

    // Assert
    expect(items.map((i) => i.kind)).toEqual(['deleted', 'deleted', 'inserted', 'inserted', 'inserted']);
    expect(items.map((i) => i.cell)).toEqual(['T1 R1 C1', 'T1 R1 C2', 'T2 R1 C1', 'T2 R1 C2', 'T2 R1 C3']);
    expect(await viewTexts(out, 'accept')).toEqual(await viewTexts(headBytes, 'accept'));
    expect(await viewTexts(out, 'reject')).toEqual(await viewTexts(baseBytes, 'accept'));
  });

  it('should give the heading path as location when a change sits under headings', async () => {
    // Arrange
    const body = (last: string): DocSpec['body'] => [
      { heading: 1, text: 'Introduction' },
      'Some words.',
      { heading: 2, text: 'Scope' },
      last,
      { heading: 1, text: 'Rules' },
      'Unchanged rule.',
    ];

    // Act
    const { items } = await redline({ body: body('The scope covers A.') }, { body: body('The scope covers A and B.') });

    // Assert
    expect(items).toHaveLength(1);
    expect(items[0]?.location).toBe('Introduction > Scope');
  });

  it('should keep tabs and pictures when the paragraph around them changes', async () => {
    // Arrange
    const base: DocSpec = { body: [{ runs: ['Label', { tab: true }, 'old value ', { drawing: 'logo' }, ' tail'] }] };
    const head: DocSpec = { body: [{ runs: ['Label', { tab: true }, 'new value ', { drawing: 'logo' }, ' tail'] }] };

    // Act
    const { out, items, headBytes } = await redline(base, head);
    const root = parse(await partText(out, 'word/document.xml'));

    // Assert
    expect(elements(root, 'tab')).toHaveLength(1);
    const drawings = elements(root, 'drawing');
    expect(drawings).toHaveLength(1);
    expect(drawings[0] && wrapperOf(drawings[0].parentNode as Element)).toBe('p');
    expect(items[0]).toMatchObject({ kind: 'modified', before: 'Label\told value  tail', after: 'Label\tnew value  tail' });
    expect(await viewTexts(out, 'accept')).toEqual(await viewTexts(headBytes, 'accept'));
    expect(await partNames(out)).toContain('word/media/logo.png');
  });

  it('should show a replaced picture as deleted and inserted when the image changes', async () => {
    // Arrange
    const base: DocSpec = { body: [{ runs: ['Figure: ', { drawing: 'old-chart' }] }] };
    const head: DocSpec = { body: [{ runs: ['Figure: ', { drawing: 'new-chart' }] }] };

    // Act
    const { out, items } = await redline(base, head);
    const root = parse(await partText(out, 'word/document.xml'));
    const rels = await partText(out, 'word/_rels/document.xml.rels');

    // Assert
    const drawings = elements(root, 'drawing');
    expect(drawings.map((d) => wrapperOf(d.parentNode as Element)).sort()).toEqual(['del', 'ins']);
    expect(await partNames(out)).toContain('word/media/old-chart.png');
    expect(rels).toContain('media/old-chart.png');
    expect(items[0]?.note).toBe('Object inserted; Object deleted');
    const docPrIds = elements(root, 'drawing').flatMap((d) => [...d.getElementsByTagName('wp:docPr')].map((e) => e.getAttribute('id')));
    expect(new Set(docPrIds).size).toBe(docPrIds.length);
  });

  it('should keep Turkish characters when Turkish text is compared', async () => {
    // Arrange
    const base: DocSpec = { body: [{ heading: 1, text: 'Giriş' }, 'Çalışma ağı İzmir şubesi için öngörülür.'] };
    const head: DocSpec = { body: [{ heading: 1, text: 'Giriş' }, 'Çalışma ağı İstanbul şubesi için güçlü öngörülür.'] };

    // Act
    const { out, items, headBytes, baseBytes } = await redline(base, head);

    // Assert
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ location: 'Giriş', before: 'Çalışma ağı İzmir şubesi için öngörülür.', after: 'Çalışma ağı İstanbul şubesi için güçlü öngörülür.' });
    expect(await viewTexts(out, 'accept')).toEqual(await viewTexts(headBytes, 'accept'));
    expect(await viewTexts(out, 'reject')).toEqual(await viewTexts(baseBytes, 'accept'));
  });

  it('should compare headers, footers and footnotes when they change', async () => {
    // Arrange
    const base: DocSpec = { header: ['Draft header'], footer: ['Page footer'], body: [{ runs: ['Body text', { footnote: 'Original note.' }] }] };
    const head: DocSpec = { header: ['Final header'], footer: ['Page footer'], body: [{ runs: ['Body text', { footnote: 'Revised note.' }] }] };

    // Act
    const { items } = await redline(base, head);

    // Assert
    expect(items.map((i) => [i.container, i.before, i.after])).toEqual([
      ['header', 'Draft header', 'Final header'],
      ['footnote', ' Original note.', ' Revised note.'],
    ]);
  });

  it('should carry a deleted footnote into the head when deleted text referenced it', async () => {
    // Arrange
    const base: DocSpec = { body: ['Stays.', { runs: ['Goes away', { footnote: 'Note of the removed text.' }] }, 'Also stays.'] };
    const head: DocSpec = { body: ['Stays.', 'Also stays.'] };

    // Act
    const { items, out } = await redline(base, head);
    const footnotes = await partText(out, 'word/footnotes.xml');

    // Assert
    expect(footnotes).toContain('Note of the removed text.');
    expect(items.map((i) => [i.kind, i.container])).toEqual([
      ['deleted', 'body'],
      ['deleted', 'footnote'],
    ]);
  });

  it('should compare comments and carry deleted ones when the text they annotate changes', async () => {
    // Arrange
    const base: DocSpec = { body: [{ heading: 1, text: 'Notes' }, { runs: ['Reviewed text', { comment: 'Check this value' }] }, { runs: ['Removed text', { comment: 'Obsolete remark' }] }, 'End.'] };
    const head: DocSpec = { body: [{ heading: 1, text: 'Notes' }, { runs: ['Reviewed text', { comment: 'Check this value again' }] }, 'End.'] };

    // Act
    const { items, out } = await redline(base, head);
    const comments = await partText(out, 'word/comments.xml');

    // Assert
    expect(comments).toContain('Obsolete remark');
    expect(items.map((i) => [i.kind, i.container, i.location, i.before, i.after])).toEqual([
      ['deleted', 'body', 'Notes', 'Removed text', ''],
      ['modified', 'comment', 'Notes', 'Check this value', 'Check this value again'],
      ['deleted', 'comment', 'Notes', 'Obsolete remark', ''],
    ]);
  });

  it('should show a header as inserted when only the head has one', async () => {
    // Arrange
    const base: DocSpec = { body: ['Body.'] };
    const head: DocSpec = { body: ['Body.'], header: ['Brand new header'] };

    // Act
    const { items } = await redline(base, head);

    // Assert
    expect(items.map((i) => [i.kind, i.container, i.after])).toEqual([['inserted', 'header', 'Brand new header']]);
  });

  it('should show the whole document inserted when the base is the empty base', async () => {
    // Arrange
    const headBytes = await buildDocx({
      header: ['A header'],
      body: [{ heading: 1, text: 'Title' }, 'First line.', { table: [['c1', 'c2']] }, 'Last line.'],
    });
    const emptyBase = await makeEmptyBase(headBytes);

    // Act
    const { bytes } = await redlineDocx(emptyBase, headBytes, { author: AUTHOR, date: DATE });
    const items = await readTrackedChanges(bytes);

    // Assert
    expect(await viewTexts(emptyBase, 'accept')).toEqual([]);
    expect(items.every((i) => i.kind === 'inserted')).toBe(true);
    expect(items.map((i) => i.after)).toEqual(['Title', 'First line.', 'c1', 'c2', 'Last line.', 'A header']);
    expect(await viewTexts(bytes, 'accept')).toEqual(await viewTexts(headBytes, 'accept'));
    expect((await viewTexts(bytes, 'reject')).join('')).toBe('');
  });

  it('should write unique revision ids, the author and the clock date when it marks changes', async () => {
    // Arrange
    const base: DocSpec = { header: ['Old header'], body: ['One.', 'Two old.', { table: [['x']] }, 'Three.'] };
    const head: DocSpec = { header: ['New header'], body: ['One.', 'Two new.', { table: [['y']] }, 'Four.'] };

    // Act
    const { out } = await redline(base, head);

    // Assert
    const ids: string[] = [];
    for (const part of ['word/document.xml', 'word/header1.xml']) {
      const root = parse(await partText(out, part));
      for (const local of ['ins', 'del', 'rPrChange', 'pPrChange']) {
        for (const el of elements(root, local)) {
          ids.push(el.getAttributeNS(W, 'id') ?? '');
          expect(el.getAttributeNS(W, 'author')).toBe(AUTHOR);
          expect(el.getAttributeNS(W, 'date')).toBe('2026-12-16T10:00:00Z');
        }
      }
    }
    expect(ids.length).toBeGreaterThan(4);
    expect(new Set(ids).size).toBe(ids.length);
    expect(await partText(out, 'word/settings.xml')).not.toContain('trackRevisions');
  });

  it('should write well-formed XML with every prefix declared when base content is imported', async () => {
    // Arrange
    const base: DocSpec = { body: ['Alpha.', { runs: ['Picture gone ', { drawing: 'only-base' }] }, 'Omega.'], footer: ['f'] };
    const head: DocSpec = { body: ['Alpha.', 'Omega.'], footer: ['f'] };

    // Act
    const { out } = await redline(base, head);

    // Assert
    for (const name of (await partNames(out)).filter((n) => n.endsWith('.xml') || n.endsWith('.rels'))) {
      const xml = await partText(out, name);
      const problems: string[] = [];
      const doc = new DOMParser({ onError: (level, message) => problems.push(`${level}: ${message}`) }).parseFromString(xml, 'application/xml');
      expect(problems, name).toEqual([]);
      const undeclared: string[] = [];
      const walk = (node: Node, scope: Map<string, string>): void => {
        for (let c = node.firstChild; c; c = c.nextSibling) {
          if (c.nodeType !== 1) continue;
          const el = c as Element;
          const inner = new Map(scope);
          for (let i = 0; i < el.attributes.length; i++) {
            const attr = el.attributes.item(i);
            if (attr?.prefix === 'xmlns' && attr.localName) inner.set(attr.localName, attr.value);
          }
          const used = [el.prefix, ...Array.from({ length: el.attributes.length }, (_, i) => el.attributes.item(i)?.prefix)];
          for (const prefix of used) if (prefix && prefix !== 'xmlns' && prefix !== 'xml' && !inner.has(prefix)) undeclared.push(`${name}: ${prefix}`);
          walk(el, inner);
        }
      };
      walk(doc, new Map());
      expect(undeclared).toEqual([]);
    }
  });

  it('should accept tracked changes already in the inputs before comparing', async () => {
    // Arrange
    const rawHead =
      '<w:p><w:r><w:t xml:space="preserve">Agreed </w:t></w:r><w:ins w:id="7" w:author="Earlier" w:date="2026-01-01T00:00:00Z"><w:r><w:t>text</w:t></w:r></w:ins>' +
      '<w:del w:id="8" w:author="Earlier" w:date="2026-01-01T00:00:00Z"><w:r><w:delText>old</w:delText></w:r></w:del></w:p>';
    const baseBytes = await buildDocx({ body: ['Agreed text'] });
    const headBytes = await buildDocx({ rawBody: rawHead });

    // Act
    const { bytes } = await redlineDocx(baseBytes, headBytes, { author: AUTHOR, date: DATE });

    // Assert
    expect(await readTrackedChanges(bytes)).toEqual([]);
  });

  it('should write the redline file and log through the port when compare is called', async () => {
    // Arrange
    const dir = await mkdtemp(join(tmpdir(), 'docx-engine-'));
    try {
      const basePath = join(dir, 'temel belge ş.docx');
      const headPath = join(dir, 'son belge ğ.docx');
      const outPath = join(dir, 'karşılaştırma.docx');
      await writeFile(basePath, await buildDocx({ body: ['Before text.'] }));
      await writeFile(headPath, await buildDocx({ body: ['After text.'] }));
      const engine = new OpenXmlRedlineEngine({ now: () => DATE });

      // Act
      await engine.compare(basePath, headPath, outPath, AUTHOR);
      const items = await readTrackedChanges(new Uint8Array(await readFile(outPath)));

      // Assert
      expect(await engine.availability()).toMatchObject({ available: true });
      expect(engine.name).toBe('openxml');
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ before: 'Before text.', after: 'After text.' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  describe('with invalid input', () => {
    let dir = '';
    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), 'docx-bad-'));
    });
    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    it('should throw E-DOC-001 when the base is not a zip', async () => {
      // Arrange
      const basePath = join(dir, 'base.docx');
      const headPath = join(dir, 'head.docx');
      await writeFile(basePath, new TextEncoder().encode('this is not a zip file at all'));
      await writeFile(headPath, await buildDocx({ body: ['x'] }));
      const engine = new OpenXmlRedlineEngine({ now: () => DATE });

      // Act
      const result = engine.compare(basePath, headPath, join(dir, 'out.docx'), AUTHOR);

      // Assert
      await expect(result).rejects.toMatchObject({ code: 'E-DOC-001' });
    });

    it('should throw E-DOC-005 when an input file is missing', async () => {
      // Arrange
      const engine = new OpenXmlRedlineEngine({ now: () => DATE });

      // Act
      const result = engine.compare(join(dir, 'missing.docx'), join(dir, 'missing2.docx'), join(dir, 'out.docx'), AUTHOR);

      // Assert
      await expect(result).rejects.toBeInstanceOf(AppError);
      await expect(result).rejects.toMatchObject({ code: 'E-DOC-005' });
    });
  });
});
