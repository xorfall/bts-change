/**
 * Planning which two versions of each document a finding is judged by.
 *
 * Strategy "commits" (default): for every document path touched by the finding's own
 * commits, the base is the first parent of the earliest such commit and the head is the
 * latest such commit. Merge commits are ignored (their file lists include everything merged).
 *
 * The planner only decides which commits. Resolving parents and finding foreign commits in
 * between needs the code host and happens in the application layer.
 */

import { repoKey, type Commit, type FileChangeType, type RepoRef } from './models.ts';

export interface DocumentFilter {
  /** Globs matched against the repository path and against the file name, case-insensitively. */
  readonly include: readonly string[];
  readonly exclude: readonly string[];
}

export const DEFAULT_DOCUMENT_FILTER: DocumentFilter = {
  include: ['*.docx'],
  exclude: ['~$*'], // Word's lock files
};

/** Glob with `*` (no slash), `**` (anything) and `?`. */
export const globToRegExp = (glob: string): RegExp => {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i] as string;
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        out += '.*';
        i++;
      } else out += '[^/]*';
    } else if (ch === '?') out += '[^/]';
    else out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`, 'i');
};

export const acceptsDocument = (filter: DocumentFilter, path: string): boolean => {
  const name = path.split('/').pop() ?? path;
  const hit = (glob: string): boolean => {
    const re = globToRegExp(glob);
    return re.test(path) || re.test(name);
  };
  if (filter.exclude.some(hit)) return false;
  return filter.include.some(hit);
};

export interface PlannedRange {
  readonly repo: RepoRef;
  readonly path: string;
  /** The base is the first parent of this commit. */
  readonly firstCommit: string;
  /** null when the last linked change deleted the file. */
  readonly lastCommit: string | null;
  readonly linkedCommits: readonly string[];
  /** The first linked commit added the file: there is no base version. */
  readonly addedInFirst: boolean;
  /** The path before a move, when the first linked change moved the file. */
  readonly basePath: string | null;
}

interface Touch {
  readonly commit: Commit;
  readonly type: FileChangeType;
  readonly srcPath: string | null;
}

/** Commits must carry complete `files`. Ordered by timestamp, then by the order given. */
export const planRanges = (commits: readonly Commit[], filter: DocumentFilter): PlannedRange[] => {
  const ordered = commits.map((commit, index) => ({ commit, index }))
    .sort((a, b) => a.commit.timestamp.localeCompare(b.commit.timestamp) || a.index - b.index);
  const touches = new Map<string, { repo: RepoRef; path: string; history: Touch[] }>();
  for (const { commit } of ordered) {
    if (commit.merge) continue;
    for (const change of commit.files) {
      if (!acceptsDocument(filter, change.path)) continue;
      const key = `${repoKey(commit.repo)}\u0000${change.path}`;
      const entry = touches.get(key) ?? { repo: commit.repo, path: change.path, history: [] };
      entry.history.push({ commit, type: change.changeType, srcPath: change.srcPath });
      touches.set(key, entry);
    }
  }
  return [...touches.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, { repo, path, history }]) => {
      const first = history[0] as Touch;
      const last = history[history.length - 1] as Touch;
      return {
        repo,
        path,
        firstCommit: first.commit.id,
        lastCommit: last.type === 'DELETE' ? null : last.commit.id,
        linkedCommits: history.map((t) => t.commit.id),
        addedInFirst: (first.type === 'ADD' || first.type === 'COPY') && first.srcPath === null,
        basePath: first.type === 'MOVE' ? first.srcPath : null,
      };
    });
};
