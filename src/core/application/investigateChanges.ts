/**
 * Use case: let a local agent look into the changes whose review item the rules cannot tell for
 * sure, before an export.
 *
 * For each chosen document: prepare it exactly as the export does (documentExport.ts), write
 * what is known into a folder as plain text (investigationFiles.ts), and ask the agent in
 * batches whose each open change is. Every answer is checked: only an asked change, only its
 * own candidates (domain/agentAnswer.ts); a reply that fails is sent back once.
 *
 * What comes out are SUGGESTIONS. They live in memory only (InvestigationBoard): a new run
 * replaces a document's suggestions, closing the app forgets them, and an export takes only
 * those that are ticked. Ticked at first are the answers for changes the rules left open, unless
 * the agent was unsure; an answer against a rule waits for the user.
 */

import { readAgentAnswers, type AgentAnswer, type Confidence } from '../domain/agentAnswer.ts';
import { isTextless } from '../domain/changeAttribution.ts';
import { itemId, type ItemRef } from '../domain/itemAssignment.ts';
import { repoKey, type ChangeItem } from '../domain/models.ts';
import { AppError, asAppError, type ErrorView } from '../errors.ts';
import { currentRef, getLogger } from '../observability/log.ts';
import type { DocumentDeps } from './buildDocumentChanges.ts';
import { DocumentExport, groupsOf, isOpen, unique, withItems, type ChangeBasis, type Group, type Plan, type PreparedChange, type PreparedDocument, type SuggestedItems } from './documentExport.ts';
import type { FindingFacts } from './findingStore.ts';
import { AGENT_PROMPT, changesFile, commitsFile, correctionText, FILES, findingsFile, itemsFile, questionText, type AskedChange, type PullRequestText } from './investigationFiles.ts';
import { fileNameOf, ItemIndex } from './itemIndex.ts';
import type { JobContext } from './jobs.ts';
import { LABEL_SEPARATOR, type DocumentTextReader, type Investigator } from './ports.ts';
import type { Settings } from './settings.ts';

const log = getLogger('agent');
/** Few enough that a small model still answers every one. */
const BATCH = 20;

export interface InvestigateDeps extends DocumentDeps {
  readonly investigator: Investigator;
  readonly text: DocumentTextReader;
}

export interface Suggestion {
  /** Counts from 1 within the document's suggestions. */
  readonly no: number;
  readonly change: Pick<ChangeItem, 'kind' | 'location' | 'cell' | 'container' | 'segments' | 'before' | 'after' | 'note'>;
  /** The items' names the rules give now; empty: "AI-?". */
  readonly rule: readonly string[];
  readonly basis: ChangeBasis;
  /** The agent's answer; empty: it does not know. */
  readonly proposed: readonly string[];
  readonly confidence: Confidence;
  readonly why: string;
  /** The answer says something else than a rule that had decided. */
  readonly against: boolean;
  /** Whether the export takes it. */
  readonly used: boolean;
}

export interface InvestigatedDocument {
  readonly documentId: string;
  readonly name: string;
  /** "stopped": the user stopped the run before the document's last answer. */
  readonly state: 'done' | 'stopped' | 'failed';
  readonly suggestions: readonly Suggestion[];
  /** Answers that only confirm what a rule had decided: nothing to do, so not listed. */
  readonly confirmed: number;
  readonly error: ErrorView | null;
  readonly notes: readonly string[];
  readonly at: string;
}

/** A suggestion with what an export needs to apply it. */
interface Kept extends Suggestion {
  readonly changeId: string;
  readonly items: readonly ItemRef[];
}

interface KeptDocument extends Omit<InvestigatedDocument, 'suggestions'> {
  readonly suggestions: readonly Kept[];
}

// ------------------------------------------------------------------ the results in memory

export class InvestigationBoard {
  private readonly documents = new Map<string, KeptDocument>();

  put(document: KeptDocument): void {
    this.documents.set(document.documentId, document);
  }

  drop(documentId: string): void {
    this.documents.delete(documentId);
  }

  clear(): void {
    this.documents.clear();
  }

  view(): InvestigatedDocument[] {
    return [...this.documents.values()].map((d) => ({ ...d, suggestions: d.suggestions.map(({ changeId: _id, items: _items, ...view }) => view) }));
  }

  /** Ticks or unticks suggestions; one without an answer stays out. */
  use(documentId: string, numbers: readonly number[], used: boolean): void {
    const document = this.documents.get(documentId);
    if (!document) throw new AppError('E-APP-404', 'the document has no investigation');
    const chosen = new Set(numbers);
    this.put({ ...document, suggestions: document.suggestions.map((s) => (chosen.has(s.no) && s.items.length ? { ...s, used } : s)) });
  }

  /** The ticked suggestions by document and change, for the export. */
  accepted(): Map<string, SuggestedItems> {
    return new Map([...this.documents.values()].map((d) => [d.documentId, new Map(d.suggestions.filter((s) => s.used).map((s) => [s.changeId, s.items]))]));
  }
}

// ------------------------------------------------------------------ one document

const RULE_WORDS: Record<ChangeBasis, string> = {
  only: '', chosen: ' (chosen by the user)', section: ' (by its section)', message: ' (by the commit message)', shared: ' (not told apart)', untied: '', other: '',
};

const sameItems = (a: readonly ItemRef[], b: readonly ItemRef[]): boolean => a.length === b.length && a.every((x) => b.some((y) => itemId(x) === itemId(y)));

class DocumentInvestigation {
  private readonly deps: InvestigateDeps;
  private readonly settings: Settings;
  private readonly index: ItemIndex;
  private readonly group: Group;
  private readonly signal: AbortSignal;
  private readonly work: DocumentExport;
  readonly suggestions: Kept[] = [];
  readonly notes: string[] = [];
  confirmed = 0;

  constructor(deps: InvestigateDeps, settings: Settings, index: ItemIndex, group: Group, signal: AbortSignal) {
    this.deps = deps;
    this.settings = settings;
    this.index = index;
    this.group = group;
    this.signal = signal;
    this.work = new DocumentExport(deps, settings, group, index);
  }

  /** Prepares every file the export would write, then asks; `step` is told the batches. */
  async run(step: { batches(total: number): void; advance(): void }): Promise<void> {
    const scratch = await this.deps.artifacts.scratch();
    try {
      const open: { readonly prepared: PreparedDocument; readonly asked: readonly PreparedChange[] }[] = [];
      for (const plan of await this.work.plans()) {
        this.signal.throwIfAborted();
        const prepared = await this.work.prepare(plan, scratch);
        // A drawing has nothing to read: it follows the texts in it (documentExport.ts).
        const asked = prepared.changes.filter((c) => isOpen(c) && !isTextless(c.change) && c.candidates.length > 0);
        if (asked.length) open.push({ prepared, asked });
      }
      step.batches(open.reduce((sum, o) => sum + Math.ceil(o.asked.length / BATCH), 0));
      for (const { prepared, asked } of open) await this.ask(prepared, asked, step.advance);
    } finally {
      await this.deps.artifacts.release(scratch);
    }
  }

  private async ask(prepared: PreparedDocument, asked: readonly PreparedChange[], advance: () => void): Promise<void> {
    const folder = await this.deps.artifacts.scratch();
    const sessions: string[] = [];
    try {
      const all = this.work.itemsOfPlan(prepared.plan);
      const nameOf = (ref: ItemRef): string => this.work.nameOf(ref, all);
      const ruleOf = (c: PreparedChange): string => (c.items === null ? 'other work, no review item' : `${c.items.map(nameOf).join(LABEL_SEPARATOR) || 'not known'}${RULE_WORDS[c.basis]}`);
      const displayIds = await this.writeFiles(folder, prepared, all, nameOf, ruleOf);
      for (let at = 0; at < asked.length; at += BATCH) {
        this.signal.throwIfAborted();
        const batch = asked.slice(at, at + BATCH).map((change): AskedChange => ({ change, candidates: change.candidates.map(nameOf), rule: ruleOf(change) }));
        const answers = await this.answersFor(folder, questionText(fileNameOf(this.group.path), batch, displayIds), batch, sessions);
        for (const { change } of batch) this.keep(change, answers.get(change.change.seq), nameOf);
        advance();
      }
    } finally {
      for (const session of sessions) await this.deps.investigator.forget(folder, session);
      await this.deps.artifacts.release(folder);
    }
  }

  /** Asks once, and a second time in the same conversation for what could not be used. */
  private async answersFor(folder: string, prompt: string, batch: readonly AskedChange[], sessions: string[]): Promise<Map<number, AgentAnswer>> {
    const questions = batch.map((b) => ({ change: b.change.change.seq, candidates: b.candidates }));
    const answers = new Map<number, AgentAnswer>();
    let session: string | null = null;
    let next = prompt;
    for (const last of [false, true]) {
      const reply = await this.deps.investigator.ask({ folder, instructions: AGENT_PROMPT, prompt: next, session, signal: this.signal });
      session = reply.session;
      if (session && !sessions.includes(session)) sessions.push(session);
      const read = readAgentAnswers(reply.text, questions);
      for (const answer of read.answers) answers.set(answer.change, answer);
      log.info('investigate.answers', 'The agent answered', { path: this.group.path, asked: questions.length, usable: answers.size, problems: read.problems, replyStart: read.answers.length ? null : reply.text.slice(0, 400) });
      if (answers.size === questions.length || !session || last) break;
      next = correctionText(read.problems);
    }
    if (!answers.size) throw new AppError('E-AGT-004', `none of ${questions.length} changes was answered`);
    return answers;
  }

  private keep(change: PreparedChange, answer: AgentAnswer | undefined, nameOf: (ref: ItemRef) => string): void {
    const items = change.candidates.filter((ref) => answer?.items.includes(nameOf(ref)));
    const ruled = change.basis === 'section' || change.basis === 'message';
    const rule = change.items ?? [];
    const merged = [...new Map([...change.chosen, ...items].map((ref) => [itemId(ref), ref])).values()];
    if (ruled && (!items.length || sameItems(merged, rule))) {
      // Nothing new: the rule stands.
      if (items.length) this.confirmed++;
      return;
    }
    const { kind, location, cell, container, segments, before, after, note } = change.change;
    this.suggestions.push({
      no: this.suggestions.length + 1, changeId: change.id, items, change: { kind, location, cell, container, segments, before, after, note },
      rule: rule.map(nameOf), basis: change.basis, proposed: items.map(nameOf),
      confidence: answer?.confidence ?? 'low', why: answer ? answer.why : 'The agent did not answer for this change.',
      against: ruled, used: items.length > 0 && !ruled && answer?.confidence !== 'low',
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
        this.notes.push(`The description of pull request #${pullRequest.number} could not be read (${app.code}).`);
        out.push({ pullRequest, description: null });
      }
    }
    return out;
  }
}

// ------------------------------------------------------------------ the use case

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Returns words for the job's summary. Suggestions go to `board` as each document ends. */
export const investigateChanges = (deps: InvestigateDeps, settings: Settings, ids: readonly string[], board: InvestigationBoard, ctx: JobContext, signal: AbortSignal): Promise<string> =>
  log.span('investigate', { documents: ids.length }, async (sp) => {
    const availability = await deps.investigator.availability();
    if (!availability.available) throw new AppError('E-AGT-001', availability.reason);
    const groups = groupsOf(deps.store, withItems(deps.store)).filter((g) => ids.includes(g.id));
    for (const group of groups) board.drop(group.id);
    const index = new ItemIndex(deps.store);
    let suggestions = 0;
    let done = 0;
    for (const [n, group] of groups.entries()) {
      if (signal.aborted) break;
      const name = fileNameOf(group.path);
      const title = `Document ${n + 1} of ${groups.length}: ${name}`;
      ctx.step(title);
      const work = new DocumentInvestigation(deps, settings, index, group, signal);
      let state: InvestigatedDocument['state'] = 'done';
      let error: ErrorView | null = null;
      try {
        await work.run({ batches: (total) => ctx.step(title, total), advance: () => ctx.advance(name) });
        done++;
      } catch (thrown) {
        if (signal.aborted) state = 'stopped';
        else {
          state = 'failed';
          error = asAppError(thrown).view(currentRef());
          ctx.fail(name, thrown);
        }
      }
      suggestions += work.suggestions.length;
      board.put({ documentId: group.id, name, state, suggestions: work.suggestions, confirmed: work.confirmed, error, notes: work.notes, at: deps.clock.nowIso() });
      log.info('investigate.document', 'Document investigated', {
        path: group.path, state, suggestions: work.suggestions.length, used: work.suggestions.filter((s) => s.used).length,
        notKnown: work.suggestions.filter((s) => !s.items.length).length, against: work.suggestions.filter((s) => s.against).length, confirmed: work.confirmed,
      });
    }
    sp.note({ suggestions, done, stopped: signal.aborted, agent: availability.version });
    return `${signal.aborted ? 'Stopped: ' : ''}${plural(suggestions, 'suggestion')} for ${plural(done, 'document')}`;
  });
