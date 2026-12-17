/**
 * The composition root: the only place that picks implementations.
 *
 * The desktop main process calls `composeCore` with what only it has (Chromium's network
 * transport, the OS secret cipher, the data folder). Tests and tools call it with Node
 * equivalents. Everything else is decided here.
 *
 * Data folder layout (see docs/configuration.md):
 *   settings.json          plain settings
 *   secrets.json           encrypted tokens
 *   data.sqlite            findings, development, document changes
 *   investigation.json     the latest investigation, until it is started over or discarded
 *   artifacts/             document versions and redlines (content addressed)
 *   scratch/               temporary files of running operations
 *   logs/YYYY-MM-DD.jsonl  every log line
 *   logs/logs.sqlite       the same lines, queryable from Diagnostics
 */

import path from 'node:path';
import os from 'node:os';
import { CoreService, type AdapterFactory } from './application/coreService.ts';
import type { RedlineEngine } from './application/ports.ts';
import type { SecretStore, Settings } from './application/settings.ts';
import { AppError } from './errors.ts';
import { configureLogging, getLogger, LEVELS, type LevelName, type Sink } from './observability/log.ts';
import { consoleSink, JsonlSink, RingSink, SqliteLogSink } from './observability/sinks.ts';
import { OpencodeInvestigator } from './infrastructure/agent/opencode.ts';
import { BitbucketServer } from './infrastructure/codehost/index.ts';
import { DocxChangeActivityWriter, DocxTextReader, DocxTrackedChangeReader, makeEmptyBase, OpenXmlRedlineEngine, WordRedlineEngine } from './infrastructure/docx/index.ts';
import { HttpClient, type HttpAuth } from './infrastructure/http/httpClient.ts';
import { NodeTransport, type HttpTransport } from './infrastructure/http/transport.ts';
import { JsonInvestigationFile } from './infrastructure/investigationFile.ts';
import { LogDiagnostics } from './infrastructure/logDiagnostics.ts';
import { DiskExportFolder } from './infrastructure/store/exportFolder.ts';
import { FileArtifactStore } from './infrastructure/store/fileArtifactStore.ts';
import { SqliteFindingStore } from './infrastructure/store/sqliteStore.ts';
import { FileSecretStore, JsonSettingsRepository, type SecretCipher } from './infrastructure/settingsFiles.ts';
import { JiraDataCenter } from './infrastructure/tracker/index.ts';
import { readWorkbook } from './infrastructure/xlsx/index.ts';

export interface CoreOptions {
  readonly dataDir: string;
  readonly cipher: SecretCipher;
  /** The transport used when settings say "system" (desktop: Chromium's network stack). */
  readonly systemTransport?: HttpTransport;
  /** Extra facts for Diagnostics › Environment (app version, Electron version...). */
  readonly environment?: Record<string, unknown>;
  /** Write warnings to stderr too (development). */
  readonly console?: boolean;
  /** Where the Word compare script is (packaged apps move it). */
  readonly wordScriptPath?: string;
}

export interface ComposedCore {
  readonly core: CoreService;
  readonly ring: RingSink;
  /** Writes buffered log lines; call before exit. */
  readonly flushLogs: () => void;
  readonly close: () => void;
}

const authOf = async (kind: Settings['tracker']['authKind'], username: string, secrets: SecretStore, prefix: 'tracker' | 'codeHost'): Promise<HttpAuth> => {
  if (kind === 'none') return { kind: 'none' };
  if (kind === 'basic') {
    const password = await secrets.get(`${prefix}.password`);
    if (!username || !password) throw new AppError('E-CFG-003', `${prefix === 'tracker' ? 'Issue tracker' : 'Code host'} user name or password is not set`);
    return { kind: 'basic', username, password };
  }
  const token = await secrets.get(`${prefix}.token`);
  if (!token) throw new AppError('E-CFG-003', `${prefix === 'tracker' ? 'Issue tracker' : 'Code host'} access token is not set`);
  return { kind: 'bearer', token };
};

export const composeCore = (options: CoreOptions): ComposedCore => {
  const logsDir = path.join(options.dataDir, 'logs');
  const jsonl = new JsonlSink(logsDir);
  const sqlite = new SqliteLogSink(path.join(logsDir, 'logs.sqlite'));
  const ring = new RingSink();
  const sinks: Sink[] = [jsonl.sink, sqlite.sink, ring.sink];
  if (options.console) sinks.push(consoleSink(LEVELS.warn));
  configureLogging(sinks, 'debug');
  const flushLogs = (): void => {
    jsonl.flush();
    sqlite.flush();
  };

  const settings = new JsonSettingsRepository(path.join(options.dataDir, 'settings.json'));
  const secrets = new FileSecretStore(path.join(options.dataDir, 'secrets.json'), options.cipher);
  let documentFilter: Settings['documents'] = { include: ['*.docx'], exclude: ['~$*'] };
  const store = new SqliteFindingStore(path.join(options.dataDir, 'data.sqlite'), () => documentFilter);
  const artifacts = new FileArtifactStore(options.dataDir);

  // Documents a reset could not delete because Word had them open go now: with no finding stored,
  // no stored document belongs to anything.
  if (store.counts().findings === 0) void artifacts.clear();

  const transportFor = (current: Settings): HttpTransport => {
    if (current.network.transport === 'system' && options.systemTransport && !current.network.caFile && current.network.verifyTls) return options.systemTransport;
    return new NodeTransport({ caFile: current.network.caFile, verifyTls: current.network.verifyTls });
  };

  const adapters: AdapterFactory = {
    tracker: async (current, store_) => {
      documentFilter = current.documents;
      if (!current.tracker.baseUrl) throw new AppError('E-CFG-001', 'issue tracker URL is not set');
      const http = new HttpClient({
        baseUrl: current.tracker.baseUrl, auth: await authOf(current.tracker.authKind, current.tracker.username, store_, 'tracker'),
        transport: transportFor(current), component: 'tracker', codePrefix: 'TRK', timeoutMs: current.tracker.timeoutMs, retries: current.tracker.retries,
      });
      return new JiraDataCenter(http, { devApplicationTypes: current.tracker.devApplicationTypes });
    },
    codeHost: async (current, store_) => {
      documentFilter = current.documents;
      if (!current.codeHost.baseUrl) throw new AppError('E-CFG-001', 'code host URL is not set');
      const http = new HttpClient({
        baseUrl: current.codeHost.baseUrl, auth: await authOf(current.codeHost.authKind, current.codeHost.username, store_, 'codeHost'),
        transport: transportFor(current), component: 'host', codePrefix: 'HOST', timeoutMs: current.codeHost.timeoutMs, retries: current.codeHost.retries,
      });
      return new BitbucketServer(http, {});
    },
  };

  const engines: RedlineEngine[] = [
    new WordRedlineEngine(options.wordScriptPath ? { scriptPath: options.wordScriptPath } : {}),
    new OpenXmlRedlineEngine(),
  ];

  const core = new CoreService({
    settings,
    secrets,
    store,
    artifacts,
    adapters,
    engines,
    reader: new DocxTrackedChangeReader(),
    // Merged cells are NOT filled: a merged No cell spans the rows of one item, and the review
    // parser joins the rows below a number into that item.
    workbooks: { read: async (bytes) => (await readWorkbook(bytes)).sheets.map((s) => ({ name: s.name, hidden: s.hidden, rows: s.rows })) },
    activityWriter: new DocxChangeActivityWriter(),
    exportFolder: new DiskExportFolder(),
    documentText: new DocxTextReader(),
    investigationFile: new JsonInvestigationFile(path.join(options.dataDir, 'investigation.json')),
    investigator: (current) => new OpencodeInvestigator(current.investigation),
    empty: { emptyOf: (bytes) => makeEmptyBase(bytes) },
    clock: { nowIso: () => new Date().toISOString() },
    diagnostics: new LogDiagnostics(path.join(logsDir, 'logs.sqlite'), logsDir, flushLogs),
    environment: () => ({
      ...options.environment,
      node: process.versions.node,
      platform: `${process.platform} ${os.release()} ${process.arch}`,
      dataDir: options.dataDir,
      pid: process.pid,
    }),
  });

  getLogger('app').info('core.composed', 'Core started', { dataDir: options.dataDir, ...options.environment });
  void settings.load().then((s) => { documentFilter = s.documents; configureLogging(sinks, s.logging.level as LevelName); }).catch(() => {
    // An unreadable settings file is reported when it is used; logging stays at debug meanwhile.
  });

  return {
    core,
    ring,
    flushLogs,
    close: () => {
      core.close();
      flushLogs();
      store.close();
      sqlite.close();
      jsonl.close();
    },
  };
};
