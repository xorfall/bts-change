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
 *      (domain/changeAttribution.ts). The items of all the findings a commit is linked to are
 *      its candidates; the user's choice, the items' sections and the commit's message decide
 *      among them (domain/itemAssignment.ts, the rule of the review item screen too).
 *   4. Write. Changes made only by other work are accepted into the text without marks; a change
 *      that cannot be tied to an item keeps its mark with "<prefix>?" and is counted.
 *
 * Every compared document of a finding counts, also one of another type than the finding's: the
 * same problem may have been solved there. An item number that means another item in that
 * document is written with its type ("ABC AI-63").
 */

import { attributeChanges, attributeEach, type Attribution, type ChangeStep } from '../domain/changeAttribution.ts';
import { assignItems, changeKey, itemId, uniqueItems, type ItemRef } from '../domain/itemAssignment.ts';
import { itemsIn } from '../domain/messageLinks.ts';
import { repoKey, type ChangeItem, type Commit, type RepoRef } from '../domain/models.ts';
import { AppError, asAppError, type ErrorView } from '../errors.ts';
import { currentRef, getLogger } from '../observability/log.ts';
import { writeRedline, type DocumentDeps } from './buildDocumentChanges.ts';
import type { FindingFacts, FindingStore } from './findingStore.ts';
import { fileNameOf, ItemIndex } from './itemIndex.ts';
import type { JobContext } from './jobs.ts';
import { LABEL_SEPARATOR, type ChangeActivityWriter, type ExportFolder, type RedlineEngine } from './ports.ts';
import type { Settings } from './settings.ts';
import type { DocumentChangeView } from './views.ts';

const log = getLogger('export');
/** Commits by other work compared per document; more only leaves changes untied ("?"). */
const MAX_OTHER_COMMITS = 60;
const STEP_ENGINE = 'openxml';
/** Stands in for a commit id where a finding's versions were chosen by hand. */
const RANGE = 'range:';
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

const unique = <T>(values: readonly T[]): T[] => [...new Set(values)];
const numbers = (values: readonly number[]): number[] => unique(values).sort((a, b) => a - b);

// ------------------------------------------------------------------ what can be exported

const documentsOf = (store: FindingStore, finding: FindingFacts): DocumentChangeView[] =>
  (store.findingDetail(finding.key)?.documents ?? []).filter((d) => d.status === 'ready');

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
      id: g.id, name: fileNameOf(g.path), path: g.path, repoKey: g.repoKey,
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
  private readonly index: ItemIndex;
  /** Every path the document had. */
  private readonly paths: ReadonlySet<string>;
  private readonly steps = new Map<string, ChangeStep | null>();

  constructor(deps: ExportDeps, settings: Settings, group: Group, index: ItemIndex) {
    this.deps = deps;
    this.settings = settings;
    this.group = group;
    this.index = index;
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

  /** For every change the items it belongs to; null: other work's; empty: not known. */
  private itemsPerChange(changes: readonly ChangeItem[], attributions: readonly Attribution[], sources: readonly Source[]): (readonly ItemRef[] | null)[] {
    const choices = sources.map((s) => ({ key: s.finding.key, perChange: this.chosenItems(changes, s) }));
    const sections = new Map<string, ReadonlySet<ChangeItem>>();
    const inSection = (ref: ItemRef, change: ChangeItem): boolean => {
      let hits = sections.get(itemId(ref));
      if (!hits) {
        const own = sources.some((s) => this.index.isDocumentOf(ref.docType, this.group.path, this.pathsOf(s.finding.key)));
        hits = new Set(own ? this.index.inSection(ref, changes).items : []);
        sections.set(itemId(ref), hits);
      }
      return hits.has(change);
    };
    return changes.map((change, i) => {
      const attribution = attributions[i] as Attribution;
      if (attribution.by === 'other') return null;
      if (attribution.by === 'unknown') return [];
      return uniqueItems(attribution.commits.flatMap((commit) => {
        const owners = commit.startsWith(RANGE) ? [commit.slice(RANGE.length)] : this.findingsOf(commit);
        const chosen = owners.map((key) => choices.find((c) => c.key === key)?.perChange[i]);
        const candidates = (keys: readonly string[]): ItemRef[] => uniqueItems(keys.flatMap((key) => this.index.itemsOf(this.findings.get(key) as FindingFacts)));
        const evidence = { inSection: (ref: ItemRef) => inSection(ref, change), named: this.namedIn(commit) };
        const open = owners.filter((_, n) => !chosen[n]);
        return [...chosen.flatMap((c) => c ?? []), ...assignItems(candidates(open), evidence).items];
      }));
    });
  }

  /** The items the user chose for the finding's own changes, carried over to the changes of the
   * joined comparison they are part of. */
  private chosenItems(changes: readonly ChangeItem[], { finding, record }: Source): (readonly ItemRef[] | undefined)[] {
    const choices = new Map(this.deps.store.changeAssignments(finding.key).filter((a) => a.repoKey === record.repoKey && a.path === record.path).map((a) => [a.changeKey, a.items]));
    const decided = record.items.filter((item) => choices.has(changeKey(item)));
    if (!decided.length) return changes.map(() => undefined);
    const items = this.index.itemsOf(finding);
    // Each by itself: a choice for one text of a drawing is not one for the others.
    const found = attributeEach(changes, decided.map((item, n) => ({ commit: String(n), findings: [finding.key], items: [item] })));
    return found.map((a) => (a.by === 'findings'
      ? items.filter((ref) => a.commits.some((n) => choices.get(changeKey(decided[Number(n)] as ChangeItem))?.includes(ref.itemNo)))
      : undefined));
  }

  private pathsOf(findingKey: string): string[] {
    return (this.deps.store.findingDetail(findingKey)?.documents ?? []).map((d) => d.path);
  }

  /** "AI-63", or "ABC AI-63" where the number alone could be read as another item. */
  private nameOf(ref: ItemRef, among: readonly ItemRef[]): string {
    const type = this.index.typeOfFile(this.group.path);
    const other = type !== null && type !== ref.docType.toUpperCase() && this.index.known({ docType: type, itemNo: ref.itemNo });
    const twice = among.some((o) => o.itemNo === ref.itemNo && itemId(o) !== itemId(ref));
    return `${other || twice ? `${ref.docType} ` : ''}${this.settings.titlePattern.itemPrefix}${ref.itemNo}`;
  }

  /** The item numbers a commit's message names. */
  private namedIn(commitId: string): readonly number[] {
    return itemsIn(this.commits.get(commitId)?.message ?? '', this.settings.titlePattern.itemPrefix);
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
        for (const s of plan.sources) if (!s.record.linkedCommits.length) steps.push({ commit: `${RANGE}${s.finding.key}`, findings: [s.finding.key], items: s.record.items });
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
      const attributions = single ? changes.map(() => ({ by: 'findings' as const, findings: keys, commits: linked.length ? linked : [`${RANGE}${keys[0]}`] })) : attributeChanges(changes, steps);

      // 3. Labels.
      const given = this.itemsPerChange(changes, attributions, plan.sources);
      const labels = new Map<number, string | null>();
      const named = new Set<number>();
      let untied = 0;
      changes.forEach((change, i) => {
        const items = given[i] ?? null;
        for (const ref of items ?? []) named.add(ref.itemNo);
        if (items === null) labels.set(change.seq, null);
        else if (items.length) labels.set(change.seq, items.map((ref) => this.nameOf(ref, items)).join(LABEL_SEPARATOR));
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
        documentId: this.group.id, name: fileNameOf(this.group.path), file, error: null, findings: keys, items: numbers([...named]),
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
  documentId: group.id, name: fileNameOf(group.path), file: null, error: asAppError(error).view(currentRef()), findings: unique(group.sources.map((s) => s.finding.key)),
  items: [], without: [], changes: 0, comments: 0, untied: 0, otherWork: 0, note: null,
});

export const exportActivity = (deps: ExportDeps, settings: Settings, ids: readonly string[], folder: string, ctx: JobContext): Promise<ExportResult> =>
  log.span('export', { documents: ids.length }, async (sp) => {
    const groups = groupsOf(deps.store, withItems(deps.store)).filter((g) => ids.includes(g.id));
    const index = new ItemIndex(deps.store);
    ctx.step('Exporting', groups.length);
    const files: ExportFile[] = [];
    for (const group of groups) {
      const name = fileNameOf(group.path);
      const stem = name.replace(/\.docx$/i, '');
      try {
        const work = new DocumentExport(deps, settings, group, index);
        const plans = await work.plans();
        for (const [n, plan] of plans.entries()) {
          const own = n === 0 ? '' : ` - ${plan.sources.map((s) => s.finding.key).join(', ')}`;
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
