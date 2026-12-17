/**
 * The core's one entry point. The desktop main process (src/main) calls these methods from
 * its IPC handlers; tests call them directly. Nothing here knows about Electron.
 *
 * Adapters (tracker, code host) are built from the current settings at the start of every
 * operation, so a settings change applies to the next operation without a restart.
 */

import { randomUUID } from 'node:crypto';
import type { ArtifactRef, ArtifactStore, Clock, CodeHost, ChangeActivityWriter, EngineAvailability, DocumentTextReader, ExportFolder, InvestigationFile, Investigator, IssueTracker, RedlineEngine, TrackedChangeReader, WorkbookReader } from './ports.ts';
import type { CandidateReason } from '../domain/commitCandidates.ts';
import type { RepoRef } from '../domain/models.ts';
import { linkCommit, lookInActivity, readPastedLinks, searchCodeHost, unlinkCommits, type CandidateResult, type CandidateSearch, type CommitId, type LinkDeps, type NamedResult, type UnlinkResult } from './commitLinks.ts';
import { enteredItems, investigateChanges, type InvestigationMode } from './investigateChanges.ts';
import { InvestigationBoard, isSavedInvestigation, type InvestigationLive, type InvestigationView } from './investigationBoard.ts';
import { rescuedInvestigation } from './investigationRescue.ts';
import { ItemIndex } from './itemIndex.ts';
import { exportActivity, exportList, type ExportList, type ExportResult } from './exportActivity.ts';
import { importReview, previewReviewImport, type ReviewImportOptions, type ReviewImportPreview } from './reviewImport.ts';
import { reviewList, type ReviewList } from './reviewList.ts';
import type { ItemRef } from '../domain/itemAssignment.ts';
import { aiFocus, aiList, assignChange, type AiFocus, type AiList } from './aiView.ts';
import type { ReviewImportSummary, SkippedHit, StoreCounts } from './findingStore.ts';
import { AppError, asAppError, type ErrorView } from '../errors.ts';
import { currentRef, getLogger, trace } from '../observability/log.ts';
import type { QueryResult } from '../observability/query.ts';
import { buildDocumentChanges, type EmptyDocumentFactory, type ManualRange } from './buildDocumentChanges.ts';
import { discoverFindings } from './discoverFindings.ts';
import type { FindingStore } from './findingStore.ts';
import { JobRunner, type JobView } from './jobs.ts';
import { missingSettings, SECRET_NAMES, settingsSchema, type SecretName, type SecretStore, type Settings, type SettingsRepository } from './settings.ts';
import { syncFinding } from './syncFinding.ts';
import type { FindingDetail, FindingList, FindingListQuery } from './views.ts';

const log = getLogger('core');

/** Builds the remote adapters from settings and secrets (implemented in composition). */
export interface AdapterFactory {
  tracker(settings: Settings, secrets: SecretStore): Promise<IssueTracker>;
  codeHost(settings: Settings, secrets: SecretStore): Promise<CodeHost>;
}

/** Reads the log database for the Diagnostics screen. */
export interface DiagnosticsSource {
  query(text: string): QueryResult;
  /** Where the logs are, how big, how many lines; shown in Diagnostics. */
  describe(): Record<string, unknown>;
}

export interface CoreDeps {
  readonly settings: SettingsRepository;
  readonly secrets: SecretStore;
  readonly store: FindingStore;
  readonly artifacts: ArtifactStore;
  readonly adapters: AdapterFactory;
  readonly engines: readonly RedlineEngine[];
  readonly reader: TrackedChangeReader;
  readonly workbooks: WorkbookReader;
  readonly activityWriter: ChangeActivityWriter;
  readonly exportFolder: ExportFolder;
  readonly documentText: DocumentTextReader;
  readonly investigationFile: InvestigationFile;
  /** The local agent as the settings name it. */
  readonly investigator: (settings: Settings) => Investigator;
  readonly empty: EmptyDocumentFactory;
  readonly clock: Clock;
  readonly diagnostics: DiagnosticsSource;
  /** Versions, platform and paths for the Diagnostics "Environment" panel. */
  readonly environment: () => Record<string, unknown>;
}

export interface SettingsView {
  readonly settings: Settings;
  /** Which secrets are set; values never leave the main process. */
  readonly secretsSet: Readonly<Record<SecretName, boolean>>;
  readonly location: string;
  readonly protection: string;
  readonly missing: readonly string[];
}

export interface CheckResult {
  readonly ok: boolean;
  readonly info: Record<string, unknown> | null;
  readonly error: ErrorView | null;
}

export interface ConnectionReport {
  readonly tracker: CheckResult;
  readonly codeHost: CheckResult;
  readonly engines: readonly (EngineAvailability & { readonly name: string })[];
  readonly investigator: EngineAvailability;
  readonly ref: string;
}

export type JobRequest =
  | { readonly kind: 'discover' }
  | { readonly kind: 'sync'; readonly keys: readonly string[] }
  | { readonly kind: 'compare'; readonly keys: readonly string[] }
  | { readonly kind: 'compareManual'; readonly key: string; readonly range: ManualRange }
  /** Discover, then sync and compare the given keys (all when empty). */
  | { readonly kind: 'refresh'; readonly keys: readonly string[] };

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

/** A file the user picked, held in memory until it is imported (or 30 minutes pass). */
interface StagedFile {
  readonly name: string;
  readonly bytes: Uint8Array;
  readonly at: number;
}

export interface ResetResult {
  readonly deleted: StoreCounts;
  /** Stored documents another program has open; nothing shows them any more. */
  readonly filesLeft: number;
}

export interface ModelTest {
  /** From the question to the model's first word; null: none came. */
  readonly firstWordMs: number | null;
  readonly totalMs: number;
  readonly error: ErrorView | null;
}

const MODEL_TEST_MS = 180_000;
/** Changes come in bursts; one write follows them. */
const SAVE_DELAY_MS = 500;
const STAGED_FILE_MS = 30 * 60_000;

export class CoreService {
  readonly jobs = new JobRunner();
  private readonly deps: CoreDeps;
  private readonly staged = new Map<string, StagedFile>();
  /** Results of this session's exports by job id. */
  private readonly exports = new Map<number, ExportResult>();
  /** The latest investigation, written to its file a moment after each change. */
  private readonly investigation = new InvestigationBoard();
  private investigating: AbortController | null = null;
  private agent: Investigator | null = null;
  private noteStep: (words: string) => void = () => undefined;
  private saving: ReturnType<typeof setTimeout> | null = null;

  constructor(deps: CoreDeps) {
    this.deps = deps;
    const saved = deps.investigationFile.read();
    if (isSavedInvestigation(saved)) this.investigation.load(saved);
    this.investigation.onChange = (words) => {
      if (words) this.noteStep(words);
      this.saving ??= setTimeout(() => this.saveInvestigation(), SAVE_DELAY_MS);
    };
  }

  private saveInvestigation(): void {
    if (this.saving) clearTimeout(this.saving);
    this.saving = null;
    if (this.investigation.view().documents.length) this.deps.investigationFile.write(this.investigation.dump());
    else this.deps.investigationFile.clear();
  }

  /** Stops what must not outlive the app and writes what is not on disk yet. */
  close(): void {
    this.stopInvestigation();
    this.agent?.close();
    if (this.saving) this.saveInvestigation();
  }

  // ---------------------------------------------------------------- settings

  async settingsView(): Promise<SettingsView> {
    const settings = await this.deps.settings.load();
    const secretsSet = {} as Record<SecretName, boolean>;
    for (const name of SECRET_NAMES) secretsSet[name] = Boolean(await this.deps.secrets.get(name));
    return { settings, secretsSet, location: this.deps.settings.location, protection: this.deps.secrets.protection, missing: missingSettings(settings) };
  }

  /** `secrets`: a value sets it, null clears it, an absent name keeps it. */
  async saveSettings(input: unknown, secrets: Partial<Record<SecretName, string | null>>): Promise<SettingsView> {
    return trace('settings.save', {}, async () => {
      const parsed = settingsSchema.safeParse(input);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new AppError('E-CFG-002', `${issue?.path.join('.') ?? 'settings'}: ${issue?.message ?? 'invalid'}`);
      }
      await this.deps.settings.save(parsed.data);
      for (const [name, value] of Object.entries(secrets) as [SecretName, string | null | undefined][]) {
        if (value !== undefined) await this.deps.secrets.set(name, value);
      }
      log.info('settings.saved', 'Settings saved', { secretsChanged: Object.keys(secrets) });
      return this.settingsView();
    });
  }

  async testConnections(): Promise<ConnectionReport> {
    return trace('connections.test', {}, async (ctx) => {
      const settings = await this.deps.settings.load();
      const check = async (build: () => Promise<{ check(): Promise<Record<string, unknown>> }>): Promise<CheckResult> => {
        try {
          const info = await (await build()).check();
          return { ok: true, info, error: null };
        } catch (error) {
          const app = asAppError(error);
          log.error('connections.failed', app.spec.title, {}, error);
          return { ok: false, info: null, error: app.view(ctx.ref) };
        }
      };
      const tracker = await check(() => this.deps.adapters.tracker(settings, this.deps.secrets));
      const codeHost = await check(() => this.deps.adapters.codeHost(settings, this.deps.secrets));
      const engines = await Promise.all(this.deps.engines.map(async (e) => ({ name: e.name, ...(await e.availability()) })));
      const investigator = await this.deps.investigator(settings).availability();
      log.info('connections.tested', 'Connection test finished', { tracker: tracker.ok, codeHost: codeHost.ok, investigator: investigator.reason, engines: engines.map((e) => `${e.name}:${e.available}`) });
      return { tracker, codeHost, engines, investigator, ref: ctx.ref };
    });
  }

  // ---------------------------------------------------------------- reads

  listFindings(query: FindingListQuery): FindingList {
    return this.deps.store.listFindings(query);
  }

  findingDetail(key: string): FindingDetail {
    const detail = this.deps.store.findingDetail(key);
    if (!detail) throw new AppError('E-APP-404', `finding ${key}`);
    return detail;
  }

  /** The search hits the last listing skipped, with the reason for each. */
  skippedHits(): SkippedHit[] {
    return this.deps.store.skippedHits();
  }

  reviewList(): ReviewList {
    return reviewList(this.deps.store);
  }

  /** The review items (AIs) of the current spreadsheet with their state. */
  async aiList(): Promise<AiList> {
    return aiList(this.deps.store, (await this.deps.settings.load()).titlePattern.itemPrefix);
  }

  /** One review item: what was asked and what changed in its section. */
  async aiFocus(docType: string, itemNo: number): Promise<AiFocus> {
    const focus = aiFocus(this.deps.store, (await this.deps.settings.load()).titlePattern.itemPrefix, docType, itemNo);
    if (!focus) throw new AppError('E-APP-404', `review item ${docType} ${itemNo}`);
    return focus;
  }

  /** The user says which review items a change belongs to (null: forget it, decide by rule). */
  async assignChange(documentId: number, seq: number, findingKeys: readonly string[], items: readonly ItemRef[] | null): Promise<void> {
    return trace('review.assign', {}, async () => {
      assignChange(this.deps.store, this.deps.clock.nowIso(), documentId, seq, findingKeys, items);
      log.info('review.assigned', 'Items chosen for a change', { documentId, seq, findings: findingKeys, items: items?.map((i) => `${i.docType}#${i.itemNo}`) ?? null });
    });
  }

  // ---------------------------------------------------------------- review spreadsheets

  /** Holds a picked file's bytes and returns a token; the window never handles paths. */
  stageFile(name: string, bytes: Uint8Array): string {
    const now = Date.now();
    for (const [token, file] of this.staged) if (now - file.at > STAGED_FILE_MS) this.staged.delete(token);
    const token = randomUUID();
    this.staged.set(token, { name, bytes, at: now });
    return token;
  }

  private stagedFile(token: string): StagedFile {
    const file = this.staged.get(token);
    if (!file) throw new AppError('E-APP-404', 'the picked file is no longer held; pick it again');
    return file;
  }

  async previewReviewImport(token: string, options: ReviewImportOptions): Promise<ReviewImportPreview> {
    return trace('review.preview', {}, async () => {
      const file = this.stagedFile(token);
      return previewReviewImport({ workbooks: this.deps.workbooks, store: this.deps.store, clock: this.deps.clock }, await this.deps.settings.load(), file.bytes, file.name, options);
    });
  }

  async importReview(token: string, options: ReviewImportOptions): Promise<ReviewImportSummary> {
    return trace('review.import', {}, async () => {
      const file = this.stagedFile(token);
      const summary = await importReview({ workbooks: this.deps.workbooks, store: this.deps.store, clock: this.deps.clock }, await this.deps.settings.load(), file.bytes, file.name, options);
      this.staged.delete(token);
      return summary;
    });
  }

  // ---------------------------------------------------------------- commits linked by hand

  private async linkDeps(): Promise<{ deps: LinkDeps; settings: Settings }> {
    const settings = await this.deps.settings.load();
    const codeHost = await this.deps.adapters.codeHost(settings, this.deps.secrets);
    return { deps: { codeHost, store: this.deps.store, clock: this.deps.clock }, settings };
  }

  /** The code host links written in the finding's description, comments and work logs. */
  async lookInActivity(key: string): Promise<NamedResult> {
    return trace('links.activity', { finding: key }, async () => {
      const { deps, settings } = await this.linkDeps();
      return lookInActivity(deps, settings, key);
    });
  }

  async searchCodeHost(key: string, search: CandidateSearch): Promise<CandidateResult> {
    return trace('links.candidates', { finding: key }, async () => {
      const { deps, settings } = await this.linkDeps();
      return searchCodeHost(deps, settings, key, search);
    });
  }

  async readPastedLinks(key: string, text: string): Promise<NamedResult> {
    return trace('links.pasted', { finding: key }, async () => {
      const { deps, settings } = await this.linkDeps();
      return readPastedLinks(deps, settings, key, text);
    });
  }

  async linkCommit(key: string, repo: RepoRef, commitId: string, score: number | null, reasons: readonly CandidateReason[]): Promise<void> {
    return trace('links.link', { finding: key }, async () => {
      await linkCommit((await this.linkDeps()).deps, key, repo, commitId, score, reasons);
    });
  }

  /** Takes hand-made links back with what they brought into the documents. When no earlier
   * compare shows the remaining commits, they are compared again at once, unless `compare` is
   * false (the caller does it when the user is done). Refused while a job runs: the job may be
   * comparing with one of the commits. */
  async unlinkCommits(key: string, commits: readonly CommitId[], compare = true): Promise<UnlinkResult> {
    return trace('links.unlink', { finding: key }, async () => {
      const running = this.jobs.current();
      if (running) throw new AppError('E-APP-409', `${running.label} is running; unlink when it has finished`, { job: running.id });
      const result = await unlinkCommits({ store: this.deps.store }, await this.deps.settings.load(), key, commits);
      if (compare && result.compareNeeded && !this.jobs.current()) this.startJob({ kind: 'compare', keys: [key] });
      return result;
    });
  }

  // ---------------------------------------------------------------- export, reset

  /** The documents whose change activity can be exported, and the findings that have none. */
  exportList(): ExportList {
    return exportList(this.deps.store);
  }

  /** Exports the documents into a folder the user chose; the job's result is `exportResult`. */
  startExport(ids: readonly string[], folder: string): JobView {
    let id = 0;
    const job = this.jobs.start('export', `Export ${plural(ids.length, 'document')}`, async (ctx) => {
      const settings = await this.deps.settings.load();
      const codeHost = await this.deps.adapters.codeHost(settings, this.deps.secrets);
      const result = await exportActivity({ ...this.documentDeps(codeHost), writer: this.deps.activityWriter, folder: this.deps.exportFolder }, settings, ids, folder, ctx, this.investigation.accepted());
      this.exports.set(id, result);
      return `${plural(result.files.filter((f) => f.file).length, 'file')} saved to ${folder}`;
    });
    id = job.id;
    return job;
  }

  exportResult(jobId: number): ExportResult | null {
    return this.exports.get(jobId) ?? null;
  }

  /** Asks the local agent whose the changes are that the rules leave open. Can be run again and
   * again: "new" replaces a document's suggestions, "continue" asks only what is left. */
  startInvestigation(ids: readonly string[], mode: InvestigationMode): JobView {
    if (this.agent) throw new AppError('E-APP-409', 'the model is being tested; try again in a moment');
    const controller = new AbortController();
    const job = this.jobs.start('investigate', `Investigate ${plural(ids.length, 'document')}`, async (ctx) => {
      this.noteStep = (words) => ctx.note(words);
      try {
        const settings = await this.deps.settings.load();
        const codeHost = await this.deps.adapters.codeHost(settings, this.deps.secrets);
        const investigator = this.deps.investigator(settings);
        this.agent = investigator;
        const deps = { ...this.documentDeps(codeHost), investigator, text: this.deps.documentText };
        return await investigateChanges(deps, settings, ids, mode, this.investigation, ctx, controller.signal);
      } catch (error) {
        // Before or outside a document (a setting, the code host's address): say so where the run is shown.
        if (this.investigation.view().state === 'running') this.investigation.end('paused', asAppError(error).view(null));
        throw error;
      } finally {
        this.agent?.close();
        this.agent = null;
        this.investigating = null;
        this.noteStep = () => undefined;
        this.saveInvestigation();
      }
    });
    this.investigating = controller;
    return job;
  }

  /** Ends the running investigation; what it found until now stays. */
  stopInvestigation(): void {
    if (!this.investigating) return;
    log.info('investigate.stop', 'The user stopped the investigation');
    this.investigating.abort();
  }

  investigationView(): InvestigationView {
    return this.investigation.view();
  }

  /** Asks the model one short question, to tell whether and how fast it answers. One small model
   * call; refused while an investigation runs. */
  async testModel(): Promise<ModelTest> {
    return trace('investigate.test_model', {}, async (ctx) => {
      if (this.agent) throw new AppError('E-APP-409', 'the investigation is asking the model already');
      const settings = await this.deps.settings.load();
      const agent = this.deps.investigator({ ...settings, investigation: { ...settings.investigation, timeoutMs: MODEL_TEST_MS } });
      this.agent = agent;
      const folder = await this.deps.artifacts.scratch();
      let askedAt = 0;
      let firstWordMs: number | null = null;
      try {
        const reply = await agent.ask({
          folder, instructions: 'You answer in one word.', prompt: 'Reply with the single word: ready', session: null, signal: new AbortController().signal, onEvent: () => undefined, onText: () => undefined,
          onLive: (state) => {
            if (state.kind === 'asked' && !askedAt) askedAt = Date.now();
            if ((state.kind === 'thinking' || state.kind === 'writing') && firstWordMs === null) firstWordMs = Date.now() - askedAt;
          },
        });
        if (reply.session) await agent.forget(folder, reply.session);
        log.info('investigate.model_tested', 'The model answered the test question', { firstWordMs, totalMs: Date.now() - askedAt });
        return { firstWordMs, totalMs: Date.now() - askedAt, error: null };
      } catch (error) {
        const app = asAppError(error);
        log.warn('investigate.model_failed', 'The model did not answer the test question', { detail: app.detail }, app.code);
        return { firstWordMs, totalMs: askedAt ? Date.now() - askedAt : 0, error: app.view(ctx.ref) };
      } finally {
        agent.close();
        this.agent = null;
        await this.deps.artifacts.release(folder);
      }
    });
  }

  /** What the model does at this moment; null when nothing is asked. */
  investigationLive(): InvestigationLive | null {
    return this.investigation.live();
  }

  useSuggestions(documentId: string, numbers: readonly number[], used: boolean): InvestigationView {
    this.investigation.use(documentId, numbers, used);
    return this.investigationView();
  }

  /** Gives a change the items the user typed in ("AI-63, 68"); null takes them back. */
  async enterItems(documentId: string, no: number, text: string | null): Promise<InvestigationView> {
    if (text === null) this.investigation.enter(documentId, no, null);
    else {
      const { itemPrefix } = (await this.deps.settings.load()).titlePattern;
      const path = documentId.split('\n')[1] ?? '';
      const entered = enteredItems(new ItemIndex(this.deps.store), itemPrefix, path, this.investigation.candidatesOf(documentId, no), text);
      this.investigation.enter(documentId, no, entered);
      log.info('investigate.entered', 'The user gave a change its items', { path, suggestion: no, items: entered.items.length });
    }
    return this.investigationView();
  }

  /** Drops the investigation with everything the user ticked and typed in. */
  discardInvestigation(): InvestigationView {
    if (this.investigating) throw new AppError('E-APP-409', 'the investigation is running; stop it first');
    this.investigation.clear();
    log.info('investigate.discarded', 'The user discarded the investigation');
    return this.investigationView();
  }

  /** Takes in what an older app showed (investigationRescue.ts); only when there is none here. */
  async restoreInvestigation(text: string): Promise<InvestigationView> {
    if (this.investigation.view().documents.length) throw new AppError('E-APP-409', 'there is an investigation already');
    const { itemPrefix } = (await this.deps.settings.load()).titlePattern;
    this.investigation.load(rescuedInvestigation(text, new ItemIndex(this.deps.store), itemPrefix, this.deps.clock.nowIso()));
    this.saveInvestigation();
    const view = this.investigationView();
    log.info('investigate.restored', 'An investigation of the app before its update was taken over', { documents: view.documents.length, suggestions: view.documents.reduce((n, d) => n + d.suggestions.length, 0) });
    return view;
  }

  async investigatorAvailability(): Promise<EngineAvailability> {
    return this.deps.investigator(await this.deps.settings.load()).availability();
  }

  storeCounts(): StoreCounts {
    return this.deps.store.counts();
  }

  /** Deletes every finding, review item, imported spreadsheet and stored document version.
   * Settings, credentials and logs stay. Refused while a job runs. A document open in Word cannot be
   * deleted on Windows: it is counted, and goes at the next start (composition.ts). */
  async reset(): Promise<ResetResult> {
    return trace('data.reset', {}, async () => {
      const running = this.jobs.current();
      if (running) throw new AppError('E-APP-409', `${running.label} is running`, { job: running.id });
      const deleted = this.deps.store.counts();
      this.deps.store.clearAll();
      const filesLeft = await this.deps.artifacts.clear();
      this.staged.clear();
      this.exports.clear();
      this.investigation.clear();
      log.warn('data.reset', 'All findings, review items and documents deleted by the user', { ...deleted, filesLeft });
      return { deleted, filesLeft };
    });
  }

  artifactPath(ref: ArtifactRef): string {
    return this.deps.artifacts.pathOf(ref);
  }

  diagnostics(query: string): QueryResult {
    return this.deps.diagnostics.query(query);
  }

  environment(): Record<string, unknown> {
    return { ...this.deps.environment(), logs: this.deps.diagnostics.describe(), settingsFile: this.deps.settings.location, secrets: this.deps.secrets.protection };
  }

  // ---------------------------------------------------------------- jobs

  startJob(request: JobRequest): JobView {
    switch (request.kind) {
      case 'discover':
        return this.jobs.start('discover', 'List findings', async (ctx) => {
          ctx.step('Searching the issue tracker');
          const settings = await this.deps.settings.load();
          const tracker = await this.deps.adapters.tracker(settings, this.deps.secrets);
          const result = await discoverFindings({ tracker, store: this.deps.store, clock: this.deps.clock }, settings);
          return `${plural(result.matched, 'finding')} listed; ${result.rejected.length} other hits skipped`;
        });
      case 'sync':
        return this.jobs.start('sync', `Sync ${plural(request.keys.length, 'finding')}`, (ctx) => this.syncKeys(ctx, request.keys, false));
      case 'compare':
        return this.jobs.start('compare', `Compare documents of ${plural(request.keys.length, 'finding')}`, (ctx) => this.compareKeys(ctx, request.keys));
      case 'compareManual':
        return this.jobs.start('compare', `Compare ${request.range.path}`, async (ctx) => {
          ctx.step('Comparing chosen versions', 1);
          const settings = await this.deps.settings.load();
          const codeHost = await this.deps.adapters.codeHost(settings, this.deps.secrets);
          const result = await buildDocumentChanges(this.documentDeps(codeHost), settings, request.key, request.range);
          ctx.advance(request.key);
          return `${plural(result.documents.length, 'document')} compared`;
        });
      case 'refresh':
        return this.jobs.start('refresh', request.keys.length ? `Refresh ${plural(request.keys.length, 'finding')}` : 'Refresh all findings', async (ctx) => {
          ctx.step('Searching the issue tracker');
          const settings = await this.deps.settings.load();
          const tracker = await this.deps.adapters.tracker(settings, this.deps.secrets);
          await discoverFindings({ tracker, store: this.deps.store, clock: this.deps.clock }, settings);
          const keys = request.keys.length ? request.keys : this.deps.store.findingKeys();
          return this.syncKeys(ctx, keys, true);
        });
      default: {
        const never: never = request;
        throw new AppError('E-APP-400', `unknown job ${JSON.stringify(never)}`);
      }
    }
  }

  private documentDeps(codeHost: CodeHost) {
    return { codeHost, store: this.deps.store, artifacts: this.deps.artifacts, engines: this.deps.engines, reader: this.deps.reader, empty: this.deps.empty, clock: this.deps.clock };
  }

  private async syncKeys(ctx: Parameters<Parameters<JobRunner['start']>[2]>[0], keys: readonly string[], thenCompare: boolean): Promise<string> {
    const settings = await this.deps.settings.load();
    const tracker = await this.deps.adapters.tracker(settings, this.deps.secrets);
    const codeHost = await this.deps.adapters.codeHost(settings, this.deps.secrets);
    ctx.step(thenCompare ? 'Syncing and comparing' : 'Syncing', keys.length);
    let ok = 0;
    for (const key of keys) {
      try {
        await syncFinding({ tracker, codeHost, store: this.deps.store, clock: this.deps.clock }, settings, key);
        if (thenCompare) await buildDocumentChanges(this.documentDeps(codeHost), settings, key);
        this.deps.store.setLastError(key, null);
        ok++;
      } catch (error) {
        ctx.fail(key, error);
        this.deps.store.setLastError(key, asAppError(error).view(currentRef()));
      }
      ctx.advance(key);
    }
    return `${ok} of ${plural(keys.length, 'finding')} synced${thenCompare ? ' and compared' : ''}`;
  }

  private async compareKeys(ctx: Parameters<Parameters<JobRunner['start']>[2]>[0], keys: readonly string[]): Promise<string> {
    const settings = await this.deps.settings.load();
    const codeHost = await this.deps.adapters.codeHost(settings, this.deps.secrets);
    ctx.step('Comparing documents', keys.length);
    let documents = 0;
    let failed = 0;
    for (const key of keys) {
      try {
        const result = await buildDocumentChanges(this.documentDeps(codeHost), settings, key);
        documents += result.documents.length;
        failed += result.documents.filter((d) => d.status === 'failed').length;
      } catch (error) {
        ctx.fail(key, error);
      }
      ctx.advance(key);
    }
    return `${plural(documents, 'document')} compared${failed ? `, ${failed} failed` : ''}`;
  }
}
