/**
 * HTTP through Chromium's network stack (Electron `net.fetch`): the operating system's
 * certificate store and proxy settings apply, as in the browser. Chromium reports failures as
 * `net::ERR_*` names; they are classified here for the client's error codes.
 */

import { net } from 'electron';
import { TransportError, type HttpTransport, type TransportRequest, type TransportResponse } from '../core/infrastructure/http/transport.ts';

const TLS = /ERR_CERT|ERR_SSL|ERR_BAD_SSL|CERTIFICATE/i;
const TIMEOUT = /ERR_TIMED_OUT|ERR_CONNECTION_TIMED_OUT|TimeoutError|aborted due to timeout/i;

export class ElectronNetTransport implements HttpTransport {
  readonly name = 'system';

  async send(request: TransportRequest): Promise<TransportResponse> {
    let response: Response;
    try {
      response = await net.fetch(request.url, {
        method: request.method,
        headers: request.headers,
        ...(request.body !== undefined ? { body: request.body } : {}),
        signal: AbortSignal.timeout(request.timeoutMs),
        redirect: 'follow',
        bypassCustomProtocolHandlers: true,
      });
    } catch (error) {
      const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      if (TIMEOUT.test(text)) throw new TransportError('timeout', `no answer within ${request.timeoutMs} ms (${text})`);
      throw new TransportError(TLS.test(text) ? 'tls' : 'unreachable', text);
    }
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => { headers[key.toLowerCase()] = value; });
    return { status: response.status, headers, body: new Uint8Array(await response.arrayBuffer()) };
  }
}
