/**
 * The investigation agent: opencode (https://opencode.ai), run without a window.
 *
 * Measured on opencode 1.19.6 (its source at tag v1.19.6, packages/opencode/src/cli/cmd/run.ts):
 *   opencode run --format json --agent <name> --title <t> [--model p/m] [--session id]
 *     - the message is read from standard input when that is not a terminal;
 *     - works in $PWD when set, else in the process's folder: both are set here;
 *     - prints one JSON object per line: {"type", "timestamp", "sessionID", ...} with type
 *       text {part:{text}}, tool_use {part:{tool, state:{status}}}, step_start, step_finish,
 *       reasoning {part:{text}} (with --thinking), error {error:{name, data:{message, statusCode}}};
 *     - refuses by itself whatever would ask the user; exit code 1 after an error;
 *     - an agent name it does not know falls back SILENTLY to its default agent, which may run
 *       commands and edit files.
 *     - when the provider refuses (quota, rate limit, 5xx) it tries again by itself, up to five
 *       times, waiting 2 to 30 s, or as long as the provider's "retry-after" says, even hours,
 *       and NOTHING of it is in the JSON lines (session/retry.ts). Its log says it: with
 *       OPENCODE_PRINT_LOGS=1 standard error holds a line `message=stream` when a request to the
 *       model begins and `message="stream error" ... error...=` when one fails. These lines give
 *       the user the "it is working" and the "refused" steps, and a long silence after a quota
 *       refusal ends the question (E-AGT-006) instead of waiting hours without a word.
 *   opencode session delete <id>, opencode --version
 *
 * What the agent may do is therefore given twice, through OPENCODE_CONFIG_CONTENT (merged last
 * over the user's own configuration): as the permissions of our own agent and as the general
 * ones the fallback would have. It may read and search files in its folder; commands, edits,
 * the web, sub-agents, skills, MCP tools and other folders are denied. The user's providers,
 * model and sign-in stay as they are.
 *
 * On Windows npm installs a `.cmd` starter, which only cmd.exe can run: it gets fixed arguments
 * and values checked against a narrow alphabet, never text from a document.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { EngineAvailability, Investigator, InvestigatorEvent, InvestigatorReply, InvestigatorUsage } from '../../application/ports.ts';
import type { Settings } from '../../application/settings.ts';
import { AppError } from '../../errors.ts';
import { getLogger } from '../../observability/log.ts';

const log = getLogger('agent');

const AGENT = 'change-investigator';
const SHORT_COMMAND_MS = 60_000;
const EXCERPT_CHARS = 600;
const STEP_CHARS = 300;
/** opencode's own waits are at most 30 s unless the provider asks for a longer one. */
const QUOTA_SILENCE_MS = 90_000;
const QUOTA = /\b(402|429)\b|quota|rate.?limit|too many requests|usage.?limit|limit (reached|exceeded)|resource.?exhausted|insufficient.{0,20}(balance|credit|fund)|credit balance/i;
/** Model calls in one batch; after that opencode asks the model to answer with what it has. */
const MAX_STEPS = 60;
const WINDOWS_EXTENSIONS = ['.exe', '.cmd', '.bat'] as const;
const SAFE_ARGUMENT = /^[\w@.:/-]+$/;

/** Every tool by name: a user's own "bash": "allow" stands after "*" and would win over it. */
const DENIED = ['bash', 'edit', 'webfetch', 'websearch', 'task', 'skill', 'lsp', 'todowrite', 'question', 'external_directory'] as const;
const PERMISSION = {
  '*': 'deny',
  read: 'allow', grep: 'allow', glob: 'allow', list: 'allow',
  ...Object.fromEntries(DENIED.map((name) => [name, 'deny'])),
};

export const opencodeConfig = (instructions: string): string => JSON.stringify({
  permission: PERMISSION,
  share: 'disabled',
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

interface RunResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const excerpt = (text: string): string => {
  // Without terminal colours and without its running log.
  const clean = text.replace(/\u001b\[[0-9;]*m/g, '').split('\n').filter((line) => !/^timestamp=\S+ level=(INFO|DEBUG|WARN)/i.test(line)).join('\n').trim();
  return clean.length > EXCERPT_CHARS ? `…${clean.slice(-EXCERPT_CHARS)}` : clean;
};

// ------------------------------------------------------------------ its events

const record = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' ? (value as Record<string, unknown>) : {});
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

/** Collects opencode's output as it comes and tells each sign of life. */
export class EventReader {
  readonly texts: string[] = [];
  readonly errors: string[] = [];
  readonly tools: Record<string, number> = {};
  session: string | null = null;
  quota = false;
  private steps = 0;
  private tokens: number | null = null;
  private readonly onEvent: (event: InvestigatorEvent) => void;

  constructor(onEvent: (event: InvestigatorEvent) => void = () => undefined) {
    this.onEvent = onEvent;
  }

  get usage(): InvestigatorUsage {
    return { modelCalls: this.steps, tokens: this.tokens };
  }

  /** One line of standard output; lines that are no event are skipped. */
  output(line: string): void {
    if (!line.trimStart().startsWith('{')) return;
    let event: Record<string, unknown>;
    try {
      event = record(JSON.parse(line));
    } catch {
      return; // A line of its own words that only looks like an event.
    }
    if (typeof event.sessionID === 'string') this.session = event.sessionID;
    const part = record(event.part);
    if (event.type === 'text' && typeof part.text === 'string') this.texts.push(part.text);
    else if (event.type === 'reasoning' && typeof part.text === 'string' && part.text.trim()) this.onEvent({ kind: 'thought', text: oneLine(part.text) });
    else if (event.type === 'step_finish') {
      this.steps++;
      const tokens = record(part.tokens);
      const cache = record(tokens.cache);
      const sum = [tokens.input, tokens.output, tokens.reasoning, cache.read, cache.write].reduce((a: number, b) => a + numberOf(b), 0);
      if (sum) this.tokens = (this.tokens ?? 0) + sum;
    } else if (event.type === 'tool_use') {
      const name = `${String(part.tool)}${record(part.state).status === 'error' ? ' (refused or failed)' : ''}`;
      this.tools[name] = (this.tools[name] ?? 0) + 1;
      this.onEvent({ kind: 'tool', text: toolWords(part) });
    } else if (event.type === 'error') {
      const error = record(event.error);
      const data = record(error.data);
      const message = typeof data.message === 'string' ? data.message : String(error.name ?? 'unknown error');
      this.errors.push(message);
      this.quota = [402, 429].includes(numberOf(data.statusCode)) || isQuota(message);
    }
  }

  /** One line of opencode's log on standard error. Returns what it means for waiting:
   * "asking" a request to the model began, "quota" one was refused for its quota. */
  logged(line: string): 'asking' | 'quota' | null {
    if (/\bsmall=true\b/.test(line)) return null; // its own side jobs (titles)
    if (/\bmessage=stream(\s|$)/.test(line)) {
      const model = /\bmodelID=(\S+)/.exec(line)?.[1];
      this.onEvent({ kind: 'model', text: `Waiting for the model${model ? ` (${model})` : ''}` });
      return 'asking';
    }
    if (!/\bmessage="stream error"/.test(line)) return null;
    const raw = / error(?:\.[\w.]+)?=("(?:[^"\\]|\\.)*"|\S+)/.exec(line)?.[1] ?? '';
    let words = raw;
    try {
      words = raw.startsWith('"') ? String(JSON.parse(raw)) : raw;
    } catch {
      // Cut or oddly quoted: shown as it came.
    }
    const quota = isQuota(words);
    this.onEvent({ kind: 'refused', text: `The model's provider refused${quota ? ' for its quota or rate limit' : ''}: ${oneLine(words.replace(/^\[?\w*Error: /, '')) || 'no reason given'}. opencode may try again` });
    return quota ? 'quota' : null;
  }
}

/** Calls `onLine` for every whole line of a stream of bytes. */
const lineReader = (onLine: (line: string) => void): { push(chunk: Buffer): void; end(): void } => {
  const decoder = new StringDecoder('utf8');
  let rest = '';
  const take = (text: string): void => {
    const lines = (rest + text).split(/\r?\n/);
    rest = lines.pop() ?? '';
    for (const line of lines) onLine(line);
  };
  return { push: (chunk) => take(decoder.write(chunk)), end: () => { take(decoder.end()); if (rest) onLine(rest); } };
};

// ------------------------------------------------------------------ the adapter

export class OpencodeInvestigator implements Investigator {
  private readonly settings: Settings['investigation'];
  private readonly quotaSilenceMs: number;

  constructor(settings: Settings['investigation'], quotaSilenceMs = QUOTA_SILENCE_MS) {
    this.settings = settings;
    this.quotaSilenceMs = quotaSilenceMs;
  }

  private program(): string {
    const found = findProgram(this.settings.program);
    if (!found) throw new AppError('E-AGT-001', `${this.settings.program} is ${path.isAbsolute(this.settings.program) ? 'not a program' : 'not on the PATH of this app'}`);
    return found;
  }

  private run(args: readonly string[], options: { readonly folder?: string; readonly input?: string; readonly instructions?: string; readonly timeoutMs: number; readonly signal?: AbortSignal; readonly reader?: EventReader }): Promise<RunResult> {
    const launch = launchOf(this.program(), args);
    return new Promise((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(new AppError('E-AGT-005'));
        return;
      }
      const child = spawn(launch.file, [...launch.args], {
        shell: false, windowsHide: true, windowsVerbatimArguments: launch.verbatim, detached: process.platform !== 'win32',
        ...(options.folder ? { cwd: options.folder } : {}),
        env: {
          ...process.env, OPENCODE_DISABLE_AUTOUPDATE: 'true', OPENCODE_DISABLE_PROJECT_CONFIG: 'true',
          ...(options.folder ? { PWD: options.folder } : {}),
          ...(options.instructions !== undefined ? { OPENCODE_CONFIG_CONTENT: opencodeConfig(options.instructions) } : {}),
          ...(options.reader ? { OPENCODE_PRINT_LOGS: '1', OPENCODE_LOG_LEVEL: 'INFO' } : {}),
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let failure: AppError | null = null;
      const stop = (why: AppError): void => {
        failure ??= why;
        stopTree(child);
      };
      const timer = setTimeout(() => stop(new AppError('E-AGT-003', `no answer within ${Math.round(options.timeoutMs / 1000)} s`)), options.timeoutMs);
      const onAbort = (): void => stop(new AppError('E-AGT-005'));
      options.signal?.addEventListener('abort', onAbort, { once: true });
      let silence: NodeJS.Timeout | undefined;
      const done = (): void => {
        clearTimeout(timer);
        clearTimeout(silence);
        options.signal?.removeEventListener('abort', onAbort);
      };
      const { reader } = options;
      const outLines = lineReader((line) => reader?.output(line));
      const errLines = lineReader((line) => {
        const meaning = reader?.logged(line);
        if (!meaning) return;
        clearTimeout(silence);
        if (meaning === 'quota') silence = setTimeout(() => stop(new AppError('E-AGT-006', 'the provider asks for a long wait')), this.quotaSilenceMs);
      });
      child.stdout.on('data', (chunk: Buffer) => { out.push(chunk); outLines.push(chunk); });
      child.stderr.on('data', (chunk: Buffer) => { err.push(chunk); errLines.push(chunk); });
      child.on('error', (error) => {
        done();
        reject(new AppError('E-AGT-002', `opencode could not be started: ${error.message}`, { program: launch.file }, { cause: error }));
      });
      child.on('close', (exitCode) => {
        done();
        outLines.end();
        errLines.end();
        if (failure) reject(failure);
        else resolve({ exitCode, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
      });
      // It may end before it has read everything; its exit code tells why.
      child.stdin.on('error', (error) => log.debug('opencode.stdin', 'The agent closed its input early', { detail: error.message }));
      child.stdin.end(options.input ?? '');
    });
  }

  async availability(): Promise<EngineAvailability> {
    try {
      const result = await this.run(['--version'], { timeoutMs: SHORT_COMMAND_MS });
      const version = /\d+\.\d+\.\d+\S*/.exec(result.stdout)?.[0] ?? null;
      if (result.exitCode !== 0 || !version) return { available: false, reason: `opencode did not tell its version: ${excerpt(result.stderr || result.stdout) || `exit code ${result.exitCode}`}`, version: null };
      return { available: true, reason: `opencode ${version} found`, version };
    } catch (error) {
      const detail = error instanceof AppError ? error.detail : String(error);
      log.info('opencode.unavailable', 'opencode cannot be used', { detail });
      return { available: false, reason: detail, version: null };
    }
  }

  async ask({ folder, instructions, prompt, session, signal, onEvent }: Parameters<Investigator['ask']>[0]): Promise<InvestigatorReply> {
    return log.span('opencode.ask', { promptChars: prompt.length, model: this.settings.model || 'default', continued: session !== null }, async (sp) => {
      const args = ['run', '--format', 'json', '--thinking', '--agent', AGENT, '--title', 'change-investigation',
        ...(this.settings.model ? ['--model', this.settings.model] : []), ...(session ? ['--session', session] : [])];
      const refusals: string[] = [];
      const reader = new EventReader((event) => {
        if (event.kind === 'refused') refusals.push(event.text);
        onEvent(event);
      });
      const note = (): void => sp.note({ ...reader.usage, tools: reader.tools, errors: reader.errors, refusals: refusals.slice(-5) });
      let result: RunResult;
      try {
        result = await this.run(args, { folder, input: prompt, instructions, timeoutMs: this.settings.timeoutMs, signal, reader });
      } finally {
        note();
      }
      const text = reader.texts.join('\n');
      sp.note({ exitCode: result.exitCode, answerChars: text.length });
      if (reader.errors.length || result.exitCode !== 0) {
        sp.note({ stderr: excerpt(result.stderr) });
        throw new AppError(reader.quota ? 'E-AGT-006' : 'E-AGT-002', reader.errors.join(' · ') || excerpt(result.stderr) || excerpt(result.stdout) || `exit code ${result.exitCode ?? 'none'}`, { exitCode: result.exitCode });
      }
      return { text, session: reader.session, usage: reader.usage };
    });
  }

  async forget(folder: string, session: string): Promise<void> {
    try {
      if (!SAFE_ARGUMENT.test(session)) throw new Error('unexpected session id');
      const result = await this.run(['session', 'delete', session], { folder, timeoutMs: SHORT_COMMAND_MS });
      if (result.exitCode !== 0) throw new Error(excerpt(result.stderr) || `exit code ${result.exitCode}`);
    } catch (error) {
      log.warn('opencode.session_left', "The agent's conversation could not be deleted; opencode still lists it", { session, detail: error instanceof Error ? error.message : String(error) });
    }
  }
}
