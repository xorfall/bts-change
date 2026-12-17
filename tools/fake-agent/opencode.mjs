#!/usr/bin/env node
/**
 * Stands in for opencode 1.19.6 in tests, the demo and the pictures: the same commands, the same
 * server routes and events (as measured on the real program), no model. It answers every change
 * by a fixed pattern, so each kind of suggestion shows up: sure, likely, not known, unsure.
 *
 * Environment: FAKE_AGENT_MODE  (default) answer | "prose" first reply unusable, second good |
 *              "garbage" never usable | "error" the model's key is refused | "hang" never a word |
 *              "cut" falls silent after two answers | "quota" refused until it gives up |
 *              "quota-wait" refused, to be tried again in two hours | "ask" asks for a permission |
 *              "die" ends by itself
 *              FAKE_AGENT_QUOTA_AT, FAKE_AGENT_STATE  the questions with these numbers ("2,5",
 *              counted in the state file) are refused for quota, the others are answered
 *              FAKE_AGENT_DELAY_MS  how long one answer takes
 *              FAKE_AGENT_LOG  a file that gets one JSON line per start, question and request
 */
import { createServer } from 'node:http';
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const mode = process.env.FAKE_AGENT_MODE ?? '';
const delay = Number(process.env.FAKE_AGENT_DELAY_MS ?? 0);
const record = (line) => { if (process.env.FAKE_AGENT_LOG) appendFileSync(process.env.FAKE_AGENT_LOG, `${JSON.stringify(line)}\n`); };
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

if (args[0] === '--version') {
  console.log('1.19.6');
  process.exit(0);
}
if (args[0] !== 'serve') {
  console.error('Unknown command');
  process.exit(1);
}
const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? '{}');
record({ start: args, cwd: process.cwd(), config });

const listeners = new Map(); // folder -> responses
const aborted = new Set();
const replied = new Set();
let ids = 0;
const emit = (folder, type, properties) => { for (const res of listeners.get(folder) ?? []) res.write(`event: message\ndata: ${JSON.stringify({ id: `evt_${++ids}`, type, properties })}\n\n`); };

const PATTERN = [
  (c) => ({ items: [c[0]], confidence: 'high', why: `The comment of ${c[0]} asks for exactly this wording.` }),
  (c) => ({ items: [c[c.length - 1]], confidence: 'medium', why: `The pull request speaks of ${c[c.length - 1]} in this section.` }),
  () => ({ items: [], confidence: 'low', why: 'Neither comment mentions this text.' }),
  (c) => ({ items: [c[0]], confidence: 'low', why: 'Only the neighbouring change points there.' }),
  (c) => ({ items: c, confidence: 'high', why: 'Both comments ask for the same correction.' }),
];
const THOUGHT = 'The comments speak of inputs and outputs. The commit names one of them, and the new sentence says how an input is identified, which is what the reviewer asked for.';

const quotaNow = () => {
  const file = process.env.FAKE_AGENT_STATE;
  if (!file) return mode === 'quota';
  const count = (existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0) + 1;
  writeFileSync(file, String(count));
  return (process.env.FAKE_AGENT_QUOTA_AT ?? '').split(',').includes(String(count));
};

const answer = async (folder, sessionID, prompt) => {
  const messageID = `msg_${++ids}`;
  const part = (data) => emit(folder, 'message.part.updated', { sessionID, part: { messageID, sessionID, ...data } });
  const status = (value) => emit(folder, 'session.status', { sessionID, status: value });
  /** Writes a thought or a text word by word; false when the question was aborted. */
  const write = async (type, text, ms) => {
    const id = `prt_${++ids}`;
    part({ id, type, text: '', time: { start: 1 } });
    const words = text.match(/\S+\s*/g) ?? [];
    for (const word of words) {
      if (aborted.has(sessionID)) return false;
      emit(folder, 'message.part.delta', { sessionID, messageID, partID: id, field: 'text', delta: word });
      if (ms) await sleep(ms / words.length);
    }
    part({ id, type, text, time: { start: 1, end: 2 } });
    return true;
  };
  const refuse = (next) => status({ type: 'retry', attempt: 1, message: 'You exceeded your current quota', next });

  status({ type: 'busy' });
  if (mode === 'die') process.exit(3);
  if (mode === 'hang') return;
  if (mode === 'quota-wait') {
    refuse(Date.now() + 7_200_000);
    return;
  }
  if (mode === 'ask' && !replied.has(sessionID)) {
    emit(folder, 'permission.asked', { id: 'per_1', sessionID, permission: 'doom_loop', patterns: ['read'] });
    while (!replied.has(sessionID)) await sleep(10);
  }
  if (mode === 'error' || quotaNow()) {
    const quota = mode !== 'error';
    if (quota) refuse(Date.now() + 2000);
    if (quota) await sleep(50);
    emit(folder, 'session.error', { sessionID, error: quota ? { name: 'APIError', data: { message: 'You exceeded your current quota', statusCode: 429, isRetryable: true } } : { name: 'ProviderAuthError', data: { message: 'The model refused the key' } } });
    status({ type: 'idle' });
    return;
  }
  await sleep(delay / 4);
  part({ id: `prt_${++ids}`, type: 'step-start' });
  if (!await write('reasoning', THOUGHT, delay / 2)) return;
  part({ id: `prt_${++ids}`, type: 'tool', tool: 'read', callID: 'call_1', state: { status: 'completed', input: { filePath: `${folder}/items.md` }, output: '' } });
  const asked = [...prompt.matchAll(/## Change (\d+)\nCandidates: (.+)/g)].map((m) => ({ change: Number(m[1]), candidates: m[2].split(', ') }));
  const missing = [...(/No usable answer for: ([\d, ]+)/.exec(prompt)?.[1].matchAll(/\d+/g) ?? [])].map((m) => ({ change: Number(m[0]), candidates: [] }));
  const first = !prompt.startsWith('Your reply');
  if (mode === 'garbage' || (mode === 'prose' && first)) await write('text', 'I looked at the files. The first change is about AI-1, I think.', 0);
  else {
    const lines = (asked.length ? asked : missing).map(({ change, candidates }, i) => JSON.stringify({ change, ...(candidates.length ? PATTERN[i % PATTERN.length](candidates) : { items: [], confidence: 'low', why: 'Not known.' }) }));
    if (!await write('text', `${(mode === 'cut' ? lines.slice(0, 2) : lines).join('\n')}\n`, delay / 2)) return;
    if (mode === 'cut') return;
  }
  part({ id: `prt_${++ids}`, type: 'step-finish', reason: 'stop', tokens: { input: 4200, output: 800, reasoning: 0, cache: { read: 0, write: 0 } } });
  status({ type: 'idle' });
};

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://fake.invalid');
  const folder = url.searchParams.get('directory') ?? process.cwd();
  let body = '';
  for await (const chunk of req) body += chunk;
  const send = (code, value) => res.writeHead(code, { 'content-type': 'application/json' }).end(value === undefined ? '' : JSON.stringify(value));
  const expected = `Basic ${Buffer.from(`${process.env.OPENCODE_SERVER_USERNAME ?? 'opencode'}:${process.env.OPENCODE_SERVER_PASSWORD}`).toString('base64')}`;
  if (req.headers.authorization !== expected) return send(401);
  const [, root, id, act, permission] = url.pathname.split('/');
  if (root !== 'event') record({ request: `${req.method} ${url.pathname}`, folder, body: body ? JSON.parse(body) : null, files: act === 'prompt_async' && existsSync(folder) ? Object.fromEntries(readdirSync(folder).map((name) => [name, readFileSync(`${folder}/${name}`, 'utf8')])) : undefined });
  if (root === 'config') return send(200, { model: 'demo/demo-model', ...config });
  if (root === 'event') {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`event: message\ndata: ${JSON.stringify({ id: 'evt_0', type: 'server.connected', properties: {} })}\n\n`);
    listeners.set(folder, [...(listeners.get(folder) ?? []), res]);
    req.on('close', () => listeners.set(folder, (listeners.get(folder) ?? []).filter((r) => r !== res)));
    return undefined;
  }
  if (root !== 'session') return send(404, { message: 'no such route' });
  if (!id) return send(200, { id: `ses_${++ids}`, directory: folder });
  if (act === 'abort') { aborted.add(id); return send(200, true); }
  if (act === 'permissions') { if (permission) replied.add(id); return send(200, true); }
  if (act === 'prompt_async') {
    const { parts } = JSON.parse(body);
    const messageID = `msg_${++ids}`;
    send(204);
    emit(folder, 'message.updated', { sessionID: id, info: { id: messageID, role: 'user' } });
    emit(folder, 'message.part.updated', { sessionID: id, part: { id: `prt_${++ids}`, messageID, sessionID: id, type: 'text', text: parts[0].text } });
    void answer(folder, id, parts[0].text);
    return undefined;
  }
  if (req.method === 'DELETE') return send(200, true);
  return send(404, { message: 'no such route' });
});
server.listen(0, '127.0.0.1', () => console.log(`opencode server listening on http://127.0.0.1:${server.address().port}`));
