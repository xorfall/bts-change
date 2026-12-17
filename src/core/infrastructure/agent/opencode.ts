/**
 * The investigation agent: opencode (https://opencode.ai), run as a local server without a window.
 *
 * Measured on opencode 1.19.6 (the program itself, and its source at tag v1.19.6):
 *   opencode serve --hostname 127.0.0.1 --port 0 --no-mdns
 *     prints "opencode server listening on http://127.0.0.1:<port>"; every request needs Basic
 *     sign-in as "opencode" with OPENCODE_SERVER_PASSWORD, a new random one per start here.
 *   Requests, all with ?directory=<folder> (the folder the agent works in):
 *     GET    /config                      the merged configuration (its "model" is the default)
 *     GET    /event                       server-sent events of that folder, see `Watcher`
 *     POST   /session {title}             a conversation {id}
 *     POST   /session/:id/prompt_async {agent, model?, parts:[{type:"text",text}]}   204 at once
 *     POST   /session/:id/abort           DELETE /session/:id
 *     POST   /session/:id/permissions/:permissionID {response:"reject"}
 *   `opencode run` was used before: it tells a thought or a text only when it is complete, and
 *   nothing at all while the model is silent or the provider refuses.
 *
 * Waiting: opencode aborts a request whose answer has not BEGUN after five minutes, and one that
 * pauses for five (provider options headerTimeout, chunkTimeout), and tries again up to five
 * times. A slow local model then never gets to answer. Both are turned off for the provider in
 * use; our own limit counts only time without any sign of life.
 *
 * What the agent may do is given twice, through OPENCODE_CONFIG_CONTENT (merged last over the
 * user's own configuration): as the permissions of our own agent and as the general ones, which
 * opencode's default agent would have. It may read and search files in its folder; commands,
 * edits, the web, sub-agents, skills, MCP tools and other folders are denied. The user's
 * providers, model and sign-in stay as they are.
 *
 * On Windows npm installs a `.cmd` starter, which only cmd.exe can run: it gets fixed arguments.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EngineAvailability, Investigator, InvestigatorReply, InvestigatorUsage, LiveState } from '../../application/ports.ts';
import type { Settings } from '../../application/settings.ts';
import { AppError } from '../../errors.ts';
import { getLogger } from '../../observability/log.ts';

const log = getLogger('agent');

const AGENT = 'change-investigator';
const SHORT_COMMAND_MS = 60_000;
const START_MS = 90_000;
const REQUEST_MS = 60_000;
const EXCERPT_CHARS = 600;
const STEP_CHARS = 300;
/** Model calls for one question; after that opencode asks the model to answer with what it has. */
const MAX_STEPS = 60;
/** When the provider asks for a longer wait than this, the question ends instead. */
const LONGEST_WAIT_MS = 90_000;
const QUOTA = /\b(402|429)\b|quota|rate.?limit|too many requests|usage.?limit|limit (reached|exceeded)|resource.?exhausted|insufficient.{0,20}(balance|credit|fund)|credit balance/i;
const WINDOWS_EXTENSIONS = ['.exe', '.cmd', '.bat'] as const;
const SAFE_ARGUMENT = /^[\w@.:/-]+$/;

/** Every tool by name: a user's own "bash": "allow" stands after "*" and would win over it. */
const DENIED = ['bash', 'edit', 'webfetch', 'websearch', 'task', 'skill', 'lsp', 'todowrite', 'question', 'external_directory'] as const;
const PERMISSION = {
  '*': 'deny',
  read: 'allow', grep: 'allow', glob: 'allow', list: 'allow',
  ...Object.fromEntries(DENIED.map((name) => [name, 'deny'])),
};

/** `provider`: the one whose time limits are turned off, when it is known. */
export const opencodeConfig = (instructions: string, provider: string | null = null): string => JSON.stringify({
  permission: PERMISSION,
  share: 'disabled',
  ...(provider ? { provider: { [provider]: { options: { headerTimeout: false, chunkTimeout: false } } } } : {}),
  agent: { [AGENT]: { mode: 'primary', description: 'Finds which review item a change answers', prompt: instructions, steps: MAX_STEPS, permission: PERMISSION } },
});

// ------------------------------------------------------------------ finding and starting it

const isFile = (file: string): boolean => {
  try {
    accessSync(file, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false; // Not there, or not ours to run: the next place is tried.
  }
};

/** The program's absolute path, or null. On Windows npm's extensionless shell starter is skipped. */
export const findProgram = (program: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | null => {
  const windows = platform === 'win32';
  const names = windows && !WINDOWS_EXTENSIONS.some((e) => program.toLowerCase().endsWith(e)) ? WINDOWS_EXTENSIONS.map((e) => `${program}${e}`) : [program];
  if (path.isAbsolute(program)) return names.find(isFile) ?? null;
  if (/[\\/]/.test(program)) return null;
  const searchPath = Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '';
  for (const folder of searchPath.split(path.delimiter).filter((f) => path.isAbsolute(f))) {
    for (const name of names) if (isFile(path.join(folder, name))) return path.join(folder, name);
  }
  return null;
};

export interface Launch {
  readonly file: string;
  readonly args: readonly string[];
  readonly verbatim: boolean;
}

/** How to start `program` with `args`: straight, or through cmd.exe for a `.cmd` starter. */
export const launchOf = (program: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env): Launch => {
  if (!/\.(cmd|bat)$/i.test(program)) return { file: program, args, verbatim: false };
  const unsafe = /["%\r\n]/.test(program) ? program : args.find((a) => !SAFE_ARGUMENT.test(a));
  if (unsafe !== undefined) throw new AppError('E-AGT-002', `cannot be passed to cmd.exe: ${unsafe}`);
  return { file: env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', `""${program}" ${args.join(' ')}"`], verbatim: true };
};

const stopTree = (child: ChildProcess): void => {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    // opencode's own children hang below the starter: the whole tree goes.
    spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore' })
      .on('error', (error) => log.warn('opencode.kill_failed', 'taskkill could not be started', { pid: child.pid, detail: error.message }));
  } else {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch (error) {
      log.warn('opencode.kill_failed', 'The agent could not be stopped', { pid: child.pid, detail: (error as Error).message });
    }
  }
};

const excerpt = (text: string): string => {
  // Without terminal colours.
  const clean = text.replace(/\u001b\[[0-9;]*m/g, '').trim();
  return clean.length > EXCERPT_CHARS ? `…${clean.slice(-EXCERPT_CHARS)}` : clean;
};

// ------------------------------------------------------------------ its events

const record = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' ? (value as Record<string, unknown>) : {});
const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');
const oneLine = (text: string, max = STEP_CHARS): string => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
};
const numberOf = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

export const isQuota = (text: string): boolean => QUOTA.test(text);

/** What a tool did, in words. Paths are cut to the file's name: the folder is ours. */
const toolWords = (part: Record<string, unknown>): string => {
  const tool = String(part.tool);
  const state = record(part.state);
  const input = record(state.input);
  const file = typeof input.filePath === 'string' ? input.filePath.split(/[\\/]/).pop() : null;
  const words = tool === 'read' ? `Read ${file ?? 'a file'}${numberOf(input.offset) > 1 ? ` from line ${numberOf(input.offset)}` : ''}`
    : tool === 'grep' ? `Searched for "${oneLine(String(input.pattern ?? ''), 80)}"`
      : tool === 'glob' || tool === 'list' ? 'Listed the files' : `Tried the tool "${tool}"`;
  return state.status === 'error' ? `${words}: refused or failed` : words;
};

type Listener = Pick<Parameters<Investigator['ask']>[0], 'onEvent' | 'onLive' | 'onText'>;

/**
 * Follows one question through the server's events:
 *   session.status {status:{type:"busy"|"idle"|"retry", attempt, message, next}}
 *   message.part.updated {part:{id, type:"reasoning"|"text"|"tool"|"step-start"|"step-finish", ...}}
 *   message.part.delta {partID, field:"text", delta}      the words as the model writes them
 *   session.error {error:{name, data:{message, statusCode}}}, permission.asked {id}
 */
export class Watcher {
  readonly errors: string[] = [];
  readonly tools: Record<string, number> = {};
  readonly refusals: string[] = [];
  quota = false;
  private readonly session: string;
  private readonly listener: Listener;
  /** Parts by id, as far as they are written. */
  private readonly parts = new Map<string, { readonly type: string; text: string }>();
  private readonly told = new Set<string>();
  /** Messages the user's side sent: their texts come back as parts too. */
  private readonly questions = new Set<string>();
  private steps = 0;
  private tokens: number | null = null;

  constructor(session: string, listener: Listener) {
    this.session = session;
    this.listener = listener;
  }

  get usage(): InvestigatorUsage {
    return { modelCalls: this.steps, tokens: this.tokens };
  }

  /** Everything the model wrote as its answer. */
  get text(): string {
    return [...this.parts.values()].filter((p) => p.type === 'text').map((p) => p.text).join('\n');
  }

  private live(state: LiveState): void {
    this.listener.onLive(state);
  }

  /** Takes one event. Returns what it means for waiting: a sign of life, the end, a provider
   * that asks for a wait until `until`, a question that must be refused, or nothing. */
  take(event: { readonly type: string; readonly properties: Record<string, unknown> }): { readonly kind: 'alive' | 'idle' } | { readonly kind: 'wait'; readonly until: number; readonly message: string } | { readonly kind: 'permission'; readonly id: string } | null {
    const p = event.properties;
    if (p.sessionID !== this.session) return null;
    if (event.type === 'session.status') return this.status(record(p.status));
    if (event.type === 'message.part.delta') return this.delta(textOf(p.partID), textOf(p.field), textOf(p.delta));
    if (event.type === 'message.part.updated') return this.part(record(p.part));
    if (event.type === 'message.updated') {
      const info = record(p.info);
      if (info.role === 'user') this.questions.add(textOf(info.id));
      return null;
    }
    if (event.type === 'permission.asked') return { kind: 'permission', id: textOf(p.id) };
    if (event.type === 'session.error') {
      const error = record(p.error);
      const data = record(error.data);
      const message = textOf(data.message) || String(error.name ?? 'unknown error');
      this.errors.push(message);
      this.quota ||= [402, 429].includes(numberOf(data.statusCode)) || isQuota(message);
      return { kind: 'alive' };
    }
    return null;
  }

  private status(status: Record<string, unknown>): ReturnType<Watcher['take']> {
    if (status.type === 'idle') return { kind: 'idle' };
    if (status.type !== 'retry') return null;
    const message = oneLine(textOf(status.message)) || 'no reason given';
    const until = numberOf(status.next);
    this.quota = isQuota(message);
    this.refusals.push(message);
    this.listener.onEvent({ kind: 'refused', text: `The model's provider refused${this.quota ? ' for its quota or rate limit' : ''}: ${message}`, detail: null });
    this.live({ kind: 'refused', text: message, until: new Date(until).toISOString(), attempt: numberOf(status.attempt) });
    return { kind: 'wait', until, message };
  }

  private delta(id: string, field: string, delta: string): ReturnType<Watcher['take']> {
    const part = this.parts.get(id);
    if (!part || field !== 'text') return { kind: 'alive' };
    part.text += delta;
    this.live({ kind: part.type === 'reasoning' ? 'thinking' : 'writing', text: part.text, until: null, attempt: 0 });
    if (part.type === 'text') this.listener.onText(this.text);
    return { kind: 'alive' };
  }

  private part(part: Record<string, unknown>): ReturnType<Watcher['take']> {
    const id = textOf(part.id);
    const type = textOf(part.type);
    if (this.questions.has(textOf(part.messageID))) return null;
    if (type === 'step-start') {
      this.live({ kind: 'reading', text: '', until: null, attempt: 0 });
    } else if (type === 'reasoning' || type === 'text') {
      const text = textOf(part.text);
      this.parts.set(id, { type, text: text || (this.parts.get(id)?.text ?? '') });
      if (type === 'text' && text) this.listener.onText(this.text);
      if (type === 'reasoning' && record(part.time).end && text.trim() && !this.told.has(id)) {
        this.told.add(id);
        this.listener.onEvent({ kind: 'thought', text: oneLine(text), detail: text });
      }
    } else if (type === 'tool') {
      const status = record(part.state).status;
      if ((status === 'completed' || status === 'error') && !this.told.has(id)) {
        this.told.add(id);
        const name = `${textOf(part.tool)}${status === 'error' ? ' (refused or failed)' : ''}`;
        this.tools[name] = (this.tools[name] ?? 0) + 1;
        this.listener.onEvent({ kind: 'tool', text: toolWords(part), detail: null });
      }
    } else if (type === 'step-finish') {
      this.steps++;
      const tokens = record(part.tokens);
      const cache = record(tokens.cache);
      const sum = [tokens.input, tokens.output, tokens.reasoning, cache.read, cache.write].reduce((a: number, b) => a + numberOf(b), 0);
      if (sum) this.tokens = (this.tokens ?? 0) + sum;
      this.live({ kind: 'asked', text: '', until: null, attempt: 0 });
    }
    return { kind: 'alive' };
  }
}

// ------------------------------------------------------------------ the server

interface Server {
  readonly child: ChildProcess;
  readonly url: string;
  readonly password: string;
  readonly tail: () => string;
}

const reasonOf = (error: unknown): string => (error instanceof Error ? `${error.message}${error.cause instanceof Error ? `: ${error.cause.message}` : ''}` : String(error));

export class OpencodeInvestigator implements Investigator {
  private readonly settings: Settings['investigation'];
  private server: Promise<Server> | null = null;
  /** The program itself, so that closing the app can end it at once. */
  private child: ChildProcess | null = null;

  constructor(settings: Settings['investigation']) {
    this.settings = settings;
  }

  private program(): string {
    const found = findProgram(this.settings.program);
    if (!found) throw new AppError('E-AGT-001', `${this.settings.program} is ${path.isAbsolute(this.settings.program) ? 'not a program' : 'not on the PATH of this app'}`);
    return found;
  }

  private spawn(args: readonly string[], env: NodeJS.ProcessEnv): ChildProcess {
    const launch = launchOf(this.program(), args);
    // Not in a document's folder: Windows cannot delete the folder a program runs in.
    const cwd = os.tmpdir();
    return spawn(launch.file, [...launch.args], {
      shell: false, windowsHide: true, windowsVerbatimArguments: launch.verbatim, detached: process.platform !== 'win32', cwd,
      env: { ...process.env, PWD: cwd, OPENCODE_DISABLE_AUTOUPDATE: 'true', OPENCODE_DISABLE_PROJECT_CONFIG: 'true', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }

  async availability(): Promise<EngineAvailability> {
    try {
      const child = this.spawn(['--version'], {});
      const output = await new Promise<string>((resolve, reject) => {
        let text = '';
        const timer = setTimeout(() => {
          stopTree(child);
          reject(new Error(`no answer to --version within ${SHORT_COMMAND_MS / 1000} s`));
        }, SHORT_COMMAND_MS);
        for (const stream of [child.stdout, child.stderr]) stream?.on('data', (chunk: Buffer) => { text += chunk.toString('utf8'); });
        child.on('error', (error) => { clearTimeout(timer); reject(error); });
        child.on('close', () => { clearTimeout(timer); resolve(text); });
      });
      const version = /\d+\.\d+\.\d+\S*/.exec(output)?.[0] ?? null;
      return version ? { available: true, reason: `opencode ${version} found`, version } : { available: false, reason: `opencode did not tell its version: ${excerpt(output) || 'no output'}`, version: null };
    } catch (error) {
      const detail = error instanceof AppError ? error.detail : reasonOf(error);
      log.info('opencode.unavailable', 'opencode cannot be used', { detail });
      return { available: false, reason: detail, version: null };
    }
  }

  private async start(instructions: string, provider: string | null): Promise<Server> {
    return log.span('opencode.start', { provider }, async (sp) => {
      const password = randomBytes(24).toString('hex');
      const child = this.spawn(['serve', '--hostname', '127.0.0.1', '--port', '0', '--no-mdns'], {
        OPENCODE_SERVER_PASSWORD: password, OPENCODE_SERVER_USERNAME: 'opencode', OPENCODE_PRINT_LOGS: '1', OPENCODE_LOG_LEVEL: 'ERROR',
        OPENCODE_CONFIG_CONTENT: opencodeConfig(instructions, provider),
      });
      this.child = child;
      let errors = '';
      child.stderr?.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        errors = (errors + text).slice(-4 * EXCERPT_CHARS);
        log.debug('opencode.log', excerpt(text));
      });
      const url = await new Promise<string>((resolve, reject) => {
        let output = '';
        const fail = (why: string): void => {
          clearTimeout(timer);
          stopTree(child);
          reject(new AppError('E-AGT-002', `opencode did not start: ${why}${errors.trim() ? `. ${excerpt(errors)}` : ''}`));
        };
        const timer = setTimeout(() => fail(`no address within ${START_MS / 1000} s`), START_MS);
        child.stdout?.on('data', (chunk: Buffer) => {
          output += chunk.toString('utf8');
          const address = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1];
          if (!address) return;
          clearTimeout(timer);
          resolve(address);
        });
        child.on('error', (error) => fail(error.message));
        child.on('close', (code) => fail(`it ended with exit code ${code ?? 'none'}${output.trim() ? `: ${excerpt(output)}` : ''}`));
      });
      sp.note({ pid: child.pid });
      return { child, url, password, tail: () => excerpt(errors) };
    });
  }

  /** The running server, started on first use. Its provider's time limits are off: when the
   * model comes from opencode's own configuration, that is asked first and it starts again. */
  private ready(instructions: string, folder: string): Promise<Server> {
    this.server ??= (async () => {
      const named = this.settings.model.split('/')[0] || null;
      const first = await this.start(instructions, named);
      if (named) return first;
      const model = textOf(record(await this.request(first, 'GET', '/config', folder)).model);
      const provider = model.includes('/') ? model.split('/')[0] ?? null : null;
      log.info('opencode.model', 'The model comes from opencode', { model: model || 'not named' });
      if (!provider) return first;
      stopTree(first.child);
      return this.start(instructions, provider);
    })();
    // A failed start is tried again by the next question.
    this.server.catch(() => { this.server = null; });
    return this.server;
  }

  private address(server: Server, route: string, folder: string): { readonly url: string; readonly headers: Record<string, string> } {
    return {
      url: `${server.url}${route}?directory=${encodeURIComponent(folder)}`,
      headers: { authorization: `Basic ${Buffer.from(`opencode:${server.password}`).toString('base64')}`, 'content-type': 'application/json' },
    };
  }

  private async request(server: Server, method: string, route: string, folder: string, body?: unknown): Promise<unknown> {
    const { url, headers } = this.address(server, route, folder);
    let response: Response;
    let text: string;
    try {
      response = await fetch(url, { method, headers, signal: AbortSignal.timeout(REQUEST_MS), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      text = await response.text();
    } catch (error) {
      throw new AppError('E-AGT-002', `opencode's server did not answer ${method} ${route.replace(/ses_\w+/, ':id')} (${reasonOf(error)}). ${server.tail()}`.trim(), {}, { cause: error });
    }
    if (!response.ok) throw new AppError('E-AGT-002', `opencode answered ${response.status} to ${method} ${route.replace(/ses_\w+/, ':id')}: ${excerpt(text)}`);
    try {
      return text ? JSON.parse(text) : null;
    } catch (error) {
      throw new AppError('E-AGT-002', `opencode's answer to ${method} ${route.replace(/ses_\w+/, ':id')} is not JSON: ${excerpt(text)}`, {}, { cause: error });
    }
  }

  async ask(request: Parameters<Investigator['ask']>[0]): Promise<InvestigatorReply> {
    const { folder, instructions, prompt, signal } = request;
    return log.span('opencode.ask', { promptChars: prompt.length, model: this.settings.model || 'default', continued: request.session !== null }, async (sp) => {
      if (signal.aborted) throw new AppError('E-AGT-005');
      request.onLive({ kind: 'starting', text: '', until: null, attempt: 0 });
      const server = await this.ready(instructions, folder);
      const closing = new AbortController();
      const events = this.address(server, '/event', folder);
      let stream: Response;
      try {
        stream = await fetch(events.url, { headers: events.headers, signal: closing.signal });
      } catch (error) {
        throw new AppError('E-AGT-002', `opencode's events could not be read (${reasonOf(error)})`, {}, { cause: error });
      }
      if (!stream.ok || !stream.body) throw new AppError('E-AGT-002', `opencode answered ${stream.status} to GET /event`);
      const session = request.session ?? textOf(record(await this.request(server, 'POST', '/session', folder, { title: 'change-investigation' })).id);
      const watcher = new Watcher(session, request);
      const slash = this.settings.model.indexOf('/');
      const model = slash > 0 ? { model: { providerID: this.settings.model.slice(0, slash), modelID: this.settings.model.slice(slash + 1) } } : {};
      try {
        const ended = this.follow(stream.body, server, watcher, signal, (id) => this.request(server, 'POST', `/session/${session}/permissions/${id}`, folder, { response: 'reject' }));
        // Whatever ends first; the other one's failure is not left unhandled.
        ended.catch(() => undefined);
        await this.request(server, 'POST', `/session/${session}/prompt_async`, folder, { agent: AGENT, ...model, parts: [{ type: 'text', text: prompt }] });
        request.onLive({ kind: 'asked', text: '', until: null, attempt: 0 });
        await ended;
        if (watcher.errors.length) throw new AppError(watcher.quota ? 'E-AGT-006' : 'E-AGT-002', watcher.errors.join(' · '));
      } catch (error) {
        if (server.child.exitCode === null) {
          await this.request(server, 'POST', `/session/${session}/abort`, folder).catch((late: unknown) => log.warn('opencode.abort_failed', 'The question could not be aborted', { detail: reasonOf(late) }));
          // The caller never learns of a conversation that began with this question.
          if (!request.session) await this.forget(folder, session);
        }
        throw error;
      } finally {
        closing.abort();
        sp.note({ ...watcher.usage, tools: watcher.tools, errors: watcher.errors, refusals: watcher.refusals.slice(-5), answerChars: watcher.text.length });
      }
      return { text: watcher.text, session, usage: watcher.usage };
    });
  }

  /** Reads events until the question is answered; throws when it is stopped, silent for too
   * long, refused with a long wait, or when the server ends. */
  private follow(body: ReadableStream<Uint8Array>, server: Server, watcher: Watcher, signal: AbortSignal, refuse: (permission: string) => Promise<unknown>): Promise<void> {
    return new Promise((resolve, reject) => {
      const reader = body.getReader();
      let silence: ReturnType<typeof setTimeout> | undefined;
      const done = (error?: AppError): void => {
        clearTimeout(silence);
        signal.removeEventListener('abort', onAbort);
        server.child.off('close', onClose);
        reader.cancel().catch(() => undefined); // already closed
        if (error) reject(error);
        else resolve();
      };
      const listen = (extraMs = 0): void => {
        clearTimeout(silence);
        silence = setTimeout(() => done(new AppError('E-AGT-003', `no sign of the model for ${Math.round(this.settings.timeoutMs / 60_000)} min`)), this.settings.timeoutMs + extraMs);
      };
      const onAbort = (): void => done(new AppError('E-AGT-005'));
      const onClose = (): void => {
        this.server = null;
        done(new AppError('E-AGT-002', `opencode ended by itself. ${server.tail()}`.trim()));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      server.child.on('close', onClose);
      listen();
      const take = (line: string): boolean => {
        const meaning = watcher.take(JSON.parse(line) as Parameters<Watcher['take']>[0]);
        if (!meaning) return false;
        if (meaning.kind === 'idle') {
          done();
          return true;
        }
        if (meaning.kind === 'permission') void refuse(meaning.id).catch((error: unknown) => log.warn('opencode.permission', 'A permission question could not be refused', { detail: reasonOf(error) }));
        const wait = meaning.kind === 'wait' ? meaning.until - Date.now() : 0;
        if (meaning.kind === 'wait' && wait > LONGEST_WAIT_MS) {
          done(new AppError(watcher.quota ? 'E-AGT-006' : 'E-AGT-002', `${meaning.message}. The provider asks to wait ${Math.ceil(wait / 60_000)} min`));
          return true;
        }
        listen(Math.max(0, wait));
        return false;
      };
      void (async () => {
        const decoder = new TextDecoder();
        let rest = '';
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          const blocks = (rest + decoder.decode(chunk.value, { stream: true })).split(/\r?\n\r?\n/);
          rest = blocks.pop() ?? '';
          for (const block of blocks) {
            const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join('\n');
            if (data && take(data)) return;
          }
        }
        done(new AppError('E-AGT-002', "opencode's events ended before the answer"));
      })().catch((error: unknown) => done(new AppError('E-AGT-002', `opencode's events broke off (${reasonOf(error)})`)));
    });
  }

  async forget(folder: string, session: string): Promise<void> {
    if (!this.server) return;
    try {
      await this.request(await this.server, 'DELETE', `/session/${session}`, folder);
    } catch (error) {
      log.warn('opencode.session_left', "The agent's conversation could not be deleted; opencode still lists it", { session, detail: reasonOf(error) });
    }
  }

  close(): void {
    if (this.child) stopTree(this.child);
    this.child = null;
    this.server = null;
  }
}
