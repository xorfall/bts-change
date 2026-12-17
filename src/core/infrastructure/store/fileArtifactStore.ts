/**
 * Content-addressed files: `artifacts/<first 2 hex>/<sha256><suffix>`. The same document
 * version fetched twice is stored once; a redline is never overwritten (its digest changes).
 * Scratch folders for one operation live under `scratch/` and are removed by `release`.
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AppError } from '../../errors.ts';
import { getLogger } from '../../observability/log.ts';
import type { ArtifactRef, ArtifactStore } from '../../application/ports.ts';

const log = getLogger('store');
const SAFE_SUFFIX = /^\.[a-z0-9]{1,8}$/i;

export class FileArtifactStore implements ArtifactStore {
  private readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  pathOf(ref: ArtifactRef): string {
    if (!/^[0-9a-f]{64}$/.test(ref.digest) || !SAFE_SUFFIX.test(ref.suffix)) throw new AppError('E-APP-400', 'not an artifact reference');
    return path.join(this.root, 'artifacts', ref.digest.slice(0, 2), `${ref.digest}${ref.suffix}`);
  }

  async put(data: Uint8Array, suffix: string): Promise<ArtifactRef> {
    if (!SAFE_SUFFIX.test(suffix)) throw new AppError('E-APP-400', `bad suffix ${suffix}`);
    const digest = createHash('sha256').update(data).digest('hex');
    const ref: ArtifactRef = { digest, size: data.byteLength, suffix };
    const target = this.pathOf(ref);
    if (existsSync(target)) return ref;
    try {
      await mkdir(path.dirname(target), { recursive: true });
      const temp = `${target}.${randomUUID()}.tmp`;
      await writeFile(temp, data);
      await rename(temp, target); // atomic: a reader never sees half a file
    } catch (error) {
      throw new AppError('E-STO-001', `cannot write artifact: ${(error as Error).message}`, {}, { cause: error });
    }
    return ref;
  }

  async putFile(sourcePath: string, suffix: string): Promise<ArtifactRef> {
    return this.put(new Uint8Array(await readFile(sourcePath)), suffix);
  }

  async scratch(): Promise<string> {
    const folder = path.join(this.root, 'scratch', randomUUID());
    await mkdir(folder, { recursive: true });
    return folder;
  }

  async release(scratchPath: string): Promise<void> {
    if (!path.resolve(scratchPath).startsWith(path.resolve(this.root, 'scratch'))) return;
    try {
      await rm(scratchPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (error) {
      // Windows: another program still holds a file or the folder. The next Reset or start clears it.
      log.warn('scratch.left', 'A temporary folder could not be deleted', { folder: scratchPath, code: (error as NodeJS.ErrnoException).code, error: (error as Error).message });
    }
  }

  scratchPath(scratchPath: string, name: string): string {
    if (name.includes('/') || name.includes('\\') || name.startsWith('.')) throw new AppError('E-APP-400', `bad scratch name ${name}`);
    return path.join(scratchPath, name);
  }

  async writeScratch(scratchPath: string, name: string, data: Uint8Array): Promise<string> {
    const target = this.scratchPath(scratchPath, name);
    await writeFile(target, data);
    return target;
  }

  async clear(): Promise<number> {
    let left = 0;
    const empty = async (folder: string): Promise<void> => {
      const entries = await readdir(folder, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') log.warn('clear.unreadable', 'A folder could not be read', { folder, error: error.message });
        return [];
      });
      for (const entry of entries) {
        const target = path.join(folder, entry.name);
        if (entry.isDirectory()) {
          await empty(target);
          continue;
        }
        try {
          await rm(target, { force: true });
        } catch (error) {
          // Windows refuses to delete a file another program has open (Word: EBUSY, EPERM).
          left++;
          log.warn('clear.file_left', 'A stored document could not be deleted', { file: target, code: (error as NodeJS.ErrnoException).code, error: (error as Error).message });
        }
      }
      await rmdir(folder).catch(() => undefined); // still holds a file that was left, or never existed
    };
    for (const folder of ['artifacts', 'scratch']) await empty(path.join(this.root, folder));
    return left;
  }

  /** Copies an artifact out to a path the user chose (Save as...). */
  async exportTo(ref: ArtifactRef, target: string): Promise<void> {
    await copyFile(this.pathOf(ref), target);
  }
}
