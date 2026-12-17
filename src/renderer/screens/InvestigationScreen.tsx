/**
 * Investigation: a local agent looks into the changes whose review item the rules leave open,
 * before an export. Left, the documents with how far each is; right, the document's suggestions
 * or the steps as they happen. While it runs, one line always tells the newest step and how long
 * ago it was, whichever tab is open. When the agent cannot go on (quota), the run pauses, keeps
 * every answer and goes on from there. The user's own items win over the rule and the agent.
 *
 * Design: consultation 2026-12-17-1459. The right pane follows the document being looked into until the user picks one.
 */

import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { ErrorView, InvestigatedDocument, InvestigationLive, InvestigationStep, InvestigationView, JobView, ModelTest } from '../../shared/api.ts';
import { ErrorNotice } from '../components/ErrorNotice.tsx';
import { Mark } from '../components/Mark.tsx';
import { Button, Empty, Tabs } from '../components/ui.tsx';
import { call, useCall } from '../lib/api.ts';
import { itemsText, plural } from '../lib/format.ts';
import { useLive, type InvestigationState } from '../lib/investigation.ts';
import type { Navigator } from '../lib/navigation.ts';
import { INVESTIGATED_WORDS, LIVE_WORDS, RUN_WORDS } from '../lib/states.ts';
import { ExportDialog } from './ExportDialog.tsx';
import { isOpenSuggestion, SuggestionReview } from './SuggestionReview.tsx';

type Tab = 'suggestions' | 'steps';

interface Props {
  nav: Navigator;
  jobs: { current: JobView | null; history: readonly JobView[] };
  revision: number;
  visible: boolean;
  investigation: InvestigationState;
  onShowRef: (ref: string) => void;
}

/** After this long without a sign the line turns to a warning: a model may think for a while. */
const QUIET_SECONDS = 60;
/** This near to the end of the steps, new ones keep the end in view. */
const FOLLOW_PX = 40;

const clock = (seconds: number): string => `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
const timeOf = (iso: string): string => new Date(iso).toLocaleTimeString('en-GB');

/** Seconds from `from` to `to`, or to now, ticking. */
const useSeconds = (from: string | null, to: string | null): number => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    if (!from || to) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [from, to]);
  return from ? Math.max(0, Math.round(((to ? Date.parse(to) : now) - Date.parse(from)) / 1000)) : 0;
};

const Elapsed = ({ view }: { view: InvestigationView }) => {
  const seconds = useSeconds(view.startedAt, view.endedAt);
  return <span className="mono investigation-clock" title="Time of this run">{clock(seconds)}</span>;
};

/** "Waiting for the model's first word", with the reason and the next try after a refusal. */
const liveWords = (live: InvestigationLive): string => (live.kind === 'refused' && live.until
  ? `${LIVE_WORDS.refused.label}: ${live.text}. Try ${live.attempt + 1} at ${timeOf(live.until)}` : LIVE_WORDS[live.kind].label);

/** The line that proves it is alive: where it is, what the model does, how long ago its last
 * word came. While there is no word yet it counts up instead. */
const LiveLine = ({ view, active, live, onSteps }: { view: InvestigationView; active: InvestigatedDocument | null; live: InvestigationLive | null; onSteps: () => void }) => {
  const last = view.steps[view.steps.length - 1] ?? null;
  const quiet = useSeconds(live?.lastAt ?? last?.at ?? view.startedAt, null);
  return (
    <div className="investigation-live" role="status">
      <Mark kind={quiet > QUIET_SECONDS ? 'warn' : live ? LIVE_WORDS[live.kind].mark : 'running'} />
      {active ? <span className="mono investigation-live-doc">{active.name}</span> : null}
      {active?.batch ? <span className="ui-num">Batch {active.batch.no} of {active.batch.of}</span> : null}
      <span className="investigation-live-step">{live ? liveWords(live) : last?.text ?? 'Looking for opencode'}</span>
      <span className="ui-muted ui-num investigation-live-ago">{quiet > QUIET_SECONDS ? `no sign for ${clock(quiet)}` : quiet < 2 ? 'now' : `${quiet} s ago`}</span>
      <button type="button" className="link-btn" onClick={onSteps}>Steps ›</button>
    </div>
  );
};

/** What the model is thinking or writing, word by word; its end stays in view. */
const Now = ({ live }: { live: InvestigationLive }) => {
  const box = useRef<HTMLPreElement>(null);
  const seconds = useSeconds(live.since, null);
  useEffect(() => { box.current?.scrollTo({ top: box.current.scrollHeight }); }, [live.text]);
  return (
    <div className="investigation-now">
      <div className="change-line">
        <Mark kind={LIVE_WORDS[live.kind].mark} label={liveWords(live)} />
        <span className="ui-muted ui-num">{clock(seconds)}{live.chars && live.kind !== 'refused' ? ` · ${live.chars.toLocaleString('en')} characters` : ''}</span>
      </div>
      {live.kind === 'asked' && seconds > QUIET_SECONDS ? (
        <span className="ui-muted">The question was sent and nothing came back yet. The model is queued, reading the question, or not reachable. A quota refusal would show here at once.</span>
      ) : null}
      {live.text && live.kind !== 'refused' ? <pre ref={box} className="investigation-words ui-selectable">{live.text}</pre> : null}
    </div>
  );
};

const STEP_MARKS: Record<InvestigationStep['kind'], ReactNode> = {
  work: <Mark kind="none" />, model: <Mark kind="running" />, tool: <Mark kind="none" />, thought: <Mark kind="unknown" />, answer: <Mark kind="ok" />, refused: <Mark kind="warn" />, problem: <Mark kind="warn" />,
};

const Step = ({ step: s }: { step: InvestigationStep }) => {
  const [open, setOpen] = useState(false);
  return (
    <div className={`investigation-step is-${s.kind}`}>
      <span className="mono ui-faint">{timeOf(s.at)}</span>
      {STEP_MARKS[s.kind]}
      <div className="investigation-step-text">
        <span className="ui-selectable">{s.text}</span>
        {s.detail ? <button type="button" className="link-btn" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Hide' : 'Show all ›'}</button> : null}
        {open ? <pre className="investigation-words ui-selectable">{s.detail}</pre> : null}
      </div>
    </div>
  );
};

/** What happened, oldest first, and at the end what the model does now. Follows its end only
 * while the end is in view. */
const Steps = ({ steps, live, running }: { steps: readonly InvestigationStep[]; live: InvestigationLive | null; running: boolean }) => {
  const box = useRef<HTMLDivElement>(null);
  const [following, setFollowing] = useState(true);
  const last = steps[steps.length - 1]?.no;
  useEffect(() => {
    if (following) box.current?.scrollTo({ top: box.current.scrollHeight });
  }, [last, following, live?.kind, live?.chars]);
  if (!steps.length) return <Empty title="No step yet">{running ? 'This document waits for its turn.' : 'The steps of the next run appear here as they happen.'}</Empty>;
  return (
    <div className="investigation-steps-frame">
      <div className="investigation-steps" ref={box} onScroll={(e) => {
        const b = e.currentTarget;
        // A hidden place measures as nothing: that is no scrolling by the user.
        if (b.clientHeight) setFollowing(b.scrollHeight - b.scrollTop - b.clientHeight < FOLLOW_PX);
      }}>
        {steps.map((s) => <Step key={s.no} step={s} />)}
        {live ? <Now live={live} /> : null}
      </div>
      {following ? null : <button type="button" className="ui-btn investigation-latest" onClick={() => setFollowing(true)}>Jump to latest</button>}
    </div>
  );
};

/** One short question to the model, with how fast it answered. */
const ModelTestLine = ({ test }: { test: ModelTest | 'asking' }) => {
  const [since] = useState(() => new Date().toISOString());
  const seconds = useSeconds(since, null);
  return (
    <div className="toolbar-note" role="status">
      {test === 'asking' ? <Mark kind="running" label={`Asking the model one short question · ${clock(seconds)}`} />
        : test.error ? <ErrorNotice error={test.error} />
          : <Mark kind="ok" label={`The model answers: first word after ${((test.firstWordMs ?? test.totalMs) / 1000).toFixed(1)} s, done after ${(test.totalMs / 1000).toFixed(1)} s`} />}
    </div>
  );
};

export const InvestigationScreen = ({ nav, jobs, revision, visible, investigation, onShowRef }: Props) => {
  const list = useCall('exportList', [], [revision]);
  const agent = useCall('investigator', [], [revision, visible]);
  const [left, setLeft] = useState<ReadonlySet<string>>(new Set());
  const [tab, setTab] = useState<Tab | null>(null);
  const [confirming, setConfirming] = useState<'over' | 'discard' | null>(null);
  const [asking, setAsking] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<ErrorView | null>(null);

  const { view } = investigation;
  const documents = list.data?.documents ?? [];
  const found = new Map((view?.documents ?? []).map((d) => [d.documentId, d]));
  const chosen = documents.filter((d) => !left.has(d.id));
  const running = view?.state === 'running';
  const live = useLive(running && visible);
  const [test, setTest] = useState<ModelTest | 'asking' | null>(null);
  const active = view?.documents.find((d) => d.state === 'preparing' || d.state === 'asking') ?? null;
  const unfinished = running ? [] : (view?.documents ?? []).filter((d) => d.state !== 'done' && documents.some((x) => x.id === d.documentId));
  const changesLeft = unfinished.reduce((sum, d) => sum + (d.total === null ? 0 : d.total - d.decided), 0);
  const notLookedAt = unfinished.filter((d) => d.total === null).length;
  const kept = (view?.documents ?? []).reduce((sum, d) => sum + d.decided, 0);
  const keptOfChosen = chosen.reduce((sum, d) => sum + (found.get(d.id)?.decided ?? 0), 0);
  const typed = (view?.documents ?? []).reduce((sum, d) => sum + d.suggestions.filter((s) => s.entered).length, 0);
  const total = (view?.documents ?? []).reduce((sum, d) => sum + (d.total ?? 0), 0);

  const pickedId = nav.location.investigationDocument;
  const shownId = (pickedId && documents.some((d) => d.id === pickedId) ? pickedId : null) ?? active?.documentId ?? view?.documents.find((d) => d.suggestions.length)?.documentId ?? documents[0]?.id ?? null;
  const shown = shownId ? found.get(shownId) ?? null : null;
  const shownName = documents.find((d) => d.id === shownId)?.name ?? '';
  const steps = (view?.steps ?? []).filter((s) => s.documentId === null || s.documentId === shownId);
  const showing: Tab = tab ?? (shown?.suggestions.length && shown.documentId !== active?.documentId ? 'suggestions' : 'steps');

  const otherJob = jobs.current && jobs.current.kind !== 'investigate' ? jobs.current.label : null;
  const unavailable = agent.data?.available === false ? agent.data.reason : null;
  const cannot = asking || running || test === 'asking' || Boolean(otherJob) || !agent.data?.available;
  const why = otherJob ? `${otherJob} is running` : unavailable ?? undefined;

  const start = async (ids: readonly string[], mode: 'new' | 'continue'): Promise<void> => {
    setError(null);
    setConfirming(null);
    setTest(null);
    setAsking(true);
    if (mode === 'new') setTab(null);
    const answer = await call('startInvestigation', [...ids], mode);
    setAsking(false);
    if (!answer.ok) setError(answer.error);
  };
  const stop = (): void => { void call('stopInvestigation').then((answer) => { if (!answer.ok) setError(answer.error); }); };
  const toggle = (id: string): void => setLeft((prior) => {
    const next = new Set(prior);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const testModel = async (): Promise<void> => {
    setTest('asking');
    const answer = await call('testModel');
    setTest(answer.ok ? answer.value : { firstWordMs: null, totalMs: 0, error: answer.error });
  };
  const openSettings = (): void => nav.push({ place: 'settings' });

  const run = RUN_WORDS[view?.state ?? 'idle'];
  const leftWords = [changesLeft ? plural(changesLeft, 'change') : '', notLookedAt ? `${plural(notLookedAt, 'document')} not looked at yet` : ''].filter(Boolean).join(' and ');

  return (
    <>
      <div className="toolbar-note investigation-head">
        <Mark kind={run.mark} label={run.label} />
        {view && view.state !== 'idle' ? (
          <>
            <span className="ui-num">{kept} of {plural(total, 'change')} decided</span>
            <Elapsed view={view} />
            {view.usage.modelCalls ? <span className="ui-num">{plural(view.usage.modelCalls, 'model call')}{view.usage.tokens === null ? '' : ` · ${(view.usage.tokens / 1000).toFixed(1)}k tokens`}</span> : null}
            {view.ref ? <button type="button" className="link-btn mono" onClick={() => onShowRef(view.ref as string)}>ref {view.ref}</button> : null}
          </>
        ) : <span>opencode suggests a review item for the changes the rules leave open. It stays until you start over or discard it.</span>}
        <span className="toolbar-end">
          {running ? <Button onClick={stop}>Stop</Button> : confirming ? (
            <>
              <span>{confirming === 'over' ? `Starting over drops ${plural(keptOfChosen, 'decision')}; items you typed in stay` : `Discarding drops ${plural(kept, 'decision')}${typed ? ` and ${plural(typed, 'item')} you typed in` : ''}`}</span>
              <Button onClick={() => setConfirming(null)}>Keep them</Button>
              {confirming === 'over' ? <Button kind="primary" disabled={cannot} onClick={() => void start(chosen.map((d) => d.id), 'new')}>Start over</Button>
                : <Button kind="danger" onClick={() => { setConfirming(null); investigation.discard(); }}>Discard</Button>}
            </>
          ) : (
            <>
              <Button kind="ghost" disabled={cannot} title="One short question: does the model answer, and how fast?" onClick={() => void testModel()}>Test the model</Button>
              {view?.documents.length ? <Button kind="ghost" onClick={() => setConfirming('discard')}>Discard…</Button> : null}
              <Button kind={kept ? 'default' : 'primary'} disabled={cannot || !chosen.length} title={why} onClick={() => (keptOfChosen ? setConfirming('over') : void start(chosen.map((d) => d.id), 'new'))}>
                {keptOfChosen ? 'Start over with' : 'Investigate'} {plural(chosen.length, 'document')}
              </Button>
              {kept ? <Button kind={unfinished.length ? 'default' : 'primary'} onClick={() => setExporting(true)} title="Word files that take the ticked suggestions">Export…</Button> : null}
            </>
          )}
        </span>
      </div>
      {test && !running ? <ModelTestLine key={String(test === 'asking')} test={test} /> : null}
      {running && view ? <LiveLine view={view} active={active} live={live} onSteps={() => { setTab('steps'); nav.replace({ investigationDocument: null }); }} /> : null}
      {unfinished.length && !confirming && view ? (
        <div className="notice notice-warn investigation-pause" role="status">
          <div className="notice-head">
            <Mark kind="warn" />
            <strong className="notice-title">{view.reason ? view.reason.title : view.state === 'stopped' ? 'You stopped it' : 'Some documents are not finished'}</strong>
            {view.reason ? <span className="code-chip">{view.reason.code}</span> : null}
            <span className="ui-num">{plural(kept, 'decision')} kept{leftWords ? ` · ${leftWords} left` : ''}</span>
            <span className="toolbar-end">
              {view.reason ? <Button onClick={openSettings}>Change the model…</Button> : null}
              <Button kind="primary" disabled={cannot} title={why} onClick={() => void start(unfinished.map((d) => d.documentId), 'continue')}>Continue</Button>
            </span>
          </div>
          {view.reason?.detail ? <p className="notice-text ui-selectable">{view.reason.detail}</p> : null}
        </div>
      ) : null}
      {unavailable ? (
        <div className="notice notice-warn investigation-pause">
          <div className="notice-head"><Mark kind="warn" /><strong className="notice-title">opencode cannot be used</strong><span>{unavailable}</span><span className="toolbar-end"><Button onClick={openSettings}>Open Settings</Button></span></div>
        </div>
      ) : null}
      {[error, list.error, investigation.error, agent.error].map((e, i) => (e ? <div key={i} className="toolbar-note"><ErrorNotice error={e} /></div> : null))}
      {list.data && !documents.length ? <Empty title="No compared document yet">Sync and compare the findings first; their documents then appear here.</Empty> : (
        <div className="ai-work investigation-work">
          <aside className="ai-list" aria-label="Documents">
            <div className="ai-rows">
              {documents.map((d) => {
                const state = found.get(d.id);
                const words = state ? INVESTIGATED_WORDS[state.state] : null;
                const open = state ? state.suggestions.filter(isOpenSuggestion) : [];
                const unsettled = open.filter((s) => !s.proposed.length && !s.entered).length;
                return (
                  <div key={d.id} className={`ai-row investigation-doc${d.id === shownId ? ' is-selected' : ''}`}>
                    <input type="checkbox" checked={!left.has(d.id)} disabled={running} onChange={() => toggle(d.id)} aria-label={`Investigate ${d.name}`} />
                    <button type="button" aria-current={d.id === shownId} onClick={() => nav.replace({ investigationDocument: d.id })}>
                      <span className="mono investigation-name" title={`${d.repoKey} · ${d.path}`}>{d.name}</span>
                      {words && state ? (
                        <>
                          <Mark kind={words.mark} label={`${words.label}${state.total === null ? '' : state.total === 0 ? ' · nothing to decide' : ` · ${state.decided} of ${state.total} decided`}`} />
                          {open.length ? <span className="ui-muted ui-num">{plural(open.length, 'suggestion')} · {open.filter((s) => s.used).length} used{unsettled ? ` · ${unsettled} not known` : ''}</span> : null}
                        </>
                      ) : <span className="ui-muted">{itemsText(d.items)}</span>}
                    </button>
                  </div>
                );
              })}
            </div>
          </aside>
          <section className="ai-focus" aria-label={shownName}>
            <div className="investigation-title"><strong className="mono">{shownName}</strong>{shown?.error ? <ErrorNotice error={shown.error} compact /> : null}</div>
            <Tabs<Tab> active={showing} onChange={setTab} tabs={[{ key: 'suggestions', label: 'Suggestions', count: shown?.suggestions.filter(isOpenSuggestion).length ?? 0 }, { key: 'steps', label: 'Steps', count: steps.length }]} />
            {showing === 'steps' ? <Steps key={shownId ?? ''} steps={steps} live={live?.documentId === shownId ? live : null} running={running} /> : shown?.suggestions.length ? (
              <div className="investigation-body">
                <SuggestionReview key={`${shown.documentId}-${view?.steps[0]?.no ?? 0}`} document={shown} onUse={(numbers, used) => investigation.use(shown.documentId, numbers, used)}
                  onEnter={(no, text) => investigation.enter(shown.documentId, no, text)} onOpenItem={(itemKey) => nav.push({ place: 'review', reviewItem: itemKey })} />
              </div>
            ) : (
              <Empty title={shown?.state === 'done' ? 'Nothing to decide' : 'No suggestion yet'}>
                {shown?.state === 'done' ? 'The rules settle every change of this document.' : 'Suggestions appear here batch by batch while the investigation runs.'}
              </Empty>
            )}
          </section>
        </div>
      )}
      {exporting ? (
        <ExportDialog jobs={jobs} investigation={view} onClose={() => setExporting(false)} onShowRef={(ref) => { setExporting(false); onShowRef(ref); }}
          onOpenInvestigation={(id) => { setExporting(false); nav.replace({ investigationDocument: id }); }} />
      ) : null}
    </>
  );
};
