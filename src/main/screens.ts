/**
 * Offscreen pictures of the real window, for visual checks without opening a window
 * (`npm run screens`). Active only when BTS_CHANGE_SCREENS names an output folder.
 *
 * Each step runs JavaScript in the page (usually a click on a selector), waits for the page
 * to settle, then saves `<name>-<theme>.png`. To add a picture, add a step to STEPS.
 */

import type { BrowserWindow } from 'electron';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { getLogger } from '../core/observability/log.ts';

const log = getLogger('screens');

interface Step {
  readonly name: string;
  /** JavaScript run in the page before the picture; may return a promise. */
  readonly script?: string;
  readonly waitMs?: number;
}

const click = (selector: string, text?: string): string => `(() => {
  const all = [...document.querySelectorAll(${JSON.stringify(selector)})];
  const el = ${text ? `all.find((e) => e.textContent.includes(${JSON.stringify(text)}))` : 'all[0]'};
  if (!el) throw new Error('not found: ${selector} ${text ?? ''}');
  el.click();
})()`;

const type = (selector: string, value: string): string => `(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el) throw new Error('not found: ${selector}');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(value)});
  el.dispatchEvent(new Event('input', { bubbles: true }));
})()`;

const STEPS: readonly Step[] = [
  { name: 'findings', script: click('.rail-item', 'Findings'), waitMs: 600 },
  { name: 'detail-documents', script: click('tr.row', 'DEMO-1'), waitMs: 900 },
  { name: 'detail-overview', script: click('.tab', 'Overview'), waitMs: 400 },
  { name: 'detail-development', script: click('.tab', 'Development'), waitMs: 400 },
  { name: 'detail-activity', script: click('.tab', 'Activity'), waitMs: 400 },
  { name: 'detail-added-document', script: `${click('.strip-row', 'DEMO-2')}; setTimeout(() => ${click('.tab', 'Documents')}, 500)`, waitMs: 1200 },
  { name: 'findings-skipped', script: `${click('.rail-item', 'Findings')}; setTimeout(() => ${click('.pill-btn')}, 300)`, waitMs: 900 },
  { name: 'find-commits', script: `${click('.ui-modal-foot .ui-btn', 'Close')}; setTimeout(() => ${click('.strip-row', 'DEMO-1')}, 200); setTimeout(() => ${click('.tab', 'Development')}, 700); setTimeout(() => ${click('.ui-btn', 'Find commits')}, 1100)`, waitMs: 2600 },
  { name: 'find-commits-search', script: `${click('.segment', 'Search code host')}; setTimeout(() => ${click('.find-controls .ui-btn', 'Search')}, 200)`, waitMs: 1600 },
  { name: 'find-commits-paste', script: `${click('.segment', 'Paste a link')}; setTimeout(() => ${type('.paste-form input', 'https://elsewhere.example.org/commits/1')}, 200); setTimeout(() => ${click('.paste-form .ui-btn')}, 500)`, waitMs: 1300 },
  { name: 'find-commits-linked', script: `${click('.segment', 'Look in activity')}; setTimeout(() => ${click('.candidate .ui-btn', 'Link')}, 200)`, waitMs: 1200 },
  { name: 'detail-linked-by-you', script: click('.ui-modal-foot .ui-btn', 'Compare documents'), waitMs: 1800 },
  { name: 'findings-no-commits', script: `setTimeout(() => ${click('.segment', 'No commits')}, 200)`, waitMs: 900 },
  { name: 'findings-reset', script: `document.querySelector('.segmented[aria-label="Sync state and commits"] .segment').click(); setTimeout(() => ${click('.ui-btn', 'Reset')}, 300)`, waitMs: 1000 },
  { name: 'review-import', script: `${click('.ui-modal-foot .ui-btn', 'Cancel')}; setTimeout(() => ${click('.rail-item', 'Review items')}, 200); setTimeout(() => ${click('.ui-btn', 'Import spreadsheet')}, 700)`, waitMs: 2000 },
  { name: 'review-items', script: click('.ui-modal-foot .ui-btn-primary'), waitMs: 1200 },
  { name: 'review-detail', script: click('.ai-row', '2.1 Inputs'), waitMs: 900 },
  { name: 'review-linked-by-you', script: `document.querySelector('.ai-body').scrollTop = 99999`, waitMs: 500 },
  { name: 'review-find-commits', script: click('.ai-title .ui-btn', 'Find commits'), waitMs: 1200 },
  { name: 'review-chosen', script: `${click('.ui-modal-foot .ui-btn', 'Close')}; setTimeout(() => { document.querySelector('.ai-body td.choose input').click(); document.querySelector('.ai-body').scrollTop = 99999; }, 300)`, waitMs: 800 },
  { name: 'review-unlinked', script: `${click('.ai-body .ui-btn-risk')}; setTimeout(() => { document.querySelector('.ai-body').scrollTop = 99999; }, 900)`, waitMs: 1400 },
  { name: 'review-elsewhere', script: click('.ai-row', '5.6'), waitMs: 900 },
  { name: 'review-open-changes', script: `document.querySelector('.ai-body .disclosure')?.scrollIntoView()`, waitMs: 400 },
  { name: 'review-chosen-item', script: click('.belongs .segment', 'AI-9'), waitMs: 900 },
  { name: 'review-to-finding', script: `${click('.ai-row', '2.1 Inputs')}; setTimeout(() => ${click('.ui-btn', 'Open finding')}, 700)`, waitMs: 1600 },
  { name: 'back-to-review', script: click('.back-btn'), waitMs: 900 },
  { name: 'investigation-start', script: click('.rail-item', 'Investigation'), waitMs: 900 },
  { name: 'investigation-tested', script: click('.investigation-head .ui-btn', 'Test the model'), waitMs: 6000 },
  { name: 'investigation-running', script: `${click('.investigation-head .ui-btn', 'document')}; setTimeout(() => [...document.querySelectorAll('.investigation-head .ui-btn-primary')].find((b) => b.textContent === 'Start over')?.click(), 150)`, waitMs: 2600 },
  { name: 'investigation-writing', waitMs: 900 },
  { name: 'investigation-paused', waitMs: 6000 },
  { name: 'investigation-steps', script: `${click('.investigation-doc button', 'GHI')}; ${click('.main:not([hidden]) .tab', 'Steps')}`, waitMs: 500 },
  { name: 'investigation-step-detail', script: `${click('.investigation-step .link-btn')}`, waitMs: 400 },
  { name: 'investigation-continued', script: click('.investigation-pause .ui-btn', 'Continue'), waitMs: 6500 },
  { name: 'investigation-suggestions', script: `${click('.investigation-doc button', 'ABC')}; ${click('.main:not([hidden]) .tab', 'Suggestions')}; setTimeout(() => { const b = document.querySelector('.investigation-body'); b.scrollTop = 90; window.__kept = b.scrollTop; }, 200)`, waitMs: 500 },
  { name: 'investigation-to-item', script: click('.suggestion-proposed .link-btn'), waitMs: 900 },
  { name: 'investigation-back', script: click('.back-btn'), waitMs: 700 },
  // Coming back must find the list where it was left; a failure is logged as a window error.
  { name: 'investigation-kept', script: `(() => { const at = document.querySelector('.investigation-body')?.scrollTop; if (at !== window.__kept) throw new Error('scroll lost: ' + at + ' instead of ' + window.__kept); })()` },
  { name: 'investigation-enter', script: click('.suggestion-act .link-btn', 'Enter item'), waitMs: 400 },
  { name: 'investigation-refused', script: `${type('.suggestion-entry input', 'AI-999')}; setTimeout(() => document.querySelector('.suggestion-entry').requestSubmit(), 150)`, waitMs: 700 },
  { name: 'investigation-entered', script: `${type('.suggestion-entry input', 'AI-12')}; setTimeout(() => document.querySelector('.suggestion-entry').requestSubmit(), 150)`, waitMs: 700 },
  { name: 'investigation-agrees', script: click('.suggestion-bar .segment', 'Agrees'), waitMs: 400 },
  { name: 'investigation-start-over', script: click('.investigation-head .ui-btn', 'Start over'), waitMs: 400 },
  { name: 'investigation-end', script: `${click('.investigation-head .ui-btn', 'Keep them')}; setTimeout(() => ${click('.rail-item', 'Review items')}, 200)`, waitMs: 700 },
  { name: 'export-choose', script: click('.ui-btn', 'Export…'), waitMs: 700 },
  { name: 'export-done', script: click('.ui-modal-foot .ui-btn-primary'), waitMs: 3000 },
  { name: 'export-closed', script: click('.ui-modal-foot .ui-btn-primary'), waitMs: 400 },
  { name: 'diagnostics', script: click('.rail-item', 'Diagnostics'), waitMs: 900 },
  { name: 'diagnostics-groups', script: `(() => { const i = document.querySelector('.query'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, 'since:1d group:event'); i.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('form.toolbar').requestSubmit(); })()`, waitMs: 700 },
  { name: 'settings', script: click('.rail-item', 'Settings'), waitMs: 600 },
];

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Optional DOM audit: when BTS_CHANGE_UI_AUDIT names a copy of the UI handbook's ui-audit.js,
 * it runs after every picture and the findings are written to audit.json beside the pictures.
 * Diagnostics is audited without the leakage scan (raw events and fields are its content).
 */
const auditScript = (): string | null => {
  const file = process.env.BTS_CHANGE_UI_AUDIT;
  return file && existsSync(file) ? readFileSync(file, 'utf8') : null;
};

export const captureScreens = async (window: BrowserWindow, folder: string, before: () => Promise<void>): Promise<void> => {
  mkdirSync(folder, { recursive: true });
  await before();
  const audit = auditScript();
  const audits: Record<string, unknown> = {};
  for (const theme of ['light', 'dark'] as const) {
    await window.webContents.executeJavaScript(`localStorage.setItem('bts.theme', '${theme}'); location.reload();`);
    await sleep(1200);
    for (const step of STEPS) {
      try {
        if (step.script) await window.webContents.executeJavaScript(step.script);
        await sleep(step.waitMs ?? 500);
        const image = await window.webContents.capturePage();
        writeFileSync(path.join(folder, `${step.name}-${theme}.png`), image.toPNG());
        if (audit) {
          const options = JSON.stringify({ profile: 'desktop-workbench', skipLeakage: step.name.startsWith('diagnostics') });
          audits[`${step.name}-${theme}`] = await window.webContents.executeJavaScript(`(() => { ${audit}; return window.__uiAudit(${options}); })()`);
        }
      } catch (error) {
        log.error('screens.step_failed', `Picture ${step.name} failed`, { step: step.name, theme }, error);
      }
    }
  }
  if (audit) writeFileSync(path.join(folder, 'audit.json'), JSON.stringify(audits, null, 2));
  log.info('screens.done', 'Pictures saved', { folder, audited: Boolean(audit) });
};
