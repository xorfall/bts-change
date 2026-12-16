/**
 * Pure mapping from Bitbucket Server / Data Center REST answers (API 1.0) to domain models,
 * and the paths those answers come from.
 *
 * No HTTP here: `bitbucketServer.ts` fetches, this file reads. A missing or wrongly typed field
 * throws `AppError('E-HOST-FMT')` naming the field. Bitbucket sends times as epoch
 * milliseconds; `bitbucketTime` turns them into UTC ISO.
 *
 * Paged answers all share one shape:
 *   {"size": 2, "limit": 25, "start": 0, "isLastPage": false, "nextPageStart": 2, "values": [...]}
 * The next page starts at `nextPageStart`; the last page says `isLastPage: true`.
 */

import { AppError } from '../../errors.ts';
import type { Commit, FileChange, FileChangeType, RepoRef } from '../../domain/models.ts';
import { FILE_CHANGE_TYPES } from '../../domain/models.ts';

export type Json = Record<string, unknown>;

export const formatError = (field: string, detail = ''): AppError =>
  new AppError('E-HOST-FMT', `field "${field}" is missing or has the wrong type${detail ? ` (${detail})` : ''}`, { field });

const isRecord = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value);

export const recordAt = (value: unknown, field: string): Json => {
  if (!isRecord(value)) throw formatError(field);
  return value;
};

export const textAt = (value: unknown, field: string): string => {
  if (typeof value === 'string' && value) return value;
  throw formatError(field);
};

const optText = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);

/** Epoch milliseconds (as Bitbucket sends every time) -> UTC ISO. */
export const bitbucketTime = (value: unknown, field: string): string => {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw formatError(field);
  return new Date(value).toISOString();
};

// ------------------------------------------------------------------ paths

/**
 * `/rest/api/1.0/projects/{project}/repos/{slug}`. A personal repository's project key is
 * "~USER" and goes into the path as it is ("~" needs no escaping).
 */
export const repoApiPath = (repo: Pick<RepoRef, 'projectKey' | 'slug'>): string =>
  `/rest/api/1.0/projects/${encodeURIComponent(repo.projectKey)}/repos/${encodeURIComponent(repo.slug)}`;

/** The repository's web path: `/projects/DOC/repos/documents`, or `/users/adoe/repos/notes` for "~ADOE". */
export const repoWebPath = (repo: Pick<RepoRef, 'projectKey' | 'slug'>): string =>
  repo.projectKey.startsWith('~')
    ? `/users/${encodeURIComponent(repo.projectKey.slice(1).toLowerCase())}/repos/${encodeURIComponent(repo.slug)}`
    : `/projects/${encodeURIComponent(repo.projectKey)}/repos/${encodeURIComponent(repo.slug)}`;

/** A file path for the `raw` endpoint: every segment escaped, the slashes kept. */
export const encodeFilePath = (path: string): string =>
  path.split('/').filter((segment) => segment !== '').map(encodeURIComponent).join('/');

// ------------------------------------------------------------------ pages

export interface BitbucketPage {
  readonly values: unknown[];
  /** null on the last page. */
  readonly nextPageStart: number | null;
}

/** Reads one paged answer; `field` names the endpoint in errors. */
export const readPage = (raw: unknown, field: string): BitbucketPage => {
  const page = recordAt(raw, field);
  if (!Array.isArray(page.values)) throw formatError(`${field}.values`);
  if (page.isLastPage === true) return { values: page.values, nextPageStart: null };
  if (typeof page.nextPageStart !== 'number') {
    // isLastPage false (or missing) without a next start: the answer cannot be paged honestly.
    if (page.isLastPage === false) throw formatError(`${field}.nextPageStart`);
    return { values: page.values, nextPageStart: null };
  }
  return { values: page.values, nextPageStart: page.nextPageStart };
};

// ------------------------------------------------------------------ commits and changes

/**
 * A commit as `GET .../commits/{id}` and the commit lists answer it:
 *   {"id", "displayId", "author": {"name", "displayName"?, "emailAddress"}, "authorTimestamp": 1764572400000,
 *    "message", "parents": [{"id", "displayId"}]}
 * `files` is left empty and `filesComplete` false: `changes` lists them.
 */
export const mapCommit = (raw: unknown, repo: RepoRef, baseUrl: string, field = 'commit'): Commit => {
  const commit = recordAt(raw, field);
  const id = textAt(commit.id, `${field}.id`);
  const parentsRaw = commit.parents;
  if (!Array.isArray(parentsRaw)) throw formatError(`${field}.parents`);
  const parents = parentsRaw.map((parent, i) => textAt(recordAt(parent, `${field}.parents[${i}]`).id, `${field}.parents[${i}].id`));
  const author = isRecord(commit.author) ? (optText(commit.author.displayName) ?? optText(commit.author.name)) : null;
  return {
    repo,
    id,
    displayId: optText(commit.displayId) ?? id.slice(0, 11),
    message: typeof commit.message === 'string' ? commit.message : '',
    author,
    timestamp: bitbucketTime(commit.authorTimestamp, `${field}.authorTimestamp`),
    files: [],
    filesComplete: false,
    parents,
    merge: parents.length > 1,
    url: `${baseUrl}${repoWebPath(repo)}/commits/${encodeURIComponent(id)}`,
  };
};

const KNOWN_TYPES = new Set<string>(FILE_CHANGE_TYPES);

export const changeTypeOf = (value: unknown): FileChangeType =>
  typeof value === 'string' && KNOWN_TYPES.has(value) ? (value as FileChangeType) : 'UNKNOWN';

/** A path object {"components": [...], "name", "toString": "docs/ABC.docx"} as its string. */
const pathText = (value: unknown, field: string): string => textAt(recordAt(value, field).toString, `${field}.toString`);

/**
 * One entry of `GET .../commits/{id}/changes` (`values[]`):
 *   {"path": {"toString": "docs/ABC.docx"}, "srcPath": {"toString": ...}?, "type": "MODIFY"}
 */
export const mapChange = (raw: unknown, field = 'changes.values[]'): FileChange => {
  const change = recordAt(raw, field);
  return {
    path: pathText(change.path, `${field}.path`),
    changeType: changeTypeOf(change.type),
    srcPath: change.srcPath === undefined || change.srcPath === null ? null : pathText(change.srcPath, `${field}.srcPath`),
  };
};

/** The commit id of one entry of a commit list. */
export const commitIdOf = (raw: unknown, field: string): string => textAt(recordAt(raw, field).id, `${field}.id`);
