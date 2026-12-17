/**
 * The investigation before an export: real documents, the built-in engine, an in-memory
 * database; the code host and the agent are scripted.
 */

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildDocumentChanges } from '../../src/core/application/buildDocumentChanges.ts';
import { exportActivity, exportList, type ExportDeps } from '../../src/core/application/exportActivity.ts';
import { investigateChanges, type InvestigationMode } from '../../src/core/application/investigateChanges.ts';
import { InvestigationBoard } from '../../src/core/application/investigationBoard.ts';
import type { CodeHost, Investigator } from '../../src/core/application/ports.ts';
import { defaultSettings, type Settings } from '../../src/core/application/settings.ts';
import type { Commit, RepoRef } from '../../src/core/domain/models.ts';
import { AppError } from '../../src/core/errors.ts';
import { DocxChangeActivityWriter, DocxTextReader, DocxTrackedChangeReader, makeEmptyBase, OpenXmlRedlineEngine, readTrackedChanges } from '../../src/core/infrastructure/docx/index.ts';
import { DiskExportFolder } from '../../src/core/infrastructure/store/exportFolder.ts';
import { FileArtifactStore } from '../../src/core/infrastructure/store/fileArtifactStore.ts';
import { SqliteFindingStore } from '../../src/core/infrastructure/store/sqliteStore.ts';
import { buildDocx } from '../unit/docx/docxBuilder.ts';

const PATH = 'docs/ABC.docx';
const AT = '2026-12-17T10:00:00.000Z';
const repo: RepoRef = { projectKey: 'DOC', slug: 'documents', name: 'documents', url: '' };
const settings: Settings = { ...defaultSettings(), titlePattern: { ...defaultSettings().titlePattern, prefix: 'Sample Review', docTypes: ['ABC'] }, compare: { ...defaultSettings().compare, engine: 'openxml' } };

const TEXTS: Record<string, [string, string, string]> = {
  c0: ['The scope is narrow.', 'Inputs are listed.', 'Outputs are stored.'],
  c1: ['The scope is wide.', 'Inputs are listed by number.', 'Outputs are stored for ten years.'],
};
const commit = (id: string): Commit => ({
  repo, id, displayId: id, message: 'Answers the review', author: null, timestamp: '2026-11-02T00:00:00.000Z',
  files: [{ path: PATH, changeType: 'MODIFY', srcPath: null }], filesComplete: true, parents: id === 'c1' ? ['c0'] : [], merge: false, url: '',
});
const codeHost = {
  commit: async (_r: RepoRef, id: string) => commit(id),
  fileAt: async (_r: RepoRef, _p: string, id: string) => {
    const [scope, inputs, outputs] = TEXTS[id]!;
    return buildDocx({ body: [{ heading: 1, text: 'Scope' }, scope, { heading: 1, text: 'Inputs' }, inputs, { heading: 1, text: 'Outputs' }, outputs] });
  },
  commitsTouching: async () => ['c1'],
  listCommits: async () => [commit('c1')],
  pullRequestText: async () => ({ title: 'Review', description: 'AI-12 asks for a wide scope.' }),
} as unknown as CodeHost;

/** An agent that answers from a script and remembers what it was given. */
class ScriptedAgent implements Investigator {
  readonly prompts: string[] = [];
  readonly forgotten: string[] = [];
  files: Record<string, string> = {};
  replies: (string | Error)[];
  onAsk: () => void = () => undefined;

  constructor(...replies: (string | Error)[]) {
    this.replies = replies;
  }

  async availability() {
    return { available: true, reason: 'found', version: '1' };
  }

  async ask({ folder, prompt, signal }: Parameters<Investigator['ask']>[0]) {
    this.prompts.push(prompt);
    this.files = Object.fromEntries(readdirSync(folder).map((name) => [name, readFileSync(path.join(folder, name), 'utf8')]));
    this.onAsk();
    if (signal.aborted) throw new AppError('E-AGT-005');
    const reply = this.replies.shift() ?? '';
    if (reply instanceof Error) throw reply;
    return { text: reply, session: 'ses_1', usage: { modelCalls: 1, tokens: 100 } };
  }

  async forget(_folder: string, session: string) {
    this.forgotten.push(session);
  }
}

const answers = (...list: [number, string[], string?][]): string => JSON.stringify({ answers: list.map(([change, items, confidence = 'high']) => ({ change, items, confidence, why: 'Because.' })) });

let dir: string;
let store: SqliteFindingStore;
let deps: ExportDeps;
let board: InvestigationBoard;
let failures: string[];
const ctx = { step: () => undefined, advance: () => undefined, fail: (key: string) => { failures.push(key); }, note: () => undefined };

const investigate = (agent: Investigator, signal = new AbortController().signal, mode: InvestigationMode = 'new') =>
  investigateChanges({ ...deps, investigator: agent, text: new DocxTextReader() }, settings, exportList(store).documents.map((d) => d.id), mode, board, ctx, signal);
const exported = async () => {
  const result = await exportActivity(deps, settings, exportList(store).documents.map((d) => d.id), dir, ctx, board.accepted());
  const file = result.files[0]!;
  const items = await readTrackedChanges(new Uint8Array(readFileSync(path.join(dir, file.file as string))));
  return { file, authors: items.map((i) => i.authors.join('|')) };
};

beforeEach(async () => {
  failures = [];
  board = new InvestigationBoard();
  dir = mkdtempSync(path.join(os.tmpdir(), 'bts-investigate-'));
  store = new SqliteFindingStore(':memory:', () => settings.documents);
  deps = {
    codeHost, store, artifacts: new FileArtifactStore(path.join(dir, 'data')), engines: [new OpenXmlRedlineEngine()], reader: new DocxTrackedChangeReader(),
    empty: { emptyOf: (b) => makeEmptyBase(b) }, clock: { nowIso: () => AT }, writer: new DocxChangeActivityWriter(), folder: new DiskExportFolder(),
  };
  store.upsertSummaries([{ summary: { key: 'DEMO-1', id: '1', summary: 'Sample Review ABC//AI-12, 20', status: 'Open', updated: '', url: '' }, title: { docType: 'ABC', items: [12, 20], note: null } }], AT);
  store.saveDevelopment('DEMO-1', {
    commits: [commit('c1')], branches: [], problems: [],
    pullRequests: [{ repo, number: 7, title: 'Review', status: 'MERGED', sourceBranch: 'x', destinationBranch: 'main', author: null, reviewers: [], updated: AT, url: '' }],
  }, AT);
  const part = (section: string, comment: string) => ({ row: 2, section, comment, response: '' });
  const item = (itemNo: number, section: string, comment: string) => ({
    itemNo, docType: 'ABC', project: '', documentName: 'ABC', documentNumber: '', reviewer: '', section, comment, response: '', extra: {}, firstRow: itemNo, lastRow: itemNo, parts: [part(section, comment)] as never,
  });
  store.saveReviewImport({
    at: AT, fileName: 'r.xlsx', fileDigest: 'd', sheet: 's', docType: 'ABC', headerRow: 0, mapping: { fields: {}, extra: [] } as never,
    items: [item(12, 'Scope', 'Widen the scope.'), item(20, '', 'Say how long outputs are kept.')], changes: [], problems: [], ref: null,
  });
  await buildDocumentChanges(deps, settings, 'DEMO-1');
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('investigateChanges', () => {
  it('should label the export with the agent\'s answers when the rules left changes open', async () => {
    // Arrange: change 1 (Scope) is given to AI-12 by its section; 2 and 3 are not told apart.
    const before = await exported();
    const agent = new ScriptedAgent(answers([1, ['AI-12']], [2, []], [3, ['AI-20']]));
    // Act
    const summary = await investigate(agent);
    const after = await exported();
    // Assert
    expect(before.authors).toEqual(['AI-12', 'AI-12, AI-20', 'AI-12, AI-20']);
    expect(after.authors).toEqual(['AI-12', 'AI-12, AI-20', 'AI-20']);
    expect(after.file.suggested).toBe(1);
    expect(summary.summary).toBe('2 suggestions, 1 of 1 document done');
    expect(board.view()).toMatchObject({ state: 'done', usage: { modelCalls: 1, tokens: 100 } });
    expect(board.view().documents[0]).toMatchObject({ state: 'done', total: 3, decided: 3, confirmed: 1, suggestions: [
      { rule: [{ label: 'AI-12', itemKey: 'ABC#12' }, { label: 'AI-20', itemKey: 'ABC#20' }], proposed: [], used: false }, { proposed: [{ label: 'AI-20' }], used: true, against: false },
    ] });
  });

  it('should give the agent the comments, commits, pull requests and the document, and leave nothing behind', async () => {
    // Arrange
    const agent = new ScriptedAgent(answers([1, []], [2, []], [3, []]));
    // Act
    await investigate(agent);
    // Assert
    expect(agent.files['items.md']).toContain('Say how long outputs are kept.');
    expect(agent.files['commits.md']).toContain('AI-12 asks for a wide scope.');
    expect(agent.files['changes.md']).toContain('Items: AI-12 (by its section)');
    expect(agent.files['document.md']).toContain('# Outputs\nOutputs are stored for ten years.');
    expect(agent.prompts[0]).toContain('Candidates: AI-12, AI-20');
    expect(agent.forgotten).toEqual(['ses_1']);
    const scratch = path.join(dir, 'data', 'scratch');
    expect(existsSync(scratch) ? readdirSync(scratch) : []).toEqual([]);
  });

  it('should leave an answer against a rule, or an unsure one, for the user to tick', async () => {
    // Arrange
    await investigate(new ScriptedAgent(answers([1, ['AI-20']], [2, ['AI-12'], 'low'], [3, ['AI-20']])));
    const { documentId, suggestions } = board.view().documents[0]!;
    // Act
    const first = await exported();
    board.use(documentId, suggestions.map((s) => s.no), true);
    const second = await exported();
    // Assert
    expect(suggestions.map((s) => [s.against, s.used])).toEqual([[true, false], [false, false], [false, true]]);
    expect(first.authors).toEqual(['AI-12', 'AI-12, AI-20', 'AI-20']);
    expect(second.authors).toEqual(['AI-20', 'AI-12', 'AI-20']);
  });

  it('should replace a document\'s suggestions when it runs again', async () => {
    // Arrange
    await investigate(new ScriptedAgent(answers([1, ['AI-12']], [2, ['AI-12']], [3, ['AI-12']])));
    // Act
    await investigate(new ScriptedAgent(answers([1, ['AI-12']], [2, ['AI-20']], [3, []])));
    // Assert
    expect(board.view().documents).toHaveLength(1);
    expect((await exported()).authors).toEqual(['AI-12', 'AI-20', 'AI-12, AI-20']);
  });

  it('should send an unusable reply back once and give up after the second', async () => {
    // Arrange
    const second = new ScriptedAgent('AI-12, I think', answers([1, ['AI-12']], [2, ['AI-20']], [3, ['AI-20']]));
    const never = new ScriptedAgent('AI-12, I think', 'still');
    // Act
    await investigate(second);
    const found = board.view().documents[0];
    await investigate(never);
    // Assert
    expect(second.prompts[1]).toContain('could not be used');
    expect(found?.state).toBe('done');
    expect(board.view().documents[0]).toMatchObject({ state: 'failed', error: { code: 'E-AGT-004' }, suggestions: [] });
    expect(failures).toEqual(['ABC.docx']);
  });

  it('should let a drawing follow the suggestion for the text in it', async () => {
    // Arrange: the same work also drew a figure, which holds no words of its own.
    const paragraph = (text: string): string => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
    const figure = `<w:p><w:r><w:drawing><w:txbxContent>${paragraph('Source Code')}</w:txbxContent></w:drawing></w:r></w:p>`;
    const fileAt = async (_r: RepoRef, _p: string, id: string) => buildDocx({ rawBody: `${paragraph('Intro.')}${id === 'c1' ? figure : ''}${paragraph('End.')}` });
    deps = { ...deps, codeHost: { ...codeHost, fileAt } as CodeHost };
    await buildDocumentChanges(deps, settings, 'DEMO-1');
    // Act
    const agent = new ScriptedAgent(answers([2, ['AI-20']]));
    await investigate(agent);
    // Assert
    expect(agent.prompts[0]).not.toContain('## Change 1\n');
    expect((await exported()).authors).toEqual(['AI-20', 'AI-20']);
  });

  it('should keep the user\'s stop apart from a failure', async () => {
    // Arrange
    const controller = new AbortController();
    const agent = new ScriptedAgent('');
    agent.onAsk = () => controller.abort();
    // Act
    const summary = await investigate(agent, controller.signal);
    // Assert
    expect(summary.summary).toBe('Stopped: 0 suggestions, 0 of 1 document done');
    expect(board.view()).toMatchObject({ state: 'stopped', reason: null, documents: [{ state: 'stopped', error: null }] });
    expect(failures).toEqual([]);
  });

  it('should pause at a quota refusal, keep what is decided and ask only the rest when it continues', async () => {
    // Arrange: 25 paragraphs changed, so two batches; the second one is refused.
    const body = (word: string) => Array.from({ length: 25 }, (_, i) => `Paragraph ${i + 1} is ${word}.`);
    const fileAt = async (_r: RepoRef, _p: string, id: string) => buildDocx({ body: body(id === 'c1' ? 'new' : 'old') });
    deps = { ...deps, codeHost: { ...codeHost, fileAt } as CodeHost };
    await buildDocumentChanges(deps, settings, 'DEMO-1');
    const reply = (from: number, to: number): string => answers(...Array.from({ length: to - from + 1 }, (_, i): [number, string[]] => [from + i, ['AI-20']]));
    const agent = new ScriptedAgent(reply(1, 20), new AppError('E-AGT-006', 'quota'), reply(21, 25));
    // Act
    const first = await investigate(agent);
    const paused = board.view();
    const second = await investigate(agent, undefined, 'continue');
    const after = board.view();
    // Assert
    expect(first).toEqual({ paused: true, summary: 'Paused: 20 suggestions, 0 of 1 document done' });
    expect(paused).toMatchObject({ state: 'paused', reason: { code: 'E-AGT-006' }, documents: [{ state: 'paused', total: 25, decided: 20 }] });
    expect(failures).toEqual([]);
    expect(second.summary).toBe('25 suggestions, 1 of 1 document done');
    expect(agent.prompts).toHaveLength(3);
    expect(agent.prompts[2]).toContain('Decide for these 5 changes');
    expect(after).toMatchObject({ state: 'done', reason: null, documents: [{ state: 'done', total: 25, decided: 25 }] });
    expect(after.steps.map((s) => s.text)).toEqual(expect.arrayContaining(['25 changes to decide in 2 batches', '5 changes to decide in 1 batch; 20 decided before']));
  });
});
