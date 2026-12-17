/** Deleting the stored documents when one of them cannot be deleted. */

import { chmodSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileArtifactStore } from '../../src/core/infrastructure/store/fileArtifactStore.ts';

let dir: string;
beforeEach(() => { dir = mkdtempSync(path.join(os.tmpdir(), 'bts-change-artifacts-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('FileArtifactStore.clear', () => {
  it('should delete every file and folder when none is in use', async () => {
    // Arrange
    const store = new FileArtifactStore(dir);
    await store.put(new Uint8Array([1]), '.docx');
    await store.scratch();
    // Act
    const left = await store.clear();
    // Assert
    expect(left).toBe(0);
    expect(existsSync(path.join(dir, 'artifacts'))).toBe(false);
    expect(existsSync(path.join(dir, 'scratch'))).toBe(false);
  });

  // A read-only folder stands in for a file Word holds open on Windows.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('should delete the others and count the one that is locked', async () => {
    // Arrange
    const store = new FileArtifactStore(dir);
    const locked = store.pathOf(await store.put(new Uint8Array([1]), '.docx'));
    const free = store.pathOf(await store.put(new Uint8Array([2]), '.docx'));
    chmodSync(path.dirname(locked), 0o500);
    // Act
    const left = await store.clear();
    chmodSync(path.dirname(locked), 0o700);
    // Assert
    expect(left).toBe(1);
    expect(existsSync(locked)).toBe(true);
    expect(existsSync(free)).toBe(false);
    expect(await store.clear()).toBe(0);
  });
});
