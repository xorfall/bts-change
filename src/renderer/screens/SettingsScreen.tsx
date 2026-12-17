/**
 * Settings: one column, saved together. Tokens are write-only: the field shows whether one is
 * set; typing replaces it, "Clear" removes it; the value never comes back to the window.
 * The title pattern has a live tester so a wrong prefix is seen before listing.
 *
 * Fields are drawn from the settings object; to add one, add it to the schema in
 * src/core/application/settings.ts and a <Field> here.
 */

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { ConnectionReport, ErrorView, SettingsView } from '../../shared/api.ts';
import { matchTitle } from '../../core/domain/titlePattern.ts';
import { ErrorNotice } from '../components/ErrorNotice.tsx';
import { Mark } from '../components/Mark.tsx';
import { Button, Segmented } from '../components/ui.tsx';
import { call } from '../lib/api.ts';

type Settings = SettingsView['settings'];
type SecretName = keyof SettingsView['secretsSet'];

const Field = ({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) => (
  <div className="field">
    <label>{label}</label>
    <div>{children}{hint ? <div className="field-hint">{hint}</div> : null}</div>
  </div>
);

const list = (text: string): string[] => text.split(',').map((s) => s.trim()).filter(Boolean);

export const SettingsScreen = ({ onSaved }: { onSaved: () => void }) => {
  const [view, setView] = useState<SettingsView | null>(null);
  const [draft, setDraft] = useState<Settings | null>(null);
  const [secrets, setSecrets] = useState<Partial<Record<SecretName, string | null>>>({});
  const [error, setError] = useState<ErrorView | null>(null);
  const [saved, setSaved] = useState(false);
  const [report, setReport] = useState<ConnectionReport | null>(null);
  const [testing, setTesting] = useState(false);
  const [sample, setSample] = useState('');
  const [theme, setTheme] = useState(localStorage.getItem('bts.theme') ?? 'system');

  useEffect(() => {
    void call('settings').then((r) => {
      if (r.ok) {
        setView(r.value);
        setDraft(r.value.settings);
      } else setError(r.error);
    });
  }, []);

  const tested = useMemo(() => (draft && sample.trim() ? matchTitle(draft.titlePattern, sample) : undefined), [draft, sample]);
  if (!draft || !view) return error ? <div className="form"><ErrorNotice error={error} /></div> : null;

  const set = <K extends keyof Settings>(section: K, patch: Partial<Settings[K]>): void => {
    setDraft({ ...draft, [section]: { ...draft[section], ...patch } });
    setSaved(false);
  };
  const save = async (): Promise<boolean> => {
    const result = await call('saveSettings', { settings: draft, secrets });
    if (!result.ok) {
      setError(result.error);
      return false;
    }
    setView(result.value);
    setDraft(result.value.settings);
    setSecrets({});
    setError(null);
    setSaved(true);
    onSaved();
    return true;
  };
  const test = async (): Promise<void> => {
    if (!(await save())) return;
    setTesting(true);
    const result = await call('testConnections');
    setTesting(false);
    if (result.ok) setReport(result.value);
    else setError(result.error);
  };

  const secretField = (name: SecretName, label: string) => (
    <Field label={label} hint={view.secretsSet[name] && secrets[name] === undefined ? `Set · ${view.protection}` : secrets[name] === null ? 'Will be cleared on save' : view.protection}>
      <div className="toolbar-group">
        <input className="input mono" type="password" autoComplete="off" placeholder={view.secretsSet[name] ? '•••••••• (type to replace)' : 'Not set'} value={secrets[name] ?? ''} onChange={(e) => { setSecrets({ ...secrets, [name]: e.target.value || undefined }); setSaved(false); }} />
        {view.secretsSet[name] ? <Button kind="ghost" onClick={() => setSecrets({ ...secrets, [name]: null })}>Clear</Button> : null}
      </div>
    </Field>
  );

  const connection = (key: 'tracker' | 'codeHost', title: string, extra?: ReactNode) => {
    const c = draft[key];
    return (
      <section className="form-section">
        <h2>{title}</h2>
        <Field label="Base URL" hint="As in the browser, without a trailing path.">
          <input className="input mono" value={c.baseUrl} onChange={(e) => set(key, { baseUrl: e.target.value })} placeholder="https://host:port" spellCheck={false} />
        </Field>
        <Field label="Sign-in">
          <Segmented label="Sign-in" value={c.authKind} onChange={(v) => set(key, { authKind: v })} options={[{ value: 'bearer', label: 'Access token' }, { value: 'basic', label: 'User and password' }, { value: 'none', label: 'None' }]} />
        </Field>
        {c.authKind === 'bearer' ? secretField(`${key}.token` as SecretName, 'Access token') : null}
        {c.authKind === 'basic' ? (
          <>
            <Field label="User name"><input className="input" value={c.username} onChange={(e) => set(key, { username: e.target.value })} /></Field>
            {secretField(`${key}.password` as SecretName, 'Password')}
          </>
        ) : null}
        <Field label="Timeout" hint="Milliseconds per request.">
          <input className="input mono" type="number" min={1000} step={1000} value={c.timeoutMs} onChange={(e) => set(key, { timeoutMs: Number(e.target.value) })} />
        </Field>
        {extra}
      </section>
    );
  };

  return (
    <div className="scroll">
      <div className="form">
        <div className="ui-muted">Saved in <span className="mono">{view.location}</span></div>
        {view.missing.length ? <Mark kind="warn" label={`Missing: ${view.missing.join(', ')}`} /> : null}
        {connection('tracker', 'Issue tracker', (
          <>
            <Field label="Query" hint="Empty: summary ~ the title prefix. The title pattern still filters the hits.">
              <input className="input mono" value={draft.tracker.jql} onChange={(e) => set('tracker', { jql: e.target.value })} spellCheck={false} />
            </Field>
            <Field label="Development source" hint="Application type of the development panel, comma separated. Usually stash.">
              <input className="input mono" value={draft.tracker.devApplicationTypes.join(', ')} onChange={(e) => set('tracker', { devApplicationTypes: list(e.target.value) })} />
            </Field>
          </>
        ))}
        {connection('codeHost', 'Code host')}
        <section className="form-section">
          <h2>Title pattern</h2>
          <Field label="Prefix" hint="Text every finding title starts with.">
            <input className="input" value={draft.titlePattern.prefix} onChange={(e) => set('titlePattern', { prefix: e.target.value })} />
          </Field>
          <Field label="Document types" hint="Comma separated.">
            <input className="input mono" value={draft.titlePattern.docTypes.join(', ')} onChange={(e) => set('titlePattern', { docTypes: list(e.target.value) })} />
          </Field>
          <Field label="Separator"><input className="input mono" value={draft.titlePattern.separator} onChange={(e) => set('titlePattern', { separator: e.target.value })} /></Field>
          <Field label="Item prefix"><input className="input mono" value={draft.titlePattern.itemPrefix} onChange={(e) => set('titlePattern', { itemPrefix: e.target.value })} /></Field>
          <Field label="Commit message" hint="Find commits puts matching messages first. <KEY>: an issue key, <ITEMS>: item numbers, *: anything.">
            <input className="input mono" value={draft.titlePattern.commitMessage} onChange={(e) => set('titlePattern', { commitMessage: e.target.value })} />
          </Field>
          <Field label="Try a title">
            <input className="input" value={sample} onChange={(e) => setSample(e.target.value)} placeholder="Paste a finding title" />
            {tested === null ? <Mark kind="none" label="Not a finding of this pattern" /> : tested ? <Mark kind={tested.note ? 'warn' : 'ok'} label={`${tested.docType} · items ${tested.items.join(', ') || 'none'}${tested.note ? ` · ${tested.note}` : ''}`} /> : null}
          </Field>
        </section>
        <section className="form-section">
          <h2>Documents and compare</h2>
          <Field label="Documents" hint="Globs of document files, comma separated.">
            <input className="input mono" value={draft.documents.include.join(', ')} onChange={(e) => set('documents', { include: list(e.target.value) })} />
          </Field>
          <Field label="Ignore"><input className="input mono" value={draft.documents.exclude.join(', ')} onChange={(e) => set('documents', { exclude: list(e.target.value) })} /></Field>
          <Field label="Compare with" hint="Word gives Word's own compare; the built-in engine works without Word.">
            <Segmented label="Compare engine" value={draft.compare.engine} onChange={(v) => set('compare', { engine: v })} options={[{ value: 'auto', label: 'Word when available' }, { value: 'word', label: 'Word' }, { value: 'openxml', label: 'Built-in' }]} />
          </Field>
          <Field label="When Word fails">
            <label className="check"><input type="checkbox" checked={draft.compare.fallbackToBuiltIn} onChange={(e) => set('compare', { fallbackToBuiltIn: e.target.checked })} /> Use the built-in engine and say so</label>
          </Field>
          <Field label="Author of changes" hint="Name shown on tracked changes in the redline.">
            <input className="input" value={draft.compare.author} onChange={(e) => set('compare', { author: e.target.value })} />
          </Field>
        </section>
        <section className="form-section">
          <h2>Investigation</h2>
          <Field label="Program" hint="opencode, which looks into changes the rules leave open before an export. A name on the PATH, or the full path.">
            <input className="input mono" value={draft.investigation.program} onChange={(e) => set('investigation', { program: e.target.value })} spellCheck={false} />
          </Field>
          <Field label="Model" hint="provider/model, as `opencode models` lists them. Empty: opencode's own default. It reads the document's text.">
            <input className="input mono" value={draft.investigation.model} onChange={(e) => set('investigation', { model: e.target.value })} placeholder="opencode's default" spellCheck={false} />
          </Field>
          <Field label="Changes per question" hint="Each answer is kept as soon as it is written. Fewer suits a slow model.">
            <input className="input mono" type="number" min={1} max={50} value={draft.investigation.batch} onChange={(e) => set('investigation', { batch: Number(e.target.value) })} />
          </Field>
          <Field label="Patience" hint="Minutes without any sign of the model before the investigation pauses. While it thinks or writes, it goes on.">
            <input className="input mono" type="number" min={1} max={120} value={Math.round(draft.investigation.timeoutMs / 60_000)} onChange={(e) => set('investigation', { timeoutMs: Number(e.target.value) * 60_000 })} />
          </Field>
        </section>
        <section className="form-section">
          <h2>Network and logs</h2>
          <Field label="Network" hint="System: the operating system's certificates and proxy, as the browser.">
            <Segmented label="Network" value={draft.network.transport} onChange={(v) => set('network', { transport: v })} options={[{ value: 'system', label: 'System' }, { value: 'node', label: 'Built-in TLS' }]} />
          </Field>
          <Field label="CA file" hint="PEM file of the corporate root certificate; uses built-in TLS.">
            <input className="input mono" value={draft.network.caFile ?? ''} onChange={(e) => set('network', { caFile: e.target.value || null })} />
          </Field>
          <Field label="Verify certificates">
            <label className="check"><input type="checkbox" checked={draft.network.verifyTls} onChange={(e) => set('network', { verifyTls: e.target.checked })} /> Verify (turn off only to diagnose)</label>
          </Field>
          <Field label="Log detail">
            <Segmented label="Log level" value={draft.logging.level} onChange={(v) => set('logging', { level: v })} options={[{ value: 'debug', label: 'Everything' }, { value: 'info', label: 'Info' }, { value: 'warn', label: 'Warnings' }]} />
          </Field>
          <Field label="Keep logs for" hint="Days.">
            <input className="input mono" type="number" min={1} value={draft.logging.retentionDays} onChange={(e) => set('logging', { retentionDays: Number(e.target.value) })} />
          </Field>
          <Field label="Theme" hint="This window only.">
            <Segmented label="Theme" value={theme} onChange={(v) => { setTheme(v); localStorage.setItem('bts.theme', v); location.reload(); }} options={[{ value: 'system', label: 'System' }, { value: 'light', label: 'Light' }, { value: 'dark', label: 'Dark' }]} />
          </Field>
        </section>
        {report ? (
          <section className="form-section">
            <h2>Connection test</h2>
            <Mark kind={report.tracker.ok ? 'ok' : 'failed'} label={`Issue tracker: ${report.tracker.ok ? 'reachable' : 'failed'}`} />
            {report.tracker.error ? <ErrorNotice error={report.tracker.error} /> : null}
            <Mark kind={report.codeHost.ok ? 'ok' : 'failed'} label={`Code host: ${report.codeHost.ok ? 'reachable' : 'failed'}`} />
            {report.codeHost.error ? <ErrorNotice error={report.codeHost.error} /> : null}
            {report.engines.map((e) => <Mark key={e.name} kind={e.available ? 'ok' : 'none'} label={`${e.name === 'word' ? 'Word' : 'Built-in engine'}: ${e.reason}`} />)}
            <Mark kind={report.investigator.available ? 'ok' : 'none'} label={`Investigation: ${report.investigator.reason}`} />
          </section>
        ) : null}
        {error ? <ErrorNotice error={error} /> : null}
        <div className="form-foot">
          <Button kind="primary" onClick={() => void save()}>Save</Button>
          <Button onClick={() => void test()} disabled={testing}>{testing ? 'Testing…' : 'Save and test connections'}</Button>
          {saved ? <Mark kind="ok" label="Saved" /> : null}
        </div>
      </div>
    </div>
  );
};
