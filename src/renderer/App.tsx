/**
 * The shell: one left rail (Review items, Findings, Investigation, Diagnostics, Settings), a top bar with Back
 * and the job pill.
 *
 * Every place stays mounted and is only hidden when another is shown, so its filters, scroll
 * position and inner state are kept (lib/navigation.ts). To add a place: add it to PLACES,
 * ICONS and the list of mounted places below.
 *
 * `revision` grows whenever data changed here (a job finished, an import, a link); screens
 * reload their data when it changes.
 */

import type { ReactElement } from 'react';
import { useCallback, useEffect, useState } from 'react';
import { JobPill } from './components/JobPill.tsx';
import { Mark } from './components/Mark.tsx';
import { useCall, useJobs } from './lib/api.ts';
import { useInvestigation } from './lib/investigation.ts';
import { useRescue } from './lib/rescue.ts';
import { describe, useNavigator, type Place } from './lib/navigation.ts';
import { DiagnosticsScreen } from './screens/DiagnosticsScreen.tsx';
import { FindingsScreen } from './screens/FindingsScreen.tsx';
import { InvestigationScreen } from './screens/InvestigationScreen.tsx';
import { ReviewScreen } from './screens/ReviewScreen.tsx';
import { SettingsScreen } from './screens/SettingsScreen.tsx';

const ICONS: Record<Place, ReactElement> = {
  findings: <path d="M3 4h10M3 8h10M3 12h6" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />,
  review: (
    <>
      <rect x="2.5" y="2.5" width="11" height="11" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path d="M2.5 6.5h11M6.5 6.5v7" stroke="currentColor" strokeWidth="1.4" />
    </>
  ),
  investigation: (
    <>
      <circle cx="7" cy="7" r="4.3" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path d="m10.3 10.3 3.2 3.2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </>
  ),
  diagnostics: <path d="M2 9h3l2-5 2 8 2-5h3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />,
  settings: (
    <>
      <circle cx="8" cy="8" r="2.2" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path d="M8 1.8v2M8 12.2v2M1.8 8h2M12.2 8h2M3.6 3.6l1.4 1.4M11 11l1.4 1.4M3.6 12.4 5 11M11 5l1.4-1.4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </>
  ),
};

const PLACES: readonly { key: Place; label: string }[] = [
  { key: 'review', label: 'Review items' },
  { key: 'findings', label: 'Findings' },
  { key: 'investigation', label: 'Investigation' },
  { key: 'diagnostics', label: 'Diagnostics' },
  { key: 'settings', label: 'Settings' },
];

/** Shown instead of the app when this window speaks to an older running app (lib/rescue.ts). */
const OlderApp = ({ suggestions, running, problem }: { suggestions: number | null; running: boolean; problem: string | null }) => (
  <div className="empty">
    <p className="empty-title">{running ? 'Wait: the investigation is still running' : suggestions ? `${suggestions} suggestions saved` : 'The app was updated'}</p>
    <div className="empty-text">
      {running ? 'Its results are copied as they come. Close the app only when this text changes.'
        : suggestions ? 'Close this window now and start the app again. The investigation is there, and you can type in items yourself.' : 'Close this window and start the app again.'}
    </div>
    {problem ? <Mark kind="warn" label={`Do not close it yet. The copy is not complete: ${problem}`} /> : null}
  </div>
);

export const App = () => {
  const [restored, setRestored] = useState(0);
  const rescue = useRescue(useCallback(() => setRestored((n) => n + 1), []));
  if (rescue.kind === 'checking') return null;
  return rescue.kind === 'older' ? <OlderApp {...rescue} /> : <Shell key={restored} />;
};

const Shell = () => {
  const nav = useNavigator();
  const { location } = nav;
  const jobs = useJobs();
  const [localRevision, setLocalRevision] = useState(0);
  const revision = localRevision * 100_000 + (jobs.last?.id ?? 0);
  const changed = useCallback(() => setLocalRevision((r) => r + 1), []);
  const investigation = useInvestigation(jobs, revision);
  const settings = useCall('settings', [], [location.place, localRevision]);
  const [compact, setCompact] = useState(window.innerWidth < 1200);
  useEffect(() => {
    const onResize = (): void => setCompact(window.innerWidth < 1200);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const missing = settings.data?.missing.length ?? 0;
  const failedJobs = jobs.history.filter((j) => j.state === 'failed').length;

  /** Opens Diagnostics on one operation: used by every "ref" link. */
  const showRef = useCallback((ref: string) => nav.push({ place: 'diagnostics', diagnosticsQuery: `ref:${ref} order:asc` }), [nav]);
  const openFinding = useCallback((key: string, tab?: 'documents' | 'development') => nav.push({ place: 'findings', finding: key, findingTab: tab ?? null }), [nav]);

  return (
    <div className={`shell${compact ? ' is-rail-compact' : ''}`}>
      <header className="topbar">
        <span className="brand">bts-change</span>
        <button type="button" className="ui-btn btn-ghost back-btn" onClick={nav.back} disabled={!nav.previous} title="Back (Alt+Left)">
          ← {nav.previous ? describe(nav.previous) : 'Back'}
        </button>
        <span className="topbar-spacer" />
        <JobPill current={jobs.current} history={jobs.history} onShowRef={showRef} />
      </header>
      <nav className="rail" aria-label="Places">
        {PLACES.map((p) => (
          <button key={p.key} type="button" className="rail-item" aria-current={location.place === p.key ? 'page' : undefined} onClick={() => nav.push({ place: p.key })} title={p.label}>
            <svg className="rail-icon" viewBox="0 0 16 16" aria-hidden="true">{ICONS[p.key]}</svg>
            <span className="rail-label">{p.label}</span>
            {p.key === 'investigation' && investigation.view?.state === 'running' ? <span className="rail-badge"><Mark kind="running" title="Running" /></span> : null}
            {p.key === 'investigation' && investigation.view?.state === 'paused' ? <span className="rail-badge"><Mark kind="warn" title="Paused: it can go on" /></span> : null}
            {p.key === 'settings' && missing ? <span className="rail-badge"><Mark kind="warn" title={`${missing} settings missing`} /></span> : null}
            {p.key === 'diagnostics' && failedJobs ? <span className="rail-badge"><Mark kind="failed" title={`${failedJobs} failed jobs this session`} /></span> : null}
          </button>
        ))}
      </nav>
      <div className="main" hidden={location.place !== 'findings'}>
        <FindingsScreen nav={nav} jobs={jobs} revision={revision} onChanged={changed} missingSettings={settings.data?.missing ?? []} onOpenSettings={() => nav.push({ place: 'settings' })} onShowRef={showRef} />
      </div>
      <div className="main" hidden={location.place !== 'review'}>
        <ReviewScreen nav={nav} jobs={jobs} revision={revision} investigation={investigation.view} onChanged={changed} onOpenFinding={openFinding} onShowRef={showRef} />
      </div>
      <div className="main" hidden={location.place !== 'investigation'}>
        <InvestigationScreen nav={nav} jobs={jobs} revision={revision} visible={location.place === 'investigation'} investigation={investigation} onShowRef={showRef} />
      </div>
      <div className="main" hidden={location.place !== 'diagnostics'}>
        <DiagnosticsScreen initialQuery={location.diagnosticsQuery} visible={location.place === 'diagnostics'} jobs={jobs} />
      </div>
      <div className="main" hidden={location.place !== 'settings'}>
        <SettingsScreen onSaved={changed} />
      </div>
    </div>
  );
};
