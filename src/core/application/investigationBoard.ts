/**
 * The investigation's state: which documents were looked into, what the agent decided, the steps
 * as they happen, and why it stands still. There is one, the latest: starting over replaces it,
 * Discard and Reset drop it. It is written to a file as it changes (`dump`, `load`), so closing
 * or updating the app loses nothing.
 *
 * Every decided change is kept the moment it is decided, so a run that is stopped, or refused by
 * the model's provider for its quota, goes on later with the changes that are left.
 */

import type { Confidence } from '../domain/agentAnswer.ts';
import type { ItemRef } from '../domain/itemAssignment.ts';
import type { ChangeItem } from '../domain/models.ts';
import { AppError, type ErrorView } from '../errors.ts';
import { anyPlanId, byChange, type ChangeBasis, type SuggestedItems } from './documentExport.ts';
import type { InvestigatorEvent, InvestigatorUsage, LiveState } from './ports.ts';

const MAX_STEPS = 500;
/** Of a thought, a question or a reply kept with its step. */
const MAX_DETAIL = 12_000;
/** Of what the model is writing now; the end is what matters. */
const LIVE_CHARS = 6_000;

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
  /** The rule stands: the agent agrees with it, or has nothing against it. */
  readonly settled: boolean;
  /** The items it could be, for choosing by hand. */
  readonly candidates: readonly NamedItem[];
  /** The items the user typed in: they win over the rule and the agent. Null: none. */
  readonly entered: readonly NamedItem[] | null;
}

/** Items typed in by the user, with the names shown for them. */
export interface EnteredItems {
  readonly items: readonly ItemRef[];
  readonly named: readonly NamedItem[];
}

/** A suggestion with what an export needs to apply it. */
export interface KeptSuggestion extends Omit<Suggestion, 'no' | 'entered'> {
  readonly items: readonly ItemRef[];
  readonly candidateRefs: readonly ItemRef[];
}

export type DocumentState = 'waiting' | 'preparing' | 'asking' | 'done' | 'paused' | 'stopped' | 'failed';

export interface InvestigatedDocument {
  readonly documentId: string;
  readonly name: string;
  readonly state: DocumentState;
  /** Changes to decide; null until the document was prepared. */
  readonly total: number | null;
  readonly decided: number;
  readonly batch: { readonly no: number; readonly of: number } | null;
  /** Every decided change, in document order; the settled ones have nothing to decide. */
  readonly suggestions: readonly Suggestion[];
  readonly error: ErrorView | null;
}

export type StepKind = InvestigatorEvent['kind'] | 'work' | 'answer' | 'problem';

export interface InvestigationStep {
  readonly no: number;
  readonly at: string;
  readonly documentId: string | null;
  readonly kind: StepKind;
  readonly text: string;
  /** The whole thought, question or reply behind it. */
  readonly detail?: string;
}

/** What the model does at this moment. */
export interface InvestigationLive {
  readonly documentId: string;
  readonly kind: LiveState['kind'];
  /** The end of what it is thinking or writing. */
  readonly text: string;
  readonly chars: number;
  /** When this kind of doing began, and the last sign of life. */
  readonly since: string;
  readonly lastAt: string;
  readonly until: string | null;
  readonly attempt: number;
}

/** paused: the agent cannot go on (quota, its own failure); stopped: the user stopped it. */
export type RunState = 'idle' | 'running' | 'paused' | 'stopped' | 'done';

/** Grows when the view changes so that an older window could not read it. */
const FORMAT = 2;

export interface InvestigationView {
  /** Absent in the app's first two versions: a window that finds none speaks to an older app. */
  readonly format: typeof FORMAT;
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

interface DecidedChange {
  readonly no: number;
  readonly order: number;
  kept: KeptSuggestion;
}

interface Entry {
  readonly documentId: string;
  readonly name: string;
  state: DocumentState;
  total: number | null;
  batch: { readonly no: number; readonly of: number } | null;
  error: ErrorView | null;
  /** By `PreparedChange.id`, in the order decided; `order` is the change's place in the document. */
  readonly decisions: Map<string, DecidedChange>;
  /** The user's own entries by change. They outlive starting over. */
  entered: Map<string, EnteredItems>;
}

/** An investigation as a file holds it. */
export interface SavedInvestigation {
  readonly format: typeof FORMAT;
  readonly state: RunState;
  readonly reason: ErrorView | null;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
  readonly ref: string | null;
  readonly usage: InvestigatorUsage;
  readonly steps: readonly InvestigationStep[];
  readonly documents: readonly (Omit<Entry, 'decisions' | 'entered'> & { readonly decisions: readonly (readonly [string, DecidedChange])[]; readonly entered: readonly (readonly [string, EnteredItems])[] })[];
}

/** True for what `dump` wrote (checked in its outline: the file is the app's own). */
export const isSavedInvestigation = (value: unknown): value is SavedInvestigation => {
  const saved = value as Partial<SavedInvestigation> | null;
  return typeof saved === 'object' && saved !== null && saved.format === FORMAT && typeof saved.state === 'string' && Array.isArray(saved.steps) && Array.isArray(saved.documents)
    && saved.documents.every((d) => typeof d.documentId === 'string' && Array.isArray(d.decisions) && Array.isArray(d.entered));
};

export const SAVED_FORMAT = FORMAT;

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
  private now_: InvestigationLive | null = null;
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
      else this.entries.set(documentId, { documentId, name, state: 'waiting', total: null, batch: null, error: null, decisions: new Map(), entered: this.entries.get(documentId)?.entered ?? new Map() });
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

  /** What the model does now; null when nothing is asked. Never saved and not told to
   * `onChange`: it changes with every word, so who shows it asks for it. */
  live(): InvestigationLive | null {
    return this.now_;
  }

  setLive(documentId: string, state: LiveState | null): void {
    const at = this.now();
    this.now_ = state && {
      documentId, kind: state.kind, text: state.text.slice(-LIVE_CHARS), chars: state.text.length, until: state.until, attempt: state.attempt,
      since: this.now_?.kind === state.kind && this.now_.documentId === documentId ? this.now_.since : at, lastAt: at,
    };
  }

  step(kind: StepKind, text: string, documentId: string | null = null, detail: string | null = null): void {
    const more = detail && detail.trim() !== text ? { detail: detail.length > MAX_DETAIL ? `${detail.slice(0, MAX_DETAIL)}…` : detail } : {};
    this.steps = [...this.steps, { no: this.nextStep++, at: this.now(), documentId, kind, text, ...more }].slice(-MAX_STEPS);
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

  decide(documentId: string, changeId: string, order: number, kept: KeptSuggestion): void {
    const { decisions, total } = this.entry(documentId);
    decisions.set(changeId, { no: decisions.get(changeId)?.no ?? decisions.size + 1, order, kept });
    this.onChange(`${decisions.size} of ${total ?? decisions.size} decided`);
  }

  isDecided(documentId: string, changeId: string): boolean {
    const decisions = this.entries.get(documentId)?.decisions;
    return decisions ? byChange(decisions, changeId) !== undefined : false;
  }

  /** Forgets decisions on changes that are no longer asked about (the document was compared
   * again in between). */
  keepOnly(documentId: string, changeIds: ReadonlySet<string>): void {
    const { decisions } = this.entry(documentId);
    const loose = new Set([...changeIds].map(anyPlanId));
    for (const id of decisions.keys()) if (!changeIds.has(id) && !loose.has(id)) decisions.delete(id);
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
    this.onChange(null);
  }

  /** Everything, as plain data for a file. */
  dump(): SavedInvestigation {
    return {
      format: FORMAT, state: this.state, reason: this.reason, startedAt: this.startedAt, endedAt: this.endedAt, ref: this.ref, usage: this.usage, steps: this.steps,
      documents: [...this.entries.values()].map((e) => ({ ...e, decisions: [...e.decisions], entered: [...e.entered] })),
    };
  }

  /** Takes a saved investigation in. One that was running when the app ended reads as stopped. */
  load(saved: SavedInvestigation): void {
    const cut = saved.state === 'running';
    this.entries.clear();
    for (const d of saved.documents) {
      this.entries.set(d.documentId, {
        ...d, batch: null, state: cut && ['waiting', 'preparing', 'asking'].includes(d.state) ? 'stopped' : d.state, decisions: new Map(d.decisions), entered: new Map(d.entered),
      });
    }
    this.steps = [...saved.steps];
    this.nextStep = (this.steps[this.steps.length - 1]?.no ?? 0) + 1;
    this.state = cut ? 'stopped' : saved.state;
    this.reason = saved.reason;
    this.startedAt = saved.startedAt;
    this.endedAt = saved.endedAt ?? this.steps[this.steps.length - 1]?.at ?? saved.startedAt;
    this.ref = saved.ref;
    this.usage = saved.usage;
  }

  view(): InvestigationView {
    return {
      format: FORMAT, state: this.state, reason: this.reason, startedAt: this.startedAt, endedAt: this.endedAt, usage: this.usage, ref: this.ref, steps: this.steps,
      documents: [...this.entries.values()].map((e) => {
        const decided = [...e.decisions].map(([changeId, d]) => ({ changeId, ...d })).sort((a, b) => a.order - b.order);
        return {
          documentId: e.documentId, name: e.name, state: e.state, total: e.total, decided: decided.length, batch: e.batch, error: e.error,
          suggestions: decided.map(({ changeId, no, kept }) => {
            const { items: _items, candidateRefs: _refs, ...view } = kept;
            const entered = e.entered.get(changeId);
            return { no, ...view, used: entered ? true : view.used, entered: entered?.named ?? null };
          }),
        };
      }),
    };
  }

  /** Ticks or unticks suggestions; one without an answer stays out. Unticking takes the user's
   * own entry back too. */
  use(documentId: string, numbers: readonly number[], used: boolean): void {
    const chosen = new Set(numbers);
    const entry = this.entry(documentId);
    for (const [changeId, decision] of entry.decisions) {
      if (!chosen.has(decision.no)) continue;
      if (!used) entry.entered.delete(changeId);
      if (decision.kept.items.length && !decision.kept.settled) decision.kept = { ...decision.kept, used };
    }
    this.onChange(null);
  }

  /** The items a suggestion may be given by hand, as references. */
  candidatesOf(documentId: string, no: number): readonly ItemRef[] {
    return this.decisionOf(documentId, no).kept.candidateRefs;
  }

  /** Sets what the user typed in for a change; null takes it back. */
  enter(documentId: string, no: number, entered: EnteredItems | null): void {
    const { changeId } = this.decisionOf(documentId, no);
    if (entered) this.entry(documentId).entered.set(changeId, entered);
    else this.entry(documentId).entered.delete(changeId);
    this.onChange(null);
  }

  /** What the export takes, by document and change: the user's entries and the ticked answers. */
  accepted(): Map<string, SuggestedItems> {
    return new Map([...this.entries.values()].map((e) => [e.documentId, new Map<string, { items: readonly ItemRef[]; byUser: boolean }>([
      ...[...e.decisions].flatMap(([id, { kept }]) => (kept.used ? [[id, { items: kept.items, byUser: false }] as const] : [])),
      ...[...e.entered].map(([id, { items }]) => [id, { items, byUser: true }] as const),
    ])]));
  }

  private decisionOf(documentId: string, no: number): { readonly changeId: string; readonly kept: KeptSuggestion } {
    for (const [changeId, decision] of this.entry(documentId).decisions) if (decision.no === no) return { changeId, kept: decision.kept };
    throw new AppError('E-APP-404', `suggestion ${no}`);
  }

  private entry(documentId: string): Entry {
    const entry = this.entries.get(documentId);
    if (!entry) throw new AppError('E-APP-404', 'the document has no investigation');
    return entry;
  }
}
