/**
 * @file Sensor transport. ALL sensor HTTP goes through here (native, bypasses CORS).
 */
/**
 * Sensor HTTP transport.
 *
 * WEB-02 / FW-01: sensor traffic is plaintext HTTP to a LAN address, issued
 * from an https WebView origin. That combination is blocked twice over by the
 * browser — once by mixed-content rules and once by CORS. The firmware's
 * Origin-echo logic could never satisfy CORS either, because it only emits
 * Access-Control-Allow-Origin when the request Origin string contains the
 * sensor's own IP or hostname, which is never true of a WebView origin.
 *
 * CapacitorHttp issues requests through native libraries, which are outside the
 * browser security model entirely, so neither restriction applies.
 *
 * The plugin's global fetch/XHR patch is deliberately left disabled (see
 * capacitor.config.ts) because it interferes with other plugins' file handling.
 * We call the explicit API here and leave the rest of the app on standard
 * fetch. On desktop/dev builds this transparently falls back to fetch.
 */

import { CapacitorHttp, Capacitor } from '@capacitor/core';
import type { SensorCredentials } from './types';

export interface HttpResult<T = unknown> {
  ok: boolean;
  status: number;
  data: T | null;
  /**
   * Why there was no answer: 'timeout' (the deadline passed — the request may
   * still have reached the sensor), 'aborted' (the caller cancelled) or a
   * network error message (the request never got through).
   */
  error?: string;
}

export interface RequestOptions {
  method?: 'GET' | 'POST';
  body?: unknown;
  credentials?: SensorCredentials | null;
  timeoutMs?: number;
  signal?: AbortSignal;
}

const DEFAULT_TIMEOUT = 2500;

function isNative(): boolean {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

/**
 * RFC 7617 Basic credentials, always as UTF-8.
 *
 * M16: btoa() was tried first, and it succeeds on any Latin-1 text — so
 * "café" was sent Latin-1 encoded while the firmware decodes UTF-8. Every try
 * was a 401 and counted toward the lockout. The bytes are now always UTF-8.
 */
export function basicAuthHeader(credentials: SensorCredentials): string {
  const bytes = new TextEncoder().encode(`${credentials.user}:${credentials.password}`);
  let binary = '';
  bytes.forEach((b) => {
    binary += String.fromCharCode(b);
  });
  return `Basic ${btoa(binary)}`;
}

/**
 * M31 (firmware 7): every write must say it is JSON, which a cross-site web
 * page cannot do without the sensor's permission. A POST therefore always
 * carries a JSON body, `{}` when there is nothing to say.
 */
function requestBody(options: RequestOptions): unknown {
  if (options.body !== undefined) return options.body;
  return options.method === 'POST' ? {} : undefined;
}

function buildHeaders(options: RequestOptions): Record<string, string> {
  const headers: Record<string, string> = {};
  if (requestBody(options) !== undefined) headers['Content-Type'] = 'application/json';
  if (options.credentials) headers['Authorization'] = basicAuthHeader(options.credentials);
  return headers;
}

function parseBody<T>(data: unknown): T | null {
  if (data === null || data === undefined) return null;
  if (typeof data === 'string') {
    if (data.trim() === '') return null;
    try {
      return JSON.parse(data) as T;
    } catch {
      return null;
    }
  }
  return data as T;
}

const ABORTED: HttpResult<never> = { ok: false, status: 0, data: null, error: 'aborted' };
const TIMED_OUT: HttpResult<never> = { ok: false, status: 0, data: null, error: 'timeout' };

/**
 * Resolves with `fallback` when the deadline passes or the signal aborts,
 * whichever comes first, unless `work` settles before either.
 */
function withDeadline<T>(
  work: Promise<HttpResult<T>>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<HttpResult<T>> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (result: HttpResult<T>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const onAbort = () => finish(ABORTED);
    const timer = setTimeout(() => finish(TIMED_OUT), timeoutMs);
    signal?.addEventListener('abort', onAbort);
    work.then(finish, (error: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(error);
    });
  });
}

/**
 * WEB-29: this path ignored `options.signal` entirely.
 *
 * That mattered more than it looks. CapacitorHttp has no cancellation API, so
 * on the actual TV — the only platform that takes this path — aborting a
 * discovery scan did nothing at all: the AbortController that WEB-04's fix is
 * built on was a no-op in production and only ever worked in the browser.
 * A rescan, or closing the settings panel mid-sweep, left up to 254 probes in
 * flight to land on state that had already moved on.
 *
 * The request itself still cannot be recalled once handed to the native layer,
 * but honouring the signal on both sides of it is what actually stops a sweep:
 * the batch in flight is discarded and no further batch is ever issued.
 */
async function viaNative<T>(url: string, options: RequestOptions): Promise<HttpResult<T>> {
  if (options.signal?.aborted) return ABORTED;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT;

  /*
   * M17: the timeout used to be given to the native layer twice — once for
   * connecting and again for reading — so a request could take twice as long
   * as asked, a name lookup was not covered at all, and an abort was only
   * noticed after the native call returned. The native timeouts are now a
   * backstop, and the real deadline (and abort) are enforced here, around the
   * whole call. A request cut off this way may still finish natively; its
   * answer is simply ignored.
   */
  const work = CapacitorHttp.request({
    url,
    method: options.method ?? 'GET',
    headers: buildHeaders(options),
    data: requestBody(options),
    connectTimeout: timeoutMs,
    readTimeout: timeoutMs,
    disableRedirects: false,
  }).then((response): HttpResult<T> => ({
    ok: response.status >= 200 && response.status < 300,
    status: response.status,
    data: parseBody<T>(response.data),
  }));

  return withDeadline(work, timeoutMs, options.signal);
}

async function viaFetch<T>(url: string, options: RequestOptions): Promise<HttpResult<T>> {
  if (options.signal?.aborted) return ABORTED;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT);

  // Honour an externally supplied signal as well as our own timeout.
  const external = options.signal;
  const onExternalAbort = () => controller.abort();
  external?.addEventListener('abort', onExternalAbort);

  try {
    const body = requestBody(options);
    const response = await fetch(url, {
      method: options.method ?? 'GET',
      headers: buildHeaders(options),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
      // The firmware is stateless; never send credentials implicitly.
      credentials: 'omit',
      cache: 'no-store',
    });

    const text = await response.text();
    return {
      ok: response.ok,
      status: response.status,
      data: parseBody<T>(text),
    };
  } catch (error) {
    if (external?.aborted) return ABORTED;
    if (controller.signal.aborted) return TIMED_OUT;
    throw error;
  } finally {
    clearTimeout(timeout);
    external?.removeEventListener('abort', onExternalAbort);
  }
}

export async function sensorRequest<T = unknown>(
  url: string,
  options: RequestOptions = {},
): Promise<HttpResult<T>> {
  try {
    return isNative() ? await viaNative<T>(url, options) : await viaFetch<T>(url, options);
  } catch (error) {
    return {
      ok: false,
      status: 0,
      data: null,
      error: error instanceof Error ? error.message : 'network error',
    };
  }
}
