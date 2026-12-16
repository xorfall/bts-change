/**
 * The byte-level HTTP transport. `HttpClient` (httpClient.ts) adds auth, retries, logging and
 * error codes on top; a transport only moves bytes and classifies network failures.
 *
 * Two implementations:
 * - `ElectronNetTransport` (src/main/electronTransport.ts): Chromium's network stack. Uses the
 *   operating system's certificate store and proxy settings, so an intranet server trusted by
 *   the browser is trusted here too. The default inside the desktop app.
 * - `NodeTransport` (below): node:http/https. Used by tests, tools and when settings name a CA
 *   file or turn TLS verification off (Chromium's store cannot be extended per request).
 */

import http from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';

export interface TransportRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string | undefined;
  readonly timeoutMs: number;
}

export interface TransportResponse {
  readonly status: number;
  /** Header names in lower case. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
}

export type TransportFailureKind = 'unreachable' | 'tls' | 'timeout';

export class TransportError extends Error {
  readonly kind: TransportFailureKind;

  constructor(kind: TransportFailureKind, message: string) {
    super(message);
    this.name = 'TransportError';
    this.kind = kind;
  }
}

export interface HttpTransport {
  readonly name: string;
  send(request: TransportRequest): Promise<TransportResponse>;
}

const TLS_CODES = /CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_VERIFY|DEPTH_ZERO|HOSTNAME|ALTNAME/i;

export interface NodeTransportOptions {
  /** PEM file of extra trusted roots (e.g. the corporate CA). */
  readonly caFile?: string | null;
  /** false turns verification off; logged as a warning by the client at every start. */
  readonly verifyTls?: boolean;
}

export class NodeTransport implements HttpTransport {
  readonly name = 'node';
  private readonly agentOptions: https.AgentOptions;

  constructor(options: NodeTransportOptions = {}) {
    const ca = options.caFile ? readFileSync(options.caFile, 'utf8') : undefined;
    this.agentOptions = { rejectUnauthorized: options.verifyTls !== false, ...(ca ? { ca } : {}) };
  }

  send(request: TransportRequest): Promise<TransportResponse> {
    const url = new URL(request.url);
    const lib = url.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
      const req = lib.request(url, { method: request.method, headers: request.headers, ...(url.protocol === 'https:' ? this.agentOptions : {}) }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
          resolve({ status: res.statusCode ?? 0, headers, body: new Uint8Array(Buffer.concat(chunks)) });
        });
        res.on('error', (error) => reject(new TransportError('unreachable', error.message)));
      });
      req.setTimeout(request.timeoutMs, () => req.destroy(new TransportError('timeout', `no answer within ${request.timeoutMs} ms`)));
      req.on('error', (error: NodeJS.ErrnoException) => {
        if (error instanceof TransportError) return reject(error);
        const text = `${error.code ?? error.name}: ${error.message}`;
        reject(new TransportError(TLS_CODES.test(error.code ?? '') || TLS_CODES.test(error.message) ? 'tls' : 'unreachable', text));
      });
      if (request.body !== undefined) req.write(request.body);
      req.end();
    });
  }
}
