/**
 * The commits of a finding with who linked each. The ones the user linked have a checkbox; the
 * chosen ones are taken back together with `UnlinkButton` (lib/unlink.ts). `brief` leaves out
 * the author and the documents.
 */

import type { CommitView } from '../../shared/api.ts';
import { call } from '../lib/api.ts';
import { dateTime, firstLine, plural, shortSha } from '../lib/format.ts';
import { commitKey, type Unlinking } from '../lib/unlink.ts';
import { Mark } from './Mark.tsx';
import { Button } from './ui.tsx';

/** Shown only when there is something to take back; names how many are chosen. */
export const UnlinkButton = ({ unlinking: u }: { unlinking: Unlinking }) => (u.own ? (
  <Button kind="risk" disabled={u.busy || !u.chosen.length} onClick={u.unlink}
    title={u.chosen.length ? 'Remove these links and take their changes out of the documents' : 'Choose the commits to unlink first'}>
    {u.busy ? 'Unlinking…' : u.chosen.length ? `Unlink ${u.chosen.length}` : 'Unlink'}
  </Button>
) : null);

export const CommitTable = ({ commits, unlinking: u, brief = false }: { commits: readonly CommitView[]; unlinking: Unlinking; brief?: boolean }) => {
  const choosable = commits.some((c) => c.linkedBy === 'manual');
  const open = (url: string): void => { if (url) void call('openExternal', url); };
  return (
    <div className="table-frame">
      <table className="grid-table">
        <colgroup>
          {choosable ? <col style={{ width: 36 }} /> : null}
          <col style={{ width: 96 }} /><col />{brief ? null : <col style={{ width: 140 }} />}<col style={{ width: 120 }} />{brief ? null : <col style={{ width: 180 }} />}<col style={{ width: 90 }} />
        </colgroup>
        <thead><tr>{choosable ? <th aria-label="Choose" /> : null}<th>Commit</th><th>Message</th>{brief ? null : <th>Author</th>}<th>Date</th>{brief ? null : <th>Documents</th>}<th>Linked by</th></tr></thead>
        <tbody>
          {commits.map((c) => (
            <tr key={commitKey(c)} className="row" onDoubleClick={() => open(c.url)} title={c.message}>
              {choosable ? (
                <td className="choose">{c.linkedBy === 'manual' ? <input type="checkbox" checked={u.isChosen(c)} disabled={u.busy} onChange={() => u.toggle(c)} onDoubleClick={(e) => e.stopPropagation()} aria-label={`Choose ${shortSha(c.id)}`} /> : null}</td>
              ) : null}
              <td className="mono">{shortSha(c.id)}</td>
              <td>{c.merge ? <span className="chip">merge</span> : null} {firstLine(c.message)}</td>
              {brief ? null : <td>{c.author ?? ''}</td>}
              <td>{dateTime(c.timestamp)}</td>
              {brief ? null : (
                <td className="mono" title={c.documentPaths.join('\n')}>
                  {!c.filesComplete ? <Mark kind="unknown" label="File list incomplete" /> : c.documentPaths.length ? c.documentPaths.map((p) => p.split('/').pop()).join(', ') : <span className="ui-faint">{plural(c.files.length, 'file')}, no document</span>}
                </td>
              )}
              <td title={c.linkReasons.map((r) => r.words).join('\n')}>{c.linkedBy === 'tracker' ? 'Tracker' : 'You'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};
