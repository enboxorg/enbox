import type { ServerInfo } from './server-info-types.js';
import type { ProofOfWorkChallengeModel, RegistrationData, RegistrationRequest, TokenExchangeResponse } from './registration-types.js';

import { sha256 } from '@noble/hashes/sha2.js';
import { concatenateUrl, Convert, sleep } from '@enbox/common';

import { parseDwnRegistrationCapabilities } from './registration-capabilities.js';

/** Check abort and elapsed wall time every 256 synchronous hashes (~0.4ms). */
const POW_YIELD_CHECK_MASK = 0xff;

/** Yield to the event loop roughly once per animation frame (~60fps) to avoid browser 4ms timer clamping overhead. */
const POW_YIELD_INTERVAL_MS = 16;

const MAX_UINT256 = BigInt(`0x${'f'.repeat(64)}`);
const HEX_NONCE_PATTERN = /^[0-9A-F]{64}$/;

/** Parses a hex difficulty ceiling into a 32-byte big-endian unsigned target for allocation-free comparison. */
function parseTargetHashBytes(maximumAllowedHashValue: string): Uint8Array {
  const value = BigInt(`0x${maximumAllowedHashValue}`);
  const clamped = value > MAX_UINT256 ? MAX_UINT256 : value;
  return Convert.hex(clamped.toString(16).padStart(64, '0')).toUint8Array();
}

/** Returns `true` when big-endian 32-byte `digest` is less than or equal to `target`. */
function isHashAtMostTarget(digest: Uint8Array, target: Uint8Array): boolean {
  for (let i = 0; i < 32; i++) {
    const d = digest[i];
    const t = target[i];
    if (d !== t) {
      return d < t;
    }
  }
  return true;
}

/** Increments a 64-byte uppercase ASCII hex counter in-place with wraparound on 256-bit overflow. */
function incrementHexNonceInPlace(buffer: Uint8Array, offset: number): void {
  for (let i = offset + 63; i >= offset; i--) {
    const code = buffer[i];
    if (code === 57) { // '9' -> 'A'
      buffer[i] = 65;
      return;
    }
    if (code === 70) { // 'F' -> '0' with carry
      buffer[i] = 48;
      continue;
    }
    buffer[i] = code + 1;
    return;
  }
}

/** Options for {@link DwnRegistrar.registerTenant}. */
export type RegisterTenantOptions = {
  /** Stop pending HTTP requests and proof-of-work computation when aborted. */
  signal?: AbortSignal;
  /**
   * Optional `/info` document for the target DWN. Used to determine whether
   * `'terms-of-service'` is required when `requireTermsOfService` is not set.
   */
  serverInfo?: ServerInfo;
  /**
   * Explicit SHA-256 hex hash of the terms-of-service text already accepted by
   * the user. When provided, binds registration to this hash without fetching
   * `/registration/terms-of-service`.
   */
  termsOfServiceHash?: string;
  /**
   * Whether the server requires terms-of-service acceptance.
   * When `false`, skips fetching `/registration/terms-of-service` and omits
   * `termsOfServiceHash` from `RegistrationData`.
   * When omitted, derived from `serverInfo` if provided, otherwise defaults to
   * `true` for backwards compatibility.
   */
  requireTermsOfService?: boolean;
};

/**
 * A client for registering tenants with a DWN.
 */
export class DwnRegistrar {
  /**
   * Registers a new tenant with the given DWN using proof-of-work.
   * NOTE: Assumes the user has already accepted any required terms of service.
   * NOTE: Currently the DWN Server from `dwn-server` does not require user signature.
   * Cancellation stops pending HTTP requests and prevents later registration stages.
   */
  public static async registerTenant(
    dwnEndpoint: string,
    did: string,
    options: RegisterTenantOptions = {},
  ): Promise<void> {
    const { signal, serverInfo, termsOfServiceHash, requireTermsOfService } = options;
    signal?.throwIfAborted();

    if (termsOfServiceHash?.trim().length === 0) {
      throw new TypeError('termsOfServiceHash must be a non-empty string when provided.');
    }

    const capabilities = serverInfo === undefined
      ? undefined
      : parseDwnRegistrationCapabilities(serverInfo);
    const shouldRequireTermsOfService = requireTermsOfService
      ?? capabilities?.requiresTermsOfService
      ?? true;

    const requestSignal = (): AbortSignal => {
      signal?.throwIfAborted();
      const timeout = AbortSignal.timeout(30_000);
      return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
    };

    const registrationEndpoint = concatenateUrl(dwnEndpoint, 'registration');
    const termsOfUseEndpoint = concatenateUrl(registrationEndpoint, 'terms-of-service');
    const proofOfWorkEndpoint = concatenateUrl(registrationEndpoint, 'proof-of-work');

    let termsOfServiceFetched: string | undefined;
    if (shouldRequireTermsOfService && termsOfServiceHash === undefined) {
      const termsOfServiceGetResponse = await DwnRegistrar.fetchOk(
        termsOfUseEndpoint,
        { method: 'GET', signal: requestSignal() },
        'Failed fetching terms-of-service',
        signal,
      );
      termsOfServiceFetched = await termsOfServiceGetResponse.text();
      signal?.throwIfAborted();
    }

    // fetch the proof-of-work challenge
    const proofOfWorkChallengeGetResponse = await DwnRegistrar.fetchOk(
      proofOfWorkEndpoint,
      { method: 'GET', signal: requestSignal() },
      'Failed fetching proof-of-work challenge',
      signal,
    );
    const { challengeNonce, maximumAllowedHashValue }: ProofOfWorkChallengeModel =
      await proofOfWorkChallengeGetResponse.json();
    signal?.throwIfAborted();

    // create registration data based on the DID and optional terms-of-service hash
    let resolvedTermsOfServiceHash: string | undefined;
    if (shouldRequireTermsOfService) {
      resolvedTermsOfServiceHash = termsOfServiceHash ?? await DwnRegistrar.hashAsHexString(termsOfServiceFetched!);
      signal?.throwIfAborted();
    }

    const registrationData: RegistrationData = resolvedTermsOfServiceHash === undefined
      ? { did }
      : { did, termsOfServiceHash: resolvedTermsOfServiceHash };

    // compute the proof-of-work response nonce based on the proof-of-work challenge and the registration data.
    const responseNonce = await DwnRegistrar.findQualifiedResponseNonce({
      challengeNonce,
      maximumAllowedHashValue,
      requestData: JSON.stringify(registrationData),
      signal,
    });
    signal?.throwIfAborted();

    // send the registration request to the server
    const registrationRequest: RegistrationRequest = {
      registrationData,
      proofOfWork: {
        challengeNonce,
        responseNonce,
      },
    };

    await DwnRegistrar.fetchOk(
      registrationEndpoint,
      {
        method  : 'POST',
        headers : { 'Content-Type': 'application/json' },
        body    : JSON.stringify(registrationRequest),
        signal  : requestSignal(),
      },
      'Registration failed',
      signal,
    );
  }

  private static async fetchOk(
    url: string,
    init: RequestInit,
    errorPrefix: string,
    signal?: AbortSignal,
  ): Promise<Response> {
    const response = await fetch(url, init);
    signal?.throwIfAborted();

    if (response.status !== 200) {
      const errorText = await response.text();
      signal?.throwIfAborted();
      throw new Error(`${errorPrefix}: ${response.status} ${response.statusText}: ${errorText}`);
    }

    return response;
  }

  /**
   * Computes the SHA-256 hash of the given array of strings.
   */
  public static async hashAsHexString(input: string): Promise<string> {
    const data = Convert.string(input).toUint8Array();
    const hashAsBytes = new Uint8Array(await crypto.subtle.digest('SHA-256', data as BufferSource));
    const hashAsHex = Convert.uint8Array(hashAsBytes).toHex();
    return hashAsHex;
  }

  /**
   * Finds a response nonce that qualifies the difficulty requirement for the given proof-of-work challenge and request data.
   */
  public static async findQualifiedResponseNonce(input: {
    maximumAllowedHashValue: string;
    challengeNonce: string;
    requestData: string;
    /** Stop computation when the registration's owning operation ends. */
    signal?: AbortSignal;
  }): Promise<string> {
    input.signal?.throwIfAborted();

    const { maximumAllowedHashValue, challengeNonce, requestData, signal } = input;
    const targetBytes = parseTargetHashBytes(maximumAllowedHashValue);

    const challengeBytes = Convert.string(challengeNonce).toUint8Array();
    const requestDataBytes = Convert.string(requestData).toUint8Array();
    const nonceOffset = challengeBytes.length;
    const buffer = new Uint8Array(nonceOffset + 64 + requestDataBytes.length);
    buffer.set(challengeBytes, 0);
    buffer.set(requestDataBytes, nonceOffset + 64);

    // Seed the 256-bit counter from 32 random bytes so successive solves do not
    // collide within the server's 1-minute response-nonce replay window.
    const initialNonce = (await this.generateNonce()).toUpperCase();
    signal?.throwIfAborted();
    if (!HEX_NONCE_PATTERN.test(initialNonce)) {
      throw new Error(`Invalid proof-of-work nonce: expected 64 hex characters, got length ${initialNonce.length}.`);
    }
    for (let i = 0; i < 64; i++) {
      buffer[nonceOffset + i] = initialNonce.codePointAt(i)!;
    }

    const digest = new Uint8Array(32);
    let iterations = 0;
    let sliceStart = performance.now();
    for (;;) {
      sha256.create().update(buffer).digestInto(digest);
      if (isHashAtMostTarget(digest, targetBytes)) {
        return Convert.uint8Array(buffer.subarray(nonceOffset, nonceOffset + 64)).toString();
      }

      incrementHexNonceInPlace(buffer, nonceOffset);
      iterations++;
      // Yield by elapsed wall time (~16ms) rather than a fixed small iteration count
      // so browsers' 4ms timer clamping does not dominate solve time, while keeping
      // UI input and AbortSignal cancellation responsive.
      if ((iterations & POW_YIELD_CHECK_MASK) === 0) {
        signal?.throwIfAborted();
        if (performance.now() - sliceStart >= POW_YIELD_INTERVAL_MS) {
          await sleep(0, signal);
          signal?.throwIfAborted();
          sliceStart = performance.now();
        }
      }
    }
  }

  /**
   * Generates 32 random bytes expressed as a HEX string.
   */
  public static async generateNonce(): Promise<string> {
    const randomBytes = crypto.getRandomValues(new Uint8Array(32));
    const hexString = Convert.uint8Array(randomBytes).toHex().toUpperCase();
    return hexString;
  }

  /**
   * Exchange an authorization code (from the provider's auth redirect) for a registration token.
   * The wallet calls this after the user completes the provider's auth flow.
   *
   * @param tokenUrl - The provider's token endpoint URL (from ServerInfo.providerAuth.tokenUrl)
   * @param code - The authorization code from the provider redirect
   * @param redirectUri - The redirect URI used in the authorize request (must match exactly)
   * @returns Token exchange response containing the registration token and optional refresh token
   */
  public static async exchangeAuthCode(
    tokenUrl: string,
    code: string,
    redirectUri: string,
  ): Promise<TokenExchangeResponse> {
    const response = await DwnRegistrar.postJson(tokenUrl, {
      grantType: 'authorization_code',
      code,
      redirectUri,
    }, 'Token exchange failed');

    return response.json() as Promise<TokenExchangeResponse>;
  }

  /**
   * Refresh an expired registration token using a refresh token.
   *
   * @param refreshUrl - The provider's refresh endpoint URL (from ServerInfo.providerAuth.refreshUrl)
   * @param refreshToken - The refresh token from a previous token exchange
   * @returns New token exchange response with fresh registration token
   */
  public static async refreshRegistrationToken(
    refreshUrl: string,
    refreshToken: string,
  ): Promise<TokenExchangeResponse> {
    const response = await DwnRegistrar.postJson(refreshUrl, {
      grantType: 'refresh_token',
      refreshToken,
    }, 'Token refresh failed');

    return response.json() as Promise<TokenExchangeResponse>;
  }

  /**
   * Register a DID as a tenant on a DWN server using a provider auth registration token.
   * This is the paid-tier alternative to the PoW-based {@link registerTenant}.
   *
   * @param dwnEndpoint - The DWN server base URL
   * @param did - The DID to register as a tenant
   * @param registrationToken - The opaque registration token from the provider
   * @param termsOfServiceHash - Optional ToS hash if the server requires it alongside provider auth
   */
  public static async registerTenantWithToken(
    dwnEndpoint: string,
    did: string,
    registrationToken: string,
    termsOfServiceHash?: string,
  ): Promise<void> {
    const registrationEndpoint = concatenateUrl(dwnEndpoint, 'registration');

    const registrationRequest: RegistrationRequest = {
      providerAuth     : { registrationToken },
      registrationData : {
        did,
        termsOfServiceHash,
      },
    };

    await DwnRegistrar.postJson(registrationEndpoint, registrationRequest, 'Provider auth registration failed');
  }

  private static async postJson(
    url: string,
    body: unknown,
    errorLabel: string,
  ): Promise<Response> {
    const response = await fetch(url, {
      method  : 'POST',
      headers : { 'Content-Type': 'application/json' },
      body    : JSON.stringify(body),
      signal  : AbortSignal.timeout(30_000),
    });

    if (response.status !== 200) {
      const errorText = await response.text();
      throw new Error(`DwnRegistrar: ${errorLabel} (${response.status}): ${errorText}`);
    }

    return response;
  }
}
