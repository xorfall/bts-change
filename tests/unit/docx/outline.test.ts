/**
 * The reader's outline facts: heading numbers Word shows from a list, the caption of a table a
 * change is in, and the unchanged paragraphs around a change.
 */

import { describe, expect, it } from 'vitest';
import { readTrackedChanges } from '../../../src/core/infrastructure/docx/index.ts';
import { buildDocx } from './docxBuilder.ts';

const numbered = (style: string, level: number, text: string): string =>
  `<w:p><w:pPr><w:pStyle w:val="${style}"/><w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
const plain = (text: string): string => `<w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
const inserted = (text: string): string =>
  `<w:p><w:r><w:t xml:space="preserve">Kept </w:t></w:r><w:ins w:id="1" w:author="A" w:date="2026-01-01T00:00:00Z"><w:r><w:t>${text}</w:t></w:r></w:ins></w:p>`;
const table = (cellText: string): string =>
  `<w:tbl><w:tr><w:tc><w:p><w:ins w:id="2" w:author="A" w:date="2026-01-01T00:00:00Z"><w:r><w:t>${cellText}</w:t></w:r></w:ins></w:p></w:tc></w:tr></w:tbl>`;

describe('outline facts of tracked changes', () => {
  it('should number headings like Word when they are numbered by a list', async () => {
    // Arrange
    const body = numbered('Heading1', 0, 'Purpose') + numbered('Heading1', 0, 'Identification') + numbered('Heading2', 1, 'Document Number')
      + plain('Every document has a number.') + inserted('and a revision letter.') + plain('Next unchanged paragraph.');
    // Act
    const items = await readTrackedChanges(await buildDocx({ rawBody: body }));
    // Assert
    expect(items[0]?.location).toBe('2 Identification > 2.1 Document Number');
  });

  it('should keep the unchanged paragraphs around a change as context', async () => {
    // Arrange
    const body = numbered('Heading1', 0, 'Scope') + plain('Before it.') + inserted('new words') + plain('After it.');
    // Act
    const items = await readTrackedChanges(await buildDocx({ rawBody: body }));
    // Assert
    expect(items[0]).toMatchObject({ contextBefore: 'Before it.', contextAfter: 'After it.' });
  });

  it('should not carry context across a heading', async () => {
    // Arrange
    const body = plain('Other section text.') + numbered('Heading1', 0, 'Scope') + inserted('new words');
    // Act
    const items = await readTrackedChanges(await buildDocx({ rawBody: body }));
    // Assert
    expect(items[0]?.contextBefore ?? null).toBeNull();
    expect(items[0]?.contextAfter ?? null).toBeNull();
  });

  it('should attach the caption written before a table to the changes inside it', async () => {
    // Arrange
    const body = numbered('Heading1', 0, 'Data') + plain('Tablo 8.3 Yaşam döngüsü verileri') + table('yeni hücre');
    // Act
    const items = await readTrackedChanges(await buildDocx({ rawBody: body }));
    // Assert
    expect(items[0]).toMatchObject({ container: 'table', caption: 'Tablo 8.3 Yaşam döngüsü verileri', location: '1 Data' });
  });

  it('should leave a heading as written when it is not numbered by a list', async () => {
    // Arrange
    const body = '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>3 Rules</w:t></w:r></w:p>' + inserted('x');
    // Act
    const items = await readTrackedChanges(await buildDocx({ rawBody: body }));
    // Assert
    expect(items[0]?.location).toBe('3 Rules');
  });
});
