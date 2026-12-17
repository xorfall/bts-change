/**
 * Use case: let a local agent look into the changes whose review item the rules cannot tell for
 * sure, before an export.
 *
 * For each chosen document: prepare it exactly as the export does (documentExport.ts), write
 * what is known into a folder as plain text (investigationFiles.ts), and ask the agent in
 * batches whose each open change is. Every answer is checked: only an asked change, only its
 * own candidates (domain/agentAnswer.ts); a reply that fails is sent back once. An answer counts
 * the moment it is written, so a run that breaks off in the middle of a batch keeps it.
 *
 * What comes out are SUGGESTIONS, kept in memory only (investigationBoard.ts); an export takes
 * those that are ticked. Ticked at first are the answers for changes the rules left open, unless
 * the agent was unsure; an answer against a rule waits for the user.
 *
 * Standing still: when the agent itself cannot go on (the provider's quota, a wrong key, a
 * timeout) the whole run pauses, because the next document would fail the same way. A failure of
 * one document alone (its versions cannot be read, unusable replies) lets the others go on.
 * Either way a later run in mode "continue" asks only about what is not decided yet.
 */

import { readAgentAnswers, type AgentAnswer, type AgentQuestion } from '../domain/agentAnswer.ts';
import { isTextless } from '../domain/changeAttribution.ts';
import { itemId, uniqueItems, type ItemRef } from '../domain/itemAssignment.ts';
import { readItemEntry } from '../domain/itemEntry.ts';
import { repoKey } from '../domain/models.ts';
import { AppError, asAppError, type ErrorCode } from '../errors.ts';
import { currentRef, getLogger } from '../observability/log.ts';
import type { DocumentDeps } from './buildDocumentChanges.ts';
import { DocumentExport, groupsOf, isOpen, unique, withItems, type ChangeBasis, type Group, type Plan, type PreparedChange, type PreparedDocument } from './documentExport.ts';
import type { FindingFacts } from './findingStore.ts';
import { AGENT_PROMPT, changesFile, commitsFile, correctionText, FILES, findingsFile, itemsFile, questionText, type AskedChange, type PullRequestText } from './investigationFiles.ts';
import type { EnteredItems, InvestigationBoard, NamedItem } from './investigationBoard.ts';
import { fileNameOf, ItemIndex } from './itemIndex.ts';
import type { JobContext } from './jobs.ts';
import { LABEL_SEPARATOR, type DocumentTextReader, type Investigator } from './ports.ts';
import type { Settings } from './settings.ts';

const log = getLogger('agent');
/** The agent's own trouble: every further question would meet it too. */
const PAUSES: readonly ErrorCode[] = ['E-AGT-001', 'E-AGT-002', 'E-AGT-003', 'E-AGT-006'];

export interface InvestigateDeps extends DocumentDeps {
  readonly investigator: Investigator;
  readonly text: DocumentTextReader;
}

// ------------------------------------------------------------------ one document

const RULE_WORDS: Record<ChangeBasis, string> = {
  only: '', chosen: ' (chosen by the user)', section: ' (by its section)', message: ' (by the commit message)', shared: ' (not told apart)', untied: '', other: '',
};

const plural = (n: number, word: string, many = `${word}s`): string => `${n} ${n === 1 ? word : many}`;

const sameItems = (a: readonly ItemRef[], b: readonly ItemRef[]): boolean => a.length === b.length && a.every((x) => b.some((y) => itemId(x) === itemId(y)));

class DocumentInvestigation {
  private readonly deps: InvestigateDeps;
  private readonly settings: Settings;
  private readonly index: ItemIndex;
  private readonly group: Group;
  private readonly board: InvestigationBoard;
  private readonly signal: AbortSignal;
  private readonly work: DocumentExport;

  constructor(deps: InvestigateDeps, settings: Settings, index: ItemIndex, group: Group, board: InvestigationBoard, signal: AbortSignal) {
    this.deps = deps;
    this.settings = settings;
    this.index = index;
    this.group = group;
    this.board = board;
    this.signal = signal;
    this.work = new DocumentExport(deps, settings, group, index);
  }

  private step(kind: Parameters<InvestigationBoard['step']>[0], text: string, detail: string | null = null): void {
    this.board.step(kind, text, this.group.id, detail);
  }

  /** Prepares every file the export would write, then asks about what is not decided yet. */
  async run(): Promise<void> {
    const scratch = await this.deps.artifacts.scratch();
    try {
      this.board.update(this.group.id, { state: 'preparing' });
      const open: { readonly prepared: PreparedDocument; readonly asked: readonly PreparedChange[] }[] = [];
      for (const plan of await this.work.plans()) {
        const prepared = await this.work.prepare(plan, scratch, (words) => {
          this.signal.throwIfAborted();
          this.step('work', words);
        });
        // A drawing has nothing to read: it follows the texts in it (documentExport.ts).
        open.push({ prepared, asked: prepared.changes.filter((c) => isOpen(c) && !isTextless(c.change) && c.candidates.length > 0) });
      }
      this.signal.throwIfAborted();
      const all = open.flatMap((o) => o.asked);
      this.board.keepOnly(this.group.id, new Set(all.map((c) => c.id)));
      const left = open.map((o) => ({ ...o, asked: o.asked.filter((c) => !this.board.isDecided(this.group.id, c.id)) })).filter((o) => o.asked.length);
      const count = left.reduce((sum, o) => sum + o.asked.length, 0);
      const batches = left.reduce((sum, o) => sum + Math.ceil(o.asked.length / this.settings.investigation.batch), 0);
      this.board.update(this.group.id, { state: 'asking', total: all.length });
      this.step('work', !all.length ? 'Nothing to decide: the rules settle every change'
        : `${plural(count, 'change')} to decide in ${plural(batches, 'batch', 'batches')}${count < all.length ? `; ${all.length - count} decided before` : ''}`);
      let batch = 0;
      for (const { prepared, asked } of left) {
        await this.ask(prepared, asked, () => this.board.update(this.group.id, { batch: { no: ++batch, of: batches } }));
      }
    } finally {
      await this.deps.artifacts.release(scratch);
    }
  }

  private async ask(prepared: PreparedDocument, asked: readonly PreparedChange[], nextBatch: () => void): Promise<void> {
    const folder = await this.deps.artifacts.scratch();
    // One conversation for the document: what it has read once it need not read again.
    let session: string | null = null;
    const size = this.settings.investigation.batch;
    try {
      const all = this.work.itemsOfPlan(prepared.plan);
      const nameOf = (ref: ItemRef): string => this.work.nameOf(ref, all);
      const ruleOf = (c: PreparedChange): string => (c.items === null ? 'other work, no review item' : `${c.items.map(nameOf).join(LABEL_SEPARATOR) || 'not known'}${RULE_WORDS[c.basis]}`);
      const displayIds = await this.writeFiles(folder, prepared, all, nameOf, ruleOf);
      for (let at = 0; at < asked.length; at += size) {
        this.signal.throwIfAborted();
        nextBatch();
        const batch = asked.slice(at, at + size).map((change): AskedChange => ({ change, candidates: change.candidates.map(nameOf), rule: ruleOf(change) }));
        const items = uniqueItems(batch.flatMap((b) => b.change.candidates)).map((ref) => ({ label: nameOf(ref), item: this.index.item(ref) }));
        const prompt = questionText(fileNameOf(this.group.path), batch, items, displayIds);
        this.step('work', `Asking about ${plural(batch.length, 'change')}`, prompt);
        session = await this.askBatch(folder, prompt, batch, session, nameOf, (id) => { session = id; });
      }
    } finally {
      this.board.setLive(this.group.id, null);
      if (session) await this.deps.investigator.forget(folder, session);
      await this.deps.artifacts.release(folder);
    }
  }

  /** Asks, deciding each change as its answer is written, and asks a second time in the same
   * conversation for what was not answered. Returns the conversation. */
  private async askBatch(folder: string, prompt: string, batch: readonly AskedChange[], begun: string | null, nameOf: (ref: ItemRef) => string, onSession: (id: string | null) => void): Promise<string | null> {
    const answers = new Map<number, AgentAnswer>();
    const take = (text: string, questions: readonly AgentQuestion[]): readonly string[] => {
      const read = readAgentAnswers(text, questions);
      for (const answer of read.answers) {
        if (JSON.stringify(answers.get(answer.change)) === JSON.stringify(answer)) continue;
        answers.set(answer.change, answer);
        const asked = batch.find((b) => b.change.change.seq === answer.change);
        if (asked) this.decide(asked.change, answer, nameOf);
      }
      return read.problems;
    };
    let session = begun;
    let next = prompt;
    for (const last of [false, true]) {
      const questions = batch.filter((b) => !answers.has(b.change.change.seq)).map((b) => ({ change: b.change.change.seq, candidates: b.candidates }));
      const reply = await this.deps.investigator.ask({
        folder, instructions: AGENT_PROMPT, prompt: next, session, signal: this.signal,
        onEvent: (event) => this.step(event.kind, event.text, event.detail),
        onLive: (state) => this.board.setLive(this.group.id, state),
        onText: (text) => { take(text, questions); },
      });
      this.board.addUsage(reply.usage);
      session = reply.session;
      onSession(session);
      const problems = take(reply.text, questions);
      log.info('investigate.answers', 'The agent answered', { path: this.group.path, asked: questions.length, usable: answers.size, problems, replyStart: answers.size ? null : reply.text.slice(0, 400) });
      const found = [...answers.values()].filter((a) => a.items.length);
      this.step('answer', `Answered ${answers.size} of ${batch.length}: ${found.filter((a) => a.confidence !== 'low').length} with an item, ${found.filter((a) => a.confidence === 'low').length} unsure, ${answers.size - found.length} not known`, reply.text);
      if (answers.size === batch.length || !session || last) break;
      this.step('problem', `${batch.length - answers.size} not answered in a usable way; asking once more`, problems.join('\n'));
      next = correctionText(problems);
    }
    if (!answers.size) throw new AppError('E-AGT-004', `none of ${batch.length} changes was answered`);
    for (const { change } of batch) if (!answers.has(change.change.seq)) this.decide(change, undefined, nameOf);
    return session;
  }

  private named(ref: ItemRef, nameOf: (ref: ItemRef) => string): NamedItem {
    const item = this.index.item(ref);
    return { label: nameOf(ref), itemKey: item ? `${item.docType}#${item.itemNo}` : null };
  }

  private decide(change: PreparedChange, answer: AgentAnswer | undefined, nameOf: (ref: ItemRef) => string): void {
    const items = change.candidates.filter((ref) => answer?.items.includes(nameOf(ref)));
    const ruled = change.basis === 'section' || change.basis === 'message';
    const rule = change.items ?? [];
    const merged = [...new Map([...change.chosen, ...items].map((ref) => [itemId(ref), ref])).values()];
    const settled = ruled && (!items.length || sameItems(merged, rule));
    const { kind, location, cell, container, segments, before, after, note } = change.change;
    this.board.decide(this.group.id, change.id, change.change.seq, {
      items, candidateRefs: change.candidates, change: { kind, location, cell, container, segments, before, after, note },
      rule: rule.map((ref) => this.named(ref, nameOf)), basis: change.basis, proposed: items.map((ref) => this.named(ref, nameOf)), candidates: change.candidates.map((ref) => this.named(ref, nameOf)),
      confidence: answer?.confidence ?? 'low', why: answer ? answer.why : 'The agent did not answer for this change.',
      settled, against: ruled && !settled, used: items.length > 0 && !ruled && answer?.confidence !== 'low',
    });
  }

  /** Writes what the agent may read; returns the commits' short ids. */
  private async writeFiles(folder: string, prepared: PreparedDocument, all: readonly ItemRef[], nameOf: (ref: ItemRef) => string, ruleOf: (c: PreparedChange) => string): Promise<Map<string, string>> {
    const { plan } = prepared;
    const write = async (name: string, text: string): Promise<void> => {
      await this.deps.artifacts.writeScratch(folder, name, new TextEncoder().encode(text));
    };
    const owners = this.deps.store.linkedCommitOwners();
    const commits = [];
    for (const id of unique([...plan.sources.flatMap((s) => s.record.linkedCommits), ...plan.others.slice(0, 60)])) {
      commits.push({ commit: await this.work.commit(id), findings: owners.get(id) ?? [] });
    }
    commits.sort((a, b) => a.commit.timestamp.localeCompare(b.commit.timestamp));
    const displayIds = new Map(commits.map(({ commit }) => [commit.id, commit.displayId]));
    const details = plan.sources.flatMap((s) => {
      const detail = this.deps.store.findingDetail(s.finding.key);
      return detail ? [{ detail, labels: this.index.itemsOf(s.finding as FindingFacts).map(nameOf) }] : [];
    });
    await write(FILES.items, itemsFile(all.map((ref) => ({ label: nameOf(ref), item: this.index.item(ref) }))));
    await write(FILES.findings, findingsFile(details));
    await write(FILES.commits, commitsFile(commits, await this.pullRequests(plan)));
    await write(FILES.changes, changesFile(prepared.changes.map((change) => ({ change, rule: ruleOf(change) })), displayIds));
    await write(FILES.document, await this.deps.text.read(prepared.redlinePath));
    return displayIds;
  }

  /** The findings' pull requests in the document's repository, with what they say. */
  private async pullRequests(plan: Plan): Promise<PullRequestText[]> {
    const found = new Map(plan.sources.flatMap((s) => this.deps.store.findingDetail(s.finding.key)?.pullRequests ?? [])
      .filter((pr) => repoKey(pr.repo) === this.group.repoKey).map((pr) => [pr.number, pr]));
    const out: PullRequestText[] = [];
    for (const pullRequest of found.values()) {
      try {
        out.push({ pullRequest, description: (await this.deps.codeHost.pullRequestText(pullRequest.repo, pullRequest.number)).description });
      } catch (error) {
        const app = asAppError(error);
        log.warn('investigate.pull_request', 'A pull request description could not be read; the agent goes without it', { pullRequest: pullRequest.number, detail: app.detail }, app.code);
        this.step('problem', `The description of pull request #${pullRequest.number} could not be read (${app.code})`);
        out.push({ pullRequest, description: null });
      }
    }
    return out;
  }
}

// ------------------------------------------------------------------ the use case

/** "new": the documents start over. "continue": only what is not decided yet is asked. */
export type InvestigationMode = 'new' | 'continue';

/** Returns the job's outcome; everything else is on the board as it happens. */
export const investigateChanges = (deps: InvestigateDeps, settings: Settings, ids: readonly string[], mode: InvestigationMode, board: InvestigationBoard, ctx: JobContext, signal: AbortSignal): Promise<{ readonly summary: string; readonly paused: boolean }> =>
  log.span('investigate', { documents: ids.length, mode }, async (sp) => {
    const groups = groupsOf(deps.store, withItems(deps.store)).filter((g) => ids.includes(g.id));
    board.begin(groups.map((g) => ({ documentId: g.id, name: fileNameOf(g.path) })), mode === 'continue', currentRef());
    const pause = (thrown: unknown): void => {
      const app = asAppError(thrown);
      log.warn('investigate.paused', 'The investigation paused; what is decided is kept', { detail: app.detail }, app.code);
      board.step('problem', `Paused: ${app.spec.title}${app.detail ? ` (${app.detail})` : ''}`);
      board.end('paused', app.view(currentRef()));
    };
    const availability = await deps.investigator.availability();
    if (!availability.available) {
      const error = new AppError('E-AGT-001', availability.reason);
      pause(error);
      throw error;
    }
    const index = new ItemIndex(deps.store);
    ctx.step('Investigating', groups.length);
    let paused = false;
    for (const group of groups) {
      if (signal.aborted) board.update(group.id, { state: 'stopped' });
      if (signal.aborted || paused) continue;
      const name = fileNameOf(group.path);
      try {
        await new DocumentInvestigation(deps, settings, index, group, board, signal).run();
        board.update(group.id, { state: 'done', batch: null });
        board.step('answer', `${name} is done`, group.id);
      } catch (thrown) {
        const error = asAppError(thrown);
        if (signal.aborted) {
          board.update(group.id, { state: 'stopped', batch: null });
        } else if (PAUSES.includes(error.code)) {
          paused = true;
          board.update(group.id, { state: 'paused', batch: null });
          pause(error);
        } else {
          board.update(group.id, { state: 'failed', batch: null, error: error.view(currentRef()) });
          board.step('problem', `${name}: ${error.spec.title} (${error.code})`, group.id);
          ctx.fail(name, thrown);
        }
      }
      ctx.advance(name);
      const seen = board.view().documents.find((d) => d.documentId === group.id);
      log.info('investigate.document', 'Document investigated', {
        path: group.path, state: seen?.state, total: seen?.total, decided: seen?.decided, suggestions: seen?.suggestions.filter((s) => !s.settled).length, used: seen?.suggestions.filter((s) => s.used).length,
        notKnown: seen?.suggestions.filter((s) => !s.settled && !s.proposed.length).length, against: seen?.suggestions.filter((s) => s.against).length, settled: seen?.suggestions.filter((s) => s.settled).length, entered: seen?.suggestions.filter((s) => s.entered).length,
      });
    }
    if (!paused) {
      if (signal.aborted) board.step('work', 'You stopped it; what was decided is kept');
      board.end(signal.aborted ? 'stopped' : 'done');
    }
    const { documents, usage } = board.view();
    const mine = documents.filter((d) => ids.includes(d.documentId));
    const suggestions = mine.reduce((sum, d) => sum + d.suggestions.filter((s) => !s.settled).length, 0);
    sp.note({ suggestions, state: paused ? 'paused' : signal.aborted ? 'stopped' : 'done', agent: availability.version, ...usage });
    return { paused, summary: `${paused ? 'Paused: ' : signal.aborted ? 'Stopped: ' : ''}${plural(suggestions, 'suggestion')}, ${mine.filter((d) => d.state === 'done').length} of ${plural(mine.length, 'document')} done` };
  });

// ------------------------------------------------------------------ the user's own entry

/** Reads what the user typed for a change of a document ("63", "AI-63, 68", "ABC AI-7") as the
 * items it names. Refuses (E-APP-400, with words for the user) what is no item number, and a
 * number the spreadsheet does not have for that document. */
export const enteredItems = (index: ItemIndex, itemPrefix: string, path: string, candidates: readonly ItemRef[], text: string): EnteredItems => {
  const { entries, unread } = readItemEntry(text, itemPrefix);
  if (unread.length) throw new AppError('E-APP-400', `Not an item number: ${unread.join(', ')}`);
  if (!entries.length) throw new AppError('E-APP-400', `Type an item number, like ${itemPrefix}63`);
  const own = index.typeOfFile(path) ?? candidates[0]?.docType ?? '';
  const items = uniqueItems(entries.map(({ docType, itemNo }): ItemRef => {
    const among = candidates.filter((c) => c.itemNo === itemNo && (!docType || c.docType.toUpperCase() === docType));
    if (among.length) return among[0] as ItemRef;
    const ref = docType ? { docType, itemNo } : index.refOf(itemNo, own);
    // Without a spreadsheet nothing can be looked up: the number is taken as it is.
    if (index.items.length && !index.known(ref)) throw new AppError('E-APP-400', `${ref.docType} ${itemPrefix}${itemNo} is not in the spreadsheet`);
    return ref;
  }));
  return {
    items,
    named: items.map((ref) => {
      const item = index.item(ref);
      return { label: `${ref.docType.toUpperCase() === own.toUpperCase() ? '' : `${ref.docType} `}${itemPrefix}${ref.itemNo}`, itemKey: item ? `${item.docType}#${item.itemNo}` : null };
    }),
  };
};
