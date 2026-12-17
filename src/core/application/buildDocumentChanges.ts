/**
 * Use case: for one finding, compare every document its commits changed, start vs end.
 *
 * For each planned range (domain/ranges.ts):
 *   base = first parent of the earliest linked commit that touched the file (none if added)
 *   head = latest linked commit that touched the file (none if deleted)
 * then: find foreign commits in between (changes of other work inside the same comparison),
 * fetch both versions, store them, ask the compare engine for a tracked-changes .docx, read
 * that back as structured change items and store everything. A manual range (chosen by the
 * user) skips planning.
 *
 * Every compare is kept; the newest per document is the current one. A failure stores a
 * failed record with its error code, so the UI can show what went wrong and when.
 */

import { changeStatsOf } from '../domain/changeStats.ts';
import { repoKey, type Commit, type DocumentRange, type RepoRef } from '../domain/models.ts';
import { planRanges, type PlannedRange } from '../domain/ranges.ts';
import { AppError, asAppError } from '../errors.ts';
import { currentRef, getLogger, withBaggage } from '../observability/log.ts';
import type { DocumentChangeRecord, FindingStore } from './findingStore.ts';
import type { ArtifactRef, ArtifactStore, Clock, CodeHost, RedlineEngine, TrackedChangeReader } from './ports.ts';
import type { Settings } from './settings.ts';

const log = getLogger('documents');

/** Makes a document with the same package but an empty body (stand-in for "did not exist"). */
export interface EmptyDocumentFactory {
  emptyOf(document: Uint8Array): Promise<Uint8Array>;
}

export interface DocumentDeps {
  readonly codeHost: CodeHost;
  readonly store: FindingStore;
  readonly artifacts: ArtifactStore;
  readonly engines: readonly RedlineEngine[];
  readonly reader: TrackedChangeReader;
  readonly empty: EmptyDocumentFactory;
  readonly clock: Clock;
}

export interface ManualRange {
  readonly repo: RepoRef;
  readonly path: string;
  readonly baseCommit: string | null;
  readonly headCommit: string;
}

export interface DocumentBuildResult {
  readonly key: string;
  readonly documents: readonly { readonly path: string; readonly status: 'ready' | 'failed'; readonly id: number; readonly code: string | null }[];
  readonly ref: string | null;
}

export const buildDocumentChanges = (deps: DocumentDeps, settings: Settings, key: string, manual?: ManualRange): Promise<DocumentBuildResult> =>
  withBaggage({ finding: key }, () => log.span('build', { key, manual: Boolean(manual) }, async (sp) => {
    const commits = deps.store.findingCommits(key);
    const incomplete = commits.filter((c) => !c.merge && !c.filesComplete);
    if (incomplete.length) log.warn('build.incomplete_commits', 'Some commits have no complete file list; their documents may be missing', { commits: incomplete.map((c) => c.displayId) });
    const ranges = manual ? [await manualRange(manual, commits)] : await Promise.all(planRanges(commits, settings.documents).map((p) => resolveRange(deps, p, commits)));
    if (!ranges.length) log.info('build.none', 'No linked commit changed a document', { commits: commits.length });
    const documents: DocumentBuildResult['documents'][number][] = [];
    for (const range of ranges) {
      const record = await compareOne(deps, settings, key, range);
      const id = deps.store.saveDocumentChange(record);
      documents.push({ path: range.path, status: record.status, id, code: record.error?.code ?? null });
    }
    const failed = documents.filter((d) => d.status === 'failed');
    deps.store.setLastError(key, failed.length ? (deps.store.documentChange(failed[0]!.id)?.error ?? null) : null);
    sp.note({ documents: documents.length, failed: failed.length });
    return { key, documents, ref: currentRef() };
  }));

type ResolvedRange = DocumentRange & { readonly notes: readonly string[] };

const manualRange = async (manual: ManualRange, commits: readonly Commit[]): Promise<ResolvedRange> => ({
  repo: manual.repo, path: manual.path, baseCommit: manual.baseCommit, headCommit: manual.headCommit, strategy: 'manual',
  linkedCommits: commits.filter((c) => repoKey(c.repo) === repoKey(manual.repo) && c.files.some((f) => f.path === manual.path)).map((c) => c.id),
  foreignCommits: [], basePath: null, notes: [],
});

const resolveRange = async (deps: DocumentDeps, plan: PlannedRange, commits: readonly Commit[]): Promise<ResolvedRange> => {
  const notes: string[] = [];
  let baseCommit: string | null = null;
  if (!plan.addedInFirst) {
    const known = commits.find((c) => c.id === plan.firstCommit && repoKey(c.repo) === repoKey(plan.repo));
    const parents = known?.parents.length ? known.parents : (await deps.codeHost.commit(plan.repo, plan.firstCommit)).parents;
    baseCommit = parents[0] ?? null;
    if (!baseCommit) notes.push('The first linked commit has no parent: compared against an empty document.');
  }
  let foreignCommits: string[] = [];
  if (plan.lastCommit) {
    try {
      const touching = await deps.codeHost.commitsTouching(plan.repo, plan.path, baseCommit, plan.lastCommit);
      const linked = new Set(plan.linkedCommits);
      foreignCommits = touching.filter((id) => !linked.has(id));
      if (foreignCommits.length) {
        log.warn('build.foreign_commits', 'Other commits changed this document between base and head', { path: plan.path, foreign: foreignCommits.length });
      }
    } catch (error) {
      const app = asAppError(error);
      log.warn('build.foreign_unknown', 'Could not check for other commits in between', { path: plan.path, detail: app.detail }, app.code);
      notes.push(`Not checked whether other commits changed this document in between (${app.code}).`);
    }
  }
  return {
    repo: plan.repo, path: plan.path, baseCommit, headCommit: plan.lastCommit, strategy: 'commits',
    linkedCommits: plan.linkedCommits, foreignCommits, basePath: plan.basePath, notes,
  };
};

const fetchVersion = async (deps: DocumentDeps, repo: RepoRef, filePath: string, commit: string | null): Promise<Uint8Array | null> => {
  if (!commit) return null;
  const bytes = await deps.codeHost.fileAt(repo, filePath, commit);
  if (!bytes) throw new AppError('E-HOST-404', `${filePath} does not exist at ${commit.slice(0, 11)}`, { path: filePath, commit });
  return bytes;
};

const chooseEngines = async (deps: Pick<DocumentDeps, 'engines'>, settings: Settings): Promise<{ engines: RedlineEngine[]; notes: string[] }> => {
  const byName = new Map(deps.engines.map((e) => [e.name, e]));
  const word = byName.get('word');
  const builtIn = byName.get('openxml');
  const notes: string[] = [];
  const wordState = word ? await word.availability() : null;
  const order: RedlineEngine[] = [];
  if (settings.compare.engine === 'openxml') {
    if (builtIn) order.push(builtIn);
  } else {
    if (word && wordState?.available) order.push(word);
    else if (settings.compare.engine === 'word') notes.push(`Word not available: ${wordState?.reason ?? 'not installed'}.`);
    if (builtIn && (settings.compare.engine === 'auto' || settings.compare.fallbackToBuiltIn)) order.push(builtIn);
  }
  if (!order.length) throw new AppError('E-DOC-004', notes.join(' ') || 'no engine configured');
  return { engines: order, notes };
};

/** Writes the redline with the chosen engine, or with the next allowed one when it fails. */
export const writeRedline = async (deps: Pick<DocumentDeps, 'engines'>, settings: Settings, basePath: string, headPath: string, outPath: string): Promise<{ engine: string; notes: string[] }> => {
  const { engines, notes } = await chooseEngines(deps, settings);
  for (const [index, engine] of engines.entries()) {
    try {
      await engine.compare(basePath, headPath, outPath, settings.compare.author);
      return { engine: engine.name, notes };
    } catch (error) {
      const app = asAppError(error);
      const next = engines[index + 1];
      if (!next) throw error;
      log.warn('compare_document.fallback', `${engine.name} failed; trying ${next.name}`, { detail: app.detail }, app.code);
      notes.push(`${engine.name === 'word' ? 'Word' : engine.name} failed (${app.code}); ${next.name === 'openxml' ? 'built-in engine' : next.name} used.`);
    }
  }
  throw new AppError('E-DOC-004', 'no engine configured');
};

const compareOne = async (deps: DocumentDeps, settings: Settings, key: string, range: ResolvedRange): Promise<DocumentChangeRecord> => {
  const started = deps.clock.nowIso();
  const base: { ref: ArtifactRef | null } = { ref: null };
  const head: { ref: ArtifactRef | null } = { ref: null };
  const record = (partial: Partial<DocumentChangeRecord>): DocumentChangeRecord => ({
    findingKey: key, repoKey: repoKey(range.repo), repoName: range.repo.name || range.repo.slug, path: range.path, basePath: range.basePath,
    baseCommit: range.baseCommit, headCommit: range.headCommit, strategy: range.strategy, linkedCommits: range.linkedCommits,
    foreignCommits: range.foreignCommits, engine: null, engineNote: range.notes.join(' ') || null, status: 'failed', error: null,
    stats: null, items: [], redline: null, base: base.ref, head: head.ref, createdAt: started, ref: currentRef(), ...partial,
  });
  return log.span('compare_document', { path: range.path, base: range.baseCommit?.slice(0, 11) ?? null, head: range.headCommit?.slice(0, 11) ?? null }, async (sp) => {
    const scratch = await deps.artifacts.scratch();
    try {
      let baseBytes = await fetchVersion(deps, range.repo, range.basePath ?? range.path, range.baseCommit);
      let headBytes = await fetchVersion(deps, range.repo, range.path, range.headCommit);
      if (!baseBytes && !headBytes) throw new AppError('E-HOST-RNG', 'neither a base nor a head version exists');
      if (baseBytes) base.ref = await deps.artifacts.put(baseBytes, '.docx');
      if (headBytes) head.ref = await deps.artifacts.put(headBytes, '.docx');
      baseBytes ??= await deps.empty.emptyOf(headBytes as Uint8Array);
      headBytes ??= await deps.empty.emptyOf(baseBytes);
      const basePath = await deps.artifacts.writeScratch(scratch, 'base.docx', baseBytes);
      const headPath = await deps.artifacts.writeScratch(scratch, 'head.docx', headBytes);
      const outPath = deps.artifacts.scratchPath(scratch, 'redline.docx');

      const { engine: used, notes } = await writeRedline(deps, settings, basePath, headPath, outPath);
      const items = await deps.reader.read(outPath);
      const redline = await deps.artifacts.putFile(outPath, '.docx');
      const stats = changeStatsOf(items);
      sp.note({ engine: used, items: items.length, ...stats });
      return record({ status: 'ready', engine: used, engineNote: [...range.notes, ...notes].join(' ') || null, items, stats, redline });
    } catch (error) {
      const app = asAppError(error);
      log.error('compare_document.failed', app.spec.title, { path: range.path }, error);
      return record({ status: 'failed', error: app.view(currentRef()) });
    } finally {
      await deps.artifacts.release(scratch);
    }
  });
};
