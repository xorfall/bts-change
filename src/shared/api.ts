/**
 * The contract between the window (renderer) and the main process.
 *
 * The renderer calls `window.bts.<method>(...)` (exposed by src/preload/preload.ts). Every call
 * goes over one IPC channel, is validated in src/main/ipc.ts with the zod schema below, and
 * answers a `Result`: errors never cross IPC as exceptions (they would lose their code).
 *
 * To add a call: add its argument schema to `REQUESTS`, its answer type to `Answers`, a
 * handler in src/main/ipc.ts, and use it from the renderer through `api()` in
 * src/renderer/lib/api.ts.
 *
 * This file is imported by both sides; it may import only types from the core and zod.
 */

import { z } from 'zod';
import type { EngineAvailability } from '../core/application/ports.ts';
import type { ConnectionReport, ModelTest, ResetResult, SettingsView } from '../core/application/coreService.ts';
import type { CandidateResult, NamedResult, UnlinkResult } from '../core/application/commitLinks.ts';
import type { InvestigatedDocument, InvestigationLive, InvestigationStep, InvestigationView, NamedItem, Suggestion } from '../core/application/investigationBoard.ts';
import type { ExportList, ExportResult } from '../core/application/exportActivity.ts';
import type { ReviewImportSummary, SkippedHit, StoreCounts } from '../core/application/findingStore.ts';
import type { ReviewImportPreview } from '../core/application/reviewImport.ts';
import type { Citation, ReviewList, ReviewRow } from '../core/application/reviewList.ts';
import type { AiFocus, AiList, AiRow, MatchedChange } from '../core/application/aiView.ts';
import type { JobView } from '../core/application/jobs.ts';
import type { CommitView, DocumentChangeView, FindingDetail, FindingList, FindingRow } from '../core/application/views.ts';
import type { Assignment, ItemRef } from '../core/domain/itemAssignment.ts';
import type { Activity, ChangeItem, PullRequest, Segment } from '../core/domain/models.ts';
import type { ErrorView } from '../core/errors.ts';
import type { QueryResult } from '../core/observability/query.ts';

export type Result<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: ErrorView };

const artifactRef = z.object({ digest: z.string().regex(/^[0-9a-f]{64}$/), size: z.number().int().nonnegative(), suffix: z.string().regex(/^\.[a-z0-9]{1,8}$/i) });
const repoRef = z.object({ projectKey: z.string().min(1), slug: z.string().min(1), name: z.string(), url: z.string() });
const issueKey = z.string().regex(/^[A-Z][A-Z0-9_]*-\d+$/);
const jobId = z.number().int().positive();
const secretValue = z.string().max(4096).nullable().optional();
const fieldIndex = z.number().int().min(0).max(16_383).nullable();
const importOptions = z.object({
  sheet: z.string().max(200).optional(),
  headerRow: z.number().int().min(0).max(200_000).optional(),
  fields: z.object({
    no: fieldIndex.optional(), project: fieldIndex.optional(), documentName: fieldIndex.optional(), documentNumber: fieldIndex.optional(),
    reviewer: fieldIndex.optional(), section: fieldIndex.optional(), comment: fieldIndex.optional(), response: fieldIndex.optional(),
  }).strict().optional(),
  docType: z.string().max(50).optional(),
}).strict();
const reason = z.object({ points: z.number().int(), words: z.string().max(300) });

export const REQUESTS = {
  settings: z.tuple([]),
  saveSettings: z.tuple([z.object({
    settings: z.unknown(),
    secrets: z.object({
      'tracker.token': secretValue, 'tracker.password': secretValue, 'codeHost.token': secretValue, 'codeHost.password': secretValue,
    }).strict(),
  })]),
  testConnections: z.tuple([]),
  listFindings: z.tuple([z.object({
    text: z.string().max(200).optional(),
    docTypes: z.array(z.string()).max(50).optional(),
    statuses: z.array(z.string()).max(50).optional(),
    synced: z.enum(['all', 'synced', 'unsynced']).optional(),
    commits: z.enum(['all', 'with', 'without']).optional(),
    documentState: z.enum(['all', 'none', 'ready', 'partial', 'failed']).optional(),
    sort: z.enum(['updated', 'key', 'item']).optional(),
  })]),
  findingDetail: z.tuple([issueKey]),
  startJob: z.tuple([z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('discover') }),
    z.object({ kind: z.literal('sync'), keys: z.array(issueKey).min(1).max(5000) }),
    z.object({ kind: z.literal('compare'), keys: z.array(issueKey).min(1).max(5000) }),
    z.object({ kind: z.literal('refresh'), keys: z.array(issueKey).max(5000) }),
    z.object({ kind: z.literal('compareManual'), key: issueKey, range: z.object({ repo: repoRef, path: z.string().min(1), baseCommit: z.string().regex(/^[0-9a-f]{7,64}$/i).nullable(), headCommit: z.string().regex(/^[0-9a-f]{7,64}$/i) }) }),
  ])]),
  jobs: z.tuple([]),
  skippedHits: z.tuple([]),
  reviewList: z.tuple([]),
  aiList: z.tuple([]),
  aiFocus: z.tuple([z.string().max(50), z.number().int().min(0).max(1_000_000)]),
  /** A change of a compared document (its id and the change's seq), the findings whose comparison
   * holds it, and the items it belongs to (null: forget the choice). */
  assignChange: z.tuple([z.number().int().positive(), z.number().int().positive(), z.array(issueKey).min(1).max(50),
    z.array(z.object({ docType: z.string().max(50), itemNo: z.number().int().min(0).max(1_000_000) }).strict()).max(200).nullable()]),
  pickReviewFile: z.tuple([]),
  previewReviewImport: z.tuple([z.string().uuid(), importOptions]),
  importReview: z.tuple([z.string().uuid(), importOptions]),
  lookInActivity: z.tuple([issueKey]),
  readPastedLinks: z.tuple([issueKey, z.string().max(20_000)]),
  searchCodeHost: z.tuple([issueKey, z.object({
    repos: z.array(z.string().max(200)).max(100).optional(),
    path: z.string().max(1000).nullable().optional(),
    lookBackDays: z.number().int().min(0).max(3650).optional(),
    message: z.string().max(200).optional(),
  }).strict()]),
  linkCommit: z.tuple([issueKey, repoRef, z.string().regex(/^[0-9a-f]{7,64}$/i), z.number().int().nullable(), z.array(reason).max(50)]),
  /** The commits, and whether to compare again at once when that is needed. */
  unlinkCommits: z.tuple([issueKey, z.array(z.object({ repo: z.string().max(200), id: z.string().regex(/^[0-9a-f]{7,64}$/i) }).strict()).min(1).max(1000), z.boolean()]),
  storeCounts: z.tuple([]),
  reset: z.tuple([]),
  exportList: z.tuple([]),
  /** Asks for the folder (a system dialog), then starts the job; null when cancelled. */
  startExport: z.tuple([z.array(z.string().min(3).max(2000)).min(1).max(500)]),
  exportResult: z.tuple([jobId]),
  /** Whether the local agent can be used, with the reason. */
  investigator: z.tuple([]),
  startInvestigation: z.tuple([z.array(z.string().min(3).max(2000)).min(1).max(500), z.enum(['new', 'continue'])]),
  stopInvestigation: z.tuple([]),
  investigation: z.tuple([]),
  /** Read again and again while the investigation is looked at: it changes with every word. */
  investigationLive: z.tuple([]),
  /** One short question to the model: does it answer, and how fast? */
  testModel: z.tuple([]),
  /** Ticks (true) or unticks suggestions of one document by their numbers. */
  useSuggestions: z.tuple([z.string().min(3).max(2000), z.array(z.number().int().positive()).min(1).max(20_000), z.boolean()]),
  discardInvestigation: z.tuple([]),
  /** What an older app showed, as the window copied it (src/renderer/lib/rescue.ts). */
  restoreInvestigation: z.tuple([z.string().max(100_000_000)]),
  /** The items the user types in for one suggestion ("AI-63, 68"); null takes them back. */
  enterItems: z.tuple([z.string().min(3).max(2000), z.number().int().positive(), z.string().max(500).nullable()]),
  openExportFolder: z.tuple([jobId]),
  diagnostics: z.tuple([z.string().max(2000)]),
  environment: z.tuple([]),
  recentLogs: z.tuple([z.number().int().min(1).max(2000)]),
  openArtifact: z.tuple([artifactRef]),
  saveArtifactAs: z.tuple([artifactRef, z.string().max(200)]),
  openExternal: z.tuple([z.string().url()]),
  logFromWindow: z.tuple([z.enum(['debug', 'info', 'warn', 'error']), z.string().max(100), z.string().max(4000), z.record(z.string(), z.unknown())]),
} as const;

export type Method = keyof typeof REQUESTS;
export type Args<M extends Method> = z.infer<(typeof REQUESTS)[M]>;

export interface RecentLog {
  readonly ts: string;
  readonly lvl: number;
  readonly comp: string;
  readonly event: string;
  readonly msg: string;
  readonly ref: string | null;
  readonly code: string | null;
  readonly finding: string | null;
  readonly durMs: number | null;
}

export interface Answers {
  settings: SettingsView;
  saveSettings: SettingsView;
  testConnections: ConnectionReport;
  listFindings: FindingList;
  findingDetail: FindingDetail;
  startJob: JobView;
  jobs: { readonly current: JobView | null; readonly history: readonly JobView[] };
  skippedHits: readonly SkippedHit[];
  reviewList: ReviewList;
  aiList: AiList;
  aiFocus: AiFocus;
  assignChange: null;
  pickReviewFile: { readonly token: string; readonly fileName: string } | null;
  previewReviewImport: ReviewImportPreview;
  importReview: ReviewImportSummary;
  lookInActivity: NamedResult;
  readPastedLinks: NamedResult;
  searchCodeHost: CandidateResult;
  linkCommit: null;
  unlinkCommits: UnlinkResult;
  storeCounts: StoreCounts;
  reset: ResetResult;
  exportList: ExportList;
  startExport: JobView | null;
  exportResult: ExportResult | null;
  investigator: EngineAvailability;
  startInvestigation: JobView;
  stopInvestigation: null;
  investigation: InvestigationView;
  investigationLive: InvestigationLive | null;
  testModel: ModelTest;
  useSuggestions: InvestigationView;
  enterItems: InvestigationView;
  discardInvestigation: InvestigationView;
  restoreInvestigation: InvestigationView;
  openExportFolder: { readonly opened: string };
  diagnostics: QueryResult;
  environment: Record<string, unknown>;
  recentLogs: readonly RecentLog[];
  openArtifact: { readonly opened: string };
  saveArtifactAs: { readonly saved: string | null };
  openExternal: { readonly opened: boolean };
  logFromWindow: null;
}

export { INVOKE_CHANNEL, JOB_CHANNEL, NAV_CHANNEL } from './channels.ts';

/** What the preload script exposes as `window.bts`. */
export interface BtsBridge {
  invoke<M extends Method>(method: M, ...args: Args<M>): Promise<Result<Answers[M]>>;
  onJob(listener: (job: JobView) => void): () => void;
  /** Navigation commands from the system (Windows' browser-back command): "back". */
  onNavigate(listener: (command: 'back') => void): () => void;
  /** Facts the window needs before its first call (platform for key labels). */
  readonly platform: string;
}

export type { Assignment, ItemRef };
export type { AiFocus, AiList, AiRow, MatchedChange };
export type { EngineAvailability, InvestigatedDocument, InvestigationLive, InvestigationStep, InvestigationView, ModelTest, NamedItem, Suggestion };
export type { ExportList, ExportResult, NamedResult, StoreCounts };
export type { CandidateResult, Citation, ReviewImportPreview, ReviewImportSummary, ReviewList, ReviewRow, SkippedHit };
export type { Activity, ChangeItem, CommitView, ConnectionReport, DocumentChangeView, ErrorView, FindingDetail, FindingList, FindingRow, JobView, PullRequest, QueryResult, Segment, SettingsView };
