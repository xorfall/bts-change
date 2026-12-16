/**
 * Diagnostics: built to be photographed and read by someone who cannot see this machine.
 *
 * - One query line (the language is documented in src/core/observability/query.ts and in
 *   the Help panel here). The developer dictates a query; the operator types it.
 * - The caption above the results says what was asked, when, of which build: a photo is
 *   self-contained.
 * - Codes and refs are full ink, monospace and never cut. A row expands (one level) to show
 *   its fields and stack.
 * - The side panel: connection test, environment, this session's jobs.
 */

import type { ReactElement } from 'react';
import { Fragment, useEffect, useState } from 'react';
import type { ConnectionReport, ErrorView, JobView, QueryResult } from '../../shared/api.ts';
import { ErrorNotice } from '../components/ErrorNotice.tsx';
import { Mark } from '../components/Mark.tsx';
import { Button, Disclosure, Facts, Kicker } from '../components/ui.tsx';
import { call } from '../lib/api.ts';
import { ago, duration, stamp } from '../lib/format.ts';

const EXAMPLES: readonly [string, string][] = [
  ['lvl:warn since:1h', 'Warnings and errors, last hour'],
  ['lvl:error since:1d group:code', 'Failures today, by code'],
  ['event:http.* slow:2000', 'Slow requests'],
  ['code:* since:7d group:event', 'Coded failures this week, by event'],
  ['comp:documents since:1d', 'Document compares today'],
];

const HELP: readonly [string, string][] = [
  ['lvl:warn', 'level at or above: debug, info, warn, error'],
  ['comp:tracker,host', 'component(s)'],
  ['event:http.*', 'event name, * wildcard'],
  ['code:E-TRK-401', 'error code; code:* any; code:E-TRK* prefix'],
  ['ref:7F3K2Q8M', 'one operation (O/0, I/1 mix-ups ignored)'],
  ['finding:KEY-12', 'lines about one finding'],
  ['since:2h until:10m', 'm h d, or 2026-12-16T10:00 local'],
  ['slow:500', 'took at least 500 ms'],
  ['f.status:401', 'a field inside the line'],
  ['text', 'searched in message and fields'],
  ['-term', 'negates a term'],
  ['group:code', 'count per code, event, comp, ref, finding, lvl, day, hour, f.<field>'],
  ['limit:200 order:asc', 'rows and order'],
];

export const DiagnosticsScreen = ({ initialQuery, visible, jobs }: { initialQuery: string | null; visible: boolean; jobs: { current: JobView | null; history: readonly JobView[] } }) => {
  const [query, setQuery] = useState(initialQuery ?? 'lvl:warn since:1d');
  const [result, setResult] = useState<{ query: string; at: string; value: QueryResult } | null>(null);
  const [error, setError] = useState<ErrorView | null>(null);
  const [expanded, setExpanded] = useState<number | null>(null);
  const [env, setEnv] = useState<Record<string, unknown> | null>(null);
  const [report, setReport] = useState<ConnectionReport | null>(null);
  const [testing, setTesting] = useState(false);
  const [sideOpen, setSideOpen] = useState(false);

  const run = async (text = query): Promise<void> => {
    const answer = await call('diagnostics', text);
    if (answer.ok) {
      setResult({ query: text, at: new Date().toISOString(), value: answer.value });
      setError(null);
      setExpanded(null);
    } else setError(answer.error);
  };

  // The place stays mounted: run again each time it is shown, with a query handed over by a
  // "ref" link if there is a new one, else the one on screen.
  useEffect(() => {
    if (!visible) return;
    if (initialQuery) setQuery(initialQuery);
    void run(initialQuery ?? query);
    void call('environment').then((r) => { if (r.ok) setEnv(r.value); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialQuery, visible]);

  /** Pressing a group lists its lines (only for groups that are a filter term). */
  const drill = (group: string, key: string | number | null): void => {
    if (key === null || !['code', 'comp', 'ref', 'finding'].includes(group)) return;
    const q = `${group}:${String(key)} order:asc`;
    setQuery(q);
    void run(q);
  };

  const test = async (): Promise<void> => {
    setTesting(true);
    const answer = await call('testConnections');
    setTesting(false);
    if (answer.ok) setReport(answer.value);
    else setError(answer.error);
  };

  return (
    <div className={`diag${sideOpen ? ' show-side' : ''}`}>
      <div className="diag-main">
        <form className="toolbar" onSubmit={(e) => { e.preventDefault(); void run(); }}>
          <input className="search query" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Log query" spellCheck={false} />
          <Button type="submit" kind="primary">Run</Button>
          <span className="side-toggle"><Button kind="ghost" onClick={() => setSideOpen(!sideOpen)}>{sideOpen ? 'Hide environment' : 'Environment and connections ›'}</Button></span>
          <div className="toolbar-group">
            {EXAMPLES.map(([q, label]) => <Button key={q} kind="ghost" title={label} onClick={() => { setQuery(q); void run(q); }}>{label}</Button>)}
          </div>
        </form>
        {error ? <div className="toolbar-note"><ErrorNotice error={error} /></div> : null}
        {result ? (
          <div className="diag-caption">
            <span>bts-change {String(env?.app ?? '')}</span>
            <span>query: {result.query || '(all)'}</span>
            <span>at {stamp(result.at)}</span>
            <span>{result.value.rows.length} {result.value.mode === 'groups' ? 'groups' : 'lines'}</span>
          </div>
        ) : null}
        <div className="scroll">
          {result?.value.mode === 'groups' ? (() => { const groupName = result.value.group; return (
            <table className="grid-table diag-table">
              <colgroup><col style={{ width: '28%' }} /><col style={{ width: 64 }} /><col style={{ width: 64 }} /><col style={{ width: 116 }} /><col style={{ width: 116 }} /><col style={{ width: 52 }} /><col style={{ width: 96 }} /><col /></colgroup>
              <thead><tr><th>{result.value.group}</th><th className="num">Lines</th><th>Worst</th><th>First</th><th>Last</th><th className="num">Refs</th><th>A ref</th><th>A message</th></tr></thead>
              <tbody>
                {result.value.rows.map((g, i) => (
                  <tr key={i} className="row" onClick={() => drill(groupName, g.key)}>
                    <td className="mono wrap">{g.key === null ? <span className="ui-faint">none</span> : breakable(String(g.key))}</td>
                    <td className="num">{g.count}</td>
                    <td><span className={`lvl lvl-${g.worst}`}>{g.worst}</span></td>
                    <td className="mono wrap">{stamp(g.first).slice(0, 10)}<br />{stamp(g.first).slice(11)}</td>
                    <td className="mono wrap">{stamp(g.last).slice(0, 10)}<br />{stamp(g.last).slice(11)}</td>
                    <td className="num">{g.refs}</td>
                    <td className="mono">{g.sampleRef ?? ''}</td>
                    <td className="wrap">{g.sample ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ); })() : result?.value.mode === 'rows' ? (
            <table className="grid-table diag-table">
              <colgroup><col style={{ width: 120 }} /><col style={{ width: 60 }} /><col style={{ width: 104 }} /><col style={{ width: 96 }} /><col style={{ width: '26%' }} /><col /><col style={{ width: 76 }} /></colgroup>
              <thead><tr><th>Time</th><th>Level</th><th>Code</th><th>Ref</th><th>Event</th><th>Message</th><th className="num">Took</th></tr></thead>
              <tbody>
                {result.value.rows.map((r) => (
                  <Fragment key={r.id}>
                    <tr className={`row${expanded === r.id ? ' is-selected' : ''}`} onClick={() => setExpanded(expanded === r.id ? null : r.id)}>
                      <td className="mono wrap" title={stamp(r.ts)}>{stamp(r.ts).slice(0, 10)}<br />{stamp(r.ts).slice(11)}</td>
                      <td><span className={`lvl lvl-${r.lvl}`}>{r.lvl}</span></td>
                      <td className="mono">{r.code ?? ''}</td>
                      <td className="mono">{r.ref ?? ''}</td>
                      <td className="mono wrap">{breakable(`${r.comp}.${r.event}`)}</td>
                      <td className="wrap">{r.finding ? <span className="mono">{r.finding} </span> : null}{r.msg}{fieldHint(r.fields)}</td>
                      <td className="num">{duration(r.durMs)}</td>
                    </tr>
                    {expanded === r.id ? (
                      <tr className="row-detail"><td colSpan={7} className="wrap">
                        <pre className="kv ui-selectable">{JSON.stringify({ span: r.span, parent: r.parent, finding: r.finding, ...r.fields }, null, 2)}</pre>
                        {r.exc ? <pre className="kv ui-selectable">{r.exc}</pre> : null}
                        {r.ref ? <button type="button" className="link-btn" onClick={() => { const q = `ref:${r.ref} order:asc`; setQuery(q); void run(q); }}>Show the whole operation ›</button> : null}
                      </td></tr>
                    ) : null}
                  </Fragment>
                ))}
              </tbody>
            </table>
          ) : null}
          {result && !result.value.rows.length ? <div className="empty"><p className="empty-title">No line matches</p><p className="empty-text">Widen the time (since:7d) or remove a term.</p></div> : null}
        </div>
      </div>
      <aside className="diag-side" aria-label="Environment">
        <div className="section">
          <div className="section-head"><h2>Connections</h2><span className="section-end"><Button onClick={() => void test()} disabled={testing}>{testing ? 'Testing…' : 'Test'}</Button></span></div>
          {report ? (
            <>
              <CheckLine label="Issue tracker" ok={report.tracker.ok} info={report.tracker.info} error={report.tracker.error} />
              <CheckLine label="Code host" ok={report.codeHost.ok} info={report.codeHost.info} error={report.codeHost.error} />
              {report.engines.map((e) => <Mark key={e.name} kind={e.available ? 'ok' : 'none'} label={`${e.name === 'word' ? 'Word' : 'Built-in engine'}: ${e.reason}`} />)}
              <span className="ui-muted mono">ref {report.ref}</span>
            </>
          ) : <Mark kind="unknown" label="Not tested in this session" />}
        </div>
        <div className="section">
          <div className="section-head"><h2>Jobs this session</h2></div>
          {jobs.current ? <Mark kind="running" label={`${jobs.current.label} · ${jobs.current.step}`} /> : null}
          {jobs.history.slice(0, 8).map((j) => (
            <div key={j.id} className="change-line">
              <Mark kind={j.state === 'failed' ? 'failed' : 'ok'} label={j.label} />
              <button type="button" className="link-btn mono" onClick={() => { const q = `ref:${j.ref} order:asc`; setQuery(q); void run(q); }}>ref {j.ref}</button>
              <span className="ui-faint">{ago(j.finishedAt)}</span>
            </div>
          ))}
          {!jobs.current && !jobs.history.length ? <span className="ui-muted">None yet</span> : null}
        </div>
        <div className="section">
          <div className="section-head"><h2>Environment</h2></div>
          {env ? <Facts rows={Object.entries(env).filter(([k]) => k !== 'logs').map(([k, v]) => [k, <span key={k} className="mono">{String(v)}</span>] as [string, ReactElement])} /> : null}
          {env?.logs ? <Disclosure title="Logs"><pre className="kv ui-selectable">{JSON.stringify(env.logs, null, 2)}</pre></Disclosure> : null}
        </div>
        <div className="section">
          <Kicker>Query help</Kicker>
          <dl className="help">{HELP.map(([term, meaning]) => <div key={term}><dt className="mono">{term}</dt><dd>{meaning}</dd></div>)}</dl>
        </div>
      </aside>
    </div>
  );
};

/** Lets a long dotted name break only after a dot or an underscore, never inside a word. */
const breakable = (name: string): ReactElement[] => name.split(/(?<=[._])/).map((part, i) => <Fragment key={i}>{part}<wbr /></Fragment>);

/** The few fields that explain a line at a glance (status, path, detail). */
const fieldHint = (fields: Record<string, unknown>): string => {
  const parts: string[] = [];
  for (const key of ['status', 'method', 'path', 'detail', 'key', 'commit']) {
    if (fields[key] !== undefined && fields[key] !== null && fields[key] !== '') parts.push(`${key}=${String(fields[key]).slice(0, 120)}`);
  }
  return parts.length ? ` · ${parts.join(' ')}` : '';
};

const CheckLine = ({ label, ok, info, error }: { label: string; ok: boolean; info: Record<string, unknown> | null; error: ErrorView | null }) => (
  <div className="section">
    <Mark kind={ok ? 'ok' : 'failed'} label={`${label}: ${ok ? `reachable${info?.version ? ` · version ${String(info.version)}` : ''}${info?.user ? ` · ${String(info.user)}` : ''}` : 'failed'}`} />
    {error ? <ErrorNotice error={error} compact /> : null}
  </div>
);
