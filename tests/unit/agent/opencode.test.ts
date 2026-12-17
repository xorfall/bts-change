/** The opencode adapter against a stand-in that speaks opencode 1.19.6's command line. */

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InvestigatorEvent } from '../../../src/core/application/ports.ts';
import { defaultSettings, settingsSchema } from '../../../src/core/application/settings.ts';
import { EventReader, findProgram, launchOf, opencodeConfig, OpencodeInvestigator } from '../../../src/core/infrastructure/agent/opencode.ts';

const FAKE = fileURLToPath(new URL('../../../tools/fake-agent/opencode.mjs', import.meta.url));
const onWindows = process.platform === 'win32';
let dir: string;
let logFile: string;

const agent = (extra: object = {}): OpencodeInvestigator => new OpencodeInvestigator({ ...defaultSettings().investigation, program: FAKE, ...extra });
let events: InvestigatorEvent[] = [];
const ask = (a: OpencodeInvestigator, signal = new AbortController().signal, session: string | null = null) =>
  a.ask({ folder: dir, instructions: 'Orders', prompt: '## Change 3\nCandidates: AI-1, AI-2\n', session, signal, onEvent: (e) => events.push(e) });
const starts = (): { args: string[]; cwd: string; pwd: string; config: string | null; prompt?: string }[] => readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as never);

beforeEach(() => {
  events = [];
  dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'bts-agent-')));
  logFile = path.join(os.tmpdir(), `${path.basename(dir)}.log`);
  vi.stubEnv('FAKE_AGENT_LOG', logFile);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
  rmSync(logFile, { force: true });
});

describe.skipIf(onWindows)('OpencodeInvestigator', () => {
  it('should ask in the folder, through standard input, with our own agent', async () => {
    // Act
    const reply = await ask(agent({ model: 'local/deep-model' }));
    // Assert
    const [start] = starts();
    expect(start?.args).toEqual(['run', '--format', 'json', '--thinking', '--agent', 'change-investigator', '--title', 'change-investigation', '--model', 'local/deep-model']);
    expect([start?.cwd, start?.pwd]).toEqual([dir, dir]);
    expect(start?.prompt).toContain('## Change 3');
    expect(reply.session).toBe('ses_demo');
    expect(reply.text).toContain('"answers"');
    expect(reply.usage).toEqual({ modelCalls: 1, tokens: 5000 });
    expect(events.map((e) => [e.kind, e.text])).toEqual([
      ['model', 'Waiting for the model (demo-model)'], ['thought', 'The comments speak of inputs and outputs; the commit names one of them.'], ['tool', 'Read items.md'],
    ]);
  });

  it('should report its version, or why it cannot be used', async () => {
    expect(await agent().availability()).toEqual({ available: true, reason: 'opencode 1.19.6 found', version: '1.19.6' });
    expect(await agent({ program: 'no-such-agent' }).availability()).toMatchObject({ available: false, reason: 'no-such-agent is not on the PATH of this app' });
  });

  it('should fail with the agent\'s own words when the model fails', async () => {
    vi.stubEnv('FAKE_AGENT_MODE', 'error');
    await expect(ask(agent())).rejects.toMatchObject({ code: 'E-AGT-002', detail: 'The model refused the key' });
  });

  it('should tell a quota refusal apart and show each refusal as it happens', async () => {
    vi.stubEnv('FAKE_AGENT_MODE', 'quota');
    await expect(ask(agent())).rejects.toMatchObject({ code: 'E-AGT-006', detail: 'You exceeded your current quota' });
    expect(events.filter((e) => e.kind === 'refused')).toHaveLength(2);
    expect(events[1]?.text).toContain('You exceeded your current quota (429)');
  });

  it('should not wait in silence when the provider asks for a long wait', async () => {
    vi.stubEnv('FAKE_AGENT_MODE', 'quota-wait');
    await expect(ask(new OpencodeInvestigator({ ...defaultSettings().investigation, program: FAKE }, 300))).rejects.toMatchObject({ code: 'E-AGT-006' });
  });

  it('should end the process when it is stopped or takes too long', async () => {
    // Arrange
    vi.stubEnv('FAKE_AGENT_MODE', 'hang');
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    // Act / Assert
    await expect(ask(agent(), controller.signal)).rejects.toMatchObject({ code: 'E-AGT-005' });
    await expect(ask(agent({ timeoutMs: 300 }))).rejects.toMatchObject({ code: 'E-AGT-003' });
  });

  it('should delete the conversation', async () => {
    await agent().forget(dir, 'ses_demo');
    expect(starts()[0]?.args).toEqual(['session', 'delete', 'ses_demo']);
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

describe('EventReader', () => {
  it('should read texts, tools and errors and skip other lines', () => {
    // Arrange
    const seen: string[] = [];
    const reader = new EventReader((e) => seen.push(`${e.kind}: ${e.text}`));
    // Act
    for (const line of ['! agent "x" not found', '{broken', '{"type":"text","sessionID":"ses_1","part":{"text":"A"}}', '{"type":"tool_use","sessionID":"ses_1","part":{"tool":"bash","state":{"status":"error"}}}',
      '{"type":"tool_use","part":{"tool":"read","state":{"status":"completed","input":{"filePath":"C:\\\\data\\\\scratch\\\\x\\\\document.md","offset":2001}}}}', '{"type":"error","sessionID":"ses_1","error":{"name":"X"}}']) reader.output(line);
    // Assert
    expect([reader.texts, reader.session, reader.errors, reader.quota]).toEqual([['A'], 'ses_1', ['X'], false]);
    expect(seen).toEqual(['tool: Tried the tool "bash": refused or failed', 'tool: Read document.md from line 2001']);
  });

  it('should tell quota from another refusal in the log', () => {
    const reader = new EventReader();
    const line = (error: string): string => `timestamp=x level=ERROR run=1 message="stream error" providerID=p modelID=m small=false error.error=${error}`;
    expect(reader.logged(line('"AI_APICallError: Rate limit reached for requests"'))).toBe('quota');
    expect(reader.logged(line('"AI_APICallError: Insufficient Balance"'))).toBe('quota');
    expect(reader.logged(line('"AI_APICallError: Service Unavailable"'))).toBeNull();
    expect(reader.logged('timestamp=x level=INFO message=stream modelID=m small=true')).toBeNull();
    expect(reader.logged('timestamp=x level=INFO message=stream modelID=m small=false')).toBe('asking');
  });
});
