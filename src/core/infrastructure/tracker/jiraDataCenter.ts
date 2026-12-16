/**
 * The issue tracker adapter for a Jira Data Center compatible REST API (version 2).
 *
 * All HTTP goes through `HttpClient` (auth, retries, request logging, error codes); all JSON is
 * read by `jiraMapping.ts`. Endpoints used, with their paging:
 *
 * | Method        | Endpoint                                                        | Paging                         |
 * |---------------|-----------------------------------------------------------------|--------------------------------|
 * | search        | POST /rest/api/2/search {jql, startAt, maxResults, fields}      | startAt += issues.length until startAt >= total or an empty page |
 * | finding       | GET  /rest/api/2/issue/{key}?expand=renderedFields,names        | none                           |
 * | activities    | GET  /rest/api/2/issue/{key}/comment?startAt&maxResults&orderBy=created | as search (comments[])  |
 * |               | GET  /rest/api/2/issue/{key}?expand=changelog&fields=summary    | embedded changelog {total, histories[]} |
 * |               | GET  /rest/api/2/issue/{key}/changelog?startAt&maxResults       | only when total > histories.length; newer servers only (values[]) |
 * |               | GET  /rest/api/2/issue/{key}/worklog?startAt&maxResults         | as search (worklogs[])         |
 * | development   | GET  /rest/dev-status/1.0/issue/detail?issueId&applicationType&dataType | none; one call per application type x data type |
 * | check         | GET  /rest/api/2/myself, GET /rest/api/2/serverInfo             | none                           |
 *
 * A server may answer fewer items than `maxResults` asked for (it caps the page size); paging
 * always advances by the number of items actually received.
 */

import { AppError } from '../../errors.ts';
import type { IssueTracker } from '../../application/ports.ts';
import type { Activity, Development, Finding, IssueSummary } from '../../domain/models.ts';
import { getLogger } from '../../observability/log.ts';
import type { HttpClient, QueryParams } from '../http/httpClient.ts';
import {
  arrayAt,
  mapComment,
  mapDevStatus,
  mapFinding,
  mapHistory,
  mapIssueSummary,
  mapWorklog,
  mergeDevelopment,
  numberAt,
  optArray,
  optText,
  personName,
  recordAt,
  sortActivities,
  textAt,
  type DevCall,
  type DevPart,
} from './jiraMapping.ts';

export const DEFAULT_DEV_APPLICATION_TYPES: readonly string[] = ['stash'];
export const DEFAULT_TRACKER_PAGE_SIZE = 100;
/** The three development panel data types asked for each application type. */
export const DEV_DATA_TYPES = ['repository', 'pullrequest', 'branch'] as const;
/** Fields the search asks for: enough for an IssueSummary. */
export const SEARCH_FIELDS = ['summary', 'status', 'updated'] as const;

export interface JiraDataCenterOptions {
  /** Development panel application types; "stash" is the code host linked to the tracker. */
  readonly devApplicationTypes?: readonly string[];
  /** maxResults asked for on every paged endpoint (the server may cap it lower). */
  readonly pageSize?: number;
}

const log = getLogger('tracker');

/** One page as read: its items and the server's total. */
interface Page {
  readonly items: unknown[];
  readonly total: number;
}

export class JiraDataCenter implements IssueTracker {
  private readonly http: HttpClient;
  private readonly devApplicationTypes: readonly string[];
  private readonly pageSize: number;

  constructor(http: HttpClient, options: JiraDataCenterOptions = {}) {
    this.http = http;
    this.devApplicationTypes = options.devApplicationTypes?.length ? [...options.devApplicationTypes] : DEFAULT_DEV_APPLICATION_TYPES;
    this.pageSize = options.pageSize ?? DEFAULT_TRACKER_PAGE_SIZE;
  }

  /**
   * Every hit of `jql`, page by page. Answer: {"startAt", "maxResults", "total", "issues": [...]}.
   * A generator cannot run inside one span, so each page is its own `search.page` span and a
   * `search.done` line gives the totals.
   */
  async *search(jql: string): AsyncIterable<IssueSummary> {
    let startAt = 0;
    let pages = 0;
    let hits = 0;
    for (;;) {
      const page = await log.span('search.page', { startAt }, async (sp) => {
        const answer = recordAt(await this.http.postJson('/rest/api/2/search',
          { jql, startAt, maxResults: this.pageSize, fields: [...SEARCH_FIELDS] }), 'search answer');
        const read: Page = { items: arrayAt(answer.issues, 'issues'), total: numberAt(answer.total, 'total') };
        sp.note({ hits: read.items.length, total: read.total });
        return read;
      });
      pages++;
      for (const raw of page.items) {
        hits++;
        yield mapIssueSummary(raw, this.http.baseUrl);
      }
      startAt += page.items.length;
      if (page.items.length === 0 || startAt >= page.total) break;
    }
    log.info('search.done', 'Search finished', { pages, hits });
  }

  async finding(key: string): Promise<Finding> {
    return log.span('finding', { finding: key }, async (sp) => {
      const raw = await this.http.getJson(`/rest/api/2/issue/${encodeURIComponent(key)}`, { expand: 'renderedFields,names' });
      const finding = mapFinding(raw, this.http.baseUrl);
      sp.note({ otherFields: Object.keys(finding.otherFields).length, components: finding.components.length,
        descriptionChars: finding.descriptionRaw.length });
      return finding;
    });
  }

  async activities(key: string): Promise<Activity[]> {
    return log.span('activities', { finding: key }, async (sp) => {
      const issuePath = `/rest/api/2/issue/${encodeURIComponent(key)}`;
      const comments = await this.paged(`${issuePath}/comment`, 'comments', { orderBy: 'created' });
      const histories = await this.histories(issuePath, key);
      const worklogs = await this.paged(`${issuePath}/worklog`, 'worklogs');
      sp.note({ comments: comments.items.length, changes: histories.items.length, worklogs: worklogs.items.length,
        pages: comments.pages + histories.pages + worklogs.pages, missingChanges: histories.missing });
      return sortActivities([
        ...comments.items.map(mapComment),
        ...histories.items.map(mapHistory),
        ...worklogs.items.map(mapWorklog),
      ]);
    });
  }

  async development(issueId: string): Promise<Development> {
    return log.span('development', { issueId }, async (sp) => {
      const parts: DevPart[] = [];
      const failures: { call: DevCall; error: AppError }[] = [];
      for (const applicationType of this.devApplicationTypes) {
        for (const dataType of DEV_DATA_TYPES) {
          const call: DevCall = { applicationType, dataType };
          try {
            const raw = await this.http.getJson('/rest/dev-status/1.0/issue/detail', { issueId, applicationType, dataType });
            parts.push(mapDevStatus(raw, call));
          } catch (error) {
            // A failed call is recorded below (problems + warn), or rethrown as E-TRK-DEV when
            // every call failed. Programming errors are never caught.
            if (!(error instanceof AppError)) throw error;
            failures.push({ call, error });
          }
        }
      }
      const calls = this.devApplicationTypes.length * DEV_DATA_TYPES.length;
      if (failures.length === calls) {
        const detail = failures.map(({ call, error }) => `${call.applicationType}/${call.dataType}: ${error.message}`).join('; ');
        throw new AppError('E-TRK-DEV', detail, { issueId, calls }, { cause: failures[0]?.error });
      }
      const failedParts: DevPart[] = failures.map(({ call, error }) => {
        log.warn('development.partial', `Development ${call.dataType} data could not be read`,
          { issueId, applicationType: call.applicationType, dataType: call.dataType, detail: error.detail }, error.code);
        return { commits: [], pullRequests: [], branches: [],
          problems: [`The ${call.dataType} data of the linked ${call.applicationType} server could not be read (${error.code}: ${error.detail || error.spec.title})`] };
      });
      const reported = parts.flatMap((part) => part.problems);
      if (reported.length) log.warn('development.problems', 'The development panel reported problems', { issueId, problems: reported });
      const development = mergeDevelopment([...parts, ...failedParts]);
      sp.note({ calls, failed: failures.length, commits: development.commits.length, pullRequests: development.pullRequests.length,
        branches: development.branches.length, problems: development.problems.length,
        truncatedCommits: development.commits.filter((c) => !c.filesComplete).length });
      return development;
    });
  }

  /** `GET /rest/api/2/myself` {name, displayName} and `GET /rest/api/2/serverInfo` {version, ...}. */
  async check(): Promise<Record<string, unknown>> {
    return log.span('check', {}, async (sp) => {
      const myself = recordAt(await this.http.getJson('/rest/api/2/myself'), 'myself');
      const info = recordAt(await this.http.getJson('/rest/api/2/serverInfo'), 'serverInfo');
      const result = { user: personName(myself) ?? textAt(myself.name, 'myself.name'), version: textAt(info.version, 'serverInfo.version') };
      sp.note(result);
      return result;
    });
  }

  // ---------------------------------------------------------------- paging helpers

  /**
   * Every item of a startAt/maxResults/total endpoint (`comment`, `worklog`, `changelog`).
   * Answer: {"startAt", "maxResults", "total", "<listField>": [...]}.
   */
  private async paged(path: string, listField: string, extra: QueryParams = {}): Promise<{ items: unknown[]; pages: number }> {
    const items: unknown[] = [];
    let pages = 0;
    for (let startAt = 0; ;) {
      const answer = recordAt(await this.http.getJson(path, { ...extra, startAt, maxResults: this.pageSize }), `${listField} answer`);
      const page = arrayAt(answer[listField], listField);
      const total = numberAt(answer.total, `${listField}.total`);
      pages++;
      items.push(...page);
      startAt += page.length;
      if (page.length === 0 || startAt >= total) return { items, pages };
    }
  }

  /**
   * Changelog histories. The issue answer embeds `changelog: {startAt, maxResults, total,
   * histories[]}`; when it embeds fewer than `total`, newer servers page the rest with
   * `/changelog` (answer `values[]`, older shapes `histories[]`). A server without that endpoint
   * answers 404: then the embedded part is used and a warn names how many entries are missing.
   */
  private async histories(issuePath: string, key: string): Promise<{ items: unknown[]; pages: number; missing: number }> {
    const answer = recordAt(await this.http.getJson(issuePath, { expand: 'changelog', fields: 'summary' }), 'issue');
    const changelog = recordAt(answer.changelog, 'changelog');
    const embedded = optArray(changelog.histories, 'changelog.histories');
    const total = typeof changelog.total === 'number' ? changelog.total : embedded.length;
    if (total <= embedded.length) return { items: embedded, pages: 1, missing: 0 };
    try {
      const all: unknown[] = [];
      let pages = 1;
      for (let startAt = 0; ;) {
        const page = recordAt(await this.http.getJson(`${issuePath}/changelog`, { startAt, maxResults: this.pageSize }), 'changelog answer');
        const values = arrayAt(page.values ?? page.histories, 'changelog.values');
        const pageTotal = typeof page.total === 'number' ? page.total : total;
        pages++;
        all.push(...values);
        startAt += values.length;
        if (values.length === 0 || startAt >= pageTotal || page.isLast === true) break;
      }
      const items = dedupeById([...embedded, ...all]);
      return { items, pages, missing: Math.max(0, total - items.length) };
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== 'E-TRK-404') throw error;
      const missing = total - embedded.length;
      log.warn('activities.changelog_incomplete', `The server sent ${embedded.length} of ${total} changelog entries and cannot page the rest`,
        { finding: key, received: embedded.length, total, missing }, 'E-TRK-404');
      return { items: embedded, pages: 2, missing };
    }
  }
}

/** Histories by id, first occurrence kept (the embedded and paged lists overlap). */
const dedupeById = (items: readonly unknown[]): unknown[] => {
  const seen = new Set<string>();
  const out: unknown[] = [];
  for (const item of items) {
    const id = optText(recordAt(item, 'changelog.histories[]').id);
    if (id !== null && seen.has(id)) continue;
    if (id !== null) seen.add(id);
    out.push(item);
  }
  return out;
};
