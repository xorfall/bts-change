/**
 * Use case: sync one finding in full.
 *
 * 1. The issue with every field, its description tables, and every activity.
 * 2. The development panel: commits and pull requests.
 * 3. For every linked commit whose file list is incomplete or whose parents are unknown, the
 *    code host is asked (the panel lists at most a few files per commit and no parents).
 *
 * A failure of step 3 for one commit does not lose steps 1–2: it is logged with its code,
 * kept as a development problem, and the sync reports it.
 *
 * Sync links only what the tracker's development panel lists. Links written in the messages are
 * offered by Find commits (commitLinks.ts) and linked only when the user presses Link.
 */

import type { Commit, Development } from '../domain/models.ts';
import { parseWikiTables } from '../domain/wikiTables.ts';
import { matchTitle } from '../domain/titlePattern.ts';
import { asAppError } from '../errors.ts';
import { currentRef, getLogger, withBaggage } from '../observability/log.ts';
import { titlePatternOf } from './discoverFindings.ts';
import type { FindingStore } from './findingStore.ts';
import type { Clock, CodeHost, IssueTracker } from './ports.ts';
import type { Settings } from './settings.ts';

const log = getLogger('sync');

export interface SyncDeps {
  readonly tracker: IssueTracker;
  readonly codeHost: CodeHost;
  readonly store: FindingStore;
  readonly clock: Clock;
}

export interface SyncResult {
  readonly key: string;
  readonly activities: number;
  readonly commits: number;
  readonly pullRequests: number;
  readonly problems: readonly string[];
  readonly ref: string | null;
}

export const syncFinding = (deps: SyncDeps, settings: Settings, key: string): Promise<SyncResult> =>
  withBaggage({ finding: key }, () => log.span('finding', { key }, async (sp) => {
    const raw = await deps.tracker.finding(key);
    const finding = {
      ...raw,
      title: matchTitle(titlePatternOf(settings), raw.summary),
      descriptionTables: parseWikiTables(raw.descriptionRaw),
    };
    const activities = await deps.tracker.activities(key);
    const at = deps.clock.nowIso();
    deps.store.saveFinding(finding, activities, at, currentRef());

    const development = await deps.tracker.development(finding.id);
    const completed = await completeCommits(deps.codeHost, development.commits);
    const problems = [...development.problems, ...completed.problems];
    const full: Development = { ...development, commits: completed.commits, problems };
    deps.store.saveDevelopment(key, full, deps.clock.nowIso());

    sp.note({ activities: activities.length, commits: full.commits.length, pullRequests: full.pullRequests.length, problems: problems.length });
    return { key, activities: activities.length, commits: full.commits.length, pullRequests: full.pullRequests.length, problems, ref: currentRef() };
  }));

const completeCommits = async (codeHost: CodeHost, commits: readonly Commit[]): Promise<{ commits: Commit[]; problems: string[] }> => {
  const out: Commit[] = [];
  const problems: string[] = [];
  for (const commit of commits) {
    if (commit.filesComplete && commit.parents.length) {
      out.push(commit);
      continue;
    }
    try {
      const detail = await codeHost.commit(commit.repo, commit.id);
      const files = commit.filesComplete ? commit.files : await codeHost.changes(commit.repo, commit.id);
      out.push({ ...commit, parents: detail.parents, merge: detail.merge, files, filesComplete: true, url: commit.url || detail.url });
    } catch (error) {
      const app = asAppError(error);
      log.warn('sync.commit_incomplete', 'Commit details could not be read from the code host', { commit: commit.id, repo: commit.repo.slug, detail: app.detail }, app.code);
      problems.push(`Commit ${commit.displayId}: ${app.spec.title} (${app.code})`);
      out.push(commit);
    }
  }
  return { commits: out, problems };
};
