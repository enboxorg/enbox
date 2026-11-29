/**
 * App-side connect orchestration.
 *
 * `ConnectClient` drives one handshake end-to-end over any
 * {@link ConnectTransport}: it mints the ephemeral client DID and a fresh
 * X25519 response key, builds and seals the request with the transport's
 * channel profile, delivers it, awaits the wallet's ciphertext, and opens the
 * response with the mandatory value checks before mapping it to a
 * {@link ConnectResult} for the auth completion seam.
 *
 * @module
 */

import type { ConnectAuthenticationResolver } from './owner-authentication.js';
import type { ConnectVerificationSymbol } from './sas.js';
import type { Jwk } from '@enbox/crypto';
import type { PortableDid } from '@enbox/dids';
import type {
  ConnectAuthenticationParams,
  ConnectAuthenticationResponse,
  ConnectAuthenticationResult,
  ConnectClientMetadata,
  ConnectPermissionRequest,
  ConnectRequest,
  ConnectRequestEncryption,
  ConnectRequestType,
  ConnectResponse,
  ConnectResult,
  ConnectTransport,
  ReplyDescriptor,
  VerifiedConnectAuthentication,
  WalletUriHandoff,
} from './types.js';

import { Convert } from '@enbox/common';
import { DidJwk } from '@enbox/dids';
import { CryptoUtils, X25519 } from '@enbox/crypto';

import { CONNECT_DENIED_TOKEN } from './types.js';
import { deriveConnectVerificationSymbols } from './sas.js';
import { assertConnectRequest, assertX25519PublicJwk, openAuthenticationResponse, openResponse, sealRequest } from './envelope.js';
import { ConnectAuthenticationError, verifyOwnerAuthenticationProof } from './owner-authentication.js';

/** DID methods a connect client accepts for the connected identity by default. */
const DEFAULT_SUPPORTED_DID_METHODS = ['did:dht', 'did:jwk'];

/**
 * Returns a fresh random token: 16 random bytes, base64url-encoded.
 *
 * Used for the protocol-level correlators the client owns (`nonce`, `state`);
 * consumers can reuse it for other opaque identifiers (e.g. session IDs).
 */
export function randomToken(): string {
  return Convert.uint8Array(CryptoUtils.randomBytes(16)).toBase64Url();
}

/** Options for constructing a {@link ConnectClient}. */
export type ConnectClientOptions = {
  /** The channel transport that carries the sealed envelopes. */
  transport: ConnectTransport;

  /**
   * Called when the transport hands back a wallet URI (QR/deep-link
   * channels). The app should render it as a QR code or use it as a deep
   * link. Required when the transport produces a handoff.
   */
  onWalletUriReady?: (handoff: WalletUriHandoff) => Promise<void> | void;

  /**
   * Called on relay channels once the wallet publishes its ephemeral handshake
   * key and the 3 pre-approval SAS verification symbols are derived. The app
   * should display these symbols so the user can tap the matching 3 tiles in
   * their wallet before approving.
   */
  onVerificationReady?: (symbols: readonly ConnectVerificationSymbol[]) => Promise<void> | void;
  /** Service-controlled DID resolver for owner proofs; omitted uses uncached did:dht/did:jwk resolution. */
  authenticationResolver?: ConnectAuthenticationResolver;
  /**
   * Register this public request with the service's durable transaction before
   * delivery. The callback receives a separate clone, never private keys.
   * Rejecting aborts delivery; verified proof facts do not replace this binding.
   */
  onAuthenticationRequest?: (request: Readonly<ConnectRequest>) => Promise<void> | void;
};

/** Parameters for a single {@link ConnectClient.connect} handshake. */
export type ConnectClientConnectParams = {
  /** The user-friendly name of the app, displayed in the wallet consent UI. */
  appName: string;

  /** Optional icon URL for the app, displayed in the wallet consent UI. */
  appIcon?: string;

  /** Stable application identifier hint available to the wallet during approval. */
  applicationId?: string;

  /** Optional client/environment metadata for wallet session display. */
  clientMetadata?: ConnectClientMetadata;
  /** Require and verify an owner proof alongside the requested delegation. */
  authentication?: ConnectAuthenticationParams;

  /** DWN modules and permission scopes being requested. */
  permissionRequests: ConnectPermissionRequest[];

  /**
   * Advisory preferred session TTL in seconds. The provider-approved lifetime
   * is authoritative and may be shorter or longer, subject to provider policy.
   */
  requestedSessionTtlSeconds?: number;

  /**
   * Existing local delegate DID to request grants for. Keeps delegate signing
   * keys in the requesting process: its URI is sent as the request's
   * `delegateDid` and the wallet grants to it instead of minting and
   * returning a new delegate. Must include private keys.
   */
  delegatePortableDid?: PortableDid;

  /**
   * User-facing request purpose. Absent means a normal connect; `refresh`
   * tells the wallet to render a re-grant screen for `delegatePortableDid`.
   */
  requestType?: Exclude<ConnectRequestType, 'authenticate'>;

  /** Wallet profile DID that a refresh must renew. */
  expectedProviderDid?: string;

  /**
   * Supported DID methods for the connected identity.
   * @default ['did:dht', 'did:jwk']
   */
  supportedDidMethods?: string[];
};

/** Authentication-only callers cannot request a data delegate, grant, or grant lifetime. */
export type ConnectClientAuthenticateParams = Omit<ConnectClientConnectParams,
  'permissionRequests' | 'delegatePortableDid' | 'requestedSessionTtlSeconds' | 'requestType' | 'authentication'> & {
  authentication: ConnectAuthenticationParams;
};

/**
 * Drives the app side of the connect handshake over a channel transport.
 *
 * @example
 * ```ts
 * const client = new ConnectClient({
 *   transport           : new RelayClientTransport({ connectServerUrl, walletUri }),
 *   onWalletUriReady    : (handoff) => renderQrCode(handoff.walletUri),
 *   onVerificationReady : (symbols) => showVerificationSymbols(symbols),
 * });
 *
 * const result = await client.connect({ appName: 'My App', permissionRequests });
 * if (result === undefined) {
 *   // The user denied the request in the wallet.
 * }
 * ```
 */
export class ConnectClient {
  private readonly _transport: ConnectTransport;
  private readonly _onWalletUriReady?: (handoff: WalletUriHandoff) => Promise<void> | void;
  private readonly _onVerificationReady?: (symbols: readonly ConnectVerificationSymbol[]) => Promise<void> | void;
  private readonly _authenticationResolver?: ConnectAuthenticationResolver;
  private readonly _onAuthenticationRequest?: (request: Readonly<ConnectRequest>) => Promise<void> | void;

  constructor(options: ConnectClientOptions) {
    if (options.transport.requiresHandshake === true && options.onVerificationReady === undefined) {
      throw new Error('Connect: relay transport requires an `onVerificationReady` callback.');
    }
    this._transport = options.transport;
    this._onWalletUriReady = options.onWalletUriReady;
    this._onVerificationReady = options.onVerificationReady;
    this._authenticationResolver = options.authenticationResolver;
    this._onAuthenticationRequest = options.onAuthenticationRequest;
  }

  /**
   * Executes one connect handshake: build + sign + seal the request, deliver
   * it, await the wallet's ciphertext, open and value-check the response, and
   * map it to a {@link ConnectResult}.
   * Parameter values are snapshotted at entry; a pre-supplied delegate is
   * returned as an independent copy of those approved credentials.
   *
   * @param params - The handshake parameters.
   * @returns The delegated credentials, or `undefined` when the user denied
   *          the request in the wallet.
   */
  public async connect(input: ConnectClientConnectParams): Promise<ConnectResult | undefined> {
    const params = structuredClone(input);
    if ((params.requestType as ConnectRequestType | undefined) === 'authenticate') {
      throw new Error('Connect: use authenticate() for an authentication-only request.');
    }
    const exchanged = await this._exchange(params, false);
    if (exchanged === undefined) { return undefined; }
    const { response, authentication } = exchanged;
    if ('responseType' in response) { throw new ConnectAuthenticationError('invalid-proof'); }
    const delegatePortableDid = resolveDelegatePortableDid({ localDelegatePortableDid: params.delegatePortableDid, response });
    void this._transport.confirmComplete?.().catch((): undefined => undefined);
    return {
      delegatePortableDid,
      delegateGrants     : response.delegateGrants,
      connectedDid       : response.providerDid,
      sessionRevocations : response.sessionRevocations,
      ...(authentication === undefined ? {} : { authentication }),
    };
  }

  /** Authenticate an owner without receiving or creating data-delegate credentials. */
  public async authenticate(input: ConnectClientAuthenticateParams): Promise<ConnectAuthenticationResult | undefined> {
    const params = structuredClone(input);
    if (['permissionRequests', 'delegatePortableDid', 'requestedSessionTtlSeconds', 'requestType'].some(key => Object.hasOwn(params, key))) {
      throw new ConnectAuthenticationError('invalid-request');
    }
    const exchanged = await this._exchange({ ...params, requestType: 'authenticate', permissionRequests: [] }, true);
    if (exchanged === undefined) { return undefined; }
    if (!('responseType' in exchanged.response) || exchanged.authentication === undefined) {
      throw new ConnectAuthenticationError('invalid-proof');
    }
    void this._transport.confirmComplete?.().catch((): undefined => undefined);
    return { connectedDid: exchanged.response.providerDid, authentication: exchanged.authentication };
  }

  private async _exchange(
    params: Omit<ConnectClientConnectParams, 'requestType'> & { requestType?: ConnectRequestType },
    authenticationOnly: boolean,
  ): Promise<{
    response: ConnectResponse | ConnectAuthenticationResponse;
    authentication?: VerifiedConnectAuthentication;
  } | undefined> {
    if (params.requestType === 'refresh' && params.delegatePortableDid === undefined) {
      throw new Error('Connect: refresh requests require an existing `delegatePortableDid`.');
    }

    const prepared = await createAndSealConnectRequest({
      params         : { ...params, delegateDid: params.delegatePortableDid?.uri },
      resolveProfile : (state): Promise<{ encryption: ConnectRequestEncryption; reply: ReplyDescriptor }> =>
        this._transport.requestProfile(state),
      onAuthenticationRequest: this._onAuthenticationRequest,
    });
    const { clientDid, responsePrivateKey, responsePublicKey, nonce, state, request, requestJwe } = prepared;

    const handoff = await this._transport.deliverRequest(requestJwe);
    if (handoff !== undefined) {
      if (this._onWalletUriReady === undefined) {
        throw new Error('Connect: transport produced a wallet URI but no `onWalletUriReady` callback was provided.');
      }
      await this._onWalletUriReady(handoff);
    }

    const handshake = this._transport.requiresHandshake === true
      ? this._createHandshakeVerifier({ responsePrivateKey, responsePublicKey, requestJwe, state, nonce })
      : undefined;
    const responseCiphertext = await this._transport.awaitResponse(
      handshake === undefined ? undefined : { onHandshake: handshake.onHandshake },
    );
    if (responseCiphertext === CONNECT_DENIED_TOKEN) {
      return undefined;
    }

    const verifiedWalletEpk = handshake?.getVerifiedWalletEpk();
    if (handshake !== undefined && verifiedWalletEpk === undefined) {
      throw new Error('Connect: relay response arrived without a verified wallet handshake.');
    }

    const response = await (authenticationOnly ? openAuthenticationResponse : openResponse)({
      jwe                 : responseCiphertext,
      recipientPrivateKey : responsePrivateKey,
      expected            : {
        clientDid,
        nonce,
        state,
        providerDid  : params.expectedProviderDid,
        handshakeKey : verifiedWalletEpk,
      },
    });

    const authentication = await verifyResponseAuthentication({
      request,
      authenticationProof    : response.authenticationProof,
      providerDid            : response.providerDid,
      authenticationResolver : this._authenticationResolver,
    });
    return authentication === undefined ? { response } : { response, authentication };
  }

  private _createHandshakeVerifier({
    responsePrivateKey,
    responsePublicKey,
    requestJwe,
    state,
    nonce,
  }: {
    responsePrivateKey: Jwk;
    responsePublicKey: Jwk;
    requestJwe: string;
    state: string;
    nonce: string;
  }): {
    onHandshake: (walletEpk: Jwk) => Promise<void>;
    getVerifiedWalletEpk: () => Jwk | undefined;
  } {
    let pinnedWalletEpkX: string | undefined;
    let verifiedWalletEpk: Jwk | undefined;

    const onHandshake = async (walletEpk: Jwk): Promise<void> => {
      assertX25519PublicJwk(walletEpk);
      const candidate: Jwk = { kty: 'OKP', crv: 'X25519', x: walletEpk.x };
      if (pinnedWalletEpkX !== undefined) {
        if (pinnedWalletEpkX !== candidate.x) {
          throw new Error('Connect: conflicting wallet handshake key received.');
        }
        return;
      }
      pinnedWalletEpkX = candidate.x as string;
      const symbols = await deriveConnectVerificationSymbols({
        privateKey  : responsePrivateKey,
        requestJwe,
        state,
        nonce,
        responseKey : responsePublicKey,
        walletEpk   : candidate,
      });
      await this._onVerificationReady?.(symbols);
      verifiedWalletEpk = candidate;
    };

    return {
      onHandshake,
      getVerifiedWalletEpk: (): Jwk | undefined => verifiedWalletEpk,
    };
  }
}

/**
 * Shared internal request-assembly helper used by both {@link ConnectClient}
 * and the same-device redirect preparation flow: mints ephemeral `clientDid`,
 * X25519 `responseKey`, `nonce`, and `state`, validates the full request,
 * runs `onAuthenticationRequest` when requested, and seals the JWE.
 */
export async function createAndSealConnectRequest({
  params,
  resolveProfile,
  onAuthenticationRequest,
  signal,
}: {
  params: Omit<ConnectClientConnectParams, 'delegatePortableDid' | 'requestType'> & {
    delegateDid?: string;
    requestType?: ConnectRequestType;
  };
  resolveProfile: (state: string) => Promise<{ encryption: ConnectRequestEncryption; reply: ReplyDescriptor }> | {
    encryption: ConnectRequestEncryption;
    reply: ReplyDescriptor;
  };
  onAuthenticationRequest?: (request: Readonly<ConnectRequest>) => Promise<void> | void;
  signal?: AbortSignal;
}): Promise<{
  clientDid: string;
  responsePrivateKey: Jwk;
  responsePublicKey: Jwk;
  nonce: string;
  state: string;
  request: ConnectRequest;
  requestJwe: string;
}> {
  signal?.throwIfAborted();
  const clientDid = await DidJwk.create();
  const responsePrivateKey = await X25519.generateKey();
  const responsePublicKey: Jwk = { kty: 'OKP', crv: 'X25519', x: responsePrivateKey.x };
  const nonce = randomToken();
  const state = randomToken();
  const profile = await resolveProfile(state);

  const request: ConnectRequest = {
    clientDid                  : clientDid.uri,
    appName                    : params.appName,
    appIcon                    : params.appIcon,
    applicationId              : params.applicationId,
    clientMetadata             : params.clientMetadata,
    authentication             : params.authentication,
    permissionRequests         : params.permissionRequests,
    requestedSessionTtlSeconds : params.requestedSessionTtlSeconds,
    delegateDid                : params.delegateDid,
    requestType                : params.requestType,
    expectedProviderDid        : params.expectedProviderDid,
    supportedDidMethods        : params.supportedDidMethods ?? [...DEFAULT_SUPPORTED_DID_METHODS],
    nonce,
    state,
    responseKey                : responsePublicKey,
    reply                      : structuredClone(profile.reply),
  };

  assertConnectRequest(request);
  if (request.authentication !== undefined) {
    await onAuthenticationRequest?.(structuredClone(request));
  }
  signal?.throwIfAborted();

  const requestJwe = await sealRequest({ request, signer: clientDid, encryption: profile.encryption });
  return {
    clientDid: clientDid.uri,
    responsePrivateKey,
    responsePublicKey,
    nonce,
    state,
    request,
    requestJwe,
  };
}

/** Shared internal response authentication proof check used by `ConnectClient` and redirect completion. */
export async function verifyResponseAuthentication({
  request,
  authenticationProof,
  providerDid,
  authenticationResolver,
}: {
  request: ConnectRequest;
  authenticationProof: string | undefined;
  providerDid: string;
  authenticationResolver?: ConnectAuthenticationResolver;
}): Promise<VerifiedConnectAuthentication | undefined> {
  if (request.authentication === undefined) {
    if (authenticationProof !== undefined) {
      throw new ConnectAuthenticationError('context-mismatch');
    }
    return undefined;
  }
  if (authenticationProof === undefined) {
    throw new ConnectAuthenticationError('invalid-proof');
  }
  return await verifyOwnerAuthenticationProof({
    proof    : authenticationProof,
    request,
    providerDid,
    resolver : authenticationResolver,
    expected : {
      audience  : request.authentication.audience,
      challenge : request.authentication.challenge,
    },
  });
}

/**
 * Resolves which portable delegate DID a handshake yields: the locally
 * supplied one (which the wallet must have granted to) or the wallet-minted
 * one carried in the response.
 */
export function resolveDelegatePortableDid({ localDelegatePortableDid, response }: {
  localDelegatePortableDid?: PortableDid;
  response: ConnectResponse;
}): PortableDid {
  if (localDelegatePortableDid !== undefined) {
    if (response.delegateDid !== localDelegatePortableDid.uri) {
      throw new Error(
        `Connect: wallet returned delegate DID '${response.delegateDid}', but '${localDelegatePortableDid.uri}' was requested. ` +
        'Revoke the just-approved session in the wallet and try again.'
      );
    }
    return localDelegatePortableDid;
  }

  if (response.delegatePortableDid === undefined) {
    throw new Error('Connect: wallet response omitted `delegatePortableDid`.');
  }

  return response.delegatePortableDid;
}
