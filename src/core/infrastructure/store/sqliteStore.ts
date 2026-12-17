/**
 * The application database: SQLite through Node's built-in `node:sqlite` (no native add-on
 * to download or build). One connection, used from the main process only.
 *
 * Every public method runs in one transaction. Failures become AppError E-STO-001 with the
 * SQLite message; the caller's span logs them with the trace reference.
 */

import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { AppError, type ErrorView } from '../../errors.ts';
import {
  repoKey,
  type Activity,
  type ChangeItem,
  type Commit,
  type Development,
  type FileChange,
  type Finding,
  type IssueSummary,
  type PullRequest,
  type RepoRef,
  type TitleMatch,
} from '../../domain/models.ts';
import { acceptsDocument, type DocumentFilter } from '../../domain/ranges.ts';
import type {
  ChangeAssignment, DiscoveryRecord, DocumentChangeRecord, FindingFacts, FindingStore, ManualLink, ReviewImportRecord, ReviewImportSummary, SkippedHit, StoredReviewItem, StoreCounts,
} from '../../application/findingStore.ts';
import type { CandidateReason } from '../../domain/commitCandidates.ts';
import { documentKeyOf, type ReviewPart } from '../../domain/reviewItems.ts';
import type { DocumentChangeView, DocumentState, FindingDetail, FindingList, FindingListQuery, FindingRow } from '../../application/views.ts';
import { getLogger } from '../../observability/log.ts';
import { MIGRATIONS } from './migrations.ts';

const log = getLogger('store');

type Row = Record<string, SQLInputValue>;

/** Stored for a review item whose type was not read; '' marks rows written before types were
 * read per row (they take their import's type). */
const UNKNOWN_TYPE = '?';

/** Every table `clearAll` empties: all of them (settings and logs live elsewhere). */
const WORK_TABLES = [
  'change_assignment', 'change_item', 'document_change', 'finding_commit', 'finding_pull_request', 'manual_link', 'activity', 'commit_', 'pull_request', 'repo',
  'finding', 'discovery', 'review_item', 'review_import',
] as const;

const json = (value: unknown): string => JSON.stringify(value ?? null);
const parse = <T>(value: unknown, fallback: T): T => {
  if (typeof value !== 'string' || !value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback; // a damaged JSON cell reads as empty; the raw value stays in the file
  }
};
const str = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));

export class SqliteFindingStore implements FindingStore {
  private readonly db: DatabaseSync;
  private readonly documents: () => DocumentFilter;

  /** `documents` is read at every call so a settings change applies without reopening. */
  constructor(file: string, documents: () => DocumentFilter) {
    this.documents = documents;
    try {
      if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
      this.db = new DatabaseSync(file);
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    } catch (error) {
      throw new AppError('E-STO-001', `cannot open ${file}: ${(error as Error).message}`, {}, { cause: error });
    }
    this.migrate();
  }

  private migrate(): void {
    const version = Number((this.db.prepare('PRAGMA user_version').get() as Row).user_version);
    if (version > MIGRATIONS.length) {
      throw new AppError('E-STO-002', `database schema ${version}, program knows ${MIGRATIONS.length}`);
    }
    for (let i = version; i < MIGRATIONS.length; i++) {
      this.tx(() => {
        this.db.exec(MIGRATIONS[i] as string);
        this.db.exec(`PRAGMA user_version = ${i + 1}`);
      });
    }
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      if (error instanceof AppError) throw error;
      throw new AppError('E-STO-001', (error as Error).message, {}, { cause: error });
    }
  }

  private read<T>(fn: () => T): T {
    try {
      return fn();
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError('E-STO-001', (error as Error).message, {}, { cause: error });
    }
  }

  close(): void {
    this.db.close();
  }

  counts(): StoreCounts {
    return this.read(() => {
      const n = (table: string): number => Number((this.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as Row).n);
      return { findings: n('finding'), reviewImports: n('review_import'), reviewItems: n('review_item'), linkedByHand: n('manual_link'), documentChanges: n('document_change') };
    });
  }

  clearAll(): void {
    this.tx(() => {
      // Children first: the foreign keys hold while the tables empty.
      for (const table of WORK_TABLES) this.db.exec(`DELETE FROM ${table}`);
    });
    try {
      this.db.exec('VACUUM'); // gives the space back; not allowed inside a transaction
    } catch (error) {
      // The rows are gone already; a file that stays large is no failure of the reset.
      log.warn('clear.vacuum_failed', 'The database file could not be made smaller', { error: (error as Error).message });
    }
  }

  // ---------------------------------------------------------------- writes

  upsertSummaries(hits: readonly { summary: IssueSummary; title: TitleMatch }[], seenAt: string): void {
    const stmt = this.db.prepare(`
      INSERT INTO finding(key, id, summary, doc_type, items, title_note, status, updated, url, seen_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET id=excluded.id, summary=excluded.summary, doc_type=excluded.doc_type,
        items=excluded.items, title_note=excluded.title_note, status=excluded.status, updated=excluded.updated,
        url=excluded.url, seen_at=excluded.seen_at`);
    this.tx(() => {
      for (const { summary, title } of hits) {
        stmt.run(summary.key, summary.id, summary.summary, title.docType, json(title.items), title.note, summary.status, summary.updated, summary.url, seenAt);
      }
    });
  }

  recordDiscovery(record: DiscoveryRecord): void {
    this.tx(() => this.db.prepare('INSERT INTO discovery(at, jql, scanned, matched, rejected, ref) VALUES (?,?,?,?,?,?)')
      .run(record.at, record.jql, record.scanned, record.matched, json(record.rejected), record.ref));
  }

  saveFinding(finding: Finding, activities: readonly Activity[], syncedAt: string, ref: string | null): void {
    this.tx(() => {
      this.db.prepare(`
        INSERT INTO finding(key, id, summary, doc_type, items, title_note, status, resolution, priority, issue_type,
          components, labels, fix_versions, affects_versions, reporter, assignee, created, updated, url,
          description_raw, description_html, description_tables, other_fields, seen_at, synced_at, sync_ref)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(key) DO UPDATE SET id=excluded.id, summary=excluded.summary, doc_type=excluded.doc_type,
          items=excluded.items, title_note=excluded.title_note, status=excluded.status, resolution=excluded.resolution,
          priority=excluded.priority, issue_type=excluded.issue_type, components=excluded.components,
          labels=excluded.labels, fix_versions=excluded.fix_versions, affects_versions=excluded.affects_versions,
          reporter=excluded.reporter, assignee=excluded.assignee, created=excluded.created, updated=excluded.updated,
          url=excluded.url, description_raw=excluded.description_raw, description_html=excluded.description_html,
          description_tables=excluded.description_tables, other_fields=excluded.other_fields,
          synced_at=excluded.synced_at, sync_ref=excluded.sync_ref`)
        .run(finding.key, finding.id, finding.summary, finding.title?.docType ?? null, json(finding.title?.items ?? []),
          finding.title?.note ?? null, finding.status, finding.resolution, finding.priority, finding.issueType,
          json(finding.components), json(finding.labels), json(finding.fixVersions), json(finding.affectsVersions),
          finding.reporter, finding.assignee, finding.created, finding.updated, finding.url, finding.descriptionRaw,
          finding.descriptionHtml, json(finding.descriptionTables), json(finding.otherFields), syncedAt, syncedAt, ref);
      this.db.prepare('DELETE FROM activity WHERE finding_key = ?').run(finding.key);
      const insert = this.db.prepare('INSERT OR REPLACE INTO activity(finding_key, kind, source_id, author, created, body, changes, time_spent_s) VALUES (?,?,?,?,?,?,?,?)');
      for (const a of activities) insert.run(finding.key, a.kind, a.sourceId, a.author, a.created, a.body, json(a.changes), a.timeSpentSeconds);
    });
  }

  private upsertRepo(repo: RepoRef): string {
    const key = repoKey(repo);
    this.db.prepare(`INSERT INTO repo(key, project_key, slug, name, url) VALUES (?,?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET name=CASE WHEN excluded.name <> '' THEN excluded.name ELSE repo.name END,
        url=CASE WHEN excluded.url <> '' THEN excluded.url ELSE repo.url END`)
      .run(key, repo.projectKey, repo.slug, repo.name, repo.url);
    return key;
  }

  private upsertCommit(commit: Commit): void {
    const key = this.upsertRepo(commit.repo);
    const existing = this.db.prepare('SELECT files_complete, parents_known FROM commit_ WHERE repo_key=? AND id=?').get(key, commit.id) as Row | undefined;
    const keepFiles = existing && Number(existing.files_complete) === 1 && !commit.filesComplete;
    const keepParents = existing && Number(existing.parents_known) === 1 && commit.parents.length === 0;
    this.db.prepare(`
      INSERT INTO commit_(repo_key, id, display_id, message, author, timestamp, files, files_complete, parents, parents_known, merge, url)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(repo_key, id) DO UPDATE SET display_id=excluded.display_id, message=excluded.message,
        author=excluded.author, timestamp=excluded.timestamp, merge=excluded.merge,
        url=CASE WHEN excluded.url <> '' THEN excluded.url ELSE commit_.url END
        ${keepFiles ? '' : ', files=excluded.files, files_complete=excluded.files_complete'}
        ${keepParents ? '' : ', parents=excluded.parents, parents_known=excluded.parents_known'}`)
      .run(key, commit.id, commit.displayId, commit.message, commit.author, commit.timestamp, json(commit.files),
        commit.filesComplete ? 1 : 0, json(commit.parents), commit.parents.length ? 1 : 0, commit.merge ? 1 : 0, commit.url);
  }

  saveDevelopment(key: string, development: Development, syncedAt: string): void {
    this.tx(() => {
      this.db.prepare('DELETE FROM finding_commit WHERE finding_key = ?').run(key);
      this.db.prepare('DELETE FROM finding_pull_request WHERE finding_key = ?').run(key);
      const linkCommit = this.db.prepare('INSERT OR IGNORE INTO finding_commit(finding_key, repo_key, commit_id) VALUES (?,?,?)');
      for (const commit of development.commits) {
        this.upsertCommit(commit);
        linkCommit.run(key, repoKey(commit.repo), commit.id);
      }
      const upsertPr = this.db.prepare(`
        INSERT INTO pull_request(repo_key, number, title, status, source_branch, destination_branch, author, reviewers, updated, url)
        VALUES (?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(repo_key, number) DO UPDATE SET title=excluded.title, status=excluded.status,
          source_branch=excluded.source_branch, destination_branch=excluded.destination_branch, author=excluded.author,
          reviewers=excluded.reviewers, updated=excluded.updated, url=excluded.url`);
      const linkPr = this.db.prepare('INSERT OR IGNORE INTO finding_pull_request(finding_key, repo_key, number) VALUES (?,?,?)');
      for (const pr of development.pullRequests) {
        const rk = this.upsertRepo(pr.repo);
        upsertPr.run(rk, pr.number, pr.title, pr.status, pr.sourceBranch, pr.destinationBranch, pr.author, json(pr.reviewers), pr.updated, pr.url);
        linkPr.run(key, rk, pr.number);
      }
      this.db.prepare('UPDATE finding SET branches=?, dev_problems=?, dev_synced_at=? WHERE key=?')
        .run(json(development.branches), json(development.problems), syncedAt, key);
    });
  }

  saveCommitDetails(commit: Commit): void {
    this.tx(() => this.upsertCommit(commit));
  }

  saveDocumentChange(record: DocumentChangeRecord): number {
    return this.tx(() => {
      const result = this.db.prepare(`
        INSERT INTO document_change(finding_key, repo_key, repo_name, path, base_path, base_commit, head_commit, strategy,
          linked_commits, foreign_commits, engine, engine_note, status, error, stats, redline, base, head, created_at, ref)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(record.findingKey, record.repoKey, record.repoName, record.path, record.basePath, record.baseCommit, record.headCommit,
          record.strategy, json(record.linkedCommits), json(record.foreignCommits), record.engine, record.engineNote, record.status,
          record.error ? json(record.error) : null, record.stats ? json(record.stats) : null,
          record.redline ? json(record.redline) : null, record.base ? json(record.base) : null, record.head ? json(record.head) : null,
          record.createdAt, record.ref);
      const id = Number(result.lastInsertRowid);
      const insert = this.db.prepare(`INSERT INTO change_item(document_change_id, seq, kind, location, container, cell, before, after, segments, authors, note, caption, context_before, context_after)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      for (const item of record.items) {
        insert.run(id, item.seq, item.kind, item.location, item.container, item.cell, item.before, item.after, json(item.segments), json(item.authors), item.note,
          item.caption ?? null, item.contextBefore ?? null, item.contextAfter ?? null);
      }
      return id;
    });
  }

  setLastError(key: string, error: ErrorView | null): void {
    this.tx(() => this.db.prepare('UPDATE finding SET last_error=? WHERE key=?').run(error ? json(error) : null, key));
  }

  // ---------------------------------------------------------------- reads

  findingKeys(): string[] {
    return this.read(() => (this.db.prepare('SELECT key FROM finding ORDER BY key').all() as Row[]).map((r) => String(r.key)));
  }

  findingCommits(key: string): Commit[] {
    return this.read(() => this.linkedRows(key).map(toCommit));
  }

  /** The tracker's links and the user's links of one finding, each commit once. */
  private linkedRows(key: string): Row[] {
    return this.db.prepare(`
      SELECT c.*, r.project_key, r.slug, r.name AS repo_name, r.url AS repo_url,
        CASE WHEN EXISTS (SELECT 1 FROM finding_commit fc WHERE fc.finding_key = l.finding_key AND fc.repo_key = l.repo_key AND fc.commit_id = l.commit_id)
          THEN 'tracker' ELSE 'manual' END AS linked_by,
        m.reasons AS link_reasons
      FROM (SELECT finding_key, repo_key, commit_id FROM finding_commit WHERE finding_key = ?
            UNION SELECT finding_key, repo_key, commit_id FROM manual_link WHERE finding_key = ?) l
      JOIN commit_ c ON c.repo_key = l.repo_key AND c.id = l.commit_id
      JOIN repo r ON r.key = c.repo_key
      LEFT JOIN manual_link m ON m.finding_key = l.finding_key AND m.repo_key = l.repo_key AND m.commit_id = l.commit_id
      ORDER BY c.timestamp, c.id`).all(key, key) as Row[];
  }

  private pullRequests(key: string): PullRequest[] {
    const rows = this.db.prepare(`
      SELECT p.*, r.project_key, r.slug, r.name AS repo_name, r.url AS repo_url
      FROM finding_pull_request fp JOIN pull_request p ON p.repo_key = fp.repo_key AND p.number = fp.number
      JOIN repo r ON r.key = p.repo_key WHERE fp.finding_key = ? ORDER BY p.updated DESC`).all(key) as Row[];
    return rows.map((r) => ({
      repo: repoOf(r), number: Number(r.number), title: String(r.title), status: String(r.status),
      sourceBranch: String(r.source_branch), destinationBranch: String(r.destination_branch), author: str(r.author),
      reviewers: parse(r.reviewers, []), updated: String(r.updated), url: String(r.url),
    }));
  }

  private documentState(key: string): { count: number; state: DocumentState } {
    const rows = this.db.prepare(`
      SELECT d.status FROM document_change d
      WHERE d.finding_key = ? AND d.id = (SELECT MAX(id) FROM document_change x WHERE x.finding_key = d.finding_key AND x.repo_key = d.repo_key AND x.path = d.path)`)
      .all(key) as Row[];
    if (!rows.length) return { count: 0, state: 'none' };
    const failed = rows.filter((r) => r.status === 'failed').length;
    return { count: rows.length, state: failed === 0 ? 'ready' : failed === rows.length ? 'failed' : 'partial' };
  }

  private toRow(r: Row): FindingRow {
    const key = String(r.key);
    const docs = this.documentState(key);
    return {
      key,
      summary: String(r.summary),
      docType: str(r.doc_type),
      items: parse(r.items, []),
      titleNote: str(r.title_note),
      status: String(r.status),
      resolution: str(r.resolution),
      components: parse(r.components, []),
      updated: String(r.updated),
      url: String(r.url),
      syncedAt: str(r.synced_at),
      commitCount: Number(r.commit_count ?? 0),
      pullRequestCount: Number(r.pr_count ?? 0),
      documentCount: docs.count,
      documentState: docs.state,
      lastError: parse<ErrorView | null>(r.last_error, null),
    };
  }

  listFindings(query: FindingListQuery): FindingList {
    return this.read(() => {
      const where: string[] = [];
      const params: SQLInputValue[] = [];
      if (query.text?.trim()) {
        const like = `%${query.text.trim().replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
        where.push("(f.key LIKE ? ESCAPE '\\' OR f.summary LIKE ? ESCAPE '\\' OR f.components LIKE ? ESCAPE '\\' OR f.description_raw LIKE ? ESCAPE '\\')");
        params.push(like, like, like, like);
      }
      if (query.docTypes?.length) {
        where.push(`f.doc_type IN (${query.docTypes.map(() => '?').join(',')})`);
        params.push(...query.docTypes);
      }
      if (query.statuses?.length) {
        where.push(`f.status IN (${query.statuses.map(() => '?').join(',')})`);
        params.push(...query.statuses);
      }
      if (query.synced === 'synced') where.push('f.synced_at IS NOT NULL');
      if (query.synced === 'unsynced') where.push('f.synced_at IS NULL');
      // "Without commits" is said only of synced findings: before a sync it is not known.
      if (query.commits === 'without') where.push('f.synced_at IS NOT NULL');
      const order = query.sort === 'key' ? 'f.key'
        : query.sort === 'item' ? "f.doc_type, CAST(json_extract(f.items, '$[0]') AS INTEGER), f.key"
          : 'f.updated DESC, f.key';
      const sql = `
        SELECT f.*,
          (SELECT COUNT(*) FROM (SELECT repo_key, commit_id FROM finding_commit fc WHERE fc.finding_key = f.key UNION SELECT repo_key, commit_id FROM manual_link ml WHERE ml.finding_key = f.key)) AS commit_count,
          (SELECT COUNT(*) FROM finding_pull_request fp WHERE fp.finding_key = f.key) AS pr_count
        FROM finding f ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ${order}`;
      let rows = (this.db.prepare(sql).all(...params) as Row[]).map((r) => this.toRow(r));
      if (query.commits === 'without') rows = rows.filter((r) => r.commitCount === 0);
      if (query.commits === 'with') rows = rows.filter((r) => r.commitCount > 0);
      if (query.documentState && query.documentState !== 'all') rows = rows.filter((r) => r.documentState === query.documentState);
      const facets = (column: string): string[] => (this.db.prepare(`SELECT DISTINCT ${column} AS v FROM finding WHERE ${column} IS NOT NULL AND ${column} <> '' ORDER BY v`).all() as Row[]).map((r) => String(r.v));
      const total = Number((this.db.prepare('SELECT COUNT(*) AS n FROM finding').get() as Row).n);
      const last = this.db.prepare('SELECT * FROM discovery ORDER BY id DESC LIMIT 1').get() as Row | undefined;
      return {
        rows,
        total,
        docTypes: facets('doc_type'),
        statuses: facets('status'),
        lastDiscovery: last ? { at: String(last.at), matched: Number(last.matched), rejected: parse<unknown[]>(last.rejected, []).length, ref: str(last.ref) } : null,
      };
    });
  }

  findingDetail(key: string): FindingDetail | null {
    return this.read(() => {
      const r = this.db.prepare(`
        SELECT f.*,
          (SELECT COUNT(*) FROM (SELECT repo_key, commit_id FROM finding_commit fc WHERE fc.finding_key = f.key UNION SELECT repo_key, commit_id FROM manual_link ml WHERE ml.finding_key = f.key)) AS commit_count,
          (SELECT COUNT(*) FROM finding_pull_request fp WHERE fp.finding_key = f.key) AS pr_count
        FROM finding f WHERE f.key = ?`).get(key) as Row | undefined;
      if (!r) return null;
      const row = this.toRow(r);
      const finding: Finding | null = r.synced_at ? {
        key, id: String(r.id), summary: String(r.summary), status: String(r.status), resolution: str(r.resolution),
        priority: str(r.priority), issueType: str(r.issue_type), components: parse(r.components, []), labels: parse(r.labels, []),
        fixVersions: parse(r.fix_versions, []), affectsVersions: parse(r.affects_versions, []), reporter: str(r.reporter),
        assignee: str(r.assignee), created: String(r.created ?? ''), updated: String(r.updated), url: String(r.url),
        descriptionRaw: String(r.description_raw ?? ''), descriptionHtml: String(r.description_html ?? ''),
        otherFields: parse(r.other_fields, {}),
        title: r.doc_type ? { docType: String(r.doc_type), items: parse(r.items, []), note: str(r.title_note) } : null,
        descriptionTables: parse(r.description_tables, []),
      } : null;
      const activities = (this.db.prepare('SELECT * FROM activity WHERE finding_key = ? ORDER BY created, kind, source_id').all(key) as Row[]).map((a): Activity => ({
        kind: String(a.kind) as Activity['kind'], sourceId: String(a.source_id), author: str(a.author), created: String(a.created),
        body: str(a.body), changes: parse(a.changes, []), timeSpentSeconds: a.time_spent_s === null ? null : Number(a.time_spent_s),
      }));
      const filter = this.documents();
      const commits = this.linkedRows(key).map((row) => {
        const c = toCommit(row);
        return {
          ...c,
          documentPaths: c.files.map((f) => f.path).filter((p) => acceptsDocument(filter, p)),
          linkedBy: row.linked_by === 'manual' ? 'manual' as const : 'tracker' as const,
          linkReasons: parse<CandidateReason[]>(row.link_reasons, []),
        };
      });
      const documents = (this.db.prepare(`
        SELECT * FROM document_change d WHERE d.finding_key = ?
          AND d.id = (SELECT MAX(id) FROM document_change x WHERE x.finding_key = d.finding_key AND x.repo_key = d.repo_key AND x.path = d.path)
        ORDER BY d.path`).all(key) as Row[]).map((d) => this.toDocumentView(d));
      return {
        row, finding, activities, commits, pullRequests: this.pullRequests(key), branches: parse(r.branches, []),
        developmentProblems: parse(r.dev_problems, []), documents, syncRef: str(r.sync_ref),
      };
    });
  }

  private items(documentChangeId: number): ChangeItem[] {
    return (this.db.prepare('SELECT * FROM change_item WHERE document_change_id = ? ORDER BY seq').all(documentChangeId) as Row[]).map((i) => ({
      seq: Number(i.seq), kind: String(i.kind) as ChangeItem['kind'], location: String(i.location), container: String(i.container) as ChangeItem['container'],
      cell: str(i.cell), before: String(i.before), after: String(i.after), segments: parse(i.segments, []), authors: parse(i.authors, []), note: str(i.note),
      caption: str(i.caption), contextBefore: str(i.context_before), contextAfter: str(i.context_after),
    }));
  }

  private toDocumentView(d: Row): DocumentChangeView {
    const id = Number(d.id);
    return {
      id, repoKey: String(d.repo_key), repoName: String(d.repo_name), path: String(d.path), basePath: str(d.base_path),
      baseCommit: str(d.base_commit), headCommit: str(d.head_commit), strategy: String(d.strategy) as DocumentChangeView['strategy'],
      linkedCommits: parse(d.linked_commits, []), foreignCommits: parse(d.foreign_commits, []), engine: str(d.engine), engineNote: str(d.engine_note),
      status: String(d.status) as 'ready' | 'failed', error: parse(d.error, null), stats: parse(d.stats, null), items: this.items(id),
      redline: parse(d.redline, null), base: parse(d.base, null), head: parse(d.head, null), createdAt: String(d.created_at), ref: str(d.ref),
    };
  }

  documentHistory(findingKey: string, repo: string, filePath: string): { id: number; createdAt: string; engine: string | null; status: string; headCommit: string | null }[] {
    return this.read(() => (this.db.prepare('SELECT id, created_at, engine, status, head_commit FROM document_change WHERE finding_key=? AND repo_key=? AND path=? ORDER BY id DESC')
      .all(findingKey, repo, filePath) as Row[]).map((r) => ({ id: Number(r.id), createdAt: String(r.created_at), engine: str(r.engine), status: String(r.status), headCommit: str(r.head_commit) })));
  }

  documentChange(id: number): (DocumentChangeRecord & { id: number }) | null {
    return this.read(() => {
      const d = this.db.prepare('SELECT * FROM document_change WHERE id = ?').get(id) as Row | undefined;
      if (!d) return null;
      const view = this.toDocumentView(d);
      return { ...view, findingKey: String(d.finding_key) };
    });
  }

  // ---------------------------------------------------------------- discovery, review items, links

  skippedHits(): SkippedHit[] {
    return this.read(() => {
      const last = this.db.prepare('SELECT rejected FROM discovery ORDER BY id DESC LIMIT 1').get() as Row | undefined;
      return parse<Partial<SkippedHit>[]>(last?.rejected, []).map((h) => ({
        key: String(h.key ?? ''), summary: String(h.summary ?? ''), status: String(h.status ?? ''), url: String(h.url ?? ''),
        reason: String(h.reason ?? 'Did not match the title pattern'),
      }));
    });
  }

  saveReviewImport(record: ReviewImportRecord): number {
    return this.tx(() => {
      const result = this.db.prepare(`
        INSERT INTO review_import(at, file_name, file_digest, sheet, doc_type, header_row, mapping, item_count, changes, problems, ref)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
        .run(record.at, record.fileName, record.fileDigest, record.sheet, record.docType, record.headerRow, json(record.mapping),
          record.items.length, json(record.changes), json(record.problems), record.ref);
      const id = Number(result.lastInsertRowid);
      const insert = this.db.prepare(`
        INSERT INTO review_item(import_id, item_no, project, document_name, document_number, reviewer, section, comment, response, extra, first_row, last_row, parts, doc_type, document_key)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      for (const i of record.items) {
        insert.run(id, i.itemNo, i.project, i.documentName, i.documentNumber, i.reviewer, i.section, i.comment, i.response, json(i.extra), i.firstRow, i.lastRow, json(i.parts),
          i.docType || UNKNOWN_TYPE, documentKeyOf(i.documentNumber, i.documentName));
      }
      return id;
    });
  }

  currentReviewItems(docType?: string): StoredReviewItem[] {
    return this.read(() => {
      // The newest import holds the whole project; rows written before types were read per row
      // take their import's type.
      const rows = (this.db.prepare(`
        SELECT i.*, CASE WHEN i.doc_type = '${UNKNOWN_TYPE}' THEN '' WHEN i.doc_type = '' THEN ri.doc_type ELSE i.doc_type END AS item_type
        FROM review_item i JOIN review_import ri ON ri.id = i.import_id
        WHERE ri.id = (SELECT MAX(id) FROM review_import)
        ORDER BY item_type, i.item_no`).all() as Row[]).filter((r) => !docType || r.item_type === docType);
      return rows.map((r) => {
        const item = {
          importId: Number(r.import_id), docType: String(r.item_type ?? ''), itemNo: Number(r.item_no), project: String(r.project),
          documentName: String(r.document_name), documentNumber: String(r.document_number), reviewer: String(r.reviewer),
          section: String(r.section), comment: String(r.comment), response: String(r.response), extra: parse<Record<string, string>>(r.extra, {}),
          firstRow: Number(r.first_row), lastRow: Number(r.last_row),
        };
        const parts = parse<ReviewPart[]>(r.parts, []);
        // Imports made before parts were kept read as one part.
        return { ...item, parts: parts.length ? parts : [{ row: item.firstRow, section: item.section, reviewer: item.reviewer, comment: item.comment, response: item.response, extra: item.extra }] };
      });
    });
  }

  reviewImports(): ReviewImportSummary[] {
    return this.read(() => (this.db.prepare(`
      SELECT ri.*, ri.id = (SELECT MAX(id) FROM review_import) AS is_current
      FROM review_import ri ORDER BY ri.id DESC`).all() as Row[]).map((r) => ({
      id: Number(r.id), at: String(r.at), fileName: String(r.file_name), fileDigest: String(r.file_digest), sheet: String(r.sheet), docType: String(r.doc_type),
      itemCount: Number(r.item_count), changes: parse(r.changes, []), problems: parse(r.problems, []), current: Number(r.is_current) === 1, ref: str(r.ref),
    })));
  }

  findingFacts(): FindingFacts[] {
    return this.read(() => (this.db.prepare(`
      SELECT f.*, (SELECT COUNT(*) FROM (SELECT repo_key, commit_id FROM finding_commit fc WHERE fc.finding_key = f.key
        UNION SELECT repo_key, commit_id FROM manual_link ml WHERE ml.finding_key = f.key)) AS commit_count
      FROM finding f ORDER BY f.key`).all() as Row[]).map((r) => ({
      key: String(r.key), summary: String(r.summary), docType: str(r.doc_type), items: parse(r.items, []), status: String(r.status),
      url: String(r.url), syncedAt: str(r.synced_at), created: str(r.created), updated: str(r.updated) || null,
      people: [str(r.assignee), str(r.reporter)].filter((p): p is string => Boolean(p)),
      commitCount: Number(r.commit_count), documentState: this.documentState(String(r.key)).state,
    })));
  }

  linkCommit(key: string, commit: Commit, linkedAt: string, score: number | null, reasons: readonly CandidateReason[]): void {
    this.tx(() => {
      this.upsertCommit(commit);
      this.db.prepare(`INSERT INTO manual_link(finding_key, repo_key, commit_id, linked_at, score, reasons) VALUES (?,?,?,?,?,?)
        ON CONFLICT(finding_key, repo_key, commit_id) DO UPDATE SET linked_at=excluded.linked_at, score=excluded.score, reasons=excluded.reasons`)
        .run(key, repoKey(commit.repo), commit.id, linkedAt, score, json(reasons));
    });
  }

  unlinkCommit(key: string, repo: string, commitId: string): number {
    return this.tx(() => {
      this.db.prepare('DELETE FROM manual_link WHERE finding_key=? AND repo_key=? AND commit_id=?').run(key, repo, commitId);
      if (this.db.prepare('SELECT 1 FROM finding_commit WHERE finding_key=? AND repo_key=? AND commit_id=?').get(key, repo, commitId)) return 0;
      const removed = this.db.prepare(`
        DELETE FROM document_change WHERE finding_key=? AND repo_key=?
          AND (head_commit=? OR EXISTS (SELECT 1 FROM json_each(document_change.linked_commits) WHERE value=?))`).run(key, repo, commitId, commitId);
      if (Number(removed.changes)) this.db.prepare('UPDATE finding SET last_error=NULL WHERE key=?').run(key);
      return Number(removed.changes);
    });
  }

  saveChangeAssignment(a: Omit<ChangeAssignment, 'items'> & { readonly items: readonly number[] | null }, at: string): void {
    this.tx(() => {
      if (a.items === null) this.db.prepare('DELETE FROM change_assignment WHERE finding_key=? AND repo_key=? AND path=? AND change_key=?').run(a.findingKey, a.repoKey, a.path, a.changeKey);
      else {
        this.db.prepare(`INSERT INTO change_assignment(finding_key, repo_key, path, change_key, items, at) VALUES (?,?,?,?,?,?)
          ON CONFLICT(finding_key, repo_key, path, change_key) DO UPDATE SET items=excluded.items, at=excluded.at`)
          .run(a.findingKey, a.repoKey, a.path, a.changeKey, json(a.items), at);
      }
    });
  }

  changeAssignments(key: string): ChangeAssignment[] {
    return this.read(() => (this.db.prepare('SELECT * FROM change_assignment WHERE finding_key=?').all(key) as Row[]).map((r) => ({
      findingKey: String(r.finding_key), repoKey: String(r.repo_key), path: String(r.path), changeKey: String(r.change_key), items: parse<number[]>(r.items, []),
    })));
  }

  manualLinks(key: string): ManualLink[] {
    return this.read(() => (this.db.prepare('SELECT * FROM manual_link WHERE finding_key=? ORDER BY linked_at').all(key) as Row[]).map((r) => ({
      repoKey: String(r.repo_key), commitId: String(r.commit_id), linkedAt: String(r.linked_at), score: r.score === null ? null : Number(r.score), reasons: parse(r.reasons, []),
    })));
  }

  linkedCommitOwners(): Map<string, string[]> {
    return this.read(() => {
      const owners = new Map<string, string[]>();
      const rows = this.db.prepare('SELECT commit_id, finding_key FROM finding_commit UNION SELECT commit_id, finding_key FROM manual_link').all() as Row[];
      for (const r of rows) owners.set(String(r.commit_id), [...(owners.get(String(r.commit_id)) ?? []), String(r.finding_key)]);
      return owners;
    });
  }

  knownRepos(): RepoRef[] {
    return this.read(() => (this.db.prepare('SELECT project_key, slug, name AS repo_name, url AS repo_url FROM repo ORDER BY key').all() as Row[]).map(repoOf));
  }

  documentPathsByType(): Map<string, string[]> {
    return this.read(() => {
      const map = new Map<string, string[]>();
      const rows = this.db.prepare('SELECT DISTINCT f.doc_type, d.path FROM document_change d JOIN finding f ON f.key = d.finding_key WHERE f.doc_type IS NOT NULL').all() as Row[];
      for (const r of rows) map.set(String(r.doc_type), [...(map.get(String(r.doc_type)) ?? []), String(r.path)]);
      return map;
    });
  }
}

const repoOf = (r: Row): RepoRef => ({ projectKey: String(r.project_key), slug: String(r.slug), name: String(r.repo_name ?? ''), url: String(r.repo_url ?? '') });

const toCommit = (r: Row): Commit => ({
  repo: repoOf(r),
  id: String(r.id),
  displayId: String(r.display_id),
  message: String(r.message),
  author: str(r.author),
  timestamp: String(r.timestamp),
  files: parse<FileChange[]>(r.files, []),
  filesComplete: Number(r.files_complete) === 1,
  parents: parse<string[]>(r.parents, []),
  merge: Number(r.merge) === 1,
  url: String(r.url),
});
