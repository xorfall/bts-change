/**
 * Pure mapping from Jira Data Center REST answers to domain models.
 *
 * No HTTP here: `jiraDataCenter.ts` fetches, this file reads. Every function takes the parsed
 * JSON (`unknown`) and either returns a domain value or throws `AppError('E-TRK-FMT')` naming
 * the field that was missing or of the wrong type (e.g. `fields.status.name`).
 *
 * Times: Jira writes "2026-12-01T10:00:00.000+0300". `Date` does not parse the offset without
 * a colon on every runtime, so `jiraTime` turns "+0300" into "+03:00" first and always
 * returns UTC ISO ("2026-12-01T07:00:00.000Z"). Some development panel answers send epoch
 * milliseconds instead; `jiraTime` accepts a number as epoch milliseconds.
 */

import { AppError } from '../../errors.ts';
import {
  ACTIVITY_KINDS,
  repoKey,
  type Activity,
  type Commit,
  type Development,
  type FieldChange,
  type FileChange,
  type FileChangeType,
  type Finding,
  type IssueSummary,
  type PullRequest,
  type RepoRef,
  type Reviewer,
} from '../../domain/models.ts';
import { splitRepoUrl } from '../http/httpClient.ts';

export type Json = Record<string, unknown>;

// ------------------------------------------------------------------ small readers

/** The error for an answer without an expected field. */
export const formatError = (field: string, detail = ''): AppError =>
  new AppError('E-TRK-FMT', `field "${field}" is missing or has the wrong type${detail ? ` (${detail})` : ''}`, { field });

export const isRecord = (value: unknown): value is Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** A required JSON object. */
export const recordAt = (value: unknown, field: string): Json => {
  if (!isRecord(value)) throw formatError(field);
  return value;
};

/** A required string (a number is accepted and written as a string: Jira ids are sometimes numbers). */
export const textAt = (value: unknown, field: string): string => {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  throw formatError(field);
};

/** An optional string: null when missing or not a string. */
export const optText = (value: unknown): string | null => {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
};

/** A required finite number. */
export const numberAt = (value: unknown, field: string): number => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  throw formatError(field);
};

/** A required array. */
export const arrayAt = (value: unknown, field: string): unknown[] => {
  if (!Array.isArray(value)) throw formatError(field);
  return value;
};

/** An optional array: [] when missing. A present value of another type is still an error. */
export const optArray = (value: unknown, field: string): unknown[] => {
  if (value === undefined || value === null) return [];
  return arrayAt(value, field);
};

/** `value.name` of an optional object such as `resolution` or `priority`. */
const optName = (value: unknown): string | null => (isRecord(value) ? optText(value.name) : null);

/** `displayName` of an optional person object, falling back to its login `name`. */
export const personName = (value: unknown): string | null =>
  isRecord(value) ? (optText(value.displayName) ?? optText(value.name)) : null;

/** The `name` of every object in an optional array (`components`, `fixVersions`, `versions`). */
const namesOf = (value: unknown, field: string): string[] =>
  optArray(value, field).map((entry, i) => textAt(isRecord(entry) ? entry.name : undefined, `${field}[${i}].name`));

// ------------------------------------------------------------------ times

const OFFSET_WITHOUT_COLON = /(T[\d:.]+)([+-]\d{2})(\d{2})$/;

/**
 * Any Jira time as UTC ISO 8601.
 * "2026-12-01T10:00:00.000+0300" -> "2026-12-01T07:00:00.000Z"; a number is epoch milliseconds.
 * Throws E-TRK-FMT naming `field` when the value is missing or not a time.
 */
export const jiraTime = (value: unknown, field: string): string => {
  let date: Date;
  if (typeof value === 'number' && Number.isFinite(value)) date = new Date(value);
  else if (typeof value === 'string' && value) date = new Date(value.replace(OFFSET_WITHOUT_COLON, '$1$2:$3'));
  else throw formatError(field);
  if (Number.isNaN(date.getTime())) throw formatError(field, `not a time: ${String(value)}`);
  return date.toISOString();
};

/** Like `jiraTime`, but null when the value is missing. */
export const optJiraTime = (value: unknown, field: string): string | null =>
  value === undefined || value === null || value === '' ? null : jiraTime(value, field);

// ------------------------------------------------------------------ search

/**
 * One issue of `POST /rest/api/2/search` (asked with fields summary, status, updated):
 *   {"id": "10001", "key": "DEMO-1", "fields": {"summary": "...", "status": {"name": "Open"}, "updated": "...+0300"}}
 */
export const mapIssueSummary = (raw: unknown, baseUrl: string): IssueSummary => {
  const issue = recordAt(raw, 'issues[]');
  const key = textAt(issue.key, 'issues[].key');
  const fields = recordAt(issue.fields, `${key}.fields`);
  return {
    key,
    id: textAt(issue.id, `${key}.id`),
    summary: textAt(fields.summary, `${key}.fields.summary`),
    status: textAt(recordAt(fields.status, `${key}.fields.status`).name, `${key}.fields.status.name`),
    updated: jiraTime(fields.updated, `${key}.fields.updated`),
    url: `${baseUrl}/browse/${key}`,
  };
};

// ------------------------------------------------------------------ finding

/** Fields read into named `Finding` properties; everything else goes to `otherFields`. */
export const MAPPED_FIELDS = [
  'summary', 'status', 'resolution', 'priority', 'issuetype', 'components', 'labels', 'fixVersions', 'versions',
  'reporter', 'assignee', 'created', 'updated', 'description',
] as const;

/** Fields left out of `otherFields` because `activities()` reads them completely. */
export const ACTIVITY_FIELDS = ['comment', 'worklog'] as const;

const LEFT_OUT = new Set<string>([...MAPPED_FIELDS, ...ACTIVITY_FIELDS]);

/**
 * One field value as plain JSON:
 * - strings, numbers, booleans stay;
 * - an object with `displayName`, `value` or `name` (a user, an option, a version) becomes that
 *   string; a cascading option (`{value, child: {value}}`) becomes "parent / child";
 * - an array of values is flattened element by element (so an array of options is string[]);
 * - any other object is kept as it is (nothing is lost).
 */
export const flattenFieldValue = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(flattenFieldValue);
  if (!isRecord(value)) return value;
  const label = optText(value.displayName) ?? optText(value.value) ?? optText(value.name);
  if (label === null) return value;
  const child = isRecord(value.child) ? optText(value.child.value) : null;
  return child === null ? label : `${label} / ${child}`;
};

/**
 * Every remaining non-null field keyed by its display name from the `names` map of
 * `?expand=names` (falling back to the field id). Two fields with one display name are told
 * apart as "Name (customfield_10010)".
 */
export const otherFieldsOf = (fields: Json, names: Json): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const [id, value] of Object.entries(fields)) {
    if (LEFT_OUT.has(id) || value === null || value === undefined) continue;
    const display = optText(names[id]) ?? id;
    const key = Object.prototype.hasOwnProperty.call(out, display) ? `${display} (${id})` : display;
    out[key] = flattenFieldValue(value);
  }
  return out;
};

/**
 * `GET /rest/api/2/issue/{key}?expand=renderedFields,names`:
 *   {"id", "key", "fields": {...every field by id...}, "renderedFields": {"description": "<p>..."},
 *    "names": {"customfield_10100": "Severity", ...}}
 * `title` and `descriptionTables` are left empty: the application fills them.
 */
export const mapFinding = (raw: unknown, baseUrl: string): Finding => {
  const issue = recordAt(raw, 'issue');
  const key = textAt(issue.key, 'key');
  const fields = recordAt(issue.fields, 'fields');
  const rendered = isRecord(issue.renderedFields) ? issue.renderedFields : {};
  const names = isRecord(issue.names) ? issue.names : {};
  return {
    key,
    id: textAt(issue.id, 'id'),
    summary: textAt(fields.summary, 'fields.summary'),
    status: textAt(recordAt(fields.status, 'fields.status').name, 'fields.status.name'),
    resolution: optName(fields.resolution),
    priority: optName(fields.priority),
    issueType: optName(fields.issuetype),
    components: namesOf(fields.components, 'fields.components'),
    labels: optArray(fields.labels, 'fields.labels').map((label, i) => textAt(label, `fields.labels[${i}]`)),
    fixVersions: namesOf(fields.fixVersions, 'fields.fixVersions'),
    affectsVersions: namesOf(fields.versions, 'fields.versions'),
    reporter: personName(fields.reporter),
    assignee: personName(fields.assignee),
    created: jiraTime(fields.created, 'fields.created'),
    updated: jiraTime(fields.updated, 'fields.updated'),
    url: `${baseUrl}/browse/${key}`,
    descriptionRaw: optText(fields.description) ?? '',
    descriptionHtml: optText(rendered.description) ?? '',
    otherFields: otherFieldsOf(fields, names),
    title: null,
    descriptionTables: [],
  };
};

// ------------------------------------------------------------------ activities

/**
 * One entry of `GET /rest/api/2/issue/{key}/comment` (`comments[]`):
 *   {"id": "20001", "author": {"displayName"}, "body": "wiki text", "created": "...+0300"}
 */
export const mapComment = (raw: unknown): Activity => {
  const comment = recordAt(raw, 'comments[]');
  const id = textAt(comment.id, 'comments[].id');
  return {
    kind: 'comment',
    sourceId: id,
    author: personName(comment.author),
    created: jiraTime(comment.created, `comments[${id}].created`),
    body: optText(comment.body),
    changes: [],
    timeSpentSeconds: null,
  };
};

/**
 * One changelog history (`changelog.histories[]` of `?expand=changelog`, or `values[]` of
 * `/changelog`): {"id", "author": {"displayName"}, "created", "items": [{"field", "fromString", "toString"}]}
 */
export const mapHistory = (raw: unknown): Activity => {
  const history = recordAt(raw, 'changelog.histories[]');
  const id = textAt(history.id, 'changelog.histories[].id');
  const changes: FieldChange[] = optArray(history.items, `changelog.histories[${id}].items`).map((item, i) => {
    const entry = recordAt(item, `changelog.histories[${id}].items[${i}]`);
    return {
      field: textAt(entry.field, `changelog.histories[${id}].items[${i}].field`),
      before: optText(entry.fromString),
      after: optText(entry.toString),
    };
  });
  return {
    kind: 'change',
    sourceId: id,
    author: personName(history.author),
    created: jiraTime(history.created, `changelog.histories[${id}].created`),
    body: null,
    changes,
    timeSpentSeconds: null,
  };
};

/**
 * One entry of `GET /rest/api/2/issue/{key}/worklog` (`worklogs[]`):
 *   {"id", "author": {"displayName"}, "comment", "created", "started", "timeSpentSeconds"}
 * `created` is when the work log was written (as for comments and changes); `started` is the
 * fallback when a server leaves it out.
 */
export const mapWorklog = (raw: unknown): Activity => {
  const worklog = recordAt(raw, 'worklogs[]');
  const id = textAt(worklog.id, 'worklogs[].id');
  const spent = worklog.timeSpentSeconds;
  return {
    kind: 'worklog',
    sourceId: id,
    author: personName(worklog.author),
    created: jiraTime(worklog.created ?? worklog.started, `worklogs[${id}].created`),
    body: optText(worklog.comment),
    changes: [],
    timeSpentSeconds: typeof spent === 'number' && Number.isFinite(spent) ? spent : null,
  };
};

const compareIds = (a: string, b: string): number => {
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) return Number(a) - Number(b);
  return a < b ? -1 : a > b ? 1 : 0;
};

/** Oldest first; on equal times comment < change < worklog (ACTIVITY_KINDS order), then by id. */
export const sortActivities = (activities: readonly Activity[]): Activity[] =>
  [...activities].sort((a, b) =>
    (a.created < b.created ? -1 : a.created > b.created ? 1 : 0)
    || ACTIVITY_KINDS.indexOf(a.kind) - ACTIVITY_KINDS.indexOf(b.kind)
    || compareIds(a.sourceId, b.sourceId));

// ------------------------------------------------------------------ development panel

/** The development panel's file change words -> FILE_CHANGE_TYPES. */
const DEV_CHANGE_TYPES: Readonly<Record<string, FileChangeType>> = {
  ADDED: 'ADD',
  MODIFIED: 'MODIFY',
  DELETED: 'DELETE',
  MOVED: 'MOVE',
  COPIED: 'COPY',
};

export const devChangeTypeOf = (value: unknown): FileChangeType =>
  (typeof value === 'string' ? DEV_CHANGE_TYPES[value.toUpperCase()] : undefined) ?? 'UNKNOWN';

/**
 * A pull request's number: from its url (".../pull-requests/12[/overview]") or else its id
 * ("#12" or "12"). null when neither has one.
 */
export const prNumberOf = (url: unknown, id: unknown): number | null => {
  const fromUrl = typeof url === 'string' ? /\/pull-requests\/(\d+)(?:[/?#]|$)/.exec(url) : null;
  if (fromUrl) return Number(fromUrl[1]);
  const fromId = typeof id === 'string' || typeof id === 'number' ? /^#?(\d+)$/.exec(String(id).trim()) : null;
  return fromId ? Number(fromId[1]) : null;
};

/** A RepoRef from a repository web url; null when the url is not a code host repository url. */
export const repoRefOf = (name: string | null, url: string): RepoRef | null => {
  const split = splitRepoUrl(url);
  if (!split) return null;
  return { projectKey: split.projectKey, slug: split.slug, name: name ?? split.slug, url };
};

/** Which development call an answer came from: used in problem words. */
export interface DevCall {
  readonly applicationType: string;
  readonly dataType: string;
}

/** What one development call contributed. */
export interface DevPart {
  readonly commits: Commit[];
  readonly pullRequests: PullRequest[];
  readonly branches: string[];
  readonly problems: string[];
}

/** One `errors[]` entry ("text", {"error": "..."} or {"message": "..."} with an optional
 * `instance.name`) in plain words. */
export const devProblemWords = (entry: unknown, call: DevCall): string => {
  let message: string;
  let instance: string | null = null;
  if (isRecord(entry)) {
    message = optText(entry.error) ?? optText(entry.message) ?? JSON.stringify(entry);
    instance = isRecord(entry.instance) ? (optText(entry.instance.name) ?? optText(entry.instance.baseUrl)) : null;
  } else {
    message = String(entry);
  }
  return `${instance ?? `Linked ${call.applicationType} server`} reported a problem with ${call.dataType} data: ${message}`;
};

const mapDevFile = (raw: unknown, field: string): FileChange => {
  const file = recordAt(raw, field);
  return { path: textAt(file.path, `${field}.path`), changeType: devChangeTypeOf(file.changeType), srcPath: null };
};

/**
 * One commit of `repositories[].commits[]`. The panel lists at most about ten files per
 * commit: `filesComplete` is true only when `fileCount` says the list is whole. Parents are not
 * in this answer: `parents` is [] and the application asks the code host.
 */
export const mapDevCommit = (raw: unknown, repo: RepoRef, field: string): Commit => {
  const commit = recordAt(raw, field);
  const id = textAt(commit.id, `${field}.id`);
  const files = optArray(commit.files, `${field}.files`).map((file, i) => mapDevFile(file, `${field}.files[${i}]`));
  const fileCount = commit.fileCount;
  return {
    repo,
    id,
    displayId: optText(commit.displayId) ?? id.slice(0, 11),
    message: optText(commit.message) ?? '',
    author: personName(commit.author),
    timestamp: jiraTime(commit.authorTimestamp, `${field}.authorTimestamp`),
    files,
    filesComplete: typeof fileCount === 'number' && fileCount <= files.length,
    parents: [],
    merge: commit.merge === true,
    url: optText(commit.url) ?? '',
  };
};

/** One pull request of `detail[].pullRequests[]`; null with a problem when its repository url is
 * not understood. */
const mapDevPullRequest = (raw: unknown, field: string, problems: string[]): PullRequest | null => {
  const pr = recordAt(raw, field);
  const url = textAt(pr.url, `${field}.url`);
  const number = prNumberOf(url, pr.id);
  if (number === null) throw formatError(`${field}.id`, `no pull request number in "${String(pr.id)}"`);
  const repoUrl = optText(pr.repositoryUrl) ?? url;
  const repo = repoRefOf(optText(pr.repositoryName), repoUrl);
  if (!repo) {
    problems.push(`Pull request #${number} was left out: its repository address is not a code host repository (${repoUrl})`);
    return null;
  }
  const reviewers: Reviewer[] = optArray(pr.reviewers, `${field}.reviewers`).map((entry, i) => ({
    name: personName(entry) ?? textAt(undefined, `${field}.reviewers[${i}].name`),
    approved: isRecord(entry) && entry.approved === true,
  }));
  return {
    repo,
    number,
    title: optText(pr.name) ?? '',
    status: textAt(pr.status, `${field}.status`),
    sourceBranch: isRecord(pr.source) ? (optText(pr.source.branch) ?? '') : '',
    destinationBranch: isRecord(pr.destination) ? (optText(pr.destination.branch) ?? '') : '',
    author: personName(pr.author),
    reviewers,
    updated: jiraTime(pr.lastUpdate, `${field}.lastUpdate`),
    url,
  };
};

/**
 * One answer of `GET /rest/dev-status/1.0/issue/detail?issueId&applicationType&dataType`:
 *   {"errors": [...], "detail": [{"repositories": [{"name", "url", "commits": [...]}],
 *     "pullRequests": [...], "branches": [{"name"}], "_instance": {...}}]}
 * Every `detail[]` entry is one linked code host instance; all of them are read.
 */
export const mapDevStatus = (raw: unknown, call: DevCall): DevPart => {
  const answer = recordAt(raw, 'dev-status answer');
  const problems = optArray(answer.errors, 'errors').map((entry) => devProblemWords(entry, call));
  const commits: Commit[] = [];
  const pullRequests: PullRequest[] = [];
  const branches: string[] = [];
  optArray(answer.detail, 'detail').forEach((detailRaw, d) => {
    const detail = recordAt(detailRaw, `detail[${d}]`);
    optArray(detail.repositories, `detail[${d}].repositories`).forEach((repoRaw, r) => {
      const field = `detail[${d}].repositories[${r}]`;
      const repository = recordAt(repoRaw, field);
      const url = textAt(repository.url, `${field}.url`);
      const repo = repoRefOf(optText(repository.name), url);
      if (!repo) {
        problems.push(`Repository ${optText(repository.name) ?? url} was left out: its address is not a code host repository (${url})`);
        return;
      }
      optArray(repository.commits, `${field}.commits`).forEach((commit, c) => commits.push(mapDevCommit(commit, repo, `${field}.commits[${c}]`)));
    });
    optArray(detail.pullRequests, `detail[${d}].pullRequests`).forEach((prRaw, p) => {
      const pr = mapDevPullRequest(prRaw, `detail[${d}].pullRequests[${p}]`, problems);
      if (pr) pullRequests.push(pr);
    });
    optArray(detail.branches, `detail[${d}].branches`).forEach((branchRaw, b) => {
      branches.push(textAt(recordAt(branchRaw, `detail[${d}].branches[${b}]`).name, `detail[${d}].branches[${b}].name`));
    });
  });
  return { commits, pullRequests, branches, problems };
};

/**
 * All parts in one Development: commits deduplicated by (repository, id), pull requests by
 * (repository, number), branches by name, problems kept in order without repeats. The first
 * occurrence wins, except that a commit with a complete file list replaces one without.
 */
export const mergeDevelopment = (parts: readonly DevPart[]): Development => {
  const commits = new Map<string, Commit>();
  const pullRequests = new Map<string, PullRequest>();
  const branches = new Set<string>();
  const problems = new Set<string>();
  for (const part of parts) {
    for (const commit of part.commits) {
      const key = `${repoKey(commit.repo)}@${commit.id}`;
      const known = commits.get(key);
      if (!known || (!known.filesComplete && commit.filesComplete)) commits.set(key, commit);
    }
    for (const pr of part.pullRequests) {
      const key = `${repoKey(pr.repo)}#${pr.number}`;
      if (!pullRequests.has(key)) pullRequests.set(key, pr);
    }
    for (const branch of part.branches) branches.add(branch);
    for (const problem of part.problems) problems.add(problem);
  }
  return { commits: [...commits.values()], pullRequests: [...pullRequests.values()], branches: [...branches], problems: [...problems] };
};
