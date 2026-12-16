/**
 * "Choose versions…": compare one document between two commits the user picks, when the
 * linked commits are wrong or incomplete. A top-anchored dialog (kit .ui-modal); the
 * candidates are the finding's commits and their parents, and any commit id may be typed.
 */

import { useEffect, useState } from 'react';
import type { Args, FindingDetail } from '../../../shared/api.ts';
import { Button, Segmented } from '../../components/ui.tsx';
import { firstLine, shortSha } from '../../lib/format.ts';

const SHA = /^[0-9a-f]{7,64}$/i;

export const ChooseVersions = ({ detail, path, onClose, onStart }: {
  detail: FindingDetail;
  path: string;
  onClose: () => void;
  onStart: (request: Args<'startJob'>[0]) => Promise<void>;
}) => {
  const commits = detail.commits.filter((c) => c.files.some((f) => f.path === path) || c.documentPaths.includes(path));
  const repo = (commits[0] ?? detail.commits[0])?.repo;
  const first = commits[0];
  const last = commits[commits.length - 1];
  const [base, setBase] = useState(first?.parents[0] ?? '');
  const [head, setHead] = useState(last?.id ?? '');
  const [baseKind, setBaseKind] = useState<'commit' | 'empty'>('commit');
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const valid = Boolean(repo) && SHA.test(head) && (baseKind === 'empty' || SHA.test(base));
  const start = (): void => {
    if (!repo || !valid) return;
    void onStart({ kind: 'compareManual', key: detail.row.key, range: { repo, path, baseCommit: baseKind === 'empty' ? null : base, headCommit: head } }).then(onClose);
  };
  const options = [...new Map(detail.commits.flatMap((c) => [[c.id, `${shortSha(c.id)} ${firstLine(c.message)}`], ...c.parents.map((p) => [p, `${shortSha(p)} parent of ${shortSha(c.id)}`])] as [string, string][])).entries()];

  return (
    <div className="ui-modal-scrim" role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="ui-modal" role="dialog" aria-modal="true" aria-label="Choose versions">
        <div className="ui-modal-head"><strong>Choose versions</strong><div className="ui-muted mono">{path}</div></div>
        <div className="ui-modal-body">
          <div className="field">
            <label>Start version</label>
            <div>
              <Segmented label="Start version" value={baseKind} onChange={setBaseKind} options={[{ value: 'commit', label: 'At a commit' }, { value: 'empty', label: 'Empty document' }]} />
              {baseKind === 'commit' ? <input className="input mono" list="bts-commits" value={base} onChange={(e) => setBase(e.target.value.trim())} placeholder="Commit id" spellCheck={false} /> : null}
            </div>
          </div>
          <div className="field">
            <label>End version</label>
            <input className="input mono" list="bts-commits" value={head} onChange={(e) => setHead(e.target.value.trim())} placeholder="Commit id" spellCheck={false} />
          </div>
          <datalist id="bts-commits">{options.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</datalist>
          {!repo ? <div className="ui-muted">No repository is known for this finding.</div> : null}
          <div className="field-hint">Ids of the finding's commits and their parents are offered; any commit id of the repository works.</div>
        </div>
        <div className="ui-modal-foot">
          <Button kind="ghost" onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={!valid} onClick={start}>Compare</Button>
        </div>
      </div>
    </div>
  );
};
