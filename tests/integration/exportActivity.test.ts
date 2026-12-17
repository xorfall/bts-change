/**
 * Change activity of one document worked on by several findings: joined into one file when one
 * version holds them all, a file of its own for work on an unmerged branch. Real documents, the
 * built-in engine and an in-memory database; only the code host is faked.
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildDocumentChanges } from '../../src/core/application/buildDocumentChanges.ts';
import { unlinkCommits } from '../../src/core/application/commitLinks.ts';
import { exportActivity, exportList, type ExportDeps } from '../../src/core/application/exportActivity.ts';
import type { CodeHost } from '../../src/core/application/ports.ts';
import { defaultSettings, type Settings } from '../../src/core/application/settings.ts';
import type { Commit, RepoRef } from '../../src/core/domain/models.ts';
import { DocxChangeActivityWriter, DocxTrackedChangeReader, makeEmptyBase, OpenXmlRedlineEngine, readTrackedChanges } from '../../src/core/infrastructure/docx/index.ts';
import { DiskExportFolder } from '../../src/core/infrastructure/store/exportFolder.ts';
import { FileArtifactStore } from '../../src/core/infrastructure/store/fileArtifactStore.ts';
import { SqliteFindingStore } from '../../src/core/infrastructure/store/sqliteStore.ts';
import { buildDocx } from '../unit/docx/docxBuilder.ts';

const PATH = 'docs/ABC.docx';
const repo: RepoRef = { projectKey: 'DOC', slug: 'documents', name: 'documents', url: '' };
const settings: Settings = { ...defaultSettings(), titlePattern: { ...defaultSettings().titlePattern, prefix: 'Sample Review', docTypes: ['ABC'] }, compare: { ...defaultSettings().compare, engine: 'openxml' } };
const ctx = { step: () => undefined, advance: () => undefined, fail: () => undefined, note: () => undefined };

/** Versions: id -> [parent, scope, inputs, outputs]. */
const VERSIONS: Record<string, [string | null, string, string, string, string[]?]> = {
  c0: [null, 'The scope is narrow.', 'Inputs are listed.', 'Outputs are stored.'],
  c1: ['c0', 'The scope is narrow.', 'Inputs are listed by number.', 'Outputs are stored.'],
  c2: ['c1', 'The scope is wide.', 'Inputs are listed by number.', 'Outputs are stored.'],
  c3: ['c2', 'The scope is wide.', 'Inputs are listed by number and date.', 'Outputs are stored for ten years.'],
  d4: ['c3', 'The scope is wide.', 'Inputs are listed by number and date.', 'Outputs are stored for ten years.', ['Source Code', 'Cases']],
  b1: ['c0', 'The scope is narrow.', 'Inputs are listed.', 'Outputs are archived elsewhere.'],
};
const ancestors = (id: string | null): string[] => (id ? [id, ...ancestors(VERSIONS[id]![0])] : []);
const commit = (id: string): Commit => ({
  repo, id, displayId: id, message: id, author: null, timestamp: `2026-11-0${Object.keys(VERSIONS).indexOf(id) + 1}T00:00:00.000Z`,
  files: [{ path: PATH, changeType: 'MODIFY', srcPath: null }], filesComplete: true, parents: VERSIONS[id]![0] ? [VERSIONS[id]![0] as string] : [], merge: false, url: '',
});

/** Paragraphs as raw XML, then a drawing with a text box per text. */
const withDrawing = (paragraphs: readonly { readonly text: string; readonly heading?: boolean }[], boxes: readonly string[]): string =>
  paragraphs.map((p) => `<w:p>${p.heading ? '<w:pPr><w:pStyle w:val="Heading1"/></w:pPr>' : ''}<w:r><w:t>${p.text}</w:t></w:r></w:p>`).join('') +
  `<w:p><w:r><w:drawing>${boxes.map((b) => `<w:txbxContent><w:p><w:r><w:t>${b}</w:t></w:r></w:p></w:txbxContent>`).join('')}</w:drawing></w:r></w:p><w:p><w:r><w:t>End.</w:t></w:r></w:p>`;

const codeHost = {
  commit: async (_r: RepoRef, id: string) => commit(id),
  fileAt: async (_r: RepoRef, _p: string, id: string) => {
    const [, scope, inputs, outputs, boxes] = VERSIONS[id]!;
    if (boxes) {
      return buildDocx({ rawBody: withDrawing([{ text: 'Scope', heading: true }, { text: scope }, { text: 'Inputs', heading: true }, { text: inputs }, { text: 'Outputs', heading: true }, { text: outputs }], boxes) });
    }
    return buildDocx({ body: [{ heading: 1, text: 'Scope' }, scope, { heading: 1, text: 'Inputs' }, inputs, { heading: 1, text: 'Outputs' }, outputs] });
  },
  commitsTouching: async (_r: RepoRef, _p: string, since: string | null, until: string) => ancestors(until).filter((id) => !ancestors(since).includes(id)),
  listCommits: async () => [commit('c3')],
} as unknown as CodeHost;

let dir: string;
let store: SqliteFindingStore;
let deps: ExportDeps;

const finding = async (key: string, items: number[], commits: string[]): Promise<void> => {
  store.upsertSummaries([{ summary: { key, id: key, summary: key, status: 'Open', updated: '', url: '' }, title: { docType: 'ABC', items, note: null } }], '2026-11-01T00:00:00.000Z');
  store.saveDevelopment(key, { commits: commits.map(commit), pullRequests: [], branches: [], problems: [] }, '2026-11-01T00:00:00.000Z');
  await buildDocumentChanges(deps, settings, key);
};
const authorsByText = async (file: string): Promise<Record<string, string>> =>
  Object.fromEntries((await readTrackedChanges(new Uint8Array(readFileSync(path.join(dir, file))))).map((i) => [i.after, i.authors.join('|')]));

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'bts-change-activity-'));
  store = new SqliteFindingStore(':memory:', () => settings.documents);
  deps = {
    codeHost, store, artifacts: new FileArtifactStore(path.join(dir, 'data')), engines: [new OpenXmlRedlineEngine()], reader: new DocxTrackedChangeReader(),
    empty: { emptyOf: (b) => makeEmptyBase(b) }, clock: { nowIso: () => '2026-12-17T10:00:00.000Z' }, writer: new DocxChangeActivityWriter(), folder: new DiskExportFolder(),
  };
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('exportActivity', () => {
  it('should join the findings of a document into one file and name every item of a shared paragraph', async () => {
    // Arrange
    await finding('DEMO-1', [12], ['c1']);
    await finding('DEMO-2', [20], ['c3']);
    const ids = exportList(store).documents.map((d) => d.id);
    // Act
    const result = await exportActivity(deps, settings, ids, dir, ctx);
    // Assert
    expect(result.files).toHaveLength(1);
    expect(result.files[0]).toMatchObject({ findings: ['DEMO-1', 'DEMO-2'], items: [12, 20], otherWork: 1, untied: 0, error: null });
    expect(await authorsByText('ABC - change activity.docx')).toEqual({
      'Inputs are listed by number and date.': 'AI-12, AI-20',
      'Outputs are stored for ten years.': 'AI-20',
    });
  });

  it('should give work on an unmerged branch a file of its own', async () => {
    // Arrange
    await finding('DEMO-1', [12], ['c1']);
    await finding('DEMO-2', [20], ['c3']);
    await finding('DEMO-3', [31], ['b1']);
    const ids = exportList(store).documents.map((d) => d.id);
    // Act
    const result = await exportActivity(deps, settings, ids, dir, ctx);
    // Assert
    expect(result.files.map((f) => [f.file, f.items])).toEqual([['ABC - change activity.docx', [12, 20]], ['ABC - change activity - DEMO-3.docx', [31]]]);
    expect(await authorsByText('ABC - change activity - DEMO-3.docx')).toEqual({ 'Outputs are archived elsewhere.': 'AI-31' });
  });

  it('should name the item of a new drawing when several findings changed the document', async () => {
    // Arrange
    await finding('DEMO-1', [12], ['c1']);
    await finding('DEMO-4', [32], ['d4']);
    const ids = exportList(store).documents.map((d) => d.id);
    // Act
    const result = await exportActivity(deps, settings, ids, dir, ctx);
    // Assert
    expect(result.files).toHaveLength(1);
    expect(result.files[0]).toMatchObject({ items: [12, 32], untied: 0, error: null });
    const items = await readTrackedChanges(new Uint8Array(readFileSync(path.join(dir, 'ABC - change activity.docx'))));
    expect(items.filter((i) => i.note === 'Object inserted').map((i) => i.authors)).toEqual([['AI-32']]);
  });

  it('should say which findings wait and which were linked after their compare', async () => {
    // Arrange
    await finding('DEMO-1', [12], ['c1']);
    await finding('DEMO-9', [40], []);
    store.linkCommit('DEMO-1', commit('c3'), '2026-12-01T00:00:00.000Z', null, []);
    // Act
    const list = exportList(store);
    // Assert
    expect(list.documents[0]?.stale).toEqual(['DEMO-1']);
    expect(list.waiting.map((w) => [w.key, w.reason])).toEqual([['DEMO-9', 'notsynced']]);
  });
});

describe('unlinkCommits', () => {
  it('should say a new compare is needed when no compare shows the remaining commits', async () => {
    // Arrange
    await finding('DEMO-1', [12], ['c1']);
    store.linkCommit('DEMO-1', commit('c2'), '2026-12-01T00:00:00.000Z', null, []);
    await buildDocumentChanges(deps, settings, 'DEMO-1');
    store.linkCommit('DEMO-1', commit('c3'), '2026-12-01T00:00:00.000Z', null, []);
    await buildDocumentChanges(deps, settings, 'DEMO-1');
    // Act
    const result = await unlinkCommits({ store }, settings, 'DEMO-1', [{ repo: 'DOC/documents', id: 'c2' }]);
    // Assert: only the compare of c1 alone is left, and c3 is still linked.
    expect(result).toEqual({ removedCompares: 2, compareNeeded: true });
    expect(store.findingDetail('DEMO-1')?.documents[0]?.linkedCommits).toEqual(['c1']);
  });

  it('should take back the chosen commits together and keep the others', async () => {
    // Arrange
    await finding('DEMO-1', [12], ['c1']);
    for (const id of ['c2', 'c3']) store.linkCommit('DEMO-1', commit(id), '2026-12-01T00:00:00.000Z', null, []);
    await buildDocumentChanges(deps, settings, 'DEMO-1');
    // Act
    const result = await unlinkCommits({ store }, settings, 'DEMO-1', [{ repo: 'DOC/documents', id: 'c2' }, { repo: 'DOC/documents', id: 'c3' }]);
    // Assert
    expect(result).toEqual({ removedCompares: 1, compareNeeded: false });
    expect(store.findingCommits('DEMO-1').map((c) => c.id)).toEqual(['c1']);
    expect(store.findingDetail('DEMO-1')?.documents[0]?.linkedCommits).toEqual(['c1']);
  });

  it('should leave no document when the only commit is unlinked', async () => {
    // Arrange
    await finding('DEMO-1', [12], []);
    store.linkCommit('DEMO-1', commit('c1'), '2026-12-01T00:00:00.000Z', null, []);
    await buildDocumentChanges(deps, settings, 'DEMO-1');
    // Act
    const result = await unlinkCommits({ store }, settings, 'DEMO-1', [{ repo: 'DOC/documents', id: 'c1' }]);
    // Assert
    expect(result).toEqual({ removedCompares: 1, compareNeeded: false });
    expect(store.findingDetail('DEMO-1')?.documents).toEqual([]);
  });

  it('should keep the compares of a commit the tracker links too', async () => {
    // Arrange
    await finding('DEMO-1', [12], ['c1']);
    store.linkCommit('DEMO-1', commit('c1'), '2026-12-01T00:00:00.000Z', null, []);
    // Act
    const result = await unlinkCommits({ store }, settings, 'DEMO-1', [{ repo: 'DOC/documents', id: 'c1' }]);
    // Assert
    expect(result.removedCompares).toBe(0);
    expect(store.findingDetail('DEMO-1')?.documents).toHaveLength(1);
  });
});
