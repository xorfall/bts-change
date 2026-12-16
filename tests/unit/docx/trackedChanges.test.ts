import { describe, expect, it } from 'vitest';
import { readTrackedChanges, statsOf } from '../../../src/core/infrastructure/docx/index.ts';
import type { ChangeItem } from '../../../src/core/domain/models.ts';
import { buildDocx } from './docxBuilder.ts';

const rev = (id: number, author = 'Ayşe Yılmaz'): string => `w:id="${id}" w:author="${author}" w:date="2026-12-01T09:00:00Z"`;

/** Word-style body XML written by hand, as Word's compare would write it. */
const WORD_STYLE_BODY =
  // 1: heading
  '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Requirements</w:t></w:r></w:p>' +
  // 2: text moved away from here (whole paragraph, mark too)
  `<w:p><w:pPr><w:rPr><w:moveFrom ${rev(1)}/></w:rPr></w:pPr><w:moveFromRangeStart w:id="90" w:author="Ayşe Yılmaz" w:date="2026-12-01T09:00:00Z" w:name="move1"/>` +
  `<w:moveFrom ${rev(2)}><w:r><w:t>Moved sentence.</w:t></w:r></w:moveFrom><w:moveFromRangeEnd w:id="90"/></w:p>` +
  // 3: plain paragraph with a formatting change only
  `<w:p><w:r><w:rPr><w:b/><w:rPrChange ${rev(3, 'Mehmet Öz')}><w:rPr/></w:rPrChange></w:rPr><w:t>Now bold.</w:t></w:r></w:p>` +
  // 4: paragraph properties change only
  `<w:p><w:pPr><w:jc w:val="center"/><w:pPrChange ${rev(4, 'Mehmet Öz')}><w:pPr/></w:pPrChange></w:pPr><w:r><w:t>Centred.</w:t></w:r></w:p>` +
  // 5: text moved to here
  `<w:p><w:pPr><w:rPr><w:moveTo ${rev(5)}/></w:rPr></w:pPr><w:moveToRangeStart w:id="91" w:author="Ayşe Yılmaz" w:date="2026-12-01T09:00:00Z" w:name="move1"/>` +
  `<w:moveTo ${rev(6)}><w:r><w:t>Moved sentence.</w:t></w:r></w:moveTo><w:moveToRangeEnd w:id="91"/></w:p>` +
  // 6: a modification with a hyperlink and a deletion inside a field result
  `<w:p><w:r><w:t xml:space="preserve">See </w:t></w:r><w:hyperlink r:id="rIdX"><w:r><w:t>the</w:t></w:r></w:hyperlink>` +
  `<w:del ${rev(7, 'Mehmet Öz')}><w:r><w:delText xml:space="preserve"> old</w:delText></w:r></w:del>` +
  `<w:ins ${rev(8)}><w:r><w:t xml:space="preserve"> new</w:t></w:r></w:ins><w:r><w:t xml:space="preserve"> guide</w:t></w:r><w:r><w:tab/><w:t>ğüşiöç</w:t></w:r></w:p>` +
  // 7: inserted then deleted text belongs to neither version
  `<w:p><w:r><w:t xml:space="preserve">Kept </w:t></w:r><w:ins ${rev(9)}><w:del ${rev(10, 'Mehmet Öz')}><w:r><w:delText>ghost</w:delText></w:r></w:del></w:ins></w:p>` +
  // 8: a table whose second row was inserted
  `<w:tbl><w:tblGrid><w:gridCol/><w:gridCol/></w:tblGrid><w:tr><w:tc><w:p><w:r><w:t>H1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>H2</w:t></w:r></w:p></w:tc></w:tr>` +
  `<w:tr><w:trPr><w:ins ${rev(11)}/></w:trPr><w:tc><w:p><w:ins ${rev(12)}><w:r><w:t>new</w:t></w:r></w:ins></w:p></w:tc><w:tc><w:p/></w:tc></w:tr></w:tbl>` +
  // 9: a deleted paragraph
  `<w:p><w:pPr><w:rPr><w:del ${rev(13)}/></w:rPr></w:pPr><w:del ${rev(14)}><w:r><w:delText>Dropped.</w:delText></w:r></w:del></w:p>` +
  '<w:p><w:r><w:t>Last.</w:t></w:r></w:p>';

const read = async (rawBody: string): Promise<ChangeItem[]> => readTrackedChanges(await buildDocx({ rawBody }));

describe('DocxTrackedChangeReader', () => {
  it('should read moves, formatting changes, insertions and deletions when Word wrote them', async () => {
    // Arrange
    const rawBody = WORD_STYLE_BODY;

    // Act
    const items = await read(rawBody);

    // Assert
    expect(items.map((i) => ({ seq: i.seq, kind: i.kind, before: i.before, after: i.after, location: i.location, cell: i.cell }))).toEqual([
      { seq: 1, kind: 'moved', before: 'Moved sentence.', after: '', location: 'Requirements', cell: null },
      { seq: 2, kind: 'format', before: 'Now bold.', after: 'Now bold.', location: 'Requirements', cell: null },
      { seq: 3, kind: 'format', before: 'Centred.', after: 'Centred.', location: 'Requirements', cell: null },
      { seq: 4, kind: 'moved', before: '', after: 'Moved sentence.', location: 'Requirements', cell: null },
      { seq: 5, kind: 'modified', before: 'See the old guide\tğüşiöç', after: 'See the new guide\tğüşiöç', location: 'Requirements', cell: null },
      { seq: 6, kind: 'modified', before: 'Kept ', after: 'Kept ', location: 'Requirements', cell: null },
      { seq: 7, kind: 'inserted', before: '', after: 'new', location: 'Requirements', cell: 'T1 R2 C1' },
      { seq: 8, kind: 'inserted', before: '', after: '', location: 'Requirements', cell: 'T1 R2 C2' },
      { seq: 9, kind: 'deleted', before: 'Dropped.', after: '', location: 'Requirements', cell: null },
    ]);
    expect(items[1]?.authors).toEqual(['Mehmet Öz']);
    expect(items[4]?.authors).toEqual(['Mehmet Öz', 'Ayşe Yılmaz']);
    expect(items[4]?.segments).toEqual([
      { op: 'equal', text: 'See the' },
      { op: 'delete', text: ' old' },
      { op: 'insert', text: ' new' },
      { op: 'equal', text: ' guide\tğüşiöç' },
    ]);
    expect(items[6]?.container).toBe('table');
  });

  it('should count kinds and words when stats are asked', async () => {
    // Arrange
    const items = await read(WORD_STYLE_BODY);

    // Act
    const stats = statsOf(items);

    // Assert
    expect(stats).toEqual({ inserted: 2, deleted: 1, modified: 2, moved: 2, format: 2, wordsInserted: 4, wordsDeleted: 4 });
  });

  it('should return no items when the document has no tracked changes', async () => {
    // Arrange
    const bytes = await buildDocx({ body: ['Plain.', { table: [['a']] }], header: ['h'] });

    // Act
    const items = await readTrackedChanges(bytes);

    // Assert
    expect(items).toEqual([]);
  });

  it('should note a paragraph whose only change is its mark when the mark is inserted', async () => {
    // Arrange
    const rawBody = `<w:p><w:pPr><w:rPr><w:ins ${rev(1)}/></w:rPr></w:pPr><w:r><w:t>Split here</w:t></w:r></w:p><w:p><w:r><w:t>and here.</w:t></w:r></w:p>`;

    // Act
    const items = await read(rawBody);

    // Assert
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'modified', before: 'Split here', after: 'Split here', note: 'Paragraph mark inserted' });
  });

  it('should throw E-DOC-001 when the bytes are not a docx', async () => {
    // Arrange
    const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]);

    // Act
    const result = readTrackedChanges(bytes);

    // Assert
    await expect(result).rejects.toMatchObject({ code: 'E-DOC-001' });
  });
});
