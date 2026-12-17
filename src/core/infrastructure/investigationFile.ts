/**
 * The latest investigation on disk: `investigation.json` in the data folder. Written whole and
 * atomically, at once: the last write happens while the app closes.
 */

import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import type { InvestigationFile } from '../application/ports.ts';
import { getLogger } from '../observability/log.ts';

const log = getLogger('agent');

export class JsonInvestigationFile implements InvestigationFile {
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  read(): unknown {
    if (!existsSync(this.file)) return null;
    try {
      return JSON.parse(readFileSync(this.file, 'utf8'));
    } catch (error) {
      log.error('investigation.unreadable', 'The saved investigation could not be read; it starts empty', { file: this.file }, error);
      return null;
    }
  }

  write(data: unknown): void {
    try {
      const temp = `${this.file}.tmp`;
      writeFileSync(temp, JSON.stringify(data), 'utf8');
      renameSync(temp, this.file);
    } catch (error) {
      // The investigation goes on in memory; the next change writes it again.
      log.error('investigation.not_saved', 'The investigation could not be saved', { file: this.file }, error);
    }
  }

  clear(): void {
    rmSync(this.file, { force: true });
  }
}
