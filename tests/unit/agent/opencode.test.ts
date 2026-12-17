/** The opencode adapter against a stand-in that speaks opencode 1.19.6's command line. */

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InvestigatorEvent, LiveState } from '../../../src/core/application/ports.ts';
import { defaultSettings, settingsSchema } from '../../../src/core/application/settings.ts';
import { findProgram, isQuota, launchOf, opencodeConfig, OpencodeInvestigator } from '../../../src/core/infrastructure/agent/opencode.ts';

const FAKE = fileURLToPath(new URL('../../../tools/fake-agent/opencode.mjs', import.meta.url));
const onWindows = process.platform === 'win32';
let dir: string;
let logFile: string;

let events: InvestigatorEvent[] = [];
let live: LiveState[] = [];
let texts: string[] = [];
let agents: OpencodeInvestigator[] = [];
const agent = (extra: object = {}): OpencodeInvestigator => {
  const made = new OpencodeInvestigator({ ...defaultSettings().investigation, program: FAKE, ...extra });
  agents.push(made);
  return made;
};
const QUESTION = '## Change 3\nCandidates: AI-1, AI-2\n\n## Change 4\nCandidates: AI-1, AI-2\n\n## Change 5\nCandidates: AI-1, AI-2\n';
const ask = (a: OpencodeInvestigator, signal = new AbortController().signal, session: string | null = null) =>
  a.ask({ folder: dir, instructions: 'Orders', prompt: QUESTION, session, signal, onEvent: (e) => events.push(e), onLive: (l) => live.push(l), onText: (t) => texts.push(t) });
interface Line { start?: string[]; cwd?: string; config?: { provider?: unknown }; request?: string; folder?: string; body?: Record<string, unknown> | null }
const lines = (): Line[] => readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Line);

beforeEach(() => {
  events = [];
  live = [];
  texts = [];
  agents = [];
  dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'bts agent ğ-')));
  logFile = path.join(os.tmpdir(), `${path.basename(dir)}.log`);
  vi.stubEnv('FAKE_AGENT_LOG', logFile);
});
afterEach(() => {
  for (const a of agents) a.close();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
  rmSync(logFile, { force: true });
});

describe.skipIf(onWindows)('OpencodeInvestigator', () => {
  it('should ask our own agent in the folder and tell every word as it is written', async () => {
    // Act
    const reply = await ask(agent({ model: 'local/deep/model' }));
    // Assert
    const prompt = lines().find((l) => l.request?.endsWith('prompt_async'));
    expect(lines()[0]?.start).toEqual(['serve', '--hostname', '127.0.0.1', '--port', '0', '--no-mdns']);
    expect(lines()[0]?.cwd).not.toBe(dir);
    expect(prompt?.folder).toBe(dir);
    expect(prompt?.body).toEqual({ agent: 'change-investigator', model: { providerID: 'local', modelID: 'deep/model' }, parts: [{ type: 'text', text: QUESTION }] });
    expect(reply.usage).toEqual({ modelCalls: 1, tokens: 5000 });
    expect(reply.text.trim().split('\n')).toHaveLength(3);
    expect(events.map((e) => e.kind)).toEqual(['thought', 'tool']);
    expect(events[1]?.text).toBe('Read items.md');
    expect(live.map((l) => l.kind).filter((kind, i, all) => kind !== all[i - 1])).toEqual(['starting', 'asked', 'reading', 'thinking', 'writing', 'asked']);
    expect(texts.length).toBeGreaterThan(10);
    expect(texts.every((t) => !t.includes('## Change'))).toBe(true);
  });

  it('should turn opencode\'s own time limits off for the provider in use', async () => {
    await ask(agent({ model: 'local/m' }));
    await ask(agent());
    const off = (name: string) => ({ [name]: { options: { headerTimeout: false, chunkTimeout: false } } });
    // The second one learns the provider from opencode's configuration and starts again with it.
    expect(lines().filter((l) => l.start).map((l) => l.config?.provider)).toEqual([off('local'), undefined, off('demo')]);
  });

  it('should go on in the same conversation and the same server, and delete it', async () => {
    const a = agent({ model: 'local/m' });
    const first = await ask(a);
    const second = await ask(a, undefined, first.session);
    await a.forget(dir, second.session as string);
    expect(second.session).toBe(first.session);
    expect(lines().filter((l) => l.start)).toHaveLength(1);
    expect(lines().at(-1)?.request).toBe(`DELETE /session/${first.session}`);
  });

  it('should report its version, or why it cannot be used', async () => {
    expect(await agent().availability()).toEqual({ available: true, reason: 'opencode 1.19.6 found', version: '1.19.6' });
    expect(await agent({ program: 'no-such-agent' }).availability()).toMatchObject({ available: false, reason: 'no-such-agent is not on the PATH of this app' });
  });

  it.each([
    ['error', 'E-AGT-002', 'The model refused the key'],
    ['quota', 'E-AGT-006', 'You exceeded your current quota'],
    ['quota-wait', 'E-AGT-006', 'You exceeded your current quota. The provider asks to wait 120 min'],
    ['hang', 'E-AGT-003', 'no sign of the model'],
    ['cut', 'E-AGT-003', 'no sign of the model'],
    ['die', 'E-AGT-002', 'opencode ended by itself'],
  ])('should end with its reason when the agent is in state "%s"', async (mode, code, detail) => {
    vi.stubEnv('FAKE_AGENT_MODE', mode);
    await expect(ask(agent({ model: 'local/m', timeoutMs: 400 }))).rejects.toMatchObject({ code, detail: expect.stringContaining(detail) });
    if (mode === 'cut') expect(texts.at(-1)?.trim().split('\n')).toHaveLength(2);
    if (mode.startsWith('quota')) expect(live.find((l) => l.kind === 'refused')?.until).toMatch(/^20/);
  });

  it('should not count time while the model writes', async () => {
    vi.stubEnv('FAKE_AGENT_DELAY_MS', '1600');
    await expect(ask(agent({ model: 'local/m', timeoutMs: 700 }))).resolves.toMatchObject({ usage: { modelCalls: 1 } });
  });

  it('should refuse a permission question instead of waiting for ever', async () => {
    vi.stubEnv('FAKE_AGENT_MODE', 'ask');
    await ask(agent({ model: 'local/m' }));
    expect(lines().find((l) => l.request?.includes('/permissions/'))?.body).toEqual({ response: 'reject' });
  });

  it('should abort the question when it is stopped', async () => {
    vi.stubEnv('FAKE_AGENT_MODE', 'hang');
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 400);
    await expect(ask(agent({ model: 'local/m' }), controller.signal)).rejects.toMatchObject({ code: 'E-AGT-005' });
    // The conversation began with this question, so it goes with it.
    expect(lines().slice(-2).map((l) => l.request?.replace(/ses_\d+/, ':id'))).toEqual(['POST /session/:id/abort', 'DELETE /session/:id']);
  });
});

describe('opencodeConfig', () => {
  it('should deny everything but reading, for our agent and for the one opencode falls back to', () => {
    // Act
    const config = JSON.parse(opencodeConfig('Orders')) as { permission: Record<string, string>; agent: Record<string, { mode: string; permission: Record<string, string> }> };
    const ours = config.agent['change-investigator'];
    // Assert
    expect(ours?.mode).toBe('primary');
    for (const permission of [config.permission, ours?.permission ?? {}]) {
      expect(Object.keys(permission)[0]).toBe('*');
      expect(Object.entries(permission).filter(([, action]) => action === 'allow').map(([name]) => name)).toEqual(['read', 'grep', 'glob', 'list']);
      expect(permission).toMatchObject({ '*': 'deny', bash: 'deny', edit: 'deny', webfetch: 'deny', task: 'deny', external_directory: 'deny' });
    }
  });
});

describe('finding and starting the program', () => {
  it('should take npm\'s .cmd starter on Windows, not the shell one beside it', () => {
    // Arrange
    const bin = path.join(dir, 'bin');
    mkdirSync(bin);
    for (const name of ['opencode', 'opencode.cmd']) {
      writeFileSync(path.join(bin, name), '');
      chmodSync(path.join(bin, name), 0o755);
    }
    // Act / Assert
    expect(findProgram('opencode', { Path: bin }, 'win32')).toBe(path.join(bin, 'opencode.cmd'));
    expect(findProgram('opencode', { PATH: bin }, 'linux')).toBe(path.join(bin, 'opencode'));
    expect(findProgram('./opencode', { PATH: bin }, 'linux')).toBeNull();
  });

  it('should start a .cmd through cmd.exe and refuse an argument that cmd.exe could read as more', () => {
    expect(launchOf('C:\\Program Files\\npm\\opencode.cmd', ['run', '--model', 'a/b'], { ComSpec: 'C:\\cmd.exe' }))
      .toEqual({ file: 'C:\\cmd.exe', args: ['/d', '/s', '/c', '""C:\\Program Files\\npm\\opencode.cmd" run --model a/b"'], verbatim: true });
    expect(() => launchOf('opencode.cmd', ['run', 'a&b'])).toThrow('E-AGT-002');
    expect(launchOf('C:\\opencode.exe', ['run'])).toEqual({ file: 'C:\\opencode.exe', args: ['run'], verbatim: false });
  });

  it('should refuse a model name with anything but a name in it', () => {
    expect(settingsSchema.safeParse({ investigation: { model: 'a/b & calc' } }).success).toBe(false);
    expect(settingsSchema.parse({ investigation: { model: 'local/deep-v3:671b' } }).investigation).toMatchObject({ program: 'opencode', model: 'local/deep-v3:671b' });
  });
});

describe('isQuota', () => {
  it('should tell quota from another refusal', () => {
    expect(['Rate limit reached for requests', 'Insufficient Balance', 'HTTP 429', 'usage limit'].every(isQuota)).toBe(true);
    expect(['Service Unavailable', 'connection refused', 'SSE read timed out'].some(isQuota)).toBe(false);
  });
});
