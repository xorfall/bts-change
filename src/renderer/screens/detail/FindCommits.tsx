/**
 * "Find commits…": search the code host for commits that may belong to a finding, ranked, with
 * the reasons for each rank; link one by pressing, unlink later from here or from Development.
 * Nothing is linked by itself. After linking, "Compare documents" brings the change in.
 *
 * Top-anchored dialog (OVR-09): the search controls stay in place while results load below
 * them; the results area keeps its height while a search runs (OVR-03).
 */

import { useEffect, useState } from 'react';
import type { Args, CandidateResult, ErrorView, FindingDetail } from '../../../shared/api.ts';
import { ErrorNotice } from '../../components/ErrorNotice.tsx';
import { Mark } from '../../components/Mark.tsx';
import { Modal } from '../../components/Modal.tsx';
import { Button, Segmented } from '../../components/ui.tsx';
import { call } from '../../lib/api.ts';
import { dateTime, firstLine, plural, shortSha } from '../../lib/format.ts';

type PathMode = 'auto' | 'none' | 'custom';

export const FindCommits = ({ detail, running, onClose, onChanged, onStart }: {
  detail: FindingDetail;
  running: boolean;
  onClose: () => void;
  onChanged: () => void;
  onStart: (request: Args<'startJob'>[0]) => Promise<void>;
}) => {
  const key = detail.row.key;
  const [pathMode, setPathMode] = useState<PathMode>('auto');
  const [path, setPath] = useState('');
  const [days, setDays] = useState(30);
  const [result, setResult] = useState<CandidateResult | null>(null);
  const [error, setError] = useState<ErrorView | null>(null);
  const [searching, setSearching] = useState(false);
  const [linked, setLinked] = useState<Set<string>>(new Set(detail.commits.map((c) => c.id)));
  const [busy, setBusy] = useState<string | null>(null);

  const search = async (): Promise<void> => {
    setSearching(true);
    const answer = await call('findCommitCandidates', key, {
      ...(pathMode === 'none' ? { path: null } : pathMode === 'custom' && path.trim() ? { path: path.trim() } : {}),
      lookBackDays: days,
    });
    setSearching(false);
    if (answer.ok) {
      setResult(answer.value);
      setError(null);
    } else setError(answer.error);
  };

  useEffect(() => {
    void search();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toggle = async (candidate: CandidateResult['candidates'][number]): Promise<void> => {
    const { commit } = candidate;
    const repoKey = `${commit.repo.projectKey}/${commit.repo.slug}`;
    setBusy(commit.id);
    const answer = linked.has(commit.id)
      ? await call('unlinkCommit', key, repoKey, commit.id)
      : await call('linkCommit', key, commit.repo, commit.id, candidate.score, [...candidate.reasons]);
    setBusy(null);
    if (!answer.ok) {
      setError(answer.error);
      return;
    }
    const next = new Set(linked);
    if (next.has(commit.id)) next.delete(commit.id);
    else next.add(commit.id);
    setLinked(next);
    onChanged();
  };

  const linkedByHand = result?.candidates.filter((c) => linked.has(c.commit.id) && !detail.commits.some((d) => d.id === c.commit.id && d.linkedBy === 'tracker')).length ?? 0;

  return (
    <Modal wide title={`Find commits for ${key}`} subtitle={`${detail.row.docType ?? ''} ${detail.row.items.length ? `items ${detail.row.items.join(', ')}` : ''} · ${detail.row.summary}`} onClose={onClose}
      footer={(
        <>
          <span className="ui-muted">{linkedByHand ? `${plural(linkedByHand, 'commit')} linked by hand here` : 'Nothing is linked until you press Link'}</span>
          <span className="toolbar-group">
            <Button onClick={onClose}>Close</Button>
            <Button kind="primary" disabled={running || !linked.size} onClick={() => { void onStart({ kind: 'compare', keys: [key] }).then(onClose); }}>Compare documents</Button>
          </span>
        </>
      )}>
      <div className="toolbar-group">
        <Segmented<PathMode> label="Document path" value={pathMode} onChange={setPathMode} options={[
          { value: 'auto', label: 'Documents of this type' }, { value: 'none', label: 'Any file' }, { value: 'custom', label: 'This path' },
        ]} />
        {pathMode === 'custom' ? <input className="input mono path-input" value={path} onChange={(e) => setPath(e.target.value)} placeholder="docs/ABC.docx" spellCheck={false} /> : null}
        <label className="check">Since <input className="input mono days-input" type="number" min={0} max={3650} value={days} onChange={(e) => setDays(Number(e.target.value))} /> days before it was created</label>
        <Button kind="primary" onClick={() => void search()} disabled={searching}>{searching ? 'Searching…' : 'Search'}</Button>
      </div>
      {error ? <ErrorNotice error={error} /> : null}
      <div className="candidates" aria-busy={searching}>
        {result ? (
          <>
            <div className="ui-muted">
              Searched {result.searched.map((s) => `${s.repo}${s.path ? ` · ${s.path}` : ''} (${s.commits})`).join(', ')}
              {result.notBefore ? ` back to ${dateTime(result.notBefore)}` : ''}
            </div>
            {result.searched.filter((s) => s.problem).map((s) => <Mark key={`${s.repo}${s.path}`} kind="failed" label={`${s.repo}: ${s.problem}`} />)}
            {!result.candidates.length ? <Mark kind="none" label="No commit gave any reason to propose it. Try Any file or a longer period." /> : null}
            {result.candidates.map((c) => (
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
            ))}
          </>
        ) : searching ? <span className="ui-muted">Searching the code host…</span> : null}
      </div>
    </Modal>
  );
};
