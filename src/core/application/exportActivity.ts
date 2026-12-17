/**
 * Use case: export a document's change activity. For each chosen document, one Word file that
 * shows start -> end of all the review items' work as tracked changes; every change carries the
 * number of the review item that made it as its comment, and nothing else.
 *
 * For one document (a file in a repository):
 *   1. Versions. The compared findings of the document are joined: base = the version before the
 *      earliest linked commit, head = the latest version that holds every linked commit (a
 *      finding's head, else the tip of the default branch). A finding whose commits are in no
 *      such version (an unmerged branch) gets a file of its own, so nothing is left out.
 *   2. Compare base -> head with the engine chosen in Settings. With one finding its stored
 *      comparison is used as it is.
 *   3. Whose change. Every commit in between is compared on its own with the built-in engine
 *      (parent -> commit), and each change is tied to the commits that made it
 *      (domain/changeAttribution.ts). The commit's findings give the item numbers. A finding of
 *      several items gives those whose section holds the change and those the commit's message
 *      names: both when they agree, else the section's, else the message's, else all its items.
 *   4. Write. Changes made only by other work are accepted into the text without marks; a change
 *      that cannot be tied to an item keeps its mark with "<prefix>?" and is counted.
 *
 * Documents of a finding: those whose file name holds its document type; when none does, all.
 */

import { matchChanges, parseSectionRef } from '../domain/aiMatch.ts';
import { attributeChanges, type ChangeStep } from '../domain/changeAttribution.ts';
import { itemsIn } from '../domain/messageLinks.ts';
import { repoKey, type ChangeItem, type Commit, type RepoRef } from '../domain/models.ts';
import { AppError, asAppError, type ErrorView } from '../errors.ts';
import { currentRef, getLogger } from '../observability/log.ts';
import { writeRedline, type DocumentDeps } from './buildDocumentChanges.ts';
import type { FindingFacts, FindingStore, StoredReviewItem } from './findingStore.ts';
import type { JobContext } from './jobs.ts';
import type { ChangeActivityWriter, ExportFolder, RedlineEngine } from './ports.ts';
import type { Settings } from './settings.ts';
import type { DocumentChangeView } from './views.ts';

const log = getLogger('export');
/** Commits by other work compared per document; more only leaves changes untied ("?"). */
const MAX_OTHER_COMMITS = 60;
const STEP_ENGINE = 'openxml';
const FILE_WORDS = 'change activity';

export interface ExportDeps extends DocumentDeps {
  readonly writer: ChangeActivityWriter;
  readonly folder: ExportFolder;
}

export interface ExportDocument {
  /** "<repoKey>\n<path>" */
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly repoKey: string;
  readonly items: readonly number[];
  readonly findings: readonly string[];
  /** Findings with commits linked after their last compare: compare again to export those too. */
  readonly stale: readonly string[];
}

export interface ExportList {
  readonly documents: readonly ExportDocument[];
  /** Findings whose work is in no listed document, with why. */
  readonly waiting: readonly { readonly key: string; readonly docType: string; readonly items: readonly number[]; readonly reason: 'notsynced' | 'nocommit' | 'notcompared' | 'failed' }[];
}

export interface ExportFile {
  readonly documentId: string;
  readonly name: string;
  /** The saved file's name in the folder; null when it failed. */
  readonly file: string | null;
  readonly error: ErrorView | null;
  readonly findings: readonly string[];
  /** Items with a change in the file, and the findings' items without one. */
  readonly items: readonly number[];
  readonly without: readonly number[];
  readonly changes: number;
  readonly comments: number;
  /** Changes marked "?": they could not be tied to an item. */
  readonly untied: number;
  /** Changes by other work, in the text without marks. */
  readonly otherWork: number;
  readonly note: string | null;
}

export interface ExportResult {
  readonly folder: string;
  readonly files: readonly ExportFile[];
  readonly ref: string | null;
}

interface Source {
  readonly finding: FindingFacts;
  readonly record: DocumentChangeView;
}

interface Group {
  readonly id: string;
  readonly path: string;
  readonly repoKey: string;
  readonly sources: readonly Source[];
}

const nameOf = (path: string): string => path.split('/').pop() ?? path;
const unique = <T>(values: readonly T[]): T[] => [...new Set(values)];
const numbers = (values: readonly number[]): number[] => unique(values).sort((a, b) => a - b);

// ------------------------------------------------------------------ what can be exported

const documentsOf = (store: FindingStore, finding: FindingFacts): DocumentChangeView[] => {
  const all = store.findingDetail(finding.key)?.documents ?? [];
  const type = finding.docType?.toUpperCase();
  const ofType = type ? all.filter((d) => nameOf(d.path).toUpperCase().includes(type)) : [];
  return (ofType.length ? ofType : [...all]).filter((d) => d.status === 'ready');
};

const groupsOf = (store: FindingStore, findings: readonly FindingFacts[]): Group[] => {
  const sources = findings.flatMap((finding) => documentsOf(store, finding).map((record): Source => ({ finding, record })));
  // A moved document is one document: its old path leads to the new one.
  const movedTo = new Map<string, string>();
  for (const { record } of sources) if (record.basePath && record.basePath !== record.path) movedTo.set(`${record.repoKey}\n${record.basePath}`, `${record.repoKey}\n${record.path}`);
  const finalId = (id: string): string => {
    const seen = new Set<string>();
    let at = id;
    while (movedTo.has(at) && !seen.has(at)) {
      seen.add(at);
      at = movedTo.get(at) as string;
    }
    return at;
  };
  const groups = new Map<string, Source[]>();
  for (const source of sources) {
    const id = finalId(`${source.record.repoKey}\n${source.record.path}`);
    groups.set(id, [...(groups.get(id) ?? []), source]);
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([id, list]) => {
    const [repo = '', path = ''] = id.split('\n');
    return { id, repoKey: repo, path, sources: list };
  });
};

const withItems = (store: FindingStore): FindingFacts[] => store.findingFacts().filter((f) => f.items.length > 0);

const isStale = (store: FindingStore, { finding, record }: Source): boolean =>
  record.strategy !== 'manual' && store.findingCommits(finding.key).some((c) => !c.merge && repoKey(c.repo) === record.repoKey && c.files.some((f) => f.path === record.path) && !record.linkedCommits.includes(c.id));

export const exportList = (store: FindingStore): ExportList => {
  const findings = withItems(store);
  const groups = groupsOf(store, findings);
  const listed = new Set(groups.flatMap((g) => g.sources.map((s) => s.finding.key)));
  return {
    documents: groups.map((g) => ({
      id: g.id, name: nameOf(g.path), path: g.path, repoKey: g.repoKey,
      items: numbers(g.sources.flatMap((s) => s.finding.items)),
      findings: unique(g.sources.map((s) => s.finding.key)),
      stale: unique(g.sources.filter((s) => isStale(store, s)).map((s) => s.finding.key)),
    })),
    waiting: findings.filter((f) => !listed.has(f.key)).map((f) => ({
      key: f.key, docType: f.docType ?? '', items: f.items,
      reason: !f.syncedAt ? 'notsynced' as const : f.commitCount === 0 ? 'nocommit' as const : f.documentState === 'failed' ? 'failed' as const : 'notcompared' as const,
    })),
  };
};

// ------------------------------------------------------------------ versions

/** One output file: which findings it holds and between which versions. */
interface Plan {
  readonly sources: readonly Source[];
  readonly repo: RepoRef;
  readonly path: string;
  readonly basePath: string | null;
  readonly baseCommit: string | null;
  readonly headCommit: string | null;
  /** Commits in between that belong to none of the sources. */
  readonly others: readonly string[];
}

const commitsNeeded = (s: Source): readonly string[] => (s.record.linkedCommits.length ? s.record.linkedCommits : s.record.headCommit ? [s.record.headCommit] : []);

class DocumentExport {
  private readonly deps: ExportDeps;
  private readonly settings: Settings;
  private readonly group: Group;
  private readonly repo: RepoRef;
  private readonly commits = new Map<string, Commit>();
  /** The exported findings of this document by key. */
  private readonly findings: ReadonlyMap<string, FindingFacts>;
  private readonly owners: ReadonlyMap<string, readonly string[]>;
  private readonly reviewItems: readonly StoredReviewItem[];
  /** Every path the document had. */
  private readonly paths: ReadonlySet<string>;
  private readonly steps = new Map<string, ChangeStep | null>();

  constructor(deps: ExportDeps, settings: Settings, group: Group, reviewItems: readonly StoredReviewItem[]) {
    this.deps = deps;
    this.settings = settings;
    this.group = group;
    this.reviewItems = reviewItems;
    this.findings = new Map(group.sources.map((s) => [s.finding.key, s.finding]));
    this.paths = new Set(group.sources.flatMap((s) => [s.record.path, ...(s.record.basePath ? [s.record.basePath] : [])]));
    this.owners = deps.store.linkedCommitOwners();
    for (const { finding } of group.sources) for (const c of deps.store.findingCommits(finding.key)) if (repoKey(c.repo) === group.repoKey) this.commits.set(c.id, c);
    this.repo = [...this.commits.values()][0]?.repo
      ?? deps.store.knownRepos().find((r) => repoKey(r) === group.repoKey)
      ?? { projectKey: group.repoKey.split('/')[0] ?? '', slug: group.repoKey.split('/')[1] ?? '', name: '', url: '' };
  }

  private async commit(id: string): Promise<Commit> {
    const known = this.commits.get(id);
    if (known?.parents.length) return known;
    const read = await this.deps.codeHost.commit(this.repo, id);
    const commit = known ? { ...known, parents: read.parents, merge: read.merge } : read;
    this.commits.set(id, commit);
    return commit;
  }

  private alone(s: Source): Plan {
    const r = s.record;
    return { sources: [s], repo: this.repo, path: r.path, basePath: r.basePath, baseCommit: r.baseCommit, headCommit: r.headCommit, others: r.foreignCommits };
  }

  /** Joins as many findings as one pair of versions can hold; the rest follow the same way. */
  async plans(): Promise<Plan[]> {
    const plans: Plan[] = this.group.sources.filter((s) => !s.record.headCommit).map((s) => this.alone(s));
    const timed = await Promise.all(this.group.sources.filter((s) => s.record.headCommit).map(async (source) => {
      const times = (await Promise.all(commitsNeeded(source).map((id) => this.commit(id)))).map((c) => c.timestamp).sort();
      return { source, first: times[0] ?? '', last: times[times.length - 1] ?? '' };
    }));
    let rest = timed;
    let tip: string | null | undefined;
    while (rest.length) {
      if (rest.length === 1) {
        plans.push(this.alone((rest[0] as (typeof rest)[number]).source));
        break;
      }
      const base = [...rest].sort((a, b) => a.first.localeCompare(b.first))[0]!.source.record;
      const covered = async (head: string): Promise<{ head: string; touching: string[]; holds: typeof rest }> => {
        const touching = await this.deps.codeHost.commitsTouching(this.repo, this.group.path, base.baseCommit, head);
        const set = new Set(touching);
        return { head, touching, holds: rest.filter((t) => commitsNeeded(t.source).every((id) => set.has(id))) };
      };
      let best: Awaited<ReturnType<typeof covered>> | null = null;
      for (const head of unique([...rest].sort((a, b) => b.last.localeCompare(a.last)).map((t) => t.source.record.headCommit as string))) {
        const option = await covered(head);
        if (!best || option.holds.length > best.holds.length) best = option;
        if (best.holds.length === rest.length) break;
      }
      if (best && best.holds.length < rest.length) {
        tip ??= (await this.deps.codeHost.listCommits(this.repo, { path: this.group.path, limit: 1 }))[0]?.id ?? null;
        const option = tip ? await covered(tip) : null;
        if (option && option.holds.length > best.holds.length) best = option;
      }
      const holds = best?.holds ?? [];
      if (!best || holds.length < 2) {
        // No version holds two of them together: the earliest one alone, then the others.
        const first = [...rest].sort((a, b) => a.first.localeCompare(b.first))[0]!;
        plans.push(this.alone(first.source));
        rest = rest.filter((t) => t !== first);
        continue;
      }
      const linked = new Set(holds.flatMap((t) => commitsNeeded(t.source)));
      plans.push({
        sources: holds.map((t) => t.source), repo: this.repo, path: this.group.path, basePath: base.basePath ?? (base.path === this.group.path ? null : base.path),
        baseCommit: base.baseCommit, headCommit: best.head, others: best.touching.filter((id) => !linked.has(id)),
      });
      rest = rest.filter((t) => !holds.includes(t));
    }
    return plans;
  }

  private async version(path: string, commit: string | null): Promise<Uint8Array | null> {
    return commit ? this.deps.codeHost.fileAt(this.repo, path, commit) : null;
  }

  /** Writes two versions into the scratch folder; a missing one becomes an empty document. */
  private async writeVersions(scratch: string, name: string, base: Uint8Array | null, head: Uint8Array | null): Promise<{ base: string; head: string; out: string } | null> {
    const any = head ?? base;
    if (!any) return null;
    const empty = !base || !head ? await this.deps.empty.emptyOf(any) : any;
    return {
      base: await this.deps.artifacts.writeScratch(scratch, `${name}-base.docx`, base ?? empty),
      head: await this.deps.artifacts.writeScratch(scratch, `${name}-head.docx`, head ?? empty),
      out: this.deps.artifacts.scratchPath(scratch, `${name}-redline.docx`),
    };
  }

  private findingsOf(commitId: string): string[] {
    return (this.owners.get(commitId) ?? []).filter((key) => this.findings.has(key));
  }

  /** What one commit changed in the document by itself; null for a merge. */
  private async step(scratch: string, id: string, engine: RedlineEngine): Promise<ChangeStep | null> {
    const cached = this.steps.get(id);
    if (cached !== undefined) return cached;
    const commit = await this.commit(id);
    let step: ChangeStep | null = null;
    if (!commit.merge) {
      // The document's path at that commit: it may have moved since.
      const change = commit.files.find((f) => this.paths.has(f.path));
      const path = change?.path ?? this.group.path;
      const before = await this.version(change?.srcPath ?? path, commit.parents[0] ?? null);
      const files = await this.writeVersions(scratch, `step-${id.slice(0, 12)}`, before, await this.version(path, id));
      if (files) {
        await engine.compare(files.base, files.head, files.out, this.settings.compare.author);
        step = { commit: id, findings: this.findingsOf(id), items: await this.deps.reader.read(files.out) };
      }
    }
    this.steps.set(id, step);
    return step;
  }

  /** The item numbers a commit's message names. */
  private namedIn(commitId: string): readonly number[] {
    return itemsIn(this.commits.get(commitId)?.message ?? '', this.settings.titlePattern.itemPrefix);
  }

  /** The item numbers of one finding a change belongs to. */
  private itemsOf(key: string, change: ChangeItem, commits: readonly string[]): readonly number[] {
    const finding = this.findings.get(key);
    if (!finding || finding.items.length < 2) return finding?.items ?? [];
    const inSection = finding.items.filter((n) => this.reviewItems.some((r) =>
      r.itemNo === n && r.docType === finding.docType && matchChanges(parseSectionRef(r.section), [{ location: change.location, caption: change.caption ?? null }]).items.length > 0));
    const inMessage = commits.filter((id) => this.findingsOf(id).includes(key)).flatMap((id) => this.namedIn(id)).filter((n) => finding.items.includes(n));
    const both = inSection.filter((n) => inMessage.includes(n));
    return [both, inSection, inMessage].find((list) => list.length) ?? finding.items;
  }

  async write(plan: Plan, folder: string, fileName: string): Promise<ExportFile> {
    const scratch = await this.deps.artifacts.scratch();
    const { itemPrefix } = this.settings.titlePattern;
    try {
      // 1. The whole comparison.
      const only = plan.sources.length === 1 ? plan.sources[0]!.record : null;
      let redlinePath: string;
      let changes: readonly ChangeItem[];
      const notes: string[] = [];
      if (only?.redline) {
        redlinePath = this.deps.artifacts.pathOf(only.redline);
        changes = await this.deps.reader.read(redlinePath);
      } else {
        const files = await this.writeVersions(scratch, 'whole', await this.version(plan.basePath ?? plan.path, plan.baseCommit), await this.version(plan.path, plan.headCommit));
        if (!files) throw new AppError('E-HOST-RNG', 'neither a base nor a head version exists');
        notes.push(...(await writeRedline(this.deps, this.settings, files.base, files.head, files.out)).notes);
        redlinePath = files.out;
        changes = await this.deps.reader.read(files.out);
      }

      // 2. Whose change each one is.
      const keys = plan.sources.map((s) => s.finding.key);
      const linked = unique(plan.sources.flatMap((s) => s.record.linkedCommits));
      // One finding and nothing else in between: every change is its own, no need to look at each
      // commit, unless the commits' messages tell the finding's items apart.
      const single = keys.length === 1 && !plan.others.length && linked.every((id) => this.findingsOf(id).every((k) => k === keys[0]))
        && (plan.sources[0]!.finding.items.length < 2 || linked.length < 2 || linked.every((id) => !this.namedIn(id).length));
      const steps: ChangeStep[] = [];
      const engine = this.deps.engines.find((e) => e.name === STEP_ENGINE);
      if (!single && engine) {
        for (const s of plan.sources) if (!s.record.linkedCommits.length) steps.push({ commit: '', findings: [s.finding.key], items: s.record.items });
        const others = plan.others.slice(0, MAX_OTHER_COMMITS);
        if (others.length < plan.others.length) notes.push(`${plan.others.length - others.length} more commits by other work were not looked into.`);
        for (const id of [...linked, ...others]) {
          try {
            const step = await this.step(scratch, id, engine);
            if (step) steps.push(step);
          } catch (error) {
            const app = asAppError(error);
            log.warn('export.step_failed', 'A commit could not be compared on its own', { commit: id, path: plan.path, detail: app.detail }, app.code);
            notes.push(`Commit ${id.slice(0, 11)} could not be compared on its own (${app.code}).`);
          }
        }
      }
      const attributions = single ? changes.map(() => ({ by: 'findings' as const, findings: keys, commits: linked })) : attributeChanges(changes, steps);

      // 3. Labels.
      const labels = new Map<number, string | null>();
      const named = new Set<number>();
      let untied = 0;
      changes.forEach((change, i) => {
        const attribution = attributions[i]!;
        const items = attribution.by === 'findings' ? numbers(attribution.findings.flatMap((k) => this.itemsOf(k, change, attribution.commits))) : [];
        for (const n of items) named.add(n);
        if (attribution.by === 'other') labels.set(change.seq, null);
        else if (items.length) labels.set(change.seq, items.map((n) => `${itemPrefix}${n}`).join(', '));
        else {
          untied++;
          labels.set(change.seq, `${itemPrefix}?`);
        }
      });

      // 4. The file.
      const outPath = this.deps.artifacts.scratchPath(scratch, 'out.docx');
      const written = await this.deps.writer.write(redlinePath, outPath, labels);
      const file = await this.deps.folder.save(folder, fileName, outPath);
      const result: ExportFile = {
        documentId: this.group.id, name: nameOf(this.group.path), file, error: null, findings: keys, items: numbers([...named]),
        without: numbers(plan.sources.flatMap((s) => s.finding.items)).filter((n) => !named.has(n)),
        changes: changes.length - written.accepted, comments: written.comments, untied, otherWork: written.accepted, note: notes.join(' ') || null,
      };
      log.info('export.file', 'Change activity saved', { ...result, steps: steps.length, others: plan.others.length });
      return result;
    } finally {
      await this.deps.artifacts.release(scratch);
    }
  }
}

// ------------------------------------------------------------------ the use case

const failedFile = (group: Group, error: unknown): ExportFile => ({
  documentId: group.id, name: nameOf(group.path), file: null, error: asAppError(error).view(currentRef()), findings: unique(group.sources.map((s) => s.finding.key)),
  items: [], without: [], changes: 0, comments: 0, untied: 0, otherWork: 0, note: null,
});

export const exportActivity = (deps: ExportDeps, settings: Settings, ids: readonly string[], folder: string, ctx: JobContext): Promise<ExportResult> =>
  log.span('export', { documents: ids.length }, async (sp) => {
    const groups = groupsOf(deps.store, withItems(deps.store)).filter((g) => ids.includes(g.id));
    const reviewItems = deps.store.currentReviewItems();
    ctx.step('Exporting', groups.length);
    const files: ExportFile[] = [];
    for (const group of groups) {
      const name = nameOf(group.path);
      const stem = name.replace(/\.docx$/i, '');
      try {
        const work = new DocumentExport(deps, settings, group, reviewItems);
        const plans = await work.plans();
        for (const [index, plan] of plans.entries()) {
          const own = index === 0 ? '' : ` - ${plan.sources.map((s) => s.finding.key).join(', ')}`;
          files.push(await work.write(plan, folder, `${stem} - ${FILE_WORDS}${own}.docx`));
        }
      } catch (error) {
        ctx.fail(name, error);
        files.push(failedFile(group, error));
      }
      ctx.advance(name);
    }
    sp.note({ files: files.length, failed: files.filter((f) => f.error).length });
    return { folder, files, ref: currentRef() };
  });
