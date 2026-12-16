/**
 * The one HTTP client every adapter uses.
 *
 * Observability is the point of this module: every request writes one `http.request` line
 * (method, path, status, duration, bytes, attempt) under the caller's trace, and every failure
 * becomes an `AppError` with a catalogued code and the first part of the server's answer
 * (redacted) as its detail. Query strings are logged; Authorization headers never are.
 *
 * Retries: 429/502/503/504, unreachable and timeout, with exponential backoff, honouring
 * Retry-After (capped at 60 s).
 */

import { AppError, type ErrorCode } from '../../errors.ts';
import { getLogger, type Logger } from '../../observability/log.ts';
import { redactText, registerSecret } from '../../observability/redact.ts';
import { TransportError, type HttpTransport, type TransportResponse } from './transport.ts';

export const RETRY_STATUSES = [429, 502, 503, 504];
const ERROR_BODY_CHARS = 800;
const MAX_RETRY_AFTER_MS = 60_000;
export const USER_AGENT = 'bts-change/0.1';

export type HttpAuth =
  | { readonly kind: 'bearer'; readonly token: string }
  | { readonly kind: 'basic'; readonly username: string; readonly password: string }
  | { readonly kind: 'none' };

export interface HttpClientOptions {
  readonly baseUrl: string;
  readonly auth: HttpAuth;
  readonly transport: HttpTransport;
  /** Logger component: "tracker" or "host". */
  readonly component: string;
  /** Picks the error codes: "TRK" gives E-TRK-401, "HOST" gives E-HOST-401. */
  readonly codePrefix: 'TRK' | 'HOST';
  readonly timeoutMs?: number;
  readonly retries?: number;
  readonly backoffMs?: number;
  /** Injected for tests so retries do not really wait. */
  readonly sleep?: (ms: number) => Promise<void>;
}

export type QueryParams = Readonly<Record<string, string | number | boolean | null | undefined | readonly (string | number)[]>>;

const authHeader = (auth: HttpAuth): string | null => {
  if (auth.kind === 'bearer' && auth.token) return `Bearer ${auth.token}`;
  if (auth.kind === 'basic' && auth.username) return `Basic ${Buffer.from(`${auth.username}:${auth.password}`, 'utf8').toString('base64')}`;
  return null;
};

export class HttpClient {
  private readonly options: Required<Omit<HttpClientOptions, 'sleep'>> & { sleep: (ms: number) => Promise<void> };
  private readonly log: Logger;

  constructor(options: HttpClientOptions) {
    this.options = {
      timeoutMs: 30_000,
      retries: 2,
      backoffMs: 1_000,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      ...options,
    };
    this.log = getLogger(options.component);
    if (options.auth.kind === 'bearer') registerSecret(options.auth.token);
    if (options.auth.kind === 'basic') registerSecret(options.auth.password);
  }

  get baseUrl(): string {
    return this.options.baseUrl.replace(/\/+$/, '');
  }

  url(path: string, params?: QueryParams): string {
    const target = /^https?:\/\//.test(path) ? path : `${this.baseUrl}/${path.replace(/^\/+/, '')}`;
    if (!params) return target;
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value === null || value === undefined) continue;
      if (Array.isArray(value)) for (const v of value) search.append(key, String(v));
      else search.append(key, String(value));
    }
    const query = search.toString();
    return query ? `${target}${target.includes('?') ? '&' : '?'}${query}` : target;
  }

  async getJson<T = unknown>(path: string, params?: QueryParams): Promise<T> {
    return this.decode<T>(await this.request('GET', path, params), path);
  }

  async postJson<T = unknown>(path: string, body: unknown, params?: QueryParams): Promise<T> {
    return this.decode<T>(await this.request('POST', path, params, body), path);
  }

  /** Raw bytes; with `missingOk`, a 404 returns null instead of throwing. */
  async getBytes(path: string, params?: QueryParams, missingOk = false): Promise<Uint8Array | null> {
    try {
      return (await this.request('GET', path, params, undefined, '*/*')).body;
    } catch (error) {
      if (missingOk && error instanceof AppError && error.code.endsWith('-404')) return null;
      throw error;
    }
  }

  private decode<T>(response: TransportResponse, path: string): T {
    const text = Buffer.from(response.body).toString('utf8');
    try {
      return (text ? JSON.parse(text) : null) as T;
    } catch (error) {
      throw new AppError(`E-${this.options.codePrefix}-FMT` as ErrorCode,
        `not JSON from ${path}: ${(error as Error).message}; starts with: ${redactText(text.slice(0, ERROR_BODY_CHARS))}`);
    }
  }

  async request(method: string, path: string, params?: QueryParams, body?: unknown, accept = 'application/json'): Promise<TransportResponse> {
    const url = this.url(path, params);
    const headers: Record<string, string> = { Accept: accept, 'User-Agent': USER_AGENT, 'X-Atlassian-Token': 'no-check' };
    const auth = authHeader(this.options.auth);
    if (auth) headers.Authorization = auth;
    const payload = body === undefined ? undefined : JSON.stringify(body);
    if (payload !== undefined) headers['Content-Type'] = 'application/json';
    const parsed = new URL(url);
    const shown = parsed.pathname + parsed.search;
    for (let attempt = 1; ; attempt++) {
      const started = performance.now();
      try {
        const response = await this.send(method, url, headers, payload);
        this.log.info('http.request', `${method} ${response.status}`, {
          method, path: shown, status: response.status, durMs: Math.round(performance.now() - started), bytes: response.body.byteLength, attempt,
          transport: this.options.transport.name,
        });
        return response;
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        const status = typeof error.context.status === 'number' ? error.context.status : null;
        const retry = attempt <= this.options.retries
          && ((status !== null && RETRY_STATUSES.includes(status)) || error.code === 'E-NET-001' || error.code === 'E-NET-003');
        this.log.warn('http.request', `${method} failed`, {
          method, path: shown, status, durMs: Math.round(performance.now() - started), attempt, willRetry: retry,
          detail: error.detail.slice(0, 300), transport: this.options.transport.name,
        }, error.code);
        if (!retry) throw error;
        await this.options.sleep(this.waitMs(error, attempt));
      }
    }
  }

  private waitMs(error: AppError, attempt: number): number {
    const retryAfter = Number(error.context.retryAfter);
    if (Number.isFinite(retryAfter) && retryAfter > 0) return Math.min(retryAfter * 1000, MAX_RETRY_AFTER_MS);
    return this.options.backoffMs * 2 ** (attempt - 1);
  }

  private async send(method: string, url: string, headers: Record<string, string>, body: string | undefined): Promise<TransportResponse> {
    let response: TransportResponse;
    try {
      response = await this.options.transport.send({ method, url, headers, body, timeoutMs: this.options.timeoutMs });
    } catch (error) {
      if (error instanceof TransportError) {
        const code: ErrorCode = error.kind === 'tls' ? 'E-NET-002' : error.kind === 'timeout' ? 'E-NET-003' : 'E-NET-001';
        throw new AppError(code, error.message, { url }, { cause: error });
      }
      throw new AppError('E-NET-001', error instanceof Error ? error.message : String(error), { url }, { cause: error });
    }
    if (response.status >= 200 && response.status < 300) return response;
    throw this.httpError(response, url);
  }

  private httpError(response: TransportResponse, url: string): AppError {
    const text = Buffer.from(response.body).toString('utf8');
    const message = serverMessage(text) ?? redactText(text.slice(0, ERROR_BODY_CHARS)).trim();
    const context: Record<string, unknown> = { status: response.status, url };
    if (response.headers['retry-after']) context.retryAfter = response.headers['retry-after'];
    return new AppError(codeFor(this.options.codePrefix, response.status), `HTTP ${response.status}: ${message}`, context);
  }
}

export const codeFor = (prefix: 'TRK' | 'HOST', status: number): ErrorCode => {
  if (status === 401 || status === 403 || status === 404) return `E-${prefix}-${status}` as ErrorCode;
  if (status >= 500 || RETRY_STATUSES.includes(status)) return `E-${prefix}-500` as ErrorCode;
  if (status >= 400) return `E-${prefix}-400` as ErrorCode;
  return `E-${prefix}-FMT` as ErrorCode;
};

/** Jira: {"errorMessages": [...], "errors": {...}}; Bitbucket: {"errors": [{"message": ...}]}. */
export const serverMessage = (text: string): string | null => {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null; // not JSON: the caller shows the raw (redacted) start of the body instead
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  const parts: string[] = [];
  if (Array.isArray(record.errorMessages)) parts.push(...record.errorMessages.map(String));
  if (Array.isArray(record.errors)) {
    parts.push(...record.errors.map((e) => (e && typeof e === 'object' && 'message' in e ? String((e as { message: unknown }).message) : String(e))));
  } else if (record.errors && typeof record.errors === 'object') {
    parts.push(...Object.entries(record.errors).map(([k, v]) => `${k}: ${String(v)}`));
  }
  if (typeof record.message === 'string') parts.push(record.message);
  return parts.length ? redactText(parts.join('; ')).slice(0, ERROR_BODY_CHARS) : null;
};

/**
 * `.../projects/ABC/repos/my-repo/...` -> { projectKey: "ABC", slug: "my-repo" };
 * `.../users/jdoe/repos/x/...` -> { projectKey: "~JDOE", slug: "x" } as the code host's REST
 * API names personal repositories.
 */
export const splitRepoUrl = (url: string): { projectKey: string; slug: string } | null => {
  let parts: string[];
  try {
    parts = new URL(url).pathname.split('/').filter(Boolean);
  } catch {
    return null; // not an absolute URL
  }
  for (let i = 0; i + 3 < parts.length; i++) {
    const kind = parts[i];
    if ((kind === 'projects' || kind === 'users') && parts[i + 2] === 'repos') {
      const owner = parts[i + 1] as string;
      return { projectKey: kind === 'projects' ? owner : `~${owner.toUpperCase()}`, slug: parts[i + 3] as string };
    }
  }
  return null;
};
