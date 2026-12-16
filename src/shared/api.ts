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
import type { ConnectionReport, SettingsView } from '../core/application/coreService.ts';
import type { JobView } from '../core/application/jobs.ts';
import type { CommitView, DocumentChangeView, FindingDetail, FindingList, FindingRow } from '../core/application/views.ts';
import type { Activity, ChangeItem, PullRequest, Segment } from '../core/domain/models.ts';
import type { ErrorView } from '../core/errors.ts';
import type { QueryResult } from '../core/observability/query.ts';

export type Result<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: ErrorView };

const artifactRef = z.object({ digest: z.string().regex(/^[0-9a-f]{64}$/), size: z.number().int().nonnegative(), suffix: z.string().regex(/^\.[a-z0-9]{1,8}$/i) });
const repoRef = z.object({ projectKey: z.string().min(1), slug: z.string().min(1), name: z.string(), url: z.string() });
const issueKey = z.string().regex(/^[A-Z][A-Z0-9_]*-\d+$/);
const secretValue = z.string().max(4096).nullable().optional();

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
  diagnostics: QueryResult;
  environment: Record<string, unknown>;
  recentLogs: readonly RecentLog[];
  openArtifact: { readonly opened: string };
  saveArtifactAs: { readonly saved: string | null };
  openExternal: { readonly opened: boolean };
  logFromWindow: null;
}

export { INVOKE_CHANNEL, JOB_CHANNEL } from './channels.ts';

/** What the preload script exposes as `window.bts`. */
export interface BtsBridge {
  invoke<M extends Method>(method: M, ...args: Args<M>): Promise<Result<Answers[M]>>;
  onJob(listener: (job: JobView) => void): () => void;
  /** Facts the window needs before its first call (platform for key labels). */
  readonly platform: string;
}

export type { Activity, ChangeItem, CommitView, ConnectionReport, DocumentChangeView, ErrorView, FindingDetail, FindingList, FindingRow, JobView, PullRequest, QueryResult, Segment, SettingsView };
