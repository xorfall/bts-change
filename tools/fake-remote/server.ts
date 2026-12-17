/**
 * A fake of both remote servers on one port, for tests, demos and offline work:
 *
 *   <baseUrl>/jira       a Jira Data Center compatible REST API (version 2 + dev-status 1.0)
 *   <baseUrl>/bitbucket  a Bitbucket Server compatible REST API (1.0)
 *
 * Every answer comes from the story in `data.ts`; document bytes are made per version with
 * `sampleDocx.ts`. Every request needs `Authorization: Bearer demo-token`; otherwise the server
 * answers 401 with that server's own error body shape:
 *   Jira:      {"errorMessages": ["..."], "errors": {}}
 *   Bitbucket: {"errors": [{"context": null, "message": "...", "exceptionName": null}]}
 *
 * Paging is honest and small: Jira lists cap `maxResults` at JIRA_PAGE_CAP, Bitbucket lists cap
 * `limit` at BITBUCKET_PAGE_CAP, and `?expand=changelog` embeds only EMBEDDED_HISTORIES entries.
 *
 * Injected failures: `fail` maps a route name to an HTTP status answered instead of the real
 * answer (every time). Route names, most specific first:
 *   Jira:      search, issue, comment, changelog, worklog, dev-status, dev-status:<dataType>
 *              (repository | pullrequest | branch), myself, serverInfo, jira (every Jira route)
 *   Bitbucket: bb-commit, bb-changes, bb-raw, bb-commits, bb-pr-commits, bb-pr, bb-properties,
 *              bb-users, bitbucket (every Bitbucket route)
 * The CLI reads the same map from FAKE_REMOTE_FAIL ("dev-status=500,bb-raw=503").
 *
 * Every request is kept in `requests` (method, route, path with query, status) so tests can
 * count retries and pages.
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  BITBUCKET_PAGE_CAP,
  CONTENTS,
  DEV_FILES_LIMIT,
  DOCUMENTS_REPO,
  EMBEDDED_HISTORIES,
  FAKE_TOKEN,
  FIELD_NAMES,
  ISSUES,
  JIRA_PAGE_CAP,
  JIRA_PROJECT,
  PULL_REQUESTS,
  commitsBetween,
  commitsOfIssue,
  findCommit,
  findIssue,
  findRepo,
  jiraTimeOf,
  pullRequestsOfIssue,
  resolveRef,
  treeAt,
  ALEX,
  SAM,
  type FakeCommit,
  type FakeIssue,
  type FakePerson,
  type FakeRepo,
} from './data.ts';
import { sampleDocx } from './sampleDocx.ts';

export const FAIL_ENV = 'FAKE_REMOTE_FAIL';

export interface FakeRemoteOptions {
  /** 0 or omitted: any free port. */
  readonly port?: number;
  /** Route name -> HTTP status answered instead (see the module comment for route names). */
  readonly fail?: Readonly<Record<string, number>>;
}

export interface FakeRemoteRequest {
  readonly method: string;
  /** The most specific route name, "unknown" for a path no route serves. */
  readonly route: string;
  readonly path: string;
  readonly status: number;
}

export interface FakeRemote {
  readonly baseUrl: string;
  readonly jiraUrl: string;
  readonly bitbucketUrl: string;
  readonly token: string;
  /** Every request answered so far, oldest first. */
  readonly requests: FakeRemoteRequest[];
  close(): Promise<void>;
}

/** "dev-status=500, bb-raw=503" -> { 'dev-status': 500, 'bb-raw': 503 }. Throws on a malformed entry. */
export const parseFailSpec = (text: string | undefined): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const entry of (text ?? '').split(',').map((part) => part.trim()).filter(Boolean)) {
    const match = /^([\w:-]+)\s*=\s*(\d{3})$/.exec(entry);
    if (!match) throw new Error(`${FAIL_ENV}: "${entry}" is not route=status`);
    out[match[1] as string] = Number(match[2]);
  }
  return out;
};

// ------------------------------------------------------------------ replies

interface Reply {
  readonly status: number;
  readonly json?: unknown;
  readonly bytes?: Uint8Array;
  readonly contentType?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

type Api = 'jira' | 'bitbucket';

const jiraError = (status: number, message: string): Reply => ({ status, json: { errorMessages: [message], errors: {} } });
const bitbucketError = (status: number, message: string, exceptionName: string | null = null): Reply =>
  ({ status, json: { errors: [{ context: null, message, exceptionName }] } });
const errorFor = (api: Api, status: number, message: string): Reply =>
  (api === 'jira' ? jiraError(status, message) : bitbucketError(status, message));
const ok = (json: unknown, headers?: Record<string, string>): Reply => ({ status: 200, json, ...(headers ? { headers } : {}) });

const intParam = (query: URLSearchParams, name: string, fallback: number): number => {
  const value = Number(query.get(name));
  return query.has(name) && Number.isInteger(value) && value >= 0 ? value : fallback;
};

// ------------------------------------------------------------------ the server

/** Starts the fake on 127.0.0.1; resolves once it listens. */
export const startFakeRemote = async (options: FakeRemoteOptions = {}): Promise<FakeRemote> => {
  const fail = { ...(options.fail ?? {}) };
  const requests: FakeRemoteRequest[] = [];
  const docxCache = new Map<string, Promise<Uint8Array>>();
  let baseUrl = '';

  const urls = () => ({ jira: `${baseUrl}/jira`, bitbucket: `${baseUrl}/bitbucket` });

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      handle(req.method ?? 'GET', req.url ?? '/', req.headers.authorization, body)
        .catch((error: unknown) => {
          // A bug in the fake itself: answer 500 and say why on stderr, never hang the client.
          process.stderr.write(`[fake-remote] ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
          return { route: 'unknown', reply: { status: 500, json: { message: String(error) } } as Reply };
        })
        .then(({ route, reply }) => {
          requests.push({ method: req.method ?? 'GET', route, path: req.url ?? '/', status: reply.status });
          const headers: Record<string, string> = { ...(reply.headers ?? {}) };
          let payload: Buffer;
          if (reply.bytes) {
            payload = Buffer.from(reply.bytes);
            headers['Content-Type'] = reply.contentType ?? 'application/octet-stream';
          } else {
            payload = Buffer.from(JSON.stringify(reply.json ?? null), 'utf8');
            headers['Content-Type'] = 'application/json;charset=UTF-8';
          }
          headers['Content-Length'] = String(payload.byteLength);
          res.writeHead(reply.status, headers);
          res.end(payload);
        });
    });
  });

  /** Route names of a request, most specific first; [] for a path no route serves. */
  const routesOf = (api: Api, method: string, path: string, query: URLSearchParams): string[] => {
    if (api === 'jira') {
      if (method === 'POST' && path === '/rest/api/2/search') return ['search'];
      if (method !== 'GET') return [];
      if (/^\/rest\/api\/2\/issue\/[^/]+$/.test(path)) return ['issue'];
      const sub = /^\/rest\/api\/2\/issue\/[^/]+\/(comment|changelog|worklog)$/.exec(path);
      if (sub) return [sub[1] as string];
      if (path === '/rest/dev-status/1.0/issue/detail') return [`dev-status:${query.get('dataType') ?? ''}`, 'dev-status'];
      if (path === '/rest/api/2/myself') return ['myself'];
      if (path === '/rest/api/2/serverInfo') return ['serverInfo'];
      return [];
    }
    if (method !== 'GET') return [];
    if (path === '/rest/api/1.0/application-properties') return ['bb-properties'];
    if (path === '/rest/api/1.0/users') return ['bb-users'];
    const repoPath = /^\/rest\/api\/1\.0\/projects\/[^/]+\/repos\/[^/]+\/(.+)$/.exec(path)?.[1];
    if (!repoPath) return [];
    if (/^commits\/[^/]+\/changes$/.test(repoPath)) return ['bb-changes'];
    if (/^commits\/[^/]+$/.test(repoPath)) return ['bb-commit'];
    if (repoPath === 'commits') return ['bb-commits'];
    if (repoPath.startsWith('raw/')) return ['bb-raw'];
    if (/^pull-requests\/\d+\/commits$/.test(repoPath)) return ['bb-pr-commits'];
    if (/^pull-requests\/\d+$/.test(repoPath)) return ['bb-pr'];
    return [];
  };

  const handle = async (method: string, rawUrl: string, authorization: string | undefined, body: string): Promise<{ route: string; reply: Reply }> => {
    const url = new URL(rawUrl, 'http://fake.invalid');
    const api: Api | null = url.pathname.startsWith('/jira/') ? 'jira' : url.pathname.startsWith('/bitbucket/') ? 'bitbucket' : null;
    if (!api) return { route: 'unknown', reply: { status: 404, json: { message: 'Use /jira or /bitbucket' } } };
    const path = url.pathname.slice(api.length + 1);
    const routes = routesOf(api, method, path, url.searchParams);
    const route = routes[0] ?? 'unknown';
    if (authorization !== `Bearer ${FAKE_TOKEN}`) {
      return {
        route,
        reply: api === 'jira'
          ? jiraError(401, 'You are not authenticated. Authentication required to perform this operation.')
          : bitbucketError(401, 'Authentication failed. Please check your credentials and try again.', 'AuthenticationException'),
      };
    }
    const injected = [...routes, api].find((name) => fail[name] !== undefined);
    if (injected) {
      const status = fail[injected] as number;
      return { route, reply: errorFor(api, status, `Injected failure for ${injected} (HTTP ${status})`) };
    }
    if (!routes.length) return { route, reply: errorFor(api, 404, `No REST resource at ${path}`) };
    const reply = api === 'jira' ? jira(route, path, url.searchParams, body) : await bitbucket(route, path, url.searchParams);
    return { route, reply };
  };

  // ---------------------------------------------------------------- Jira

  const person = (who: FakePerson | null) => who && ({
    self: `${urls().jira}/rest/api/2/user?username=${who.name}`, name: who.name, key: who.name, emailAddress: who.email,
    displayName: who.displayName, active: true, timeZone: 'Europe/Istanbul',
  });

  const commentJson = (issue: FakeIssue, comment: FakeIssue['comments'][number]) => ({
    self: `${urls().jira}/rest/api/2/issue/${issue.id}/comment/${comment.id}`, id: comment.id, author: person(comment.author),
    // Comments may hold links to the code host: {BITBUCKET} stands for its address on this run.
    body: comment.body.split('{BITBUCKET}').join(urls().bitbucket), updateAuthor: person(comment.author), created: jiraTimeOf(comment.created), updated: jiraTimeOf(comment.created),
  });

  const historyJson = (history: FakeIssue['histories'][number]) => ({
    id: history.id, author: person(history.author), created: jiraTimeOf(history.created), items: history.items,
  });

  const worklogJson = (issue: FakeIssue, worklog: FakeIssue['worklogs'][number]) => ({
    self: `${urls().jira}/rest/api/2/issue/${issue.id}/worklog/${worklog.id}`, author: person(worklog.author),
    updateAuthor: person(worklog.author), comment: worklog.comment, created: jiraTimeOf(worklog.created),
    updated: jiraTimeOf(worklog.created), started: jiraTimeOf(worklog.started), timeSpent: `${worklog.timeSpentSeconds / 3600}h`,
    timeSpentSeconds: worklog.timeSpentSeconds, id: worklog.id, issueId: issue.id,
  });

  /** Every field of an issue by id, as GET issue answers them. */
  const allFields = (issue: FakeIssue): Record<string, unknown> => {
    const named = (name: string) => ({ name });
    const customIds = Object.keys(FIELD_NAMES).filter((id) => id.startsWith('customfield_'));
    return {
      summary: issue.summary,
      status: { name: issue.status, id: String(ISSUES.indexOf(issue) + 1), statusCategory: { key: issue.resolution ? 'done' : 'indeterminate' } },
      resolution: issue.resolution ? { name: issue.resolution, id: '10000' } : null,
      priority: { name: issue.priority, id: '3' },
      issuetype: { name: issue.issueType, subtask: false, id: '10002' },
      components: issue.components.map((name, i) => ({ id: String(10500 + i), name })),
      labels: [...issue.labels],
      fixVersions: issue.fixVersions.map((name) => ({ ...named(name), released: false, archived: false })),
      versions: issue.versions.map((name) => ({ ...named(name), released: true, archived: false })),
      reporter: person(issue.reporter),
      assignee: person(issue.assignee),
      created: jiraTimeOf(issue.created),
      updated: jiraTimeOf(issue.updated),
      description: issue.description,
      project: { key: JIRA_PROJECT, name: 'Demo Project', id: '10000' },
      environment: null,
      duedate: null,
      timetracking: issue.worklogs.length ? { timeSpentSeconds: issue.worklogs.reduce((sum, w) => sum + w.timeSpentSeconds, 0) } : {},
      issuelinks: [],
      subtasks: [],
      watches: { watchCount: 1, isWatching: false },
      comment: { comments: issue.comments.map((c) => commentJson(issue, c)), maxResults: issue.comments.length, total: issue.comments.length, startAt: 0 },
      worklog: { startAt: 0, maxResults: 20, total: issue.worklogs.length, worklogs: issue.worklogs.map((w) => worklogJson(issue, w)) },
      ...Object.fromEntries(customIds.map((id) => [id, issue.custom[id] ?? null])),
    };
  };

  const jiraPage = <T>(items: readonly T[], query: URLSearchParams) => {
    const startAt = intParam(query, 'startAt', 0);
    const maxResults = Math.min(intParam(query, 'maxResults', 50) || 50, JIRA_PAGE_CAP);
    return { startAt, maxResults, total: items.length, slice: items.slice(startAt, startAt + maxResults) };
  };

  const jira = (route: string, path: string, query: URLSearchParams, body: string): Reply => {
    switch (route) {
      case 'search': return jiraSearch(body);
      case 'myself': return ok(person(ALEX));
      case 'serverInfo': return ok({ baseUrl: urls().jira, version: '9.12.0', versionNumbers: [9, 12, 0], deploymentType: 'Server', buildNumber: 912000, serverTitle: 'Demo Tracker' });
      case 'dev-status': return devStatus(query);
      default: break;
    }
    if (route.startsWith('dev-status')) return devStatus(query);
    const key = decodeURIComponent(/^\/rest\/api\/2\/issue\/([^/]+)/.exec(path)?.[1] ?? '');
    const issue = findIssue(key);
    if (!issue) return jiraError(404, 'Issue Does Not Exist');
    if (route === 'issue') return jiraIssue(issue, query);
    if (route === 'comment') {
      const page = jiraPage(issue.comments, query);
      return ok({ startAt: page.startAt, maxResults: page.maxResults, total: page.total, comments: page.slice.map((c) => commentJson(issue, c)) });
    }
    if (route === 'changelog') {
      const page = jiraPage(issue.histories, query);
      return ok({ self: `${urls().jira}/rest/api/2/issue/${issue.key}/changelog`, startAt: page.startAt, maxResults: page.maxResults,
        total: page.total, isLast: page.startAt + page.slice.length >= page.total, values: page.slice.map(historyJson) });
    }
    if (route === 'worklog') {
      const page = jiraPage(issue.worklogs, query);
      return ok({ startAt: page.startAt, maxResults: page.maxResults, total: page.total, worklogs: page.slice.map((w) => worklogJson(issue, w)) });
    }
    return jiraError(404, `No REST resource at ${path}`);
  };

  /** POST /rest/api/2/search: every issue of the project for any query; "badfield" in it is a 400. */
  const jiraSearch = (body: string): Reply => {
    let request: { jql?: unknown; startAt?: unknown; maxResults?: unknown; fields?: unknown };
    try {
      request = JSON.parse(body || '{}') as typeof request;
    } catch {
      return jiraError(400, 'The request body is not JSON.');
    }
    if (typeof request.jql !== 'string' || !request.jql.trim()) return jiraError(400, 'The query is empty.');
    if (/badfield/i.test(request.jql)) {
      return { status: 400, json: { errorMessages: ["Field 'badfield' does not exist or you do not have permission to view it."], errors: {} } };
    }
    const startAt = typeof request.startAt === 'number' ? request.startAt : 0;
    const maxResults = Math.min(typeof request.maxResults === 'number' && request.maxResults > 0 ? request.maxResults : 50, JIRA_PAGE_CAP);
    const wanted = Array.isArray(request.fields) ? request.fields.map(String) : ['summary', 'status', 'updated'];
    const issues = ISSUES.slice(startAt, startAt + maxResults).map((issue) => {
      const fields = allFields(issue);
      return { id: issue.id, key: issue.key, self: `${urls().jira}/rest/api/2/issue/${issue.id}`,
        fields: Object.fromEntries(wanted.filter((f) => f in fields).map((f) => [f, fields[f]])) };
    });
    return ok({ expand: 'names,schema', startAt, maxResults, total: ISSUES.length, issues });
  };

  /** GET /rest/api/2/issue/{key}?expand=renderedFields,names,changelog&fields=... */
  const jiraIssue = (issue: FakeIssue, query: URLSearchParams): Reply => {
    const expand = new Set((query.get('expand') ?? '').split(',').map((s) => s.trim()).filter(Boolean));
    const every = allFields(issue);
    const wanted = query.get('fields');
    const fields = wanted ? Object.fromEntries(wanted.split(',').filter((f) => f in every).map((f) => [f, every[f]])) : every;
    const answer: Record<string, unknown> = { expand: [...expand].join(','), id: issue.id, self: `${urls().jira}/rest/api/2/issue/${issue.id}`, key: issue.key, fields };
    if (expand.has('renderedFields')) {
      answer.renderedFields = { description: issue.description === null ? null : renderWiki(issue.description), created: '2 weeks ago', updated: 'last week' };
    }
    if (expand.has('names')) answer.names = Object.fromEntries(Object.keys(fields).map((id) => [id, FIELD_NAMES[id] ?? id]));
    if (expand.has('changelog')) {
      const embedded = issue.histories.slice(0, EMBEDDED_HISTORIES);
      answer.changelog = { startAt: 0, maxResults: embedded.length, total: issue.histories.length, histories: embedded.map(historyJson) };
    }
    return ok(answer);
  };

  // ---------------------------------------------------------------- Jira development panel

  const repoWebUrl = (repo: FakeRepo) => `${urls().bitbucket}/projects/${repo.projectKey}/repos/${repo.slug}`;
  const DEV_CHANGE: Readonly<Record<string, string>> = { ADD: 'ADDED', MODIFY: 'MODIFIED', DELETE: 'DELETED' };
  const instance = () => ({ singleInstance: true, baseUrl: urls().bitbucket, name: 'Code Host', typeName: 'Code host', id: 'f1a2b3c4', type: 'stash' });

  const devCommitJson = (commit: FakeCommit) => ({
    id: commit.id, displayId: commit.id.slice(0, 11), authorTimestamp: jiraTimeOf(commit.time),
    url: `${repoWebUrl(DOCUMENTS_REPO)}/commits/${commit.id}`, author: { name: commit.author.displayName, avatar: '' },
    fileCount: commit.changes.length, merge: commit.parents.length > 1, message: commit.message,
    files: commit.changes.slice(0, DEV_FILES_LIMIT).map((change) => ({
      path: change.path, url: `${repoWebUrl(DOCUMENTS_REPO)}/browse/${change.path}?at=${commit.id}`,
      changeType: DEV_CHANGE[change.type] ?? 'UNKNOWN', linesAdded: 1, linesRemoved: change.type === 'ADD' ? 0 : 1,
    })),
  });

  /** GET /rest/dev-status/1.0/issue/detail?issueId&applicationType&dataType */
  const devStatus = (query: URLSearchParams): Reply => {
    const issue = findIssue(query.get('issueId') ?? '');
    const dataType = query.get('dataType');
    if (!issue || query.get('applicationType') !== 'stash') return ok({ errors: [], detail: [] });
    const repository = { name: DOCUMENTS_REPO.name, url: repoWebUrl(DOCUMENTS_REPO), avatar: '' };
    if (dataType === 'repository') {
      const commits = commitsOfIssue(issue.key);
      const repositories = commits.length ? [{ ...repository, commits: [...commits].reverse().map(devCommitJson) }] : [];
      return ok({ errors: [], detail: [{ repositories, _instance: instance() }] });
    }
    if (dataType === 'pullrequest') {
      const pullRequests = pullRequestsOfIssue(issue.key).map((pr) => ({
        author: { name: pr.author.displayName, avatar: '' }, id: `#${pr.number}`, name: pr.title, commentCount: 1,
        source: { branch: pr.source, url: `${repoWebUrl(DOCUMENTS_REPO)}/browse?at=refs/heads/${pr.source}` },
        destination: { branch: pr.destination, url: `${repoWebUrl(DOCUMENTS_REPO)}/browse?at=refs/heads/${pr.destination}` },
        reviewers: pr.reviewers.map((r) => ({ name: r.person.displayName, avatar: '', approved: r.approved })),
        status: pr.status, url: `${repoWebUrl(DOCUMENTS_REPO)}/pull-requests/${pr.number}`, lastUpdate: jiraTimeOf(pr.updated),
        repositoryId: '1', repositoryName: DOCUMENTS_REPO.name, repositoryUrl: repoWebUrl(DOCUMENTS_REPO),
      }));
      return ok({ errors: [], detail: [{ branches: [], pullRequests, _instance: instance() }] });
    }
    if (dataType === 'branch') {
      const branches = issue.branches.map((name) => ({
        name, url: `${repoWebUrl(DOCUMENTS_REPO)}/browse?at=refs/heads/${name}`,
        createPullRequestUrl: `${repoWebUrl(DOCUMENTS_REPO)}/pull-requests?create&sourceBranch=refs/heads/${name}`,
        repository, lastCommit: devCommitJson(findCommit(DOCUMENTS_REPO, DOCUMENTS_REPO.branches[name] ?? '') as FakeCommit),
      }));
      return ok({ errors: [], detail: [{ branches, repositories: [], pullRequests: [], _instance: instance() }] });
    }
    return ok({ errors: [{ error: `Unknown data type ${String(dataType)}`, instance: instance() }], detail: [] });
  };

  // ---------------------------------------------------------------- Bitbucket

  const bbUser = (who: FakePerson) => ({ name: who.name, emailAddress: who.email, id: PEOPLE_IDS[who.name] ?? 0, displayName: who.displayName,
    active: true, slug: who.name, type: 'NORMAL' });

  const bbCommitJson = (commit: FakeCommit) => ({
    id: commit.id, displayId: commit.id.slice(0, 11), author: bbUser(commit.author), authorTimestamp: commit.time,
    committer: bbUser(commit.author), committerTimestamp: commit.time, message: commit.message,
    parents: commit.parents.map((id) => ({ id, displayId: id.slice(0, 11) })),
  });

  const bbPage = (values: readonly unknown[], query: URLSearchParams) => {
    const start = intParam(query, 'start', 0);
    const limit = Math.min(intParam(query, 'limit', 25) || 25, BITBUCKET_PAGE_CAP);
    const slice = values.slice(start, start + limit);
    const isLastPage = start + slice.length >= values.length;
    return { size: slice.length, limit, isLastPage, values: slice, start, ...(isLastPage ? {} : { nextPageStart: start + slice.length }) };
  };

  const pathJson = (path: string) => {
    const components = path.split('/');
    const name = components[components.length - 1] ?? '';
    const dot = name.lastIndexOf('.');
    return { components, parent: components.slice(0, -1).join('/'), name, ...(dot > 0 ? { extension: name.slice(dot + 1) } : {}), toString: path };
  };

  const fileBytes = (contentKey: string): Promise<Uint8Array> => {
    const content = CONTENTS[contentKey];
    if (!content) return Promise.reject(new Error(`no content ${contentKey}`));
    if (content.kind === 'text') return Promise.resolve(new Uint8Array(Buffer.from(content.text, 'utf8')));
    let cached = docxCache.get(contentKey);
    if (!cached) {
      cached = sampleDocx(content.spec);
      docxCache.set(contentKey, cached);
    }
    return cached;
  };

  const bitbucket = async (route: string, path: string, query: URLSearchParams): Promise<Reply> => {
    if (route === 'bb-properties') return ok({ version: '8.19.0', buildNumber: '8019000', buildDate: '1764547200000', displayName: 'Code Host' });
    if (route === 'bb-users') {
      return ok({ ...bbPage([bbUser(ALEX), bbUser(SAM)], new URLSearchParams({ start: '0', limit: query.get('limit') ?? '25' })) },
        { 'X-AUSERNAME': ALEX.name });
    }
    const match = /^\/rest\/api\/1\.0\/projects\/([^/]+)\/repos\/([^/]+)\/(.+)$/.exec(path);
    const repo = match ? findRepo(decodeURIComponent(match[1] as string), decodeURIComponent(match[2] as string)) : undefined;
    if (!match || !repo) {
      return bitbucketError(404, `Repository ${match ? `${match[1]}/${match[2]}` : path} does not exist.`, 'NoSuchRepositoryException');
    }
    const rest = match[3] as string;
    const noCommit = (ref: string) => bitbucketError(404, `Commit '${ref}' does not exist in repository '${repo.slug}'.`, 'NoSuchCommitException');

    if (route === 'bb-commit' || route === 'bb-changes') {
      const ref = decodeURIComponent(/^commits\/([^/]+)/.exec(rest)?.[1] ?? '');
      const id = resolveRef(repo, ref);
      const commit = id ? findCommit(repo, id) : undefined;
      if (!commit) return noCommit(ref);
      if (route === 'bb-commit') return ok(bbCommitJson(commit));
      const values = commit.changes.map((change) => ({
        contentId: `${commit.id.slice(0, 8)}${change.path.length}`, path: pathJson(change.path), executable: false,
        percentUnchanged: -1, type: change.type, nodeType: 'FILE', properties: { gitChangeType: change.type },
      }));
      return ok({ fromHash: commit.parents[0] ?? null, toHash: commit.id, properties: {}, ...bbPage(values, query) });
    }
    if (route === 'bb-commits') {
      const untilRef = query.get('until') ?? 'main';
      const until = resolveRef(repo, untilRef);
      if (!until) return noCommit(untilRef);
      const sinceRef = query.get('since');
      const since = sinceRef ? resolveRef(repo, sinceRef) : null;
      if (sinceRef && !since) return noCommit(sinceRef);
      const commits = commitsBetween(repo, until, since ?? null, query.get('path'));
      return ok(bbPage(commits.map(bbCommitJson), query));
    }
    if (route === 'bb-raw') {
      const filePath = rest.slice('raw/'.length).split('/').map(decodeURIComponent).join('/');
      const atRef = query.get('at') ?? 'main';
      const at = resolveRef(repo, atRef);
      if (!at) return noCommit(atRef);
      const contentKey = treeAt(repo, at).get(filePath);
      if (contentKey === undefined) {
        return bitbucketError(404, `The path "${filePath}" does not exist at revision "${at}"`, 'NoSuchPathException');
      }
      const isDocx = CONTENTS[contentKey]?.kind === 'docx';
      return {
        status: 200,
        bytes: await fileBytes(contentKey),
        contentType: isDocx ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' : 'text/plain;charset=UTF-8',
      };
    }
    if (route === 'bb-pr-commits' || route === 'bb-pr') {
      const number = Number(/^pull-requests\/(\d+)/.exec(rest)?.[1]);
      const pr = repo === DOCUMENTS_REPO ? PULL_REQUESTS.find((p) => p.number === number) : undefined;
      if (!pr) return bitbucketError(404, `Pull request ${number} does not exist in ${repo.projectKey}/${repo.slug}.`, 'NoSuchPullRequestException');
      if (route === 'bb-pr') return ok({ id: pr.number, version: 1, title: pr.title, ...(pr.description ? { description: pr.description } : {}), state: pr.status });
      const commits = pr.commits.map((id) => findCommit(repo, id) as FakeCommit);
      return ok(bbPage(commits.map(bbCommitJson), query));
    }
    return bitbucketError(404, `No REST resource at ${path}`);
  };

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    baseUrl,
    jiraUrl: urls().jira,
    bitbucketUrl: urls().bitbucket,
    token: FAKE_TOKEN,
    requests,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    }),
  };
};

/** Bitbucket user ids by login name. */
const PEOPLE_IDS: Readonly<Record<string, number>> = { [ALEX.name]: 101, [SAM.name]: 102 };

// ------------------------------------------------------------------ wiki rendering

const escapeHtml = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const inline = (text: string): string => escapeHtml(text).replace(/\*([^*\n]+)\*/g, '<b>$1</b>').replace(/\n/g, '<br/>');

/**
 * A small stand-in for the tracker's wiki renderer: headings (`h2. `), tables (`||head||`,
 * `|cell|`, a row may continue over several lines until it ends with `|`), `*bold*` and
 * paragraphs. Enough for `renderedFields.description` to look like the real thing.
 */
export const renderWiki = (markup: string): string => {
  const out: string[] = [];
  let paragraph: string[] = [];
  let table: string[] = [];
  let row = '';
  const cells = (line: string, delimiter: string) => line.slice(delimiter.length, line.length - delimiter.length).split(delimiter);
  const flushParagraph = () => {
    if (paragraph.length) out.push(`<p>${inline(paragraph.join('\n'))}</p>`);
    paragraph = [];
  };
  const pushRow = () => {
    table.push(`<tr>${cells(row, '|').map((c) => `<td class="wiki-td">${inline(c.trim())}</td>`).join('')}</tr>`);
    row = '';
  };
  const flushTable = () => {
    if (row) pushRow();
    if (table.length) out.push(`<div class="table-wrap"><table class="wiki-table"><tbody>${table.join('')}</tbody></table></div>`);
    table = [];
  };
  for (const line of markup.split('\n')) {
    if (row) {
      row += `\n${line}`;
      if (row.endsWith('|')) pushRow();
      continue;
    }
    const heading = /^h([1-6])\.\s+(.*)$/.exec(line);
    if (heading) {
      flushParagraph();
      flushTable();
      out.push(`<h${heading[1]}>${inline(heading[2] as string)}</h${heading[1]}>`);
    } else if (line.startsWith('||')) {
      flushParagraph();
      table.push(`<tr>${cells(line, '||').map((c) => `<th class="wiki-th">${inline(c.trim())}</th>`).join('')}</tr>`);
    } else if (line.startsWith('|')) {
      flushParagraph();
      row = line;
      if (row.length > 1 && row.endsWith('|')) pushRow();
    } else if (!line.trim()) {
      flushParagraph();
      flushTable();
    } else {
      flushTable();
      paragraph.push(line);
    }
  }
  flushParagraph();
  flushTable();
  return out.join('\n');
};
