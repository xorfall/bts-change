/**
 * The fake remote's story: one Jira project "DEMO" and one Bitbucket repository DOC/documents
 * (plus a personal repository ~ADOE/notes), consistent with each other.
 *
 * Commit graph of DOC/documents (oldest first; every answer of the fake code host is derived
 * from this one graph: commit, changes, commits?path&since&until, raw, pull request commits):
 *
 *   c0  Initial documents                    ADD docs/ABC.docx v1, docs/GHI.docx v1, README.md   (main)
 *   c1  DEMO-1 AI-12                         MODIFY docs/ABC.docx v2                             (main)
 *   c2  Fix wording (FOREIGN: no issue)      MODIFY docs/ABC.docx v3                             (main)
 *   c3  DEMO-1 AI-13                         MODIFY docs/ABC.docx v4                             (main)
 *   c4  DEMO-2 AI-4 create DEF               ADD docs/DEF.docx v1 + 11 figures = 12 files        (feature/DEMO-2-def, parent c3)
 *   c5  DEMO-3 AI-7..9                       MODIFY docs/GHI.docx v2                             (feature/DEMO-3-ghi, parent c3)
 *   c6  Merge pull request #1 (DEMO-2)       merge of c3 and c4; vs first parent = c4's 12 files (main)
 *   c7  DEMO-3 review comments               MODIFY docs/GHI.docx v3                             (feature/DEMO-3-ghi, parent c5)
 *
 * What it exercises:
 *   - a MODIFY chain: ABC v1 -> v2 -> v3 -> v4, GHI v1 -> v2 -> v3;
 *   - a FOREIGN commit (c2) on the ABC document between DEMO-1's commits c1 and c3, linked to
 *     no issue: `commits?path=docs/ABC.docx&since=c0&until=c3` answers c3, c2, c1;
 *   - an ADD case: DEF did not exist before DEMO-2 (c4);
 *   - a truncated file list: c4 and c6 change 12 files, the development panel lists 10;
 *   - a merge commit: c6 (two parents);
 *   - pull requests: #1 MERGED (DEMO-2, commits c4), #2 OPEN (DEMO-3, commits c7, c5);
 *   - DEMO-1 has no pull request (pushed to main directly).
 *
 * Issues: DEMO-1..3 match the title pattern "Sample Review <TYPE>//AI-<n>"; DEMO-4 and DEMO-5 do
 * not, yet every search returns them too (the application filters by title).
 *
 * Document versions differ meaningfully for the compare step: edited paragraphs (with Turkish
 * characters çğıöşüİ), inserted and deleted paragraphs, a changed table cell, a renamed and an
 * added heading.
 */

import { createHash } from 'node:crypto';
import type { DocxSpec } from './sampleDocx.ts';

// ------------------------------------------------------------------ people and constants

export interface FakePerson {
  /** Login name. */
  readonly name: string;
  readonly displayName: string;
  readonly email: string;
}

export const ALEX: FakePerson = { name: 'adoe', displayName: 'Alex Doe', email: 'alex.doe@example.com' };
export const SAM: FakePerson = { name: 'sroe', displayName: 'Sam Roe', email: 'sam.roe@example.com' };
export const PEOPLE: readonly FakePerson[] = [ALEX, SAM];

export const FAKE_TOKEN = 'demo-token';
export const JIRA_PROJECT = 'DEMO';
export const DOC_PROJECT = 'DOC';
export const DOC_REPO = 'documents';
export const PERSONAL_PROJECT = '~ADOE';
export const PERSONAL_REPO = 'notes';

/** Page sizes the fake caps every request at, so paging is always exercised. */
export const JIRA_PAGE_CAP = 2;
export const BITBUCKET_PAGE_CAP = 5;
/** How many changelog histories `?expand=changelog` embeds; the rest needs `/changelog`. */
export const EMBEDDED_HISTORIES = 2;
/** How many files the development panel lists per commit. */
export const DEV_FILES_LIMIT = 10;

/** A stable 40 hex character commit id from a label. */
export const commitIdFor = (label: string): string => createHash('sha1').update(`fake-remote:${label}`).digest('hex');

const utc = (text: string): number => Date.parse(text);

/** Epoch milliseconds as Jira writes them: local time at +03:00, offset without a colon. */
export const jiraTimeOf = (ms: number): string => {
  const shifted = new Date(ms + 3 * 3_600_000).toISOString(); // "2026-11-02T13:00:00.000Z"
  return `${shifted.slice(0, 23)}+0300`;
};

// ------------------------------------------------------------------ file contents

export type FileContent =
  | { readonly kind: 'docx'; readonly spec: DocxSpec }
  | { readonly kind: 'text'; readonly text: string };

const H1 = 'Heading1' as const;
const H2 = 'Heading2' as const;

const ABC_V1: DocxSpec = {
  paragraphs: [
    { text: '1 Purpose', style: H1 },
    { text: 'This document describes the sample review procedure for design items.' },
    { text: 'Kapsam: tüm çalışma öğeleri gözden geçirilir.' },
    { text: '2 Requirements', style: H1 },
    { text: '2.1 Inputs', style: H2 },
    { text: 'Each input shall be identified by a unique number.' },
    { text: 'Girdiler onaylı şablona göre hazırlanır.' },
    { text: '2.2 Outputs', style: H2 },
    { text: 'Outputs are recorded in the review log.' },
    { text: 'Note: this paragraph describes an obsolete practice and will be removed.' },
  ],
  table: { rows: [['Item', 'Owner', 'Status'], ['Input list', 'Alex Doe', 'Draft'], ['Output log', 'Sam Roe', 'Draft']] },
};

/** DEMO-1, AI-12: an edited paragraph, an inserted paragraph, a table cell. */
const ABC_V2: DocxSpec = {
  paragraphs: [
    ...ABC_V1.paragraphs.slice(0, 5),
    { text: 'Each input shall be identified by a unique number and a revision letter.' },
    { text: 'Her girdi için değişiklik gerekçesi açıkça yazılır (ör. “İnceleme sonucu güncellendi”).' },
    ...ABC_V1.paragraphs.slice(6),
  ],
  table: { rows: [['Item', 'Owner', 'Status'], ['Input list', 'Alex Doe', 'In review'], ['Output log', 'Sam Roe', 'Draft']] },
};

/** The FOREIGN commit c2: a wording fix nobody linked to an issue. */
const ABC_V3: DocxSpec = {
  paragraphs: ABC_V2.paragraphs.map((p) =>
    p.text === 'Kapsam: tüm çalışma öğeleri gözden geçirilir.' ? { text: 'Kapsam: tüm çalışma öğeleri dikkatle gözden geçirilir.' } : p),
  table: ABC_V2.table,
};

/** DEMO-1, AI-13: an edited paragraph, a deleted paragraph, a new heading with its text, a table cell. */
const ABC_V4: DocxSpec = {
  paragraphs: [
    ...ABC_V3.paragraphs.filter((p) => !p.text.startsWith('Note: this paragraph') && p.text !== 'Outputs are recorded in the review log.')
      .flatMap((p) => p.text === '2.2 Outputs'
        ? [p, { text: 'Outputs are recorded in the review log within three working days (üç iş günü).' }]
        : [p]),
    { text: '2.3 Records', style: H2 },
    { text: "Kayıtlar en az beş yıl saklanır; şüpheli durumlar İnceleme Kurulu'na iletilir." },
  ],
  table: { rows: [['Item', 'Owner', 'Status'], ['Input list', 'Alex Doe', 'In review'], ['Output log', 'Sam Roe', 'Approved']] },
};

/** DEMO-2 creates this document (ADD). */
const DEF_V1: DocxSpec = {
  paragraphs: [
    { text: '1 Scope', style: H1 },
    { text: 'This document defines the data exchange format for sample items.' },
    { text: 'Biçim, tüm öğeler için ortak alanları tanımlar.' },
    { text: '2 Definitions', style: H1 },
    { text: '2.1 Fields', style: H2 },
    { text: 'Each field has a name, a type and a short description.' },
    { text: '3 Figures', style: H1 },
    { text: 'Figures 1 to 11 show the message flows.' },
  ],
  table: { rows: [['Field', 'Type', 'Description'], ['id', 'number', 'Unique item number'], ['title', 'text', 'Short title']], afterParagraph: 6 },
};

const GHI_V1: DocxSpec = {
  paragraphs: [
    { text: '1 Overview', style: H1 },
    { text: 'This guide explains how sample changes are planned.' },
    { text: '1.1 Terms', style: H2 },
    { text: 'A change is any edit to an approved document.' },
    { text: 'Değişiklik isteği, gerekçesiyle birlikte kaydedilir.' },
    { text: '2 Process', style: H1 },
    { text: 'The author prepares the change and asks for a review.' },
    { text: 'The reviewer checks the change within five days.' },
  ],
  table: { rows: [['Step', 'Role', 'Duration'], ['Prepare', 'Author', '2 days'], ['Review', 'Reviewer', '5 days']] },
};

/** DEMO-3, AI-7 (renamed heading), AI-8 (inserted paragraph), AI-9 (edited paragraph). */
const GHI_V2: DocxSpec = {
  paragraphs: [
    { text: '1 Overview', style: H1 },
    { text: 'This guide explains how sample changes are planned.' },
    { text: '1.1 Terms and Abbreviations', style: H2 },
    { text: 'A change is any edit to an approved document.' },
    { text: 'AI: action item, a finding that needs a response.' },
    { text: 'Değişiklik isteği, gerekçesiyle birlikte kaydedilir.' },
    { text: '2 Process', style: H1 },
    { text: 'The author prepares the change and asks for a review.' },
    { text: 'The reviewer checks the change within three working days and records the result.' },
  ],
  table: GHI_V1.table,
};

/** DEMO-3 review comments: an edited Turkish paragraph, a deleted paragraph, a table cell. */
const GHI_V3: DocxSpec = {
  paragraphs: GHI_V2.paragraphs
    .filter((p) => p.text !== 'The author prepares the change and asks for a review.')
    .map((p) => p.text === 'Değişiklik isteği, gerekçesiyle birlikte kaydedilir.'
      ? { text: "Değişiklik isteği, gerekçesi ve etkilediği bölümlerle birlikte kaydedilir; öğeler İnceleme Listesi'nde izlenir." }
      : p),
  table: { rows: [['Step', 'Role', 'Duration'], ['Prepare', 'Author', '2 days'], ['Review', 'Reviewer', '3 days']] },
};

const FIGURES = Array.from({ length: 11 }, (_, i) => `docs/DEF/figures/fig-${String(i + 1).padStart(2, '0')}.svg`);

/** Every file version, by content key. */
export const CONTENTS: Readonly<Record<string, FileContent>> = {
  'abc-v1': { kind: 'docx', spec: ABC_V1 },
  'abc-v2': { kind: 'docx', spec: ABC_V2 },
  'abc-v3': { kind: 'docx', spec: ABC_V3 },
  'abc-v4': { kind: 'docx', spec: ABC_V4 },
  'def-v1': { kind: 'docx', spec: DEF_V1 },
  'ghi-v1': { kind: 'docx', spec: GHI_V1 },
  'ghi-v2': { kind: 'docx', spec: GHI_V2 },
  'ghi-v3': { kind: 'docx', spec: GHI_V3 },
  readme: { kind: 'text', text: '# Documents\n\nSample documents under review.\n' },
  todo: { kind: 'text', text: 'Read the review guide.\n' },
  ...Object.fromEntries(FIGURES.map((path, i) => [path, {
    kind: 'text',
    text: `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><text x="10" y="50">Figure ${i + 1}</text></svg>\n`,
  } satisfies FileContent])),
};

// ------------------------------------------------------------------ commit graph

export type FakeChangeType = 'ADD' | 'MODIFY' | 'DELETE';

export interface FakeChange {
  readonly path: string;
  readonly type: FakeChangeType;
  /** Content key in CONTENTS; absent for DELETE. */
  readonly content?: string;
}

export interface FakeCommit {
  readonly id: string;
  readonly message: string;
  readonly author: FakePerson;
  /** Epoch milliseconds. */
  readonly time: number;
  readonly parents: readonly string[];
  /** Against the first parent (for a merge: what the merge brought into the first parent's line). */
  readonly changes: readonly FakeChange[];
  /** Issue keys whose development panel lists this commit; empty for a FOREIGN commit. */
  readonly issues: readonly string[];
}

export interface FakeRepo {
  readonly projectKey: string;
  readonly slug: string;
  readonly name: string;
  /** Oldest first. */
  readonly commits: readonly FakeCommit[];
  readonly branches: Readonly<Record<string, string>>;
}

export const C = {
  c0: commitIdFor('c0'),
  c1: commitIdFor('c1'),
  c2: commitIdFor('c2'),
  c3: commitIdFor('c3'),
  c4: commitIdFor('c4'),
  c5: commitIdFor('c5'),
  c6: commitIdFor('c6'),
  c7: commitIdFor('c7'),
  p0: commitIdFor('p0'),
} as const;

const DEF_FILES: readonly FakeChange[] = [
  { path: 'docs/DEF.docx', type: 'ADD', content: 'def-v1' },
  ...FIGURES.map((path): FakeChange => ({ path, type: 'ADD', content: path })),
];

export const DOCUMENTS_REPO: FakeRepo = {
  projectKey: DOC_PROJECT,
  slug: DOC_REPO,
  name: 'Documents',
  commits: [
    { id: C.c0, message: 'Initial documents', author: SAM, time: utc('2026-10-01T08:00:00Z'), parents: [], issues: [],
      changes: [{ path: 'README.md', type: 'ADD', content: 'readme' }, { path: 'docs/ABC.docx', type: 'ADD', content: 'abc-v1' },
        { path: 'docs/GHI.docx', type: 'ADD', content: 'ghi-v1' }] },
    { id: C.c1, message: 'DEMO-1 Identify inputs by number and revision (AI-12)', author: ALEX, time: utc('2026-11-03T09:00:00Z'),
      parents: [C.c0], issues: ['DEMO-1'], changes: [{ path: 'docs/ABC.docx', type: 'MODIFY', content: 'abc-v2' }] },
    { id: C.c2, message: 'DEMO-9 [AI-13, AI-40] Fix wording in the scope paragraph', author: SAM, time: utc('2026-11-04T12:00:00Z'),
      parents: [C.c1], issues: [], changes: [{ path: 'docs/ABC.docx', type: 'MODIFY', content: 'abc-v3' }] },
    { id: C.c3, message: 'DEMO-1 Define output timing and records (AI-13)', author: ALEX, time: utc('2026-11-06T10:00:00Z'),
      parents: [C.c2], issues: ['DEMO-1'], changes: [{ path: 'docs/ABC.docx', type: 'MODIFY', content: 'abc-v4' }] },
    { id: C.c4, message: 'DEMO-2 Create the DEF document with its figures (AI-4)', author: SAM, time: utc('2026-11-09T09:30:00Z'),
      parents: [C.c3], issues: ['DEMO-2'], changes: DEF_FILES },
    { id: C.c5, message: 'DEMO-3 Terms, action items and review timing (AI-7, AI-8, AI-9)', author: ALEX, time: utc('2026-11-10T11:00:00Z'),
      parents: [C.c3], issues: ['DEMO-3'], changes: [{ path: 'docs/GHI.docx', type: 'MODIFY', content: 'ghi-v2' }] },
    { id: C.c6, message: 'Merge pull request #1 in DOC/documents from feature/DEMO-2-def to main\n\nDEMO-2 Create the DEF document',
      author: SAM, time: utc('2026-11-12T15:00:00Z'), parents: [C.c3, C.c4], issues: ['DEMO-2'], changes: DEF_FILES },
    { id: C.c7, message: 'DEMO-3 Address review comments in GHI', author: ALEX, time: utc('2026-11-13T09:00:00Z'),
      parents: [C.c5], issues: ['DEMO-3'], changes: [{ path: 'docs/GHI.docx', type: 'MODIFY', content: 'ghi-v3' }] },
  ],
  branches: { main: C.c6, 'feature/DEMO-2-def': C.c4, 'feature/DEMO-3-ghi': C.c7 },
};

/** A personal repository: its REST project key is "~ADOE", its web path /users/adoe/repos/notes. */
export const PERSONAL_NOTES_REPO: FakeRepo = {
  projectKey: PERSONAL_PROJECT,
  slug: PERSONAL_REPO,
  name: 'notes',
  commits: [
    { id: C.p0, message: 'Add a to-do list', author: ALEX, time: utc('2026-10-15T07:00:00Z'), parents: [], issues: [],
      changes: [{ path: 'notes/todo.txt', type: 'ADD', content: 'todo' }] },
  ],
  branches: { main: C.p0 },
};

export const REPOS: readonly FakeRepo[] = [DOCUMENTS_REPO, PERSONAL_NOTES_REPO];

export const findRepo = (projectKey: string, slug: string): FakeRepo | undefined =>
  REPOS.find((repo) => repo.projectKey.toUpperCase() === projectKey.toUpperCase() && repo.slug === slug);

export const findCommit = (repo: FakeRepo, id: string): FakeCommit | undefined => repo.commits.find((commit) => commit.id === id);

/** A branch name or commit id (full or a unique prefix of at least 7) -> commit id. */
export const resolveRef = (repo: FakeRepo, ref: string): string | undefined => {
  const name = ref.replace(/^refs\/heads\//, '');
  if (repo.branches[name]) return repo.branches[name];
  if (ref.length < 7) return undefined;
  const hits = repo.commits.filter((commit) => commit.id.startsWith(ref));
  return hits.length === 1 ? hits[0]?.id : undefined;
};

/** The file tree (path -> content key) at a commit: its first parent's tree with its changes applied. */
export const treeAt = (repo: FakeRepo, id: string): ReadonlyMap<string, string> => {
  const commit = findCommit(repo, id);
  if (!commit) throw new Error(`unknown commit ${id}`);
  const first = commit.parents[0];
  const tree = new Map(first ? treeAt(repo, first) : []);
  for (const change of commit.changes) {
    if (change.type === 'DELETE') tree.delete(change.path);
    else tree.set(change.path, change.content ?? '');
  }
  return tree;
};

/** The commit and every ancestor. */
export const ancestorsOf = (repo: FakeRepo, id: string): Set<string> => {
  const seen = new Set<string>();
  const stack = [id];
  while (stack.length) {
    const next = stack.pop() as string;
    if (seen.has(next)) continue;
    seen.add(next);
    stack.push(...(findCommit(repo, next)?.parents ?? []));
  }
  return seen;
};

/**
 * Whether `git log -- path` shows the commit: a plain commit when the path differs from its
 * parent; a merge only when the path differs from every parent (a merge that took one side's
 * version unchanged is hidden, as git's default history simplification does).
 */
export const touches = (repo: FakeRepo, id: string, path: string): boolean => {
  const commit = findCommit(repo, id);
  if (!commit) return false;
  const here = treeAt(repo, id).get(path);
  if (!commit.parents.length) return here !== undefined;
  return commit.parents.every((parent) => treeAt(repo, parent).get(path) !== here);
};

/** `commits?until&since&path`: reachable from until, not from since, touching path, newest first. */
export const commitsBetween = (repo: FakeRepo, until: string, since: string | null, path: string | null): FakeCommit[] => {
  const reachable = ancestorsOf(repo, until);
  const excluded = since ? ancestorsOf(repo, since) : new Set<string>();
  return repo.commits
    .filter((commit) => reachable.has(commit.id) && !excluded.has(commit.id))
    .filter((commit) => path === null || touches(repo, commit.id, path))
    .sort((a, b) => b.time - a.time);
};

// ------------------------------------------------------------------ pull requests

export interface FakePullRequest {
  readonly number: number;
  readonly title: string;
  readonly description?: string;
  readonly status: 'OPEN' | 'MERGED' | 'DECLINED';
  readonly source: string;
  readonly destination: string;
  readonly author: FakePerson;
  readonly reviewers: readonly { readonly person: FakePerson; readonly approved: boolean }[];
  readonly updated: number;
  /** Newest first, as the code host lists them. */
  readonly commits: readonly string[];
  readonly issue: string;
}

export const PULL_REQUESTS: readonly FakePullRequest[] = [
  { number: 1, title: 'DEMO-2 Create the DEF document', status: 'MERGED', source: 'feature/DEMO-2-def', destination: 'main',
    author: SAM, reviewers: [{ person: ALEX, approved: true }], updated: utc('2026-11-12T15:00:00Z'), commits: [C.c4], issue: 'DEMO-2' },
  { number: 2, title: 'DEMO-3 Update the GHI guide', description: 'AI-7: the table names every input.\nAI-8: the steps are numbered.', status: 'OPEN', source: 'feature/DEMO-3-ghi', destination: 'main',
    author: ALEX, reviewers: [{ person: SAM, approved: false }], updated: utc('2026-11-13T09:30:00Z'), commits: [C.c7, C.c5], issue: 'DEMO-3' },
];

// ------------------------------------------------------------------ issues

export interface FakeHistoryItem {
  readonly field: string;
  readonly fieldtype: 'jira' | 'custom';
  readonly from: string | null;
  readonly fromString: string | null;
  readonly to: string | null;
  readonly toString: string | null;
}

export interface FakeHistory {
  readonly id: string;
  readonly author: FakePerson;
  readonly created: number;
  readonly items: readonly FakeHistoryItem[];
}

export interface FakeComment {
  readonly id: string;
  readonly author: FakePerson;
  readonly body: string;
  readonly created: number;
}

export interface FakeWorklog {
  readonly id: string;
  readonly author: FakePerson;
  readonly comment: string;
  readonly started: number;
  readonly created: number;
  readonly timeSpentSeconds: number;
}

export interface FakeIssue {
  readonly id: string;
  readonly key: string;
  readonly summary: string;
  readonly status: string;
  readonly resolution: string | null;
  readonly priority: string;
  readonly issueType: string;
  readonly components: readonly string[];
  readonly labels: readonly string[];
  readonly fixVersions: readonly string[];
  readonly versions: readonly string[];
  readonly reporter: FakePerson;
  readonly assignee: FakePerson | null;
  readonly created: number;
  readonly updated: number;
  /** Wiki markup. */
  readonly description: string | null;
  /** Custom field values by field id, in the server's raw shape. */
  readonly custom: Readonly<Record<string, unknown>>;
  readonly comments: readonly FakeComment[];
  readonly histories: readonly FakeHistory[];
  readonly worklogs: readonly FakeWorklog[];
  /** Branches the development panel names for this issue. */
  readonly branches: readonly string[];
}

/** Display names of every field the fake reports (the `names` map of `?expand=names`). */
export const FIELD_NAMES: Readonly<Record<string, string>> = {
  summary: 'Summary', status: 'Status', resolution: 'Resolution', priority: 'Priority', issuetype: 'Issue Type',
  components: 'Component/s', labels: 'Labels', fixVersions: 'Fix Version/s', versions: 'Affects Version/s',
  reporter: 'Reporter', assignee: 'Assignee', created: 'Created', updated: 'Updated', description: 'Description',
  project: 'Project', environment: 'Environment', duedate: 'Due Date', timetracking: 'Time Tracking',
  issuelinks: 'Linked Issues', subtasks: 'Sub-Tasks', watches: 'Watchers', comment: 'Comment', worklog: 'Log Work',
  customfield_10100: 'Severity', customfield_10101: 'Cause of Change', customfield_10102: 'Derived Requirement',
  customfield_10103: 'Safety Related', customfield_10104: 'Reviewers', customfield_10105: 'Effort Points',
  customfield_10106: 'Target Date', customfield_10107: 'Document Area',
};

const option = (id: string, value: string): Record<string, unknown> => ({ self: `/rest/api/2/customFieldOption/${id}`, id, value });

const status = (from: string, to: string): FakeHistoryItem => {
  const ids: Record<string, string> = { Open: '1', 'In Progress': '3', Resolved: '5', Reviewed: '10001' };
  return { field: 'status', fieldtype: 'jira', from: ids[from] ?? null, fromString: from, to: ids[to] ?? null, toString: to };
};

const DEMO1_DESCRIPTION = [
  'h2. Review findings',
  '',
  'Findings of the sample review of document ABC. Items 12 and 13 are answered by this work.',
  '',
  '||No||Reviewer||Section||Finding||Response||',
  '|12|Sam Roe|2.1|Inputs are not identified uniquely.',
  'The revision of each input cannot be told apart.|Each input now carries a unique number and a revision letter.',
  'A sentence asks for the reason of every change.|',
  '|13|Sam Roe|2.2|The time for recording outputs is not defined.',
  'An obsolete note is still in the section.|Outputs are recorded within three working days.',
  'The obsolete note was removed and a Records section was added.|',
  '',
  'Related document: *DOC-ABC-001*.',
].join('\n');

const DEMO2_DESCRIPTION = [
  'h2. Review findings',
  '',
  '||No||Reviewer||Section||Finding||Response||',
  '|4|Alex Doe|-|The data exchange format is not documented.',
  'Figures of the message flows are missing.|The DEF document was created with its field table.',
  'Eleven figures were added.|',
].join('\n');

const DEMO3_DESCRIPTION = [
  'h2. Review findings',
  '',
  '||No||Reviewer||Section||Finding||Response||',
  '|7|Sam Roe|1.1|Abbreviations are not listed.|The heading now covers terms and abbreviations.|',
  '|8|Sam Roe|1.1|The term "action item" is not defined.|A definition was added.|',
  '|9|Sam Roe|2|The review time is not realistic.',
  'Results are not recorded.|The reviewer now has three working days and records the result.|',
].join('\n');

export const ISSUES: readonly FakeIssue[] = [
  {
    id: '10001', key: 'DEMO-1', summary: 'Sample Review ABC//AI-12, 13', status: 'Reviewed', resolution: 'Done', priority: 'Major',
    issueType: 'Task', components: ['DOC-ABC-001'], labels: ['review', 'abc'], fixVersions: ['1.1'], versions: ['1.0'],
    reporter: SAM, assignee: ALEX, created: utc('2026-11-02T06:00:00Z'), updated: utc('2026-11-08T09:00:00Z'),
    description: DEMO1_DESCRIPTION,
    custom: {
      customfield_10100: option('10200', 'Major'),
      customfield_10101: option('10210', 'Review finding'),
      customfield_10102: option('10221', 'No'),
      customfield_10103: [option('10230', 'Yes')],
      customfield_10104: [{ name: SAM.name, displayName: SAM.displayName, emailAddress: SAM.email, active: true }],
      customfield_10105: 3,
      customfield_10106: '2026-11-20',
      customfield_10107: { value: 'Requirements', id: '10240', child: { value: 'Inputs', id: '10241' } },
    },
    comments: [
      { id: '20001', author: SAM, body: 'Please answer items 12 and 13 in the ABC document.', created: utc('2026-11-02T07:00:00Z') },
      { id: '20002', author: ALEX, body: `Item 12 is done in the first commit; item 13 follows.\nAI-40 için ek ifade düzeltmesi: {BITBUCKET}/projects/DOC/repos/documents/commits/${C.c2}\nSee also https://example.org/projects/X/repos/y/commits/abcdef1.`, created: utc('2026-11-03T09:30:00Z') },
      { id: '20003', author: SAM, body: 'Checked both items. Değişiklikler uygun görüldü.', created: utc('2026-11-08T08:45:00Z') },
    ],
    histories: [
      { id: '30001', author: ALEX, created: utc('2026-11-02T07:00:00Z'), items: [status('Open', 'In Progress')] },
      { id: '30002', author: SAM, created: utc('2026-11-04T08:00:00Z'), items: [
        { field: 'labels', fieldtype: 'jira', from: null, fromString: 'review', to: null, toString: 'review abc' },
        { field: 'Severity', fieldtype: 'custom', from: '10201', fromString: 'Minor', to: '10200', toString: 'Major' },
      ] },
      { id: '30003', author: ALEX, created: utc('2026-11-06T12:00:00Z'), items: [
        status('In Progress', 'Resolved'),
        { field: 'resolution', fieldtype: 'jira', from: null, fromString: null, to: '10000', toString: 'Done' },
      ] },
      { id: '30004', author: SAM, created: utc('2026-11-08T09:00:00Z'), items: [status('Resolved', 'Reviewed')] },
    ],
    worklogs: [
      { id: '40001', author: ALEX, comment: 'Updated the inputs section.', started: utc('2026-11-03T06:00:00Z'), created: utc('2026-11-03T09:10:00Z'), timeSpentSeconds: 7200 },
      { id: '40002', author: ALEX, comment: 'Output timing and records.', started: utc('2026-11-06T07:00:00Z'), created: utc('2026-11-06T10:05:00Z'), timeSpentSeconds: 5400 },
    ],
    branches: [],
  },
  {
    id: '10002', key: 'DEMO-2', summary: 'Sample Review DEF//AI-4', status: 'Reviewed', resolution: 'Done', priority: 'Minor',
    issueType: 'Task', components: ['DOC-DEF-001'], labels: ['review'], fixVersions: ['1.1'], versions: [],
    reporter: ALEX, assignee: SAM, created: utc('2026-11-07T08:00:00Z'), updated: utc('2026-11-12T16:00:00Z'),
    description: DEMO2_DESCRIPTION,
    custom: {
      customfield_10100: option('10201', 'Minor'),
      customfield_10101: option('10211', 'Missing document'),
      customfield_10102: option('10220', 'Yes'),
      customfield_10103: [option('10231', 'No')],
      customfield_10105: 5,
    },
    comments: [
      { id: '20101', author: ALEX, body: 'The DEF document does not exist yet; please create it.', created: utc('2026-11-07T08:10:00Z') },
      { id: '20102', author: SAM, body: 'Created in pull request #1. Work branch: {BITBUCKET}/projects/DOC/repos/documents/browse?at=refs%2Fheads%2Ffeature%2FDEMO-2-def', created: utc('2026-11-12T15:10:00Z') },
    ],
    histories: [
      { id: '30101', author: SAM, created: utc('2026-11-08T08:00:00Z'), items: [status('Open', 'In Progress')] },
      { id: '30102', author: SAM, created: utc('2026-11-12T15:05:00Z'), items: [
        status('In Progress', 'Resolved'),
        { field: 'resolution', fieldtype: 'jira', from: null, fromString: null, to: '10000', toString: 'Done' },
      ] },
      { id: '30103', author: ALEX, created: utc('2026-11-12T16:00:00Z'), items: [status('Resolved', 'Reviewed')] },
    ],
    worklogs: [
      { id: '40101', author: SAM, comment: 'Wrote the DEF document.', started: utc('2026-11-09T06:00:00Z'), created: utc('2026-11-09T09:40:00Z'), timeSpentSeconds: 14400 },
    ],
    branches: ['feature/DEMO-2-def'],
  },
  {
    id: '10003', key: 'DEMO-3', summary: 'Sample Review GHI//AI-7-9', status: 'In Progress', resolution: null, priority: 'Major',
    issueType: 'Task', components: ['DOC-GHI-001'], labels: ['review', 'ghi'], fixVersions: [], versions: ['1.0'],
    reporter: SAM, assignee: ALEX, created: utc('2026-11-09T10:00:00Z'), updated: utc('2026-11-13T09:30:00Z'),
    description: DEMO3_DESCRIPTION,
    custom: {
      customfield_10100: option('10200', 'Major'),
      customfield_10101: option('10210', 'Review finding'),
      customfield_10103: [option('10230', 'Yes'), option('10232', 'Partly')],
    },
    comments: [
      { id: '20201', author: SAM, body: 'Pull request #2 needs one more change in the GHI table: [PR for AI-7, 8|{BITBUCKET}/projects/DOC/repos/documents/pull-requests/2/overview].', created: utc('2026-11-13T08:00:00Z') },
    ],
    histories: [
      { id: '30201', author: ALEX, created: utc('2026-11-10T08:00:00Z'), items: [status('Open', 'In Progress')] },
    ],
    worklogs: [
      { id: '40201', author: ALEX, comment: 'GHI terms and timing.', started: utc('2026-11-10T07:00:00Z'), created: utc('2026-11-10T11:10:00Z'), timeSpentSeconds: 3600 },
    ],
    branches: ['feature/DEMO-3-ghi'],
  },
  {
    id: '10004', key: 'DEMO-4', summary: 'Sample Review planning', status: 'Open', resolution: null, priority: 'Minor',
    issueType: 'Task', components: [], labels: [], fixVersions: [], versions: [], reporter: SAM, assignee: null,
    created: utc('2026-10-20T08:00:00Z'), updated: utc('2026-10-20T08:00:00Z'), description: 'Plan the next review round.',
    custom: {}, comments: [], histories: [], worklogs: [], branches: [],
  },
  {
    id: '10005', key: 'DEMO-5', summary: 'Something else', status: 'Open', resolution: null, priority: 'Trivial',
    issueType: 'Bug', components: [], labels: [], fixVersions: [], versions: [], reporter: ALEX, assignee: ALEX,
    created: utc('2026-10-22T08:00:00Z'), updated: utc('2026-10-25T08:00:00Z'), description: null,
    custom: {}, comments: [], histories: [
      { id: '30501', author: ALEX, created: utc('2026-10-25T08:00:00Z'), items: [{ field: 'priority', fieldtype: 'jira', from: '4', fromString: 'Minor', to: '5', toString: 'Trivial' }] },
    ], worklogs: [], branches: [],
  },
];

export const findIssue = (keyOrId: string): FakeIssue | undefined =>
  ISSUES.find((issue) => issue.key === keyOrId.toUpperCase() || issue.id === keyOrId);

/** Commits of DOC/documents linked to an issue, oldest first. */
export const commitsOfIssue = (key: string): FakeCommit[] => DOCUMENTS_REPO.commits.filter((commit) => commit.issues.includes(key));

export const pullRequestsOfIssue = (key: string): FakePullRequest[] => PULL_REQUESTS.filter((pr) => pr.issue === key);
