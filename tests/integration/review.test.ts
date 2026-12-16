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
    expect(preview).toMatchObject({ sheet: 'Görüşler', headerRow: 1, guessedDocType: 'ABC', itemCount: 3, changes: null, ready: true, missing: [] });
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
    expect(list.rows.map((r) => [r.itemNo, r.state, r.findings.map((f) => f.key)])).toEqual([[12, 'covered', ['DEMO-1']], [13, 'covered', ['DEMO-1']], [14, 'uncovered', []]]);
    expect(list.rows[0]?.extra).toEqual({ '12.10.2026 Toplantı Notları': 'Kabul edildi' });
    expect(list.rows[0]?.parts.map((p) => p.row)).toEqual([3, 4]);
    expect(list.rows[1]?.parts).toHaveLength(1);
  });

  it('should show what changed against the current import when a newer file comes', async () => {
    // Arrange
    const token = core.stageFile(SAMPLE_REVIEW_FILE, await sampleReview({ withItem15: true, response13: 'Bir iş günü.' }));
    // Act
    const preview = await core.previewReviewImport(token, {});
    const summary = await core.importReview(token, {});
    // Assert
    expect(preview.changes).toEqual([{ itemNo: 13, kind: 'changed', fields: ['Response'] }, { itemNo: 15, kind: 'added', fields: [] }]);
    expect(summary.current).toBe(true);
    expect(core.reviewList().rows).toHaveLength(4);
    expect(core.reviewList().imports).toHaveLength(2);
  });

  it('should refuse a file that is not a workbook with E-IMP-001', async () => {
    // Arrange
    const token = core.stageFile('notes.xlsx', new TextEncoder().encode('just text'));
    // Act / Assert
    await expect(core.previewReviewImport(token, {})).rejects.toMatchObject({ code: 'E-IMP-001' });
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
