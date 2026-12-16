import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { sampleDocx } from '../../../tools/fake-remote/sampleDocx.ts';

describe('sampleDocx', () => {
  it('should hold headings, Turkish text, a table and heading styles when a document is made', async () => {
    // Arrange
    const spec = {
      paragraphs: [{ text: '1 Scope', style: 'Heading1' as const }, { text: 'Kapsam: çğıöşü İ & <x>' }],
      table: { rows: [['A', 'B'], ['1', '2']] },
    };

    // Act
    const zip = await JSZip.loadAsync(await sampleDocx(spec));

    // Assert
    const document = await zip.file('word/document.xml')?.async('string');
    const styles = await zip.file('word/styles.xml')?.async('string');
    expect(document).toContain('<w:pStyle w:val="Heading1"/>');
    expect(document).toContain('Kapsam: çğıöşü İ &amp; &lt;x&gt;');
    expect(document).toContain('<w:tbl>');
    expect(styles).toContain('w:styleId="Heading1"');
    expect(styles).toContain('w:styleId="Heading2"');
    expect(zip.file('[Content_Types].xml')).not.toBeNull();
  });

  it('should give the same bytes when the same document is made twice', async () => {
    // Arrange
    const spec = { paragraphs: [{ text: 'Same' }] };

    // Act
    const first = await sampleDocx(spec);
    const second = await sampleDocx(spec);

    // Assert
    expect(Buffer.from(first).equals(Buffer.from(second))).toBe(true);
  });
});
