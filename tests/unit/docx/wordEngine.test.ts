import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WordRedlineEngine, parseCurVer, parseResultLine, spawnRunner, type ProcessRunner, type RunResult } from '../../../src/core/infrastructure/docx/index.ts';
import { buildDocx } from './docxBuilder.ts';

interface Call {
  readonly file: string;
  readonly args: readonly string[];
  readonly timeoutMs: number;
}

/** A runner that records every call and answers from a script of results. */
const fakeRunner = (answer: (call: Call) => Partial<RunResult> | Promise<Partial<RunResult>>): { run: ProcessRunner; calls: Call[] } => {
  const calls: Call[] = [];
  const run: ProcessRunner = async (file, args, options) => {
    const call = { file, args, timeoutMs: options.timeoutMs };
    calls.push(call);
    const result = await answer(call);
    return { exitCode: 0, stdout: '', stderr: '', timedOut: false, pid: 4242, ...result };
  };
  return { run, calls };
};

const valueAfter = (args: readonly string[], flag: string): string => args[args.indexOf(flag) + 1] ?? '';

describe('WordRedlineEngine', () => {
  let dir = '';
  let basePath = '';
  let headPath = '';
  let outPath = '';

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'word engine şğü '));
    basePath = join(dir, 'Temel Belge İ.docx');
    headPath = join(dir, 'Son Belge ç.docx');
    outPath = join(dir, 'Karşılaştırma ö.docx');
    await writeFile(basePath, await buildDocx({ body: ['Base.'] }));
    await writeFile(headPath, await buildDocx({ body: ['Head.'] }));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('should report unavailable when not on Windows', async () => {
    // Arrange
    const { run, calls } = fakeRunner(() => ({}));
    const engine = new WordRedlineEngine({ platform: 'darwin', run });

    // Act
    const availability = await engine.availability();

    // Assert
    expect(availability).toEqual({ available: false, reason: 'Not on Windows', version: null });
    expect(calls).toEqual([]);
  });

  it('should read the Word version from the registry when on Windows', async () => {
    // Arrange
    const { run, calls } = fakeRunner(() => ({ stdout: '\r\nHKEY_CLASSES_ROOT\\Word.Application\\CurVer\r\n    (Default)    REG_SZ    Word.Application.16\r\n' }));
    const engine = new WordRedlineEngine({ platform: 'win32', run });

    // Act
    const availability = await engine.availability();

    // Assert
    expect(availability).toEqual({ available: true, reason: 'Word 16.0 found', version: '16.0' });
    expect(calls[0]).toMatchObject({ file: 'reg', args: ['query', 'HKCR\\Word.Application\\CurVer', '/ve'] });
  });

  it('should report unavailable with the reason when Word is not registered', async () => {
    // Arrange
    const { run } = fakeRunner(() => ({ exitCode: 1, stderr: 'ERROR: The system was unable to find the specified registry key or value.' }));
    const engine = new WordRedlineEngine({ platform: 'win32', run });

    // Act
    const availability = await engine.availability();

    // Assert
    expect(availability).toMatchObject({ available: false, version: null, reason: expect.stringContaining('not installed') });
  });

  it('should use an injected version reader when one is given', async () => {
    // Arrange
    const engine = new WordRedlineEngine({ platform: 'win32', readWordVersion: async () => '15.0' });

    // Act
    const availability = await engine.availability();

    // Assert
    expect(availability).toEqual({ available: true, reason: 'Word 15.0 found', version: '15.0' });
  });

  it('should start PowerShell with an argument array and read the result line when Word succeeds', async () => {
    // Arrange
    const { run, calls } = fakeRunner(async (call) => {
      await writeFile(valueAfter(call.args, '-Out'), await buildDocx({ body: ['Result.'] }));
      return { stdout: 'WARNING: something Word printed\r\n{"ok":true,"revisions":3,"wordVersion":"16.0"}\r\n' };
    });
    const engine = new WordRedlineEngine({ platform: 'win32', run, scriptPath: 'C:\\App Folder\\compare-docx.ps1', timeoutMs: 1234 });

    // Act
    await engine.compare(basePath, headPath, outPath, 'Gülşen Öztürk');

    // Assert
    expect(calls).toHaveLength(1);
    expect(calls[0]?.file).toBe('powershell.exe');
    expect(calls[0]?.timeoutMs).toBe(1234);
    expect(calls[0]?.args).toEqual([
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', 'C:\\App Folder\\compare-docx.ps1',
      '-Base', basePath, '-Head', headPath, '-Out', outPath, '-Author', 'Gülşen Öztürk',
    ]);
    expect((await readFile(outPath)).length).toBeGreaterThan(0);
  });

  it('should throw E-DOC-002 with Word message when the script reports a failure', async () => {
    // Arrange
    const { run } = fakeRunner(() => ({ exitCode: 1, stdout: '{"ok":false,"error":"The file appears to be corrupted.","hresult":"0x800A1066"}\n' }));
    const engine = new WordRedlineEngine({ platform: 'win32', run, scriptPath: 'C:\\s.ps1' });

    // Act
    const result = engine.compare(basePath, headPath, outPath, 'Reviewer');

    // Assert
    await expect(result).rejects.toMatchObject({ code: 'E-DOC-002', detail: 'The file appears to be corrupted. (0x800A1066)' });
  });

  it('should throw E-DOC-002 when the script prints no JSON', async () => {
    // Arrange
    const { run } = fakeRunner(() => ({ exitCode: 1, stdout: 'File cannot be loaded because running scripts is disabled on this system.' }));
    const engine = new WordRedlineEngine({ platform: 'win32', run, scriptPath: 'C:\\s.ps1' });

    // Act
    const result = engine.compare(basePath, headPath, outPath, 'Reviewer');

    // Assert
    await expect(result).rejects.toMatchObject({ code: 'E-DOC-002', detail: expect.stringContaining('running scripts is disabled') });
  });

  it('should throw E-DOC-002 when the exit code is not zero although the line says ok', async () => {
    // Arrange
    const { run } = fakeRunner(() => ({ exitCode: 3, stdout: '{"ok":true,"revisions":1}' }));
    const engine = new WordRedlineEngine({ platform: 'win32', run, scriptPath: 'C:\\s.ps1' });

    // Act
    const result = engine.compare(basePath, headPath, outPath, 'Reviewer');

    // Assert
    await expect(result).rejects.toMatchObject({ code: 'E-DOC-002', context: { exitCode: 3 } });
  });

  it('should throw E-DOC-002 when Word reports success but wrote no file', async () => {
    // Arrange
    const { run } = fakeRunner(() => ({ stdout: '{"ok":true,"revisions":1,"wordVersion":"16.0"}' }));
    const engine = new WordRedlineEngine({ platform: 'win32', run, scriptPath: 'C:\\s.ps1' });

    // Act
    const result = engine.compare(basePath, headPath, outPath, 'Reviewer');

    // Assert
    await expect(result).rejects.toMatchObject({ code: 'E-DOC-002', detail: expect.stringContaining('missing') });
  });

  it('should stop only its own process tree and throw E-DOC-003 when Word times out', async () => {
    // Arrange
    const { run, calls } = fakeRunner((call) => (call.file === 'taskkill' ? { stdout: 'SUCCESS' } : { timedOut: true, exitCode: null, pid: 9876 }));
    const engine = new WordRedlineEngine({ platform: 'win32', run, scriptPath: 'C:\\s.ps1', timeoutMs: 5000 });

    // Act
    const result = engine.compare(basePath, headPath, outPath, 'Reviewer');

    // Assert
    await expect(result).rejects.toMatchObject({ code: 'E-DOC-003', detail: expect.stringContaining('WINWORD.EXE') });
    expect(calls.map((c) => [c.file, ...c.args])).toEqual([
      expect.arrayContaining(['powershell.exe']),
      ['taskkill', '/T', '/F', '/PID', '9876'],
    ]);
  });

  it('should throw E-DOC-002 when PowerShell cannot be started', async () => {
    // Arrange
    const run: ProcessRunner = async () => {
      throw new Error('spawn powershell.exe ENOENT');
    };
    const engine = new WordRedlineEngine({ platform: 'win32', run, scriptPath: 'C:\\s.ps1' });

    // Act
    const result = engine.compare(basePath, headPath, outPath, 'Reviewer');

    // Assert
    await expect(result).rejects.toMatchObject({ code: 'E-DOC-002', detail: expect.stringContaining('ENOENT') });
  });

  it('should throw E-DOC-001 before starting Word when an input is not a docx', async () => {
    // Arrange
    await writeFile(basePath, 'not a docx');
    const { run, calls } = fakeRunner(() => ({}));
    const engine = new WordRedlineEngine({ platform: 'win32', run, scriptPath: 'C:\\s.ps1' });

    // Act
    const result = engine.compare(basePath, headPath, outPath, 'Reviewer');

    // Assert
    await expect(result).rejects.toMatchObject({ code: 'E-DOC-001' });
    expect(calls).toEqual([]);
  });

  it('should refuse to compare when not on Windows', async () => {
    // Arrange
    const engine = new WordRedlineEngine({ platform: 'linux', run: fakeRunner(() => ({})).run });

    // Act
    const result = engine.compare(basePath, headPath, outPath, 'Reviewer');

    // Assert
    await expect(result).rejects.toMatchObject({ code: 'E-DOC-002' });
  });
});

describe('Word result parsing', () => {
  it('should take the last JSON line with ok when the output has several lines', () => {
    // Arrange
    const stdout = '{"note":"not a result"}\nnoise\n{"ok":false,"error":"first"}\n{"ok":true,"revisions":7,"wordVersion":"16.0"}\n\n';

    // Act
    const line = parseResultLine(stdout);

    // Assert
    expect(line).toEqual({ ok: true, revisions: 7, wordVersion: '16.0' });
  });

  it('should decode escaped Turkish characters when the error has them', () => {
    // Arrange
    const stdout = '{"ok":false,"error":"Dosya bulunamad\\u0131: \\u00e7\\u011f\\u0130","hresult":"0x80070002"}';

    // Act
    const line = parseResultLine(stdout);

    // Assert
    expect(line?.error).toBe('Dosya bulunamadı: çğİ');
  });

  it('should return null when no line is a result', () => {
    // Arrange
    const stdout = 'just text\n{broken json';

    // Act
    const line = parseResultLine(stdout);

    // Assert
    expect(line).toBeNull();
  });

  it('should read the major version when reg query names Word.Application.N', () => {
    // Arrange
    const output = '    (Default)    REG_SZ    Word.Application.16';

    // Act
    const version = parseCurVer(output);

    // Assert
    expect(version).toBe('16.0');
    expect(parseCurVer('nothing here')).toBeNull();
  });
});

describe('spawnRunner', () => {
  it('should pass arguments with spaces and Turkish letters unchanged when it starts a program', async () => {
    // Arrange
    const args = ['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', 'a path with spaces', 'şğüİıöç'];

    // Act
    const result = await spawnRunner(process.execPath, args, { timeoutMs: 20_000 });

    // Assert
    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(JSON.parse(result.stdout)).toEqual(['a path with spaces', 'şğüİıöç']);
  });

  it('should resolve with timedOut and the pid when the program runs too long', async () => {
    // Arrange
    const args = ['-e', 'setTimeout(() => {}, 60000)'];

    // Act
    const result = await spawnRunner(process.execPath, args, { timeoutMs: 200 });

    // Assert
    expect(result.timedOut).toBe(true);
    expect(result.pid).toEqual(expect.any(Number));
    process.kill(result.pid as number, 'SIGKILL');
  });
});
