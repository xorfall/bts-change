/**
 * Documents: for each document the finding changed, start state vs end state.
 *
 * Header says the baseline once (UX-19): base → head commits, the engine, totals. Foreign
 * commits (other work inside the same comparison) are a warning right here, not only in
 * Development. The change list is grouped by heading with sticky group titles; each change
 * shows a word-level diff where insertions are underlined and deletions struck through (never
 * colour alone). One press opens the redline in Word or saves it.
 */

import { useMemo, useState } from 'react';
import type { Args, ChangeItem, DocumentChangeView, FindingDetail } from '../../../shared/api.ts';
import { ErrorNotice, WarnNotice } from '../../components/ErrorNotice.tsx';
import { Mark } from '../../components/Mark.tsx';
import { Button, Empty, Segmented } from '../../components/ui.tsx';
import { call } from '../../lib/api.ts';
import { dateTime, middle, plural, shortSha } from '../../lib/format.ts';
import { CHANGE_KIND_WORDS } from '../../lib/states.ts';
import { ChooseVersions } from './ChooseVersions.tsx';

type KindFilter = 'all' | 'inserted' | 'deleted' | 'modified' | 'other';
type View = 'inline' | 'side';

interface Props {
  detail: FindingDetail;
  running: boolean;
  onStart: (request: Args<'startJob'>[0]) => Promise<void>;
  onShowRef: (ref: string) => void;
  onFindCommits: () => void;
}

export const DocumentsTab = ({ detail, running, onStart, onShowRef, onFindCommits }: Props) => {
  const [selectedId, setSelectedId] = useState<number | null>(detail.documents[0]?.id ?? null);
  const doc = detail.documents.find((d) => d.id === selectedId) ?? detail.documents[0];
  if (!doc) {
    return (
      <Empty title={detail.commits.length ? 'No document compared yet' : 'No commit is linked to this finding'} action={detail.commits.length ? (
        <Button kind="primary" disabled={running} onClick={() => void onStart({ kind: 'compare', keys: [detail.row.key] })}>Compare documents</Button>
      ) : <Button kind="primary" onClick={onFindCommits}>Find commits…</Button>}>
        {detail.commits.length ? `${plural(detail.commits.length, 'commit')} linked; none compared yet.` : 'The tracker lists no development for it. Search the code host for commits that may belong to it and link them.'}
      </Empty>
    );
  }
  return (
    <>
      {detail.documents.length > 1 ? (
        <div className="doc-switch" role="listbox" aria-label="Documents">
          {detail.documents.map((d) => (
            <button key={d.id} type="button" role="option" aria-selected={d.id === doc.id} className={`doc-switch-row${d.id === doc.id ? ' is-selected' : ''}`} onClick={() => setSelectedId(d.id)}>
              {d.status === 'failed' ? <Mark kind="failed" /> : d.foreignCommits.length ? <Mark kind="warn" /> : <Mark kind="ok" />}
              <span className="mono strip-line" title={d.path}>{middle(d.path, 72)}</span>
              <span className="ui-muted">{d.status === 'failed' ? 'failed' : plural(d.items.length, 'change')}</span>
            </button>
          ))}
        </div>
      ) : null}
      <DocumentView key={doc.id} doc={doc} detail={detail} running={running} onStart={onStart} onShowRef={onShowRef} onFindCommits={onFindCommits} />
    </>
  );
};

const DocumentView = ({ doc, detail, running, onStart, onShowRef }: { doc: DocumentChangeView } & Props) => {
  const [kind, setKind] = useState<KindFilter>('all');
  const [view, setView] = useState<View>('inline');
  const [text, setText] = useState('');
  const [choosing, setChoosing] = useState(false);
  const commitText = (id: string): string => detail.commits.find((c) => c.id === id)?.message.split('\n')[0] ?? '';
  const items = useMemo(() => doc.items.filter((item) => {
    if (kind === 'other' ? !['moved', 'format'].includes(item.kind) : kind !== 'all' && item.kind !== kind) return false;
    if (!text.trim()) return true;
    const needle = text.trim().toLocaleLowerCase('tr');
    return `${item.before}\n${item.after}\n${item.location}`.toLocaleLowerCase('tr').includes(needle);
  }), [doc.items, kind, text]);
  const groups = useMemo(() => {
    const out: { location: string; items: ChangeItem[] }[] = [];
    for (const item of items) {
      const where = item.container === 'body' || item.container === 'table' ? item.location || 'Before the first heading' : `${item.container[0]?.toUpperCase()}${item.container.slice(1)}${item.location ? ` · ${item.location}` : ''}`;
      const last = out[out.length - 1];
      if (last && last.location === where) last.items.push(item);
      else out.push({ location: where, items: [item] });
    }
    return out;
  }, [items]);
  const fileName = `${detail.row.key} ${doc.path.split('/').pop()?.replace(/\.docx$/i, '') ?? 'document'}`;
  const save = (ref: NonNullable<DocumentChangeView['redline']>, suffix: string): void => { void call('saveArtifactAs', ref, `${fileName} ${suffix}.docx`); };
  const counts = doc.stats;

  return (
    <div className="section">
      {choosing ? <ChooseVersions detail={detail} path={doc.path} onClose={() => setChoosing(false)} onStart={onStart} /> : null}
      <div className="doc-head">
        <div className="doc-path" title={doc.path}>{doc.path}</div>
        <div className="doc-range">
          <span className="mono">{doc.repoKey}</span>
          <span>
            <span className="mono" title={doc.baseCommit ?? ''}>{doc.baseCommit ? shortSha(doc.baseCommit) : 'empty'}</span>
            {' → '}
            <span className="mono" title={doc.headCommit ?? ''}>{doc.headCommit ? shortSha(doc.headCommit) : 'deleted'}</span>
          </span>
          <span>{doc.strategy === 'manual' ? 'versions chosen by hand' : `${plural(doc.linkedCommits.length, 'linked commit')}`}</span>
          <span>{doc.engine === 'word' ? 'Compared by Word' : doc.engine === 'openxml' ? 'Compared by the built-in engine' : 'Not compared'}</span>
          <span title={dateTime(doc.createdAt)}>{dateTime(doc.createdAt)}</span>
          {doc.ref ? <button type="button" className="link-btn mono" onClick={() => onShowRef(doc.ref as string)}>ref {doc.ref}</button> : null}
        </div>
        {doc.engineNote ? <div className="ui-muted">{doc.engineNote}</div> : null}
        {doc.foreignCommits.length ? (
          <WarnNotice title={`${plural(doc.foreignCommits.length, 'commit')} not linked to ${detail.row.key} changed this document in between`}>
            Their changes are inside this comparison: <span className="mono">{doc.foreignCommits.map(shortSha).join(', ')}</span>
          </WarnNotice>
        ) : null}
        {doc.status === 'failed' && doc.error ? <ErrorNotice error={doc.error} /> : null}
        <div className="toolbar-group">
          {doc.redline ? <Button kind="primary" onClick={() => void call('openArtifact', doc.redline as NonNullable<typeof doc.redline>)}>Open redline in Word</Button> : null}
          {doc.redline ? <Button onClick={() => save(doc.redline as NonNullable<typeof doc.redline>, 'redline')}>Save redline…</Button> : null}
          {doc.base ? <Button kind="ghost" onClick={() => void call('openArtifact', doc.base as NonNullable<typeof doc.base>)}>Open start version</Button> : null}
          {doc.head ? <Button kind="ghost" onClick={() => void call('openArtifact', doc.head as NonNullable<typeof doc.head>)}>Open end version</Button> : null}
          <span className="toolbar-end">
            <Button kind="ghost" disabled={running} onClick={() => setChoosing(true)}>Choose versions…</Button>
            <Button disabled={running} onClick={() => void onStart({ kind: 'compare', keys: [detail.row.key] })}>Compare again</Button>
          </span>
        </div>
        {doc.linkedCommits.length ? (
          <div className="ui-muted">Linked: {doc.linkedCommits.map((id) => <span key={id} className="chip mono" title={commitText(id)}>{shortSha(id)}</span>)}</div>
        ) : null}
      </div>

      {doc.status === 'ready' ? (
        <>
          <div className="toolbar-group">
            <Segmented<KindFilter> label="Change kind" value={kind} onChange={setKind} options={[
              { value: 'all', label: 'All', count: doc.items.length },
              { value: 'inserted', label: 'Inserted', count: counts?.inserted ?? 0 },
              { value: 'deleted', label: 'Deleted', count: counts?.deleted ?? 0 },
              { value: 'modified', label: 'Modified', count: counts?.modified ?? 0 },
              { value: 'other', label: 'Moved, formatting', count: (counts?.moved ?? 0) + (counts?.format ?? 0) },
            ]} />
            <input className="search" type="search" placeholder="Search in changes" value={text} onChange={(e) => setText(e.target.value)} aria-label="Search in changes" />
            <Segmented<View> label="Diff view" value={view} onChange={setView} options={[{ value: 'inline', label: 'Inline' }, { value: 'side', label: 'Before | After' }]} />
            {counts ? <span className="toolbar-end ui-muted"><span className="stat">+<b>{counts.wordsInserted}</b> words</span> <span className="stat">−<b>{counts.wordsDeleted}</b> words</span></span> : null}
          </div>
          {!doc.items.length ? <Mark kind="none" label="Start and end versions have the same content" /> : null}
          {doc.items.length && !items.length ? <Mark kind="none" label="No change matches the filter" /> : null}
          <div className="changes">
            {groups.map((group, gi) => (
              <div key={`${gi}-${group.location}`}>
                <div className="change-group">{group.location}<span className="ui-faint">{plural(group.items.length, 'change')}</span></div>
                {group.items.map((item) => <ChangeRow key={item.seq} item={item} view={view} />)}
              </div>
            ))}
          </div>
        </>
      ) : null}
    </div>
  );
};

const Inline = ({ item }: { item: ChangeItem }) => (
  <p className="diff ui-selectable">
    {item.segments.length ? item.segments.map((s, i) => (s.op === 'insert' ? <ins key={i}>{s.text}</ins> : s.op === 'delete' ? <del key={i}>{s.text}</del> : <span key={i}>{s.text}</span>))
      : item.kind === 'inserted' ? <ins>{item.after}</ins> : item.kind === 'deleted' ? <del>{item.before}</del> : item.after}
  </p>
);

const ChangeRow = ({ item, view }: { item: ChangeItem; view: View }) => {
  const words = CHANGE_KIND_WORDS[item.kind] ?? { mark: 'unknown' as const, label: item.kind };
  return (
    <div className="change">
      <div className="change-kind">
        <Mark kind={words.mark} label={words.label} />
        {item.cell ? <span className="mono">{item.cell}</span> : null}
      </div>
      <div>
        {view === 'side' && item.kind === 'modified' ? (
          <div className="diff-side">
            <div><p className="diff ui-selectable">{item.segments.filter((s) => s.op !== 'insert').map((s, i) => (s.op === 'delete' ? <del key={i}>{s.text}</del> : <span key={i}>{s.text}</span>))}</p></div>
            <div><p className="diff ui-selectable">{item.segments.filter((s) => s.op !== 'delete').map((s, i) => (s.op === 'insert' ? <ins key={i}>{s.text}</ins> : <span key={i}>{s.text}</span>))}</p></div>
          </div>
        ) : <Inline item={item} />}
        {item.note ? <div className="ui-faint">{item.note}</div> : null}
      </div>
    </div>
  );
};
