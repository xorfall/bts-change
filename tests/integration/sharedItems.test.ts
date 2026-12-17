/**
 * One review item answered by several findings, one finding opened for several items, and work
 * on the same problem in another document: what the item shows and what the export writes.
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { aiFocus, assignChange, type AiFocus } from '../../src/core/application/aiView.ts';
import { buildDocumentChanges } from '../../src/core/application/buildDocumentChanges.ts';
import { exportActivity, exportList, type ExportDeps } from '../../src/core/application/exportActivity.ts';
import type { CodeHost } from '../../src/core/application/ports.ts';
import { defaultSettings, type Settings } from '../../src/core/application/settings.ts';
import type { Commit, RepoRef } from '../../src/core/domain/models.ts';
import { DocxChangeActivityWriter, DocxTrackedChangeReader, makeEmptyBase, OpenXmlRedlineEngine, readTrackedChanges } from '../../src/core/infrastructure/docx/index.ts';
import { DiskExportFolder } from '../../src/core/infrastructure/store/exportFolder.ts';
import { FileArtifactStore } from '../../src/core/infrastructure/store/fileArtifactStore.ts';
import { SqliteFindingStore } from '../../src/core/infrastructure/store/sqliteStore.ts';
import { buildDocx } from '../unit/docx/docxBuilder.ts';

const ABC = 'docs/ABC.docx';
const XYZ = 'docs/XYZ.docx';
const AT = '2026-12-17T10:00:00.000Z';
const repo: RepoRef = { projectKey: 'DOC', slug: 'documents', name: 'documents', url: '' };
const settings: Settings = { ...defaultSettings(), titlePattern: { ...defaultSettings().titlePattern, prefix: 'Sample Review', docTypes: ['ABC', 'XYZ'] }, compare: { ...defaultSettings().compare, engine: 'openxml' } };
const ctx = { step: () => undefined, advance: () => undefined, fail: () => undefined, note: () => undefined };

/** c1: AI-63 alone. c2: AI-63 and AI-68 in the same document. c3: the same two in another one. */
const TEXTS: Record<string, { parent: string | null; files: string[]; abc: [string, string, string]; xyz: string }> = {
  c0: { parent: null, files: [], abc: ['Inputs are listed.', 'Outputs are stored.', 'The scope is narrow.'], xyz: 'Archives are stored.' },
  c1: { parent: 'c0', files: [ABC], abc: ['Inputs are listed by number.', 'Outputs are stored.', 'The scope is narrow.'], xyz: 'Archives are stored.' },
  c2: { parent: 'c1', files: [ABC], abc: ['Inputs are listed by number and date.', 'Outputs are stored for ten years.', 'The scope is wide.'], xyz: 'Archives are stored.' },
  c3: { parent: 'c2', files: [XYZ], abc: ['Inputs are listed by number and date.', 'Outputs are stored for ten years.', 'The scope is wide.'], xyz: 'Archives are stored for ten years.' },
};
const commit = (id: string): Commit => ({
  repo, id, displayId: id, message: id, author: null, timestamp: `2026-11-0${id[1]}T00:00:00.000Z`, files: TEXTS[id]!.files.map((p) => ({ path: p, changeType: 'MODIFY' as const, srcPath: null })),
  filesComplete: true, parents: TEXTS[id]!.parent ? [TEXTS[id]!.parent as string] : [], merge: false, url: '',
});
const ancestors = (id: string | null): string[] => (id ? [id, ...ancestors(TEXTS[id]!.parent)] : []);
const codeHost = {
  commit: async (_r: RepoRef, id: string) => commit(id),
  fileAt: async (_r: RepoRef, file: string, id: string) => {
    const { abc, xyz } = TEXTS[id]!;
    return buildDocx({ body: file === ABC
      ? [{ heading: 1, text: '1 Scope' }, abc[2], { heading: 1, text: '2 Inputs' }, abc[0], { heading: 1, text: '3 Outputs' }, abc[1]]
      : [{ heading: 1, text: '2 Archive' }, xyz] });
  },
  commitsTouching: async (_r: RepoRef, file: string, since: string | null, until: string) => ancestors(until).filter((id) => !ancestors(since).includes(id) && TEXTS[id]!.files.includes(file)),
  listCommits: async () => [commit('c3')],
} as unknown as CodeHost;

let dir: string;
let store: SqliteFindingStore;
let deps: ExportDeps;

const finding = async (key: string, docType: string, items: number[], commits: string[]): Promise<void> => {
  store.upsertSummaries([{ summary: { key, id: key, summary: key, status: 'Open', updated: '', url: '' }, title: { docType, items, note: null } }], AT);
  store.saveDevelopment(key, { commits: commits.map(commit), pullRequests: [], branches: [], problems: [] }, AT);
  await buildDocumentChanges(deps, settings, key);
};
let row = 0;
const sheetItem = (docType: string, itemNo: number, section: string) => ({
  docType, itemNo, section, project: '', documentName: '', documentNumber: '', reviewer: '', comment: 'c', response: '', extra: {}, firstRow: ++row, lastRow: row, parts: [],
});
const focusOf = (itemNo: number): AiFocus => {
  const focus = aiFocus(store, 'AI-', 'ABC', itemNo);
  if (!focus) throw new Error('no item');
  return focus;
};
const texts = (changes: AiFocus['matched']): string[] => changes.map((m) => m.item.after);
const authorsByText = async (file: string): Promise<Record<string, string>> =>
  Object.fromEntries((await readTrackedChanges(new Uint8Array(readFileSync(path.join(dir, file))))).map((i) => [i.after, i.authors.join('|')]));

beforeEach(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'bts-change-shared-'));
  store = new SqliteFindingStore(':memory:', () => settings.documents);
  deps = {
    codeHost, store, artifacts: new FileArtifactStore(path.join(dir, 'data')), engines: [new OpenXmlRedlineEngine()], reader: new DocxTrackedChangeReader(),
    empty: { emptyOf: (b) => makeEmptyBase(b) }, clock: { nowIso: () => AT }, writer: new DocxChangeActivityWriter(), folder: new DiskExportFolder(),
  };
  store.saveReviewImport({
    at: AT, fileName: 'r.xlsx', fileDigest: 'd', sheet: 's', docType: 'ABC', headerRow: 0, mapping: { fields: {}, extra: [] } as never,
    items: [sheetItem('ABC', 63, '2 Inputs'), sheetItem('ABC', 68, '3 Outputs')], changes: [], problems: [], ref: null,
  });
  await finding('DEMO-1', 'ABC', [63], ['c1']);
  await finding('DEMO-2', 'ABC', [63, 68], ['c2', 'c3']);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('a review item answered by several findings', () => {
  it('should show the changes of both findings in its section and keep the shared ones apart', () => {
    // Act
    const focus = focusOf(63);
    // Assert
    expect(focus.row.findings.map((f) => [f.key, f.items.map((i) => i.itemNo)])).toEqual([['DEMO-1', [63]], ['DEMO-2', [63, 68]]]);
    expect(focus.matched.map((m) => [m.item.after, m.findings])).toEqual([['Inputs are listed by number.', ['DEMO-1']], ['Inputs are listed by number and date.', ['DEMO-2']]]);
    expect(focus.open.map((m) => [m.item.after, m.assignment.basis, m.otherDocument])).toEqual([['The scope is wide.', 'shared', false], ['Archives are stored for ten years.', 'shared', true]]);
    expect(texts(focusOf(68).matched)).toEqual(['Outputs are stored for ten years.']);
  });

  it('should follow the user\'s choice, and forget it when it is taken back', () => {
    // Arrange
    const shared = focusOf(63).open[0]!;
    const choose = (items: { docType: string; itemNo: number }[] | null): void => assignChange(store, AT, shared.documentId, shared.item.seq, shared.findings, items);
    // Act
    choose([{ docType: 'ABC', itemNo: 68 }]);
    const chosen = { of63: texts(focusOf(63).open), of68: texts(focusOf(68).matched) };
    choose(null);
    // Assert
    expect(chosen).toEqual({ of63: ['Archives are stored for ten years.'], of68: ['The scope is wide.', 'Outputs are stored for ten years.'] });
    expect(texts(focusOf(63).open)).toContain('The scope is wide.');
  });

  it('should say the change was chosen when none is in the item\'s section', () => {
    // Arrange
    store.saveReviewImport({
      at: AT, fileName: 'r3.xlsx', fileDigest: 'f', sheet: 's', docType: 'ABC', headerRow: 0, mapping: { fields: {}, extra: [] } as never,
      items: [sheetItem('ABC', 63, '7 Nowhere'), sheetItem('ABC', 68, '3 Outputs')], changes: [], problems: [], ref: null,
    });
    const before = focusOf(63);
    const shared = before.open[0]!;
    // Act
    assignChange(store, AT, shared.documentId, shared.item.seq, shared.findings, [{ docType: 'ABC', itemNo: 63 }]);
    // Assert
    expect([before.row.state, focusOf(63).row.state]).toEqual(['elsewhere', 'chosen']);
  });

  it('should keep the choice when the documents are compared again', async () => {
    // Arrange
    const shared = focusOf(63).open[0]!;
    assignChange(store, AT, shared.documentId, shared.item.seq, shared.findings, [{ docType: 'ABC', itemNo: 63 }]);
    // Act
    await buildDocumentChanges(deps, settings, 'DEMO-2');
    // Assert
    expect(texts(focusOf(63).matched)).toContain('The scope is wide.');
  });

  it('should write the one item where it is known and both where it is not', async () => {
    // Arrange
    const ids = exportList(store).documents.map((d) => d.id);
    // Act
    const result = await exportActivity(deps, settings, ids, dir, ctx);
    // Assert
    expect(result.files.map((f) => [f.file, f.untied, f.error])).toEqual([['ABC - change activity.docx', 0, null], ['XYZ - change activity.docx', 0, null]]);
    expect(await authorsByText('ABC - change activity.docx')).toEqual({
      'The scope is wide.': 'AI-63, AI-68', 'Inputs are listed by number and date.': 'AI-63', 'Outputs are stored for ten years.': 'AI-68',
    });
    expect(await authorsByText('XYZ - change activity.docx')).toEqual({ 'Archives are stored for ten years.': 'AI-63, AI-68' });
  });

  it('should write the user\'s choice into the export', async () => {
    // Arrange
    const shared = focusOf(63).open[0]!;
    assignChange(store, AT, shared.documentId, shared.item.seq, shared.findings, [{ docType: 'ABC', itemNo: 68 }]);
    // Act
    await exportActivity(deps, settings, exportList(store).documents.map((d) => d.id), dir, ctx);
    // Assert
    expect((await authorsByText('ABC - change activity.docx'))['The scope is wide.']).toBe('AI-68');
  });

  it('should connect a finding opened with another document type to the item it means', async () => {
    // Arrange
    await finding('DEMO-3', 'XYZ', [68], ['c3']);
    // Act
    const focus = focusOf(68);
    // Assert
    expect(focus.row.findings.map((f) => f.key)).toEqual(['DEMO-2', 'DEMO-3']);
    expect(focus.open.find((m) => m.path === XYZ)).toMatchObject({ otherDocument: true, findings: ['DEMO-2', 'DEMO-3'] });
  });

  it('should name the type when the number means another item in that document', async () => {
    // Arrange
    store.saveReviewImport({
      at: AT, fileName: 'r2.xlsx', fileDigest: 'e', sheet: 's', docType: 'ABC', headerRow: 0, mapping: { fields: {}, extra: [] } as never,
      items: [sheetItem('ABC', 63, '2 Inputs'), sheetItem('ABC', 68, '3 Outputs'), sheetItem('XYZ', 63, '9 Other')], changes: [], problems: [], ref: null,
    });
    // Act
    await exportActivity(deps, settings, exportList(store).documents.map((d) => d.id), dir, ctx);
    // Assert
    expect(Object.values(await authorsByText('XYZ - change activity.docx'))).toEqual(['ABC AI-63, AI-68']);
  });
});
