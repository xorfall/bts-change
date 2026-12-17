/**
 * Runs the app against the fake servers (tools/fake-remote) with its own data folder, so the
 * whole flow can be tried without the real issue tracker and code host.
 *
 *   npm run demo                 opens the window
 *   npm run screens              renders pictures offscreen into screens/ and quits
 *
 * Options (environment): DEMO_DATA (data folder, default .data/demo), BTS_CHANGE_WINDOW
 * (e.g. 1024x640), DEMO_FRESH=1 (start from an empty data folder).
 */
import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const screens = process.argv.includes('--screens');
const data = path.resolve(root, process.env.DEMO_DATA ?? (screens ? '.data/screens' : '.data/demo'));
if (screens || process.env.DEMO_FRESH === '1') rmSync(data, { recursive: true, force: true });

const { startFakeRemote } = await import('./fake-remote/server.ts');
const { sampleReview, SAMPLE_REVIEW_FILE } = await import('./fake-remote/sampleReview.ts');
const { mkdirSync, writeFileSync } = await import('node:fs');
mkdirSync(data, { recursive: true });
const sampleFile = path.join(data, SAMPLE_REVIEW_FILE);
writeFileSync(sampleFile, await sampleReview());
console.log(`Sample review spreadsheet: ${sampleFile}`);
const remote = await startFakeRemote({ port: 0 });
const seed = {
  settings: {
    tracker: { baseUrl: remote.jiraUrl, authKind: 'bearer' },
    codeHost: { baseUrl: remote.bitbucketUrl, authKind: 'bearer' },
    network: { transport: 'node', caFile: null, verifyTls: true },
    // A stand-in for opencode (no model); Windows cannot start a script this way.
    ...(process.platform === 'win32' ? {} : { investigation: { program: path.join(root, 'tools', 'fake-agent', 'opencode.mjs') } }),
    titlePattern: { prefix: 'Sample Review', docTypes: ['ABC', 'DEF', 'GHI'], separator: '//', itemPrefix: 'AI-' },
  },
  secrets: { 'tracker.token': 'demo-token', 'codeHost.token': 'demo-token' },
};
console.log(`Fake servers: ${remote.jiraUrl} and ${remote.bitbucketUrl}; data folder ${data}`);
const electron = spawn(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['electron', '.'], {
  cwd: root,
  stdio: 'inherit',
  shell: process.platform === 'win32',
  env: {
    ...process.env,
    BTS_CHANGE_DATA: data,
    FAKE_AGENT_DELAY_MS: process.env.FAKE_AGENT_DELAY_MS ?? '3000',
    // These questions of a data folder are refused for quota, to show the pause.
    FAKE_AGENT_STATE: path.join(data, 'fake-agent-count'),
    FAKE_AGENT_QUOTA_AT: process.env.FAKE_AGENT_QUOTA_AT ?? '2,5',
    BTS_CHANGE_SEED: JSON.stringify(seed),
    ...(screens ? { BTS_CHANGE_SCREENS: path.resolve(root, process.env.SCREENS_DIR ?? 'screens'), BTS_CHANGE_PICK_FILE: sampleFile } : {}),
  },
});
electron.on('exit', async (code) => {
  await remote.close();
  process.exit(code ?? 0);
});
