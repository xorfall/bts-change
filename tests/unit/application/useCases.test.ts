/**
 * Use cases with faked ports: discovery filtering, sync completing commits, document ranges,
 * engine fallback, failures kept as records.
 */

import { describe, expect, it } from 'vitest';
import { buildDocumentChanges, type DocumentDeps } from '../../../src/core/application/buildDocumentChanges.ts';
import { lookInActivity, readPastedLinks, searchCodeHost } from '../../../src/core/application/commitLinks.ts';
import { discoverFindings } from '../../../src/core/application/discoverFindings.ts';
import type { DocumentChangeRecord, FindingStore } from '../../../src/core/application/findingStore.ts';
import { JobRunner } from '../../../src/core/application/jobs.ts';
import type { ArtifactStore, CodeHost, IssueTracker, RedlineEngine } from '../../../src/core/application/ports.ts';
import { defaultSettings, type Settings } from '../../../src/core/application/settings.ts';
import { syncFinding } from '../../../src/core/application/syncFinding.ts';
import type { ChangeItem, Commit, Development, Finding, IssueSummary, RepoRef } from '../../../src/core/domain/models.ts';
import { AppError } from '../../../src/core/errors.ts';

const repo: RepoRef = { projectKey: 'DOC', slug: 'documents', name: 'documents', url: '' };
const clock = { nowIso: () => '2026-12-16T10:00:00.000Z' };
const settings = (): Settings => ({ ...defaultSettings(), titlePattern: { ...defaultSettings().titlePattern, prefix: 'Sample Review', docTypes: ['ABC'] } });
const hit = (key: string, summary: string): IssueSummary => ({ key, id: key.replace(/\D/g, ''), summary, status: 'Open', updated: '', url: '' });
const commit = (id: string, ts: string, path: string, type: 'ADD' | 'MODIFY' = 'MODIFY', extra: Partial<Commit> = {}): Commit => ({
  repo, id, displayId: id, message: id, author: null, timestamp: ts, files: [{ path, changeType: type, srcPath: null }], filesComplete: true, parents: [`${id}-parent`], merge: false, url: '', ...extra,
});

/** A store that keeps what it is given in memory. */
const memoryStore = (commits: Commit[] = []) => {
  const saved: { summaries: unknown[]; documents: DocumentChangeRecord[]; development: Development | null; errors: unknown[] } = { summaries: [], documents: [], development: null, errors: [] };
  const store = {
    upsertSummaries: (hits: unknown[]) => { saved.summaries.push(...hits); },
    recordDiscovery: () => undefined,
    saveFinding: () => undefined,
    saveDevelopment: (_k: string, d: Development) => { saved.development = d; },
    saveCommitDetails: () => undefined,
    findingCommits: () => commits,
    saveDocumentChange: (r: DocumentChangeRecord) => { saved.documents.push(r); return saved.documents.length; },
    setLastError: (_k: string, e: unknown) => { saved.errors.push(e); },
    documentChange: (id: number) => ({ ...saved.documents[id - 1], id }),
    findingDetail: () => null,
    knownRepos: () => [],
  } as unknown as FindingStore;
  return { store, saved };
};

const artifacts: ArtifactStore = {
  put: async (data, suffix) => ({ digest: 'a'.repeat(64), size: data.byteLength, suffix }),
  putFile: async (_p, suffix) => ({ digest: 'b'.repeat(64), size: 1, suffix }),
  pathOf: () => '/tmp/x',
  clear: async () => 0,
  scratch: async () => '/tmp/scratch',
  release: async () => undefined,
  writeScratch: async (_s, name) => `/tmp/scratch/${name}`,
  scratchPath: (_s, name) => `/tmp/scratch/${name}`,
};

const engine = (name: string, available: boolean, fails = false): RedlineEngine & { calls: number } => {
  const e = {
    name, calls: 0,
    availability: async () => ({ available, reason: available ? 'ok' : 'not here', version: null }),
    compare: async () => { e.calls++; if (fails) throw new AppError(name === 'word' ? 'E-DOC-002' : 'E-DOC-005', 'boom'); },
  };
  return e;
};

const item: ChangeItem = { seq: 1, kind: 'modified', location: '1 Scope', container: 'body', cell: null, before: 'a b', after: 'a c', segments: [{ op: 'equal', text: 'a ' }, { op: 'delete', text: 'b' }, { op: 'insert', text: 'c' }], authors: [], note: null };

const codeHost = (overrides: Partial<CodeHost> = {}): CodeHost => ({
  commit: async (_r, id) => commit(id, '', 'x', 'MODIFY', { files: [], filesComplete: false, parents: [`${id}-parent`] }),
  changes: async () => [{ path: 'docs/A.docx', changeType: 'MODIFY', srcPath: null }],
  fileAt: async () => new Uint8Array([1, 2, 3]),
  commitsTouching: async () => [],
  listCommits: async () => [],
  pullRequestCommits: async () => [],
  pullRequestText: async () => ({ title: '', description: '' }),
  check: async () => ({}),
  ...overrides,
});

const deps = (store: FindingStore, engines: RedlineEngine[], host = codeHost()): DocumentDeps => ({
  codeHost: host, store, artifacts, engines, reader: { read: async () => [item] }, empty: { emptyOf: async () => new Uint8Array([0]) }, clock,
});

describe('discoverFindings', () => {
  it('should store matching hits and count the others when the query returns both', async () => {
    // Arrange
    const tracker = { search: async function* () { yield hit('DEMO-1', 'Sample Review ABC//AI-1'); yield hit('DEMO-2', 'Other'); } } as unknown as IssueTracker;
    const { store, saved } = memoryStore();
    // Act
    const result = await discoverFindings({ tracker, store, clock }, settings());
    // Assert
    expect(result.matched).toBe(1);
    expect(result.rejected).toEqual([{ key: 'DEMO-2', summary: 'Other', status: 'Open', url: '', reason: 'Does not start with the title prefix' }]);
    expect(saved.summaries).toHaveLength(1);
  });

  it('should refuse with E-CFG-001 when the title pattern is not set', async () => {
    // Arrange
    const { store } = memoryStore();
    // Act / Assert
    await expect(discoverFindings({ tracker: {} as IssueTracker, store, clock }, defaultSettings())).rejects.toMatchObject({ code: 'E-CFG-001' });
  });
});

describe('syncFinding', () => {
  it('should ask the code host for files and parents when the panel gave an incomplete commit', async () => {
    // Arrange
    const partial = commit('c1', '1', 'docs/A.docx', 'MODIFY', { filesComplete: false, files: [], parents: [] });
    const tracker = {
      finding: async (): Promise<Finding> => ({ key: 'DEMO-1', id: '1', summary: 'Sample Review ABC//AI-3', descriptionRaw: '|3|x|', title: null, descriptionTables: [] } as unknown as Finding),
      activities: async () => [],
      development: async (): Promise<Development> => ({ commits: [partial], pullRequests: [], branches: [], problems: [] }),
    } as unknown as IssueTracker;
    const { store, saved } = memoryStore();
    // Act
    await syncFinding({ tracker, codeHost: codeHost(), store, clock }, settings(), 'DEMO-1');
    // Assert
    expect(saved.development?.commits[0]).toMatchObject({ filesComplete: true, parents: ['c1-parent'] });
    expect(saved.development?.commits[0]?.files[0]?.path).toBe('docs/A.docx');
  });

  it('should keep the commit and say why when the code host cannot complete it', async () => {
    // Arrange
    const partial = commit('c1', '1', 'docs/A.docx', 'MODIFY', { filesComplete: false, files: [], parents: [] });
    const tracker = {
      finding: async () => ({ key: 'DEMO-1', id: '1', summary: 'x', descriptionRaw: '' } as unknown as Finding),
      activities: async () => [],
      development: async (): Promise<Development> => ({ commits: [partial], pullRequests: [], branches: [], problems: [] }),
    } as unknown as IssueTracker;
    const host = codeHost({ commit: async () => { throw new AppError('E-HOST-404', 'gone'); } });
    const { store, saved } = memoryStore();
    // Act
    const result = await syncFinding({ tracker, codeHost: host, store, clock }, settings(), 'DEMO-1');
    // Assert
    expect(result.problems[0]).toContain('E-HOST-404');
    expect(saved.development?.commits).toHaveLength(1);
  });
});

describe('links in the messages', () => {
  const BASE = 'https://code.example.test';
  const linkTo = (id: string): string => `${BASE}/projects/DOC/repos/documents/commits/${id}`;
  const setup = (comments: string[]) => {
    const withHost: Settings = { ...settings(), codeHost: { ...settings().codeHost, baseUrl: BASE } };
    const { store, saved } = memoryStore();
    const detail = {
      finding: { descriptionRaw: '', reporter: null, created: '2026-11-01T00:00:00.000Z' },
      activities: comments.map((body, i) => ({ kind: 'comment', sourceId: String(i), author: 'Alex Doe', created: '2026-11-02T00:00:00.000Z', body, changes: [], timeSpentSeconds: null })),
    };
    const links: string[] = [];
    Object.assign(store, {
      findingDetail: () => detail,
      knownRepos: () => [repo],
      linkedCommitOwners: () => new Map(),
      findingFacts: () => [{ key: 'DEMO-1', summary: '', docType: 'ABC', items: [12, 13], status: '', url: '', syncedAt: '1', created: '2026-11-01T00:00:00.000Z', updated: null, people: [], commitCount: 0, documentState: 'none' }],
      linkCommit: (_k: string, c: Commit) => { links.push(c.id); },
    });
    const host = codeHost({ commit: async (_r, id) => commit(id, '1', 'x', 'MODIFY', { files: [], filesComplete: false, parents: ['p'] }) });
    return { deps: { codeHost: host, store, clock }, settings: withHost, links, saved };
  };

  it('should put commits whose message matches the pattern first, from any file of the repository', async () => {
    // Arrange
    const { deps: d, settings: s } = setup([]);
    const say = (id: string, message: string): Commit => commit(id, '2026-11-03T00:00:00.000Z', 'x', 'MODIFY', { message });
    const onPath = [say('a1', 'Fix the ABC text (AI-12, AI-13)')];
    const anywhere = [...onPath, say('a2', 'DEMO-77 [AI-13, AI-68] Same problem elsewhere'), say('a3', 'DEMO-78 [AI-99] Other work'), say('a4', 'wip')];
    Object.assign(d.store, { documentPathsByType: () => new Map([['ABC', ['docs/ABC.docx']]]) });
    const asked: unknown[] = [];
    const host = codeHost({ changes: async () => [], listCommits: async (_r, o) => { asked.push(o.path); return o.path ? onPath : anywhere; } });
    // Act
    const byDefault = await searchCodeHost({ ...d, codeHost: host }, s, 'DEMO-1', {});
    const byText = await searchCodeHost({ ...d, codeHost: host }, s, 'DEMO-1', { message: 'WIP' });
    const without = await searchCodeHost({ ...d, codeHost: host }, s, 'DEMO-1', { message: '' });
    // Assert
    expect(byDefault.candidates.map((c) => [c.commit.id, c.matchesPattern])).toEqual([['a2', true], ['a1', false]]);
    expect(byDefault.candidates[0]?.reasons[0]?.words).toBe('Message pattern names AI-13, AI-68');
    expect([byDefault.matching, byDefault.message]).toEqual([1, '<KEY> [<ITEMS>]']);
    expect(byText.candidates[0]).toMatchObject({ commit: { id: 'a4' }, matchesPattern: true });
    expect(without.candidates.map((c) => c.commit.id)).toEqual(['a1']);
    expect(asked).toEqual(['docs/ABC.docx', null, 'docs/ABC.docx', null, 'docs/ABC.docx']);
  });

  it('should offer a commit named in a comment as clear and link nothing by itself', async () => {
    // Arrange
    const { deps: d, settings: s, links } = setup([`AI-12 düzeltildi: ${linkTo('aaaaaaa1')}`]);
    // Act
    const result = await lookInActivity(d, s, 'DEMO-1');
    // Assert
    expect(result.links.map((l) => [l.commitIds, l.clear])).toEqual([[['aaaaaaa1'], true]]);
    expect(result.candidates[0]).toMatchObject({ commit: { id: 'aaaaaaa1' } });
    expect(result.messages).toBe(2);
    expect(links).toEqual([]);
  });

  it('should not call a link clear when its line names only another finding\'s items', async () => {
    // Arrange
    const { deps: d, settings: s } = setup([`AI-40 için: ${linkTo('aaaaaaa2')}`]);
    // Act
    const result = await lookInActivity(d, s, 'DEMO-1');
    // Assert
    expect(result.links[0]?.clear).toBe(false);
  });

  it('should read the links of a pasted text, and none of another server', async () => {
    // Arrange
    const { deps: d, settings: s } = setup([]);
    // Act
    const result = await readPastedLinks(d, s, 'DEMO-1', `AI-40 ${linkTo('aaaaaaa3')}\nhttps://other.example.test/projects/DOC/repos/documents/commits/bbbbbbb1`);
    // Assert
    expect(result.links.map((l) => [l.source.kind, l.commitIds, l.clear])).toEqual([['pasted', ['aaaaaaa3'], true]]);
    expect(result.baseUrl).toBe(BASE);
  });
});

describe('buildDocumentChanges', () => {
  it('should compare from the first parent to the last linked commit and list foreign commits', async () => {
    // Arrange
    const { store, saved } = memoryStore([commit('c1', '1', 'docs/A.docx'), commit('c3', '3', 'docs/A.docx')]);
    const host = codeHost({ commitsTouching: async () => ['c3', 'c2', 'c1'] });
    // Act
    await buildDocumentChanges(deps(store, [engine('openxml', true)], host), settings(), 'DEMO-1');
    // Assert
    expect(saved.documents[0]).toMatchObject({ baseCommit: 'c1-parent', headCommit: 'c3', foreignCommits: ['c2'], status: 'ready', engine: 'openxml' });
    expect(saved.documents[0]?.stats).toMatchObject({ modified: 1, wordsInserted: 1, wordsDeleted: 1 });
  });

  it('should fall back to the built-in engine and say so when Word fails', async () => {
    // Arrange
    const { store, saved } = memoryStore([commit('c1', '1', 'docs/A.docx')]);
    const word = engine('word', true, true);
    // Act
    await buildDocumentChanges(deps(store, [word, engine('openxml', true)]), settings(), 'DEMO-1');
    // Assert
    expect(word.calls).toBe(1);
    expect(saved.documents[0]?.engine).toBe('openxml');
    expect(saved.documents[0]?.engineNote).toContain('E-DOC-002');
  });

  it('should store a failed record with its code when a version cannot be read', async () => {
    // Arrange
    const { store, saved } = memoryStore([commit('c1', '1', 'docs/A.docx')]);
    const host = codeHost({ fileAt: async () => null });
    // Act
    await buildDocumentChanges(deps(store, [engine('openxml', true)], host), settings(), 'DEMO-1');
    // Assert
    expect(saved.documents[0]?.status).toBe('failed');
    expect(saved.documents[0]?.error?.code).toBe('E-HOST-404');
  });

  it('should compare against an empty document when the work added it', async () => {
    // Arrange
    const { store, saved } = memoryStore([commit('c1', '1', 'docs/B.docx', 'ADD')]);
    // Act
    await buildDocumentChanges(deps(store, [engine('openxml', true)]), settings(), 'DEMO-1');
    // Assert
    expect(saved.documents[0]).toMatchObject({ baseCommit: null, base: null, status: 'ready' });
  });
});

describe('JobRunner', () => {
  it('should refuse a second job with E-APP-409 while one runs', () => {
    // Arrange
    const runner = new JobRunner();
    runner.start('discover', 'one', () => new Promise(() => undefined));
    // Act / Assert
    expect(() => runner.start('sync', 'two', async () => '')).toThrow(AppError);
  });

  it('should report item failures and end failed when some items failed', async () => {
    // Arrange
    const runner = new JobRunner();
    const done = new Promise<string>((resolve) => runner.onChange((j) => { if (j.state !== 'running') resolve(`${j.state}:${j.failures.length}`); }));
    // Act
    runner.start('sync', 'items', async (ctx) => { ctx.step('x', 2); ctx.fail('DEMO-1', new AppError('E-TRK-404')); ctx.advance('DEMO-1'); return 'ok'; });
    // Assert
    expect(await done).toBe('failed:1');
  });
});
