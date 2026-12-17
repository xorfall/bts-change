#!/usr/bin/env node
/**
 * Stands in for opencode 1.19.6 in tests, the demo and the pictures: the same commands, the same
 * JSON lines, no model. It reads the question from standard input and answers every change by a
 * fixed pattern, so each kind of suggestion shows up: sure, likely, not known, unsure.
 *
 * Environment: FAKE_AGENT_MODE  (default) answer | "prose" first reply unusable, second good |
 *              "garbage" never usable | "error" an error event | "hang" never ends
 *              FAKE_AGENT_DELAY_MS  wait before answering
 *              FAKE_AGENT_LOG  a file that gets one JSON line per start (arguments, folder, config)
 */
import { appendFileSync, readdirSync, readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const mode = process.env.FAKE_AGENT_MODE ?? '';
const valueOf = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null);

if (args[0] === '--version') {
  console.log('1.19.6');
  process.exit(0);
}
const record = (extra) => {
  if (process.env.FAKE_AGENT_LOG) appendFileSync(process.env.FAKE_AGENT_LOG, `${JSON.stringify({ args, cwd: process.cwd(), pwd: process.env.PWD, config: process.env.OPENCODE_CONFIG_CONTENT ?? null, ...extra })}\n`);
};
if (args[0] === 'session' && args[1] === 'delete') {
  record({});
  process.exit(0);
}
if (args[0] !== 'run') {
  console.error('Unknown command');
  process.exit(1);
}

const prompt = readFileSync(0, 'utf8');
const session = valueOf('--session');
const sessionID = session ?? 'ses_demo';
record({ prompt, files: Object.fromEntries(readdirSync('.').map((name) => [name, readFileSync(name, 'utf8')])) });
const emit = (type, data) => console.log(JSON.stringify({ type, timestamp: Date.now(), sessionID, ...data }));
const reply = (text) => {
  emit('step_start', { part: { type: 'step-start' } });
  emit('tool_use', { part: { type: 'tool', tool: 'read', state: { status: 'completed', input: { filePath: 'items.md' } } } });
  emit('text', { part: { type: 'text', text, time: { start: 1, end: 2 } } });
  emit('step_finish', { part: { type: 'step-finish', reason: 'stop' } });
};

const PATTERN = [
  (c) => ({ items: [c[0]], confidence: 'high', why: `The comment of ${c[0]} asks for exactly this wording.` }),
  (c) => ({ items: [c[c.length - 1]], confidence: 'medium', why: `The pull request speaks of ${c[c.length - 1]} in this section.` }),
  () => ({ items: [], confidence: 'low', why: 'Neither comment mentions this text.' }),
  (c) => ({ items: [c[0]], confidence: 'low', why: 'Only the neighbouring change points there.' }),
  (c) => ({ items: c, confidence: 'high', why: 'Both comments ask for the same correction.' }),
];
const answer = () => {
  if (mode === 'error') {
    emit('error', { error: { name: 'ProviderAuthError', data: { message: 'The model refused the key' } } });
    process.exit(1);
  }
  if (mode === 'garbage' || (mode === 'prose' && !session)) {
    reply('I looked at the files. The first change is about AI-1, I think.');
    return;
  }
  const asked = [...prompt.matchAll(/## Change (\d+)\nCandidates: (.+)/g)];
  const missing = [...(/No usable answer for: ([\d, ]+)/.exec(prompt)?.[1].matchAll(/\d+/g) ?? [])].map((m) => ({ change: Number(m[0]), items: [], confidence: 'low', why: 'Not known.' }));
  const answers = asked.length ? asked.map((m, i) => ({ change: Number(m[1]), ...PATTERN[i % PATTERN.length](m[2].split(', ')) })) : missing;
  reply(`Here is what I found.\n\n\`\`\`json\n${JSON.stringify({ answers }, null, 1)}\n\`\`\``);
};
if (mode === 'hang') setInterval(() => undefined, 1000);
else setTimeout(answer, Number(process.env.FAKE_AGENT_DELAY_MS ?? 0));
