/**
 * Browser local-node discovery and pairing helpers.
 *
 * The browser SDK never silently sweeps localhost during startup. A stored
 * pairing is revalidated passively; explicit probing/pairing is exposed for
 * user-gesture flows such as "Use local node".
 *
 * @see https://github.com/enboxorg/enbox/issues/1165
 * @module
 */

import type { EnboxUserAgent } from '@enbox/agent';
import type { ReplicationApplyResult } from '@enbox/dwn-sdk-js';
import type {
  DwnReplicationApplyRequest,
  DwnRpcRequest,
  DwnRpcResponse,
  EnboxRpc,
  ServerInfo,
} from '@enbox/dwn-clients';

import type { AuthEventEmitter } from './events.js';
import type { StorageAdapter } from './types.js';

import { EnboxRpcClient } from '@enbox/dwn-clients';
import { concatenateUrl, MAX_TIMER_DELAY_MS, normalizeHttpEndpoint, sleep } from '@enbox/common';
import { localDwnPortCandidates, localDwnServerName, normalizeBaseUrl } from '@enbox/agent';

import { STORAGE_KEYS } from './types.js';

type FetchLike = typeof fetch;

export type LocalDwnPairingRecord = {
  endpoint: string;
  token: string;
  pairedOrigin: string;
  localNodeId?: string;
  createdAt: number;
};

export type LocalDwnEjectionRecord = {
  endpoint: string;
  completedAt: number;
};

export type LocalDwnUnsupportedReason = 'no-fetch' | 'insecure-context' | 'safari';

export type LocalDwnProbeResult =
  | { status: 'unsupported'; reason: LocalDwnUnsupportedReason }
  | { status: 'not-found' }
  | { status: 'found-unpaired'; endpoint: string; serverInfo: ServerInfo }
  | { status: 'paired'; endpoint: string; pairing: LocalDwnPairingRecord; serverInfo: ServerInfo };

export type ProbeLocalDwnOptions = {
  fetch?: FetchLike;
  hostname?: string;
  origin?: string;
  portCandidates?: readonly number[];
  probeTimeoutMs?: number;
  scanPorts?: boolean;
  storage?: StorageAdapter;
};

export type LocalDwnPairingInitiateResult =
  | { status: 'pending'; endpoint: string; requestId: string; pollUrl: string; serverInfo: ServerInfo }
  | { status: 'rate-limited'; retryAfterSec: number };

export type LocalDwnPairingPollResult =
  | { status: 'pending'; origin: string }
  | { status: 'approved'; origin: string; token?: string }
  | { status: 'denied'; origin: string }
  | { status: 'expired'; origin: string };

export type InitiateLocalDwnPairingOptions = {
  endpoint: string;
  fetch?: FetchLike;
  origin?: string;
  serverInfo?: ServerInfo;
};

export type PollLocalDwnPairingOptions = {
  endpoint: string;
  fetch?: FetchLike;
  origin?: string;
  pollUrl: string;
};

export type RequestLocalDwnPairingOptions = {
  endpoint?: string;
  fetch?: FetchLike;
  hostname?: string;
  origin?: string;
  portCandidates?: readonly number[];
  pollIntervalMs?: number;
  probeTimeoutMs?: number;
  scanPorts?: boolean;
  storage: StorageAdapter;
  timeoutMs?: number;
};

export type LocalDwnPairingRequestResult =
  | { status: 'paired'; endpoint: string; pairing: LocalDwnPairingRecord; serverInfo: ServerInfo }
  | { status: 'unsupported'; reason: LocalDwnUnsupportedReason }
  | { status: 'not-found' }
  | { status: 'rate-limited'; retryAfterSec: number }
  | { status: 'denied'; endpoint: string; origin: string }
  | { status: 'expired'; endpoint: string; origin: string }
  | { status: 'timeout'; endpoint: string; requestId: string; pollUrl: string };

const defaultPairingTimeoutMs = 5 * 60 * 1000;
const defaultPairingPollIntervalMs = 1500;
/** Per-request timeout for localhost `/info` and `/local/status` discovery probes. */
const defaultLocalDwnProbeTimeoutMs = 2_000;

type LocalDwnPairingValidation =
  | { status: 'paired'; serverInfo: ServerInfo }
  | { status: 'revoked' }
  | { status: 'unavailable' };

type LocalDwnServerInfoResult =
  | { status: 'found'; serverInfo: ServerInfo }
  | { status: 'invalid' }
  | { status: 'unavailable' };

const activeLocalDwnEndpoints = new WeakMap<EnboxRpc, string>();

type ManagedBearerTokenRpc = EnboxRpc & Required<Pick<EnboxRpc, 'clearDwnEndpointBearerToken' | 'setDwnEndpointBearerToken'>>;

function supportsManagedBearerTokens(client: EnboxRpc): client is ManagedBearerTokenRpc {
  return typeof client.setDwnEndpointBearerToken === 'function'
    && typeof client.clearDwnEndpointBearerToken === 'function';
}

/**
 * Lightweight adapter for custom RPC clients that cannot manage endpoint
 * bearer token revocation themselves (either lacking `clearDwnEndpointBearerToken`
 * or lacking both token methods). Owns the active paired-endpoint credential
 * lifecycle from the first pairing so switching local nodes never leaves a
 * stale token registered on the underlying client.
 */
class LocalDwnRpcAdapter implements EnboxRpc {
  private readonly _authenticatedClient: EnboxRpcClient;
  private readonly _fallbackClient: EnboxRpc;
  private _pairedEndpoint: string;

  public constructor(pairing: LocalDwnPairingRecord, fallbackClient: EnboxRpc) {
    this._authenticatedClient = new EnboxRpcClient();
    this._authenticatedClient.setDwnEndpointBearerToken(pairing.endpoint, pairing.token);
    this._fallbackClient = fallbackClient;
    this._pairedEndpoint = pairing.endpoint;
  }

  public get transportProtocols(): string[] {
    return [...new Set([
      ...this._authenticatedClient.transportProtocols,
      ...this._fallbackClient.transportProtocols,
    ])];
  }

  public setDwnEndpointBearerToken(dwnUrl: string, token: string): void {
    if (this._pairedEndpoint !== '' && !isSameEndpoint(this._pairedEndpoint, dwnUrl)) {
      this._authenticatedClient.clearDwnEndpointBearerToken(this._pairedEndpoint);
    }
    this._authenticatedClient.setDwnEndpointBearerToken(dwnUrl, token);
    this._pairedEndpoint = dwnUrl;
  }

  public clearDwnEndpointBearerToken(dwnUrl: string): void {
    this._authenticatedClient.clearDwnEndpointBearerToken(dwnUrl);
    if (this._pairedEndpoint !== '' && isSameEndpoint(this._pairedEndpoint, dwnUrl)) {
      this._pairedEndpoint = '';
    }
  }

  public async close(): Promise<void> {
    await Promise.all([
      this._authenticatedClient.close(),
      this._fallbackClient.close(),
    ]);
  }

  public sendDwnRequest(request: DwnRpcRequest): Promise<DwnRpcResponse> {
    return this._clientFor(request.dwnUrl).sendDwnRequest(request);
  }

  public applyReplicatedMessage(request: DwnReplicationApplyRequest): Promise<ReplicationApplyResult> {
    return this._clientFor(request.dwnUrl).applyReplicatedMessage(request);
  }

  public getServerInfo(dwnUrl: string): Promise<ServerInfo> {
    return this._clientFor(dwnUrl).getServerInfo(dwnUrl);
  }

  private _clientFor(dwnUrl: string): EnboxRpc {
    return this._pairedEndpoint !== '' && isSameEndpoint(dwnUrl, this._pairedEndpoint)
      ? this._authenticatedClient
      : this._fallbackClient;
  }
}

/**
 * Configures an RPC client to attach the pairing bearer token when requests
 * target the paired local-node endpoint.
 *
 * When `fallbackClient` supports both `setDwnEndpointBearerToken` and
 * `clearDwnEndpointBearerToken` (such as `EnboxRpcClient`), the token is
 * registered directly and any previous paired endpoint is cleared cleanly.
 * Otherwise, `fallbackClient` is wrapped in a lightweight adapter that owns
 * the paired-endpoint credential lifecycle without mutating `fallbackClient`.
 */
export function createLocalDwnRpcClient(
  pairing: LocalDwnPairingRecord,
  fallbackClient?: EnboxRpc,
  previousEndpoint?: string,
): EnboxRpc {
  const target = fallbackClient ?? new EnboxRpcClient();
  if (!supportsManagedBearerTokens(target)) {
    const adapter = new LocalDwnRpcAdapter(pairing, target);
    activeLocalDwnEndpoints.set(adapter, pairing.endpoint);
    return adapter;
  }

  const trackedEndpoint = activeLocalDwnEndpoints.get(target);
  if (trackedEndpoint !== undefined && !isSameEndpoint(trackedEndpoint, pairing.endpoint)) {
    target.clearDwnEndpointBearerToken(trackedEndpoint);
  }
  if (
    previousEndpoint !== undefined
    && !isSameEndpoint(previousEndpoint, pairing.endpoint)
    && (trackedEndpoint === undefined || !isSameEndpoint(trackedEndpoint, previousEndpoint))
  ) {
    target.clearDwnEndpointBearerToken(previousEndpoint);
  }
  target.setDwnEndpointBearerToken(pairing.endpoint, pairing.token);
  activeLocalDwnEndpoints.set(target, pairing.endpoint);
  return target;
}

/** Reads and validates the persisted local-node pairing record. */
export async function readLocalDwnPairingRecord(
  storage: StorageAdapter,
): Promise<LocalDwnPairingRecord | undefined> {
  const raw = await storage.get(STORAGE_KEYS.LOCAL_DWN_ENDPOINT);
  if (raw === null) {
    return undefined;
  }

  const record = parseLocalDwnPairingRecord(raw);
  if (record === undefined) {
    await clearLocalDwnEndpoint(storage);
  }

  return record;
}

/** Persists the local-node pairing record. */
export async function persistLocalDwnPairingRecord(
  storage: StorageAdapter,
  record: LocalDwnPairingRecord,
): Promise<void> {
  await storage.set(STORAGE_KEYS.LOCAL_DWN_ENDPOINT, JSON.stringify({
    ...record,
    endpoint: normalizeBaseUrl(record.endpoint),
  }));
}

/** Reads and validates the persisted local-node ejection marker. */
export async function readLocalDwnEjectionRecord(
  storage: StorageAdapter,
): Promise<LocalDwnEjectionRecord | undefined> {
  const raw = await storage.get(STORAGE_KEYS.LOCAL_DWN_EJECTION);
  if (raw === null) {
    return undefined;
  }

  const record = parseLocalDwnEjectionRecord(raw);
  if (record === undefined) {
    await clearLocalDwnEjection(storage);
  }

  return record;
}

/** Persists the marker that allows the next session to boot against the local node. */
export async function persistLocalDwnEjectionRecord(
  storage: StorageAdapter,
  record: LocalDwnEjectionRecord,
): Promise<void> {
  await storage.set(STORAGE_KEYS.LOCAL_DWN_EJECTION, JSON.stringify({
    ...record,
    endpoint: normalizeBaseUrl(record.endpoint),
  }));
}

/** Clears the local-node ejection marker while leaving the pairing intact. */
export async function clearLocalDwnEjection(
  storage: StorageAdapter,
): Promise<void> {
  await storage.remove(STORAGE_KEYS.LOCAL_DWN_EJECTION);
}

/**
 * Clear the persisted local DWN pairing and any ejection marker from auth storage.
 */
export async function clearLocalDwnEndpoint(
  storage: StorageAdapter,
): Promise<void> {
  await Promise.all([
    storage.remove(STORAGE_KEYS.LOCAL_DWN_ENDPOINT),
    clearLocalDwnEjection(storage),
  ]);
}

/**
 * Returns the persisted ejection marker only when it belongs to the validated
 * pairing endpoint. Mismatched markers are stale and are cleared.
 */
export async function readLocalDwnEjectionRecordForPairing(
  storage: StorageAdapter,
  pairing: LocalDwnPairingRecord,
): Promise<LocalDwnEjectionRecord | undefined> {
  const ejection = await readLocalDwnEjectionRecord(storage);
  if (ejection === undefined) {
    return undefined;
  }

  if (!isSameEndpoint(ejection.endpoint, pairing.endpoint)) {
    await clearLocalDwnEjection(storage);
    return undefined;
  }

  return ejection;
}

/**
 * Revalidates a stored pairing without sweeping localhost ports.
 *
 * @returns The pairing record when the local node confirms the token,
 *   otherwise `undefined`. Stale or malformed values are cleared.
 */
export async function discoverLocalDwnPairing(
  storage: StorageAdapter,
  fetchOption?: FetchLike,
  probeTimeoutMs: number = defaultLocalDwnProbeTimeoutMs,
): Promise<LocalDwnPairingRecord | undefined> {
  const resolvedProbeTimeoutMs = resolveProbeTimeoutMs(probeTimeoutMs);
  const pairing = await readLocalDwnPairingRecord(storage);
  if (pairing === undefined) {
    return undefined;
  }

  const fetchFn = getFetch(fetchOption);
  if (fetchFn === undefined) {
    await clearLocalDwnEjection(storage);
    return undefined;
  }

  const validation = await validateLocalDwnPairing(pairing, fetchFn, undefined, resolvedProbeTimeoutMs);
  if (validation.status === 'revoked') {
    await clearLocalDwnEndpoint(storage);
    return undefined;
  }

  if (validation.status === 'unavailable') {
    await clearLocalDwnEjection(storage);
    return undefined;
  }

  return pairing;
}

/**
 * Restore a previously paired local DWN endpoint and inject it into the agent's
 * discovery cache. Malformed stored values are cleared.
 */
export async function restoreLocalDwnEndpoint(
  agent: EnboxUserAgent,
  storage: StorageAdapter,
): Promise<boolean> {
  const pairing = await readLocalDwnPairingRecord(storage);
  if (pairing === undefined) {
    return false;
  }

  const accepted = await agent.dwn.setCachedLocalDwnEndpoint(pairing.endpoint);
  if (!accepted) {
    await clearLocalDwnEndpoint(storage);
    return false;
  }

  return true;
}

/**
 * Reapply a stored local-node pairing to a running agent.
 *
 * Browser pairing is explicit via {@link probeLocalDwn},
 * {@link initiateLocalDwnPairing}, and {@link requestLocalDwnPairing}.
 */
export async function applyLocalDwnDiscovery(
  agent: EnboxUserAgent,
  storage: StorageAdapter,
  emitter?: AuthEventEmitter,
): Promise<boolean> {
  const restored = await restoreLocalDwnEndpoint(agent, storage);

  if (restored) {
    const pairing = await readLocalDwnPairingRecord(storage);
    if (pairing !== undefined) {
      emitter?.emit('local-dwn-available', { endpoint: pairing.endpoint, paired: true });
    }
  } else {
    emitter?.emit('local-dwn-unavailable', {});
  }

  return restored;
}

/**
 * Explicitly probe localhost for a local-node profile. This should be called
 * only from a user gesture unless a stored pairing exists.
 */
export async function probeLocalDwn(options: ProbeLocalDwnOptions = {}): Promise<LocalDwnProbeResult> {
  const resolvedProbeTimeoutMs = resolveProbeTimeoutMs(options.probeTimeoutMs);
  const storage = options.storage;
  const fetchFn = getFetch(options.fetch);
  if (fetchFn === undefined) {
    if (storage !== undefined) {
      await clearLocalDwnEjection(storage);
    }
    return { reason: 'no-fetch', status: 'unsupported' };
  }

  const storedPairing = storage === undefined
    ? undefined
    : await readLocalDwnPairingRecord(storage);
  if (storedPairing !== undefined && storage !== undefined) {
    const validation = await validateLocalDwnPairing(storedPairing, fetchFn, options.origin, resolvedProbeTimeoutMs);
    if (validation.status === 'paired') {
      return {
        endpoint   : storedPairing.endpoint,
        pairing    : storedPairing,
        serverInfo : validation.serverInfo,
        status     : 'paired',
      };
    }

    if (validation.status === 'unavailable') {
      await clearLocalDwnEjection(storage);
      return { status: 'not-found' };
    }

    await clearLocalDwnEndpoint(storage);
  }

  const unsupportedReason = getUnsupportedReason();
  if (unsupportedReason !== undefined) {
    return { reason: unsupportedReason, status: 'unsupported' };
  }

  if (options.scanPorts === false) {
    return { status: 'not-found' };
  }

  const hostname = options.hostname ?? '127.0.0.1';
  const portCandidates = options.portCandidates ?? localDwnPortCandidates;
  for (const port of portCandidates) {
    const endpoint = `http://${hostname}:${port}`;
    const serverInfo = await fetchLocalDwnServerInfo(endpoint, fetchFn, resolvedProbeTimeoutMs);
    if (serverInfo?.localNode === true) {
      return {
        endpoint : normalizeBaseUrl(endpoint),
        serverInfo,
        status   : 'found-unpaired',
      };
    }
  }

  return { status: 'not-found' };
}

/** Initiates a local-node pairing request and returns the poll URL. */
export async function initiateLocalDwnPairing(
  options: InitiateLocalDwnPairingOptions,
): Promise<LocalDwnPairingInitiateResult> {
  const fetchFn = requireFetch(options.fetch);
  const endpoint = normalizeBaseUrl(options.endpoint);
  const serverInfo = options.serverInfo ?? await requireLocalDwnServerInfo(endpoint, fetchFn);
  const pairUrl = serverInfo.localPairing?.pairUrl ?? concatenateUrl(endpoint, '/local/pair');

  const headers: Record<string, string> = { 'content-type': 'application/json' };
  attachOriginHeader(headers, options.origin);

  const response = await fetchFn(pairUrl, {
    body   : '{}',
    headers,
    method : 'POST',
  });

  if (response.status === 429) {
    return {
      retryAfterSec : Number.parseInt(response.headers.get('retry-after') ?? '1', 10),
      status        : 'rate-limited',
    };
  }

  if (!response.ok) {
    throw new Error(`LocalDwnDiscovery: pairing request failed with HTTP ${response.status}.`);
  }

  const body = await response.json() as { requestId?: unknown; status?: unknown };
  if (typeof body.requestId !== 'string' || body.status !== 'pending') {
    throw new Error('LocalDwnDiscovery: malformed pairing response.');
  }

  return {
    endpoint,
    pollUrl   : pollUrlForRequest(serverInfo, endpoint, body.requestId),
    requestId : body.requestId,
    serverInfo,
    status    : 'pending',
  };
}

/** Polls a local-node pairing request once. */
export async function pollLocalDwnPairing(
  options: PollLocalDwnPairingOptions,
): Promise<LocalDwnPairingPollResult> {
  const fetchFn = requireFetch(options.fetch);
  const headers: Record<string, string> = {};
  attachOriginHeader(headers, options.origin);

  const response = await fetchFn(options.pollUrl, { headers, method: 'GET' });
  if (!response.ok) {
    throw new Error(`LocalDwnDiscovery: pairing poll failed with HTTP ${response.status}.`);
  }

  const body = await response.json() as LocalDwnPairingPollResult;
  if (!isPairingPollResult(body)) {
    throw new Error('LocalDwnDiscovery: malformed pairing poll response.');
  }

  return body;
}

/**
 * Runs probe + pairing initiation + polling until the local node returns a
 * token or a terminal status is reached.
 */
export async function requestLocalDwnPairing(
  options: RequestLocalDwnPairingOptions,
): Promise<LocalDwnPairingRequestResult> {
  const resolvedProbeTimeoutMs = resolveProbeTimeoutMs(options.probeTimeoutMs);
  const fetchFn = getFetch(options.fetch);
  if (fetchFn === undefined) {
    return { reason: 'no-fetch', status: 'unsupported' };
  }

  const probe = options.endpoint === undefined
    ? await probeLocalDwn({ ...options, fetch: fetchFn })
    : await probeEndpointForPairing(options.endpoint, fetchFn, resolvedProbeTimeoutMs);

  if (probe.status === 'unsupported' || probe.status === 'not-found') {
    return probe;
  }

  if (probe.status === 'paired') {
    return probe;
  }

  const initiated = await initiateLocalDwnPairing({
    endpoint   : probe.endpoint,
    fetch      : fetchFn,
    origin     : options.origin,
    serverInfo : probe.serverInfo,
  });
  if (initiated.status === 'rate-limited') {
    return initiated;
  }

  const startedAt = Date.now();
  const timeoutMs = options.timeoutMs ?? defaultPairingTimeoutMs;
  const pollIntervalMs = options.pollIntervalMs ?? defaultPairingPollIntervalMs;

  while (Date.now() - startedAt <= timeoutMs) {
    const pollResult = await pollLocalDwnPairing({
      endpoint : initiated.endpoint,
      fetch    : fetchFn,
      origin   : options.origin,
      pollUrl  : initiated.pollUrl,
    });

    if (pollResult.status === 'pending') {
      await sleep(pollIntervalMs);
      continue;
    }

    if (pollResult.status === 'approved') {
      if (pollResult.token === undefined) {
        throw new Error('LocalDwnDiscovery: approved pairing did not include a token.');
      }

      const pairing: LocalDwnPairingRecord = {
        createdAt    : Date.now(),
        endpoint     : initiated.endpoint,
        pairedOrigin : pollResult.origin,
        token        : pollResult.token,
      };
      await persistLocalDwnPairingRecord(options.storage, pairing);

      return {
        endpoint   : initiated.endpoint,
        pairing,
        serverInfo : initiated.serverInfo,
        status     : 'paired',
      };
    }

    return {
      endpoint : initiated.endpoint,
      origin   : pollResult.origin,
      status   : pollResult.status,
    };
  }

  return {
    endpoint  : initiated.endpoint,
    pollUrl   : initiated.pollUrl,
    requestId : initiated.requestId,
    status    : 'timeout',
  };
}

function parseLocalDwnPairingRecord(raw: string): LocalDwnPairingRecord | undefined {
  try {
    const value = JSON.parse(raw) as Partial<LocalDwnPairingRecord>;
    if (
      typeof value !== 'object'
      || value === null
      || typeof value.endpoint !== 'string'
      || typeof value.token !== 'string'
      || typeof value.pairedOrigin !== 'string'
      || typeof value.createdAt !== 'number'
      || (value.localNodeId !== undefined && typeof value.localNodeId !== 'string')
    ) {
      return undefined;
    }

    return {
      createdAt    : value.createdAt,
      endpoint     : normalizeBaseUrl(value.endpoint),
      pairedOrigin : value.pairedOrigin,
      token        : value.token,
      ...(value.localNodeId === undefined ? {} : { localNodeId: value.localNodeId }),
    };
  } catch {
    return undefined;
  }
}

function parseLocalDwnEjectionRecord(raw: string): LocalDwnEjectionRecord | undefined {
  try {
    const value = JSON.parse(raw) as Partial<LocalDwnEjectionRecord>;
    if (
      typeof value !== 'object'
      || value === null
      || typeof value.endpoint !== 'string'
      || typeof value.completedAt !== 'number'
      || !Number.isFinite(value.completedAt)
    ) {
      return undefined;
    }

    return {
      completedAt : value.completedAt,
      endpoint    : normalizeBaseUrl(value.endpoint),
    };
  } catch {
    return undefined;
  }
}

async function validateLocalDwnPairing(
  pairing: LocalDwnPairingRecord,
  fetchFn: FetchLike,
  origin?: string,
  probeTimeoutMs: number = defaultLocalDwnProbeTimeoutMs,
): Promise<LocalDwnPairingValidation> {
  const infoResult = await fetchLocalDwnServerInfoResult(pairing.endpoint, fetchFn, probeTimeoutMs);
  if (infoResult.status === 'unavailable') {
    return infoResult;
  }

  if (infoResult.status === 'invalid' || infoResult.serverInfo.localNode !== true) {
    return { status: 'revoked' };
  }

  const status = await fetchLocalDwnStatus(pairing, fetchFn, origin, probeTimeoutMs);
  return status === 'paired'
    ? { serverInfo: infoResult.serverInfo, status }
    : { status };
}

async function fetchLocalDwnServerInfo(
  endpoint: string,
  fetchFn: FetchLike,
  probeTimeoutMs: number = defaultLocalDwnProbeTimeoutMs,
): Promise<ServerInfo | undefined> {
  const result = await fetchLocalDwnServerInfoResult(endpoint, fetchFn, probeTimeoutMs);
  return result.status === 'found' ? result.serverInfo : undefined;
}

function resolveProbeTimeoutMs(probeTimeoutMs: number = defaultLocalDwnProbeTimeoutMs): number {
  if (!Number.isInteger(probeTimeoutMs) || probeTimeoutMs <= 0 || probeTimeoutMs > MAX_TIMER_DELAY_MS) {
    throw new RangeError(`LocalDwnDiscovery: probeTimeoutMs must be a positive integer <= ${MAX_TIMER_DELAY_MS}.`);
  }
  return probeTimeoutMs;
}

type LocalDwnJsonResult =
  | { status: 'ok'; body: Record<string, unknown> }
  | { status: 'invalid' }
  | { status: 'unavailable' };

async function fetchLocalDwnJson(
  url: string,
  fetchFn: FetchLike,
  probeTimeoutMs: number,
  headers?: Record<string, string>,
): Promise<LocalDwnJsonResult> {
  const signal = AbortSignal.timeout(probeTimeoutMs);
  let response: Response;
  try {
    response = await fetchFn(url, {
      ...(headers === undefined ? {} : { headers }),
      method: 'GET',
      signal,
    });
  } catch {
    return { status: 'unavailable' };
  }

  if (!response.ok) {
    return { status: isTransientHttpStatus(response.status) ? 'unavailable' : 'invalid' };
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { status: signal.aborted ? 'unavailable' : 'invalid' };
  }

  if (body === null || typeof body !== 'object') {
    return { status: 'invalid' };
  }

  return { body: body as Record<string, unknown>, status: 'ok' };
}

async function fetchLocalDwnServerInfoResult(
  endpoint: string,
  fetchFn: FetchLike,
  probeTimeoutMs: number = defaultLocalDwnProbeTimeoutMs,
): Promise<LocalDwnServerInfoResult> {
  const result = await fetchLocalDwnJson(concatenateUrl(endpoint, '/info'), fetchFn, probeTimeoutMs);
  if (result.status !== 'ok') {
    return result;
  }

  const serverInfo = result.body as ServerInfo;
  return serverInfo.server === localDwnServerName
    ? { serverInfo, status: 'found' }
    : { status: 'invalid' };
}

async function requireLocalDwnServerInfo(endpoint: string, fetchFn: FetchLike): Promise<ServerInfo> {
  const serverInfo = await fetchLocalDwnServerInfo(endpoint, fetchFn);
  if (serverInfo?.localNode !== true) {
    throw new Error('LocalDwnDiscovery: endpoint is not an Enbox local node.');
  }

  return serverInfo;
}

async function fetchLocalDwnStatus(
  pairing: LocalDwnPairingRecord,
  fetchFn: FetchLike,
  origin?: string,
  probeTimeoutMs: number = defaultLocalDwnProbeTimeoutMs,
): Promise<'paired' | 'revoked' | 'unavailable'> {
  const headers: Record<string, string> = { authorization: `Bearer ${pairing.token}` };
  attachOriginHeader(headers, origin);

  const result = await fetchLocalDwnJson(
    concatenateUrl(pairing.endpoint, '/local/status'),
    fetchFn,
    probeTimeoutMs,
    headers,
  );
  if (result.status === 'unavailable') {
    return 'unavailable';
  }
  if (result.status === 'invalid') {
    return 'revoked';
  }

  return result.body.localNode === true && result.body.paired === true ? 'paired' : 'revoked';
}

async function probeEndpointForPairing(
  endpoint: string,
  fetchFn: FetchLike,
  probeTimeoutMs: number = defaultLocalDwnProbeTimeoutMs,
): Promise<Extract<LocalDwnProbeResult, { status: 'found-unpaired' }> | { status: 'not-found' }> {
  const normalizedEndpoint = normalizeBaseUrl(endpoint);
  const serverInfo = await fetchLocalDwnServerInfo(normalizedEndpoint, fetchFn, probeTimeoutMs);
  if (serverInfo?.localNode !== true) {
    return { status: 'not-found' };
  }

  return {
    endpoint : normalizedEndpoint,
    serverInfo,
    status   : 'found-unpaired',
  };
}

function getFetch(fetchOption?: FetchLike): FetchLike | undefined {
  if (fetchOption !== undefined) {
    return fetchOption;
  }

  return typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : undefined;
}

function requireFetch(fetchOption?: FetchLike): FetchLike {
  const fetchFn = getFetch(fetchOption);
  if (fetchFn === undefined) {
    throw new Error('LocalDwnDiscovery: fetch is not available.');
  }

  return fetchFn;
}

function getUnsupportedReason(): LocalDwnUnsupportedReason | undefined {
  if (isBrowserLike() && globalThis.isSecureContext === false) {
    return 'insecure-context';
  }

  if (isSafari()) {
    return 'safari';
  }

  return undefined;
}

function isBrowserLike(): boolean {
  return globalThis.location !== undefined && globalThis.navigator !== undefined;
}

function isSafari(): boolean {
  const userAgent = globalThis.navigator?.userAgent;
  if (typeof userAgent !== 'string') {
    return false;
  }

  return /\bSafari\//.test(userAgent) && !/\b(Chrome|Chromium|CriOS|FxiOS|Firefox|Edg)\//.test(userAgent);
}

function pollUrlForRequest(serverInfo: ServerInfo, endpoint: string, requestId: string): string {
  const template = serverInfo.localPairing?.pollUrlTemplate;
  if (template !== undefined) {
    return template.replace('{requestId}', encodeURIComponent(requestId));
  }

  return concatenateUrl(endpoint, `/local/pair/${encodeURIComponent(requestId)}`);
}

function attachOriginHeader(headers: Record<string, string>, origin?: string): void {
  if (origin !== undefined) {
    headers.origin = origin;
  }
}

function isPairingPollResult(value: LocalDwnPairingPollResult): boolean {
  if (value === null || typeof value !== 'object' || typeof value.status !== 'string' || typeof value.origin !== 'string') {
    return false;
  }

  if (value.status === 'pending' || value.status === 'denied' || value.status === 'expired') {
    return true;
  }

  return value.status === 'approved' && (value.token === undefined || typeof value.token === 'string');
}

function isSameEndpoint(left: string, right: string): boolean {
  const normalizedLeft = normalizeComparableEndpoint(left);
  const normalizedRight = normalizeComparableEndpoint(right);

  return normalizedLeft !== undefined && normalizedRight !== undefined && normalizedLeft === normalizedRight;
}

function normalizeComparableEndpoint(value: string): string | undefined {
  try {
    return normalizeHttpEndpoint(value, { normalizeWebSocketScheme: true });
  } catch {
    return undefined;
  }
}

function isTransientHttpStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}
