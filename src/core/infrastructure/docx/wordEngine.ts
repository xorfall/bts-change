/**
 * The Word redline engine ("word"): runs Microsoft Word's own compare through PowerShell and
 * COM (`compare-docx.ps1`, next to this file). Word writes the tracked changes itself:
 * `w:ins` / `w:del` (text as `w:delText`), `w:moveFrom` / `w:moveTo` for moved text,
 * inserted/deleted paragraph marks in `w:pPr/w:rPr`, inserted/deleted rows in `w:trPr`, and
 * `w:rPrChange` / `w:pPrChange` for formatting, each with `w:id`, `w:author` and `w:date`.
 *
 * Process rules:
 * - PowerShell is started with an argument array, never through a shell, so paths with
 *   spaces or non-ASCII characters (Turkish letters too) arrive unchanged.
 * - The script prints one JSON line; the LAST line that parses as JSON with an "ok" field is
 *   the result. Anything else becomes E-DOC-002 with what the process printed.
 * - On timeout only the process tree this engine started is stopped
 *   (`taskkill /T /F /PID <pid>`); other WINWORD.EXE processes are never touched. A Word
 *   started by the script through COM is not a child of PowerShell, so it may stay running:
 *   the E-DOC-003 detail says so.
 * - Availability: Windows only, and Word must be registered
 *   (`reg query "HKCR\Word.Application\CurVer" /ve` gives "Word.Application.16" -> "16.0").
 */

import { spawn } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EngineAvailability, RedlineEngine } from '../../application/ports.ts';
import { AppError } from '../../errors.ts';
import { getLogger } from '../../observability/log.ts';
import { loadDocx } from './ooxml.ts';

const log = getLogger('docx');

export const WORD_TIMEOUT_MS = 300_000;
const REGISTRY_TIMEOUT_MS = 15_000;
const KILL_TIMEOUT_MS = 30_000;
const OUTPUT_EXCERPT_CHARS = 600;
const SCRIPT_NAME = 'compare-docx.ps1';

export interface RunOptions {
  readonly timeoutMs: number;
}

export interface RunResult {
  /** null when the process did not end by itself (timeout) or was ended by a signal. */
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  /** The started process's id (for stopping its tree). */
  readonly pid: number | null;
}

/** Starts a program with an argument array (no shell) and collects its output. On timeout it
 * resolves with `timedOut: true` and leaves stopping the process to the caller. */
export type ProcessRunner = (file: string, args: readonly string[], options: RunOptions) => Promise<RunResult>;

/** The real runner (node:child_process.spawn, no shell, hidden window). */
export const spawnRunner: ProcessRunner = (file, args, options) =>
  new Promise((resolve, reject) => {
    const child = spawn(file, [...args], { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    const text = (chunks: Buffer[]): string => Buffer.concat(chunks).toString('utf8');
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ exitCode: null, stdout: text(out), stderr: text(err), timedOut: true, pid: child.pid ?? null });
    }, options.timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => err.push(chunk));
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode: code, stdout: text(out), stderr: text(err), timedOut: false, pid: child.pid ?? null });
    });
  });

export interface WordEngineOptions {
  /** PowerShell program; default "powershell.exe" (Windows PowerShell 5.1). */
  readonly powershell?: string;
  /** Absolute path of compare-docx.ps1; default: next to this module. */
  readonly scriptPath?: string;
  /** Default 300000 (5 minutes). */
  readonly timeoutMs?: number;
  /** Default process.platform. */
  readonly platform?: NodeJS.Platform;
  /** Default spawnRunner. */
  readonly run?: ProcessRunner;
  /** Default: `reg query "HKCR\Word.Application\CurVer" /ve` through `run`. Returns the
   * version ("16.0") or null when Word is not registered. */
  readonly readWordVersion?: () => Promise<string | null>;
}

/** What the script printed as its result line. */
export interface WordResultLine {
  readonly ok: boolean;
  readonly revisions?: number;
  readonly wordVersion?: string;
  readonly error?: string;
  readonly hresult?: string;
}

/** The last line of `stdout` that is a JSON object with a boolean "ok"; null when none is. */
export const parseResultLine = (stdout: string): WordResultLine | null => {
  const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).reverse();
  for (const line of lines) {
    if (!line.startsWith('{')) continue;
    try {
      const value: unknown = JSON.parse(line);
      if (value && typeof value === 'object' && typeof (value as { ok?: unknown }).ok === 'boolean') return value as WordResultLine;
    } catch {
      // Not JSON: an earlier line may be the result.
      continue;
    }
  }
  return null;
};

/** "Word.Application.16" in `reg query` output -> "16.0". */
export const parseCurVer = (output: string): string | null => {
  const match = /Word\.Application\.(\d+)/i.exec(output);
  return match ? `${match[1]}.0` : null;
};

const excerpt = (text: string): string => {
  const clean = text.trim();
  return clean.length > OUTPUT_EXCERPT_CHARS ? `${clean.slice(0, OUTPUT_EXCERPT_CHARS)}…` : clean;
};

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const defaultScriptPath = (): string => {
  try {
    return fileURLToPath(new URL(`./${SCRIPT_NAME}`, import.meta.url));
  } catch (error) {
    throw new AppError('E-DOC-002', `The Word compare script location is not known (${messageOf(error)}); configure its path`, {}, { cause: error });
  }
};

/** Word's own compare (Windows with Microsoft Word only). */
export class WordRedlineEngine implements RedlineEngine {
  readonly name = 'word';
  private readonly powershell: string;
  private readonly scriptPath: string | undefined;
  private readonly timeoutMs: number;
  private readonly platform: NodeJS.Platform;
  private readonly run: ProcessRunner;
  private readonly readVersion: () => Promise<string | null>;

  constructor(options: WordEngineOptions = {}) {
    this.powershell = options.powershell ?? 'powershell.exe';
    this.scriptPath = options.scriptPath;
    this.timeoutMs = options.timeoutMs ?? WORD_TIMEOUT_MS;
    this.platform = options.platform ?? process.platform;
    this.run = options.run ?? spawnRunner;
    this.readVersion = options.readWordVersion ?? (() => this.registryVersion());
  }

  private async registryVersion(): Promise<string | null> {
    const result = await this.run('reg', ['query', 'HKCR\\Word.Application\\CurVer', '/ve'], { timeoutMs: REGISTRY_TIMEOUT_MS });
    if (result.timedOut) throw new Error('reg query did not answer in time');
    if (result.exitCode !== 0) return null;
    return parseCurVer(result.stdout);
  }

  async availability(): Promise<EngineAvailability> {
    if (this.platform !== 'win32') return { available: false, reason: 'Not on Windows', version: null };
    try {
      const version = await this.readVersion();
      if (version) return { available: true, reason: `Word ${version} found`, version };
      return { available: false, reason: 'Word is not installed (Word.Application is not registered)', version: null };
    } catch (error) {
      log.warn('word.detect', 'Word could not be detected', { detail: messageOf(error) });
      return { available: false, reason: `Word could not be detected: ${messageOf(error)}`, version: null };
    }
  }

  async compare(basePath: string, headPath: string, outPath: string, author: string): Promise<void> {
    if (this.platform !== 'win32') throw new AppError('E-DOC-002', 'Word compare runs only on Windows', { platform: this.platform });
    const base = resolvePath(basePath);
    const head = resolvePath(headPath);
    const out = resolvePath(outPath);
    const baseBytes = await this.checkInput(base, 'base');
    const headBytes = await this.checkInput(head, 'head');
    const script = this.scriptPath ?? defaultScriptPath();
    await log.span('compare', { engine: this.name, baseBytes, headBytes }, async (sp) => {
      const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Base', base, '-Head', head, '-Out', out, '-Author', author];
      let result: RunResult;
      try {
        result = await this.run(this.powershell, args, { timeoutMs: this.timeoutMs });
      } catch (error) {
        throw new AppError('E-DOC-002', `PowerShell could not be started: ${messageOf(error)}`, { powershell: this.powershell }, { cause: error });
      }
      if (result.timedOut) {
        const stopped = await this.stopTree(result.pid);
        throw new AppError(
          'E-DOC-003',
          `Word did not finish within ${Math.round(this.timeoutMs / 1000)} s. ${stopped} ` +
            'A WINWORD.EXE started by the compare may remain running; close it in Task Manager if it does.',
          { timeoutMs: this.timeoutMs, pid: result.pid },
        );
      }
      const line = parseResultLine(result.stdout);
      log.info('word.result', 'Word compare script finished', { exitCode: result.exitCode, ...(line ?? {}), stderr: excerpt(result.stderr) });
      if (!line) {
        throw new AppError('E-DOC-002', `The compare script gave no result line (exit code ${result.exitCode ?? 'none'}): ${excerpt(result.stdout || result.stderr) || 'no output'}`, {
          exitCode: result.exitCode,
        });
      }
      if (!line.ok || result.exitCode !== 0) {
        const hresult = line.hresult ? ` (${line.hresult})` : '';
        throw new AppError('E-DOC-002', `${line.error ?? `exit code ${result.exitCode ?? 'none'}`}${hresult}`, { exitCode: result.exitCode, hresult: line.hresult ?? null });
      }
      let outBytes: number;
      try {
        outBytes = (await stat(out)).size;
      } catch (error) {
        throw new AppError('E-DOC-002', `Word reported success but the result file is missing: ${messageOf(error)}`, {}, { cause: error });
      }
      sp.note({ revisions: line.revisions ?? null, wordVersion: line.wordVersion ?? null, outBytes });
    });
  }

  /** Reads and validates an input (E-DOC-001 when it is not a .docx); returns its size. */
  private async checkInput(path: string, role: string): Promise<number> {
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await readFile(path));
    } catch (error) {
      throw new AppError('E-DOC-002', `Cannot read the ${role} document: ${messageOf(error)}`, { role }, { cause: error });
    }
    await loadDocx(bytes);
    return bytes.length;
  }

  /** Stops the process tree this engine started; returns words for the error detail. */
  private async stopTree(pid: number | null): Promise<string> {
    if (pid === null) return 'The PowerShell process id is not known, so it was not stopped.';
    try {
      if (this.platform === 'win32') {
        const result = await this.run('taskkill', ['/T', '/F', '/PID', String(pid)], { timeoutMs: KILL_TIMEOUT_MS });
        if (result.timedOut || result.exitCode !== 0) {
          log.warn('word.kill', 'taskkill did not stop the compare', { pid, exitCode: result.exitCode, output: excerpt(result.stdout + result.stderr) });
          return `Stopping PowerShell (pid ${pid}) failed: ${excerpt(result.stdout + result.stderr) || `exit code ${result.exitCode ?? 'none'}`}.`;
        }
      } else {
        process.kill(pid, 'SIGKILL');
      }
      log.info('word.kill', 'Stopped the compare process tree', { pid });
      return `The PowerShell process tree (pid ${pid}) was stopped.`;
    } catch (error) {
      log.warn('word.kill', 'Stopping the compare failed', { pid, detail: messageOf(error) });
      return `Stopping PowerShell (pid ${pid}) failed: ${messageOf(error)}.`;
    }
  }
}
