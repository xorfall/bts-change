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
import { enteredItems, investigateChanges, type InvestigationMode } from '../../src/core/application/investigateChanges.ts';
import { InvestigationBoard, isSavedInvestigation } from '../../src/core/application/investigationBoard.ts';
import { rescuedInvestigation } from '../../src/core/application/investigationRescue.ts';
import { ItemIndex } from '../../src/core/application/itemIndex.ts';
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
const settings: Settings = { ...defaultSettings(), titlePattern: { ...defaultSettings().titlePattern, prefix: 'Sample Review', docTypes: ['ABC'] }, compare: { ...defaultSettings().compare, engine: 'openxml' }, investigation: { ...defaultSettings().investigation, batch: 20 } };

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

  /** Texts written before a reply fails. */
  partial = '';

  close() {}

  async ask({ folder, prompt, signal, onText }: Parameters<Investigator['ask']>[0]) {
    this.prompts.push(prompt);
    this.files = Object.fromEntries(readdirSync(folder).map((name) => [name, readFileSync(path.join(folder, name), 'utf8')]));
    this.onAsk();
    if (signal.aborted) throw new AppError('E-AGT-005');
    const reply = this.replies.shift() ?? '';
    if (reply instanceof Error) {
      onText(this.partial);
      throw reply;
    }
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
    expect(board.view().documents[0]).toMatchObject({ state: 'done', total: 3, decided: 3, suggestions: [
      { settled: true, rule: [{ label: 'AI-12' }], proposed: [{ label: 'AI-12' }], used: false },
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
    // It had written the answers for 21 and 22 when it was refused.
    const agent = new ScriptedAgent(reply(1, 20), new AppError('E-AGT-006', 'quota'), reply(23, 25));
    agent.partial = `${reply(21, 22)} {"change":23,"items":["AI`;
    // Act
    const first = await investigate(agent);
    const paused = board.view();
    const second = await investigate(agent, undefined, 'continue');
    const after = board.view();
    // Assert
    expect(first).toEqual({ paused: true, summary: 'Paused: 22 suggestions, 0 of 1 document done' });
    expect(paused).toMatchObject({ state: 'paused', reason: { code: 'E-AGT-006' }, documents: [{ state: 'paused', total: 25, decided: 22 }] });
    expect(failures).toEqual([]);
    expect(second.summary).toBe('25 suggestions, 1 of 1 document done');
    expect(agent.prompts).toHaveLength(3);
    expect(agent.prompts[2]).toContain('Decide for these 3 changes');
    expect(after).toMatchObject({ state: 'done', reason: null, documents: [{ state: 'done', total: 25, decided: 25 }] });
    expect(after.steps.map((s) => s.text)).toEqual(expect.arrayContaining(['25 changes to decide in 2 batches', '3 changes to decide in 1 batch; 22 decided before']));
  });

  it('should put the user\'s own items first, over the rule and the agent, also after starting over', async () => {
    // Arrange: 1 is settled by its section, 2 the agent does not know, 3 it gives to AI-20.
    const replies = (): string => answers([1, ['AI-12']], [2, []], [3, ['AI-20']]);
    await investigate(new ScriptedAgent(replies()));
    const { documentId } = board.view().documents[0]!;
    const enter = (no: number, text: string): void => board.enter(documentId, no, enteredItems(new ItemIndex(store), 'AI-', PATH, board.candidatesOf(documentId, no), text));
    // Act
    enter(1, '20');
    enter(2, 'AI-12');
    enter(3, 'AI-12, 20');
    const first = await exported();
    await investigate(new ScriptedAgent(replies()));
    const again = await exported();
    board.enter(documentId, 2, null);
    // Assert
    expect(first.authors).toEqual(['AI-20', 'AI-12', 'AI-12, AI-20']);
    expect(again.authors).toEqual(first.authors);
    expect((await exported()).authors).toEqual(['AI-20', 'AI-12, AI-20', 'AI-12, AI-20']);
  });

  it('should refuse a typed number that is none or not in the spreadsheet', () => {
    const read = (text: string) => enteredItems(new ItemIndex(store), 'AI-', PATH, [], text);
    expect(() => read('AI-99')).toThrow('ABC AI-99 is not in the spreadsheet');
    expect(() => read('twelve')).toThrow('Not an item number: twelve');
    expect(() => read(' , ')).toThrow('Type an item number, like AI-63');
    expect(read('abc AI-12 ve 20').named.map((n) => n.label)).toEqual(['AI-12', 'AI-20']);
  });

  it('should be the same after the app was closed, and read a cut run as stopped', async () => {
    // Arrange
    await investigate(new ScriptedAgent(answers([1, ['AI-12']], [2, ['AI-12']], [3, ['AI-20']])));
    const saved: unknown = JSON.parse(JSON.stringify(board.dump()));
    const before = { view: board.view(), authors: (await exported()).authors };
    // Act
    board = new InvestigationBoard();
    if (isSavedInvestigation(saved)) board.load(saved);
    const cut = new InvestigationBoard();
    if (isSavedInvestigation(saved)) cut.load({ ...saved, state: 'running', documents: saved.documents.map((d) => ({ ...d, state: 'asking' })) });
    // Assert
    expect(board.view()).toEqual(before.view);
    expect((await exported()).authors).toEqual(before.authors);
    expect(cut.view()).toMatchObject({ state: 'stopped', documents: [{ state: 'stopped', decided: 3 }] });
    expect([null, {}, { format: 1, steps: [], documents: [] }].some(isSavedInvestigation)).toBe(false);
  });

  it('should take over what the app\'s first version showed, so it can be exported, changed and continued', async () => {
    // Arrange: that version listed only open changes, with plain names.
    await investigate(new ScriptedAgent(answers([1, ['AI-12']], [2, ['AI-12']], [3, ['AI-20']])));
    const { documentId, name, suggestions } = board.view().documents[0]!;
    const names = (items: readonly { label: string }[]): string[] => items.map((i) => i.label);
    const old = JSON.stringify({ jobId: null, documents: [{
      documentId, name, state: 'done', confirmed: 1, error: null, notes: [], at: AT,
      suggestions: suggestions.filter((x) => !x.settled).map(({ change, basis, confidence, why, against, used, rule, proposed }, i) => ({ no: i + 1, change, basis, confidence, why, against, used, rule: names(rule), proposed: names(proposed) })),
    }] });
    const agent = new ScriptedAgent(answers([1, ['AI-12']]));
    // Act
    board = new InvestigationBoard();
    board.load(rescuedInvestigation(old, new ItemIndex(store), 'AI-', AT));
    const taken = (await exported()).authors;
    board.enter(documentId, 2, enteredItems(new ItemIndex(store), 'AI-', PATH, board.candidatesOf(documentId, 2), '12'));
    const changed = (await exported()).authors;
    await investigate(agent, undefined, 'continue');
    // Assert
    expect(taken).toEqual(['AI-12', 'AI-12', 'AI-20']);
    expect(changed).toEqual(['AI-12', 'AI-12', 'AI-12']);
    expect(agent.prompts[0]).toContain('Decide for these 1 changes');
    expect((await exported()).authors).toEqual(changed);
    expect(() => rescuedInvestigation('{"documents":[{}]}', new ItemIndex(store), 'AI-', AT)).toThrow('E-APP-400');
  });
});
