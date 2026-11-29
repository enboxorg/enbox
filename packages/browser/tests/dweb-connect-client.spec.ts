import type { ConnectApproval, ConnectPermissionRequest, ConnectRequest, ConnectResult } from '@enbox/connect';

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import { DwnInterfaceName, DwnMethodName } from '@enbox/dwn-sdk-js';

import { DidJwk } from '@enbox/dids';
import { X25519 } from '@enbox/crypto';
import { CONNECT_DENIED_TOKEN, ConnectProvider, createOwnerAuthenticationProof, randomToken } from '@enbox/connect';

import { WalletPostMessageTransport } from '../src/dweb-connect-wallet.js';
import { authenticateViaPopup, connectViaPopup } from '../src/dweb-connect-client.js';
import {
  DWEB_CONNECT_ACK_MESSAGE_TYPE,
  DWEB_CONNECT_HELLO_MESSAGE_TYPE,
  DWEB_CONNECT_LOADED_MESSAGE_TYPE,
  DWEB_CONNECT_REQUEST_MESSAGE_TYPE,
  DWEB_CONNECT_RESPONSE_MESSAGE_TYPE,
} from '../src/dweb-connect-messages.js';

// ── Test constants ──────────────────────────────────────────────
//
// The wallet "runs" on this page's own origin so that the kernel's `apv`
// origin binding (sealed against the dapp's pinned wallet origin, opened
// against the wallet's `location.origin`) genuinely matches in loopback.
// The dapp origin is a distinct fake origin stamped onto synthetic events.

const WALLET_URL = globalThis.location.origin;
const WALLET_ORIGIN = new URL(WALLET_URL).origin;
const DAPP_ORIGIN = 'https://dapp.example.com';
const EVIL_ORIGIN = 'https://evil.example.com';

/** Minimal ConnectPermissionRequest for tests. */
function stubPermissionRequest(): ConnectPermissionRequest {
  return {
    moduleDefinition : { module: 'https://modules.example.com', published: false, types: {}, structure: {} },
    permissionScopes : [{ module: 'https://modules.example.com', interface: DwnInterfaceName.Records, method: DwnMethodName.Write }],
  };
}

type PostedMessage = { data: Record<string, unknown>; targetOrigin: string };

type FakeWindow = Window & { closed: boolean };

/**
 * Creates a window stand-in from a MessagePort (a valid `MessageEvent`
 * source in real browsers) with `postMessage`/`close`/`closed` overridden.
 */
function createFakeWindow(onPost: (data: Record<string, unknown>, targetOrigin: string) => void): FakeWindow {
  const port = new MessageChannel().port1;
  Object.defineProperty(port, 'closed', { configurable: true, value: false, writable: true });
  Object.defineProperty(port, 'close', {
    configurable : true,
    value        : (): void => { (port as unknown as { closed: boolean }).closed = true; },
  });
  Object.defineProperty(port, 'postMessage', { configurable: true, value: onPost });
  return port as unknown as FakeWindow;
}

/** Polls until `predicate` is true, failing after `timeoutMs`. */
async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) { throw new Error('waitFor timed out'); }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// ── Loopback harness ────────────────────────────────────────────

describe('DWeb Connect popup flow (kernel loopback)', () => {
  let windowOpenSpy: ReturnType<typeof spyOn>;
  let fakePopup: FakeWindow;
  let fakeOpener: FakeWindow;
  let dappToWallet: PostedMessage[];
  let walletToDapp: PostedMessage[];
  let walletTransports: WalletPostMessageTransport[];

  beforeEach(() => {
    dappToWallet = [];
    walletToDapp = [];
    walletTransports = [];

    // Dapp → popup: recorded, then surfaced to the wallet transport as an
    // event from the dapp's origin with the opener window as source.
    fakePopup = createFakeWindow((data, targetOrigin): void => {
      dappToWallet.push({ data, targetOrigin });
      window.dispatchEvent(new MessageEvent('message', { data, origin: DAPP_ORIGIN, source: fakeOpener }));
    });

    // Wallet → opener: recorded, then surfaced to the dapp transport as an
    // event from the wallet's origin with the popup window as source.
    fakeOpener = createFakeWindow((data, targetOrigin): void => {
      walletToDapp.push({ data, targetOrigin });
      window.dispatchEvent(new MessageEvent('message', { data, origin: WALLET_ORIGIN, source: fakePopup }));
    });

    windowOpenSpy = spyOn(window, 'open').mockReturnValue(fakePopup);
  });

  afterEach(() => {
    for (const transport of walletTransports) { transport.close(); }
    windowOpenSpy.mockRestore();
  });

  /**
   * Starts the dapp flow and waits until the popup has been "opened".
   * The flow promise is returned wrapped in an object so the async helper
   * does not flatten it into the helper's own settlement.
   */
  async function startDappFlow(options: { timeout?: number; appName?: string } = {}): Promise<{ flow: Promise<ConnectResult | undefined> }> {
    const flow = connectViaPopup({
      walletUrl          : WALLET_URL,
      permissionRequests : [stubPermissionRequest()],
      timeout            : options.timeout ?? 10_000,
      appName            : options.appName,
    });
    // Mark rejections as observed until each test attaches its own handlers.
    flow.catch((): undefined => undefined);
    await waitFor(() => windowOpenSpy.mock.calls.length > 0);
    return { flow };
  }

  /** Creates the wallet-side transport wired to the fake opener window. */
  async function createWalletTransport(options: { timeoutMs?: number } = {}): Promise<WalletPostMessageTransport> {
    const transport = await WalletPostMessageTransport.create({
      dappOrigin : DAPP_ORIGIN,
      dappWindow : fakeOpener,
      timeoutMs  : options.timeoutMs,
    });
    walletTransports.push(transport);
    return transport;
  }

  /** Runs the wallet-side approval ceremony stub and seals the response. */
  async function approveRequest(transport: WalletPostMessageTransport): Promise<{
    providerDidUri: string;
    delegateDidUri: string;
    sessionRevocations: ConnectApproval['sessionRevocations'];
  }> {
    const request = await transport.awaitRequest();
    const providerDid = await DidJwk.create();
    const delegateDid = await DidJwk.create();
    const sessionRevocations = [{ grantId: 'grant-1', revocationGrantId: 'revocation-1' }];
    const approval: ConnectApproval = {
      delegateDid         : delegateDid.uri,
      delegatePortableDid : await delegateDid.export(),
      delegateGrants      : [{ recordId: 'grant-1' } as unknown as ConnectApproval['delegateGrants'][number]],
      sessionRevocations,
    };

    const idToken = await ConnectProvider.sealApprovedResponse({
      request,
      providerDid : providerDid.uri,
      approval,
      signer      : delegateDid,
    });
    transport.sendResponse(idToken);

    return { providerDidUri: providerDid.uri, delegateDidUri: delegateDid.uri, sessionRevocations };
  }

  // ── Full handshake ──────────────────────────────────────────

  describe('full handshake', () => {
    it('authenticates the selected owner without returning a data delegate or asking for permissions', async () => {
      const owner = await DidJwk.create();
      const authentication = { version: 1 as const, audience: `${DAPP_ORIGIN}/`, challenge: randomToken() };
      let registered: Readonly<ConnectRequest> | undefined;
      const flow = authenticateViaPopup({
        walletUrl               : WALLET_URL, appName                 : 'Sign-in client', authentication, expectedProviderDid     : owner.uri,
        onAuthenticationRequest : async (request): Promise<void> => {
          expect(dappToWallet.some(message => message.data.type === DWEB_CONNECT_REQUEST_MESSAGE_TYPE)).toBe(false);
          registered = request;
        },
      });
      flow.catch((): undefined => undefined);
      await waitFor(() => windowOpenSpy.mock.calls.length > 0);
      const wallet = await createWalletTransport();
      const request = await wallet.awaitRequest();
      expect(request.requestType).toBe('authenticate');
      expect(request.permissionRequests).toEqual([]);
      expect(request.delegateDid).toBeUndefined();
      expect(JSON.parse(JSON.stringify(registered))).toEqual(request);
      const authenticationProof = await createOwnerAuthenticationProof({ request, owner });
      const sealed = await ConnectProvider.sealAuthenticationResponse({
        request, providerDid: owner.uri, approval: { authenticationProof }, signer: await DidJwk.create(),
      });
      wallet.sendResponse(sealed);
      const result = await flow;
      expect(result?.connectedDid).toBe(owner.uri);
      expect(result?.authentication.subject).toBe(owner.uri);
      expect(result?.authentication.challenge).toBe(authentication.challenge);
      expect(Object.keys(result!).sort()).toEqual(['authentication', 'connectedDid']);
    });

    it('returns approved data grants and verified owner authentication from one popup approval', async () => {
      const owner = await DidJwk.create();
      const delegate = await DidJwk.create();
      const authentication = { version: 1 as const, audience: `${DAPP_ORIGIN}/`, challenge: randomToken() };
      const permissionRequests = [stubPermissionRequest()];
      let registered: Readonly<ConnectRequest> | undefined;
      const flow = connectViaPopup({
        walletUrl               : WALLET_URL, appName                 : 'Identity and data', permissionRequests, authentication, expectedProviderDid     : owner.uri,
        onAuthenticationRequest : async (request): Promise<void> => {
          expect(dappToWallet.some(message => message.data.type === DWEB_CONNECT_REQUEST_MESSAGE_TYPE)).toBe(false);
          registered = request;
        },
      });
      flow.catch((): undefined => undefined);
      await waitFor(() => windowOpenSpy.mock.calls.length > 0);
      const wallet = await createWalletTransport();
      const request = await wallet.awaitRequest();
      expect(request.permissionRequests).toEqual(permissionRequests);
      expect(request.expectedProviderDid).toBe(owner.uri);
      expect(JSON.parse(JSON.stringify(registered))).toEqual(request);
      const delegateGrants = [{ recordId: 'combined-grant' } as unknown as ConnectApproval['delegateGrants'][number]];
      const sealed = await ConnectProvider.sealApprovedResponse({
        request, providerDid : owner.uri, signer      : delegate,
        approval    : {
          delegateDid         : delegate.uri, delegatePortableDid : await delegate.export(), delegateGrants, sessionRevocations  : [],
          authenticationProof : await createOwnerAuthenticationProof({ request, owner }),
        },
      });
      wallet.sendResponse(sealed);
      const result = await flow;
      expect(result?.connectedDid).toBe(owner.uri);
      expect(result?.delegatePortableDid.uri).toBe(delegate.uri);
      expect(result?.delegateGrants).toEqual(delegateGrants);
      expect(result?.authentication?.subject).toBe(owner.uri);
      expect(result?.authentication?.challenge).toBe(authentication.challenge);
      expect(dappToWallet.filter(message => message.data.type === DWEB_CONNECT_ACK_MESSAGE_TYPE)).toHaveLength(1);
    });

    it('closes the popup without delivering a request when service registration fails', async () => {
      const flow = authenticateViaPopup({
        walletUrl               : WALLET_URL,
        authentication          : { version: 1, audience: `${DAPP_ORIGIN}/`, challenge: randomToken() },
        onAuthenticationRequest : async (): Promise<void> => { throw new Error('Registration unavailable'); },
      });
      flow.catch((): undefined => undefined);
      await createWalletTransport();
      await expect(flow).rejects.toThrow('Registration unavailable');
      expect(fakePopup.closed).toBe(true);
      expect(dappToWallet.some(message => message.data.type === DWEB_CONNECT_REQUEST_MESSAGE_TYPE)).toBe(false);
    });

    it('closes an invalid authentication attempt without delivering the request', async () => {
      const flow = authenticateViaPopup({
        walletUrl      : WALLET_URL,
        authentication : { version: 1, audience: 'http://insecure.example/', challenge: randomToken() },
      });
      flow.catch((): undefined => undefined);
      await createWalletTransport();
      await expect(flow).rejects.toThrow();
      expect(fakePopup.closed).toBe(true);
      expect(dappToWallet).toHaveLength(0);
    });

    it('returns no authentication when the wallet denies the sign-in request', async () => {
      const flow = authenticateViaPopup({
        walletUrl      : WALLET_URL,
        authentication : { version: 1, audience: `${DAPP_ORIGIN}/`, challenge: randomToken() },
      });
      flow.catch((): undefined => undefined);
      await waitFor(() => windowOpenSpy.mock.calls.length > 0);
      const wallet = await createWalletTransport();
      await wallet.awaitRequest();
      wallet.sendResponse(CONNECT_DENIED_TOKEN);
      expect(await flow).toBeUndefined();
    });

    it('should complete an approved handshake end-to-end with real kernel crypto', async () => {
      const { flow } = await startDappFlow({ appName: 'Loopback Dapp' });
      const walletTransport = await createWalletTransport();

      const request = await walletTransport.awaitRequest();
      expect(request.appName).toBe('Loopback Dapp');
      expect(request.reply).toEqual({ mode: 'post_message' });
      expect(request.permissionRequests).toHaveLength(1);
      expect(request.clientMetadata?.origin).toBe(globalThis.location.origin);
      expect(request.responseKey.crv).toBe('X25519');

      const { providerDidUri, delegateDidUri, sessionRevocations } = await approveRequest(walletTransport);

      const result = await flow;
      expect(result).toBeDefined();
      expect(result!.delegatePortableDid.uri).toBe(delegateDidUri);
      expect(result!.connectedDid).toBe(providerDidUri);
      expect(result!.delegateGrants).toHaveLength(1);
      expect(result!.sessionRevocations).toEqual(sessionRevocations);
    });

    it('should post only ciphertext with pinned target origins in both directions', async () => {
      const { flow } = await startDappFlow();
      const walletTransport = await createWalletTransport();
      await approveRequest(walletTransport);
      await flow;

      // Dapp → wallet: the sealed request (a Compact JWE) followed by the
      // payload-less completion ack — never any plaintext session data.
      expect(dappToWallet).toHaveLength(2);
      const [request, ack] = dappToWallet;
      expect(Object.keys(request.data).sort()).toEqual(['jwe', 'type']);
      expect((request.data.jwe as string).split('.')).toHaveLength(5);
      expect(request.targetOrigin).toBe(WALLET_ORIGIN);
      expect(ack.data).toEqual({ type: DWEB_CONNECT_ACK_MESSAGE_TYPE });
      expect(ack.targetOrigin).toBe(WALLET_ORIGIN);

      // Wallet → dapp: the loaded beacon (public key only) and the sealed response.
      expect(walletToDapp).toHaveLength(2);
      const [beacon, response] = walletToDapp;
      expect(beacon.data.type).toBe(DWEB_CONNECT_LOADED_MESSAGE_TYPE);
      expect(beacon.data.walletEpk).not.toHaveProperty('d');
      expect(beacon.targetOrigin).toBe(DAPP_ORIGIN);
      expect(response.data.type).toBe(DWEB_CONNECT_RESPONSE_MESSAGE_TYPE);
      expect((response.data.payload as string).split('.')).toHaveLength(5);
      expect(response.targetOrigin).toBe(DAPP_ORIGIN);
    });

    it('should resolve undefined when the wallet denies the request', async () => {
      const { flow } = await startDappFlow();
      const walletTransport = await createWalletTransport();

      await walletTransport.awaitRequest();
      walletTransport.deny();

      await expect(flow).resolves.toBeUndefined();
      // A denial is never acknowledged as a completed connection.
      expect(dappToWallet.filter((message) => message.data.type === DWEB_CONNECT_ACK_MESSAGE_TYPE)).toHaveLength(0);
    });

    it('should confirm completion to a wallet awaiting the ack', async () => {
      const { flow } = await startDappFlow();
      const walletTransport = await createWalletTransport();

      const request = await walletTransport.awaitRequest();
      const providerDid = await DidJwk.create();
      const delegateDid = await DidJwk.create();
      const idToken = await ConnectProvider.sealApprovedResponse({
        request,
        providerDid : providerDid.uri,
        approval    : {
          delegateDid         : delegateDid.uri,
          delegatePortableDid : await delegateDid.export(),
          delegateGrants      : [],
          sessionRevocations  : [],
        },
        signer: delegateDid,
      });

      // The wallet holds its "finishing up" screen until the dapp confirms.
      const acked = walletTransport.sendResponseAwaitingAck(idToken);

      const result = await flow;
      expect(result).toBeDefined();
      await expect(acked).resolves.toBe(true);
    });

    it('should resolve false from sendResponseAwaitingAck when no dapp acknowledges', async () => {
      const walletTransport = await createWalletTransport();

      const acked = await walletTransport.sendResponseAwaitingAck('SEALED_RESPONSE_JWE', { timeoutMs: 200 });

      expect(acked).toBe(false);
    });

    it('should settle acknowledgement immediately when the wallet transport closes', async () => {
      const walletTransport = await createWalletTransport();

      const acked = walletTransport.sendResponseAwaitingAck('SEALED_RESPONSE_JWE', { timeoutMs: 10_000 });
      walletTransport.close();

      await expect(acked).resolves.toBe(false);
    });
  });

  // ── Popup window placement ──────────────────────────────────

  describe('popup window placement', () => {
    it('should centre the popup over the opener window', async () => {
      const { flow } = await startDappFlow();

      const features = windowOpenSpy.mock.calls[0][2] as string;
      expect(features).toContain('width=500');
      expect(features).toContain('height=700');

      // Placement mirrors the implementation's inputs: opener metrics with
      // a screen fallback. Only a host reporting neither omits left/top.
      const openerWidth = window.outerWidth > 0 ? window.outerWidth : (window.screen?.availWidth ?? 0);
      const openerHeight = window.outerHeight > 0 ? window.outerHeight : (window.screen?.availHeight ?? 0);
      if (openerWidth > 0 && openerHeight > 0) {
        const left = Math.max(0, Math.round((window.screenX ?? 0) + (openerWidth - 500) / 2));
        const top = Math.max(0, Math.round((window.screenY ?? 0) + (openerHeight - 700) / 2));
        expect(features).toContain(`left=${left}`);
        expect(features).toContain(`top=${top}`);
      } else {
        expect(features).not.toContain('left=');
      }

      // Drive the handshake to completion so no timers or listeners leak.
      const walletTransport = await createWalletTransport();
      await approveRequest(walletTransport);
      await flow;
    });
  });

  // ── Popup open timing (regression) ──────────────────────────

  describe('popup open timing', () => {
    it('should open the popup synchronously before the kernel awaits key generation', async () => {
      // Strict popup blockers (Safari) reject a `window.open` issued after the
      // call stack has yielded to an `await`. The transport must therefore open
      // the popup in the synchronous user-gesture stack, ahead of the kernel's
      // awaited `DidJwk.create()` / `X25519.generateKey()`. Spy call-ordering
      // proves `window.open` ran before either keygen await.
      const didJwkCreateSpy = spyOn(DidJwk, 'create');
      const x25519GenerateSpy = spyOn(X25519, 'generateKey');

      try {
        const { flow } = await startDappFlow();

        // Wait until the kernel has reached (and passed) both awaited keygen
        // calls while `requestProfile()` is pending on the `loaded` beacon.
        await waitFor(() => didJwkCreateSpy.mock.calls.length > 0 && x25519GenerateSpy.mock.calls.length > 0);

        const openOrder = windowOpenSpy.mock.invocationCallOrder[0];
        expect(openOrder).toBeGreaterThan(0);
        expect(openOrder).toBeLessThan(didJwkCreateSpy.mock.invocationCallOrder[0]);
        expect(openOrder).toBeLessThan(x25519GenerateSpy.mock.invocationCallOrder[0]);

        // Drive the handshake to completion so no timers or listeners leak.
        const walletTransport = await createWalletTransport();
        await approveRequest(walletTransport);
        await flow;
      } finally {
        didJwkCreateSpy.mockRestore();
        x25519GenerateSpy.mockRestore();
      }
    });
  });

  // ── Origin and source pinning ───────────────────────────────

  describe('origin and source pinning', () => {
    it('should ignore loaded beacons from non-wallet origins', async () => {
      const { flow } = await startDappFlow();

      // A valid-looking beacon from a hostile origin must be ignored; if it
      // were accepted, the request would be sealed to the attacker's key and
      // the genuine wallet below could never open it.
      const evilKey = await X25519.generateKey();
      window.dispatchEvent(new MessageEvent('message', {
        data: {
          type         : DWEB_CONNECT_LOADED_MESSAGE_TYPE,
          walletEpk    : { kty: 'OKP', crv: 'X25519', x: evilKey.x },
          walletOrigin : WALLET_ORIGIN,
        },
        origin : EVIL_ORIGIN,
        source : fakePopup,
      }));

      const walletTransport = await createWalletTransport();
      const { delegateDidUri } = await approveRequest(walletTransport);

      const result = await flow;
      expect(result!.delegatePortableDid.uri).toBe(delegateDidUri);
    });

    it('should ignore loaded beacons from an unexpected source window', async () => {
      const { flow } = await startDappFlow();

      const strangerWindow = createFakeWindow((): void => undefined);
      const evilKey = await X25519.generateKey();
      window.dispatchEvent(new MessageEvent('message', {
        data: {
          type         : DWEB_CONNECT_LOADED_MESSAGE_TYPE,
          walletEpk    : { kty: 'OKP', crv: 'X25519', x: evilKey.x },
          walletOrigin : WALLET_ORIGIN,
        },
        origin : WALLET_ORIGIN,
        source : strangerWindow,
      }));

      const walletTransport = await createWalletTransport();
      const { delegateDidUri } = await approveRequest(walletTransport);

      const result = await flow;
      expect(result!.delegatePortableDid.uri).toBe(delegateDidUri);
    });

    it('should ignore response messages from non-wallet origins', async () => {
      const { flow } = await startDappFlow();
      const walletTransport = await createWalletTransport();
      await walletTransport.awaitRequest();

      // A spoofed deny from a hostile origin must not settle the flow.
      window.dispatchEvent(new MessageEvent('message', {
        data   : { type: DWEB_CONNECT_RESPONSE_MESSAGE_TYPE, payload: 'DENIED' },
        origin : EVIL_ORIGIN,
        source : fakePopup,
      }));

      const { delegateDidUri } = await approveRequest(walletTransport);
      const result = await flow;
      expect(result!.delegatePortableDid.uri).toBe(delegateDidUri);
    });

    it('should ignore response messages from an unexpected source window', async () => {
      const { flow } = await startDappFlow();
      const walletTransport = await createWalletTransport();
      await walletTransport.awaitRequest();

      const strangerWindow = createFakeWindow((): void => undefined);
      window.dispatchEvent(new MessageEvent('message', {
        data   : { type: DWEB_CONNECT_RESPONSE_MESSAGE_TYPE, payload: 'DENIED' },
        origin : WALLET_ORIGIN,
        source : strangerWindow,
      }));

      const { delegateDidUri } = await approveRequest(walletTransport);
      const result = await flow;
      expect(result!.delegatePortableDid.uri).toBe(delegateDidUri);
    });

    it('should ignore request messages from non-dapp origins on the wallet side', async () => {
      const { flow } = await startDappFlow();
      const walletTransport = await createWalletTransport();

      // A garbled request from a hostile origin must be ignored; the genuine
      // request that the dapp already posted (or posts next) must still open.
      window.dispatchEvent(new MessageEvent('message', {
        data   : { type: 'enbox-connect-request', jwe: 'not.a.real.jwe.value' },
        origin : EVIL_ORIGIN,
        source : fakeOpener,
      }));

      const request = await walletTransport.awaitRequest();
      expect(request.reply).toEqual({ mode: 'post_message' });

      walletTransport.deny();
      await expect(flow).resolves.toBeUndefined();
    });

    it('should fail closed when the genuine popup sends a beacon with private key material', async () => {
      const { flow } = await startDappFlow();

      const leakyKey = await X25519.generateKey();
      window.dispatchEvent(new MessageEvent('message', {
        data: {
          type         : DWEB_CONNECT_LOADED_MESSAGE_TYPE,
          walletEpk    : leakyKey, // includes `d`
          walletOrigin : WALLET_ORIGIN,
        },
        origin : WALLET_ORIGIN,
        source : fakePopup,
      }));

      await expect(flow).rejects.toThrow('did not carry a valid X25519 public key');
    });

    it('should fail closed when the beacon walletOrigin does not match the pinned origin', async () => {
      const { flow } = await startDappFlow();

      const key = await X25519.generateKey();
      window.dispatchEvent(new MessageEvent('message', {
        data: {
          type         : DWEB_CONNECT_LOADED_MESSAGE_TYPE,
          walletEpk    : { kty: 'OKP', crv: 'X25519', x: key.x },
          walletOrigin : 'https://other-wallet.example.com',
        },
        origin : WALLET_ORIGIN,
        source : fakePopup,
      }));

      await expect(flow).rejects.toThrow('does not match the configured wallet origin');
    });
  });

  // ── Failure modes ───────────────────────────────────────────

  describe('failure modes', () => {
    it('should preserve the request timeout error while closing the transport', async () => {
      const walletTransport = await createWalletTransport({ timeoutMs: 20 });

      await expect(walletTransport.awaitRequest()).rejects.toThrow('Timed out waiting for the connect request');
    });

    it('should reject a pending wallet request when the transport closes', async () => {
      const walletTransport = await createWalletTransport({ timeoutMs: 10_000 });

      const request = walletTransport.awaitRequest();
      walletTransport.close();

      await expect(request).rejects.toThrow('closed before receiving a request');
    });

    it('should throw when the popup is blocked', async () => {
      windowOpenSpy.mockReturnValue(null);

      await expect(connectViaPopup({
        walletUrl          : WALLET_URL,
        permissionRequests : [stubPermissionRequest()],
      })).rejects.toThrow('Popup blocked');
    });

    it('should resolve undefined when the user closes the popup before the wallet loads', async () => {
      const { flow } = await startDappFlow();

      fakePopup.closed = true;

      await expect(flow).resolves.toBeUndefined();
    });

    it('should treat closing the popup after the handshake as a denial', async () => {
      const { flow } = await startDappFlow();
      const walletTransport = await createWalletTransport();
      await walletTransport.awaitRequest();

      fakePopup.closed = true;

      await expect(flow).resolves.toBeUndefined();
    });

    it('should deliver a response that lands during the close grace window', async () => {
      const { flow } = await startDappFlow();
      const walletTransport = await createWalletTransport();
      await walletTransport.awaitRequest();

      // A wallet that responds and immediately closes itself can be seen
      // closed before its final message is delivered — typical when a
      // backgrounded mobile dapp tab wakes to both signals at once. The
      // close must not race the queued response into a false denial.
      fakePopup.closed = true;
      await new Promise((resolve) => setTimeout(resolve, 700));

      const { delegateDidUri } = await approveRequest(walletTransport);

      const result = await flow;
      expect(result).toBeDefined();
      expect(result!.delegatePortableDid.uri).toBe(delegateDidUri);
    });

    it('should reject on timeout when the wallet never responds', async () => {
      const { flow } = await startDappFlow({ timeout: 300 });

      await expect(flow).rejects.toThrow('timed out waiting for wallet response');
    });

    it('should reject the wallet transport when the request ciphertext cannot be opened', async () => {
      const walletTransport = await createWalletTransport();

      window.dispatchEvent(new MessageEvent('message', {
        data   : { type: 'enbox-connect-request', jwe: 'AAAA.BBBB.CCCC.DDDD.EEEE' },
        origin : DAPP_ORIGIN,
        source : fakeOpener,
      }));

      await expect(walletTransport.awaitRequest()).rejects.toThrow();
    });
  });

  // ── Wallet-side origin resolution ───────────────────────────

  describe('wallet dapp-origin resolution', () => {
    it('should derive the dapp origin from document.referrer when not supplied', async () => {
      const referrerSpy = spyOn(document, 'referrer', 'get').mockReturnValue(`${DAPP_ORIGIN}/some/page?q=1`);

      try {
        const transport = await WalletPostMessageTransport.create({ dappWindow: fakeOpener });
        walletTransports.push(transport);

        expect(transport.dappOrigin).toBe(DAPP_ORIGIN);
        expect(walletToDapp).toHaveLength(1);
        expect(walletToDapp[0].targetOrigin).toBe(DAPP_ORIGIN);
      } finally {
        referrerSpy.mockRestore();
      }
    });

    it.each([
      ['empty (no-referrer)', ''],
      ['opaque (about:blank)', 'about:blank'],
      ['same-origin wallet unlock redirect', `${WALLET_ORIGIN}/unlock`],
    ])('should discover the dapp origin via hello handshake when document.referrer is %s', async (_label, referrer) => {
      const referrerSpy = spyOn(document, 'referrer', 'get').mockReturnValue(referrer);

      try {
        const { flow } = await startDappFlow({ appName: 'Hello Handshake Dapp' });
        const transport = await WalletPostMessageTransport.create({
          dappWindow     : fakeOpener,
          helloTimeoutMs : 2_000,
        });
        walletTransports.push(transport);

        expect(transport.dappOrigin).toBe(DAPP_ORIGIN);
        expect(dappToWallet.some((m) => m.data.type === DWEB_CONNECT_HELLO_MESSAGE_TYPE && m.targetOrigin === WALLET_ORIGIN)).toBe(true);
        expect(walletToDapp.every((m) => m.targetOrigin === DAPP_ORIGIN)).toBe(true);

        const { delegateDidUri } = await approveRequest(transport);
        const result = await flow;
        expect(result?.delegatePortableDid.uri).toBe(delegateDidUri);
      } finally {
        referrerSpy.mockRestore();
      }
    });

    it('should re-emit the loaded beacon if a late hello arrives before the request', async () => {
      await createWalletTransport();
      expect(walletToDapp.filter((m) => m.data.type === DWEB_CONNECT_LOADED_MESSAGE_TYPE)).toHaveLength(1);

      window.dispatchEvent(new MessageEvent('message', {
        data   : { type: DWEB_CONNECT_HELLO_MESSAGE_TYPE },
        origin : DAPP_ORIGIN,
        source : fakeOpener,
      }));
      expect(walletToDapp.filter((m) => m.data.type === DWEB_CONNECT_LOADED_MESSAGE_TYPE)).toHaveLength(2);
    });

    it('should ignore hello events from a spoofed source or opaque origin and still complete with the real opener', async () => {
      const referrerSpy = spyOn(document, 'referrer', 'get').mockReturnValue('');

      try {
        const transportPromise = WalletPostMessageTransport.create({
          dappWindow     : fakeOpener,
          helloTimeoutMs : 2_000,
        });

        // Spoofed source (not fakeOpener) and opaque 'null' origin must both be ignored.
        const attackerWindow = createFakeWindow((): void => {});
        window.dispatchEvent(new MessageEvent('message', {
          data   : { type: DWEB_CONNECT_HELLO_MESSAGE_TYPE },
          origin : 'https://evil.example',
          source : attackerWindow,
        }));
        window.dispatchEvent(new MessageEvent('message', {
          data   : { type: DWEB_CONNECT_HELLO_MESSAGE_TYPE },
          origin : 'null',
          source : fakeOpener,
        }));

        // Genuine opener hello resolves the transport to DAPP_ORIGIN.
        window.dispatchEvent(new MessageEvent('message', {
          data   : { type: DWEB_CONNECT_HELLO_MESSAGE_TYPE },
          origin : DAPP_ORIGIN,
          source : fakeOpener,
        }));

        const transport = await transportPromise;
        walletTransports.push(transport);
        expect(transport.dappOrigin).toBe(DAPP_ORIGIN);
        expect(walletToDapp.every((m) => m.targetOrigin === DAPP_ORIGIN)).toBe(true);
      } finally {
        referrerSpy.mockRestore();
      }
    });

    it('should fall back to the same-origin referrer when no hello handshake arrives before timeout', async () => {
      const referrerSpy = spyOn(document, 'referrer', 'get').mockReturnValue(`${WALLET_ORIGIN}/unlock`);

      try {
        const transport = await WalletPostMessageTransport.create({
          dappWindow     : fakeOpener,
          helloTimeoutMs : 50,
        });
        walletTransports.push(transport);
        expect(transport.dappOrigin).toBe(WALLET_ORIGIN);
      } finally {
        referrerSpy.mockRestore();
      }
    });

    it('should throw when no dapp origin, referrer, or hello handshake arrives in time', async () => {
      const referrerSpy = spyOn(document, 'referrer', 'get').mockReturnValue('');

      try {
        await expect(WalletPostMessageTransport.create({ dappWindow: fakeOpener, helloTimeoutMs: 50 }))
          .rejects.toThrow('Unable to determine the dapp origin');
      } finally {
        referrerSpy.mockRestore();
      }
    });
  });
});
