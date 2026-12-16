/**
 * Window entry. Loads the design tokens and the kit, captures every window-side error into
 * the main log (component "ui"), and mounts the app.
 *
 * Design language: styles/tokens.css is the Tactile Warm Paper preset; swap the import for
 * styles/tokens-monochrome.css to use Crisp Monochrome. Both share one token contract.
 */

import { Component, StrictMode, type ErrorInfo, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/tokens.css';
import './styles/components.css';
import './styles/app.css';
import { App } from './App.tsx';
import { logToMain } from './lib/api.ts';

window.addEventListener('error', (event) => {
  logToMain('error', 'window.error', event.message, { source: event.filename, line: event.lineno, stack: event.error instanceof Error ? event.error.stack : null });
});
window.addEventListener('unhandledrejection', (event) => {
  const reason = event.reason as unknown;
  logToMain('error', 'window.unhandled_rejection', reason instanceof Error ? reason.message : String(reason), { stack: reason instanceof Error ? reason.stack : null });
});

class Boundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  override state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    logToMain('error', 'window.render_failed', error.message, { stack: error.stack, componentStack: info.componentStack });
  }

  override render(): ReactNode {
    if (!this.state.error) return this.props.children;
    return (
      <div className="empty">
        <p className="empty-title">The window failed to draw</p>
        <p className="empty-text">The error was written to the log. Diagnostics query: <span className="code-chip">event:window.render_failed</span></p>
        <pre className="notice-detail">{this.state.error.message}</pre>
        <button type="button" className="ui-btn" onClick={() => this.setState({ error: null })}>Try again</button>
      </div>
    );
  }
}

const theme = localStorage.getItem('bts.theme') ?? 'system';
const applyTheme = (): void => {
  const dark = theme === 'dark' || (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
};
applyTheme();
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);

createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode>
    <Boundary>
      <App />
    </Boundary>
  </StrictMode>,
);
