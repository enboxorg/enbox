import type { BearerDid } from '@enbox/dids';
import type { Jwk } from '@enbox/crypto';
import type { ModuleDefinition } from '@enbox/dwn-sdk-js';
import type { ConnectAuthenticationResponse, ConnectRequest, ConnectRequestDecryption, ConnectRequestEncryption, ConnectResponse } from '../src/types.js';

import { ConnectProvider } from '../src/provider.js';
import { Convert } from '@enbox/common';
import { DidJwk } from '@enbox/dids';
import { randomToken } from '../src/client.js';
import { signJwt } from '../src/jwt.js';
import {
  assertConnectAuthenticationResponse,
  assertConnectPermissionRequests,
  assertConnectRequest,
  assertX25519PublicJwk,
  CONNECT_REQUEST_JWE_TYP,
  CONNECT_RESPONSE_JWE_TYP,
  openAuthenticationResponse,
  openRequest,
  openResponse,
  sealAuthenticationResponse,
  sealRequest,
  sealResponse,
} from '../src/envelope.js';
import { CompactJwe, CryptoUtils, X25519 } from '@enbox/crypto';
import {
  ConnectAuthenticationError,
  connectAuthenticationRequestDigest,
  createOwnerAuthenticationProof,
  verifyOwnerAuthenticationProof,
} from '../src/owner-authentication.js';
import { describe, expect, it, spyOn } from 'bun:test';

const WALLET_ORIGIN = 'https://wallet.example';

/** Builds a valid connect request along with its client DID and response key pair. */
async function createTestRequest(overrides: Partial<ConnectRequest> = {}): Promise<{
  clientDid: BearerDid;
  request: ConnectRequest;
  responsePrivateKey: Jwk;
}> {
  const clientDid = await DidJwk.create();
  const responsePrivateKey = await X25519.generateKey();

  const request: ConnectRequest = {
    clientDid           : clientDid.uri,
    appName             : 'Test App',
    permissionRequests  : [],
    supportedDidMethods : ['did:dht', 'did:jwk'],
    nonce               : Convert.uint8Array(CryptoUtils.randomBytes(16)).toBase64Url(),
    state               : Convert.uint8Array(CryptoUtils.randomBytes(16)).toBase64Url(),
    responseKey         : { kty: 'OKP', crv: 'X25519', x: responsePrivateKey.x },
    reply               : { mode: 'direct_post', callbackUrl: 'https://relay.example/connect/callback' },
    ...overrides,
  };

  return { clientDid, request, responsePrivateKey };
}

/** Builds a valid connect response echoing the given request. */
function buildTestResponse(request: ConnectRequest, overrides: Partial<ConnectResponse> = {}): ConnectResponse {
  const iat = Math.floor(Date.now() / 1000);

  return {
    providerDid        : 'did:example:provider',
    delegateDid        : 'did:example:delegate',
    aud                : request.clientDid,
    iat,
    exp                : iat + 600,
    nonce              : request.nonce,
    state              : request.state,
    delegateGrants     : [],
    sessionRevocations : [],
    ...overrides,
  };
}

/** Flips one character in the ciphertext part of a Compact JWE. */
function tamperCiphertext(jwe: string): string {
  const parts = jwe.split('.');
  const ciphertext = parts[3];
  const flipped = ciphertext[0] === 'A' ? 'B' : 'A';
  parts[3] = flipped + ciphertext.slice(1);
  return parts.join('.');
}

describe('connect envelope', () => {
  describe('permission request boundaries', () => {
    const definition: ModuleDefinition = {
      module    : 'https://example.com/modules/boundary',
      published : true,
      types     : { note: { dataFormats: ['text/plain'] } },
      structure : { note: {} },
    };
    const scope = { interface: 'Records', method: 'Read', module: definition.module, modulePath: 'note' };

    it('rejects old and mixed vocabulary after authenticating a raw signed encrypted request', async () => {
      const { clientDid, request } = await createTestRequest();
      const requestKey = CryptoUtils.randomBytes(32);
      const profile = { mode: 'dir' as const, requestKey };
      const { module: _module, ...definitionWithoutModule } = definition;
      const { module: _scopeModule, ...scopeWithoutModule } = scope;
      const { modulePath: _modulePath, ...scopeWithoutPath } = scope;
      const invalidRequests = [
        { protocolDefinition: definition, permissionScopes: [scope] },
        { moduleDefinition: definition, protocolDefinition: definition, permissionScopes: [scope] },
        { moduleDefinition: { ...definitionWithoutModule, protocol: definition.module }, permissionScopes: [scope] },
        { moduleDefinition: { ...definition, protocol: definition.module }, permissionScopes: [scope] },
        { moduleDefinition: definition, permissionScopes: [{ ...scopeWithoutModule, protocol: definition.module }] },
        { moduleDefinition: definition, permissionScopes: [{ ...scope, protocol: definition.module }] },
        { moduleDefinition: definition, permissionScopes: [{ ...scopeWithoutPath, protocolPath: 'note' }] },
        { moduleDefinition: definition, permissionScopes: [{ ...scope, protocolPath: 'note' }] },
        { moduleDefinition: definition, permissionScopes: [{ interface: 'Protocols', method: 'Query', module: definition.module }] },
      ];
      for (const permissionRequest of invalidRequests) {
        const malformed = { ...request, permissionRequests: [permissionRequest] } as unknown as ConnectRequest;
        const jwe = await sealRequest({ request: malformed, signer: clientDid, encryption: profile });
        await expect(ConnectProvider.openRequest({ jwe, decryption: profile })).rejects.toThrow();
      }
    });

    it('rejects malformed nested wrappers, definitions, and scopes', () => {
      for (const invalid of [
        undefined, null, {}, [null], [[]], [{}],
        [{ moduleDefinition: definition }],
        [{ moduleDefinition: null, permissionScopes: [] }],
        [{ moduleDefinition: {}, permissionScopes: [] }],
        [{ moduleDefinition: definition, permissionScopes: null }],
        [{ moduleDefinition: definition, permissionScopes: [null] }],
        [{ moduleDefinition: definition, permissionScopes: [scope], unexpected: true }],
      ]) {
        expect(() => assertConnectPermissionRequests(invalid)).toThrow();
      }
    });

    it('preserves application names and tags while allowing authored encryption and installation-only dependencies', async () => {
      const authored: ModuleDefinition = {
        ...definition,
        types: {
          protocol: { schema: 'https://example.com/schemas/protocol', dataFormats: ['application/json'], encryptionRequired: true },
        },
        structure: { protocol: { $tags: { protocol: { type: 'string' }, protocolPath: { type: 'string' } } } },
      };
      const permissionRequests = [{ moduleDefinition: authored, permissionScopes: [] }];
      expect(() => assertConnectPermissionRequests(permissionRequests)).not.toThrow();
      const { clientDid, request } = await createTestRequest({ permissionRequests });
      const requestKey = CryptoUtils.randomBytes(32);
      const profile = { mode: 'dir' as const, requestKey };
      const jwe = await sealRequest({ request, signer: clientDid, encryption: profile });
      await expect(ConnectProvider.openRequest({ jwe, decryption: profile })).resolves.toEqual(request);
    });
  });

  it('should preserve UTF-16 strings and property keys through encrypted JSON and owner proof verification', async () => {
    const owner = await DidJwk.create();
    const { clientDid, request } = await createTestRequest({
      authentication: { version: 1, audience: 'https://identity.example', challenge: randomToken() },
    });
    const requestKey = CryptoUtils.randomBytes(32);
    const walletEpk = await X25519.generateKey();
    const channels: { encryption: ConnectRequestEncryption; decryption: ConnectRequestDecryption }[] = [
      { encryption: { mode: 'dir', requestKey }, decryption: { mode: 'dir', requestKey } },
      {
        encryption : { mode: 'ecdh-es', walletEpk: { kty: 'OKP', crv: 'X25519', x: walletEpk.x }, walletOrigin: WALLET_ORIGIN },
        decryption : { mode: 'ecdh-es', recipientPrivateKey: walletEpk, walletOrigin: WALLET_ORIGIN },
      },
    ];
    // JSON escapes lone surrogates before TextEncoder sees them; raw UTF-8
    // encoding of these strings would replace them and is not the wire format.
    for (const appName of ['high\ud800', 'low\udfff', 'paired\ud800\udc00']) {
      const clientMetadata = { language: appName, ['high\ud800']: appName, ['low\udfff']: appName };
      for (const requestType of ['connect', 'authenticate'] as const) {
        const original = { ...request, appName, clientMetadata, requestType };
        const digest = await connectAuthenticationRequestDigest(original);
        for (const { encryption, decryption } of channels) {
          const jwe = await sealRequest({ request: original, signer: clientDid, encryption });
          const opened = await openRequest({ jwe, decryption });
          expect(opened).toEqual(original);
          expect(await connectAuthenticationRequestDigest(opened)).toBe(digest);
          const proof = await createOwnerAuthenticationProof({ request: opened, owner });
          const verified = await verifyOwnerAuthenticationProof({
            proof, request     : original, providerDid : owner.uri,
            expected    : { audience: original.authentication!.audience, challenge: original.authentication!.challenge },
          });
          expect(verified.requestDigest).toBe(digest);
          expect(verified.subject).toBe(owner.uri);
        }
      }
    }
  });

  describe('assertX25519PublicJwk', () => {
    const validX = 'ZakEQ3d82ak4Vawhuarto4jHVubZwVBUz6fJXP9xIk8';

    it('should accept a canonical public X25519 JWK', () => {
      expect(() => assertX25519PublicJwk({ kty: 'OKP', crv: 'X25519', x: validX })).not.toThrow();
    });

    it('should reject non-objects, non-X25519 keys, non-canonical coordinates, and private key material', () => {
      expect(() => assertX25519PublicJwk('not-a-jwk')).toThrow('X25519 public JWK');
      expect(() => assertX25519PublicJwk(null)).toThrow('X25519 public JWK');
      expect(() => assertX25519PublicJwk([])).toThrow('X25519 public JWK');
      expect(() => assertX25519PublicJwk({ kty: 'OKP', crv: 'Ed25519', x: validX })).toThrow('X25519 public JWK');
      expect(() => assertX25519PublicJwk({ kty: 'EC', crv: 'X25519', x: validX })).toThrow('X25519 public JWK');
      expect(() => assertX25519PublicJwk({ kty: 'OKP', crv: 'X25519', x: 'abc' })).toThrow('X25519 public JWK');
      // Non-canonical trailing bits (last base64url char '9' is not in [AEIMQUYcgkosw048]).
      expect(() => assertX25519PublicJwk({ kty: 'OKP', crv: 'X25519', x: `${validX.slice(0, 42)}9` })).toThrow('X25519 public JWK');
      expect(() => assertX25519PublicJwk({ kty: 'OKP', crv: 'X25519', x: validX, d: validX })).toThrow('X25519 public JWK');
    });
  });

  describe('sealRequest / openRequest — relay (dir) profile', () => {
    it('should validate the full combined authentication context before returning it to the wallet', async () => {
      const { clientDid, request } = await createTestRequest({
        authentication: { version: 1, audience: 'https://identity.example', challenge: randomToken() },
      });
      const requestKey = CryptoUtils.randomBytes(32);
      const decryption = { mode: 'dir' as const, requestKey };
      const invalidOverrides: Partial<ConnectRequest>[] = [
        { appName: '' },
        { appName: 'a'.repeat(257) },
        { nonce: 'short' },
        { state: 'short' },
        { supportedDidMethods: [] },
        { supportedDidMethods: ['did:jwk', 'did:jwk'] },
        { supportedDidMethods: ['jwk'] },
        { permissionRequests: Array.from({ length: 33 }, () => ({})) as ConnectRequest['permissionRequests'] },
        { reply: { mode: 'direct_post', callbackUrl: '' } },
        { reply: { mode: 'direct_post', callbackUrl: 'a'.repeat(2_049) } },
      ];
      for (const requestType of [undefined, 'connect', 'refresh'] as const) {
        const valid = { ...request, requestType, ...(requestType === 'refresh' ? { delegateDid: 'did:example:delegate' } : {}) };
        const validJwe = await sealRequest({ request: valid, signer: clientDid, encryption: decryption });
        await expect(ConnectProvider.openRequest({ jwe: validJwe, decryption })).resolves.toEqual(JSON.parse(JSON.stringify(valid)));
        for (const overrides of invalidOverrides) {
          const malformed = { ...valid, ...overrides };
          const jwe = await sealRequest({ request: malformed, signer: clientDid, encryption: decryption });
          await expect(ConnectProvider.openRequest({ jwe, decryption })).rejects.toThrow('invalid-request');
        }
      }
      for (const suffix of ['/path', '?query=value', '#fragment']) {
        expect(() => assertConnectRequest({ ...request, clientDid: `${clientDid.uri}${suffix}` })).toThrow('invalid-request');
      }
      expect(() => assertConnectRequest({ ...request, requestType: 'authenticate', authentication: undefined })).toThrow('invalid-request');
    });

    it('should round-trip a request through the dir profile', async () => {
      const { clientDid, request } = await createTestRequest();
      const requestKey = CryptoUtils.randomBytes(32);

      const jwe = await sealRequest({ request, signer: clientDid, encryption: { mode: 'dir', requestKey } });

      const header = Convert.base64Url(jwe.split('.')[0]).toObject() as Record<string, unknown>;
      expect(header.alg).toBe('dir');
      expect(header.enc).toBe('XC20P');
      expect(header.typ).toBe(CONNECT_REQUEST_JWE_TYP);
      expect(header.cty).toBe('JWT');

      const opened = await openRequest({ jwe, decryption: { mode: 'dir', requestKey } });
      expect(opened).toEqual(request);
      expect(opened.requestType).toBeUndefined();
    });

    it('should round-trip a refresh request through the dir profile', async () => {
      const { clientDid, request } = await createTestRequest({
        applicationId       : 'com.example.app',
        delegateDid         : 'did:example:existing-delegate',
        requestType         : 'refresh',
        expectedProviderDid : 'did:example:provider',
      });
      const requestKey = CryptoUtils.randomBytes(32);

      const jwe = await sealRequest({ request, signer: clientDid, encryption: { mode: 'dir', requestKey } });
      const opened = await openRequest({ jwe, decryption: { mode: 'dir', requestKey } });

      expect(opened.requestType).toBe('refresh');
      expect(opened.delegateDid).toBe('did:example:existing-delegate');
      expect(opened.applicationId).toBe('com.example.app');
      expect(opened.expectedProviderDid).toBe('did:example:provider');
    });

    it('should reject an unsupported request type', async () => {
      const { request } = await createTestRequest();

      expect(() => assertConnectRequest({ ...request, requestType: 'replace' }))
        .toThrow('`requestType` must be "connect", "refresh", or "authenticate"');
    });

    it('should reject a refresh request without an existing delegate', async () => {
      const { request } = await createTestRequest();

      expect(() => assertConnectRequest({ ...request, requestType: 'refresh' }))
        .toThrow('`delegateDid` is required');
    });

    it('should reject sealing when the signer does not match clientDid', async () => {
      const { request } = await createTestRequest();
      const otherDid = await DidJwk.create();

      await expect(sealRequest({
        request,
        signer     : otherDid,
        encryption : { mode: 'dir', requestKey: CryptoUtils.randomBytes(32) },
      })).rejects.toThrow('must be signed by the `clientDid`');
    });

    it('should reject a tampered ciphertext', async () => {
      const { clientDid, request } = await createTestRequest();
      const requestKey = CryptoUtils.randomBytes(32);
      const jwe = await sealRequest({ request, signer: clientDid, encryption: { mode: 'dir', requestKey } });

      await expect(openRequest({ jwe: tamperCiphertext(jwe), decryption: { mode: 'dir', requestKey } }))
        .rejects.toThrow();
    });

    it('should reject the wrong request key', async () => {
      const { clientDid, request } = await createTestRequest();
      const jwe = await sealRequest({
        request,
        signer     : clientDid,
        encryption : { mode: 'dir', requestKey: CryptoUtils.randomBytes(32) },
      });

      await expect(openRequest({ jwe, decryption: { mode: 'dir', requestKey: CryptoUtils.randomBytes(32) } }))
        .rejects.toThrow();
    });

    it('should reject a request key of invalid length', async () => {
      const { clientDid, request } = await createTestRequest();

      await expect(sealRequest({
        request,
        signer     : clientDid,
        encryption : { mode: 'dir', requestKey: CryptoUtils.randomBytes(16) },
      })).rejects.toThrow('must be 32 bytes');
    });

    it('should reject a JWE whose typ is not enbox-connect-req', async () => {
      const { clientDid, request } = await createTestRequest();
      const requestKey = CryptoUtils.randomBytes(32);
      const jwt = await signJwt({ did: clientDid, data: request });

      const jwe = await CompactJwe.encrypt({
        plaintext       : Convert.string(jwt).toUint8Array(),
        protectedHeader : { alg: 'dir', cty: 'JWT', enc: 'XC20P', typ: 'JWT' },
        key             : { kty: 'oct', k: Convert.uint8Array(requestKey).toBase64Url() },
      });

      await expect(openRequest({ jwe, decryption: { mode: 'dir', requestKey } }))
        .rejects.toThrow('unexpected JWE "typ"');
    });

    it('should reject a popup-profile JWE opened with the relay allow-list', async () => {
      const { clientDid, request } = await createTestRequest();
      const walletEphemeral = await X25519.generateKey();

      const jwe = await sealRequest({
        request,
        signer     : clientDid,
        encryption : {
          mode         : 'ecdh-es',
          walletEpk    : { kty: 'OKP', crv: 'X25519', x: walletEphemeral.x },
          walletOrigin : WALLET_ORIGIN,
        },
      });

      await expect(openRequest({ jwe, decryption: { mode: 'dir', requestKey: CryptoUtils.randomBytes(32) } }))
        .rejects.toThrow('not allowed');
    });

    it('should reject when the embedded JWT signer differs from clientDid', async () => {
      const { request } = await createTestRequest();
      const otherDid = await DidJwk.create();
      const requestKey = CryptoUtils.randomBytes(32);

      // Sign the request payload with a DID other than `clientDid` and seal it manually.
      const jwt = await signJwt({ did: otherDid, data: request });
      const jwe = await CompactJwe.encrypt({
        plaintext       : Convert.string(jwt).toUint8Array(),
        protectedHeader : { alg: 'dir', cty: 'JWT', enc: 'XC20P', typ: CONNECT_REQUEST_JWE_TYP },
        key             : { kty: 'oct', k: Convert.uint8Array(requestKey).toBase64Url() },
      });

      await expect(openRequest({ jwe, decryption: { mode: 'dir', requestKey } }))
        .rejects.toThrow('signer does not match');
    });

    it('should reject a payload that fails the connect request shape assertion', async () => {
      const clientDid = await DidJwk.create();
      const requestKey = CryptoUtils.randomBytes(32);

      // Missing every required field except `clientDid`.
      const jwt = await signJwt({ did: clientDid, data: { clientDid: clientDid.uri } });
      const jwe = await CompactJwe.encrypt({
        plaintext       : Convert.string(jwt).toUint8Array(),
        protectedHeader : { alg: 'dir', cty: 'JWT', enc: 'XC20P', typ: CONNECT_REQUEST_JWE_TYP },
        key             : { kty: 'oct', k: Convert.uint8Array(requestKey).toBase64Url() },
      });

      await expect(openRequest({ jwe, decryption: { mode: 'dir', requestKey } }))
        .rejects.toThrow('invalid connect request');
    });
  });

  describe('sealRequest / openRequest — popup (ecdh-es) profile', () => {
    it('should round-trip a request through the popup profile with apv origin binding', async () => {
      const { clientDid, request } = await createTestRequest({ reply: { mode: 'post_message' } });
      const walletEphemeral = await X25519.generateKey();
      const walletEpk: Jwk = { kty: 'OKP', crv: 'X25519', x: walletEphemeral.x };

      const jwe = await sealRequest({
        request,
        signer     : clientDid,
        encryption : { mode: 'ecdh-es', walletEpk, walletOrigin: WALLET_ORIGIN },
      });

      const header = Convert.base64Url(jwe.split('.')[0]).toObject() as Record<string, unknown>;
      expect(header.alg).toBe('ECDH-ES');
      expect(header.enc).toBe('XC20P');
      expect(header.typ).toBe(CONNECT_REQUEST_JWE_TYP);
      expect(header.apv).toBe(Convert.string(WALLET_ORIGIN).toBase64Url());
      expect(header.epk).toBeDefined();

      const opened = await openRequest({
        jwe,
        decryption: { mode: 'ecdh-es', recipientPrivateKey: walletEphemeral, walletOrigin: WALLET_ORIGIN },
      });
      expect(opened).toEqual(request);
    });

    it('should reject when the apv header does not match the wallet origin', async () => {
      const { clientDid, request } = await createTestRequest({ reply: { mode: 'post_message' } });
      const walletEphemeral = await X25519.generateKey();

      const jwe = await sealRequest({
        request,
        signer     : clientDid,
        encryption : {
          mode         : 'ecdh-es',
          walletEpk    : { kty: 'OKP', crv: 'X25519', x: walletEphemeral.x },
          walletOrigin : WALLET_ORIGIN,
        },
      });

      await expect(openRequest({
        jwe,
        decryption: { mode: 'ecdh-es', recipientPrivateKey: walletEphemeral, walletOrigin: 'https://evil.example' },
      })).rejects.toThrow();
    });

    it('should reject decryption with the wrong wallet key', async () => {
      const { clientDid, request } = await createTestRequest({ reply: { mode: 'post_message' } });
      const walletEphemeral = await X25519.generateKey();
      const otherKey = await X25519.generateKey();

      const jwe = await sealRequest({
        request,
        signer     : clientDid,
        encryption : {
          mode         : 'ecdh-es',
          walletEpk    : { kty: 'OKP', crv: 'X25519', x: walletEphemeral.x },
          walletOrigin : WALLET_ORIGIN,
        },
      });

      await expect(openRequest({
        jwe,
        decryption: { mode: 'ecdh-es', recipientPrivateKey: otherKey, walletOrigin: WALLET_ORIGIN },
      })).rejects.toThrow();
    });

    it('should throw ConnectAuthenticationError(invalid-request) for invalid authenticated redirect requests', async () => {
      const { request: base } = await createTestRequest();
      const baseAuth = {
        version   : 1 as const,
        audience  : 'https://app.example',
        challenge : 'challenge-value-with-enough-entropy-123456',
      };

      // Confirm the baseline authenticated redirect request itself is valid so
      // each negative case below actually exercises the redirect reply checks.
      expect(() => assertConnectRequest({
        ...base,
        authentication : baseAuth,
        reply          : { mode: 'redirect', callbackUrl: 'https://relay.example/cb', redirectUri: 'https://app.example/cb' },
      } as unknown as Record<string, unknown>)).not.toThrow();

      const invalidCases: Partial<ConnectRequest>[] = [
        {
          authentication : baseAuth,
          reply          : { mode: 'redirect', callbackUrl: 'http://evil.example/cb', redirectUri: 'https://app.example/cb' },
        },
        {
          authentication : baseAuth,
          reply          : { mode: 'redirect', callbackUrl: 'https://relay.example/cb', redirectUri: 'https://app.example/cb?foo=1' },
        },
        {
          authentication : baseAuth,
          delegateDid    : 'did:jwk:eyJrdHkiOiJPS1AifQ',
          reply          : { mode: 'redirect', callbackUrl: 'https://relay.example/cb', redirectUri: 'https://app.example/cb' },
        },
      ];

      for (const overrides of invalidCases) {
        const candidate = { ...base, ...overrides } as unknown as Record<string, unknown>;
        let caught: unknown;
        try {
          assertConnectRequest(candidate);
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(ConnectAuthenticationError);
        expect((caught as ConnectAuthenticationError).code).toBe('invalid-request');
      }
    });
  });

  describe('sealResponse / openResponse', () => {
    it('should reject an expired owner proof after a verification delay even while its envelope is still valid', async () => {
      const owner = await DidJwk.create();
      const delegate = await DidJwk.create();
      const { request, responsePrivateKey } = await createTestRequest({
        authentication: { version: 1, audience: 'https://identity.example', challenge: randomToken() },
      });
      const walletHandshake = await X25519.generateKey();
      const handshakeKey: Jwk = { kty: 'OKP', crv: 'X25519', x: walletHandshake.x };
      const issuedAt = Math.floor(Date.now() / 1_000);
      const clock = spyOn(Date, 'now').mockReturnValue(issuedAt * 1_000);
      try {
        for (const authenticationOnly of [false, true]) {
          clock.mockReturnValue(issuedAt * 1_000);
          const original: ConnectRequest = { ...request,
            ...(authenticationOnly ? { requestType: 'authenticate' } : { delegateDid: delegate.uri }) };
          const authenticationProof = await createOwnerAuthenticationProof({ request: original, owner });
          const common = { request: original, providerDid: owner.uri, signer: delegate, handshakeKey };
          const jwe = authenticationOnly
            ? await ConnectProvider.sealAuthenticationResponse({ ...common, approval: { authenticationProof } })
            : await ConnectProvider.sealApprovedResponse({ ...common,
              approval: { authenticationProof, delegateDid: delegate.uri, delegateGrants: [], sessionRevocations: [] } });
          clock.mockReturnValue((issuedAt + 301) * 1_000);
          const opened = await (authenticationOnly ? openAuthenticationResponse : openResponse)({
            jwe, recipientPrivateKey : responsePrivateKey,
            expected            : { clientDid: original.clientDid, nonce: original.nonce, state: original.state, handshakeKey },
          });
          expect(opened.exp).toBe(issuedAt + 600);
          let consumed = false;
          await expect(verifyOwnerAuthenticationProof({
            proof       : opened.authenticationProof!, request     : original, providerDid : owner.uri,
            expected    : { audience: original.authentication!.audience, challenge: original.authentication!.challenge },
            replayStore : { consume: async (): Promise<boolean> => { consumed = true; return true; } },
          })).rejects.toMatchObject({ code: 'expired-proof' });
          expect(consumed).toBe(false);
        }
      } finally { clock.mockRestore(); }
    });

    it('should keep authentication and delegation response variants separate at the encrypted boundary', async () => {
      const { request, responsePrivateKey } = await createTestRequest();
      const signer = await DidJwk.create();
      const iat = Math.floor(Date.now() / 1_000);
      const response: ConnectAuthenticationResponse = {
        responseType        : 'authentication', providerDid         : signer.uri, aud                 : request.clientDid,
        iat, exp                 : iat + 300, nonce               : request.nonce, state               : request.state, authenticationProof : 'proof',
      };
      const expected = { clientDid: request.clientDid, nonce: request.nonce, state: request.state };
      const jwe = await sealAuthenticationResponse({ response, signer, responseKey: request.responseKey });
      const options = { jwe, recipientPrivateKey: responsePrivateKey, expected };
      await expect(openAuthenticationResponse(options)).resolves.toEqual(response);
      await expect(openResponse(options)).rejects.toThrow('is not a delegation response');

      const invalidOverrides: Record<string, unknown>[] = [
        { responseType: 'connect' },
        { delegateDid: 'did:example:delegate' },
        { delegatePortableDid: {} },
        { delegateGrants: [] },
        { sessionRevocations: [] },
        { iat: iat + 0.5 },
        { exp: iat + 300.5 },
      ];
      for (const overrides of invalidOverrides) {
        const malformed = { ...response, ...overrides };
        expect(() => assertConnectAuthenticationResponse(malformed)).toThrow('invalid authentication response');
        // Bypass the honest sender's validator to exercise untrusted signed input at the receiver.
        const jwt = await signJwt({ did: signer, data: malformed });
        const malformedJwe = await CompactJwe.encrypt({
          plaintext       : Convert.string(jwt).toUint8Array(),
          protectedHeader : { alg : 'ECDH-ES', cty : 'JWT', enc : 'XC20P', typ : CONNECT_RESPONSE_JWE_TYP,
            apu : Convert.string(request.state).toBase64Url() },
          key: { mode: 'ecdh-es', peerPublicKey: request.responseKey },
        });
        await expect(openAuthenticationResponse({ ...options, jwe: malformedJwe })).rejects.toThrow('invalid authentication response');
      }
    });

    it('should round-trip a response without a handshake key', async () => {
      const { clientDid, request, responsePrivateKey } = await createTestRequest();
      const walletSigner = await DidJwk.create();
      const response = buildTestResponse(request);

      const jwe = await sealResponse({ response, signer: walletSigner, responseKey: request.responseKey });

      const header = Convert.base64Url(jwe.split('.')[0]).toObject() as Record<string, unknown>;
      expect(header.alg).toBe('ECDH-ES');
      expect(header.enc).toBe('XC20P');
      expect(header.typ).toBe(CONNECT_RESPONSE_JWE_TYP);
      expect(header.cty).toBe('JWT');
      expect(header.apu).toBe(Convert.string(request.state).toBase64Url());
      expect(header.apv).toBeUndefined();

      const opened = await openResponse({
        jwe,
        recipientPrivateKey : responsePrivateKey,
        expected            : { clientDid: clientDid.uri, nonce: request.nonce, state: request.state },
      });
      expect(opened).toEqual(response);
    });

    it('should preserve the response recipient and binding while the signer awaits', async () => {
      const { request, responsePrivateKey } = await createTestRequest();
      const signer = await DidJwk.create();
      const response = buildTestResponse(request);
      const expected = structuredClone(response);
      const alternateKey = await X25519.generateKey();
      let release!: () => void;
      let started!: () => void;
      const gate = new Promise<void>((resolve): void => { release = resolve; });
      const entered = new Promise<void>((resolve): void => { started = resolve; });
      const original = signer.getSigner.bind(signer);
      const stub = spyOn(signer, 'getSigner').mockImplementation(async (...args: Parameters<BearerDid['getSigner']>): ReturnType<BearerDid['getSigner']> => {
        started();
        await gate;
        return original(...args);
      });
      try {
        const pending = sealResponse({ response, signer, responseKey: request.responseKey });
        await entered;
        response.state = 'changed-state';
        response.nonce = 'changed-nonce';
        request.responseKey.x = alternateKey.x;
        release();
        const jwe = await pending;
        const binding = { clientDid: expected.aud, nonce: expected.nonce, state: expected.state };
        await expect(openResponse({ jwe, recipientPrivateKey: responsePrivateKey, expected: binding })).resolves.toEqual(expected);
        await expect(openResponse({ jwe, recipientPrivateKey: alternateKey, expected: binding })).rejects.toThrow();
      } finally {
        release();
        stub.mockRestore();
      }
    });

    it('should round-trip a response bound to a handshake key via apv', async () => {
      const { clientDid, request, responsePrivateKey } = await createTestRequest();
      const walletSigner = await DidJwk.create();
      const walletHandshake = await X25519.generateKey();
      const handshakeKey: Jwk = { kty: 'OKP', crv: 'X25519', x: walletHandshake.x };
      const response = buildTestResponse(request);

      const jwe = await sealResponse({
        response,
        signer      : walletSigner,
        responseKey : request.responseKey,
        handshakeKey,
      });

      const header = Convert.base64Url(jwe.split('.')[0]).toObject() as Record<string, unknown>;
      expect(header.apv).toBe(handshakeKey.x);

      const opened = await openResponse({
        jwe,
        recipientPrivateKey : responsePrivateKey,
        expected            : { clientDid: clientDid.uri, nonce: request.nonce, state: request.state, handshakeKey },
      });
      expect(opened).toEqual(response);
    });

    it('should fail closed when apv is unexpected, mismatched, or missing', async () => {
      const { clientDid, request, responsePrivateKey } = await createTestRequest();
      const walletSigner = await DidJwk.create();
      const handshakeA = await X25519.generateKey();
      const handshakeB = await X25519.generateKey();
      const keyA: Jwk = { kty: 'OKP', crv: 'X25519', x: handshakeA.x };
      const keyB: Jwk = { kty: 'OKP', crv: 'X25519', x: handshakeB.x };

      const withKeyA = await sealResponse({
        response     : buildTestResponse(request),
        signer       : walletSigner,
        responseKey  : request.responseKey,
        handshakeKey : keyA,
      });
      const withoutKey = await sealResponse({
        response    : buildTestResponse(request),
        signer      : walletSigner,
        responseKey : request.responseKey,
      });

      const baseExpected = { clientDid: clientDid.uri, nonce: request.nonce, state: request.state };
      await expect(openResponse({ jwe: withKeyA, recipientPrivateKey: responsePrivateKey, expected: baseExpected }))
        .rejects.toThrow('"apv"');
      await expect(openResponse({ jwe: withKeyA, recipientPrivateKey: responsePrivateKey, expected: { ...baseExpected, handshakeKey: keyB } }))
        .rejects.toThrow('"apv"');
      await expect(openResponse({ jwe: withoutKey, recipientPrivateKey: responsePrivateKey, expected: { ...baseExpected, handshakeKey: keyA } }))
        .rejects.toThrow('"apv"');
    });

    it('should reject an aud mismatch', async () => {
      const { clientDid, request, responsePrivateKey } = await createTestRequest();
      const walletSigner = await DidJwk.create();
      const response = buildTestResponse(request, { aud: 'did:jwk:someone-else' });

      const jwe = await sealResponse({ response, signer: walletSigner, responseKey: request.responseKey });

      await expect(openResponse({
        jwe,
        recipientPrivateKey : responsePrivateKey,
        expected            : { clientDid: clientDid.uri, nonce: request.nonce, state: request.state },
      })).rejects.toThrow('does not match the client DID');
    });

    it('should reject a response from a different wallet profile', async () => {
      const { clientDid, request, responsePrivateKey } = await createTestRequest();
      const walletSigner = await DidJwk.create();
      const response = buildTestResponse(request);
      const jwe = await sealResponse({ response, signer: walletSigner, responseKey: request.responseKey });

      await expect(openResponse({
        jwe,
        recipientPrivateKey : responsePrivateKey,
        expected            : {
          clientDid   : clientDid.uri,
          nonce       : request.nonce,
          state       : request.state,
          providerDid : 'did:example:another-provider',
        },
      })).rejects.toThrow('does not match the expected wallet profile');
    });

    it('should reject a nonce mismatch', async () => {
      const { clientDid, request, responsePrivateKey } = await createTestRequest();
      const walletSigner = await DidJwk.create();
      const response = buildTestResponse(request, { nonce: 'stale-nonce' });

      const jwe = await sealResponse({ response, signer: walletSigner, responseKey: request.responseKey });

      await expect(openResponse({
        jwe,
        recipientPrivateKey : responsePrivateKey,
        expected            : { clientDid: clientDid.uri, nonce: request.nonce, state: request.state },
      })).rejects.toThrow('does not echo the request nonce');
    });

    it('should reject when the expected state differs from the apu binding', async () => {
      const { clientDid, request, responsePrivateKey } = await createTestRequest();
      const walletSigner = await DidJwk.create();

      const jwe = await sealResponse({
        response    : buildTestResponse(request),
        signer      : walletSigner,
        responseKey : request.responseKey,
      });

      await expect(openResponse({
        jwe,
        recipientPrivateKey : responsePrivateKey,
        expected            : { clientDid: clientDid.uri, nonce: request.nonce, state: 'a-different-state' },
      })).rejects.toThrow('"apu"');
    });

    it('should reject a payload state mismatch behind a matching apu header', async () => {
      const { clientDid, request, responsePrivateKey } = await createTestRequest();
      const walletSigner = await DidJwk.create();
      const response = buildTestResponse(request, { state: 'tampered-state' });

      // Seal manually so the apu header carries the *expected* state while the
      // payload carries a different one.
      const jwt = await signJwt({ did: walletSigner, data: response });
      const jwe = await CompactJwe.encrypt({
        plaintext       : Convert.string(jwt).toUint8Array(),
        protectedHeader : {
          alg : 'ECDH-ES',
          apu : Convert.string(request.state).toBase64Url(),
          cty : 'JWT',
          enc : 'XC20P',
          typ : CONNECT_RESPONSE_JWE_TYP,
        },
        key: { mode: 'ecdh-es', peerPublicKey: request.responseKey },
      });

      await expect(openResponse({
        jwe,
        recipientPrivateKey : responsePrivateKey,
        expected            : { clientDid: clientDid.uri, nonce: request.nonce, state: request.state },
      })).rejects.toThrow('does not echo the request state');
    });

    it('should reject an expired response', async () => {
      const { clientDid, request, responsePrivateKey } = await createTestRequest();
      const walletSigner = await DidJwk.create();
      const nowSeconds = Math.floor(Date.now() / 1000);
      const response = buildTestResponse(request, { iat: nowSeconds - 700, exp: nowSeconds - 100 });

      const jwe = await sealResponse({ response, signer: walletSigner, responseKey: request.responseKey });

      await expect(openResponse({
        jwe,
        recipientPrivateKey : responsePrivateKey,
        expected            : { clientDid: clientDid.uri, nonce: request.nonce, state: request.state },
      })).rejects.toThrow('expired');
    });

    it('should reject a response issued in the future', async () => {
      const { clientDid, request, responsePrivateKey } = await createTestRequest();
      const walletSigner = await DidJwk.create();
      const nowSeconds = Math.floor(Date.now() / 1000);
      const response = buildTestResponse(request, { iat: nowSeconds + 3600, exp: nowSeconds + 4200 });

      const jwe = await sealResponse({ response, signer: walletSigner, responseKey: request.responseKey });

      await expect(openResponse({
        jwe,
        recipientPrivateKey : responsePrivateKey,
        expected            : { clientDid: clientDid.uri, nonce: request.nonce, state: request.state },
      })).rejects.toThrow('is in the future');
    });

    it('should reject a response whose exp is not later than iat', async () => {
      const { clientDid, request, responsePrivateKey } = await createTestRequest();
      const walletSigner = await DidJwk.create();
      const nowSeconds = Math.floor(Date.now() / 1000);
      const response = buildTestResponse(request, { iat: nowSeconds, exp: nowSeconds });

      const jwe = await sealResponse({ response, signer: walletSigner, responseKey: request.responseKey });

      await expect(openResponse({
        jwe,
        recipientPrivateKey : responsePrivateKey,
        expected            : { clientDid: clientDid.uri, nonce: request.nonce, state: request.state },
      })).rejects.toThrow('must be later than');
    });

    it('should reject a JWE whose typ is not enbox-connect-res', async () => {
      const { clientDid, request, responsePrivateKey } = await createTestRequest();
      const walletSigner = await DidJwk.create();

      const jwt = await signJwt({ did: walletSigner, data: buildTestResponse(request) });
      const jwe = await CompactJwe.encrypt({
        plaintext       : Convert.string(jwt).toUint8Array(),
        protectedHeader : {
          alg : 'ECDH-ES',
          apu : Convert.string(request.state).toBase64Url(),
          cty : 'JWT',
          enc : 'XC20P',
          typ : CONNECT_REQUEST_JWE_TYP,
        },
        key: { mode: 'ecdh-es', peerPublicKey: request.responseKey },
      });

      await expect(openResponse({
        jwe,
        recipientPrivateKey : responsePrivateKey,
        expected            : { clientDid: clientDid.uri, nonce: request.nonce, state: request.state },
      })).rejects.toThrow('unexpected JWE "typ"');
    });

    it('should reject a tampered response ciphertext', async () => {
      const { clientDid, request, responsePrivateKey } = await createTestRequest();
      const walletSigner = await DidJwk.create();

      const jwe = await sealResponse({
        response    : buildTestResponse(request),
        signer      : walletSigner,
        responseKey : request.responseKey,
      });

      await expect(openResponse({
        jwe                 : tamperCiphertext(jwe),
        recipientPrivateKey : responsePrivateKey,
        expected            : { clientDid: clientDid.uri, nonce: request.nonce, state: request.state },
      })).rejects.toThrow();
    });

    it('should reject a payload that fails the connect response shape assertion', async () => {
      const { clientDid, request, responsePrivateKey } = await createTestRequest();
      const walletSigner = await DidJwk.create();

      // `sessionRevocations` entries must be grant/revocation ID pairs.
      const response = buildTestResponse(request, {
        sessionRevocations: [{ grantId: 'g1' } as unknown as ConnectResponse['sessionRevocations'][number]],
      });
      const jwe = await sealResponse({ response, signer: walletSigner, responseKey: request.responseKey });

      await expect(openResponse({
        jwe,
        recipientPrivateKey : responsePrivateKey,
        expected            : { clientDid: clientDid.uri, nonce: request.nonce, state: request.state },
      })).rejects.toThrow('invalid connect response');
    });
  });
});
