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

  const candidateById = new Map((result?.candidates ?? []).map((c) => [c.commit.id, c]));
  const namedIds = new Set((result?.named ?? []).flatMap((l) => l.commitIds));
  const namedToLink = [...namedIds].filter((id) => candidateById.has(id) && !linked.has(id));
  const linkAll = async (): Promise<void> => {
    for (const id of namedToLink) {
      const candidate = candidateById.get(id);
      if (candidate && !linked.has(id)) await toggle(candidate);
    }
  };
  const searchedOnly = (result?.candidates ?? []).filter((c) => !namedIds.has(c.commit.id));
  const row = (c: CandidateResult['candidates'][number]) => (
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
            {result.named.length ? (
              <div className="named">
                <div className="section-head">
                  <h2>Named in the finding's messages</h2>
                  <span className="section-meta">{plural(result.named.length, 'link')} to the code host</span>
                  {namedToLink.length ? <span className="section-end"><Button kind="primary" disabled={busy !== null} onClick={() => void linkAll()}>Link all named commits ({namedToLink.length})</Button></span> : null}
                </div>
                {result.named.map((link) => (
                  <div key={link.url} className="named-link">
                    <div className="named-head">
                      <span className="chip">{link.kind === 'commit' ? 'Commit' : link.kind === 'pull_request' ? `Pull request #${link.prNumber}` : `Branch ${link.branch}`}</span>
                      <span className="mono">{link.projectKey}/{link.slug}</span>
                      <span className="ui-muted">{link.source.kind === 'description' ? 'in the description' : `${link.source.kind === 'worklog' ? 'work log' : 'comment'} by ${link.source.author ?? 'someone'}`}{link.source.created ? ` · ${dateTime(link.source.created)}` : ''}</span>
                      {link.items.map((n) => (
                        <Mark key={n} kind={detail.row.items.includes(n) ? 'ok' : 'warn'} label={`AI-${n}`} title={detail.row.items.includes(n) ? `An item of ${key}` : `Not an item of ${key}`} />
                      ))}
                    </div>
                    {link.context ? <p className="named-context ui-selectable">“{link.context}”</p> : null}
                    {link.problem ? <Mark kind="failed" label={link.problem} /> : null}
                    {link.commitIds.map((id) => {
                      const candidate = candidateById.get(id);
                      if (candidate) return row(candidate);
                      const known = detail.commits.find((c) => c.id === id);
                      return <div key={id} className="change-line"><Mark kind="ok" label={`${shortSha(id)} already linked ${known?.linkedBy === 'manual' ? 'by you' : known?.linkedBy === 'message' ? 'from this message at sync' : 'by the tracker'}`} /><span className="strip-line ui-muted">{known ? firstLine(known.message) : ''}</span></div>;
                    })}
                  </div>
                ))}
              </div>
            ) : null}
            <div className="section-head"><h2>Found by searching</h2></div>
            <div className="ui-muted">
              Searched {result.searched.map((s) => `${s.repo}${s.path ? ` · ${s.path}` : ''} (${s.commits})`).join(', ') || 'no repository yet'}
              {result.notBefore ? ` back to ${dateTime(result.notBefore)}` : ''}
            </div>
            {result.searched.filter((s) => s.problem).map((s) => <Mark key={`${s.repo}${s.path}`} kind="failed" label={`${s.repo}: ${s.problem}`} />)}
            {!searchedOnly.length ? <Mark kind="none" label="No other commit gave any reason to propose it. Try Any file or a longer period." /> : null}
            {searchedOnly.map(row)}
          </>
        ) : searching ? <span className="ui-muted">Searching the code host…</span> : null}
      </div>
    </Modal>
  );
};
