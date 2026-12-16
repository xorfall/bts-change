/** The SQLite store on a real (in-memory) database. */

import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DocumentChangeRecord } from '../../src/core/application/findingStore.ts';
import type { Commit, Development, Finding, RepoRef } from '../../src/core/domain/models.ts';
import { DEFAULT_DOCUMENT_FILTER } from '../../src/core/domain/ranges.ts';
import { SqliteFindingStore } from '../../src/core/infrastructure/store/sqliteStore.ts';

const repo: RepoRef = { projectKey: 'DOC', slug: 'documents', name: 'documents', url: 'http://x/projects/DOC/repos/documents' };
const commit = (id: string, extra: Partial<Commit> = {}): Commit => ({
  repo, id, displayId: id.slice(0, 7), message: `msg ${id}`, author: 'Alex Doe', timestamp: '2026-12-01T00:00:00.000Z',
  files: [{ path: 'docs/A.docx', changeType: 'MODIFY', srcPath: null }], filesComplete: true, parents: ['p'], merge: false, url: '', ...extra,
});
const finding = (key: string): Finding => ({
  key, id: '1', summary: 'Sample Review ABC//AI-1', status: 'Open', resolution: null, priority: 'Major', issueType: 'Task',
  components: ['C1'], labels: [], fixVersions: [], affectsVersions: [], reporter: null, assignee: null, created: '', updated: '2026-12-02T00:00:00.000Z',
  url: '', descriptionRaw: '|1|x|', descriptionHtml: '', otherFields: { Severity: 'Normal' }, title: { docType: 'ABC', items: [1], note: null }, descriptionTables: [{ header: [], rows: [['1', 'x']] }],
});
const development = (commits: Commit[]): Development => ({ commits, pullRequests: [], branches: ['feature/x'], problems: [] });
const record = (key: string, extra: Partial<DocumentChangeRecord> = {}): DocumentChangeRecord => ({
  findingKey: key, repoKey: 'DOC/documents', repoName: 'documents', path: 'docs/A.docx', basePath: null, baseCommit: 'p', headCommit: 'c1', strategy: 'commits',
  linkedCommits: ['c1'], foreignCommits: [], engine: 'openxml', engineNote: null, status: 'ready', error: null,
  stats: { inserted: 1, deleted: 0, modified: 0, moved: 0, format: 0, wordsInserted: 2, wordsDeleted: 0 },
  items: [{ seq: 1, kind: 'inserted', location: '1 Scope', container: 'body', cell: null, before: '', after: 'new text', segments: [{ op: 'insert', text: 'new text' }], authors: ['a'], note: null }],
  redline: { digest: 'c'.repeat(64), size: 10, suffix: '.docx' }, base: null, head: null, createdAt: '2026-12-16T10:00:00.000Z', ref: 'ABCD1234', ...extra,
});

let dir: string;
let store: SqliteFindingStore;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'bts-store-'));
  store = new SqliteFindingStore(path.join(dir, 'data.sqlite'), () => DEFAULT_DOCUMENT_FILTER);
  store.upsertSummaries([{ summary: { key: 'DEMO-1', id: '1', summary: 'Sample Review ABC//AI-1', status: 'Open', updated: '', url: '' }, title: { docType: 'ABC', items: [1], note: null } }], '2026-12-16T09:00:00.000Z');
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('SqliteFindingStore', () => {
  it('should list a finding as never synced when only the search knows it', () => {
    // Arrange / Act
    const row = store.listFindings({}).rows[0];
    // Assert
    expect(row).toMatchObject({ key: 'DEMO-1', docType: 'ABC', syncedAt: null, documentState: 'none' });
  });

  it('should round-trip a synced finding with its activity and development', () => {
    // Arrange
    store.saveFinding(finding('DEMO-1'), [{ kind: 'comment', sourceId: '10', author: 'Sam Roe', created: '2026-12-03T00:00:00.000Z', body: 'çğıöşü', changes: [], timeSpentSeconds: null }], '2026-12-16T10:00:00.000Z', 'REF00001');
    store.saveDevelopment('DEMO-1', development([commit('c1')]), '2026-12-16T10:00:00.000Z');
    // Act
    const detail = store.findingDetail('DEMO-1');
    // Assert
    expect(detail?.finding?.otherFields).toEqual({ Severity: 'Normal' });
    expect(detail?.activities[0]?.body).toBe('çğıöşü');
    expect(detail?.commits[0]?.documentPaths).toEqual(['docs/A.docx']);
    expect(detail?.branches).toEqual(['feature/x']);
    expect(detail?.syncRef).toBe('REF00001');
  });

  it('should keep a complete file list when a later answer lists the commit incompletely', () => {
    // Arrange
    store.saveDevelopment('DEMO-1', development([commit('c1')]), 't');
    // Act
    store.saveDevelopment('DEMO-1', development([commit('c1', { files: [], filesComplete: false, parents: [] })]), 't');
    // Assert
    expect(store.findingCommits('DEMO-1')[0]).toMatchObject({ filesComplete: true, parents: ['p'] });
  });

  it('should show the newest compare per document and keep the older ones as history', () => {
    // Arrange
    store.saveDocumentChange(record('DEMO-1', { status: 'failed', error: { code: 'E-DOC-002', title: 't', hint: 'h', detail: 'd', context: {}, ref: 'R' }, items: [] }));
    store.saveDocumentChange(record('DEMO-1'));
    // Act
    const detail = store.findingDetail('DEMO-1');
    // Assert
    expect(detail?.documents).toHaveLength(1);
    expect(detail?.documents[0]?.status).toBe('ready');
    expect(detail?.documents[0]?.items[0]?.after).toBe('new text');
    expect(store.documentHistory('DEMO-1', 'DOC/documents', 'docs/A.docx')).toHaveLength(2);
    expect(store.listFindings({}).rows[0]?.documentState).toBe('ready');
  });

  it('should filter by text, document type and document state', () => {
    // Arrange
    store.saveDocumentChange(record('DEMO-1'));
    // Act / Assert
    expect(store.listFindings({ text: 'AI-1' }).rows).toHaveLength(1);
    expect(store.listFindings({ docTypes: ['DEF'] }).rows).toHaveLength(0);
    expect(store.listFindings({ documentState: 'failed' }).rows).toHaveLength(0);
    expect(store.listFindings({}).docTypes).toEqual(['ABC']);
  });

  it('should refuse to open a database written by a newer program', () => {
    // Arrange
    store.close();
    const file = path.join(dir, 'data.sqlite');
    const raw = new DatabaseSync(file);
    raw.exec('PRAGMA user_version = 999');
    raw.close();
    // Act / Assert
    expect(() => new SqliteFindingStore(file, () => DEFAULT_DOCUMENT_FILTER)).toThrow(/E-STO-002/);
    store = new SqliteFindingStore(path.join(dir, 'other.sqlite'), () => DEFAULT_DOCUMENT_FILTER);
  });
});
