/**
 * The code host adapter for a Bitbucket Server / Data Center compatible REST API (1.0).
 *
 * All HTTP goes through `HttpClient`; all JSON is read by `bitbucketMapping.ts`. Endpoints, all
 * under `/rest/api/1.0/projects/{project}/repos/{slug}` unless noted ("~USER" for personal
 * repositories):
 *
 * | Method             | Endpoint                                                  | Paging                       |
 * |--------------------|-----------------------------------------------------------|------------------------------|
 * | commit             | GET .../commits/{id}                                      | none                         |
 * | changes            | GET .../commits/{id}/changes?start&limit                  | isLastPage / nextPageStart   |
 * | fileAt             | GET .../raw/{path}?at={commit}                            | none; bytes, 404 -> null     |
 * | commitsTouching    | GET .../commits?path&until&since&start&limit              | isLastPage / nextPageStart; capped at 1000 ids |
 * | pullRequestText    | GET .../pull-requests/{n}                                  | {"title", "description"}   |
 * | pullRequestCommits | GET .../pull-requests/{n}/commits?start&limit             | isLastPage / nextPageStart   |
 * | check              | GET /rest/api/1.0/application-properties, GET /rest/api/1.0/users?limit=1 | none     |
 *
 * `commits?since=A&until=B&path=P` lists commits reachable from B and not from A (A itself
 * excluded) that changed P, newest first, as `git log A..B -- P` does.
 */

import type { CodeHost } from '../../application/ports.ts';
import type { Commit, FileChange, RepoRef } from '../../domain/models.ts';
import { getLogger, type SpanHandle } from '../../observability/log.ts';
import type { HttpClient, QueryParams } from '../http/httpClient.ts';
import {
  commitIdOf,
  encodeFilePath,
  formatError,
  mapChange,
  mapCommit,
  readPage,
  recordAt,
  repoApiPath,
  textAt,
} from './bitbucketMapping.ts';

export const DEFAULT_HOST_PAGE_SIZE = 500;
/** Most commit ids `commitsTouching` returns; more means a range far wider than one work item. */
export const MAX_TOUCHING_COMMITS = 1000;

export interface BitbucketServerOptions {
  /** `limit` asked for on every paged endpoint (the server may cap it lower). */
  readonly pageSize?: number;
}

const log = getLogger('host');

export class BitbucketServer implements CodeHost {
  private readonly http: HttpClient;
  private readonly pageSize: number;

  constructor(http: HttpClient, options: BitbucketServerOptions = {}) {
    this.http = http;
    this.pageSize = options.pageSize ?? DEFAULT_HOST_PAGE_SIZE;
  }

  async commit(repo: RepoRef, commitId: string): Promise<Commit> {
    return log.span('commit', { repo: `${repo.projectKey}/${repo.slug}`, commit: commitId }, async (sp) => {
      const raw = await this.http.getJson(`${repoApiPath(repo)}/commits/${encodeURIComponent(commitId)}`);
      const commit = mapCommit(raw, repo, this.http.baseUrl);
      sp.note({ parents: commit.parents.length });
      return commit;
    });
  }

  async changes(repo: RepoRef, commitId: string): Promise<FileChange[]> {
    return log.span('changes', { repo: `${repo.projectKey}/${repo.slug}`, commit: commitId }, async (sp) => {
      const values = await this.allPages(`${repoApiPath(repo)}/commits/${encodeURIComponent(commitId)}/changes`, {}, 'changes', sp);
      const changes = values.map((value, i) => mapChange(value, `changes.values[${i}]`));
      sp.note({ files: changes.length });
      return changes;
    });
  }

  async fileAt(repo: RepoRef, path: string, commitId: string): Promise<Uint8Array | null> {
    return log.span('file', { repo: `${repo.projectKey}/${repo.slug}`, path, commit: commitId }, async (sp) => {
      const bytes = await this.http.getBytes(`${repoApiPath(repo)}/raw/${encodeFilePath(path)}`, { at: commitId }, true);
      sp.note({ bytes: bytes?.byteLength ?? null, found: bytes !== null });
      return bytes;
    });
  }

  async commitsTouching(repo: RepoRef, path: string, sinceExclusive: string | null, until: string): Promise<string[]> {
    const fields = { repo: `${repo.projectKey}/${repo.slug}`, path, since: sinceExclusive, until };
    return log.span('commits_touching', fields, async (sp) => {
      const values = await this.allPages(`${repoApiPath(repo)}/commits`, { path, until, since: sinceExclusive }, 'commits', sp, MAX_TOUCHING_COMMITS);
      const ids = values.slice(0, MAX_TOUCHING_COMMITS).map((value, i) => commitIdOf(value, `commits.values[${i}]`));
      if (values.length >= MAX_TOUCHING_COMMITS) {
        log.warn('commits_touching.capped', `Only the newest ${MAX_TOUCHING_COMMITS} commits that touched the file are used`, { ...fields, cap: MAX_TOUCHING_COMMITS });
      }
      sp.note({ commits: ids.length });
      return ids;
    });
  }

  /**
   * `GET .../commits?path&limit&start` newest first, as full commit objects. Stops at `limit`
   * commits or at the first commit older than `notBefore` (ISO time), whichever comes first.
   * Used to propose candidate commits for a finding the tracker links none to.
   */
  async listCommits(repo: RepoRef, options: { path?: string | null; limit: number; notBefore?: string | null; until?: string | null }): Promise<Commit[]> {
    const fields = { repo: `${repo.projectKey}/${repo.slug}`, path: options.path ?? null, limit: options.limit, notBefore: options.notBefore ?? null, until: options.until ?? null };
    return log.span('list_commits', fields, async (sp) => {
      const out: Commit[] = [];
      const floor = options.notBefore ? Date.parse(options.notBefore) : Number.NEGATIVE_INFINITY;
      let pages = 0;
      for (let start: number | null = 0; start !== null && out.length < options.limit;) {
        const page = readPage(await this.http.getJson(`${repoApiPath(repo)}/commits`, { path: options.path ?? undefined, until: options.until ?? undefined, start, limit: Math.min(this.pageSize, 100) }), 'commits');
        pages++;
        let older = false;
        for (const [i, value] of page.values.entries()) {
          const commit = mapCommit(value, repo, this.http.baseUrl, `commits.values[${i}]`);
          if (Date.parse(commit.timestamp) < floor) {
            older = true;
            break;
          }
          out.push(commit);
          if (out.length >= options.limit) break;
        }
        if (older) break;
        if (page.nextPageStart !== null && page.nextPageStart <= start) throw formatError('commits.nextPageStart', `${page.nextPageStart} does not advance past ${start}`);
        start = page.nextPageStart;
      }
      sp.note({ pages, commits: out.length });
      return out;
    });
  }

  async pullRequestCommits(repo: RepoRef, prNumber: number): Promise<Commit[]> {
    return log.span('pull_request_commits', { repo: `${repo.projectKey}/${repo.slug}`, pullRequest: prNumber }, async (sp) => {
      const values = await this.allPages(`${repoApiPath(repo)}/pull-requests/${prNumber}/commits`, {}, 'pull-request commits', sp);
      const commits = values.map((value, i) => mapCommit(value, repo, this.http.baseUrl, `pull-request commits.values[${i}]`));
      sp.note({ commits: commits.length });
      return commits;
    });
  }

  /** `GET .../pull-requests/{n}` {"id", "title", "description", "state", ...}; the server leaves
   * "description" out when it is empty. */
  async pullRequestText(repo: RepoRef, prNumber: number): Promise<{ title: string; description: string }> {
    return log.span('pull_request', { repo: `${repo.projectKey}/${repo.slug}`, pullRequest: prNumber }, async (sp) => {
      const raw = recordAt(await this.http.getJson(`${repoApiPath(repo)}/pull-requests/${prNumber}`), 'pull-request');
      const result = { title: textAt(raw.title, 'pull-request.title'), description: typeof raw.description === 'string' ? raw.description : '' };
      sp.note({ descriptionChars: result.description.length });
      return result;
    });
  }

  /**
   * `GET /rest/api/1.0/application-properties` {"version", "buildNumber", "displayName"} gives the
   * version; `GET /rest/api/1.0/users?limit=1` proves the token is accepted (its answer header
   * `X-AUSERNAME` names the signed-in user when the server sends it).
   */
  async check(): Promise<Record<string, unknown>> {
    return log.span('check', {}, async (sp) => {
      const properties = recordAt(await this.http.getJson('/rest/api/1.0/application-properties'), 'application-properties');
      const users = await this.http.request('GET', '/rest/api/1.0/users', { limit: 1 });
      const result = {
        version: textAt(properties.version, 'application-properties.version'),
        user: users.headers['x-ausername'] ?? null,
      };
      sp.note(result);
      return result;
    });
  }

  /**
   * Every `values[]` entry of a paged endpoint, following `nextPageStart` until `isLastPage`.
   * With `cap`, stops once that many values were read.
   */
  private async allPages(path: string, params: QueryParams, field: string, sp: SpanHandle, cap = Number.POSITIVE_INFINITY): Promise<unknown[]> {
    const values: unknown[] = [];
    let pages = 0;
    for (let start: number | null = 0; start !== null && values.length < cap;) {
      const page = readPage(await this.http.getJson(path, { ...params, start, limit: this.pageSize }), field);
      pages++;
      values.push(...page.values);
      if (page.nextPageStart !== null && page.nextPageStart <= start) {
        // A next start that does not advance would page forever.
        throw formatError(`${field}.nextPageStart`, `${page.nextPageStart} does not advance past ${start}`);
      }
      start = page.nextPageStart;
    }
    sp.note({ pages });
    return values;
  }
}
