/**
 * The shell: one left rail (Findings, Diagnostics, Settings), a top bar with the job pill.
 * Places are plain state, no router. To add a place: add it to PLACES and render it below.
 */

import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';
import { JobPill } from './components/JobPill.tsx';
import { Mark } from './components/Mark.tsx';
import { useCall, useJobs } from './lib/api.ts';
import { DiagnosticsScreen } from './screens/DiagnosticsScreen.tsx';
import { FindingsScreen } from './screens/FindingsScreen.tsx';
import { SettingsScreen } from './screens/SettingsScreen.tsx';

type Place = 'findings' | 'diagnostics' | 'settings';

const ICONS: Record<Place, ReactElement> = {
  findings: <path d="M3 4h10M3 8h10M3 12h6" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />,
  diagnostics: <path d="M2 9h3l2-5 2 8 2-5h3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />,
  settings: (
    <>
      <circle cx="8" cy="8" r="2.2" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path d="M8 1.8v2M8 12.2v2M1.8 8h2M12.2 8h2M3.6 3.6l1.4 1.4M11 11l1.4 1.4M3.6 12.4 5 11M11 5l1.4-1.4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </>
  ),
};

const PLACES: readonly { key: Place; label: string }[] = [
  { key: 'findings', label: 'Findings' },
  { key: 'diagnostics', label: 'Diagnostics' },
  { key: 'settings', label: 'Settings' },
];

export const App = () => {
  const [place, setPlace] = useState<Place>('findings');
  const [diagnosticsQuery, setDiagnosticsQuery] = useState<string | null>(null);
  const jobs = useJobs();
  const settings = useCall('settings', [], [place]);
  const [compact, setCompact] = useState(window.innerWidth < 1200);
  useEffect(() => {
    const onResize = (): void => setCompact(window.innerWidth < 1200);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const missing = settings.data?.missing.length ?? 0;
  const failedJobs = jobs.history.filter((j) => j.state === 'failed').length;

  /** Opens Diagnostics on one operation: used by every "ref" link. */
  const showRef = (ref: string): void => {
    setDiagnosticsQuery(`ref:${ref} order:asc`);
    setPlace('diagnostics');
  };

  return (
    <div className={`shell${compact ? ' is-rail-compact' : ''}`}>
      <header className="topbar">
        <span className="brand">bts-change</span>
        <span className="topbar-spacer" />
        <JobPill current={jobs.current} history={jobs.history} onShowRef={showRef} />
      </header>
      <nav className="rail" aria-label="Places">
        {PLACES.map((p) => (
          <button key={p.key} type="button" className="rail-item" aria-current={place === p.key ? 'page' : undefined} onClick={() => setPlace(p.key)} title={p.label}>
            <svg className="rail-icon" viewBox="0 0 16 16" aria-hidden="true">{ICONS[p.key]}</svg>
            <span className="rail-label">{p.label}</span>
            {p.key === 'settings' && missing ? <span className="rail-badge"><Mark kind="warn" title={`${missing} settings missing`} /></span> : null}
            {p.key === 'diagnostics' && failedJobs ? <span className="rail-badge"><Mark kind="failed" title={`${failedJobs} failed jobs this session`} /></span> : null}
          </button>
        ))}
      </nav>
      <main className="main">
        {place === 'findings' ? <FindingsScreen jobs={jobs} missingSettings={settings.data?.missing ?? []} onOpenSettings={() => setPlace('settings')} onShowRef={showRef} /> : null}
        {place === 'diagnostics' ? <DiagnosticsScreen initialQuery={diagnosticsQuery} jobs={jobs} /> : null}
        {place === 'settings' ? <SettingsScreen onSaved={settings.reload} /> : null}
      </main>
    </div>
  );
};
