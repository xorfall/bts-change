/**
 * Review spreadsheets and commits linked by hand, through the whole core against the fake
 * servers: import, match, re-import with changes, candidate search, link, unlink.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CoreService } from '../../src/core/application/coreService.ts';
import type { JobView } from '../../src/core/application/jobs.ts';
import { composeCore, type ComposedCore } from '../../src/core/composition.ts';
import { plainCipher } from '../../src/core/infrastructure/settingsFiles.ts';
import { sampleReview, SAMPLE_REVIEW_FILE } from '../../tools/fake-remote/sampleReview.ts';
import { startFakeRemote } from '../../tools/fake-remote/server.ts';

let remote: Awaited<ReturnType<typeof startFakeRemote>>;
let composed: ComposedCore;
let core: CoreService;
let dataDir: string;

const finish = (start: () => JobView): Promise<JobView> => new Promise((resolve) => {
  const job = start();
  const stop = core.jobs.onChange((view) => {
    if (view.id === job.id && view.state !== 'running') {
      stop();
      resolve(view);
    }
  });
});

beforeAll(async () => {
  remote = await startFakeRemote({ port: 0 });
  dataDir = mkdtempSync(path.join(os.tmpdir(), 'bts-change-review-'));
  composed = composeCore({ dataDir, cipher: plainCipher });
  core = composed.core;
  await core.saveSettings({
    tracker: { baseUrl: remote.jiraUrl, retries: 0 },
    codeHost: { baseUrl: remote.bitbucketUrl, retries: 0 },
    network: { transport: 'node' },
    titlePattern: { prefix: 'Sample Review', docTypes: ['ABC', 'DEF', 'GHI'] },
    compare: { engine: 'openxml' },
  }, { 'tracker.token': 'demo-token', 'codeHost.token': 'demo-token' });
  await finish(() => core.startJob({ kind: 'refresh', keys: [] }));
});

afterAll(async () => {
  composed.close();
  await remote.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('review spreadsheet import', () => {
  it('should preview the sheet with its header, type and items before writing anything', async () => {
    // Arrange
    const token = core.stageFile(SAMPLE_REVIEW_FILE, await sampleReview());
    // Act
    const preview = await core.previewReviewImport(token, {});
    // Assert
    expect(preview).toMatchObject({ sheet: 'Sheet1', headerRow: 1, itemCount: 8, changes: null, ready: true, missing: [] });
    expect(preview.types).toEqual([{ docType: 'ABC', items: 3 }, { docType: 'GHI', items: 3 }, { docType: 'DEF', items: 1 }]);
    expect(preview.unknown).toEqual([{ document: 'SAMPLE PROJECT PLAN', items: 1 }]);
    expect(preview.mapping?.fields.response).toBe(7);
    expect(preview.sample[0]?.comment).toBe('Girdiler benzersiz tanımlanmamış.\nRevizyonlar ayırt edilemiyor.');
    expect(core.reviewList().rows).toEqual([]);
  });

  it('should match imported items to findings by type and number', async () => {
    // Arrange
    const token = core.stageFile(SAMPLE_REVIEW_FILE, await sampleReview());
    // Act
    await core.importReview(token, {});
    const list = core.reviewList();
    // Assert
    expect(list.rows.filter((r) => r.docType === 'ABC').map((r) => [r.itemNo, r.state, r.findings.map((f) => f.key)])).toEqual([[12, 'covered', ['DEMO-1']], [13, 'covered', ['DEMO-1']], [14, 'uncovered', []]]);
    const abc12 = list.rows.find((r) => r.docType === 'ABC' && r.itemNo === 12);
    expect(abc12?.extra).toEqual({ '12.10.2026 Toplantı Notları': 'Kabul edildi' });
    expect(abc12?.parts.map((p) => p.row)).toEqual([3, 4]);
    expect(list.rows.find((r) => r.docType === 'ABC' && r.itemNo === 13)?.parts).toHaveLength(1);
  });

  it('should show what changed against the current import when a newer file comes', async () => {
    // Arrange
    const token = core.stageFile(SAMPLE_REVIEW_FILE, await sampleReview({ withItem15: true, response13: 'Bir iş günü.' }));
    // Act
    const preview = await core.previewReviewImport(token, {});
    const summary = await core.importReview(token, {});
    // Assert
    expect(preview.changes).toEqual([{ docType: 'ABC', itemNo: 13, kind: 'changed', fields: ['Response'] }, { docType: 'ABC', itemNo: 15, kind: 'added', fields: [] }]);
    expect(summary.current).toBe(true);
    expect(core.reviewList().rows).toHaveLength(9);
    expect(core.reviewList().imports).toHaveLength(2);
  });

  it('should refuse a file that is not a workbook with E-IMP-001', async () => {
    // Arrange
    const token = core.stageFile('notes.xlsx', new TextEncoder().encode('just text'));
    // Act / Assert
    await expect(core.previewReviewImport(token, {})).rejects.toMatchObject({ code: 'E-IMP-001' });
  });
});

describe('review items and the changes in their sections', () => {
  it('should give every item a state from its finding and its section', () => {
    // Arrange / Act
    const states = Object.fromEntries(core.aiList().rows.map((r) => [r.id, `${r.state}:${r.basis}`]));
    // Assert
    expect(states).toMatchObject({
      'ABC#12': 'here:section', 'ABC#13': 'here:section', 'ABC#14': 'nofinding:none', 'DEF#4': 'here:section',
      'GHI#7': 'here:section', 'GHI#8': 'here:section', 'GHI#9': 'elsewhere:none', '#1': 'notype:none',
    });
  });

  it('should show what was asked and the changes of its section when an item is in focus', () => {
    // Arrange / Act
    const focus = core.aiFocus('ABC', 12);
    // Assert
    expect(focus.item.parts).toHaveLength(2);
    expect(focus.item.parts[0]?.response).toBe('Her girdiye numara ve revizyon harfi verildi.');
    expect(focus.matched.length).toBeGreaterThan(0);
    expect(focus.matched.every((m) => m.item.location.includes('2.1 Inputs'))).toBe(true);
    expect(focus.siblings.map((s) => s.id)).toEqual(['ABC#13']);
  });

  it('should offer the nearest changes when nothing changed in the item\'s section', () => {
    // Arrange / Act
    const focus = core.aiFocus('GHI', 9);
    // Assert
    expect(focus.matched).toEqual([]);
    expect(focus.nearest.length).toBeGreaterThan(0);
  });
});

describe('commits linked by hand', () => {
  it('should propose the foreign commit on the same document with its reasons', async () => {
    // Arrange
    const foreign = core.findingDetail('DEMO-1').documents[0]?.foreignCommits[0] as string;
    // Act
    const result = await core.findCommitCandidates('DEMO-1', {});
    // Assert
    const candidate = result.candidates.find((c) => c.commit.id === foreign);
    expect(candidate?.reasons.map((r) => r.words)).toContain('Changed a ABC document');
    expect(result.candidates.some((c) => core.findingDetail('DEMO-1').commits.some((d) => d.id === c.commit.id))).toBe(false);
  });

  it('should keep a link made by hand through a sync and remove it on unlink', async () => {
    // Arrange
    const result = await core.findCommitCandidates('DEMO-1', {});
    const candidate = result.candidates[0];
    if (!candidate) throw new Error('no candidate');
    // Act
    await core.linkCommit('DEMO-1', candidate.commit.repo, candidate.commit.id, candidate.score, candidate.reasons);
    await finish(() => core.startJob({ kind: 'sync', keys: ['DEMO-1'] }));
    const linked = core.findingDetail('DEMO-1').commits.find((c) => c.id === candidate.commit.id);
    await core.unlinkCommit('DEMO-1', `${candidate.commit.repo.projectKey}/${candidate.commit.repo.slug}`, candidate.commit.id);
    // Assert
    expect(linked).toMatchObject({ linkedBy: 'manual', filesComplete: true });
    expect(linked?.linkReasons.length).toBeGreaterThan(0);
    expect(core.findingDetail('DEMO-1').commits.some((c) => c.id === candidate.commit.id)).toBe(false);
  });

  it('should list skipped hits with the reason', () => {
    // Arrange / Act
    const hits = core.skippedHits();
    // Assert
    expect(hits).toHaveLength(2);
    expect(hits.every((h) => h.reason.length > 0)).toBe(true);
  });
});

describe('code host links written in the messages', () => {
  it('should follow a commit link of a comment and propose it, lowered when it names another finding\'s item', async () => {
    // Arrange
    const foreign = core.findingDetail('DEMO-1').documents[0]?.foreignCommits[0] as string;
    // Act
    const result = await core.findCommitCandidates('DEMO-1', {});
    // Assert
    const link = result.named.find((l) => l.kind === 'commit');
    expect(link).toMatchObject({ commitIds: [foreign], items: [40], itemsOnLine: true, problem: null, source: { kind: 'comment' } });
    expect(result.named.some((l) => l.url.includes('example.org'))).toBe(false);
    expect(result.candidates[0]?.commit.id).toBe(foreign);
    expect(result.candidates[0]?.reasons.map((r) => r.words)).toEqual(expect.arrayContaining([expect.stringMatching(/^Named in a comment by /), 'The message names AI-40, not items of DEMO-1']));
    // Sync left it to Find commits: a link naming only another finding's item is not linked by itself.
    expect(core.findingDetail('DEMO-1').commits.some((c) => c.id === foreign)).toBe(false);
  });

  it('should follow a pull request link and a branch link', async () => {
    // Arrange / Act
    const pr = await core.findCommitCandidates('DEMO-3', {});
    const branch = await core.findCommitCandidates('DEMO-2', {});
    // Assert
    expect(pr.named[0]).toMatchObject({ kind: 'pull_request', prNumber: 2, items: [7, 8] });
    expect(pr.named[0]?.commitIds.length).toBeGreaterThan(0);
    expect(branch.named[0]).toMatchObject({ kind: 'branch', branch: 'feature/DEMO-2-def' });
    expect(branch.named[0]?.problem ?? branch.named[0]?.commitIds.length).toBeTruthy();
  });
});
