import type { ServerInfo } from '@enbox/dwn-clients';

import { WebSocketDwnRpcClient } from '@enbox/dwn-clients';
import { describe, expect, test } from 'bun:test';

import { createMockAgent } from './helpers/mock-agent.js';
import { MemoryStorage } from '../src/storage/storage.js';
import { STORAGE_KEYS } from '../src/types.js';
import {
  applyLocalDwnDiscovery,
  clearLocalDwnEndpoint,
  createLocalDwnRpcClient,
  discoverLocalDwnPairing,
  initiateLocalDwnPairing,
  persistLocalDwnEjectionRecord,
  persistLocalDwnPairingRecord,
  pollLocalDwnPairing,
  probeLocalDwn,
  readLocalDwnEjectionRecord,
  readLocalDwnPairingRecord,
  requestLocalDwnPairing,
  restoreLocalDwnEndpoint,
} from '../src/discovery.js';
import { createLocalNodeServerInfo, LocalDwnRpcFixture } from './helpers/local-dwn-rpc.js';

function waitForAbort(signal: AbortSignal | null | undefined, onAbort?: () => void): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    const fail = (): void => {
      onAbort?.();
      reject(signal?.reason ?? new DOMException('Timed out', 'TimeoutError'));
    };
    if (signal?.aborted) {
      fail();
    } else {
      signal?.addEventListener('abort', fail, { once: true });
    }
  });
}

const localNodeInfo = createLocalNodeServerInfo();

const pairingRecord = {
  createdAt    : 123,
  endpoint     : 'http://127.0.0.1:55500',
  pairedOrigin : 'https://app.example',
  token        : 'paired-token',
};

let originalLocation: Location | undefined;
let originalNavigator: Navigator | undefined;
let originalIsSecureContext: boolean | undefined;

describe('local-node pairing storage', () => {
  test('persists and reads a pairing record', async () => {
    const storage = new MemoryStorage();

    await persistLocalDwnPairingRecord(storage, {
      ...pairingRecord,
      endpoint: `${pairingRecord.endpoint}/`,
    });

    const raw = await storage.get(STORAGE_KEYS.LOCAL_DWN_ENDPOINT);
    expect(raw).not.toBeNull();
    expect(JSON.parse(raw!)).toEqual(pairingRecord);
    expect(await readLocalDwnPairingRecord(storage)).toEqual(pairingRecord);
  });

  test('persists and reads an ejection record', async () => {
    const storage = new MemoryStorage();

    await persistLocalDwnEjectionRecord(storage, {
      completedAt : 456,
      endpoint    : `${pairingRecord.endpoint}/`,
    });

    const expected = {
      completedAt : 456,
      endpoint    : pairingRecord.endpoint,
    };
    const raw = await storage.get(STORAGE_KEYS.LOCAL_DWN_EJECTION);
    expect(raw).not.toBeNull();
    expect(JSON.parse(raw!)).toEqual(expected);
    expect(await readLocalDwnEjectionRecord(storage)).toEqual(expected);
  });

  test('clears malformed ejection records', async () => {
    const storage = new MemoryStorage();
    await storage.set(STORAGE_KEYS.LOCAL_DWN_EJECTION, JSON.stringify({
      completedAt : Number.NaN,
      endpoint    : pairingRecord.endpoint,
    }));

    expect(await readLocalDwnEjectionRecord(storage)).toBeUndefined();
    expect(await storage.get(STORAGE_KEYS.LOCAL_DWN_EJECTION)).toBeNull();
  });

  test('clears ejection when clearing the pairing endpoint', async () => {
    const storage = new MemoryStorage();
    await persistLocalDwnPairingRecord(storage, pairingRecord);
    await persistLocalDwnEjectionRecord(storage, {
      completedAt : 456,
      endpoint    : pairingRecord.endpoint,
    });

    await clearLocalDwnEndpoint(storage);

    expect(await storage.get(STORAGE_KEYS.LOCAL_DWN_ENDPOINT)).toBeNull();
    expect(await storage.get(STORAGE_KEYS.LOCAL_DWN_EJECTION)).toBeNull();
  });

  test('clears non-JSON pairing values', async () => {
    const storage = new MemoryStorage();
    await storage.set(STORAGE_KEYS.LOCAL_DWN_ENDPOINT, pairingRecord.endpoint);

    expect(await readLocalDwnPairingRecord(storage)).toBeUndefined();
    expect(await storage.get(STORAGE_KEYS.LOCAL_DWN_ENDPOINT)).toBeNull();
  });

  test('clears malformed pairing records', async () => {
    const storage = new MemoryStorage();
    await persistLocalDwnEjectionRecord(storage, {
      completedAt : 456,
      endpoint    : pairingRecord.endpoint,
    });
    await storage.set(STORAGE_KEYS.LOCAL_DWN_ENDPOINT, JSON.stringify({
      ...pairingRecord,
      localNodeId: 123,
    }));

    expect(await readLocalDwnPairingRecord(storage)).toBeUndefined();
    expect(await storage.get(STORAGE_KEYS.LOCAL_DWN_ENDPOINT)).toBeNull();
    expect(await storage.get(STORAGE_KEYS.LOCAL_DWN_EJECTION)).toBeNull();
  });

  test('clears stale pairing records during passive discovery', async () => {
    const storage = new MemoryStorage();
    await persistLocalDwnPairingRecord(storage, pairingRecord);
    await persistLocalDwnEjectionRecord(storage, {
      completedAt : 456,
      endpoint    : pairingRecord.endpoint,
    });

    const result = await discoverLocalDwnPairing(storage, async (url, init): Promise<Response> => {
      if (url.toString().endsWith('/info')) {
        return jsonResponse(localNodeInfo);
      }

      expect((init?.headers as Record<string, string>).authorization).toBe('Bearer paired-token');
      return jsonResponse({ error: 'Unauthorized' }, 401);
    });

    expect(result).toBeUndefined();
    expect(await storage.get(STORAGE_KEYS.LOCAL_DWN_ENDPOINT)).toBeNull();
    expect(await storage.get(STORAGE_KEYS.LOCAL_DWN_EJECTION)).toBeNull();
  });

  test('returns valid stored pairing during passive discovery', async () => {
    const storage = new MemoryStorage();
    await persistLocalDwnPairingRecord(storage, pairingRecord);
    const fetchFn = async (url: string | URL | Request): Promise<Response> => {
      return url.toString().endsWith('/info')
        ? jsonResponse(localNodeInfo)
        : jsonResponse({ localNode: true, paired: true });
    };

    const result = await discoverLocalDwnPairing(storage, fetchFn);

    expect(result).toEqual(pairingRecord);
  });

  test('returns undefined for stored pairing when fetch is unavailable', async () => {
    const storage = new MemoryStorage();
    await persistLocalDwnPairingRecord(storage, pairingRecord);
    await persistLocalDwnEjectionRecord(storage, {
      completedAt : 456,
      endpoint    : pairingRecord.endpoint,
    });

    await withoutGlobalFetch(async (): Promise<void> => {
      expect(await discoverLocalDwnPairing(storage)).toBeUndefined();
    });

    expect(await readLocalDwnPairingRecord(storage)).toEqual(pairingRecord);
    expect(await readLocalDwnEjectionRecord(storage)).toBeUndefined();
  });

  test('aborts stalled /info and /local/status probes when probeTimeoutMs elapses', async () => {
    const storage = new MemoryStorage();
    await persistLocalDwnPairingRecord(storage, pairingRecord);
    await persistLocalDwnEjectionRecord(storage, {
      completedAt : 456,
      endpoint    : pairingRecord.endpoint,
    });

    const receivedSignals: AbortSignal[] = [];
    const hangingFetch = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const signal = init?.signal as AbortSignal;
      receivedSignals.push(signal);
      return waitForAbort(signal);
    };

    const result = await discoverLocalDwnPairing(storage, hangingFetch, 25);

    expect(result).toBeUndefined();
    expect(receivedSignals).toHaveLength(1);
    expect(receivedSignals[0]).toBeInstanceOf(AbortSignal);
    expect(receivedSignals[0].aborted).toBe(true);
    // Transient timeout preserves pairing record but clears ejection marker.
    expect(await readLocalDwnPairingRecord(storage)).toEqual(pairingRecord);
    expect(await readLocalDwnEjectionRecord(storage)).toBeUndefined();

    // Also verify /local/status probe aborts when /info succeeds but status hangs.
    await persistLocalDwnEjectionRecord(storage, {
      completedAt : 456,
      endpoint    : pairingRecord.endpoint,
    });
    let statusAborted = false;
    const statusHangingFetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      if (url.toString().endsWith('/info')) {
        return jsonResponse(localNodeInfo);
      }
      return waitForAbort(init?.signal, () => { statusAborted = true; });
    };

    const statusResult = await discoverLocalDwnPairing(storage, statusHangingFetch, 25);
    expect(statusResult).toBeUndefined();
    expect(statusAborted).toBe(true);
    expect(await readLocalDwnPairingRecord(storage)).toEqual(pairingRecord);
    expect(await readLocalDwnEjectionRecord(storage)).toBeUndefined();
  });

  test('preserves stored pairing when probeTimeoutMs fires while reading response.json()', async () => {
    const storage = new MemoryStorage();
    await persistLocalDwnPairingRecord(storage, pairingRecord);

    const stalledBodyResponse = (signal: AbortSignal | null | undefined): Response => ({
      ok     : true,
      status : 200,
      json   : (): Promise<unknown> => waitForAbort(signal),
    }) as unknown as Response;

    // 1. Timeout during /info body read preserves the pairing record.
    const infoBodyResult = await discoverLocalDwnPairing(
      storage,
      async (_url, init): Promise<Response> => stalledBodyResponse(init?.signal),
      25,
    );
    expect(infoBodyResult).toBeUndefined();
    expect(await storage.get(STORAGE_KEYS.LOCAL_DWN_ENDPOINT)).not.toBeNull();

    // 2. Timeout during /local/status body read also preserves the pairing record.
    const statusBodyResult = await discoverLocalDwnPairing(
      storage,
      async (url, init): Promise<Response> => {
        if (url.toString().endsWith('/info')) {
          return jsonResponse(localNodeInfo);
        }
        return stalledBodyResponse(init?.signal);
      },
      25,
    );
    expect(statusBodyResult).toBeUndefined();
    expect(await storage.get(STORAGE_KEYS.LOCAL_DWN_ENDPOINT)).not.toBeNull();
  });

  test('rejects invalid probeTimeoutMs values eagerly without mutating storage', async () => {
    const storage = new MemoryStorage();
    await persistLocalDwnPairingRecord(storage, pairingRecord);

    for (const badTimeout of [0, -1, 0.5, 2_147_483_648, 1e100, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(discoverLocalDwnPairing(storage, undefined, badTimeout)).rejects.toThrow(RangeError);
      await expect(probeLocalDwn({ storage, probeTimeoutMs: badTimeout })).rejects.toThrow(RangeError);
      await expect(requestLocalDwnPairing({ storage, probeTimeoutMs: badTimeout })).rejects.toThrow(RangeError);
    }
    expect(await storage.get(STORAGE_KEYS.LOCAL_DWN_ENDPOINT)).not.toBeNull();
  });

  test('restores stored pairing endpoint into an agent', async () => {
    const storage = new MemoryStorage();
    await persistLocalDwnPairingRecord(storage, pairingRecord);
    const endpoints: string[] = [];
    const agent = createMockAgent({
      dwnSetCachedLocalDwnEndpoint: async (endpoint): Promise<boolean> => {
        endpoints.push(endpoint);
        return true;
      },
    });

    expect(await restoreLocalDwnEndpoint(agent, storage)).toBe(true);
    expect(await applyLocalDwnDiscovery(agent, storage)).toBe(true);
    expect(endpoints).toEqual([pairingRecord.endpoint, pairingRecord.endpoint]);
  });

  test('clears stored pairing when an agent rejects the endpoint', async () => {
    const storage = new MemoryStorage();
    await persistLocalDwnPairingRecord(storage, pairingRecord);
    const agent = createMockAgent({
      dwnSetCachedLocalDwnEndpoint: async (): Promise<boolean> => false,
    });

    expect(await restoreLocalDwnEndpoint(agent, storage)).toBe(false);
    expect(await storage.get(STORAGE_KEYS.LOCAL_DWN_ENDPOINT)).toBeNull();
  });
});

describe('probeLocalDwn', () => {
  test('returns unsupported when fetch is unavailable', async () => {
    await withoutGlobalFetch(async (): Promise<void> => {
      expect(await probeLocalDwn()).toEqual({ reason: 'no-fetch', status: 'unsupported' });
    });
  });

  test('returns unsupported in insecure browser contexts', async () => {
    setBrowserGlobals({
      href            : 'http://app.example',
      isSecureContext : false,
      userAgent       : 'Mozilla/5.0 Chrome/120.0',
    });

    try {
      const result = await probeLocalDwn({
        fetch: async (): Promise<Response> => {
          throw new Error('should not fetch');
        },
      });

      expect(result).toEqual({ reason: 'insecure-context', status: 'unsupported' });
    } finally {
      restoreBrowserGlobals();
    }
  });

  test('returns not-found when no candidate port responds', async () => {
    const result = await probeLocalDwn({
      fetch: async (): Promise<Response> => {
        throw new Error('connection refused');
      },
      portCandidates : [55500],
      scanPorts      : true,
    });

    expect(result).toEqual({ status: 'not-found' });
  });

  test('returns not-found when candidate server info is not OK', async () => {
    const result = await probeLocalDwn({
      fetch          : async (): Promise<Response> => jsonResponse({ error: 'boom' }, 500),
      portCandidates : [55500],
      scanPorts      : true,
    });

    expect(result).toEqual({ status: 'not-found' });
  });

  test('returns found-unpaired for an unpaired local node', async () => {
    const requestedUrls: string[] = [];
    const result = await probeLocalDwn({
      fetch: async (url): Promise<Response> => {
        requestedUrls.push(url.toString());
        return jsonResponse(localNodeInfo);
      },
      portCandidates : [55500],
      scanPorts      : true,
    });

    expect(requestedUrls).toEqual(['http://127.0.0.1:55500/info']);
    expect(result).toEqual({
      endpoint   : 'http://127.0.0.1:55500',
      serverInfo : localNodeInfo,
      status     : 'found-unpaired',
    });
  });

  test('returns paired when a stored token is accepted', async () => {
    const storage = new MemoryStorage();
    await persistLocalDwnPairingRecord(storage, pairingRecord);

    const result = await probeLocalDwn({
      fetch: async (url, init): Promise<Response> => {
        if (url.toString().endsWith('/info')) {
          return jsonResponse(localNodeInfo);
        }

        expect(url.toString()).toBe('http://127.0.0.1:55500/local/status');
        expect((init?.headers as Record<string, string>).authorization).toBe('Bearer paired-token');
        expect((init?.headers as Record<string, string>).origin).toBe('https://app.example');
        return jsonResponse({ localNode: true, paired: true });
      },
      origin: 'https://app.example',
      storage,
    });

    expect(result).toEqual({
      endpoint   : pairingRecord.endpoint,
      pairing    : pairingRecord,
      serverInfo : localNodeInfo,
      status     : 'paired',
    });
  });

  test('does not scan ports when scanPorts is false', async () => {
    let fetchCount = 0;

    const result = await probeLocalDwn({
      fetch: async (): Promise<Response> => {
        fetchCount++;
        return jsonResponse(localNodeInfo);
      },
      scanPorts: false,
    });

    expect(result).toEqual({ status: 'not-found' });
    expect(fetchCount).toBe(0);
  });

  test('returns unsupported for Safari user agents', async () => {
    setBrowserGlobals({
      href            : 'https://app.example',
      isSecureContext : true,
      userAgent       : 'Mozilla/5.0 Version/17.0 Safari/605.1.15',
    });

    try {
      const result = await probeLocalDwn({
        fetch: async (): Promise<Response> => {
          throw new Error('should not fetch');
        },
      });

      expect(result).toEqual({ reason: 'safari', status: 'unsupported' });
    } finally {
      restoreBrowserGlobals();
    }
  });

  test('does not treat missing navigator userAgent as Safari', async () => {
    setBrowserGlobals({
      href            : 'https://app.example',
      isSecureContext : true,
      userAgent       : '',
    });
    Object.defineProperty(globalThis, 'navigator', {
      configurable : true,
      value        : {},
      writable     : true,
    });

    try {
      const result = await probeLocalDwn({
        fetch: async (): Promise<Response> => {
          throw new Error('connection refused');
        },
        portCandidates: [55500],
      });

      expect(result).toEqual({ status: 'not-found' });
    } finally {
      restoreBrowserGlobals();
    }
  });

  test('clears stored pairing when probe revalidation fails', async () => {
    const storage = new MemoryStorage();
    await persistLocalDwnPairingRecord(storage, pairingRecord);
    await persistLocalDwnEjectionRecord(storage, {
      completedAt : 456,
      endpoint    : pairingRecord.endpoint,
    });

    const result = await probeLocalDwn({
      fetch: async (url): Promise<Response> => {
        return url.toString().endsWith('/info')
          ? jsonResponse(localNodeInfo)
          : jsonResponse({ error: 'Unauthorized' }, 401);
      },
      portCandidates: [],
      storage,
    });

    expect(result).toEqual({ status: 'not-found' });
    expect(await storage.get(STORAGE_KEYS.LOCAL_DWN_ENDPOINT)).toBeNull();
    expect(await storage.get(STORAGE_KEYS.LOCAL_DWN_EJECTION)).toBeNull();
  });

  test('retains stored pairing but clears ejection when status request is unavailable', async () => {
    const storage = new MemoryStorage();
    await persistLocalDwnPairingRecord(storage, pairingRecord);
    await persistLocalDwnEjectionRecord(storage, {
      completedAt : 456,
      endpoint    : pairingRecord.endpoint,
    });

    const result = await probeLocalDwn({
      fetch: async (url): Promise<Response> => {
        if (url.toString().endsWith('/info')) {
          return jsonResponse(localNodeInfo);
        }

        throw new Error('status unreachable');
      },
      portCandidates: [],
      storage,
    });

    expect(result).toEqual({ status: 'not-found' });
    expect(await readLocalDwnPairingRecord(storage)).toEqual(pairingRecord);
    expect(await readLocalDwnEjectionRecord(storage)).toBeUndefined();
  });

  test('aborts stalled candidate port /info probes when probeTimeoutMs elapses', async () => {
    const receivedSignals: AbortSignal[] = [];
    const result = await probeLocalDwn({
      fetch: async (_url, init): Promise<Response> => {
        const signal = init?.signal as AbortSignal;
        receivedSignals.push(signal);
        return waitForAbort(signal);
      },
      portCandidates : [55500],
      probeTimeoutMs : 25,
      scanPorts      : true,
    });

    expect(result).toEqual({ status: 'not-found' });
    expect(receivedSignals).toHaveLength(1);
    expect(receivedSignals[0]).toBeInstanceOf(AbortSignal);
    expect(receivedSignals[0].aborted).toBe(true);
  });
});

describe('requestLocalDwnPairing', () => {
  test('returns unsupported when fetch is unavailable', async () => {
    await withoutGlobalFetch(async (): Promise<void> => {
      const result = await requestLocalDwnPairing({ storage: new MemoryStorage() });

      expect(result).toEqual({ reason: 'no-fetch', status: 'unsupported' });
    });
  });

  test('returns not-found when explicit endpoint is not a local node', async () => {
    const result = await requestLocalDwnPairing({
      endpoint : pairingRecord.endpoint,
      fetch    : async (): Promise<Response> => jsonResponse({ ...localNodeInfo, localNode: false }),
      storage  : new MemoryStorage(),
    });

    expect(result).toEqual({ status: 'not-found' });
  });

  test('returns existing paired status without re-pairing', async () => {
    const storage = new MemoryStorage();
    await persistLocalDwnPairingRecord(storage, pairingRecord);

    const result = await requestLocalDwnPairing({
      fetch: async (url): Promise<Response> => {
        const href = url.toString();
        expect(href.endsWith('/local/pair')).toBe(false);

        return href.endsWith('/info')
          ? jsonResponse(localNodeInfo)
          : jsonResponse({ localNode: true, paired: true });
      },
      storage,
    });

    expect(result).toEqual({
      endpoint   : pairingRecord.endpoint,
      pairing    : pairingRecord,
      serverInfo : localNodeInfo,
      status     : 'paired',
    });
  });

  test('initiates, polls, and persists an approved pairing token', async () => {
    const storage = new MemoryStorage();
    let pollCount = 0;

    const result = await requestLocalDwnPairing({
      fetch: async (url, init): Promise<Response> => {
        const href = url.toString();

        if (href.endsWith('/info')) {
          return jsonResponse(localNodeInfo);
        }

        if (href.endsWith('/local/pair') && init?.method === 'POST') {
          expect((init.headers as Record<string, string>).origin).toBe('https://app.example');
          return jsonResponse({ requestId: 'request-1', status: 'pending' });
        }

        if (href.endsWith('/local/pair/request-1')) {
          pollCount++;
          return pollCount === 1
            ? jsonResponse({ origin: 'https://app.example', status: 'pending' })
            : jsonResponse({ origin: 'https://app.example', status: 'approved', token: 'new-token' });
        }

        throw new Error(`unexpected fetch ${href}`);
      },
      origin         : 'https://app.example',
      pollIntervalMs : 0,
      portCandidates : [55500],
      storage,
      timeoutMs      : 100,
    });

    expect(result).toEqual({
      endpoint : 'http://127.0.0.1:55500',
      pairing  : {
        createdAt    : expect.any(Number),
        endpoint     : 'http://127.0.0.1:55500',
        pairedOrigin : 'https://app.example',
        token        : 'new-token',
      },
      serverInfo : localNodeInfo,
      status     : 'paired',
    });

    expect(await readLocalDwnPairingRecord(storage)).toEqual((result as any).pairing);
  });

  test('returns rate-limited when pairing initiation is rate limited', async () => {
    const storage = new MemoryStorage();

    const result = await requestLocalDwnPairing({
      fetch: async (url): Promise<Response> => {
        return url.toString().endsWith('/info')
          ? jsonResponse(localNodeInfo)
          : jsonResponse({ error: 'rate limited' }, 429, { 'retry-after': '9' });
      },
      endpoint: pairingRecord.endpoint,
      storage,
    });

    expect(result).toEqual({ retryAfterSec: 9, status: 'rate-limited' });
  });

  test('returns denied and expired terminal pairing statuses', async () => {
    const storage = new MemoryStorage();
    const denied = await requestLocalDwnPairing({
      fetch    : pairingFetch({ status: 'denied' }),
      endpoint : pairingRecord.endpoint,
      storage,
    });
    const expired = await requestLocalDwnPairing({
      fetch    : pairingFetch({ status: 'expired' }),
      endpoint : pairingRecord.endpoint,
      storage,
    });

    expect(denied).toEqual({
      endpoint : pairingRecord.endpoint,
      origin   : 'https://app.example',
      status   : 'denied',
    });
    expect(expired).toEqual({
      endpoint : pairingRecord.endpoint,
      origin   : 'https://app.example',
      status   : 'expired',
    });
  });

  test('returns timeout when pairing remains pending', async () => {
    const storage = new MemoryStorage();

    const result = await requestLocalDwnPairing({
      endpoint       : pairingRecord.endpoint,
      fetch          : pairingFetch({ status: 'pending' }),
      pollIntervalMs : 0,
      storage,
      timeoutMs      : 0,
    });

    expect(result).toEqual({
      endpoint  : pairingRecord.endpoint,
      pollUrl   : 'http://127.0.0.1:55500/local/pair/request-1',
      requestId : 'request-1',
      status    : 'timeout',
    });
  });

  test('throws when approved pairing omits token', async () => {
    const storage = new MemoryStorage();

    await expect(requestLocalDwnPairing({
      endpoint : pairingRecord.endpoint,
      fetch    : pairingFetch({ status: 'approved' }),
      storage,
    })).rejects.toThrow('approved pairing did not include a token');
  });
});

describe('pairing HTTP helpers', () => {
  test('throws when fetch is unavailable for explicit HTTP helpers', async () => {
    await withoutGlobalFetch(async (): Promise<void> => {
      await expect(initiateLocalDwnPairing({
        endpoint   : pairingRecord.endpoint,
        serverInfo : localNodeInfo,
      })).rejects.toThrow('fetch is not available');

      await expect(pollLocalDwnPairing({
        endpoint : pairingRecord.endpoint,
        pollUrl  : 'http://127.0.0.1:55500/local/pair/request-1',
      })).rejects.toThrow('fetch is not available');
    });
  });

  test('rejects endpoints that do not advertise local-node support', async () => {
    await expect(initiateLocalDwnPairing({
      endpoint : pairingRecord.endpoint,
      fetch    : async (): Promise<Response> => jsonResponse({ ...localNodeInfo, localNode: false }),
    })).rejects.toThrow('endpoint is not an Enbox local node');
  });

  test('fetches server info before initiating when serverInfo is omitted', async () => {
    const fetchUrls: string[] = [];

    const initiated = await initiateLocalDwnPairing({
      endpoint : pairingRecord.endpoint,
      fetch    : async (url): Promise<Response> => {
        const href = url.toString();
        fetchUrls.push(href);

        return href.endsWith('/info')
          ? jsonResponse(localNodeInfo)
          : jsonResponse({ requestId: 'request-1', status: 'pending' });
      },
    });

    expect(fetchUrls).toEqual([
      'http://127.0.0.1:55500/info',
      'http://127.0.0.1:55500/local/pair',
    ]);
    expect(initiated).toEqual({
      endpoint   : pairingRecord.endpoint,
      pollUrl    : 'http://127.0.0.1:55500/local/pair/request-1',
      requestId  : 'request-1',
      serverInfo : localNodeInfo,
      status     : 'pending',
    });
  });

  test('uses fallback pairing URLs when /info omits localPairing', async () => {
    const serverInfo = {
      ...localNodeInfo,
      localPairing: undefined,
    };
    const fetchUrls: string[] = [];

    const initiated = await initiateLocalDwnPairing({
      endpoint : pairingRecord.endpoint,
      fetch    : async (url): Promise<Response> => {
        fetchUrls.push(url.toString());
        return jsonResponse({ requestId: 'fallback-request', status: 'pending' });
      },
      serverInfo,
    });

    expect(fetchUrls).toEqual(['http://127.0.0.1:55500/local/pair']);
    expect(initiated).toEqual({
      endpoint  : pairingRecord.endpoint,
      pollUrl   : 'http://127.0.0.1:55500/local/pair/fallback-request',
      requestId : 'fallback-request',
      serverInfo,
      status    : 'pending',
    });
  });

  test('rejects malformed initiate and poll responses', async () => {
    await expect(initiateLocalDwnPairing({
      endpoint   : pairingRecord.endpoint,
      fetch      : async (): Promise<Response> => jsonResponse({ requestId: 1, status: 'pending' }),
      serverInfo : localNodeInfo,
    })).rejects.toThrow('malformed pairing response');

    await expect(pollLocalDwnPairing({
      endpoint : pairingRecord.endpoint,
      fetch    : async (): Promise<Response> => jsonResponse({ status: 'pending' }),
      pollUrl  : 'http://127.0.0.1:55500/local/pair/request-1',
    })).rejects.toThrow('malformed pairing poll response');
  });

  test('rejects non-OK initiate and poll responses', async () => {
    await expect(initiateLocalDwnPairing({
      endpoint   : pairingRecord.endpoint,
      fetch      : async (): Promise<Response> => jsonResponse({ error: 'boom' }, 500),
      serverInfo : localNodeInfo,
    })).rejects.toThrow('pairing request failed with HTTP 500');

    await expect(pollLocalDwnPairing({
      endpoint : pairingRecord.endpoint,
      fetch    : async (): Promise<Response> => jsonResponse({ error: 'boom' }, 500),
      pollUrl  : 'http://127.0.0.1:55500/local/pair/request-1',
    })).rejects.toThrow('pairing poll failed with HTTP 500');
  });
});

describe('createLocalDwnRpcClient', () => {
  test('attaches bearer token only for the paired endpoint', async () => {
    const client = createLocalDwnRpcClient(pairingRecord);
    const authorizationHeaders: Array<string | undefined> = [];

    await withGlobalFetch(async (_url, init): Promise<Response> => {
      const headers = init?.headers as Record<string, string>;
      authorizationHeaders.push(headers.authorization);

      return jsonResponse({
        id      : 'test',
        jsonrpc : '2.0',
        result  : { reply: { status: { code: 202, detail: 'Accepted' } } },
      });
    }, async (): Promise<void> => {
      await client.sendDwnRequest({
        dwnUrl    : `${pairingRecord.endpoint}/`,
        message   : { descriptor: {} } as any,
        targetDid : 'did:dht:alice',
      });

      await client.sendDwnRequest({
        dwnUrl    : 'http://127.0.0.1:55501',
        message   : { descriptor: {} } as any,
        targetDid : 'did:dht:alice',
      });
    });

    expect(authorizationHeaders).toEqual(['Bearer paired-token', undefined]);
  });

  test('authenticates the paired endpoint while preserving a fallback RPC client', async () => {
    const fallbackRequests: string[] = [];
    const fallback = {
      applyReplicatedMessage : async (): Promise<any> => ({ status: { code: 202, detail: 'Applied' } }),
      close                  : async (): Promise<void> => {},
      getServerInfo          : async (): Promise<ServerInfo> => localNodeInfo,
      sendDwnRequest         : async (request: any): Promise<any> => {
        fallbackRequests.push(request.dwnUrl);
        return { status: { code: 200, detail: 'Custom transport' } };
      },
      transportProtocols: ['custom:'],
    };
    const client = createLocalDwnRpcClient(pairingRecord, fallback as any);
    const repeatedClient = createLocalDwnRpcClient(pairingRecord, client);
    let authorization: string | undefined;

    await withGlobalFetch(async (_url, init): Promise<Response> => {
      authorization = (init?.headers as Record<string, string>).authorization;
      return jsonResponse({
        id      : 'test',
        jsonrpc : '2.0',
        result  : { reply: { status: { code: 202, detail: 'Accepted' } } },
      });
    }, async (): Promise<void> => {
      const pairedReply = await client.sendDwnRequest({
        dwnUrl    : pairingRecord.endpoint,
        message   : { descriptor: {} } as any,
        targetDid : 'did:dht:alice',
      });
      const customReply = await client.sendDwnRequest({
        dwnUrl    : 'custom://remote.example',
        message   : { descriptor: {} } as any,
        targetDid : 'did:dht:alice',
      });

      expect(pairedReply.status.detail).toBe('Accepted');
      expect(customReply.status.detail).toBe('Custom transport');
    });

    expect(authorization).toBe('Bearer paired-token');
    expect(fallbackRequests).toEqual(['custom://remote.example']);
    expect(client.transportProtocols).toContain('custom:');
    expect(repeatedClient).toBe(client);
  });

  test('normalizes WebSocket URLs before attaching local-node token query params', async () => {
    await withStubbedWebSocketConnections(async (createdUrls): Promise<void> => {
      const wsClient = createLocalDwnRpcClient({
        ...pairingRecord,
        endpoint: 'http://127.0.0.1:55500',
      });
      await wsClient.sendDwnRequest({
        dwnUrl    : 'ws://127.0.0.1:55500/',
        message   : { descriptor: {} } as any,
        targetDid : 'did:dht:alice',
      });

      const wssClient = createLocalDwnRpcClient({
        ...pairingRecord,
        endpoint: 'https://127.0.0.1:55501',
      });
      await wssClient.sendDwnRequest({
        dwnUrl    : 'wss://127.0.0.1:55501/',
        message   : { descriptor: {} } as any,
        targetDid : 'did:dht:alice',
      });

      expect(createdUrls).toHaveLength(2);
      expect(createdUrls[0].searchParams.get('localNodeToken')).toBe('paired-token');
      expect(createdUrls[1].searchParams.get('localNodeToken')).toBe('paired-token');
    });
  });

  test('duck-types managed bearer token methods and clears previous endpoint when supported', () => {
    const setCalls: Array<[string, string]> = [];
    const clearCalls: string[] = [];
    const customRpc = {
      applyReplicatedMessage      : async (): Promise<any> => ({ status: { code: 202, detail: 'Applied' } }),
      clearDwnEndpointBearerToken : (url: string): void => { clearCalls.push(url); },
      close                       : async (): Promise<void> => {},
      getServerInfo               : async (): Promise<ServerInfo> => localNodeInfo,
      sendDwnRequest              : async (): Promise<any> => ({ status: { code: 202, detail: 'Accepted' } }),
      setDwnEndpointBearerToken   : (url: string, token: string): void => { setCalls.push([url, token]); },
      transportProtocols          : ['http:', 'https:'],
    };

    const result = createLocalDwnRpcClient(pairingRecord, customRpc as any, 'http://127.0.0.1:55501');

    expect(result).toBe(customRpc);
    expect(clearCalls).toEqual(['http://127.0.0.1:55501']);
    expect(setCalls).toEqual([[pairingRecord.endpoint, pairingRecord.token]]);
  });

  test('switches local nodes cleanly without leaking old tokens on setter-only custom RPC clients', async () => {
    const pairingA = { ...pairingRecord, token: 'token-a' };
    const pairingB = { ...pairingRecord, endpoint: 'http://127.0.0.1:55501', token: 'token-b' };
    const fixture = new LocalDwnRpcFixture();
    const client = createLocalDwnRpcClient(pairingA, fixture.rpc);
    expect(client).not.toBe(fixture.rpc);
    expect(fixture.tokens.size).toBe(0);
    try {
      await withGlobalFetch(fixture.fetch, async (): Promise<void> => {
        await fixture.checkRoute(client, pairingA.endpoint, pairingA.token, true);
        await fixture.checkRoute(client, pairingB.endpoint, undefined, true);

        expect(createLocalDwnRpcClient(pairingB, client, pairingA.endpoint)).toBe(client);
        await fixture.checkRoute(client, pairingB.endpoint, pairingB.token, true);
        await fixture.checkRoute(client, pairingA.endpoint, undefined, true);

        client.setDwnEndpointBearerToken?.(pairingA.endpoint, 'token-pairingA-rotated');
        await fixture.checkRoute(client, pairingA.endpoint, 'token-pairingA-rotated');
        await fixture.checkRoute(client, pairingB.endpoint);
        client.clearDwnEndpointBearerToken?.(pairingA.endpoint);
        await fixture.checkRoute(client, pairingA.endpoint);
      });
    } finally {
      await client.close();
    }
  });
});

describe('clearLocalDwnEndpoint', () => {
  test('removes the persisted pairing key', async () => {
    const storage = new MemoryStorage();
    await persistLocalDwnPairingRecord(storage, pairingRecord);

    await clearLocalDwnEndpoint(storage);

    expect(await storage.get(STORAGE_KEYS.LOCAL_DWN_ENDPOINT)).toBeNull();
  });
});

function jsonResponse(body: unknown, status: number = 200, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(body), {
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
    status,
  });
}

function pairingFetch(result: { status: 'pending' | 'approved' | 'denied' | 'expired' }): typeof fetch {
  return async (url): Promise<Response> => {
    const href = url.toString();
    if (href.endsWith('/info')) {
      return jsonResponse(localNodeInfo);
    }

    if (href.endsWith('/local/pair')) {
      return jsonResponse({ requestId: 'request-1', status: 'pending' });
    }

    return jsonResponse({
      origin : 'https://app.example',
      status : result.status,
    });
  };
}

async function withoutGlobalFetch<T>(run: () => Promise<T>): Promise<T> {
  const originalFetch = globalThis.fetch;

  delete (globalThis as { fetch?: FetchLike }).fetch;

  try {
    return await run();
  } finally {
    Object.defineProperty(globalThis, 'fetch', {
      configurable : true,
      value        : originalFetch,
      writable     : true,
    });
  }
}

async function withGlobalFetch<T>(fetchValue: FetchLike, run: () => Promise<T>): Promise<T> {
  const originalFetch = globalThis.fetch;

  Object.defineProperty(globalThis, 'fetch', {
    configurable : true,
    value        : fetchValue,
    writable     : true,
  });

  try {
    return await run();
  } finally {
    Object.defineProperty(globalThis, 'fetch', {
      configurable : true,
      value        : originalFetch,
      writable     : true,
    });
  }
}

async function withStubbedWebSocketConnections<T>(run: (createdUrls: URL[]) => Promise<T>): Promise<T> {
  const originalCreateConnection = (WebSocketDwnRpcClient as any).createConnection;
  const createdUrls: URL[] = [];

  await WebSocketDwnRpcClient.closeAllConnections();
  (WebSocketDwnRpcClient as any).createConnection = async (url: URL): Promise<any> => {
    createdUrls.push(new URL(url.toString()));

    return {
      socket: {
        request: async (request: any): Promise<any> => ({
          id      : request.id,
          jsonrpc : '2.0',
          result  : {
            reply: {
              entries : [],
              status  : { code: 200, detail: 'OK' },
            },
          },
        }),
      },
      subscriptions : new Map(),
      url           : url.toString(),
    };
  };

  try {
    return await run(createdUrls);
  } finally {
    (WebSocketDwnRpcClient as any).createConnection = originalCreateConnection;
    await WebSocketDwnRpcClient.closeAllConnections();
  }
}

function setBrowserGlobals(params: {
  href: string;
  isSecureContext: boolean;
  userAgent: string;
}): void {
  originalLocation ??= globalThis.location;
  originalNavigator ??= globalThis.navigator;
  originalIsSecureContext ??= globalThis.isSecureContext;

  Object.defineProperty(globalThis, 'location', {
    configurable : true,
    value        : { href: params.href },
    writable     : true,
  });
  Object.defineProperty(globalThis, 'navigator', {
    configurable : true,
    value        : { userAgent: params.userAgent },
    writable     : true,
  });
  Object.defineProperty(globalThis, 'isSecureContext', {
    configurable : true,
    value        : params.isSecureContext,
    writable     : true,
  });
}

function restoreBrowserGlobals(): void {
  if (originalLocation !== undefined) {
    Object.defineProperty(globalThis, 'location', {
      configurable : true,
      value        : originalLocation,
      writable     : true,
    });
  } else {
    delete (globalThis as { location?: Location }).location;
  }

  if (originalNavigator !== undefined) {
    Object.defineProperty(globalThis, 'navigator', {
      configurable : true,
      value        : originalNavigator,
      writable     : true,
    });
  } else {
    delete (globalThis as { navigator?: Navigator }).navigator;
  }

  if (originalIsSecureContext !== undefined) {
    Object.defineProperty(globalThis, 'isSecureContext', {
      configurable : true,
      value        : originalIsSecureContext,
      writable     : true,
    });
  } else {
    delete (globalThis as { isSecureContext?: boolean }).isSecureContext;
  }
  originalLocation = undefined;
  originalNavigator = undefined;
  originalIsSecureContext = undefined;
}
