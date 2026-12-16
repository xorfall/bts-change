import JSZip from 'jszip';
import { DOMParser } from '@xmldom/xmldom';
import { describe, expect, it } from 'vitest';
import { HeadingResolver, bodyOf, blocksOf, loadDocx, paragraphText } from '../../../src/core/infrastructure/docx/ooxml.ts';
import { buildDocx } from './docxBuilder.ts';

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

const zipOf = async (files: Record<string, string | Uint8Array>): Promise<Uint8Array> => {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) zip.file(name, content);
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
};

const paragraph = (xml: string) => {
  const doc = new DOMParser().parseFromString(`<w:document xmlns:w="${W}"><w:body>${xml}</w:body></w:document>`, 'application/xml');
  const p = doc.getElementsByTagName('w:p')[0];
  if (!p) throw new Error('no paragraph');
  return p;
};

describe('loadDocx', () => {
  it('should throw E-DOC-001 when the bytes are not a zip', async () => {
    // Arrange
    const bytes = new TextEncoder().encode('plain text, not a package');

    // Act
    const result = loadDocx(bytes);

    // Assert
    await expect(result).rejects.toMatchObject({ code: 'E-DOC-001' });
  });

  it('should throw E-DOC-001 when a zip has no word/document.xml', async () => {
    // Arrange
    const bytes = await zipOf({ 'readme.txt': 'hello' });

    // Act
    const result = loadDocx(bytes);

    // Assert
    await expect(result).rejects.toMatchObject({ code: 'E-DOC-001', detail: expect.stringContaining('main document part') });
  });

  it('should throw E-DOC-001 when the document part is not well-formed XML', async () => {
    // Arrange
    const bytes = await zipOf({ 'word/document.xml': `<w:document xmlns:w="${W}"><w:body><w:p></w:body>` });

    // Act
    const result = loadDocx(bytes);

    // Assert
    await expect(result).rejects.toMatchObject({ code: 'E-DOC-001', detail: expect.stringContaining('not well-formed') });
  });

  it('should refuse a DOCTYPE when a part declares entities', async () => {
    // Arrange
    const bytes = await zipOf({ 'word/document.xml': `<!DOCTYPE x [<!ENTITY a "aaaa">]><w:document xmlns:w="${W}"><w:body/></w:document>` });

    // Act
    const result = loadDocx(bytes);

    // Assert
    await expect(result).rejects.toMatchObject({ code: 'E-DOC-001', detail: expect.stringContaining('DOCTYPE') });
  });

  it('should throw E-DOC-001 when the package expands beyond the size limit', async () => {
    // Arrange
    const bytes = await zipOf({ 'word/document.xml': `<w:document xmlns:w="${W}"><w:body/></w:document>`, 'word/media/big.bin': new Uint8Array(2_000_000) });

    // Act
    const result = loadDocx(bytes, { maxUncompressedBytes: 1_000_000 });

    // Assert
    await expect(result).rejects.toMatchObject({ code: 'E-DOC-001', detail: expect.stringContaining('zip bomb') });
  });

  it('should throw E-DOC-001 when the zip is truncated', async () => {
    // Arrange
    const full = await buildDocx({ body: ['Some text.'] });
    const truncated = full.slice(0, Math.floor(full.length / 2));

    // Act
    const result = loadDocx(truncated);

    // Assert
    await expect(result).rejects.toMatchObject({ code: 'E-DOC-001' });
  });

  it('should keep untouched parts byte for byte when the package is saved', async () => {
    // Arrange
    const bytes = await buildDocx({ body: ['x'], header: ['h'] });
    const pkg = await loadDocx(bytes);
    const before = pkg.bytes('word/header1.xml');

    // Act
    const saved = await loadDocx(await pkg.save());

    // Assert
    expect(saved.bytes('word/header1.xml')).toEqual(before);
    expect(saved.partNames).toEqual(pkg.partNames);
  });
});

describe('ooxml text and headings', () => {
  it('should map tabs, breaks, hyphens and symbols to characters when text is read', () => {
    // Arrange
    const p = paragraph(
      '<w:p><w:r><w:t>a</w:t><w:tab/><w:t>b</w:t><w:br/><w:t>c</w:t><w:noBreakHyphen/><w:sym w:font="Symbol" w:char="0041"/></w:r>' +
        '<w:del w:id="1" w:author="x" w:date="2026-01-01T00:00:00Z"><w:r><w:delText>gone</w:delText></w:r></w:del>' +
        '<w:ins w:id="2" w:author="x" w:date="2026-01-01T00:00:00Z"><w:r><w:t>new</w:t></w:r></w:ins></w:p>',
    );

    // Act
    const after = paragraphText(p);
    const before = paragraphText(p, { deleted: true, inserted: false });

    // Assert
    expect(after).toBe('a\tb\nc‑Anew');
    expect(before).toBe('a\tb\nc‑Agone');
  });

  it('should detect headings by outline level, style name and built-in id when styles say so', async () => {
    // Arrange
    const styles = new DOMParser().parseFromString(
      `<w:styles xmlns:w="${W}">` +
        '<w:style w:styleId="Custom"><w:name w:val="My Title"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>' +
        '<w:style w:styleId="Baslik2"><w:name w:val="HEADING 2"/></w:style>' +
        '<w:style w:styleId="Derived"><w:name w:val="Derived"/><w:basedOn w:val="Custom"/></w:style>' +
        '</w:styles>',
      'application/xml',
    );
    const resolver = new HeadingResolver(styles);
    const withStyle = (id: string) => paragraph(`<w:p><w:pPr><w:pStyle w:val="${id}"/></w:pPr></w:p>`);

    // Act
    const levels = [
      resolver.levelOf(withStyle('Custom')),
      resolver.levelOf(withStyle('Baslik2')),
      resolver.levelOf(withStyle('Derived')),
      resolver.levelOf(withStyle('Heading3')),
      resolver.levelOf(withStyle('Normal')),
      resolver.levelOf(paragraph('<w:p><w:pPr><w:outlineLvl w:val="4"/></w:pPr></w:p>')),
      resolver.levelOf(paragraph('<w:p><w:pPr><w:pStyle w:val="Custom"/><w:outlineLvl w:val="9"/></w:pPr></w:p>')),
    ];

    // Assert
    expect(levels).toEqual([1, 2, 1, 3, null, 5, null]);
  });

  it('should list paragraphs and tables in document order when blocks are asked', async () => {
    // Arrange
    const pkg = await loadDocx(await buildDocx({ body: ['one', { table: [['cell']] }, 'two'] }));

    // Act
    const kinds = blocksOf(bodyOf(pkg)).map((b) => b.localName);

    // Assert
    expect(kinds).toEqual(['p', 'tbl', 'p']);
  });
});
