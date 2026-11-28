/**
 * Relay channel transport for the connect handshake.
 *
 * The relay is an untrusted store-and-forward server (the dwn-server connect
 * routes) that only ever sees ciphertext:
 *
 * - `POST /connect/par` — the app pushes the sealed request (RFC 9126-style
 *   Pushed Authorization Request) and receives a single-use `request_uri`.
 * - `GET /connect/authorize/{requestId}.jwt` — the wallet fetches the sealed
 *   request; the pointer is single-use and expires server-side.
 * - `POST /connect/handshake` / `GET /connect/handshake/{state}` — the wallet
 *   publishes its ephemeral X25519 handshake public key (`walletEpk`) before
 *   approval so the app can derive and show the 3 SAS verification symbols.
 * - `POST /connect/callback` — the wallet posts the sealed response (or the
 *   literal `DENIED` token) keyed by the request `state`.
 * - `GET /connect/token/{state}.jwt` — the app polls for the response. The
 *   relay answers 204 No Content (an empty body) until the wallet has posted,
 *   so the poll loop never sees a 404 in its expected "not ready yet" state.
 * - `POST /connect/complete` / `GET /connect/complete/{state}` — the app
 *   signals that it opened the response successfully; the wallet polls the
 *   marker to auto-confirm its pairing screen. Observational only, and
 *   absent on older relays (both sides degrade silently).
 *
 * The single-use request encryption key travels only in the wallet URI
 * fragment (see the uri module) — never in query strings or logs.
 *
 * @module
 */

import type { Jwk } from '@enbox/crypto';
import type { ConnectRequestProfile, ConnectTransport, WalletUriHandoff } from './types.js';

import { CryptoUtils } from '@enbox/crypto';
import { concatenateUrl, sleep } from '@enbox/common';

import { assertX25519PublicJwk } from './envelope.js';
import { buildWalletConnectUri } from './uri.js';
import { CONNECT_DENIED_TOKEN } from './types.js';

/** Per-request abort budget applied to every relay HTTP call. */
export const RELAY_HTTP_TIMEOUT_MS = 30_000;

/** Default interval between completion-marker polling attempts. */
const RELAY_COMPLETE_POLL_INTERVAL_MS = 1_000;

/** Default total budget for awaiting the client's completion signal. */
const RELAY_COMPLETE_TIMEOUT_MS = 60_000;

/** Default interval between response polling attempts. */
const RELAY_DEFAULT_POLL_INTERVAL_MS = 3_000;

/** Default total budget for awaiting the wallet response. */
const RELAY_DEFAULT_TIMEOUT_MS = 300_000;

/**
 * Minimal fetch signature used by the relay transport and helpers.
 * Injectable so tests (and non-standard hosts) can supply their own.
 */
export type FetchFn = (input: string | URL, init?: RequestInit) => Promise<Response>;

/** Default {@link FetchFn}: defers to the ambient global `fetch` at call time. */
export const defaultFetch: FetchFn = (input, init): Promise<Response> => globalThis.fetch(input, init);

/** Shared internal helper: pushes a sealed request JWE to `POST /connect/par` and builds the wallet handoff URI. */
export async function pushParRequest({
  connectServerUrl,
  walletUri,
  requestJwe,
  requestKey,
  fetchFn = defaultFetch,
  signal,
}: {
  connectServerUrl: string;
  walletUri: string;
  requestJwe: string;
  requestKey: Uint8Array;
  fetchFn?: FetchFn;
  signal: AbortSignal;
}): Promise<WalletUriHandoff> {
  const parUrl = concatenateUrl(connectServerUrl, 'par');
  const response = await fetchFn(parUrl, {
    body    : JSON.stringify({ request: requestJwe }),
    method  : 'POST',
    headers : { 'Content-Type': 'application/json' },
    signal,
  });

  if (!response.ok) {
    await response.body?.cancel().catch((): void => {});
    throw new Error(`Connect: pushed authorization request failed with HTTP ${response.status}.`);
  }

  const parData: unknown = await response.json();
  const parRecord = parData !== null && typeof parData === 'object'
    ? parData as { request_uri?: unknown; expires_in?: unknown }
    : undefined;
  if (typeof parRecord?.request_uri !== 'string' || typeof parRecord?.expires_in !== 'number') {
    throw new Error('Connect: pushed authorization response is missing `request_uri` or `expires_in`.');
  }

  const handoffUri = buildWalletConnectUri({
    walletUri,
    requestUri    : parRecord.request_uri,
    encryptionKey : requestKey,
  });

  return { walletUri: handoffUri, requestUri: parRecord.request_uri, expiresIn: parRecord.expires_in };
}

/** Shared internal helper: posts the observational completion marker (`POST /connect/complete`). */
export async function postRelayComplete({
  connectServerUrl,
  state,
  fetchFn = defaultFetch,
  signal,
}: {
  connectServerUrl: string;
  state: string;
  fetchFn?: FetchFn;
  signal: AbortSignal;
}): Promise<void> {
  const completeUrl = concatenateUrl(connectServerUrl, 'complete');
  const response = await fetchFn(completeUrl, {
    body      : JSON.stringify({ state }),
    method    : 'POST',
    headers   : { 'Content-Type': 'application/json' },
    keepalive : true,
    signal,
  });

  if (!response.ok) {
    await response.body?.cancel().catch((): void => {});
    throw new Error(`Connect: completion signal failed with HTTP ${response.status}.`);
  }
}

/** Options for constructing a {@link RelayClientTransport}. */
export type RelayClientTransportOptions = {
  /**
   * Base URL of the relay's connect routes (e.g. `https://dwn.example/connect`).
   * The transport appends `par`, `token/{state}.jwt`, and `callback`.
   */
  connectServerUrl: string;

  /**
   * The wallet app URI the request pointer is attached to as fragment
   * parameters (e.g. `enbox://connect` or `https://wallet.example/connect/app`).
   */
  walletUri: string;

  /**
   * Milliseconds between relay polling attempts.
   * @default 3000
   */
  pollIntervalMs?: number;

  /**
   * Total milliseconds to poll the relay for a wallet response.
   * @default 300_000
   */
  timeoutMs?: number;

  /** Fetch implementation override; defaults to the global `fetch`. */
  fetchFn?: FetchFn;

  /** Clock override used by the polling deadline; defaults to `Date.now`. */
  now?: () => number;

  /** Sleep override used between polling attempts; defaults to `setTimeout`. */
  sleep?: (ms: number) => Promise<void>;

  /**
   * Cancels relay requests and the response polling loop. Callers that
   * supersede or dismiss a connect session should abort this signal so the
   * abandoned transport cannot continue polling in the background.
   */
  signal?: AbortSignal;

  /**
   * Invoked once, from the `awaitResponse()` poll loop, when the relay
   * reports the pushed request has been claimed (fetched) by a wallet.
   * Lets the app show live progress ("phone connected") before the
   * approval lands. Status polling only happens when this is provided;
   * relays without the status route degrade silently (the callback simply
   * never fires).
   */
  onClaimed?: () => void;
};

/**
 * App-side {@link ConnectTransport} over the relay HTTP channel.
 *
 * `requestProfile()` mints the single-use fragment key and records the
 * client-supplied `state` correlator; `deliverRequest()` pushes the sealed
 * request and returns the wallet URI handoff for QR/deep-link display;
 * `awaitResponse()` polls the handshake and token routes until the wallet
 * publishes its ephemeral `walletEpk` (for pre-approval SAS verification) and
 * later responds, the user denies, or the poll budget is exhausted.
 */
export class RelayClientTransport implements ConnectTransport {
  /** {@inheritDoc ConnectTransport.requiresHandshake} */
  public readonly requiresHandshake: boolean = true;

  private readonly _connectServerUrl: string;
  private readonly _walletUri: string;
  private readonly _pollIntervalMs: number;
  private readonly _timeoutMs: number;
  private readonly _fetch: FetchFn;
  private readonly _now: () => number;
  private readonly _sleep: (ms: number) => Promise<void>;
  private readonly _signal?: AbortSignal;

  private _requestKey?: Uint8Array;
  private _state?: string;
  private _requestUri?: string;
  private readonly _onClaimed?: () => void;

  constructor(options: RelayClientTransportOptions) {
    this._connectServerUrl = options.connectServerUrl;
    this._walletUri = options.walletUri;
    this._pollIntervalMs = options.pollIntervalMs ?? RELAY_DEFAULT_POLL_INTERVAL_MS;
    this._timeoutMs = options.timeoutMs ?? RELAY_DEFAULT_TIMEOUT_MS;
    this._fetch = options.fetchFn ?? defaultFetch;
    this._now = options.now ?? ((): number => Date.now());
    this._sleep = options.sleep ?? sleep;
    this._signal = options.signal;
    this._onClaimed = options.onClaimed;
  }

  /** {@inheritDoc ConnectTransport.requestProfile} */
  public async requestProfile(state: string): Promise<ConnectRequestProfile> {
    this._requestKey = CryptoUtils.randomBytes(32);
    this._state = state;

    return {
      encryption : { mode: 'dir', requestKey: this._requestKey },
      reply      : { mode: 'direct_post', callbackUrl: concatenateUrl(this._connectServerUrl, 'callback') },
      state,
    };
  }

  /**
   * Pushes the sealed request to the relay (`POST /connect/par`) and returns
   * the wallet URI handoff carrying the returned `request_uri` and the
   * fragment encryption key.
   */
  public async deliverRequest(jwe: string): Promise<WalletUriHandoff> {
    if (this._requestKey === undefined) {
      throw new Error('Connect: call `requestProfile()` before `deliverRequest()`.');
    }

    const handoff = await pushParRequest({
      connectServerUrl : this._connectServerUrl,
      walletUri        : this._walletUri,
      requestJwe       : jwe,
      requestKey       : this._requestKey,
      fetchFn          : this._fetch,
      signal           : this.requestSignal(),
    });
    this._requestUri = handoff.requestUri;
    return handoff;
  }

  /**
   * Polls `GET /connect/handshake/{state}` and `GET /connect/token/{state}.jwt`
   * every `pollIntervalMs` until the wallet responds, the user denies, or the
   * `timeoutMs` budget is exhausted.
   */
  public async awaitResponse(options?: {
    onHandshake?: (walletEpk: Jwk) => Promise<void> | void;
  }): Promise<string> {
    if (this._state === undefined) {
      throw new Error('Connect: call `requestProfile()` before `awaitResponse()`.');
    }

    const encodedState = encodeURIComponent(this._state);
    const poll: {
      tokenUrl: string;
      handshakeUrl: string;
      statusUrl: string | undefined;
      deadline: number;
      onHandshake?: (walletEpk: Jwk) => Promise<void> | void;
      claimed: boolean;
      handshakeDone: boolean;
    } = {
      tokenUrl      : concatenateUrl(this._connectServerUrl, `token/${encodedState}.jwt`),
      handshakeUrl  : concatenateUrl(this._connectServerUrl, `handshake/${encodedState}`),
      statusUrl     : this.resolveClaimedStatusUrl(),
      deadline      : this._now() + this._timeoutMs,
      onHandshake   : options?.onHandshake,
      claimed       : false,
      handshakeDone : false,
    };

    this._signal?.throwIfAborted();
    while (this._now() < poll.deadline) {
      this._signal?.throwIfAborted();

      const body = await this.pollResponseCycle(poll); // NOSONAR: S9382 — relay polling must run sequentially across intervals
      if (body !== undefined) {
        return body;
      }
    }

    throw new Error(`Connect: timed out after ${this._timeoutMs}ms waiting for the wallet response.`);
  }

  /** Polls the wallet's ephemeral handshake key once and invokes `onHandshake` when published. */
  private async tryHandshake(
    poll: {
      handshakeUrl: string;
      onHandshake?: (walletEpk: Jwk) => Promise<void> | void;
      handshakeDone: boolean;
    },
    handshakeDeadline?: number,
  ): Promise<void> {
    if (poll.handshakeDone || poll.onHandshake === undefined) {
      return;
    }
    const walletEpk = await this.pollHandshake(poll.handshakeUrl, handshakeDeadline);
    if (walletEpk !== undefined) {
      poll.handshakeDone = true;
      await poll.onHandshake(walletEpk);
    }
  }

  /** Runs one sequential poll cycle for handshake, token, claimed status, and backoff sleep. */
  private async pollResponseCycle(poll: {
    tokenUrl: string;
    handshakeUrl: string;
    statusUrl: string | undefined;
    deadline: number;
    onHandshake?: (walletEpk: Jwk) => Promise<void> | void;
    claimed: boolean;
    handshakeDone: boolean;
  }): Promise<string | undefined> {
    await this.tryHandshake(poll, poll.deadline);
    if (this._now() >= poll.deadline) {
      return undefined;
    }

    const body = await this.pollToken(poll.tokenUrl, poll.deadline);
    if (body !== undefined) {
      if (body !== CONNECT_DENIED_TOKEN && !poll.handshakeDone) {
        // One final check handles the race where the wallet posted handshake
        // and response back-to-back between our two polls. Do not clip this
        // recovery lookup to an already-exhausted polling deadline now that
        // the single-use response token has been consumed.
        await this.tryHandshake(poll);
      }
      return body;
    }

    if (this._now() >= poll.deadline) {
      return undefined;
    }

    if (poll.statusUrl !== undefined && !poll.claimed && !poll.handshakeDone) {
      await this.pollClaimedStatus(poll.statusUrl, (): void => { poll.claimed = true; }, poll.deadline);
    }

    const remainingMs = poll.deadline - this._now();
    if (remainingMs > 0) {
      await this.sleepUntilNextPoll(Math.min(this._pollIntervalMs, remainingMs));
    }
    return undefined;
  }

  /** Executes one abort-aware poll fetch, returning `undefined` on transient network errors. */
  private async fetchPoll(url: string, deadline?: number): Promise<Response | undefined> {
    try {
      return await this._fetch(url, { signal: this.requestSignal(deadline) });
    } catch (error) {
      if (this._signal?.aborted) {
        throw error;
      }
      return undefined;
    }
  }

  /**
   * Polls `handshakeUrl` once for the wallet's ephemeral X25519 handshake
   * public key (`walletEpk`). Returns the validated public JWK when published,
   * or `undefined` while not ready yet.
   */
  private async pollHandshake(handshakeUrl: string, deadline?: number): Promise<Jwk | undefined> {
    const response = await this.fetchPoll(handshakeUrl, deadline);
    if (response === undefined) {
      return undefined;
    }

    if (response.status === 404) {
      await response.body?.cancel().catch((): void => {});
      throw new Error('Connect: relay server does not support the pre-approval SAS handshake route.');
    }

    if (response.ok) {
      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        return undefined;
      }
      if (payload !== null && typeof payload === 'object') {
        const record = payload as { ready?: unknown; walletEpk?: unknown };
        if (record.ready === true && record.walletEpk !== undefined) {
          assertX25519PublicJwk(record.walletEpk);
          return record.walletEpk;
        }
      }
    } else {
      await response.body?.cancel().catch((): void => {});
    }

    return undefined;
  }

  /**
   * Resolves the relay's claimed-status URL from the `request_uri` captured by
   * `deliverRequest()`, if status observation was requested via `onClaimed`.
   * Claimed observation is best-effort and only runs when the app asked for
   * it. The request ID rides in the `request_uri` returned by the PAR.
   */
  private resolveClaimedStatusUrl(): string | undefined {
    const requestId = this._onClaimed !== undefined && this._requestUri !== undefined
      ? /\/connect\/authorize\/([^/]+)\.jwt$/.exec(this._requestUri)?.[1]
      : undefined;

    return requestId !== undefined
      ? concatenateUrl(this._connectServerUrl, `status/${requestId}`)
      : undefined;
  }

  /**
   * Polls `tokenUrl` once and returns the response body when the wallet has
   * answered, or `undefined` when the relay reports "not ready yet".
   *
   * The relay serves the sealed response (or the literal DENIED token) as a
   * non-empty body once the wallet has answered. Until then it reports "not
   * ready" — 204 No Content on current relays, 404 on older ones — and both
   * are steady poll states, never a failure. Only a non-empty 2xx body ends
   * the wait; an empty 2xx (204) falls through to the next poll.
   */
  private async pollToken(tokenUrl: string, deadline: number): Promise<string | undefined> {
    const response = await this.fetchPoll(tokenUrl, deadline);
    if (response === undefined) {
      return undefined;
    }

    if (response.ok) {
      const body = await response.text();
      if (body.length > 0) {
        return body;
      }
    } else {
      // Release the unread body so keep-alive sockets are not pinned across polls.
      await response.body?.cancel().catch((): void => {});
    }

    return undefined;
  }

  /**
   * Polls `statusUrl` once for the claimed marker and invokes `markClaimed`
   * (before the `onClaimed` callback, matching the caller's "notify once"
   * semantics even if that callback throws) when the relay reports the
   * request has been claimed. Older relays without the status route (or
   * transient failures) degrade silently — progress display is optional.
   */
  private async pollClaimedStatus(statusUrl: string, markClaimed: () => void, deadline: number): Promise<void> {
    try {
      const statusResponse = await this.fetchPoll(statusUrl, deadline);
      if (statusResponse === undefined) {
        return;
      }
      if (statusResponse.ok) {
        const status = await statusResponse.json() as { claimed?: unknown };
        if (status.claimed === true) {
          markClaimed();
          this._onClaimed?.();
        }
      } else {
        await statusResponse.body?.cancel().catch((): void => {});
      }
    } catch (error) {
      if (this._signal?.aborted) {
        throw error;
      }
      // Older relays without the status route (or transient failures)
      // degrade silently — progress display is optional.
    }
  }

  /**
   * {@inheritDoc ConnectTransport.confirmComplete}
   *
   * Posts the completion marker (`POST /connect/complete`) keyed by this
   * handshake's `state`. `keepalive` keeps the beacon deliverable even when
   * the app navigates away right after connecting. Throws on relays without
   * the route — callers treat the signal as best-effort and swallow.
   */
  public async confirmComplete(): Promise<void> {
    if (this._state === undefined) {
      throw new Error('Connect: call `requestProfile()` before `confirmComplete()`.');
    }

    await postRelayComplete({
      connectServerUrl : this._connectServerUrl,
      state            : this._state,
      fetchFn          : this._fetch,
      signal           : AbortSignal.timeout(RELAY_HTTP_TIMEOUT_MS),
    });
  }

  /** Combines the caller's session cancellation with the per-request timeout. */
  private requestSignal(deadline?: number): AbortSignal {
    const timeoutMs = deadline === undefined
      ? RELAY_HTTP_TIMEOUT_MS
      : Math.max(1, Math.min(RELAY_HTTP_TIMEOUT_MS, deadline - this._now()));
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    return this._signal === undefined
      ? timeoutSignal
      : AbortSignal.any([this._signal, timeoutSignal]);
  }

  /** Sleeps between polls while remaining immediately responsive to cancellation. */
  private async sleepUntilNextPoll(delayMs = this._pollIntervalMs): Promise<void> {
    if (this._signal === undefined) {
      await this._sleep(delayMs);
      return;
    }

    this._signal.throwIfAborted();
    const signal = this._signal;

    await new Promise<void>((resolve, reject): void => {
      const onAbort = (): void => {
        signal.removeEventListener('abort', onAbort);
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) {
        onAbort();
        return;
      }

      void this._sleep(delayMs).then(
        (): void => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        },
        (error: unknown): void => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    });
  }
}

/**
 * Wallet-side helper: fetches the sealed request JWE from the relay
 * `request_uri` carried by the wallet connect URI fragment. The pointer is
 * single-use — the relay deletes the request on first retrieval — so a
 * non-OK status means the pointer was already consumed or has expired.
 *
 * @param params - The fetch parameters.
 * @param params.requestUri - The relay `request_uri` from the wallet URI fragment.
 * @param params.fetchFn - Fetch implementation override.
 * @param params.timeoutMs - Per-request abort budget; defaults to 30 s.
 * @returns A promise resolving to the sealed request as a Compact JWE string.
 */
export async function fetchRelayRequest({ requestUri, fetchFn, timeoutMs }: {
  requestUri: string;
  fetchFn?: FetchFn;
  timeoutMs?: number;
}): Promise<string> {
  const doFetch = fetchFn ?? defaultFetch;
  const response = await doFetch(requestUri, { signal: AbortSignal.timeout(timeoutMs ?? RELAY_HTTP_TIMEOUT_MS) });

  if (!response.ok) {
    throw new Error(`Connect: failed to fetch the pushed request (HTTP ${response.status}); request pointers are single-use and expire.`);
  }

  return await response.text();
}

/**
 * Wallet-side helper: publishes the wallet's ephemeral X25519 handshake public
 * key (`walletEpk`) to the relay (`POST /connect/handshake`) keyed by `state`
 * so the requesting app can derive and display the pre-approval SAS
 * verification symbols.
 */
export async function postRelayHandshake({ callbackUrl, state, walletEpk, fetchFn, timeoutMs }: {
  callbackUrl: string;
  state: string;
  walletEpk: Jwk;
  fetchFn?: FetchFn;
  timeoutMs?: number;
}): Promise<void> {
  assertX25519PublicJwk(walletEpk);
  const doFetch = fetchFn ?? defaultFetch;
  const handshakeUrl = new URL('handshake', callbackUrl).toString();

  const response = await doFetch(handshakeUrl, {
    body    : JSON.stringify({ state, walletEpk }),
    method  : 'POST',
    headers : { 'Content-Type': 'application/json' },
    signal  : AbortSignal.timeout(timeoutMs ?? RELAY_HTTP_TIMEOUT_MS),
  });

  if (!response.ok) {
    await response.body?.cancel().catch((): void => {});
    throw new Error(`Connect: handshake POST failed with HTTP ${response.status}.`);
  }
}

/**
 * Wallet-side helper: posts the sealed response JWE — or the literal
 * `DENIED` token — to the request's `callbackUrl` (`POST /connect/callback`)
 * as an `application/x-www-form-urlencoded` body with `id_token` and `state`
 * fields, matching the frozen dwn-server route contract.
 *
 * @param params - The post parameters.
 * @param params.callbackUrl - The `callbackUrl` from the request's reply descriptor.
 * @param params.state - The request `state` correlator.
 * @param params.idToken - The sealed response JWE, or the `DENIED` token.
 * @param params.fetchFn - Fetch implementation override.
 * @param params.timeoutMs - Per-request abort budget; defaults to 30 s.
 */
export async function postRelayResponse({ callbackUrl, state, idToken, fetchFn, timeoutMs }: {
  callbackUrl: string;
  state: string;
  idToken: string;
  fetchFn?: FetchFn;
  timeoutMs?: number;
}): Promise<void> {
  const doFetch = fetchFn ?? defaultFetch;
  const body = new URLSearchParams({ id_token: idToken, state }).toString();

  const response = await doFetch(callbackUrl, {
    body,
    method  : 'POST',
    headers : { 'Content-Type': 'application/x-www-form-urlencoded' },
    signal  : AbortSignal.timeout(timeoutMs ?? RELAY_HTTP_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`Connect: callback POST failed with HTTP ${response.status}.`);
  }
}

/**
 * Wallet-side helper: polls the relay's completion marker
 * (`GET /connect/complete/{state}`) after the response has been posted, so
 * the wallet UI can flip its pairing screen to a confirmed "connected" state
 * the moment the app opens the response — instead of asking the user to
 * dismiss the screen blind.
 *
 * The completion URL is derived from the same `callbackUrl` the response was
 * posted to. Resolves `true` when the relay reports completion within
 * `timeoutMs`, and `false` on budget exhaustion or on relays that predate
 * the completion route (a 404 short-circuits the poll) — keep a manual
 * dismiss affordance for the `false` case.
 *
 * @param params - The poll parameters.
 * @param params.callbackUrl - The `callbackUrl` from the request's reply descriptor.
 * @param params.state - The request `state` correlator.
 * @param params.timeoutMs - Total poll budget; defaults to 60 s.
 * @param params.pollIntervalMs - Interval between polls; defaults to 1 s.
 * @param params.fetchFn - Fetch implementation override.
 * @param params.sleep - Sleep override used between polling attempts.
 * @param params.now - Clock override used by the polling deadline.
 * @returns Whether the app signalled completion within the budget.
 */
export async function pollRelayComplete({ callbackUrl, state, timeoutMs, pollIntervalMs, fetchFn, sleep: sleepFn, now }: {
  callbackUrl: string;
  state: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  fetchFn?: FetchFn;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): Promise<boolean> {
  const doFetch = fetchFn ?? defaultFetch;
  const doSleep = sleepFn ?? sleep;
  const doNow = now ?? ((): number => Date.now());

  // Relative URL resolution replaces the callback's last path segment, so
  // `.../connect/callback` becomes `.../connect/complete/{state}`.
  const completeUrl = new URL(`complete/${encodeURIComponent(state)}`, callbackUrl).toString();
  const deadline = doNow() + (timeoutMs ?? RELAY_COMPLETE_TIMEOUT_MS);

  while (doNow() < deadline) {
    try {
      const response = await doFetch(completeUrl, { signal: AbortSignal.timeout(RELAY_HTTP_TIMEOUT_MS) });
      if (response.ok) {
        const status = await response.json() as { completed?: unknown };
        if (status.completed === true) {
          return true;
        }
      } else {
        await response.body?.cancel().catch((): void => {});
        if (response.status === 404) {
          // The route always answers 200 when it exists — a 404 means this
          // relay predates the completion marker; polling cannot succeed.
          return false;
        }
      }
    } catch {
      // Transient failures degrade to the manual dismiss affordance.
    }
    await doSleep(pollIntervalMs ?? RELAY_COMPLETE_POLL_INTERVAL_MS);
  }

  return false;
}
