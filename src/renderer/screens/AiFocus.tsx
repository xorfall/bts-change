/**
 * One review item in focus (draft A): what was asked, then what changed in the document's
 * matching section rendered like a page (unchanged neighbours in quiet ink as context), then
 * secondary facts. The header always says how the change was found (caption, section number,
 * heading title) or that it was not; every state that is not "changed here" offers its next step.
 */

import { useState } from 'react';
import type { AiFocus, Args, CommitView, ErrorView, MatchedChange } from '../../shared/api.ts';
import { CommitTable, UnlinkButton } from '../components/CommitTable.tsx';
import { ErrorNotice, WarnNotice } from '../components/ErrorNotice.tsx';
import { Mark } from '../components/Mark.tsx';
import { Modal } from '../components/Modal.tsx';
import { Button, Disclosure, Facts } from '../components/ui.tsx';
import { call, useCall } from '../lib/api.ts';
import { dateTime, plural, shortSha } from '../lib/format.ts';
import type { Navigator } from '../lib/navigation.ts';
import { AI_STATE_WORDS, BASIS_WORDS } from '../lib/states.ts';
import { useUnlink } from '../lib/unlink.ts';
import { FindCommits } from './detail/FindCommits.tsx';

interface Props {
  id: string;
  revision: number;
  /** A job is running: no other can start. */
  running: boolean;
  nav: Navigator;
  onChanged: () => void;
  onOpenFinding: (key: string, tab?: 'documents' | 'development') => void;
  onShowRef: (ref: string) => void;
}

export const AiFocusPane = ({ id, revision, running, nav, onChanged, onOpenFinding, onShowRef }: Props) => {
  const [docType, no] = [id.split('#')[0] ?? '', Number(id.split('#')[1])];
  const focus = useCall('aiFocus', [docType, no], [id, revision]);
  /** The finding whose "Find commits" dialog is open. */
  const [commitsOf, setFindingCommits] = useState<string | null>(null);
  const f = focus.data;
  if (!f) return <section className="ai-focus">{focus.error ? <div className="ai-body"><ErrorNotice error={focus.error} /></div> : null}</section>;
  const { row, item } = f;
  const words = AI_STATE_WORDS[row.state];
  const finding = row.findings[0];
  const redline = f.documents.find((d) => d.redline)?.redline ?? null;
  const compare = (): void => { void call('startJob', { kind: 'compare', keys: row.findings.map((x) => x.key) }).then(() => onChanged()); };

  return (
    <section className="ai-focus" aria-label={`Review item ${row.docType} ${row.itemNo}`}>
      <div className="ai-head">
        <div className="ai-kicker">
          <span className="mono">{row.docType || 'Type not read'}</span>
          {row.findings.map((x) => (
            <span key={x.key}>Finding <button type="button" className="link-btn mono" onClick={() => onOpenFinding(x.key)}>{x.key}</button> · {x.status}</span>
          ))}
          {f.siblings.length ? <span>· cites {f.siblings.length + 1} items</span> : null}
        </div>
        <div className="ai-title">
          <h1><span className="mono">AI-{row.itemNo}</span> · {row.section || 'No section given'}</h1>
          <span className="detail-actions">
            {finding ? <Button onClick={() => onOpenFinding(finding.key)}>Open finding</Button> : null}
            {finding ? <Button kind={row.state === 'nocommit' ? 'primary' : 'default'} onClick={() => setFindingCommits(finding.key)}>Find commits…</Button> : null}
            {row.state === 'notcompared' ? <Button kind="primary" onClick={compare}>Compare documents</Button> : null}
            {redline ? <Button kind={row.state === 'here' ? 'primary' : 'default'} onClick={() => void call('openArtifact', redline)}>Open redline in Word</Button> : null}
          </span>
        </div>
        <div className="ai-verdict">
          <Mark kind={words.mark} />
          <b>{verdictOf(f)}</b>
          {row.state === 'here' ? <span className="ui-muted">· {BASIS_WORDS[row.basis]}</span> : null}
          {f.documents[0] ? (
            <span className="ui-muted">
              · {f.documents[0].engine === 'word' ? 'compared by Word' : 'compared by the built-in engine'} · <span className="mono">{shortSha(f.documents[0].baseCommit) || 'empty'} → {shortSha(f.documents[0].headCommit) || 'deleted'}</span>
            </span>
          ) : null}
        </div>
      </div>

      <div className="ai-body">
        <section className="section">
          <div className="section-head"><h2>Requested</h2><span className="section-meta">{item.parts.length > 1 ? `${item.parts.length} comments under this number · ` : ''}{item.reviewer ? `reviewer ${item.reviewer}` : ''}</span></div>
          <div className="ask-box">
            {item.parts.map((part, i) => (
              <div key={part.row} className="ask-item">
                <span className="ask-no mono">{item.parts.length > 1 ? `${row.itemNo}.${i + 1}` : row.itemNo}</span>
                <p className="ask-text prose ui-selectable">{part.comment || <span className="ui-faint">No comment text</span>}</p>
                <div className={`ask-reply${part.response ? '' : ' is-missing'}`}>
                  <b>Response</b>
                  <span className="prose ui-selectable">{part.response || 'No response written'}</span>
                </div>
                {Object.entries(part.extra).map(([header, value]) => (
                  <div key={header} className="ask-reply"><b>{header}</b><span className="prose ui-selectable">{value}</span></div>
                ))}
              </div>
            ))}
          </div>
        </section>

        <section className="section">
          <div className="section-head"><h2>Done in the document</h2><span className="section-meta mono">{[...new Set(f.matched.map((m) => m.path))].join(', ') || f.documents.map((d) => d.path).join(', ')}</span></div>
          <StateNotice focus={f} onFindCommits={setFindingCommits} onCompare={compare} />
          {f.matched.length ? <DocumentPage changes={f.matched} /> : null}
          {!f.matched.length && f.nearest.length ? (
            <div className="doc-page is-quiet">
              <div className="section-head"><h2>Changes nearest to {f.ref.number ?? f.ref.caption?.number ?? row.section}</h2><span className="section-meta">by section number</span></div>
              {f.nearest.map((m) => <ChangeLine key={`${m.documentId}#${m.item.seq}`} change={m} showWhere />)}
              {finding ? <button type="button" className="link-btn" onClick={() => onOpenFinding(finding.key, 'documents')}>Show all {plural(f.otherCount, 'change')} of {finding.key} ›</button> : null}
            </div>
          ) : null}
          {f.documents.filter((d) => d.status === 'failed' && d.error).map((d) => <ErrorNotice key={d.id} error={d.error as NonNullable<typeof d.error>} />)}
        </section>

        {row.findings.map((x) => (
          <FindingCommits key={x.key} findingKey={x.key} commits={f.commits.filter((c) => c.findingKey === x.key)} onChanged={onChanged}
            onFindCommits={row.findings.length > 1 ? () => setFindingCommits(x.key) : null} />
        ))}

        <div className="ai-band">
          <div>
            <span className="ui-kicker">Other changes of {finding?.key ?? 'the finding'}</span>
            <span>{f.documents.length ? `${plural(f.otherCount, 'change')} outside this item` : 'None compared'}</span>
            {finding && f.otherCount ? <button type="button" className="link-btn" onClick={() => onOpenFinding(finding.key, 'documents')}>Show ›</button> : null}
          </div>
          <div>
            <span className="ui-kicker">Other items of {finding?.key ?? 'the finding'}</span>
            <span className="chips">
              {f.siblings.map((s) => {
                const w = AI_STATE_WORDS[s.state];
                return <button key={s.id} type="button" className="chip chip-btn" title={w.label} onClick={() => nav.replace({ reviewItem: s.id })}><Mark kind={w.mark} />&nbsp;{s.itemNo}</button>;
              })}
              {!f.siblings.length ? <span className="ui-faint">None</span> : null}
            </span>
          </div>
        </div>
        <Disclosure title="From the spreadsheet" meta={<span className="ui-faint">rows {item.firstRow}{item.lastRow !== item.firstRow ? `–${item.lastRow}` : ''}</span>}>
          <Facts rows={[
            ['Reviewer', item.reviewer], ['Project', item.project], ['Document name', item.documentName],
            ['Document number', <span key="n" className="mono">{item.documentNumber}</span>], ['Section', item.section],
          ]} />
          {f.documents[0]?.ref ? <button type="button" className="link-btn mono" onClick={() => onShowRef(f.documents[0]?.ref as string)}>Compare ref {f.documents[0]?.ref} · {dateTime(f.documents[0]?.createdAt)}</button> : null}
        </Disclosure>
      </div>
      {commitsOf ? <FindCommitsOf key={commitsOf} findingKey={commitsOf} running={running} onClose={() => setFindingCommits(null)} onChanged={onChanged} /> : null}
    </section>
  );
};

/** The commits behind the item: each with its message and who linked it; the user's own can be
 * chosen one by one and unlinked. */
const FindingCommits = ({ findingKey, commits, onChanged, onFindCommits }: { findingKey: string; commits: readonly CommitView[]; onChanged: () => void; onFindCommits: (() => void) | null }) => {
  const unlinking = useUnlink(findingKey, commits, onChanged);
  return (
    <section className="section">
      <div className="section-head">
        <h2>Commits of {findingKey}</h2><span className="section-meta">{commits.length ? `${commits.length} linked` : 'None linked'}</span>
        <span className="section-end toolbar-group"><UnlinkButton unlinking={unlinking} />{onFindCommits ? <Button onClick={onFindCommits}>Find commits…</Button> : null}</span>
      </div>
      {unlinking.error ? <ErrorNotice error={unlinking.error} /> : null}
      {commits.length ? <CommitTable brief commits={commits} unlinking={unlinking} /> : null}
    </section>
  );
};

/** The "Find commits" dialog of a finding, opened without leaving the review item. */
const FindCommitsOf = ({ findingKey, running, onClose, onChanged }: { findingKey: string; running: boolean; onClose: () => void; onChanged: () => void }) => {
  const detail = useCall('findingDetail', [findingKey], [findingKey]);
  const [error, setError] = useState<ErrorView | null>(null);
  const start = async (request: Args<'startJob'>[0]): Promise<void> => {
    const answer = await call('startJob', request);
    setError(answer.ok ? null : answer.error);
  };
  const problem = error ?? detail.error;
  if (problem) return <Modal title={`Find commits for ${findingKey}`} onClose={onClose} footer={<><span /><Button onClick={onClose}>Close</Button></>}><ErrorNotice error={problem} /></Modal>;
  return detail.data ? <FindCommits detail={detail.data} running={running} onClose={onClose} onChanged={onChanged} onStart={start} /> : null;
};

const verdictOf = (f: AiFocus): string => {
  const where = f.ref.caption ? `${f.ref.caption.kind === 'table' ? 'Table' : 'Figure'} ${f.ref.caption.number}` : f.ref.number ?? (f.row.section || 'its section');
  switch (f.row.state) {
    case 'here': return `${plural(f.matched.length, 'change')} in ${where}`;
    case 'elsewhere': return `No change found in ${where}`;
    case 'nocommit': return 'The finding has no commit';
    case 'notcompared': return 'Documents not compared yet';
    case 'failed': return 'The comparison failed';
    case 'nofinding': return 'No finding in the tracker cites this item';
    case 'notype': return 'Document type not read';
    default: return '';
  }
};

const StateNotice = ({ focus: f, onFindCommits, onCompare }: { focus: AiFocus; onFindCommits: (findingKey: string) => void; onCompare: () => void }) => {
  const finding = f.row.findings[0];
  switch (f.row.state) {
    case 'elsewhere':
      return (
        <WarnNotice title={`No change in ${f.ref.raw || 'the item\'s section'} between the compared versions`}>
          {f.item.parts.some((p) => p.response) ? 'The response says the section changes. ' : ''}The change may be in a renamed or neighbouring section, in a commit not linked yet, or not made.
          {finding ? <> <button type="button" className="link-btn" onClick={() => onFindCommits(finding.key)}>Find commits…</button></> : null}
        </WarnNotice>
      );
    case 'nocommit':
      return <WarnNotice title={`${finding?.key ?? 'The finding'} links no commit`}>Search the code host for commits that may belong to it and link them; the change then shows here.</WarnNotice>;
    case 'notcompared':
      return <div className="notice notice-plain"><Mark kind="unknown" label="The finding's commits are known but its documents were not compared yet." /> <Button onClick={onCompare}>Compare documents</Button></div>;
    case 'nofinding':
      return <WarnNotice title={`No finding cites ${f.row.docType} AI-${f.row.itemNo}`}>The tracker lists no finding whose title names this item, so no commit and no change can be shown.</WarnNotice>;
    case 'notype':
      return <WarnNotice title="The document type of this row was not read">Its document name "{f.item.documentName}" names no configured type. Add the type in Settings or choose one when importing.</WarnNotice>;
    default:
      return null;
  }
};

/** The matched changes as a document excerpt, grouped by heading path. */
const DocumentPage = ({ changes }: { changes: readonly MatchedChange[] }) => {
  const groups: { location: string; path: string; items: MatchedChange[] }[] = [];
  for (const change of changes) {
    const last = groups[groups.length - 1];
    if (last && last.location === change.item.location && last.path === change.path) last.items.push(change);
    else groups.push({ location: change.item.location, path: change.path, items: [change] });
  }
  return (
    <div className="doc-page">
      {groups.map((g) => {
        const segments = g.location.split(' > ');
        return (
          <div key={`${g.path}${g.location}`} className="doc-section">
            {segments.length > 1 ? <div className="doc-crumb">{segments.slice(0, -1).join(' › ')}</div> : null}
            <div className="doc-heading">{segments[segments.length - 1] || 'Before the first heading'}</div>
            {g.items.map((m, i) => (
              <div key={m.item.seq}>
                {i === 0 && m.item.contextBefore ? <div className="doc-par is-context"><i /><p>{m.item.contextBefore}</p></div> : null}
                <ChangeLine change={m} />
                {(i === g.items.length - 1 || g.items[i + 1]?.item.contextBefore) && m.item.contextAfter ? <div className="doc-par is-context"><i /><p>{m.item.contextAfter}</p></div> : null}
              </div>
            ))}
          </div>
        );
      })}
    </div>
  );
};

const ChangeLine = ({ change, showWhere = false }: { change: MatchedChange; showWhere?: boolean }) => {
  const item = change.item;
  return (
    <div className={`doc-par is-${item.kind}`} title={item.kind}>
      <i />
      <div>
        {showWhere ? <div className="doc-where mono">{item.location.split(' > ').pop()}</div> : null}
        {item.cell ? <div className="doc-where">{item.caption ? `${item.caption.split('\n')[0]} · ` : ''}<span className="mono">{item.cell}</span></div> : null}
        <p className="diff ui-selectable">
          {item.segments.length ? item.segments.map((s, i) => (s.op === 'insert' ? <ins key={i}>{s.text}</ins> : s.op === 'delete' ? <del key={i}>{s.text}</del> : <span key={i}>{s.text}</span>))
            : item.kind === 'inserted' ? <ins>{item.after}</ins> : item.kind === 'deleted' ? <del>{item.before}</del> : item.after}
        </p>
        {item.note ? <div className="ui-faint">{item.note}</div> : null}
      </div>
    </div>
  );
};
