/**
 * The investigation's state, in memory only: which documents were looked into, what the agent
 * decided, the steps as they happen, and why it stands still. The app forgets it when it closes.
 *
 * Every decided change is kept the moment it is decided, so a run that is stopped, or refused by
 * the model's provider for its quota, goes on later with the changes that are left.
 */

import type { Confidence } from '../domain/agentAnswer.ts';
import type { ItemRef } from '../domain/itemAssignment.ts';
import type { ChangeItem } from '../domain/models.ts';
import { AppError, type ErrorView } from '../errors.ts';
import type { ChangeBasis, SuggestedItems } from './documentExport.ts';
import type { InvestigatorEvent, InvestigatorUsage } from './ports.ts';

const MAX_STEPS = 500;

/** An item as a suggestion names it, with where it opens. */
export interface NamedItem {
  readonly label: string;
  /** "<docType>#<itemNo>" on the review item screen; null: not in the spreadsheet. */
  readonly itemKey: string | null;
}

export interface Suggestion {
  /** Names the suggestion within its document. */
  readonly no: number;
  readonly change: Pick<ChangeItem, 'kind' | 'location' | 'cell' | 'container' | 'segments' | 'before' | 'after' | 'note'>;
  /** The items the rules give now; empty: "AI-?". */
  readonly rule: readonly NamedItem[];
  readonly basis: ChangeBasis;
  /** The agent's answer; empty: it does not know. */
  readonly proposed: readonly NamedItem[];
  readonly confidence: Confidence;
  readonly why: string;
  /** The answer says something else than a rule that had decided. */
  readonly against: boolean;
  /** Whether the export takes it. */
  readonly used: boolean;
}

/** A suggestion with what an export needs to apply it. */
export interface KeptSuggestion extends Omit<Suggestion, 'no'> {
  readonly items: readonly ItemRef[];
}

/** What became of one asked change: a suggestion, or the rule stands (confirmed by the agent,
 * or the agent had nothing against it). */
export type Decision = { readonly suggestion: KeptSuggestion } | { readonly confirmed: boolean };

export type DocumentState = 'waiting' | 'preparing' | 'asking' | 'done' | 'paused' | 'stopped' | 'failed';

export interface InvestigatedDocument {
  readonly documentId: string;
  readonly name: string;
  readonly state: DocumentState;
  /** Changes to decide; null until the document was prepared. */
  readonly total: number | null;
  readonly decided: number;
  readonly batch: { readonly no: number; readonly of: number } | null;
  readonly suggestions: readonly Suggestion[];
  /** Answers that only confirm what a rule had decided: not listed. */
  readonly confirmed: number;
  readonly error: ErrorView | null;
}

export type StepKind = InvestigatorEvent['kind'] | 'work' | 'answer' | 'problem';

export interface InvestigationStep {
  readonly no: number;
  readonly at: string;
  readonly documentId: string | null;
  readonly kind: StepKind;
  readonly text: string;
}

/** paused: the agent cannot go on (quota, its own failure); stopped: the user stopped it. */
export type RunState = 'idle' | 'running' | 'paused' | 'stopped' | 'done';

export interface InvestigationView {
  readonly state: RunState;
  /** Why it is paused. */
  readonly reason: ErrorView | null;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
  readonly usage: InvestigatorUsage;
  readonly documents: readonly InvestigatedDocument[];
  readonly steps: readonly InvestigationStep[];
  readonly ref: string | null;
}

interface Entry {
  readonly documentId: string;
  readonly name: string;
  state: DocumentState;
  total: number | null;
  batch: { readonly no: number; readonly of: number } | null;
  error: ErrorView | null;
  /** By `PreparedChange.id`, in the order decided; `order` is the change's place in the document. */
  readonly decisions: Map<string, { readonly no: number; readonly order: number; decision: Decision }>;
}

const suggestionOf = (d: Decision): KeptSuggestion | null => ('suggestion' in d ? d.suggestion : null);

export class InvestigationBoard {
  private readonly now: () => string;
  private readonly entries = new Map<string, Entry>();
  private steps: InvestigationStep[] = [];
  private nextStep = 1;
  private state: RunState = 'idle';
  private reason: ErrorView | null = null;
  private startedAt: string | null = null;
  private endedAt: string | null = null;
  private ref: string | null = null;
  private usage: InvestigatorUsage = { modelCalls: 0, tokens: null };
  /** Told of every change, with the newest step's words when there is one. */
  onChange: (words: string | null) => void = () => undefined;

  constructor(now: () => string = () => new Date().toISOString()) {
    this.now = now;
  }

  /** Begins a run. `keep`: go on with what the documents have; else they start over. */
  begin(documents: readonly { readonly documentId: string; readonly name: string }[], keep: boolean, ref: string | null): void {
    if (!keep) {
      this.steps = [];
      this.usage = { modelCalls: 0, tokens: null };
    }
    for (const { documentId, name } of documents) {
      const entry = keep ? this.entries.get(documentId) : undefined;
      if (entry) Object.assign(entry, { state: 'waiting', error: null, batch: null });
      else this.entries.set(documentId, { documentId, name, state: 'waiting', total: null, batch: null, error: null, decisions: new Map() });
    }
    this.state = 'running';
    this.reason = null;
    this.startedAt = this.now();
    this.endedAt = null;
    this.ref = ref;
    this.onChange(null);
  }

  end(state: Exclude<RunState, 'idle' | 'running'>, reason: ErrorView | null = null): void {
    this.state = state;
    this.reason = reason;
    this.endedAt = this.now();
    this.onChange(null);
  }

  step(kind: StepKind, text: string, documentId: string | null = null): void {
    this.steps = [...this.steps, { no: this.nextStep++, at: this.now(), documentId, kind, text }].slice(-MAX_STEPS);
    this.onChange(text);
  }

  addUsage(usage: InvestigatorUsage): void {
    this.usage = {
      modelCalls: this.usage.modelCalls + usage.modelCalls,
      tokens: usage.tokens === null ? this.usage.tokens : (this.usage.tokens ?? 0) + usage.tokens,
    };
  }

  update(documentId: string, patch: Partial<Pick<Entry, 'state' | 'total' | 'batch' | 'error'>>): void {
    Object.assign(this.entry(documentId), patch);
    this.onChange(null);
  }

  decide(documentId: string, changeId: string, order: number, decision: Decision): void {
    const { decisions } = this.entry(documentId);
    decisions.set(changeId, { no: decisions.size + 1, order, decision });
  }

  isDecided(documentId: string, changeId: string): boolean {
    return this.entries.get(documentId)?.decisions.has(changeId) ?? false;
  }

  /** Forgets decisions on changes that are no longer asked about (the document was compared
   * again in between). */
  keepOnly(documentId: string, changeIds: ReadonlySet<string>): void {
    const { decisions } = this.entry(documentId);
    for (const id of decisions.keys()) if (!changeIds.has(id)) decisions.delete(id);
  }

  clear(): void {
    this.entries.clear();
    this.steps = [];
    this.state = 'idle';
    this.reason = null;
    this.startedAt = null;
    this.endedAt = null;
    this.ref = null;
    this.usage = { modelCalls: 0, tokens: null };
  }

  /** Documents a run did not finish, in their order. */
  unfinished(): string[] {
    return [...this.entries.values()].filter((e) => e.state !== 'done').map((e) => e.documentId);
  }

  view(): InvestigationView {
    return {
      state: this.state, reason: this.reason, startedAt: this.startedAt, endedAt: this.endedAt, usage: this.usage, ref: this.ref, steps: this.steps,
      documents: [...this.entries.values()].map((e) => {
        const decided = [...e.decisions.values()].sort((a, b) => a.order - b.order);
        return {
          documentId: e.documentId, name: e.name, state: e.state, total: e.total, decided: decided.length, batch: e.batch, error: e.error,
          confirmed: decided.filter((d) => 'confirmed' in d.decision && d.decision.confirmed).length,
          suggestions: decided.flatMap(({ no, decision }) => {
            const kept = suggestionOf(decision);
            if (!kept) return [];
            const { items: _items, ...view } = kept;
            return [{ no, ...view }];
          }),
        };
      }),
    };
  }

  /** Ticks or unticks suggestions; one without an answer stays out. */
  use(documentId: string, numbers: readonly number[], used: boolean): void {
    const chosen = new Set(numbers);
    for (const entry of this.entry(documentId).decisions.values()) {
      const kept = suggestionOf(entry.decision);
      if (kept?.items.length && chosen.has(entry.no)) entry.decision = { suggestion: { ...kept, used } };
    }
  }

  /** The ticked suggestions by document and change, for the export. */
  accepted(): Map<string, SuggestedItems> {
    return new Map([...this.entries.values()].map((e) => [e.documentId, new Map([...e.decisions].flatMap(([id, { decision }]) => {
      const kept = suggestionOf(decision);
      return kept?.used ? [[id, kept.items] as const] : [];
    }))]));
  }

  private entry(documentId: string): Entry {
    const entry = this.entries.get(documentId);
    if (!entry) throw new AppError('E-APP-404', 'the document has no investigation');
    return entry;
  }
}
