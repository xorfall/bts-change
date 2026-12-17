/**
 * IPC handlers: the only door from the window into the main process.
 *
 * Every call arrives on one channel as (method, args), is validated against
 * `REQUESTS[method]` (src/shared/api.ts), runs inside a trace, and answers a Result. A
 * rejected argument is E-APP-400 and is logged; the window never sees a stack.
 */

import { BrowserWindow, dialog, ipcMain, shell, type IpcMainInvokeEvent } from 'electron';
import { copyFile, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { CoreService } from '../core/application/coreService.ts';
import { AppError, asAppError } from '../core/errors.ts';
import { getLogger, LEVELS, trace } from '../core/observability/log.ts';
import type { RingSink } from '../core/observability/sinks.ts';
import { INVOKE_CHANNEL, JOB_CHANNEL, REQUESTS, type Answers, type Method, type Result } from '../shared/api.ts';

const log = getLogger('ipc');
const MAX_IMPORT_BYTES = 64 * 1_048_576;
const ui = getLogger('ui');

type Handlers = { [M in Method]: (...args: never[]) => Promise<Answers[M]> | Answers[M] };

/** For offscreen pictures only: answers the file and folder pickers without a dialog. */
export interface IpcOptions {
  readonly pickFileFor?: (() => string | null) | undefined;
  readonly pickFolderFor?: (() => string | null) | undefined;
}

export const registerIpc = (core: CoreService, ring: RingSink, trustedOrigins: () => string[], options: IpcOptions = {}): void => {
  const handlers: Handlers = {
    settings: () => core.settingsView(),
    saveSettings: (input: { settings: unknown; secrets: Record<string, string | null | undefined> }) =>
      core.saveSettings(input.settings, input.secrets as never),
    testConnections: () => core.testConnections(),
    listFindings: (query: never) => core.listFindings(query),
    findingDetail: (key: string) => core.findingDetail(key),
    startJob: (request: never) => core.startJob(request),
    jobs: () => ({ current: core.jobs.current(), history: core.jobs.list() }),
    skippedHits: () => core.skippedHits(),
    reviewList: () => core.reviewList(),
    aiList: () => core.aiList(),
    aiFocus: (docType: string, itemNo: number) => core.aiFocus(docType, itemNo),
    assignChange: async (documentId: number, seq: number, findingKeys: string[], items: never) => {
      await core.assignChange(documentId, seq, findingKeys, items);
      return null;
    },
    pickReviewFile: async () => {
      let file: string | undefined;
      if (options.pickFileFor) file = options.pickFileFor() ?? undefined;
      else {
        const window = BrowserWindow.getFocusedWindow();
        const dialogOptions = { properties: ['openFile' as const], filters: [{ name: 'Excel workbook', extensions: ['xlsx', 'xlsm'] }, { name: 'All files', extensions: ['*'] }] };
        const choice = window ? await dialog.showOpenDialog(window, dialogOptions) : await dialog.showOpenDialog(dialogOptions);
        if (choice.canceled) return null;
        file = choice.filePaths[0];
      }
      if (!file) return null;
      if ((await stat(file)).size > MAX_IMPORT_BYTES) throw new AppError('E-APP-400', `the file is larger than ${MAX_IMPORT_BYTES / 1_048_576} MB`);
      const fileName = path.basename(file);
      log.info('review.picked', 'Review file picked', { fileName });
      return { token: core.stageFile(fileName, new Uint8Array(await readFile(file))), fileName };
    },
    previewReviewImport: (token: string, options: never) => core.previewReviewImport(token, options),
    importReview: (token: string, options: never) => core.importReview(token, options),
    lookInActivity: (key: string) => core.lookInActivity(key),
    readPastedLinks: (key: string, text: string) => core.readPastedLinks(key, text),
    searchCodeHost: (key: string, search: never) => core.searchCodeHost(key, search),
    linkCommit: async (key: string, repo: never, commitId: string, score: number | null, reasons: never) => {
      await core.linkCommit(key, repo, commitId, score, reasons);
      return null;
    },
    unlinkCommits: (key: string, commits: never, compare: boolean) => core.unlinkCommits(key, commits, compare),
    storeCounts: () => core.storeCounts(),
    reset: () => core.reset(),
    exportList: () => core.exportList(),
    startExport: async (ids: string[]) => {
      let folder: string | null;
      if (options.pickFolderFor) folder = options.pickFolderFor();
      else {
        const window = BrowserWindow.getFocusedWindow();
        const dialogOptions = { title: 'Export change activity to', buttonLabel: 'Export here', properties: ['openDirectory' as const, 'createDirectory' as const] };
        const choice = window ? await dialog.showOpenDialog(window, dialogOptions) : await dialog.showOpenDialog(dialogOptions);
        folder = choice.canceled ? null : choice.filePaths[0] ?? null;
      }
      return folder ? core.startExport(ids, folder) : null;
    },
    investigator: () => core.investigatorAvailability(),
    startInvestigation: (ids: string[], mode: 'new' | 'continue') => core.startInvestigation(ids, mode),
    stopInvestigation: () => {
      core.stopInvestigation();
      return null;
    },
    investigation: () => core.investigationView(),
    investigationLive: () => core.investigationLive(),
    testModel: () => core.testModel(),
    useSuggestions: (documentId: string, numbers: number[], used: boolean) => core.useSuggestions(documentId, numbers, used),
    discardInvestigation: () => core.discardInvestigation(),
    restoreInvestigation: (text: string) => core.restoreInvestigation(text),
    enterItems: (documentId: string, no: number, text: string | null) => core.enterItems(documentId, no, text),
    exportResult: (id: number) => core.exportResult(id),
    openExportFolder: async (id: number) => {
      const result = core.exportResult(id);
      if (!result) throw new AppError('E-APP-404', `export ${id}`);
      const problem = await shell.openPath(result.folder);
      if (problem) throw new AppError('E-APP-500', `the folder could not be opened: ${problem}`);
      return { opened: result.folder };
    },
    diagnostics: (query: string) => core.diagnostics(query),
    environment: () => core.environment(),
    recentLogs: (limit: number) => ring.recent(limit).map((r) => ({ ts: r.ts, lvl: r.lvl, comp: r.comp, event: r.event, msg: r.msg, ref: r.ref, code: r.code, finding: r.finding, durMs: r.durMs })),
    openArtifact: async (ref: never) => {
      const file = core.artifactPath(ref);
      const problem = await shell.openPath(file);
      if (problem) throw new AppError('E-APP-500', `the document could not be opened: ${problem}`);
      return { opened: file };
    },
    saveArtifactAs: async (ref: never, suggested: string) => {
      const window = BrowserWindow.getFocusedWindow();
      const options = { defaultPath: suggested.replace(/[\\/:*?"<>|]/g, '_'), filters: [{ name: 'Word document', extensions: ['docx'] }] };
      const choice = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options);
      if (choice.canceled || !choice.filePath) return { saved: null };
      await copyFile(core.artifactPath(ref), choice.filePath);
      log.info('artifact.saved', 'Document saved', { file: choice.filePath });
      return { saved: choice.filePath };
    },
    openExternal: async (url: string) => {
      const origin = new URL(url).origin;
      if (!/^https?:$/.test(new URL(url).protocol) || !trustedOrigins().includes(origin)) {
        throw new AppError('E-APP-400', 'only addresses of the configured servers open from here', { origin });
      }
      await shell.openExternal(url);
      return { opened: true };
    },
    logFromWindow: (level: keyof typeof LEVELS, event: string, msg: string, fields: Record<string, unknown>) => {
      if (level === 'error') ui.error(event, msg, fields);
      else if (level === 'warn') ui.warn(event, msg, fields, typeof fields.code === 'string' ? fields.code : null);
      else ui[level](event, msg, fields);
      return null;
    },
  };

  ipcMain.handle(INVOKE_CHANNEL, async (event: IpcMainInvokeEvent, method: unknown, args: unknown): Promise<Result<unknown>> => {
    if (!trustedSender(event)) return { ok: false, error: new AppError('E-APP-400', 'untrusted sender').view(null) };
    if (typeof method !== 'string' || !(method in REQUESTS)) return { ok: false, error: new AppError('E-APP-400', `unknown method ${String(method)}`).view(null) };
    const name = method as Method;
    const quiet = name === 'recentLogs' || name === 'jobs' || name === 'logFromWindow';
    const run = async (ref: string | null): Promise<Result<unknown>> => {
      const parsed = REQUESTS[name].safeParse(args);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const error = new AppError('E-APP-400', `${name}: ${issue?.path.join('.') ?? ''} ${issue?.message ?? ''}`.trim());
        log.warn('ipc.rejected', error.detail, { method: name }, error.code);
        return { ok: false, error: error.view(ref) };
      }
      try {
        const handler = handlers[name] as (...a: unknown[]) => unknown;
        return { ok: true, value: await handler(...(parsed.data as unknown[])) };
      } catch (error) {
        const app = asAppError(error);
        log.error('ipc.failed', app.spec.title, { method: name }, error);
        return { ok: false, error: app.view(ref) };
      }
    };
    return quiet ? run(null) : trace(`ipc.${name}`, {}, (ctx) => run(ctx.ref));
  });

  core.jobs.onChange((job) => {
    for (const window of BrowserWindow.getAllWindows()) if (!window.isDestroyed()) window.webContents.send(JOB_CHANNEL, job);
  });
};

/** Only our own page may call: the packaged file or the dev server. */
const trustedSender = (event: IpcMainInvokeEvent): boolean => {
  const url = event.senderFrame?.url ?? '';
  return url.startsWith('file://') || url.startsWith('http://localhost:') || url.startsWith('http://127.0.0.1:');
};
