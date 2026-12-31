import type { AddressInfo } from 'node:net';
import type { Jwk } from '@enbox/crypto';
import type { PermissionScope } from '@enbox/dwn-sdk-js';
import type { PortableDid } from '@enbox/dids';
import type { Writable } from 'node:stream';
import type { ConnectPermissionRequest, ConnectVerificationSymbol } from '@enbox/connect';
import type { ConnectResult, WalletConnectClientOptions } from '@enbox/auth';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';

import sinon from 'sinon';

import { Convert } from '@enbox/common';
import { createServer } from 'node:http';
import { DidJwk } from '@enbox/dids';
import { WalletConnect } from '@enbox/auth';
import { afterEach, describe, expect, it } from 'bun:test';
import {
  CONNECT_VERIFICATION_SYMBOLS,
  ConnectProvider,
  createConnectVerificationHandshake,
  fetchRelayRequest,
  formatVerificationSymbols,
  parseWalletConnectUri,
  postRelayHandshake,
  postRelayResponse,
} from '@enbox/connect';
import { DwnInterfaceName, DwnMethodName } from '@enbox/dwn-sdk-js';

import {
  CliConnectHandler,
  DEFAULT_CLI_SESSION_TTL_SECONDS,
  DEFAULT_CLI_WALLET_URL,
  WALLET_WELL_KNOWN_PATH,
} from '../src/cli-connect-handler.js';

const delegateDid = 'did:jwk:delegate';
const connectedDid = 'did:dht:owner';
const requestedScope: PermissionScope = {
  interface : DwnInterfaceName.Records,
  method    : DwnMethodName.Write,
  module    : 'https://example.com/modules/notes',
};
const permissionRequests: ConnectPermissionRequest[] = [{
  moduleDefinition: {
    published : true,
    module    : 'https://example.com/modules/notes',
    types     : {},
    structure : {},
  },
  permissionScopes: [requestedScope],
}];

describe('CliConnectHandler', () => {
  afterEach((): void => {
    sinon.restore();
  });

  it('should complete an approved relay flow, display verification symbols, and validate the returned grants', async () => {
    let capturedOptions: WalletConnectClientOptions | undefined;
    const sampleSymbols = [
      CONNECT_VERIFICATION_SYMBOLS[5],
      CONNECT_VERIFICATION_SYMBOLS[36],
      CONNECT_VERIFICATION_SYMBOLS[45],
    ] as const;
    const result = createConnectResult([createGrant({ scope: requestedScope })]);
    sinon.stub(WalletConnect, 'initClient').callsFake(async (options: WalletConnectClientOptions): Promise<ConnectResult | undefined> => {
      capturedOptions = options;
      await options.onWalletUriReady('https://wallet.example/connect/app#request_uri=urn:test&encryption_key=test');
      await options.onVerificationReady?.(sampleSymbols);
      return result;
    });

    const output = createWritableBuffer();
    const authUrls: string[] = [];
    const seenSymbols: Array<readonly ConnectVerificationSymbol[]> = [];
    const handler = CliConnectHandler({
      appName                    : 'Test CLI',
      applicationId              : 'org.example.test-cli',
      walletUrl                  : 'https://wallet.example',
      connectServerUrl           : 'https://relay.example/connect',
      output,
      onAuthUrl                  : (uri: string): void => { authUrls.push(uri); },
      onVerificationReady        : (symbols): void => { seenSymbols.push(symbols); },
      qrRenderer                 : async (): Promise<string> => '[qr]',
      timeoutMs                  : 10_000,
      requestedSessionTtlSeconds : 604_800,
    });

    const connectResult = await handler.requestAccess({ permissionRequests });

    expect(connectResult).toBe(result);
    expect(capturedOptions?.displayName).toBe('Test CLI');
    expect(capturedOptions?.applicationId).toBe('org.example.test-cli');
    expect(capturedOptions?.walletUri).toBe('https://wallet.example/connect/app');
    expect(capturedOptions?.connectServerUrl).toBe('https://relay.example/connect');
    expect(capturedOptions?.timeoutMs).toBe(10_000);
    expect(capturedOptions?.requestedSessionTtlSeconds).toBe(604_800);
    expect(capturedOptions?.preSupplyDelegateDid).toBe(true);
    expect(authUrls).toEqual(['https://wallet.example/connect/app#request_uri=urn:test&encryption_key=test']);
    expect(seenSymbols).toEqual([sampleSymbols]);
    expect(output.text()).toContain('[qr]');
    expect(output.text()).toContain(formatVerificationSymbols(sampleSymbols));
    expect(output.text()).toContain('Waiting for approval...');
  });

  it('should preserve the existing delegate and request type during refresh', async () => {
    let capturedOptions: WalletConnectClientOptions | undefined;
    sinon.stub(WalletConnect, 'initClient').callsFake(async (options: WalletConnectClientOptions): Promise<ConnectResult | undefined> => {
      capturedOptions = options;
      return createConnectResult([createGrant({ scope: requestedScope })]);
    });
    const existingDelegate = {
      uri         : delegateDid,
      document    : {},
      metadata    : {},
      privateKeys : [],
    } as PortableDid;
    const handler = CliConnectHandler({
      walletUrl        : 'https://wallet.example',
      connectServerUrl : 'https://relay.example/connect',
      qrRenderer       : async (): Promise<string> => '[qr]',
    });

    await handler.requestAccess({
      permissionRequests,
      delegatePortableDid : existingDelegate,
      requestType         : 'refresh',
      expectedProviderDid : 'did:dht:provider',
    });

    expect(capturedOptions?.delegatePortableDid).toBe(existingDelegate);
    expect(capturedOptions?.requestType).toBe('refresh');
    expect(capturedOptions?.expectedProviderDid).toBe('did:dht:provider');
  });

  it('should reject refresh before starting WalletConnect when the existing delegate is missing', async () => {
    const initClient = sinon.stub(WalletConnect, 'initClient');
    const handler = CliConnectHandler({
      walletUrl        : 'https://wallet.example',
      connectServerUrl : 'https://relay.example/connect',
    });

    await expect(handler.requestAccess({
      permissionRequests,
      requestType: 'refresh',
    })).rejects.toThrow('refresh requests require an existing `delegatePortableDid`');

    expect(initClient.called).toBe(false);
  });

  it('should complete through an encrypted relay stub and consume relay artifacts once', async () => {
    const relay = await createTestRelay();
    let requestUri = '';
    let tokenUrl = '';
    let requestedDelegateDid = '';
    let walletSymbols: readonly ConnectVerificationSymbol[] | undefined;

    try {
      const output = createWritableBuffer();
      const handler = CliConnectHandler({
        appName                    : 'Relay CLI',
        walletUrl                  : 'https://wallet.example/connect/app',
        connectServerUrl           : `${relay.url}/connect`,
        output,
        qrRenderer                 : async (): Promise<string> => '[qr]',
        timeoutMs                  : 1000,
        pollIntervalMs             : 1,
        requestedSessionTtlSeconds : 2_592_000,
        onAuthUrl                  : async (uri: string): Promise<void> => {
          const connectParams = parseWalletConnectUri(uri);
          if (connectParams === undefined) {
            throw new Error('wallet URI did not carry connect fragment params');
          }
          requestUri = connectParams.requestUri;
          const requestJwe = await fetchRelayRequest({ requestUri });
          const connectRequest = await ConnectProvider.openRequest({
            jwe        : requestJwe,
            decryption : { mode: 'dir', requestKey: connectParams.encryptionKey },
          });

          expect(connectRequest.appName).toBe('Relay CLI');
          expect(connectRequest.requestedSessionTtlSeconds).toBe(2_592_000);
          expect(connectRequest.delegateDid?.startsWith('did:jwk:')).toBe(true);
          requestedDelegateDid = connectRequest.delegateDid!;
          if (connectRequest.reply.mode !== 'direct_post') {
            throw new Error('expected a direct_post reply descriptor on the relay channel');
          }

          const handshake = await createConnectVerificationHandshake({
            request: connectRequest,
            requestJwe,
          });
          walletSymbols = handshake.symbols;
          await postRelayHandshake({
            callbackUrl : connectRequest.reply.callbackUrl,
            state       : connectRequest.state,
            walletEpk   : handshake.walletEpk,
          });

          const idToken = await ConnectProvider.sealApprovedResponse({
            request     : connectRequest,
            providerDid : connectedDid,
            approval    : {
              delegateDid        : requestedDelegateDid,
              delegateGrants     : [createGrant({ grantee: requestedDelegateDid, scope: requestedScope })],
              sessionRevocations : [],
            },
            signer       : await DidJwk.create(),
            handshakeKey : handshake.walletEpk,
          });

          await postRelayResponse({
            callbackUrl : connectRequest.reply.callbackUrl,
            state       : connectRequest.state,
            idToken,
          });
          tokenUrl = `${relay.url}/connect/token/${connectRequest.state}.jwt`;
        },
      });

      const result = await handler.requestAccess({ permissionRequests });

      expect(result?.connectedDid).toBe(connectedDid);
      expect(result?.delegatePortableDid.uri).toBe(requestedDelegateDid);
      expect(result?.delegateGrants).toHaveLength(1);
      expect(output.text()).toContain('[qr]');
      expect(walletSymbols).toBeDefined();
      expect(output.text()).toContain(formatVerificationSymbols(walletSymbols!));
      expect(relay.requestReads()).toBe(1);
      expect(relay.tokenReads()).toBe(1);
      expect((await fetch(requestUri)).status).toBe(404);
      expect((await fetch(tokenUrl)).status).toBe(404);
    } finally {
      await relay.close();
    }
  });

  it('should open the browser instead of printing a QR code when requested', async () => {
    sinon.stub(WalletConnect, 'initClient').callsFake(async (options: WalletConnectClientOptions): Promise<ConnectResult | undefined> => {
      await options.onWalletUriReady('https://wallet.example/connect/app#request_uri=urn:test&encryption_key=test');
      return createConnectResult([createGrant({ scope: requestedScope })]);
    });

    const openedUrls: string[] = [];
    const output = createWritableBuffer();
    const handler = CliConnectHandler({
      walletUrl        : 'https://wallet.example',
      connectServerUrl : 'https://relay.example/connect',
      output,
      openBrowser      : true,
      browserOpener    : (uri: string): void => { openedUrls.push(uri); },
      qrRenderer       : async (): Promise<string> => '[qr]',
    });

    await handler.requestAccess({ permissionRequests });

    expect(openedUrls).toEqual(['https://wallet.example/connect/app#request_uri=urn:test&encryption_key=test']);
    expect(output.text()).toContain('Opening wallet for approval...');
    expect(output.text()).not.toContain('[qr]');
  });

  it('should return undefined when the wallet denies the request', async () => {
    sinon.stub(WalletConnect, 'initClient').resolves(undefined);

    const handler = CliConnectHandler({
      walletUrl        : 'https://wallet.example',
      connectServerUrl : 'https://relay.example/connect',
      qrRenderer       : async (): Promise<string> => '[qr]',
    });

    await expect(handler.requestAccess({ permissionRequests })).resolves.toBeUndefined();
  });

  it('should pass polling controls to the relay client', async () => {
    let timeoutMs: number | undefined;
    let pollIntervalMs: number | undefined;
    sinon.stub(WalletConnect, 'initClient').callsFake(async (options: WalletConnectClientOptions): Promise<ConnectResult | undefined> => {
      timeoutMs = options.timeoutMs;
      pollIntervalMs = options.pollIntervalMs;
      return undefined;
    });

    const handler = CliConnectHandler({
      walletUrl        : 'https://wallet.example',
      connectServerUrl : 'https://relay.example/connect',
      timeoutMs        : 1234,
      pollIntervalMs   : 50,
      qrRenderer       : async (): Promise<string> => '[qr]',
    });

    await handler.requestAccess({ permissionRequests });

    expect(timeoutMs).toBe(1234);
    expect(pollIntervalMs).toBe(50);
  });

  it('should let the relay client apply the default timeout', async () => {
    let capturedOptions: WalletConnectClientOptions | undefined;
    sinon.stub(WalletConnect, 'initClient').callsFake(async (options: WalletConnectClientOptions): Promise<ConnectResult | undefined> => {
      capturedOptions = options;
      return undefined;
    });

    const handler = CliConnectHandler({
      walletUrl        : 'https://wallet.example',
      connectServerUrl : 'https://relay.example/connect',
      qrRenderer       : async (): Promise<string> => '[qr]',
    });

    await handler.requestAccess({ permissionRequests });

    expect(capturedOptions?.timeoutMs).toBeUndefined();
  });




  it('should prompt for wallet and relay URLs when options are omitted', async () => {
    let capturedOptions: WalletConnectClientOptions | undefined;
    sinon.stub(WalletConnect, 'initClient').callsFake(async (options: WalletConnectClientOptions): Promise<ConnectResult | undefined> => {
      capturedOptions = options;
      return undefined;
    });
    sinon.stub(globalThis, 'fetch').rejects(new Error('offline'));

    const prompts: string[] = [];
    const answers = ['', 'https://relay.example/connect'];
    const output = createWritableBuffer();
    const handler = CliConnectHandler({
      output,
      walletPrompt: async (question: string): Promise<string> => {
        prompts.push(question);
        return answers.shift() ?? '';
      },
      connectServerUrlPrompt: async (question: string): Promise<string> => {
        prompts.push(question);
        return answers.shift() ?? '';
      },
      qrRenderer: async (): Promise<string> => '[qr]',
    });

    await handler.requestAccess({ permissionRequests });

    expect(DEFAULT_CLI_WALLET_URL).toBe('https://dev-wallet.enbox.id');
    expect(prompts[0]).toBe('Wallet [https://dev-wallet.enbox.id]: ');
    expect(prompts[1]).toBe('Connect relay URL: ');
    expect(capturedOptions?.walletUri).toBe('https://dev-wallet.enbox.id/connect/app');
    expect(capturedOptions?.connectServerUrl).toBe('https://relay.example/connect');
    expect(output.text()).toContain('uses the free dev DWN (no invite needed) — data may be deleted at any time.');
  });

  it('should omit the dev DWN note when connecting to a custom wallet URL', async () => {
    sinon.stub(WalletConnect, 'initClient').callsFake(async (): Promise<ConnectResult | undefined> => undefined);

    const output = createWritableBuffer();
    const handler = CliConnectHandler({
      output,
      walletUrl        : 'https://wallet.example',
      connectServerUrl : 'https://relay.example/connect',
      qrRenderer       : async (): Promise<string> => '[qr]',
    });

    await handler.requestAccess({ permissionRequests });

    expect(output.text()).not.toContain('dev DWN');
  });

  it('should normalize bare prompted wallet hosts and re-prompt invalid wallet URLs', async () => {
    let capturedOptions: WalletConnectClientOptions | undefined;
    sinon.stub(WalletConnect, 'initClient').callsFake(async (options: WalletConnectClientOptions): Promise<ConnectResult | undefined> => {
      capturedOptions = options;
      return undefined;
    });
    sinon.stub(globalThis, 'fetch').rejects(new Error('offline'));

    const prompts: string[] = [];
    const answers = ['http://', 'localhost:5173', 'https://relay.example/connect'];
    const output = createWritableBuffer();
    const handler = CliConnectHandler({
      output,
      walletPrompt: async (question: string): Promise<string> => {
        prompts.push(question);
        return answers.shift() ?? '';
      },
      connectServerUrlPrompt: async (question: string): Promise<string> => {
        prompts.push(question);
        return answers.shift() ?? '';
      },
      qrRenderer: async (): Promise<string> => '[qr]',
    });

    await handler.requestAccess({ permissionRequests });

    expect(prompts).toEqual([
      `Wallet [${DEFAULT_CLI_WALLET_URL}]: `,
      `Wallet [${DEFAULT_CLI_WALLET_URL}]: `,
      'Connect relay URL: ',
    ]);
    expect(capturedOptions?.walletUri).toBe('https://localhost:5173/connect/app');
    expect(output.text()).toContain('invalid wallet URL');
  });

  it('should remember prompted wallet URLs per handler instance', async () => {
    const walletUris: string[] = [];
    sinon.stub(WalletConnect, 'initClient').callsFake(async (options: WalletConnectClientOptions): Promise<ConnectResult | undefined> => {
      walletUris.push(options.walletUri);
      return undefined;
    });

    const firstHandlerAnswers = ['https://wallet-one.example', ''];
    const firstHandler = CliConnectHandler({
      connectServerUrl : 'https://relay.example/connect',
      walletPrompt     : async (): Promise<string> => firstHandlerAnswers.shift() ?? '',
      qrRenderer       : async (): Promise<string> => '[qr]',
    });
    const secondHandler = CliConnectHandler({
      connectServerUrl : 'https://relay.example/connect',
      walletPrompt     : async (): Promise<string> => '',
      qrRenderer       : async (): Promise<string> => '[qr]',
    });

    await firstHandler.requestAccess({ permissionRequests });
    await firstHandler.requestAccess({ permissionRequests });
    await secondHandler.requestAccess({ permissionRequests });

    expect(walletUris).toEqual([
      'https://wallet-one.example/connect/app',
      'https://wallet-one.example/connect/app',
      `${DEFAULT_CLI_WALLET_URL}/connect/app`,
    ]);
  });

  it('should reject configured invalid wallet URLs with a friendly error', async () => {
    const handler = CliConnectHandler({
      walletUrl        : 'http://',
      connectServerUrl : 'https://relay.example/connect',
      qrRenderer       : async (): Promise<string> => '[qr]',
    });

    await expect(handler.requestAccess({ permissionRequests })).rejects.toThrow('@enbox/cli: invalid wallet URL');
  });

  it('should normalize configured bare relay URLs', async () => {
    let capturedOptions: WalletConnectClientOptions | undefined;
    sinon.stub(WalletConnect, 'initClient').callsFake(async (options: WalletConnectClientOptions): Promise<ConnectResult | undefined> => {
      capturedOptions = options;
      return undefined;
    });

    const handler = CliConnectHandler({
      walletUrl        : 'https://wallet.example',
      connectServerUrl : 'my-dwn.example/connect',
      qrRenderer       : async (): Promise<string> => '[qr]',
    });

    await handler.requestAccess({ permissionRequests });

    expect(capturedOptions?.connectServerUrl).toBe('https://my-dwn.example/connect');
  });

  it('should reject configured invalid relay URLs with a friendly error', async () => {
    const handler = CliConnectHandler({
      walletUrl        : 'https://wallet.example',
      connectServerUrl : 'http://',
      qrRenderer       : async (): Promise<string> => '[qr]',
    });

    await expect(handler.requestAccess({ permissionRequests })).rejects.toThrow('@enbox/cli: invalid connect relay URL');
  });

  it('should reject configured non-http(s) wallet URLs with a friendly error', async () => {
    const handler = CliConnectHandler({
      walletUrl        : 'ftp://wallet.example',
      connectServerUrl : 'https://relay.example/connect',
      qrRenderer       : async (): Promise<string> => '[qr]',
    });

    await expect(handler.requestAccess({ permissionRequests })).rejects.toThrow('@enbox/cli: invalid wallet URL');
  });

  it('should reject configured non-http(s) relay URLs with a friendly error', async () => {
    const handler = CliConnectHandler({
      walletUrl        : 'https://wallet.example',
      connectServerUrl : 'ftp://relay.example/connect',
      qrRenderer       : async (): Promise<string> => '[qr]',
    });

    await expect(handler.requestAccess({ permissionRequests })).rejects.toThrow('@enbox/cli: invalid connect relay URL');
  });

  it('should accept configured http URLs for local development', async () => {
    let capturedOptions: WalletConnectClientOptions | undefined;
    sinon.stub(WalletConnect, 'initClient').callsFake(async (options: WalletConnectClientOptions): Promise<ConnectResult | undefined> => {
      capturedOptions = options;
      return undefined;
    });

    const handler = CliConnectHandler({
      walletUrl        : 'http://localhost:5173',
      connectServerUrl : 'http://localhost:3000/connect',
      qrRenderer       : async (): Promise<string> => '[qr]',
    });

    await handler.requestAccess({ permissionRequests });

    expect(capturedOptions?.walletUri).toBe('http://localhost:5173/connect/app');
    expect(capturedOptions?.connectServerUrl).toBe('http://localhost:3000/connect');
  });

  it('should re-prompt non-http(s) prompted wallet URLs', async () => {
    let capturedOptions: WalletConnectClientOptions | undefined;
    sinon.stub(WalletConnect, 'initClient').callsFake(async (options: WalletConnectClientOptions): Promise<ConnectResult | undefined> => {
      capturedOptions = options;
      return undefined;
    });
    sinon.stub(globalThis, 'fetch').rejects(new Error('offline'));

    const prompts: string[] = [];
    const answers = ['ftp://wallet.example', 'localhost:5173', 'https://relay.example/connect'];
    const output = createWritableBuffer();
    const handler = CliConnectHandler({
      output,
      walletPrompt: async (question: string): Promise<string> => {
        prompts.push(question);
        return answers.shift() ?? '';
      },
      connectServerUrlPrompt: async (question: string): Promise<string> => {
        prompts.push(question);
        return answers.shift() ?? '';
      },
      qrRenderer: async (): Promise<string> => '[qr]',
    });

    await handler.requestAccess({ permissionRequests });

    expect(prompts).toEqual([
      `Wallet [${DEFAULT_CLI_WALLET_URL}]: `,
      `Wallet [${DEFAULT_CLI_WALLET_URL}]: `,
      'Connect relay URL: ',
    ]);
    expect(capturedOptions?.walletUri).toBe('https://localhost:5173/connect/app');
    expect(output.text()).toContain('invalid wallet URL');
  });

  it('should ignore a non-http(s) relay URL in the well-known document and prompt instead', async () => {
    const { capturedOptions, output } = await runWellKnownConnect({
      response               : jsonWellKnownResponse('ftp://relay.example/connect'),
      connectServerUrlPrompt : async (): Promise<string> => 'https://relay.example/connect',
    });

    expect(capturedOptions?.connectServerUrl).toBe('https://relay.example/connect');
    expect(output.text()).toContain('ignoring invalid connect relay URL');
  });

  it('should normalize bare prompted relay hosts and re-prompt invalid relay URLs', async () => {
    let capturedOptions: WalletConnectClientOptions | undefined;
    sinon.stub(WalletConnect, 'initClient').callsFake(async (options: WalletConnectClientOptions): Promise<ConnectResult | undefined> => {
      capturedOptions = options;
      return undefined;
    });
    sinon.stub(globalThis, 'fetch').rejects(new Error('offline'));

    const prompts: string[] = [];
    const answers = ['http://', 'my-dwn.example/connect'];
    const output = createWritableBuffer();
    const handler = CliConnectHandler({
      output,
      walletUrl              : 'https://wallet.example',
      connectServerUrlPrompt : async (question: string): Promise<string> => {
        prompts.push(question);
        return answers.shift() ?? '';
      },
      qrRenderer: async (): Promise<string> => '[qr]',
    });

    await handler.requestAccess({ permissionRequests });

    expect(prompts).toEqual([
      'Connect relay URL: ',
      'Connect relay URL: ',
    ]);
    expect(capturedOptions?.connectServerUrl).toBe('https://my-dwn.example/connect');
    expect(output.text()).toContain('invalid connect relay URL');
  });

  it('should use a provider-supplied relay URL before prompting', async () => {
    let capturedOptions: WalletConnectClientOptions | undefined;
    sinon.stub(WalletConnect, 'initClient').callsFake(async (options: WalletConnectClientOptions): Promise<ConnectResult | undefined> => {
      capturedOptions = options;
      return undefined;
    });

    const handler = CliConnectHandler({
      walletUrl                : 'https://wallet.example',
      connectServerUrlProvider : async (): Promise<string> => 'provider-dwn.example/connect',
      connectServerUrlPrompt   : async (): Promise<string> => { throw new Error('should not prompt'); },
      qrRenderer               : async (): Promise<string> => '[qr]',
    });

    await handler.requestAccess({ permissionRequests });

    expect(capturedOptions?.connectServerUrl).toBe('https://provider-dwn.example/connect');
  });

  it('should resolve the connect relay from the wallet well-known document', async () => {
    const { capturedOptions, fetchStub, output } = await runWellKnownConnect({
      walletUrl : 'https://wallet.example/connect/app',
      response  : jsonWellKnownResponse('https://dwn.example/connect'),
    });

    expect(fetchStub.firstCall.args[0]).toBe(`https://wallet.example${WALLET_WELL_KNOWN_PATH}`);
    expect(capturedOptions?.connectServerUrl).toBe('https://dwn.example/connect');
    expect(output.text()).toContain('Using connect relay from wallet: https://dwn.example/connect');
  });

  it('should fall back to prompting when the well-known document is missing', async () => {
    const { capturedOptions } = await runWellKnownConnect({
      response               : new Response('not found', { status: 404 }),
      connectServerUrlPrompt : async (): Promise<string> => 'https://relay.example/connect',
    });

    expect(capturedOptions?.connectServerUrl).toBe('https://relay.example/connect');
  });

  it('should canonicalize uppercase scheme/host and default port from the wallet well-known document', async () => {
    const { capturedOptions, output } = await runWellKnownConnect({
      response: jsonWellKnownResponse('HTTPS://DWN.EXAMPLE:443/connect'),
    });

    expect(capturedOptions?.connectServerUrl).toBe('https://dwn.example/connect');
    expect(output.text()).toContain('Using connect relay from wallet: https://dwn.example/connect');
  });

  it('should reject a well-known relay URL containing ASCII control characters without printing it', async () => {
    const { capturedOptions, output } = await runWellKnownConnect({
      response               : jsonWellKnownResponse('https://dwn.example/co\nnnect\r\tINJECTED'),
      connectServerUrlPrompt : async (): Promise<string> => 'https://relay.example/connect',
    });

    expect(capturedOptions?.connectServerUrl).toBe('https://relay.example/connect');
    expect(output.text()).toContain('ignoring invalid connect relay URL');
    expect(output.text()).not.toContain('INJECTED');
  });

  it('should ignore an invalid relay URL in the well-known document and prompt instead', async () => {
    const { capturedOptions, output } = await runWellKnownConnect({
      response               : jsonWellKnownResponse('http://'),
      connectServerUrlPrompt : async (): Promise<string> => 'https://relay.example/connect',
    });

    expect(capturedOptions?.connectServerUrl).toBe('https://relay.example/connect');
    expect(output.text()).toContain('ignoring invalid connect relay URL');
  });

  it('should default the requested session TTL to one hour', async () => {
    let capturedOptions: WalletConnectClientOptions | undefined;
    sinon.stub(WalletConnect, 'initClient').callsFake(async (options: WalletConnectClientOptions): Promise<ConnectResult | undefined> => {
      capturedOptions = options;
      return undefined;
    });

    const handler = CliConnectHandler({
      walletUrl        : 'https://wallet.example',
      connectServerUrl : 'https://relay.example/connect',
      qrRenderer       : async (): Promise<string> => '[qr]',
    });

    await handler.requestAccess({ permissionRequests });

    expect(capturedOptions?.requestedSessionTtlSeconds).toBe(DEFAULT_CLI_SESSION_TTL_SECONDS);
    expect(DEFAULT_CLI_SESSION_TTL_SECONDS).toBe(60 * 60);
  });
});

type TestRelay = {
  close: () => Promise<void>;
  requestReads: () => number;
  tokenReads: () => number;
  url: string;
};

type StoredRelayEntry = {
  consumed: boolean;
  value: string;
};

async function createTestRelay(): Promise<TestRelay> {
  const requests = new Map<string, StoredRelayEntry>();
  const handshakes = new Map<string, Jwk>();
  const tokens = new Map<string, StoredRelayEntry>();
  let requestReadCount = 0;
  let tokenReadCount = 0;
  let nextRequestId = 0;
  let baseUrl = '';

  const server = createServer((request: IncomingMessage, response: ServerResponse): void => {
    void handleRelayRequest({
      baseUrl,
      handshakes,
      request,
      requests,
      response,
      tokens,
      nextRequestId: (): string => {
        nextRequestId += 1;
        return `request-${nextRequestId}`;
      },
      incrementRequestReads : (): void => { requestReadCount += 1; },
      incrementTokenReads   : (): void => { tokenReadCount += 1; },
    }).catch((error: unknown): void => {
      writeResponse(response, 500, error instanceof Error ? error.message : String(error));
    });
  });

  await listen(server);
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    url          : baseUrl,
    requestReads : (): number => requestReadCount,
    tokenReads   : (): number => tokenReadCount,
    close        : (): Promise<void> => close(server),
  };
}

async function handleRelayRequest({
  baseUrl,
  handshakes,
  request,
  requests,
  response,
  tokens,
  nextRequestId,
  incrementRequestReads,
  incrementTokenReads,
}: {
  baseUrl: string;
  handshakes: Map<string, Jwk>;
  request: IncomingMessage;
  requests: Map<string, StoredRelayEntry>;
  response: ServerResponse;
  tokens: Map<string, StoredRelayEntry>;
  nextRequestId: () => string;
  incrementRequestReads: () => void;
  incrementTokenReads: () => void;
}): Promise<void> {
  const url = new URL(request.url ?? '/', baseUrl);

  if (request.method === 'POST' && url.pathname === '/connect/par') {
    const body = JSON.parse(await readRequestBody(request)) as { request?: string };
    if (body.request === undefined) {
      writeResponse(response, 400, 'missing request');
      return;
    }

    const requestId = nextRequestId();
    requests.set(requestId, { consumed: false, value: body.request });
    writeJson(response, {
      request_uri : `${baseUrl}/connect/authorize/${requestId}.jwt`,
      expires_in  : 600,
    });
    return;
  }

  const authorizeMatch = url.pathname.match(/^\/connect\/authorize\/([^/]+)\.jwt$/);
  if (request.method === 'GET' && authorizeMatch !== null) {
    const requestId = authorizeMatch[1];
    const stored = requests.get(requestId);
    if (stored === undefined || stored.consumed) {
      writeResponse(response, 404, 'not found');
      return;
    }

    stored.consumed = true;
    incrementRequestReads();
    writeResponse(response, 200, stored.value, 'application/jwt');
    return;
  }

  if (request.method === 'POST' && url.pathname === '/connect/handshake') {
    const body = JSON.parse(await readRequestBody(request)) as { state?: string; walletEpk?: Jwk };
    if (body.state === undefined || body.walletEpk === undefined) {
      writeResponse(response, 400, 'missing handshake');
      return;
    }

    handshakes.set(body.state, body.walletEpk);
    writeJson(response, { ok: true });
    return;
  }

  const handshakeMatch = url.pathname.match(/^\/connect\/handshake\/([^/]+)$/);
  if (request.method === 'GET' && handshakeMatch !== null) {
    const state = decodeURIComponent(handshakeMatch[1]);
    const walletEpk = handshakes.get(state);
    if (walletEpk === undefined) {
      writeJson(response, { ready: false });
      return;
    }

    writeJson(response, { ready: true, walletEpk });
    return;
  }

  if (request.method === 'POST' && url.pathname === '/connect/callback') {
    const body = new URLSearchParams(await readRequestBody(request));
    const state = body.get('state');
    const idToken = body.get('id_token');
    if (state === null || idToken === null) {
      writeResponse(response, 400, 'missing response');
      return;
    }

    tokens.set(state, { consumed: false, value: idToken });
    writeResponse(response, 200, 'ok');
    return;
  }

  const tokenMatch = url.pathname.match(/^\/connect\/token\/([^/]+)\.jwt$/);
  if (request.method === 'GET' && tokenMatch !== null) {
    const state = tokenMatch[1];
    const stored = tokens.get(state);
    if (stored === undefined || stored.consumed) {
      writeResponse(response, 404, 'not found');
      return;
    }

    stored.consumed = true;
    incrementTokenReads();
    writeResponse(response, 200, stored.value, 'application/jwt');
    return;
  }

  writeResponse(response, 404, 'not found');
}

async function readRequestBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    request.on('data', (chunk: Buffer | string): void => {
      body += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    });
    request.on('end', (): void => { resolve(body); });
    request.on('error', (error: Error): void => { reject(error); });
  });
}

function writeJson(response: ServerResponse, body: unknown): void {
  writeResponse(response, 200, JSON.stringify(body), 'application/json');
}

function writeResponse(response: ServerResponse, statusCode: number, body: string, contentType = 'text/plain'): void {
  response.writeHead(statusCode, { 'Content-Type': contentType });
  response.end(body);
}

async function listen(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', (error: Error): void => { reject(error); });
    server.listen(0, '127.0.0.1', (): void => { resolve(); });
  });
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error?: Error): void => {
      if (error !== undefined) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

function createConnectResult(
  delegateGrants: ConnectResult['delegateGrants'],
  overrides: Partial<ConnectResult> = {},
): ConnectResult {
  return {
    delegatePortableDid: { uri: delegateDid, document: {}, metadata: {} },
    connectedDid,
    delegateGrants,
    ...overrides,
  };
}

function createGrant({
  grantId = 'grant-1',
  grantee = delegateDid,
  scope,
}: {
  grantId?: string;
  grantee?: string;
  scope: PermissionScope;
}): ConnectResult['delegateGrants'][number] {
  return {
    recordId    : grantId,
    contextId   : grantId,
    encodedData : Convert.object({
      dateExpires : '2040-01-01T00:00:00.000000Z',
      delegated   : true,
      scope,
    }).toBase64Url(),
    descriptor: {
      interface   : DwnInterfaceName.Records,
      method      : DwnMethodName.Write,
      module      : 'https://identity.foundation/dwn/permissions',
      modulePath  : 'grant',
      recipient   : grantee,
      dateCreated : '2026-01-01T00:00:00.000000Z',
      dataFormat  : 'application/json',
      dataCid     : 'bafytest',
      dataSize    : 100,
    },
    authorization: {
      signature: {
        signatures: [{
          protected: Convert.object({ kid: `${connectedDid}#key-1` }).toBase64Url(),
        }],
      },
    },
  };
}

function createWritableBuffer(): Writable & { text(): string } {
  let text = '';
  return {
    write(chunk: string | Uint8Array): boolean {
      text += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      return true;
    },
    text(): string {
      return text;
    },
  } as Writable & { text(): string };
}

function jsonWellKnownResponse(connectServerUrl: string): Response {
  return new Response(JSON.stringify({ connectServerUrl }), {
    status  : 200,
    headers : { 'Content-Type': 'application/json' },
  });
}

async function runWellKnownConnect({
  response,
  walletUrl = 'https://wallet.example',
  connectServerUrlPrompt = async (): Promise<string> => { throw new Error('should not prompt'); },
}: {
  response: Response;
  walletUrl?: string;
  connectServerUrlPrompt?: () => Promise<string>;
}): Promise<{
  capturedOptions: WalletConnectClientOptions | undefined;
  fetchStub: sinon.SinonStub;
  output: Writable & { text(): string };
}> {
  let capturedOptions: WalletConnectClientOptions | undefined;
  sinon.stub(WalletConnect, 'initClient').callsFake(async (options: WalletConnectClientOptions): Promise<ConnectResult | undefined> => {
    capturedOptions = options;
    return undefined;
  });
  const fetchStub = sinon.stub(globalThis, 'fetch').resolves(response);
  const output = createWritableBuffer();
  const handler = CliConnectHandler({
    output,
    walletUrl,
    connectServerUrlPrompt,
    qrRenderer: async (): Promise<string> => '[qr]',
  });

  await handler.requestAccess({ permissionRequests });
  return { capturedOptions, fetchStub, output };
}
