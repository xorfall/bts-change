/**
 * The agent's suggestions for one document: one flat list in document order under sticky section
 * titles. A tick means the export takes it. An item's name opens it in Review items; Back returns
 * to the same place here. "Enter item" takes the user's own answer for any change; it is used by
 * the export whatever the rule and the agent say. Changes on which the agent agrees with the rule
 * are behind their own filter. An answer against a rule
 * and an unsure one start unticked and say why; an answer of "not known" has nothing to tick.
 */

import { Fragment, useMemo, useState } from 'react';
import type { ErrorView, InvestigatedDocument, NamedItem, Suggestion } from '../../shared/api.ts';
import { DiffText } from '../components/DiffText.tsx';
import { Mark } from '../components/Mark.tsx';
import { Button, Segmented } from '../components/ui.tsx';
import { plural } from '../lib/format.ts';
import { CONFIDENCE_WORDS, RULE_BASIS_WORDS } from '../lib/states.ts';

type Filter = 'all' | 'used' | 'against' | 'unknown' | 'entered' | 'settled';

/** There is something to decide, or the user decided it. */
export const isOpenSuggestion = (s: Suggestion): boolean => !s.settled || s.entered !== null;

const known = (s: Suggestion): boolean => s.proposed.length > 0;
const MATCHES: Record<Filter, (s: Suggestion) => boolean> = {
  all: isOpenSuggestion, used: (s) => s.used, against: (s) => s.against, unknown: (s) => !s.settled && !known(s) && !s.entered, entered: (s) => s.entered !== null, settled: (s) => s.settled && !s.entered,
};

const labels = (items: readonly NamedItem[]): string => items.map((i) => i.label).join(', ');

const Items = ({ items, onOpenItem }: { items: readonly NamedItem[]; onOpenItem: (itemKey: string) => void }) => (
  <>
    {items.map((item, i) => (
      <Fragment key={item.label}>
        {i ? ', ' : ''}
        {item.itemKey ? <button type="button" className="link-btn mono" title={`Open ${item.label} in Review items`} onClick={() => onOpenItem(item.itemKey as string)}>{item.label}</button> : item.label}
      </Fragment>
    ))}
  </>
);

/** Typing in a change's items: the candidates are one press away, any other number is typed. */
const Entry = ({ suggestion: s, onSave, onCancel }: { suggestion: Suggestion; onSave: (text: string) => Promise<ErrorView | null>; onCancel: () => void }) => {
  const [text, setText] = useState(labels(s.entered ?? []));
  const [problem, setProblem] = useState<string | null>(null);
  const names = text.split(',').map((t) => t.trim()).filter(Boolean);
  const toggle = (label: string): void => setText((names.includes(label) ? names.filter((n) => n !== label) : [...names, label]).join(', '));
  const save = async (): Promise<void> => {
    const refused = await onSave(text);
    if (refused) setProblem(refused.detail || refused.title);
    else onCancel();
  };
  return (
    <form className="suggestion-entry" onSubmit={(e) => { e.preventDefault(); void save(); }} onKeyDown={(e) => { if (e.key === 'Escape') onCancel(); }}>
      {s.candidates.length ? (
        <div className="segmented" role="group" aria-label="Likely items">
          {s.candidates.map((c) => <button key={c.label} type="button" aria-pressed={names.includes(c.label)} className={`segment mono${names.includes(c.label) ? ' is-active' : ''}`} onClick={() => toggle(c.label)}>{c.label}</button>)}
        </div>
      ) : null}
      <input className="input mono" autoFocus value={text} onChange={(e) => { setText(e.target.value); setProblem(null); }} placeholder="AI-63, 68" aria-label="Items of this change" spellCheck={false} />
      <Button type="submit" kind="primary" disabled={!names.length}>Use</Button>
      <Button onClick={onCancel}>Cancel</Button>
      {problem ? <Mark kind="warn" label={problem} /> : null}
    </form>
  );
};

interface RowProps {
  readonly suggestion: Suggestion;
  readonly editing: boolean;
  onEdit(open: boolean): void;
  onUse(used: boolean): void;
  onEnter(text: string | null): Promise<ErrorView | null>;
  onOpenItem(itemKey: string): void;
}

const Row = ({ suggestion: s, editing, onEdit, onUse, onEnter, onOpenItem }: RowProps) => (
  <div className="suggestion">
    <input type="checkbox" checked={s.used} disabled={!s.entered && (s.settled || !known(s))} onChange={(e) => onUse(e.target.checked)}
      aria-label={s.entered ? `Use ${labels(s.entered)}` : known(s) ? `Use ${labels(s.proposed)}` : 'No suggestion'} />
    <div className="export-main">
      <div className="suggestion-verdict">
        <span className="mono ui-muted">{s.rule.length ? <Items items={s.rule} onOpenItem={onOpenItem} /> : 'AI-?'}</span>
        {s.entered ? (
          <>
            <span className="arrow" aria-label="to">→</span>
            <strong className="mono suggestion-proposed"><Items items={s.entered} onOpenItem={onOpenItem} /></strong>
            <span>entered by you</span>
            {s.settled ? null : <span className="ui-muted">opencode: <span className="mono">{labels(s.proposed) || 'not known'}</span></span>}
          </>
        ) : s.settled ? <span className="ui-muted">{known(s) ? 'the agent agrees with the rule' : 'the agent does not know; the rule stands'}</span> : (
          <>
            <span className="arrow" aria-label="to">→</span>
            {known(s) ? <strong className="mono suggestion-proposed"><Items items={s.proposed} onOpenItem={onOpenItem} /></strong> : <Mark kind="unknown" label="Not known" />}
            {known(s) ? <span className="ui-muted">{CONFIDENCE_WORDS[s.confidence]}</span> : null}
            {s.against ? <Mark kind="warn" label={`Against the rule (${RULE_BASIS_WORDS[s.basis]})`} /> : null}
          </>
        )}
        {s.change.cell ? <span className="mono ui-faint">{s.change.cell}</span> : null}
        <span className="suggestion-act">
          {s.entered && !editing ? <button type="button" className="link-btn" onClick={() => void onEnter(null)}>Take back</button> : null}
          {editing ? null : <button type="button" className="link-btn" onClick={() => onEdit(true)}>{s.entered ? 'Change…' : 'Enter item…'}</button>}
        </span>
      </div>
      {editing ? <Entry suggestion={s} onSave={onEnter} onCancel={() => onEdit(false)} /> : null}
      {s.why && !s.entered ? <span className="ui-muted suggestion-why">{s.why}</span> : null}
      <DiffText item={s.change} />
    </div>
  </div>
);

export const SuggestionReview = ({ document, onUse, onEnter, onOpenItem }: {
  document: InvestigatedDocument;
  onUse: (numbers: readonly number[], used: boolean) => void;
  onEnter: (no: number, text: string | null) => Promise<ErrorView | null>;
  onOpenItem: (itemKey: string) => void;
}) => {
  const [editing, setEditing] = useState<number | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  // Rows chosen when the filter was pressed: ticking must not make the row leave at once.
  const [held, setHeld] = useState<ReadonlySet<number> | null>(null);
  const count = (f: Filter): number => document.suggestions.filter(MATCHES[f]).length;
  const shown = document.suggestions.filter((s) => (held ? held.has(s.no) : isOpenSuggestion(s)));
  const groups = useMemo(() => {
    const out: { location: string; items: Suggestion[] }[] = [];
    for (const s of shown) {
      const last = out[out.length - 1];
      if (last && last.location === s.change.location) last.items.push(s);
      else out.push({ location: s.change.location, items: [s] });
    }
    return out;
  }, [shown]);
  const choose = (f: Filter): void => {
    setFilter(f);
    setHeld(f === 'all' ? null : new Set(document.suggestions.filter(MATCHES[f]).map((s) => s.no)));
  };
  const tickable = shown.filter((s) => s.entered || (known(s) && !s.settled));
  const toTick = tickable.filter((s) => !s.used);

  return (
    <>
      <div className="suggestion-bar">
        <Segmented<Filter> label="Show" value={filter} onChange={choose} options={[
          { value: 'all', label: 'All', count: count('all') },
          { value: 'used', label: 'Used', count: count('used') },
          { value: 'against', label: 'Against a rule', count: count('against') },
          { value: 'unknown', label: 'Not known', count: count('unknown') },
          { value: 'entered', label: 'Yours', count: count('entered') },
          { value: 'settled', label: 'Agrees', count: count('settled') },
        ]} />
        <span className="toolbar-group">
          <Button kind="ghost" disabled={!toTick.length} onClick={() => onUse(toTick.map((s) => s.no), true)}>Tick shown</Button>
          <Button kind="ghost" disabled={toTick.length === tickable.length} onClick={() => onUse(tickable.filter((s) => s.used).map((s) => s.no), false)}>Untick shown</Button>
        </span>
      </div>
      <div className="suggestions">
        {groups.map((g, i) => (
          <section key={`${g.location}-${i}`}>
            <div className="change-group">{g.location || 'Before the first heading'}<span className="ui-faint">{plural(g.items.length, 'change')}</span></div>
            {g.items.map((s) => <Row key={s.no} suggestion={s} editing={editing === s.no} onEdit={(open) => setEditing(open ? s.no : null)} onUse={(used) => onUse([s.no], used)} onEnter={(text) => onEnter(s.no, text)} onOpenItem={onOpenItem} />)}
          </section>
        ))}
        {!shown.length ? <Mark kind="none" label="None of these" /> : null}
      </div>
    </>
  );
};
