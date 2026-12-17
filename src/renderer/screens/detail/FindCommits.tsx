/**
 * "Find commits…": three ways to find the commits of a finding, one at a time:
 *   Look in activity   code host links written in the description, comments and work logs
 *   Search code host   recent commits, ranked, with the reasons for each rank
 *   Paste a link       commit, pull request or branch links the user pastes
 *
 * Nothing is linked until Link is pressed; Unlink takes it back here or in Development. After
 * linking, "Compare documents" brings the change in. Each way keeps its result while the
 * dialog is open.
 *
 * Top-anchored dialog (OVR-09) with a results area of one height for all three ways (OVR-03).
 */

import { useEffect, useState, type ReactNode } from 'react';
import type { Args, CandidateResult, ErrorView, FindingDetail, NamedResult, Result } from '../../../shared/api.ts';
import { ErrorNotice } from '../../components/ErrorNotice.tsx';
import { Mark } from '../../components/Mark.tsx';
import { Modal } from '../../components/Modal.tsx';
import { Button, Segmented } from '../../components/ui.tsx';
import { call, useCall } from '../../lib/api.ts';
import { dateTime, firstLine, plural, shortSha } from '../../lib/format.ts';

type Way = 'activity' | 'search' | 'paste';
type PathMode = 'auto' | 'none' | 'custom';
type Candidate = CandidateResult['candidates'][number];

interface Found<T> {
  readonly result: T | null;
  readonly error: ErrorView | null;
  readonly busy: boolean;
}
const NOTHING = { result: null, error: null, busy: false } as const;

const linkKind = (link: NamedResult['links'][number]): string =>
  (link.kind === 'commit' ? 'Commit' : link.kind === 'pull_request' ? `Pull request #${link.prNumber}` : `Branch ${link.branch}`);
const linkSource = ({ source }: NamedResult['links'][number]): string => {
  const when = source.created ? ` · ${dateTime(source.created)}` : '';
  if (source.kind === 'pasted') return 'pasted';
  return source.kind === 'description' ? `in the description${when}` : `${source.kind === 'worklog' ? 'work log' : 'comment'} by ${source.author ?? 'someone'}${when}`;
};

export const FindCommits = ({ detail, running, onClose, onChanged, onStart }: {
  detail: FindingDetail;
  running: boolean;
  onClose: () => void;
  onChanged: () => void;
  onStart: (request: Args<'startJob'>[0]) => Promise<void>;
}) => {
  const key = detail.row.key;
  const [way, setWay] = useState<Way>('activity');
  const [activity, setActivity] = useState<Found<NamedResult>>(NOTHING);
  const [search, setSearch] = useState<Found<CandidateResult>>(NOTHING);
  const [pasted, setPasted] = useState<Found<NamedResult>>(NOTHING);
  const [pathMode, setPathMode] = useState<PathMode>('auto');
  const [path, setPath] = useState('');
  const [days, setDays] = useState(30);
  const [text, setText] = useState('');
  /** null: the pattern in Settings, shown once it is read. */
  const [pattern, setPattern] = useState<string | null>(null);
  const [onlyMatching, setOnlyMatching] = useState(false);
  const settings = useCall('settings', [], []);
  const shownPattern = pattern ?? settings.data?.settings.titlePattern.commitMessage ?? '';
  const [linked, setLinked] = useState<ReadonlySet<string>>(new Set(detail.commits.map((c) => c.id)));
  const [linkError, setLinkError] = useState<ErrorView | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  /** The commits the user had linked when the dialog opened, as rows that can be unlinked. */
  const [own] = useState<ReadonlyMap<string, Candidate>>(() => new Map(detail.commits.filter((c) => c.linkedBy === 'manual').map((c) => [
    c.id, { commit: c, score: c.linkReasons.reduce((n, r) => n + r.points, 0), reasons: c.linkReasons, linkedTo: [], touchesDocument: null, matchesPattern: false },
  ])));
  const [compareNeeded, setCompareNeeded] = useState(false);

  const run = async <T,>(set: (update: (prior: Found<T>) => Found<T>) => void, ask: Promise<Result<T>>): Promise<void> => {
    set((prior) => ({ ...prior, busy: true }));
    const answer = await ask;
    set((prior) => (answer.ok ? { result: answer.value, error: null, busy: false } : { ...prior, error: answer.error, busy: false }));
  };
  const lookInActivity = (): Promise<void> => run(setActivity, call('lookInActivity', key));
  const searchCodeHost = (): Promise<void> => run(setSearch, call('searchCodeHost', key, {
    ...(pathMode === 'none' ? { path: null } : pathMode === 'custom' && path.trim() ? { path: path.trim() } : {}),
    lookBackDays: days,
    ...(pattern === null ? {} : { message: pattern }),
  }));
  const readPasted = (): Promise<void> => run(setPasted, call('readPastedLinks', key, text));

  useEffect(() => {
    void lookInActivity();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toggle = async (candidate: Candidate): Promise<boolean> => {
    const { commit } = candidate;
    setBusy(commit.id);
    let answer;
    if (linked.has(commit.id)) {
      // The comparison waits until the dialog closes, so several can be unlinked one after another.
      answer = await call('unlinkCommits', key, [{ repo: `${commit.repo.projectKey}/${commit.repo.slug}`, id: commit.id }], false);
      if (answer.ok && answer.value.removedCompares) setCompareNeeded(answer.value.compareNeeded);
    } else answer = await call('linkCommit', key, commit.repo, commit.id, candidate.score, [...candidate.reasons]);
    setBusy(null);
    setLinkError(answer.ok ? null : answer.error);
    if (!answer.ok) return false;
    setLinked((prior) => {
      const next = new Set(prior);
      if (!next.delete(commit.id)) next.add(commit.id);
      return next;
    });
    onChanged();
    return true;
  };

  const row = (c: Candidate): ReactNode => (
    <div key={`${c.commit.repo.slug}${c.commit.id}`} className={`candidate${linked.has(c.commit.id) ? ' is-linked' : ''}`}>
      <div className="candidate-score mono" title="Rank points">{c.score}</div>
      <div className="candidate-body">
        <div className="candidate-line">
          <span className="mono">{shortSha(c.commit.id)}</span>
          <span className="strip-line" title={c.commit.message}>{firstLine(c.commit.message)}</span>
        </div>
        <div className="candidate-meta">
          {c.commit.author ?? 'Unknown'} · {dateTime(c.commit.timestamp)} · <span className="mono">{c.commit.repo.projectKey}/{c.commit.repo.slug}</span>
        </div>
        <div className="chips">
          {c.reasons.map((r) => <span key={r.words} className={`chip${r.points < 0 ? ' chip-minus' : ''}`} title={`${r.points > 0 ? '+' : ''}${r.points}`}>{r.points > 0 ? '+' : '−'} {r.words}</span>)}
        </div>
      </div>
      <Button kind={linked.has(c.commit.id) ? 'risk' : 'default'} disabled={busy !== null} onClick={() => void toggle(c)}>
        {busy === c.commit.id ? '…' : linked.has(c.commit.id) ? 'Unlink' : 'Link'}
      </Button>
    </div>
  );

  /** The links with the commits each leads to; a commit named twice is listed under its first link. */
  const links = (result: NamedResult): ReactNode => {
    const candidates = new Map(result.candidates.map((c) => [c.commit.id, c]));
    const clear = [...new Set(result.links.filter((l) => l.clear).flatMap((l) => l.commitIds))].filter((id) => candidates.has(id) && !linked.has(id));
    const linkAll = async (): Promise<void> => {
      for (const id of clear) if (!(await toggle(candidates.get(id) as Candidate))) return;
    };
    const shown = new Set<string>();
    return (
      <>
        <div className="section-head">
          <h2>{plural(result.links.length, 'link')}</h2>
          <span className="section-meta">{plural(new Set(result.links.flatMap((l) => l.commitIds)).size, 'commit')}</span>
          {clear.length ? (
            <span className="section-end">
              <Button kind="primary" disabled={busy !== null} onClick={() => void linkAll()} title="Commits of commit and pull request links whose line does not name only items of other findings">
                Link all ({clear.length})
              </Button>
            </span>
          ) : null}
        </div>
        {result.links.map((link) => (
          <div key={link.url} className="named-link">
            <div className="named-head">
              <span className="chip">{linkKind(link)}</span>
              <span className="mono">{link.projectKey}/{link.slug}</span>
              <span className="ui-muted">{linkSource(link)}</span>
              {link.items.map((n) => (
                <Mark key={n} kind={detail.row.items.includes(n) ? 'ok' : 'warn'} label={`AI-${n}`} title={detail.row.items.includes(n) ? `An item of ${key}` : `Not an item of ${key}`} />
              ))}
            </div>
            {link.context ? <p className="named-context ui-selectable">“{link.context}”</p> : null}
            {link.problem ? <Mark kind="failed" label={link.problem} /> : null}
            {link.commitIds.filter((id) => !shown.has(id)).map((id) => {
              shown.add(id);
              const candidate = candidates.get(id) ?? own.get(id);
              if (candidate) return row(candidate);
              const known = detail.commits.find((c) => c.id === id);
              return <div key={id} className="change-line"><Mark kind="ok" label={`${shortSha(id)} already linked by the tracker`} /><span className="strip-line ui-muted">{known ? firstLine(known.message) : ''}</span></div>;
            })}
          </div>
        ))}
      </>
    );
  };

  const controls: Record<Way, ReactNode> = {
    activity: (
      <>
        <span className="ui-muted">Links to the code host in the description, comments and work logs, as last synced</span>
        <span className="toolbar-end"><Button onClick={() => void lookInActivity()} disabled={activity.busy}>{activity.busy ? 'Looking…' : 'Look again'}</Button></span>
      </>
    ),
    search: (
      <form className="search-form" onSubmit={(e) => { e.preventDefault(); if (!search.busy) void searchCodeHost(); }}>
        <label className="check search-message" title="<KEY>: an issue key · <ITEMS>: item numbers · *: anything · other text as it is">
          Message <input className="input mono" value={shownPattern} onChange={(e) => setPattern(e.target.value)} placeholder="Any message" spellCheck={false} />
        </label>
        <label className="check"><input type="checkbox" checked={onlyMatching} disabled={!shownPattern.trim()} onChange={(e) => setOnlyMatching(e.target.checked)} /> Only matching</label>
        <span className="form-break" />
        <Segmented<PathMode> label="Document path" value={pathMode} onChange={setPathMode} options={[
          { value: 'auto', label: 'Documents of this type' }, { value: 'none', label: 'Any file' }, { value: 'custom', label: 'This path' },
        ]} />
        {pathMode === 'custom' ? <input className="input mono path-input" value={path} onChange={(e) => setPath(e.target.value)} placeholder="docs/ABC.docx" spellCheck={false} aria-label="Document path" /> : null}
        <label className="check">Since <input className="input mono days-input" type="number" min={0} max={3650} value={days} onChange={(e) => setDays(Number(e.target.value))} /> days before it was created</label>
        <span className="toolbar-end"><Button type="submit" kind="primary" disabled={search.busy}>{search.busy ? 'Searching…' : 'Search'}</Button></span>
      </form>
    ),
    paste: (
      <form className="paste-form" onSubmit={(e) => { e.preventDefault(); if (text.trim()) void readPasted(); }}>
        <input className="input mono" value={text} onChange={(e) => setText(e.target.value)} placeholder="Commit, pull request or branch link" spellCheck={false} aria-label="Link" />
        <Button type="submit" kind="primary" disabled={pasted.busy || !text.trim()}>{pasted.busy ? 'Reading…' : 'Find'}</Button>
      </form>
    ),
  };

  const results: Record<Way, () => ReactNode> = {
    activity: () => {
      const r = activity.result;
      if (!r) return activity.busy ? <span className="ui-muted">Reading the links…</span> : null;
      return r.links.length ? links(r) : <Mark kind="none" label={`No link to ${r.baseUrl} in ${plural(r.messages, 'message')}`} />;
    },
    search: () => {
      const r = search.result;
      if (!r) return <span className="ui-muted">{search.busy ? 'Searching the code host…' : 'Ranks recent commits by what their message, author, time and files say'}</span>;
      const shown = onlyMatching && r.message ? r.candidates.filter((c) => c.matchesPattern) : r.candidates;
      return (
        <>
          {r.message ? (
            <div className="section-head">
              <h2>{plural(r.matching, 'commit')} match{r.matching === 1 ? 'es' : ''} the message</h2>
              <span className="section-meta">{onlyMatching ? `${r.candidates.length - r.matching} others hidden` : r.matching ? 'listed first' : `"${r.message}" with an item of ${key}`}</span>
            </div>
          ) : null}
          <div className="ui-muted">
            Searched {r.searched.map((s) => `${s.repo}${s.path ? ` · ${s.path}` : ''} (${s.commits})`).join(', ') || 'no repository: none is known until a finding with commits is synced'}
            {r.notBefore ? ` back to ${dateTime(r.notBefore)}` : ''}
          </div>
          {r.searched.filter((s) => s.problem).map((s) => <Mark key={`${s.repo}${s.path}`} kind="failed" label={`${s.repo}: ${s.problem}`} />)}
          {shown.length ? shown.map(row) : <Mark kind="none" label="No commit gave any reason to propose it. Try Any file or a longer period." />}
        </>
      );
    },
    paste: () => {
      const r = pasted.result;
      if (!r) return null;
      return r.links.length ? links(r) : <Mark kind="warn" label={`Not a link this reads: it must start with ${r.baseUrl}`} />;
    },
  };
  const error = linkError ?? { activity, search, paste: pasted }[way].error;
  const added = [...linked].filter((id) => !detail.commits.some((c) => c.id === id)).length;
  const byHand = detail.commits.filter((c) => c.linkedBy === 'manual' && linked.has(c.id)).length + added;

  const close = (): void => {
    if (compareNeeded && !running) void onStart({ kind: 'compare', keys: [key] });
    onClose();
  };

  return (
    <Modal wide title={`Find commits for ${key}`} subtitle={`${detail.row.docType ?? ''} ${detail.row.items.length ? `items ${detail.row.items.join(', ')}` : ''} · ${detail.row.summary}`} onClose={close}
      footer={(
        <>
          <span className="ui-muted">{byHand ? `${plural(byHand, 'commit')} linked by you` : 'Nothing is linked until you press Link'}</span>
          <span className="toolbar-group">
            <Button onClick={close}>Close</Button>
            <Button kind="primary" disabled={running || !linked.size} onClick={() => { void onStart({ kind: 'compare', keys: [key] }).then(onClose); }}>Compare documents</Button>
          </span>
        </>
      )}>
      <Segmented<Way> label="Where to look" value={way} onChange={setWay} options={[
        { value: 'activity', label: 'Look in activity' }, { value: 'search', label: 'Search code host' }, { value: 'paste', label: 'Paste a link' },
      ]} />
      <div className="find-controls">{controls[way]}</div>
      {error ? <ErrorNotice error={error} /> : null}
      <div className="candidates" aria-busy={activity.busy || search.busy || pasted.busy}>{results[way]()}</div>
    </Modal>
  );
};
