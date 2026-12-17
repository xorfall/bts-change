/** Labelled change activity documents: authors, comments, accepted changes, nothing else. */

import { describe, expect, it } from 'vitest';
import { readTrackedChanges, redlineDocx, writeChangeActivity } from '../../../src/core/infrastructure/docx/index.ts';
import { buildDocx, partText, type DocSpec } from './docxBuilder.ts';
import { viewTexts } from './revisionView.ts';

const TOOL = 'the-tool';
const redlined = async (base: DocSpec, head: DocSpec): Promise<Uint8Array> =>
  (await redlineDocx(await buildDocx(base), await buildDocx(head), { author: TOOL, date: new Date('2026-12-01T09:00:00Z') })).bytes;
const labelled = async (bytes: Uint8Array, label: (after: string, before: string) => string | null) => {
  const items = await readTrackedChanges(bytes);
  return writeChangeActivity(bytes, new Map(items.map((i) => [i.seq, label(i.after, i.before)])));
};
const commentsOf = async (bytes: Uint8Array): Promise<[string, string][]> =>
  [...(await partText(bytes, 'word/comments.xml')).matchAll(/<w:comment [^>]*w:author="([^"]*)"[^>]*>(.*?)<\/w:comment>/g)].map((m) => [m[1] as string, (m[2] as string).replace(/<[^>]+>/g, '')]);

describe('writeChangeActivity', () => {
  it('should write only the item number as author and comment when changes are labelled', async () => {
    // Arrange
    const bytes = await redlined({ body: ['First old.', 'Same.', 'Second old.'] }, { body: ['First new.', 'Same.', 'Second new.'] });
    // Act
    const result = await labelled(bytes, (after) => (after.startsWith('First') ? 'AI-12' : 'AI-13'));
    // Assert
    const xml = await partText(result.bytes, 'word/document.xml');
    expect(await commentsOf(result.bytes)).toEqual([['AI-12', 'AI-12'], ['AI-13', 'AI-13']]);
    expect(new Set([...xml.matchAll(/w:author="([^"]*)"/g)].map((m) => m[1]))).toEqual(new Set(['AI-12', 'AI-13']));
    expect(xml).not.toContain(TOOL);
    expect(xml).not.toContain('w:date=');
    expect(await partText(result.bytes, '[Content_Types].xml')).toContain('/word/comments.xml');
    expect(result.counts).toEqual({ comments: 2, marked: 2, accepted: 0 });
  });

  it('should take other work into the text without marks and keep the rest reviewable', async () => {
    // Arrange
    const base: DocSpec = { body: ['Intro.', 'Scope old.', 'To drop.', 'Item old.', 'End.'] };
    const head: DocSpec = { body: ['Intro.', 'Scope new.', 'Item new.', 'Added by others.', 'End.'] };
    const bytes = await redlined(base, head);
    // Act
    const result = await labelled(bytes, (after, before) => (after.startsWith('Item') || before.startsWith('Item') ? 'AI-1' : null));
    // Assert
    expect(await viewTexts(result.bytes, 'accept')).toEqual(['Intro.', 'Scope new.', 'Item new.', 'Added by others.', 'End.']);
    expect(await viewTexts(result.bytes, 'reject')).toEqual(['Intro.', 'Scope new.', 'Item old.', 'Added by others.', 'End.']);
    expect((await readTrackedChanges(result.bytes)).map((i) => i.after)).toEqual(['Item new.']);
    expect(result.counts.accepted).toBeGreaterThan(0);
  });

  it('should share one comment between neighbouring changes of one item', async () => {
    // Arrange
    const bytes = await redlined({ body: ['A.', 'Z.'] }, { body: ['A.', 'New one.', 'New two.', { table: [['c1', 'c2']] }, 'Z.'] });
    // Act
    const result = await labelled(bytes, () => 'AI-3');
    // Assert
    expect(result.counts.comments).toBe(1);
    const xml = await partText(result.bytes, 'word/document.xml');
    expect(xml.match(/<w:commentRangeStart /g)).toHaveLength(1);
    expect(xml.match(/<w:commentReference /g)).toHaveLength(1);
  });

  it('should drop a table row other work deleted and keep one an item inserted', async () => {
    // Arrange
    const bytes = await redlined({ body: ['T:', { table: [['keep', '1'], ['gone', '2']] }, 'E.'] }, { body: ['T:', { table: [['keep', '1'], ['fresh', '3']] }, 'E.'] });
    const items = await readTrackedChanges(bytes);
    // Act
    const all = await writeChangeActivity(bytes, new Map(items.map((i) => [i.seq, null])));
    const mine = await writeChangeActivity(bytes, new Map(items.map((i) => [i.seq, 'AI-5'])));
    // Assert
    expect(await readTrackedChanges(all.bytes)).toEqual([]);
    expect(await viewTexts(all.bytes, 'reject')).toEqual(['T:', 'keep', '1', 'fresh', '3', 'E.']);
    expect(await viewTexts(mine.bytes, 'reject')).toEqual(['T:', 'keep', '1', 'gone', '2', 'E.']);
  });

  it('should keep the comments the document had and number its own after them', async () => {
    // Arrange
    const body = (text: string): DocSpec => ({ body: [{ runs: ['Noted ', { comment: 'Author note' }] }, text] });
    const bytes = await redlined(body('old text'), body('new text'));
    // Act
    const result = await labelled(bytes, () => 'AI-9');
    // Assert
    const comments = await commentsOf(result.bytes);
    expect(comments.map(([, text]) => text)).toEqual(['Author note', 'AI-9']);
    const ids = [...(await partText(result.bytes, 'word/comments.xml')).matchAll(/<w:comment [^>]*w:id="(\d+)"/g)].map((m) => m[1]);
    expect(new Set(ids).size).toBe(2);
  });

  it('should turn moves into plain changes when some changes are accepted', async () => {
    // Arrange
    const rev = (id: number): string => `w:id="${id}" w:author="${TOOL}" w:date="2026-12-01T09:00:00Z"`;
    const bytes = await buildDocx({ rawBody:
      `<w:p><w:moveFromRangeStart ${rev(90)} w:name="m1"/><w:moveFrom ${rev(1)}><w:r><w:t>Moved.</w:t></w:r></w:moveFrom><w:moveFromRangeEnd w:id="90"/><w:r><w:t>Rest.</w:t></w:r></w:p>` +
      `<w:p><w:moveToRangeStart ${rev(91)} w:name="m1"/><w:moveTo ${rev(2)}><w:r><w:t>Moved.</w:t></w:r></w:moveTo><w:moveToRangeEnd w:id="91"/><w:r><w:t>Other.</w:t></w:r></w:p>` });
    // Act
    const result = await writeChangeActivity(bytes, new Map([[1, 'AI-2'], [2, null]]));
    // Assert
    const xml = await partText(result.bytes, 'word/document.xml');
    expect(xml).not.toContain('move');
    expect(xml).toContain('<w:delText>Moved.</w:delText>');
    expect(await viewTexts(result.bytes, 'accept')).toEqual(['Rest.', 'Moved.Other.']);
  });

  it('should name every label of a drawing once in its comment and sign its fallback copy', async () => {
    // Arrange
    const rev = (id: number): string => `w:id="${id}" w:author="${TOOL}" w:date="2026-12-01T09:00:00Z"`;
    const box = (id: number, text: string): string => `<w:txbxContent><w:p><w:ins ${rev(id)}><w:r><w:t>${text}</w:t></w:r></w:ins></w:p></w:txbxContent>`;
    const bytes = await buildDocx({ rawBody: `<w:p><w:r><w:t>Figure:</w:t></w:r></w:p><w:p><w:ins ${rev(1)}><w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing>${box(2, 'One')}${box(3, 'Two')}</w:drawing></mc:Choice>` +
      `<mc:Fallback><w:pict>${box(4, 'One')}${box(5, 'Two')}</w:pict></mc:Fallback></mc:AlternateContent></w:r></w:ins></w:p><w:p/>` });
    const items = await readTrackedChanges(bytes);
    // Act
    const result = await writeChangeActivity(bytes, new Map([[1, 'AI-1'], [2, 'AI-1, AI-2'], [3, 'AI-2']]));
    // Assert
    expect(items.map((i) => [i.seq, i.after, i.holder])).toEqual([[1, '', undefined], [2, 'One', 1], [3, 'Two', 1]]);
    expect(await commentsOf(result.bytes)).toEqual([['AI-1, AI-2', 'AI-1, AI-2']]);
    expect(await partText(result.bytes, 'word/document.xml')).not.toContain(TOOL);
  });

  it('should refuse a change without a label with E-DOC-006', async () => {
    // Arrange
    const bytes = await redlined({ body: ['a'] }, { body: ['b'] });
    // Act / Assert
    await expect(writeChangeActivity(bytes, new Map())).rejects.toMatchObject({ code: 'E-DOC-006' });
  });
});
