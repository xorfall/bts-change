/**
 * One document of the change activity export: which versions are joined, whose change each one
 * is, and the labelled file. Read by the export (exportActivity.ts) and by the investigation
 * (investigateChanges.ts), which asks an agent about the changes the rules leave open. The file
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

import { attributeChanges, attributeEach, isTextless, type Attribution, type ChangeStep } from '../domain/changeAttribution.ts';
import { assignItems, changeKey, itemId, uniqueItems, type AssignmentBasis, type ItemRef } from '../domain/itemAssignment.ts';
import { itemsIn } from '../domain/messageLinks.ts';
import { repoKey, type ChangeItem, type Commit, type RepoRef } from '../domain/models.ts';
import { AppError, asAppError, type ErrorView } from '../errors.ts';
import { getLogger } from '../observability/log.ts';
import { writeRedline, type DocumentDeps } from './buildDocumentChanges.ts';
import type { FindingFacts, FindingStore } from './findingStore.ts';
import { fileNameOf, ItemIndex } from './itemIndex.ts';
import { LABEL_SEPARATOR, type ChangeActivityWriter, type ExportFolder, type RedlineEngine } from './ports.ts';
import type { Settings } from './settings.ts';
import type { DocumentChangeView } from './views.ts';

const log = getLogger('export');
/** Commits by other work compared per document; more only leaves changes untied ("?"). */
const MAX_OTHER_COMMITS = 60;
const STEP_ENGINE = 'openxml';
/** Stands in for a commit id where a finding's versions were chosen by hand. */
const RANGE = 'range:';

export interface ExportDeps extends DocumentDeps {
  readonly writer: ChangeActivityWriter;
  readonly folder: ExportFolder;
}

/**
 * Why a change has its items: an assignment (domain/itemAssignment.ts), `untied` (no commit
 * found for it, "AI-?"), or `other` (other work's change).
 */
export type ChangeBasis = AssignmentBasis | 'untied' | 'other';

/** One change of the joined comparison, with what the rules say about it. */
export interface PreparedChange {
  /** Names the change by what it is: the same in the next comparison of the same versions. */
  readonly id: string;
  readonly change: ChangeItem;
  /** null: other work's change. Empty: not known. */
  readonly items: readonly ItemRef[] | null;
  readonly basis: ChangeBasis;
  /** The items it could belong to, where the user has not decided. */
  readonly candidates: readonly ItemRef[];
  /** The items the user chose; nothing takes them away. */
  readonly chosen: readonly ItemRef[];
  /** The linked commits that made it. */
  readonly commits: readonly string[];
}

/** A document compared and read, before anything is written. `redlinePath` may be in the scratch
 * folder it was prepared in. */
export interface PreparedDocument {
  readonly plan: Plan;
  readonly redlinePath: string;
  readonly changes: readonly PreparedChange[];
  readonly notes: readonly string[];
  readonly steps: number;
}

/** Items an investigation found, by `PreparedChange.id`; only those the user lets through.
 * `byUser`: typed in by the user, so they are the change's items whatever else is known. */
export type SuggestedItems = ReadonlyMap<string, { readonly items: readonly ItemRef[]; readonly byUser: boolean }>;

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
  /** Changes whose items come from the investigation. */
  readonly suggested: number;
  /** Changes by other work, in the text without marks. */
  readonly otherWork: number;
  readonly note: string | null;
}

export interface Source {
  readonly finding: FindingFacts;
  readonly record: DocumentChangeView;
}

export interface Group {
  readonly id: string;
  readonly path: string;
  readonly repoKey: string;
  readonly sources: readonly Source[];
}

export const unique = <T>(values: readonly T[]): T[] => [...new Set(values)];
export const numbers = (values: readonly number[]): number[] => unique(values).sort((a, b) => a - b);

export const documentsOf = (store: FindingStore, finding: FindingFacts): DocumentChangeView[] =>
  (store.findingDetail(finding.key)?.documents ?? []).filter((d) => d.status === 'ready');

export const groupsOf = (store: FindingStore, findings: readonly FindingFacts[]): Group[] => {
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

export const withItems = (store: FindingStore): FindingFacts[] => store.findingFacts().filter((f) => f.items.length > 0);

// ------------------------------------------------------------------ versions

/** One output file: which findings it holds and between which versions. */
export interface Plan {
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

/** A change's id without the findings whose versions were joined: what a result has that was
 * rebuilt from its shown form only (investigationRescue.ts). */
export const anyPlanId = (changeId: string): string => `*${changeId.slice(changeId.indexOf('\n'))}`;

/** Looks a change up by its id, else by its id without the findings. */
export const byChange = <V>(map: ReadonlyMap<string, V>, changeId: string): V | undefined => map.get(changeId) ?? map.get(anyPlanId(changeId));

/** A change the rules could not settle for sure: an investigation may say whose it is. */
export const isOpen = (c: PreparedChange): boolean =>
  c.basis === 'shared' || c.basis === 'untied' || ((c.basis === 'section' || c.basis === 'message') && c.candidates.length > 1);

export class DocumentExport {
  private readonly deps: DocumentDeps;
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

  constructor(deps: DocumentDeps, settings: Settings, group: Group, index: ItemIndex) {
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

  async commit(id: string): Promise<Commit> {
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

  /** Every item of the findings in the plan. */
  itemsOfPlan(plan: Plan): ItemRef[] {
    return uniqueItems(plan.sources.flatMap((s) => this.index.itemsOf(s.finding)));
  }

  /** What the rules say about every change. */
  private decide(changes: readonly ChangeItem[], attributions: readonly Attribution[], plan: Plan): PreparedChange[] {
    const { sources } = plan;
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
    const planId = sources.map((s) => s.finding.key).sort().join(',');
    const seen = new Map<string, number>();
    return changes.map((change, i): PreparedChange => {
      const key = `${planId}\n${changeKey(change)}`;
      const nth = (seen.get(key) ?? 0) + 1;
      seen.set(key, nth);
      const base = { id: `${key}\n${nth}`, change, chosen: [], candidates: [], commits: [] };
      const attribution = attributions[i] as Attribution;
      if (attribution.by === 'other') return { ...base, items: null, basis: 'other' };
      if (attribution.by === 'unknown') return { ...base, items: [], basis: 'untied', candidates: this.itemsOfPlan(plan) };
      const chosen: ItemRef[] = [];
      const candidates: ItemRef[] = [];
      const given: ItemRef[] = [];
      const bases = new Set<AssignmentBasis>();
      for (const commit of attribution.commits) {
        const owners = commit.startsWith(RANGE) ? [commit.slice(RANGE.length)] : this.findingsOf(commit);
        const open = owners.filter((key) => {
          const choice = choices.find((c) => c.key === key)?.perChange[i];
          if (choice) {
            chosen.push(...choice);
            bases.add('chosen');
          }
          return !choice;
        });
        if (!open.length) continue;
        const possible = uniqueItems(open.flatMap((key) => this.index.itemsOf(this.findings.get(key) as FindingFacts)));
        const assignment = assignItems(possible, { inSection: (ref) => inSection(ref, change), named: this.namedIn(commit) });
        candidates.push(...possible);
        given.push(...assignment.items);
        bases.add(assignment.basis);
      }
      return {
        ...base, items: uniqueItems([...chosen, ...given]), chosen: uniqueItems(chosen), candidates: uniqueItems(candidates),
        // The least certain reason speaks for the whole change.
        basis: (['shared', 'message', 'section', 'only', 'chosen'] as const).find((b) => bases.has(b)) ?? 'untied',
        commits: attribution.commits.filter((id) => !id.startsWith(RANGE)),
      };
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
  nameOf(ref: ItemRef, among: readonly ItemRef[]): string {
    const type = this.index.typeOfFile(this.group.path);
    const other = type !== null && type !== ref.docType.toUpperCase() && this.index.known({ docType: type, itemNo: ref.itemNo });
    const twice = among.some((o) => o.itemNo === ref.itemNo && itemId(o) !== itemId(ref));
    return `${other || twice ? `${ref.docType} ` : ''}${this.settings.titlePattern.itemPrefix}${ref.itemNo}`;
  }

  /** The item numbers a commit's message names. */
  private namedIn(commitId: string): readonly number[] {
    return itemsIn(this.commits.get(commitId)?.message ?? '', this.settings.titlePattern.itemPrefix);
  }

  /** Compares the plan's versions and decides whose change each one is. Temporary files go into
   * `scratch`, which the caller releases when it is done with the result. */
  async prepare(plan: Plan, scratch: string, onStep: (words: string) => void = () => undefined): Promise<PreparedDocument> {
    // 1. The whole comparison (its file is named by the plan: one scratch folder may hold several).
    const only = plan.sources.length === 1 ? plan.sources[0]!.record : null;
    let redlinePath: string;
    let changes: readonly ChangeItem[];
    onStep('Comparing the first and the last version');
    const notes: string[] = [];
    if (only?.redline) {
      redlinePath = this.deps.artifacts.pathOf(only.redline);
      changes = await this.deps.reader.read(redlinePath);
    } else {
      const files = await this.writeVersions(scratch, `whole-${plan.sources[0]!.finding.key}`, await this.version(plan.basePath ?? plan.path, plan.baseCommit), await this.version(plan.path, plan.headCommit));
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
      const all = [...linked, ...others];
      for (const [n, id] of all.entries()) {
        onStep(`Comparing commit ${n + 1} of ${all.length}`);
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
    return { plan, redlinePath, changes: this.decide(changes, attributions, plan), notes, steps: steps.length };
  }

  /** The items of every change once the user's accepted suggestions are in. A drawing without
   * words of its own follows the suggestions for the texts in it. */
  private withSuggestions(changes: readonly PreparedChange[], suggested: SuggestedItems): { readonly items: readonly ItemRef[] | null; readonly suggested: boolean }[] {
    const texts = new Map<number, { readonly items: readonly ItemRef[]; readonly suggested: boolean }[]>();
    const own = changes.map((c) => {
      const found = isOpen(c) ? byChange(suggested, c.id) : undefined;
      const result = { items: found ? uniqueItems([...(found.byUser ? [] : c.chosen), ...found.items]) : c.items, suggested: Boolean(found) };
      if (c.change.holder !== undefined && result.items) texts.set(c.change.holder, [...(texts.get(c.change.holder) ?? []), { items: result.items, suggested: result.suggested }]);
      return result;
    });
    return changes.map((c, i) => {
      const inside = texts.get(c.change.seq) ?? [];
      if (!isOpen(c) || !isTextless(c.change) || !inside.some((t) => t.suggested)) return own[i] as (typeof own)[number];
      return { items: uniqueItems([...c.chosen, ...inside.flatMap((t) => t.items)]), suggested: true };
    });
  }

  /** Writes the labelled file. */
  async write(prepared: PreparedDocument, scratch: string, target: { readonly writer: ChangeActivityWriter; readonly folder: ExportFolder; readonly path: string; readonly fileName: string }, suggested: SuggestedItems): Promise<ExportFile> {
    const { itemPrefix } = this.settings.titlePattern;
    const { plan, notes } = prepared;
    const given = this.withSuggestions(prepared.changes, suggested);
    const labels = new Map<number, string | null>();
    const named = new Set<number>();
    let untied = 0;
    prepared.changes.forEach(({ change }, i) => {
      const items = given[i]?.items ?? null;
      for (const ref of items ?? []) named.add(ref.itemNo);
      if (items === null) labels.set(change.seq, null);
      else if (items.length) labels.set(change.seq, items.map((ref) => this.nameOf(ref, items)).join(LABEL_SEPARATOR));
      else {
        untied++;
        labels.set(change.seq, `${itemPrefix}?`);
      }
    });
    const outPath = this.deps.artifacts.scratchPath(scratch, 'out.docx');
    const written = await target.writer.write(prepared.redlinePath, outPath, labels);
    const file = await target.folder.save(target.path, target.fileName, outPath);
    const result: ExportFile = {
      documentId: this.group.id, name: fileNameOf(this.group.path), file, error: null, findings: plan.sources.map((s) => s.finding.key), items: numbers([...named]),
      without: numbers(plan.sources.flatMap((s) => s.finding.items)).filter((n) => !named.has(n)),
      changes: prepared.changes.length - written.accepted, comments: written.comments, untied, suggested: given.filter((g) => g.suggested).length,
      otherWork: written.accepted, note: notes.join(' ') || null,
    };
    log.info('export.file', 'Change activity saved', { ...result, steps: prepared.steps, others: plan.others.length });
    return result;
  }
}
