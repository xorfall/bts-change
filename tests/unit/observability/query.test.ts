import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { LEVELS } from '../../../src/core/observability/log.ts';
import { normalizeRef, parseQuery, QueryError, runQuery, tokenize } from '../../../src/core/observability/query.ts';
import { LOG_SCHEMA } from '../../../src/core/observability/sinks.ts';

const NOW = new Date('2026-12-16T12:00:00.000Z');
let db: DatabaseSync;

const add = (ts: string, lvl: number, comp: string, event: string, extra: Partial<Record<string, unknown>> = {}): void => {
  db.prepare('INSERT INTO log(ts,lvl,comp,event,msg,ref,code,finding,dur_ms,fields) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(ts, lvl, comp, event, (extra.msg as string) ?? '', (extra.ref as string) ?? null, (extra.code as string) ?? null,
      (extra.finding as string) ?? null, (extra.dur as number) ?? null, extra.fields ? JSON.stringify(extra.fields) : null);
};

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec(LOG_SCHEMA);
  add('2026-12-16T11:00:00.000Z', LEVELS.info, 'tracker', 'http.request', { ref: 'AAAA1111', dur: 2500, fields: { status: 200 } });
  add('2026-12-16T11:30:00.000Z', LEVELS.error, 'tracker', 'search.fail', { ref: 'AAAA1111', code: 'E-TRK-401', msg: 'rejected' });
  add('2026-12-16T11:40:00.000Z', LEVELS.error, 'host', 'file.fail', { ref: 'BBBB2222', code: 'E-HOST-404', finding: 'DEMO-1' });
  add('2026-12-10T11:40:00.000Z', LEVELS.warn, 'host', 'old', { ref: 'CCCC3333' });
});

describe('diagnostics query language', () => {
  it('should group failures by code when asked for group:code', () => {
    // Arrange / Act
    const result = runQuery(db, 'lvl:error since:1d group:code', NOW);
    // Assert
    expect(result.mode).toBe('groups');
    expect(result.rows.map((r) => (r as { key: unknown }).key).sort()).toEqual(['E-HOST-404', 'E-TRK-401']);
  });

  it('should find one operation by its reference when the ref is misread with O and I', () => {
    // Arrange / Act
    const result = runQuery(db, 'ref:aaaaIIII order:asc', NOW);
    // Assert
    expect(result.mode === 'rows' && result.rows.map((r) => r.event)).toEqual(['http.request', 'search.fail']);
  });

  it('should filter by wildcard event, slowness and a field when combined', () => {
    // Arrange / Act
    const result = runQuery(db, 'event:http.* slow:2000 f.status:200', NOW);
    // Assert
    expect(result.rows).toHaveLength(1);
  });

  it('should negate a term when it starts with a minus', () => {
    // Arrange / Act
    const result = runQuery(db, '-comp:tracker', NOW);
    // Assert
    expect(result.rows).toHaveLength(2);
  });

  it('should reject an unknown term with words when the query is wrong', () => {
    // Arrange / Act / Assert
    expect(() => parseQuery('colour:red')).toThrow(QueryError);
    expect(() => parseQuery('group:nothing')).toThrow(/group by one of/);
  });

  it('should keep quoted words together when tokenizing', () => {
    // Arrange / Act / Assert
    expect(tokenize('a "b c" f.x:"d e"')).toEqual(['a', 'b c', 'f.x:d e']);
    expect(normalizeRef('ab0o1l')).toBe('AB0011');
  });
});
