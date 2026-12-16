/** Diagnostics over the log database (logs/logs.sqlite) and the JSONL folder. */

import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { DiagnosticsSource } from '../application/coreService.ts';
import { openLogDb } from '../observability/sinks.ts';
import { runQuery, type QueryResult } from '../observability/query.ts';

export class LogDiagnostics implements DiagnosticsSource {
  private readonly dbFile: string;
  private readonly jsonlFolder: string;
  private db: DatabaseSync | null = null;
  private readonly flush: () => void;

  /** `flush` writes buffered log lines first, so a query sees the newest lines. */
  constructor(dbFile: string, jsonlFolder: string, flush: () => void) {
    this.dbFile = dbFile;
    this.jsonlFolder = jsonlFolder;
    this.flush = flush;
  }

  private connection(): DatabaseSync {
    this.db ??= openLogDb(this.dbFile);
    return this.db;
  }

  query(text: string): QueryResult {
    this.flush();
    return runQuery(this.connection(), text);
  }

  describe(): Record<string, unknown> {
    this.flush();
    const db = this.connection();
    const row = db.prepare('SELECT COUNT(*) AS n, MIN(ts) AS first, MAX(ts) AS last FROM log').get() as { n: number; first: string | null; last: string | null };
    let files: { name: string; bytes: number }[] = [];
    try {
      files = readdirSync(this.jsonlFolder).filter((f) => f.endsWith('.jsonl')).sort().reverse().slice(0, 7)
        .map((name) => ({ name, bytes: statSync(path.join(this.jsonlFolder, name)).size }));
    } catch {
      files = []; // the folder appears with the first line written
    }
    return { database: this.dbFile, folder: this.jsonlFolder, lines: row.n, first: row.first, last: row.last, recentFiles: files };
  }
}
