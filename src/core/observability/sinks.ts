/**
 * Where log records go.
 *
 * - `JsonlSink`: one JSON object per line, one file per UTC day (`logs/YYYY-MM-DD.jsonl`).
 *   The durable, greppable record; survives a broken database.
 * - `SqliteLogSink`: the same records in `logs/logs.sqlite`, so the Diagnostics screen can
 *   filter and group them (query.ts). Kept apart from the application database so heavy
 *   logging never contends with application writes.
 * - `RingSink`: the last N records in memory, for the live tail.
 * - `ConsoleSink`: one human-readable line per record on stderr (warn and above by default).
 *
 * File and database sinks buffer records and write them in batches every `flushMs`, so a log
 * call never waits for the disk. `flush()` is called on exit and before a crash report.
 */

import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LEVELS, levelName, type LogRecord, type Sink } from './log.ts';

const DEFAULT_FLUSH_MS = 250;

export const LOG_SCHEMA = `
CREATE TABLE IF NOT EXISTS log (
  id INTEGER PRIMARY KEY,
  ts TEXT NOT NULL,
  lvl INTEGER NOT NULL,
  comp TEXT NOT NULL,
  event TEXT NOT NULL,
  msg TEXT,
  ref TEXT,
  span TEXT,
  parent TEXT,
  dur_ms REAL,
  code TEXT,
  finding TEXT,
  fields TEXT,
  exc TEXT
);
CREATE INDEX IF NOT EXISTS log_ts ON log(ts);
CREATE INDEX IF NOT EXISTS log_ref ON log(ref);
CREATE INDEX IF NOT EXISTS log_code ON log(code);
CREATE INDEX IF NOT EXISTS log_finding ON log(finding);
CREATE INDEX IF NOT EXISTS log_lvl_ts ON log(lvl, ts);
`;

export interface FlushableSink {
  readonly sink: Sink;
  flush(): void;
  close(): void;
}

abstract class BufferedSink implements FlushableSink {
  private buffer: LogRecord[] = [];
  private timer: NodeJS.Timeout | null = null;
  private readonly flushMs: number;
  readonly sink: Sink;

  constructor(flushMs: number) {
    this.flushMs = flushMs;
    this.sink = (record) => {
      this.buffer.push(record);
      if (record.lvl >= LEVELS.error) this.flush(); // errors are written at once: the next thing may be a crash
      else if (!this.timer) this.timer = setTimeout(() => this.flush(), this.flushMs);
    };
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.buffer.length) return;
    const batch = this.buffer;
    this.buffer = [];
    this.write(batch);
  }

  close(): void {
    this.flush();
  }

  protected abstract write(batch: LogRecord[]): void;
}

export class JsonlSink extends BufferedSink {
  private readonly folder: string;

  constructor(folder: string, flushMs = DEFAULT_FLUSH_MS) {
    super(flushMs);
    this.folder = folder;
    mkdirSync(folder, { recursive: true });
  }

  protected write(batch: LogRecord[]): void {
    const byDay = new Map<string, string[]>();
    for (const record of batch) {
      const day = record.ts.slice(0, 10);
      const lines = byDay.get(day) ?? [];
      lines.push(JSON.stringify(record));
      byDay.set(day, lines);
    }
    for (const [day, lines] of byDay) appendFileSync(path.join(this.folder, `${day}.jsonl`), `${lines.join('\n')}\n`, 'utf8');
  }
}

export const openLogDb = (file: string): DatabaseSync => {
  mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;');
  db.exec(LOG_SCHEMA);
  return db;
};

export class SqliteLogSink extends BufferedSink {
  private readonly db: DatabaseSync;

  constructor(file: string, retentionDays = 30, flushMs = DEFAULT_FLUSH_MS) {
    super(flushMs);
    this.db = openLogDb(file);
    const cutoff = new Date(Date.now() - retentionDays * 86_400_000).toISOString();
    this.db.prepare('DELETE FROM log WHERE ts < ?').run(cutoff);
  }

  protected write(batch: LogRecord[]): void {
    const insert = this.db.prepare(
      'INSERT INTO log(ts,lvl,comp,event,msg,ref,span,parent,dur_ms,code,finding,fields,exc) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
    );
    this.db.exec('BEGIN');
    try {
      for (const r of batch) {
        insert.run(r.ts, r.lvl, r.comp, r.event, r.msg, r.ref, r.span, r.parent, r.durMs, r.code, r.finding,
          Object.keys(r.fields).length ? JSON.stringify(r.fields) : null, r.exc);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  override close(): void {
    super.close();
    this.db.close();
  }
}

export class RingSink {
  private readonly items: LogRecord[] = [];
  private readonly size: number;
  readonly sink: Sink;

  constructor(size = 2000) {
    this.size = size;
    this.sink = (record) => {
      this.items.push(record);
      if (this.items.length > this.size) this.items.shift();
    };
  }

  recent(limit = 200): LogRecord[] {
    return this.items.slice(-limit);
  }
}

export const consoleSink = (minLevel: number = LEVELS.warn): Sink => (record) => {
  if (record.lvl < minLevel) return;
  const code = record.code ? ` ${record.code}` : '';
  const ref = record.ref ? ` ref:${record.ref}` : '';
  const dur = record.durMs !== null ? ` ${record.durMs}ms` : '';
  process.stderr.write(`${record.ts.slice(11, 23)} ${levelName(record.lvl).toUpperCase().padEnd(5)} ${record.comp}.${record.event}${code}${ref}${dur} ${record.msg}\n`);
};
