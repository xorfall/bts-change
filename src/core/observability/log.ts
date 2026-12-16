/**
 * Structured logging and tracing, used by every layer except `domain`.
 *
 *   const log = getLogger('tracker');
 *   await trace('ui.sync', { finding: 'KEY-1' }, async () => {      // one user-visible operation
 *     await log.span('search', { jql }, async (sp) => {              // a timed step
 *       ...
 *       sp.note({ pages: 3 });                                        // fields for the end line
 *     });
 *     log.info('search.done', 'Search finished', { matched: 12 });
 *   });
 *
 * The trace context travels through `await` with AsyncLocalStorage, so every line written
 * anywhere inside the callback carries the trace reference ("ref"). The ref is 8 characters of
 * Crockford base32 (no 0/O, 1/I/L confusion) so it survives a phone photo of the screen.
 *
 * Events are dot-separated lower-case names `<area>.<what>`; the component is the logger name.
 * A span writes `<event>.start` (debug), then `<event>.end` (info) or `<event>.fail` (error,
 * with the error code and stack). The Diagnostics query language (`query.ts`) filters on
 * these columns.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomInt } from 'node:crypto';
import { asAppError } from '../errors.ts';
import { redact, redactText } from './redact.ts';

export const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
export type LevelName = keyof typeof LEVELS;
export const levelName = (value: number): LevelName =>
  (Object.entries(LEVELS).find(([, v]) => v === value)?.[0] as LevelName | undefined) ?? 'info';

export interface LogRecord {
  ts: string;
  lvl: number;
  comp: string;
  event: string;
  msg: string;
  ref: string | null;
  span: string | null;
  parent: string | null;
  durMs: number | null;
  code: string | null;
  finding: string | null;
  fields: Record<string, unknown>;
  exc: string | null;
}

export type Sink = (record: LogRecord) => void;

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const newId = (length: number): string => {
  let out = '';
  for (let i = 0; i < length; i++) out += ALPHABET[randomInt(ALPHABET.length)];
  return out;
};

export interface TraceContext {
  readonly ref: string;
  readonly name: string;
  readonly span: string | null;
  readonly parent: string | null;
  /** Fields every line of this trace carries (e.g. finding). Keep it small. */
  readonly baggage: Readonly<Record<string, unknown>>;
}

const storage = new AsyncLocalStorage<TraceContext>();
export const currentTrace = (): TraceContext | undefined => storage.getStore();
export const currentRef = (): string | null => storage.getStore()?.ref ?? null;

let sinks: Sink[] = [];
let minLevel: number = LEVELS.debug;

/** Called once by the composition root. Sinks must be fast; slow ones buffer internally. */
export const configureLogging = (next: Sink[], level: LevelName = 'debug'): void => {
  sinks = [...next];
  minLevel = LEVELS[level];
};

const emit = (record: LogRecord): void => {
  if (record.lvl < minLevel) return;
  for (const sink of sinks) {
    try {
      sink(record);
    } catch (error) {
      // A broken sink must never break the program; say so where a developer will see it.
      process.stderr.write(`[log sink failed] ${String(error)}\n`);
    }
  }
};

interface MakeOptions {
  durMs?: number | null;
  code?: string | null;
  exc?: string | null;
  span?: string | null;
  parent?: string | null;
}

const make = (lvl: number, comp: string, event: string, msg: string, fields: Record<string, unknown>, options: MakeOptions = {}): LogRecord => {
  const ctx = storage.getStore();
  const merged: Record<string, unknown> = { ...(ctx?.baggage ?? {}), ...fields };
  const finding = typeof merged.finding === 'string' ? merged.finding : null;
  delete merged.finding;
  let durMs = options.durMs ?? null;
  if (durMs === null && typeof merged.durMs === 'number') {
    durMs = merged.durMs;
    delete merged.durMs;
  }
  return {
    ts: new Date().toISOString(),
    lvl,
    comp,
    event,
    msg: redactText(msg ?? ''),
    ref: ctx?.ref ?? null,
    span: options.span !== undefined ? options.span : (ctx?.span ?? null),
    parent: options.parent !== undefined ? options.parent : (ctx?.parent ?? null),
    durMs,
    code: options.code ?? null,
    finding,
    fields: redact(merged) as Record<string, unknown>,
    exc: options.exc ? redactText(options.exc) : null,
  };
};

export class SpanHandle {
  readonly endFields: Record<string, unknown> = {};
  /** Add fields to the line written when the span ends (counts, sizes, outcomes). */
  note(fields: Record<string, unknown>): void {
    Object.assign(this.endFields, fields);
  }
}

const stackOf = (error: unknown): string | null => {
  if (error instanceof Error) {
    const cause = (error as { cause?: unknown }).cause;
    return `${error.stack ?? String(error)}${cause instanceof Error ? `\nCaused by: ${cause.stack ?? cause.message}` : ''}`;
  }
  return String(error);
};

export class Logger {
  readonly comp: string;

  constructor(comp: string) {
    this.comp = comp;
  }

  debug(event: string, msg = '', fields: Record<string, unknown> = {}): void {
    emit(make(LEVELS.debug, this.comp, event, msg, fields));
  }

  info(event: string, msg = '', fields: Record<string, unknown> = {}): void {
    emit(make(LEVELS.info, this.comp, event, msg, fields));
  }

  warn(event: string, msg = '', fields: Record<string, unknown> = {}, code: string | null = null): void {
    emit(make(LEVELS.warn, this.comp, event, msg, fields, { code }));
  }

  error(event: string, msg = '', fields: Record<string, unknown> = {}, error?: unknown): void {
    const app = error === undefined ? null : asAppError(error);
    emit(make(LEVELS.error, this.comp, event, msg || app?.message || '', { ...fields, ...(app ? { detail: app.detail } : {}) },
      { code: app?.code ?? null, exc: error === undefined ? null : stackOf(error) }));
  }

  /** A timed step; the callback's result is returned and its error re-thrown unchanged. */
  async span<T>(event: string, fields: Record<string, unknown>, fn: (span: SpanHandle) => Promise<T> | T): Promise<T> {
    const ctx = storage.getStore();
    if (!ctx) return trace(`${this.comp}.${event}`, {}, () => this.span(event, fields, fn));
    const spanId = newId(4);
    const child: TraceContext = { ...ctx, span: spanId, parent: ctx.span };
    const handle = new SpanHandle();
    const started = performance.now();
    return storage.run(child, async () => {
      emit(make(LEVELS.debug, this.comp, `${event}.start`, '', fields));
      try {
        const result = await fn(handle);
        emit(make(LEVELS.info, this.comp, `${event}.end`, '', { ...fields, ...handle.endFields },
          { durMs: Math.round((performance.now() - started) * 10) / 10 }));
        return result;
      } catch (error) {
        const app = asAppError(error);
        emit(make(LEVELS.error, this.comp, `${event}.fail`, app.spec.title,
          { ...fields, ...handle.endFields, detail: app.detail, ...app.context },
          { durMs: Math.round((performance.now() - started) * 10) / 10, code: app.code, exc: stackOf(error) }));
        throw error;
      }
    });
  }
}

export const getLogger = (comp: string): Logger => new Logger(comp);

/** Start a new trace: one user-visible operation. Its ref is shown next to any failure. */
export const trace = <T>(name: string, baggage: Record<string, unknown>, fn: (ctx: TraceContext) => Promise<T> | T): Promise<T> => {
  const ctx: TraceContext = { ref: newId(8), name, span: null, parent: null, baggage };
  return storage.run(ctx, async () => fn(ctx));
};

/** Add fields (e.g. `{ finding: key }`) to every line inside the callback. */
export const withBaggage = <T>(values: Record<string, unknown>, fn: () => Promise<T> | T): Promise<T> => {
  const ctx = storage.getStore();
  if (!ctx) return Promise.resolve().then(fn);
  return storage.run({ ...ctx, baggage: { ...ctx.baggage, ...values } }, async () => fn());
};
