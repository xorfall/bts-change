/**
 * The Diagnostics query language: one line the developer dictates, the operator types into
 * Diagnostics (or `npm run diag -- "<query>"`), and the result is photographed.
 *
 * Terms are separated by spaces and all must hold (AND). Prefix a term with `-` to negate it.
 * Quote values with spaces ("two words"). Several values: `comp:tracker,host` (OR).
 *
 *   lvl:warn            level at or above warn (debug, info, warn, error)
 *   comp:tracker        component (logger name); * wildcard allowed
 *   event:http.*        event name; * is a wildcard
 *   code:E-TRK-401      error code; code:* = has any code; code:E-TRK* = prefix
 *   ref:7F3K2Q8M        trace reference (prefix match; case and O/0, I/L/1 confusion ignored)
 *   finding:KEY-12      lines about one issue
 *   since:2h until:10m  relative (m, h, d) or absolute local time (2026-12-16 or 2026-12-16T10:00)
 *   slow:500            spans or requests that took at least 500 ms
 *   f.status:401        a field inside the line's fields; * wildcard allowed
 *   text                any other word: searched in message, event and fields
 *   group:code          count lines per value instead of listing them
 *                       (code, event, comp, ref, finding, lvl, day, hour, or f.<field>)
 *   limit:200           at most this many rows (default 100, max 2000)
 *   order:asc           oldest first (default newest first)
 *
 * Examples:
 *   lvl:error since:1d group:code           what failed today, by code
 *   ref:7F3K2Q8M order:asc                  one operation from start to end
 *   comp:tracker event:http.* slow:2000     slow tracker requests
 */

import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { LEVELS, levelName, type LevelName } from './log.ts';

export const DEFAULT_LIMIT = 100;
export const MAX_LIMIT = 2000;

const GROUP_COLUMNS: Record<string, string> = {
  code: 'code',
  event: "comp || '.' || event",
  comp: 'comp',
  ref: 'ref',
  finding: 'finding',
  lvl: 'lvl',
  day: 'substr(ts, 1, 10)',
  hour: 'substr(ts, 1, 13)',
};
const RELATIVE = /^(\d+)([mhd])$/;
const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_.]*$/;

export class QueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QueryError';
  }
}

export interface ParsedQuery {
  where: string[];
  params: SQLInputValue[];
  group: string | null;
  groupLabel: string | null;
  limit: number;
  ascending: boolean;
  terms: string[];
}

export interface LogRow {
  id: number;
  ts: string;
  lvl: LevelName;
  comp: string;
  event: string;
  msg: string | null;
  ref: string | null;
  span: string | null;
  parent: string | null;
  durMs: number | null;
  code: string | null;
  finding: string | null;
  fields: Record<string, unknown>;
  exc: string | null;
}

export interface LogGroup {
  key: string | number | null;
  count: number;
  first: string;
  last: string;
  worst: LevelName;
  refs: number;
  sampleRef: string | null;
  sample: string | null;
}

export type QueryResult =
  | { mode: 'rows'; terms: string[]; rows: LogRow[] }
  | { mode: 'groups'; terms: string[]; group: string; rows: LogGroup[] };

export const normalizeRef = (value: string): string =>
  value.trim().toUpperCase().replace(/O/g, '0').replace(/[IL]/g, '1');

/** Splits on spaces, keeping "quoted values" together (quotes removed). */
export const tokenize = (text: string): string[] => {
  const tokens: string[] = [];
  let buf = '';
  let quote: string | null = null;
  let started = false;
  for (const ch of text ?? '') {
    if (quote) {
      if (ch === quote) quote = null;
      else buf += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started || buf) tokens.push(buf);
      buf = '';
      started = false;
    } else {
      buf += ch;
      started = true;
    }
  }
  if (quote) throw new QueryError('a quote is not closed');
  if (started || buf) tokens.push(buf);
  return tokens;
};

const timeBound = (value: string, now: Date): string => {
  const rel = RELATIVE.exec(value);
  if (rel) {
    const unitMs = { m: 60_000, h: 3_600_000, d: 86_400_000 }[rel[2] as 'm' | 'h' | 'd'];
    return new Date(now.getTime() - Number(rel[1]) * unitMs).toISOString();
  }
  // A date or local date-time as the operator types it.
  const parsed = new Date(/T|\s/.test(value) || value.length > 10 ? value : `${value}T00:00`);
  if (Number.isNaN(parsed.getTime())) throw new QueryError(`time '${value}' is neither like 2h nor like 2026-12-16T10:00`);
  return parsed.toISOString();
};

const escapeLike = (value: string): string => value.replace(/[\\%_]/g, (m) => `\\${m}`).replace(/\*/g, '%');

const anyOf = (column: string, values: string[], like: boolean): [string, SQLInputValue[]] => {
  if (like) return [`(${values.map(() => `${column} LIKE ? ESCAPE '\\'`).join(' OR ')})`, values.map(escapeLike)];
  return [`(${values.map(() => `${column} = ?`).join(' OR ')})`, values];
};

const clause = (key: string, value: string, now: Date): [string, SQLInputValue[]] => {
  const values = value.split(',').filter(Boolean);
  if (!values.length) throw new QueryError(`'${key}:' needs a value`);
  const first = values[0] as string;
  switch (key) {
    case 'lvl':
    case 'level': {
      const name = first.toLowerCase();
      if (!(name in LEVELS)) throw new QueryError(`level is one of ${Object.keys(LEVELS).join(', ')}`);
      return ['lvl >= ?', [LEVELS[name as LevelName]]];
    }
    case 'comp':
    case 'component':
      return anyOf('comp', values, values.some((v) => v.includes('*')));
    case 'event':
      return anyOf('event', values, true);
    case 'code':
      if (values.length === 1 && first === '*') return ['code IS NOT NULL', []];
      return anyOf('code', values.map((v) => v.toUpperCase()), true);
    case 'ref':
      return [`(${values.map(() => 'ref LIKE ?').join(' OR ')})`, values.map((v) => `${normalizeRef(v)}%`)];
    case 'finding':
      return anyOf('finding', values.map((v) => v.toUpperCase()), false);
    case 'since':
      return ['ts >= ?', [timeBound(first, now)]];
    case 'until':
      return ['ts <= ?', [timeBound(first, now)]];
    case 'slow':
      if (!/^\d+$/.test(first)) throw new QueryError('slow takes milliseconds');
      return ['dur_ms >= ?', [Number(first)]];
    default:
      break;
  }
  if (key.startsWith('f.')) {
    const name = key.slice(2);
    if (!FIELD_NAME.test(name)) throw new QueryError(`bad field name '${name}'`);
    return [`(${values.map(() => `CAST(json_extract(fields, '$.${name}') AS TEXT) LIKE ? ESCAPE '\\'`).join(' OR ')})`, values.map(escapeLike)];
  }
  throw new QueryError(`unknown term '${key}:'; see the help for the terms`);
};

const option = (query: ParsedQuery, key: string, value: string): void => {
  if (key === 'limit') {
    if (!/^\d+$/.test(value)) throw new QueryError('limit takes a number');
    query.limit = Math.max(1, Math.min(Number(value), MAX_LIMIT));
  } else if (key === 'order') {
    if (value !== 'asc' && value !== 'desc') throw new QueryError('order is asc or desc');
    query.ascending = value === 'asc';
  } else {
    if (value.startsWith('f.')) {
      const name = value.slice(2);
      if (!FIELD_NAME.test(name)) throw new QueryError(`bad field name '${name}'`);
      query.group = `json_extract(fields, '$.${name}')`;
    } else if (GROUP_COLUMNS[value]) {
      query.group = GROUP_COLUMNS[value] as string;
    } else {
      throw new QueryError(`group by one of ${Object.keys(GROUP_COLUMNS).join(', ')} or f.<field>`);
    }
    query.groupLabel = value;
  }
};

export const parseQuery = (text: string, now: Date = new Date()): ParsedQuery => {
  const query: ParsedQuery = { where: [], params: [], group: null, groupLabel: null, limit: DEFAULT_LIMIT, ascending: false, terms: [] };
  for (const raw of tokenize(text)) {
    query.terms.push(raw);
    const negate = raw.startsWith('-') && raw.length > 1;
    const token = negate ? raw.slice(1) : raw;
    const colon = token.indexOf(':');
    let sql: string;
    let params: SQLInputValue[];
    if (colon < 0) {
      const like = `%${escapeLike(token)}%`;
      sql = "(msg LIKE ? ESCAPE '\\' OR event LIKE ? ESCAPE '\\' OR fields LIKE ? ESCAPE '\\')";
      params = [like, like, like];
    } else {
      const key = token.slice(0, colon).toLowerCase();
      const value = token.slice(colon + 1);
      if (key === 'group' || key === 'limit' || key === 'order') {
        if (negate) throw new QueryError(`'${key}' cannot be negated`);
        option(query, key, value);
        continue;
      }
      [sql, params] = clause(key, value, now);
    }
    query.where.push(negate ? `NOT (${sql})` : sql);
    query.params.push(...params);
  }
  return query;
};

const toRow = (r: Record<string, unknown>): LogRow => ({
  id: Number(r.id),
  ts: String(r.ts),
  lvl: levelName(Number(r.lvl)),
  comp: String(r.comp),
  event: String(r.event),
  msg: (r.msg as string | null) ?? null,
  ref: (r.ref as string | null) ?? null,
  span: (r.span as string | null) ?? null,
  parent: (r.parent as string | null) ?? null,
  durMs: r.dur_ms === null || r.dur_ms === undefined ? null : Number(r.dur_ms),
  code: (r.code as string | null) ?? null,
  finding: (r.finding as string | null) ?? null,
  fields: r.fields ? (JSON.parse(String(r.fields)) as Record<string, unknown>) : {},
  exc: (r.exc as string | null) ?? null,
});

export const runQuery = (db: DatabaseSync, text: string, now: Date = new Date()): QueryResult => {
  const query = parseQuery(text, now);
  const where = query.where.length ? ` WHERE ${query.where.join(' AND ')}` : '';
  if (query.group) {
    const sql = `SELECT ${query.group} AS k, COUNT(*) AS n, MIN(ts) AS first, MAX(ts) AS last, MAX(lvl) AS worst,`
      + ` COUNT(DISTINCT ref) AS refs, MAX(ref) AS sample_ref, MAX(msg) AS sample FROM log${where} GROUP BY k ORDER BY n DESC LIMIT ?`;
    const rows = db.prepare(sql).all(...query.params, query.limit) as Record<string, unknown>[];
    return {
      mode: 'groups', terms: query.terms, group: query.groupLabel as string,
      rows: rows.map((r) => ({
        key: (r.k as string | number | null) ?? null, count: Number(r.n), first: String(r.first), last: String(r.last),
        worst: levelName(Number(r.worst)), refs: Number(r.refs), sampleRef: (r.sample_ref as string | null) ?? null,
        sample: (r.sample as string | null) ?? null,
      })),
    };
  }
  const order = query.ascending ? 'ASC' : 'DESC';
  const rows = db.prepare(`SELECT * FROM log${where} ORDER BY ts ${order}, id ${order} LIMIT ?`).all(...query.params, query.limit) as Record<string, unknown>[];
  return { mode: 'rows', terms: query.terms, rows: rows.map(toRow) };
};
