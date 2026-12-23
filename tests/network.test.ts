import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { basicAuthHeader, sensorRequest } from '../src/lib/http';
import { discoverSensors } from '../src/lib/discovery';
import { isIpv4, sensorFromStatus, PAIRED_ELSEWHERE } from '../src/lib/sensor-utils';
import { isSameSensor, mergeSensor } from '../src/lib/sensor-store';
import type { SensorInfo, SensorStatus } from '../src/lib/types';

const STATUS: SensorStatus = {
  id: 'abc123',
  name: 'Living room - ambient tv sensor',
  lux: 120,
  temp: 3200,
  motion: false,
  hostname: 'ambient-abc123',
  paired: false,
  firmwareVersion: '7.0.0',
} as SensorStatus;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('basicAuthHeader', () => {
  it('encodes non-ASCII passwords as UTF-8 (M16)', () => {
    const header = basicAuthHeader({ user: 'admin', password: 'café' });
    const decoded = Uint8Array.from(atob(header.slice('Basic '.length)), (c) => c.charCodeAt(0));
    expect(new TextDecoder().decode(decoded)).toBe('admin:café');
  });
});

describe('sensorRequest', () => {
  it('sends a JSON body on every POST, even with nothing to say (M31)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    await sensorRequest('http://10.0.0.5/api/unpair', { method: 'POST' });
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(init.body).toBe('{}');
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
  });

  it('sends no body or content type on a GET', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(STATUS));
    vi.stubGlobal('fetch', fetchMock);
    const result = await sensorRequest('http://10.0.0.5/api/status');
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(init.body).toBeUndefined();
    expect(init.headers).toEqual({});
    expect(result.ok).toBe(true);
    expect(result.data).toEqual(STATUS);
  });

  it('reports a timeout as a timeout, not a network failure (M17)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          }),
      ),
    );
    const result = await sensorRequest('http://10.0.0.5/api/status', { timeoutMs: 20 });
    expect(result).toMatchObject({ ok: false, status: 0, error: 'timeout' });
  });

  it('reports a caller cancel as aborted', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          }),
      ),
    );
    const controller = new AbortController();
    const pending = sensorRequest('http://10.0.0.5/api/status', {
      timeoutMs: 5000,
      signal: controller.signal,
    });
    controller.abort();
    expect(await pending).toMatchObject({ ok: false, error: 'aborted' });
  });

  it('turns an unparseable body into null data rather than throwing', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<html>', { status: 200 })));
    const result = await sensorRequest('http://10.0.0.5/api/status');
    expect(result.data).toBeNull();
  });
});

describe('discoverSensors', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) =>
        url.startsWith('http://192.168.0.42/')
          ? Promise.resolve(jsonResponse(STATUS))
          : Promise.reject(new Error('unreachable')),
      ),
    );
  });

  it('reaches a sensor on a 192.168.0.x router when the TV address is hidden (H8)', async () => {
    const found: SensorInfo[] = [];
    // Pass 1 takes the second common router subnet.
    const ok = await discoverSensors({
      known: [],
      signal: new AbortController().signal,
      onFound: (sensor) => found.push(sensor),
      pass: 1,
    });
    expect(ok).toBe(true);
    expect(found.map((s) => s.ip)).toEqual(['192.168.0.42']);
  });

  it('sweeps only one fallback subnet per pass (E1)', async () => {
    const fetchMock = vi.fn(() => Promise.reject(new Error('unreachable')));
    vi.stubGlobal('fetch', fetchMock);
    await discoverSensors({ known: [], signal: new AbortController().signal, onFound: () => {} });
    const subnets = new Set(
      fetchMock.mock.calls.map((call) =>
        String((call as unknown[])[0])
          .split('/')[2]
          ?.split('.')
          .slice(0, 3)
          .join('.'),
      ),
    );
    expect([...subnets]).toEqual(['192.168.1']);
    expect(fetchMock).toHaveBeenCalledTimes(254);
  });

  it('sends this TV id so firmware 7 can say whether it is paired here', async () => {
    const fetchMock = vi.fn((url: string) =>
      url.startsWith('http://192.168.1.7/')
        ? Promise.resolve(jsonResponse({ ...STATUS, paired: true, pairedToThisTv: true }))
        : Promise.reject(new Error('unreachable')),
    );
    vi.stubGlobal('fetch', fetchMock);
    const found: SensorInfo[] = [];
    await discoverSensors({
      known: [],
      signal: new AbortController().signal,
      onFound: (sensor) => found.push(sensor),
      tvId: 'tv-1',
    });
    expect(fetchMock.mock.calls.some((call) => String(call[0]).includes('tvId=tv-1'))).toBe(true);
    expect(found[0]?.pairedTvId).toBe('tv-1');
  });
});

describe('sensor addresses and pairing', () => {
  it('rejects addresses with leading zeros (L23)', () => {
    expect(isIpv4('192.168.1.5')).toBe(true);
    expect(isIpv4('192.168.01.5')).toBe(false);
    expect(isIpv4('010.0.0.1')).toBe(false);
  });

  it('maps firmware 7 pairing flags', () => {
    const elsewhere = sensorFromStatus(
      { ...STATUS, paired: true, pairedToThisTv: false },
      '10.0.0.5',
      'tv-1',
    );
    expect(elsewhere.pairedTvId).toBe(PAIRED_ELSEWHERE);
    const free = sensorFromStatus(
      { ...STATUS, paired: false, pairedToThisTv: false },
      '10.0.0.5',
      'tv-1',
    );
    expect('pairedTvId' in free).toBe(true);
    expect(free.pairedTvId).toBeUndefined();
  });

  it('lets a fresh reading clear a pairing that ended (M15)', () => {
    const cached: SensorInfo = { id: 'abc123', name: 'A', ip: '10.0.0.5', pairedTvId: 'tv-1' };
    const merged = mergeSensor(cached, {
      id: 'abc123',
      name: 'A',
      ip: '10.0.0.5',
      pairedTvId: undefined,
    });
    expect(merged.pairedTvId).toBeUndefined();
    expect('pairedTvId' in merged).toBe(false);
  });

  it('keeps a cached address when a probe by hostname has none', () => {
    const cached: SensorInfo = { id: 'abc123', name: 'A', ip: '10.0.0.5' };
    expect(mergeSensor(cached, { id: 'abc123', name: 'A', ip: '' }).ip).toBe('10.0.0.5');
  });

  it('treats a new firmware version as a change (L2)', () => {
    const a: SensorInfo = { id: 'x', name: 'A', ip: '1.2.3.4', firmwareVersion: '6.0.0' };
    expect(isSameSensor(a, { ...a })).toBe(true);
    expect(isSameSensor(a, { ...a, firmwareVersion: '7.0.0' })).toBe(false);
  });
});
