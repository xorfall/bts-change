/**
 * The investigation agent: opencode (https://opencode.ai), run without a window.
 *
 * Measured on opencode 1.19.6 (its source at tag v1.19.6, packages/opencode/src/cli/cmd/run.ts):
 *   opencode run --format json --agent <name> --title <t> [--model p/m] [--session id]
 *     - the message is read from standard input when that is not a terminal;
 *     - works in $PWD when set, else in the process's folder: both are set here;
 *     - prints one JSON object per line: {"type", "timestamp", "sessionID", ...} with type
 *       text {part:{text}}, tool_use {part:{tool, state:{status}}}, step_start, step_finish,
 *       error {error:{name, data:{message}}};
 *     - refuses by itself whatever would ask the user; exit code 1 after an error;
 *     - an agent name it does not know falls back SILENTLY to its default agent, which may run
 *       commands and edit files.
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
import type { EngineAvailability, Investigator, InvestigatorReply } from '../../application/ports.ts';
import type { Settings } from '../../application/settings.ts';
import { AppError } from '../../errors.ts';
import { getLogger } from '../../observability/log.ts';

const log = getLogger('agent');

const AGENT = 'change-investigator';
const SHORT_COMMAND_MS = 60_000;
const EXCERPT_CHARS = 600;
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
  // Without terminal colours.
  const clean = text.replace(/\u001b\[[0-9;]*m/g, '').trim();
  return clean.length > EXCERPT_CHARS ? `…${clean.slice(-EXCERPT_CHARS)}` : clean;
};

// ------------------------------------------------------------------ its events

interface Events {
  readonly text: string;
  readonly session: string | null;
  readonly errors: readonly string[];
  readonly tools: Readonly<Record<string, number>>;
  readonly steps: number;
}

const record = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' ? (value as Record<string, unknown>) : {});

/** Reads the JSON lines; other lines (warnings) are skipped. */
export const readEvents = (stdout: string): Events => {
  const texts: string[] = [];
  const errors: string[] = [];
  const tools: Record<string, number> = {};
  let session: string | null = null;
  let steps = 0;
  for (const line of stdout.split('\n')) {
    if (!line.trimStart().startsWith('{')) continue;
    let event: Record<string, unknown>;
    try {
      event = record(JSON.parse(line));
    } catch {
      continue; // A line of its own words that only looks like an event.
    }
    if (typeof event.sessionID === 'string') session = event.sessionID;
    const part = record(event.part);
    if (event.type === 'text' && typeof part.text === 'string') texts.push(part.text);
    else if (event.type === 'step_finish') steps++;
    else if (event.type === 'tool_use') {
      const name = `${String(part.tool)}${record(part.state).status === 'error' ? ' (refused or failed)' : ''}`;
      tools[name] = (tools[name] ?? 0) + 1;
    } else if (event.type === 'error') {
      const error = record(event.error);
      const message = record(error.data).message;
      errors.push(typeof message === 'string' ? message : String(error.name ?? 'unknown error'));
    }
  }
  return { text: texts.join('\n'), session, errors, tools, steps };
};

// ------------------------------------------------------------------ the adapter

export class OpencodeInvestigator implements Investigator {
  private readonly settings: Settings['investigation'];

  constructor(settings: Settings['investigation']) {
    this.settings = settings;
  }

  private program(): string {
    const found = findProgram(this.settings.program);
    if (!found) throw new AppError('E-AGT-001', `${this.settings.program} is ${path.isAbsolute(this.settings.program) ? 'not a program' : 'not on the PATH of this app'}`);
    return found;
  }

  private run(args: readonly string[], options: { readonly folder?: string; readonly input?: string; readonly instructions?: string; readonly timeoutMs: number; readonly signal?: AbortSignal }): Promise<RunResult> {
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
      const done = (): void => {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
      };
      child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
      child.on('error', (error) => {
        done();
        reject(new AppError('E-AGT-002', `opencode could not be started: ${error.message}`, { program: launch.file }, { cause: error }));
      });
      child.on('close', (exitCode) => {
        done();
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

  async ask({ folder, instructions, prompt, session, signal }: Parameters<Investigator['ask']>[0]): Promise<InvestigatorReply> {
    return log.span('opencode.ask', { promptChars: prompt.length, model: this.settings.model || 'default', continued: session !== null }, async (sp) => {
      const args = ['run', '--format', 'json', '--agent', AGENT, '--title', 'change-investigation',
        ...(this.settings.model ? ['--model', this.settings.model] : []), ...(session ? ['--session', session] : [])];
      const result = await this.run(args, { folder, input: prompt, instructions, timeoutMs: this.settings.timeoutMs, signal });
      const events = readEvents(result.stdout);
      sp.note({ exitCode: result.exitCode, answerChars: events.text.length, steps: events.steps, tools: events.tools, errors: events.errors, stderr: excerpt(result.stderr) });
      if (events.errors.length || result.exitCode !== 0) {
        throw new AppError('E-AGT-002', events.errors.join(' · ') || excerpt(result.stderr) || excerpt(result.stdout) || `exit code ${result.exitCode ?? 'none'}`, { exitCode: result.exitCode });
      }
      return { text: events.text, session: events.session };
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
