/**
 * Development: what the tracker's development panel links, by repository. Commits list their
 * document files; problems the panel reported (a partial answer) are said first.
 */

import type { FindingDetail } from '../../../shared/api.ts';
import { WarnNotice } from '../../components/ErrorNotice.tsx';
import { Mark } from '../../components/Mark.tsx';
import { Button, Empty } from '../../components/ui.tsx';
import { call } from '../../lib/api.ts';
import { dateTime, firstLine, plural, shortSha } from '../../lib/format.ts';

const PR_MARK: Record<string, 'ok' | 'running' | 'none'> = { MERGED: 'ok', OPEN: 'running', DECLINED: 'none' };

export const DevelopmentTab = ({ detail, onFindCommits, onChanged }: { detail: FindingDetail; onFindCommits: () => void; onChanged: () => void }) => {
  if (!detail.row.syncedAt) return <Empty title="Not synced yet">Sync the finding to read its development.</Empty>;
  const repos = [...new Set([...detail.commits.map((c) => `${c.repo.projectKey}/${c.repo.slug}`), ...detail.pullRequests.map((p) => `${p.repo.projectKey}/${p.repo.slug}`)])];
  const open = (url: string): void => { if (url) void call('openExternal', url); };
  const unlink = (repoKey: string, id: string): void => { void call('unlinkCommit', detail.row.key, repoKey, id).then(() => onChanged()); };
  const manual = detail.commits.filter((c) => c.linkedBy === 'manual').length;
  const fromMessages = detail.commits.filter((c) => c.linkedBy === 'message').length;
  return (
    <>
      <div className="toolbar-group">
        <span className="ui-muted">{plural(detail.commits.length, 'commit')} linked{fromMessages ? `, ${fromMessages} from links in the messages` : ''}{manual ? `, ${manual} by hand` : ''}</span>
        <span className="toolbar-end"><Button onClick={onFindCommits}>Find commits…</Button></span>
      </div>
      {detail.developmentProblems.length ? (
        <WarnNotice title="The development data may be incomplete">
          {detail.developmentProblems.map((p) => <div key={p}>{p}</div>)}
        </WarnNotice>
      ) : null}
      {!repos.length ? <Empty title="No development linked" action={<Button kind="primary" onClick={onFindCommits}>Find commits…</Button>}>The tracker lists no commit or pull request for this finding.</Empty> : null}
      {repos.map((repo) => {
        const commits = detail.commits.filter((c) => `${c.repo.projectKey}/${c.repo.slug}` === repo);
        const prs = detail.pullRequests.filter((p) => `${p.repo.projectKey}/${p.repo.slug}` === repo);
        return (
          <div key={repo} className="section">
            <div className="section-head"><h2 className="mono">{repo}</h2><span className="section-meta">{plural(commits.length, 'commit')} · {plural(prs.length, 'pull request')}</span></div>
            {prs.length ? (
              <div className="table-frame">
                <table className="grid-table">
                  <colgroup><col style={{ width: 64 }} /><col /><col style={{ width: 120 }} /><col style={{ width: 240 }} /><col style={{ width: 150 }} /><col style={{ width: 120 }} /></colgroup>
                  <thead><tr><th>PR</th><th>Title</th><th>State</th><th>Branches</th><th>Reviewers</th><th>Updated</th></tr></thead>
                  <tbody>
                    {prs.map((pr) => (
                      <tr key={pr.number} className="row" onDoubleClick={() => open(pr.url)} title="Double-click to open">
                        <td className="mono">#{pr.number}</td>
                        <td>{pr.title}</td>
                        <td><Mark kind={PR_MARK[pr.status] ?? 'unknown'} label={pr.status.toLowerCase()} /></td>
                        <td className="mono" title={`${pr.sourceBranch} → ${pr.destinationBranch}`}>{pr.sourceBranch} → {pr.destinationBranch}</td>
                        <td title={pr.reviewers.map((r) => `${r.name}${r.approved ? ' (approved)' : ''}`).join(', ')}>{pr.reviewers.length ? `${pr.reviewers.filter((r) => r.approved).length}/${pr.reviewers.length} approved` : 'None'}</td>
                        <td>{dateTime(pr.updated)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
            {commits.length ? (
              <div className="table-frame">
                <table className="grid-table">
                  <colgroup><col style={{ width: 96 }} /><col /><col style={{ width: 140 }} /><col style={{ width: 120 }} /><col style={{ width: 200 }} /><col style={{ width: 110 }} /></colgroup>
                  <thead><tr><th>Commit</th><th>Message</th><th>Author</th><th>Date</th><th>Documents</th><th>Linked by</th></tr></thead>
                  <tbody>
                    {commits.map((c) => (
                      <tr key={c.id} className="row" onDoubleClick={() => open(c.url)} title={c.message}>
                        <td className="mono">{shortSha(c.id)}</td>
                        <td>{c.merge ? <span className="chip">merge</span> : null} {firstLine(c.message)}</td>
                        <td>{c.author ?? ''}</td>
                        <td>{dateTime(c.timestamp)}</td>
                        <td className="mono" title={c.documentPaths.join('\n')}>
                          {!c.filesComplete ? <Mark kind="unknown" label="File list incomplete" /> : c.documentPaths.length ? c.documentPaths.map((p) => p.split('/').pop()).join(', ') : <span className="ui-faint">{plural(c.files.length, 'file')}, no document</span>}
                        </td>
                        <td title={c.linkReasons.map((r) => r.words).join('\n')}>
                          {c.linkedBy === 'tracker' ? 'Tracker' : (
                            <button type="button" className="link-btn" onClick={() => unlink(`${c.repo.projectKey}/${c.repo.slug}`, c.id)}
                              title={`${c.linkReasons.map((r) => r.words).join('\n')}\n\nUnlink${c.linkedBy === 'message' ? ': the next sync will not bring it back' : ''}`}>
                              {c.linkedBy === 'message' ? 'Message' : 'You'} · Unlink
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </div>
        );
      })}
      {detail.branches.length ? (
        <div className="section">
          <div className="section-head"><h2>Branches</h2></div>
          <div className="chips">{detail.branches.map((b) => <span key={b} className="chip mono">{b}</span>)}</div>
        </div>
      ) : null}
    </>
  );
};
