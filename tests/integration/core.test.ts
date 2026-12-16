/**
 * The whole core against the fake servers: list, sync, compare, read back, diagnose.
 * Uses the built-in compare engine (Word is not on the test machine) and a temporary data folder.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CoreService } from '../../src/core/application/coreService.ts';
import type { JobView } from '../../src/core/application/jobs.ts';
import { composeCore, type ComposedCore } from '../../src/core/composition.ts';
import { plainCipher } from '../../src/core/infrastructure/settingsFiles.ts';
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
  dataDir = mkdtempSync(path.join(os.tmpdir(), 'bts-change-core-'));
  composed = composeCore({ dataDir, cipher: plainCipher });
  core = composed.core;
  await core.saveSettings({
    tracker: { baseUrl: remote.jiraUrl, retries: 0 },
    codeHost: { baseUrl: remote.bitbucketUrl, retries: 0 },
    network: { transport: 'node' },
    titlePattern: { prefix: 'Sample Review', docTypes: ['ABC', 'DEF', 'GHI'] },
    compare: { engine: 'openxml' },
  }, { 'tracker.token': 'demo-token', 'codeHost.token': 'demo-token' });
});

afterAll(async () => {
  composed.close();
  await remote.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('core against the fake servers', () => {
  it('should list only the findings whose title matches when the tracker is searched', async () => {
    // Arrange / Act
    const job = await finish(() => core.startJob({ kind: 'discover' }));
    // Assert
    expect(job.state).toBe('done');
    const list = core.listFindings({});
    expect(list.rows.map((r) => r.key).sort()).toEqual(['DEMO-1', 'DEMO-2', 'DEMO-3']);
    expect(list.lastDiscovery).toMatchObject({ matched: 3, rejected: 2 });
    expect(list.rows.find((r) => r.key === 'DEMO-3')?.items).toEqual([7, 8, 9]);
  });

  it('should sync and compare every finding when refreshed', async () => {
    // Arrange / Act
    const job = await finish(() => core.startJob({ kind: 'refresh', keys: [] }));
    // Assert
    expect(job.state).toBe('done');
    expect(job.failures).toEqual([]);
    const rows = core.listFindings({}).rows;
    expect(rows.every((r) => r.syncedAt !== null && r.documentState === 'ready')).toBe(true);
  });

  it('should keep activity, development and the description items of a finding', () => {
    // Arrange / Act
    const detail = core.findingDetail('DEMO-1');
    // Assert
    expect(detail.activities.filter((a) => a.kind === 'change').length).toBeGreaterThanOrEqual(4);
    expect(detail.commits.length).toBeGreaterThanOrEqual(2);
    expect(detail.finding?.descriptionTables[0]?.rows.map((r) => r[0])).toEqual(expect.arrayContaining(['12', '13']));
    expect(detail.finding?.otherFields).toHaveProperty('Severity');
  });

  it('should name the foreign commit inside the comparison when other work changed the document', () => {
    // Arrange / Act
    const doc = core.findingDetail('DEMO-1').documents[0];
    // Assert
    expect(doc?.path).toBe('docs/ABC.docx');
    expect(doc?.foreignCommits.length).toBe(1);
    expect(doc?.items.length).toBeGreaterThan(0);
    expect(doc?.redline?.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('should compare an added document against an empty one when the work created it', () => {
    // Arrange / Act
    const doc = core.findingDetail('DEMO-2').documents.find((d) => d.path === 'docs/DEF.docx');
    // Assert
    expect(doc?.baseCommit).toBeNull();
    expect(doc?.items.every((i) => i.kind === 'inserted')).toBe(true);
  });

  it('should find the whole operation in the logs by its reference', () => {
    // Arrange
    const ref = core.findingDetail('DEMO-1').documents[0]?.ref as string;
    // Act
    const result = core.diagnostics(`ref:${ref} order:asc`);
    // Assert
    expect(result.mode).toBe('rows');
    expect(result.rows.length).toBeGreaterThan(5);
    expect(core.diagnostics(`ref:${ref} event:http.request`).rows.length).toBeGreaterThan(0);
  });

  it('should report a rejected token with its code and a reference when the connection is tested', async () => {
    // Arrange
    await core.saveSettings((await core.settingsView()).settings, { 'codeHost.token': 'wrong-token' });
    // Act
    const report = await core.testConnections();
    // Assert
    expect(report.tracker.ok).toBe(true);
    expect(report.codeHost.error?.code).toBe('E-HOST-401');
    expect(report.codeHost.error?.ref).toBe(report.ref);
    expect(JSON.stringify(core.diagnostics('since:1h limit:2000'))).not.toContain('wrong-token');
  });
});
