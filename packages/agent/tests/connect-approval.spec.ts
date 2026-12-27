import type { DidResolutionResult } from '@enbox/dids';
import type { ConnectApproval, ConnectPermissionRequest, ConnectRequest } from '@enbox/connect';
import type { RecordsPermissionScope, RecordsQueryReplyEntry } from '@enbox/dwn-sdk-js';

import sinon from 'sinon';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';

import { createLocalDwnRpc } from './utils/local-dwn-rpc-shim.js';
import { PlatformAgentTestHarness } from '../src/test-harness.js';
import { TestAgent } from './utils/test-agent.js';
import { testDwnUrl } from './utils/test-config.js';

import { X25519 } from '@enbox/crypto';
import { type BearerDid, DidDht, DidJwk } from '@enbox/dids';
import { Convert, logger } from '@enbox/common';
import { DwnInterfaceName, DwnMethodName, EncryptionModule, Modules } from '@enbox/dwn-sdk-js';
import { randomToken, verifyOwnerAuthenticationProof } from '@enbox/connect';

import { AgentPermissionsApi, DwnInterface, DwnPermissionGrant } from '../src/index.js';
import {
  CONNECT_SESSION_DEFAULT_TTL_SECONDS,
  CONNECT_SESSION_MAX_TTL_SECONDS,
  type ConnectApprovalProgressPhase,
  type ConnectApprovalRequest,
  ConnectCeremony,
  createConnectSessionMetadata,
  createPermissionGrants,
  executeConnectApproval,
} from '../src/connect-approval.js';

import type { BearerIdentity, DwnModuleDefinition } from '../src/index.js';

function hangUntilAborted(signal: AbortSignal | undefined, onAbort?: () => void): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    const abort = (): void => {
      onAbort?.();
      reject(signal?.reason ?? new DOMException('aborted', 'AbortError'));
    };
    if (signal?.aborted) {
      abort();
    } else {
      signal?.addEventListener('abort', abort, { once: true });
    }
  });
}

describe('connect approval ceremony', () => {

  /** The real tenant (identity) of the DWN that the provider had chosen to connect */
  let providerIdentity: BearerIdentity;

  /** The delegate DID minted for wallet-minted sessions in these tests */
  let delegateBearerDid: BearerDid;

  /** The real tenant (identity) of the DWN that the provider is using and selecting */
  let providerIdentityBearerDid: BearerDid;
  const providerIdentityPortableDid = {
    uri      : 'did:dht:ksbkpsjytbm7kh6hnt3xi91t6to98zndtrrxzsqz9y87m5qztyqo',
    document : {
      '@context'         : 'https://www.w3.org/ns/did/v1',
      id                 : 'did:dht:ksbkpsjytbm7kh6hnt3xi91t6to98zndtrrxzsqz9y87m5qztyqo',
      verificationMethod : [
        {
          id   : 'did:dht:ksbkpsjytbm7kh6hnt3xi91t6to98zndtrrxzsqz9y87m5qztyqo#0',
          type : 'JsonWebKey',
          controller:
            'did:dht:ksbkpsjytbm7kh6hnt3xi91t6to98zndtrrxzsqz9y87m5qztyqo',
          publicKeyJwk: {
            crv : 'Ed25519',
            kty : 'OKP' as const,
            x   : 'VYKm2SCIV9Vz3BRy-v5R9GHz3EOJCPvZ1_gP1e3XiB0',
            kid : 'cyvOypa6k-4ffsRWcza37s5XVOh1kO9ICUeo1ZxHVM8',
            alg : 'EdDSA',
          },
        },
      ],
      authentication: [
        'did:dht:ksbkpsjytbm7kh6hnt3xi91t6to98zndtrrxzsqz9y87m5qztyqo#0',
      ],
      assertionMethod: [
        'did:dht:ksbkpsjytbm7kh6hnt3xi91t6to98zndtrrxzsqz9y87m5qztyqo#0',
      ],
      capabilityDelegation: [
        'did:dht:ksbkpsjytbm7kh6hnt3xi91t6to98zndtrrxzsqz9y87m5qztyqo#0',
      ],
      capabilityInvocation: [
        'did:dht:ksbkpsjytbm7kh6hnt3xi91t6to98zndtrrxzsqz9y87m5qztyqo#0',
      ],
    },
    metadata    : {},
    privateKeys : [
      {
        crv : 'Ed25519',
        d   : 'hdSIwbQwVD-fNOVEgt-k3mMl44Ip1iPi58Ex6VDGxqY',
        kty : 'OKP' as const,
        x   : 'VYKm2SCIV9Vz3BRy-v5R9GHz3EOJCPvZ1_gP1e3XiB0',
        kid : 'cyvOypa6k-4ffsRWcza37s5XVOh1kO9ICUeo1ZxHVM8',
        alg : 'EdDSA',
      },
    ],
  };

  const permissionGrants: any[] = [
    {
      reply   : { status: { code: 202, detail: 'Accepted' } },
      message : {
        recordId   : 'bafyreifzveddv32ea3tzybpgphxvdvmk2qtgdi7ykt5atgo76m426jqp3m',
        descriptor : {
          interface  : 'Records',
          method     : 'Write',
          module     : 'https://identity.foundation/dwn/permissions',
          modulePath : 'grant',
          recipient:
            'did:dht:pfm8f6w57srtci1k3spp73dqgk5eo3afkimtyi4zcqc5hg1ui5mo',
          dataCid:
            'bafkreibesnbudco6hhuj5m4lc3jktvd2pd4ew4uypsiq66xxuaec4jwt7e',
          dataSize         : 156,
          dateCreated      : '2024-08-02T06:36:37.675594Z',
          messageTimestamp : '2024-08-02T06:36:37.675594Z',
          dataFormat       : 'application/json',
        },
        contextId:
          'bafyreifzveddv32ea3tzybpgphxvdvmk2qtgdi7ykt5atgo76m426jqp3m',
        authorization: {
          signature: {
            payload:
              'eyJyZWNvcmRJZCI6ImJhZnlyZWlmenZlZGR2MzJlYTN0enlicGdwaHh2ZHZtazJxdGdkaTd5a3Q1YXRnbzc2bTQyNmpxcDNtIiwiZGVzY3JpcHRvckNpZCI6ImJhZnlyZWlid3Y1ajVhbHlmbmV0Mmh6NTNoYWRsZnF6eG1vNzVsZHYyeml5cGp4enlmN2ZuZWMyYnV1IiwiY29udGV4dElkIjoiYmFmeXJlaWZ6dmVkZHYzMmVhM3R6eWJwZ3BoeHZkdm1rMnF0Z2RpN3lrdDVhdGdvNzZtNDI2anFwM20ifQ',
            signatures: [
              {
                protected:
                  'eyJraWQiOiJkaWQ6ZGh0OjFxbmdkZ2RlMzE2NHB1MTU3eDRyZWlqcWlzYm1yN2R4OG5raWNpOXltdG56ZWsxaWJpMXkjMCIsImFsZyI6IkVkRFNBIn0',
                signature:
                  '7xiNZGsb8dlom2tCSdjUQgkBsAm6XSRt6i4cNS6NDDSkCGjVr79TB7tF5VQdtwMJCrDpKtSmXQ0eEN4j2dWMAQ',
              },
            ],
          },
        },
      },
      messageCid: 'bafyreievjytxn2qbfwg4fthnsrjnob3mm2j2haar6revl723v7q2up5g5i',
    },
  ];

  const moduleDefinition: DwnModuleDefinition = {
    module    : 'http://profile-module.xyz',
    published : true,
    types     : {
      profile: {
        schema      : 'http://profile-module.xyz/schema/profile',
        dataFormats : ['application/json'],
      },
    },
    structure: {
      profile: {
        $actions: [
          {
            who : 'anyone',
            can : ['create', 'update'],
          },
        ],
      },
    },
  };

  const permissionScopes: RecordsPermissionScope[] = [
    {
      interface : 'Records' as any,
      method    : 'Write' as any,
      module    : 'http://profile-module.xyz',
    },
    {
      interface : 'Records' as any,
      method    : 'Delete' as any,
      module    : 'http://profile-module.xyz',
    },
    {
      interface : 'Records' as any,
      method    : 'Read' as any,
      module    : 'http://profile-module.xyz',
    },
  ];

  let testHarness: PlatformAgentTestHarness;

  /** Builds the ceremony request the way a kernel `ConnectRequest` supplies it. */
  function approvalRequest(overrides: Partial<ConnectApprovalRequest> = {}): ConnectApprovalRequest {
    return {
      appName            : 'Sample App',
      permissionRequests : [{ moduleDefinition, permissionScopes }],
      ...overrides,
    };
  }

  beforeAll(async () => {
    providerIdentityBearerDid = await DidDht.import({
      portableDid: providerIdentityPortableDid,
    });
    sinon.stub(DidDht, 'create').resolves(providerIdentityBearerDid);
    testHarness = await PlatformAgentTestHarness.setup({
      agentClass  : TestAgent,
      agentStores : 'memory',
    });
    await testHarness.createAgentDid();
    sinon.restore();

    providerIdentity = await testHarness.createIdentity({
      name        : 'MrProvider',
      testDwnUrls : [testDwnUrl],
    });

    delegateBearerDid = await DidJwk.create();
  });

  afterAll(async () => {
    sinon.restore();
    await testHarness.clearStorage();
    await testHarness.closeStorage();
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('createPermissionGrants', () => {
    it('should create permission grants for each requested scope with shared session metadata', async () => {
      sinon.stub(testHarness.agent.dwn, 'getRemoteDwnEndpointUrls').resolves(['https://dwn.example']);
      sinon.stub(testHarness.agent.rpc, 'sendDwnRequest').resolves({
        status: { code: 202, detail: 'Accepted' },
      } as any);

      const results = await createPermissionGrants(
        providerIdentity.did.uri,
        delegateBearerDid.uri,
        testHarness.agent,
        permissionScopes
      );
      const scopesRequested = permissionScopes.length;
      expect(results).toHaveLength(scopesRequested);
      expect(typeof results[0]).toBe('object');

      const grants = results.map((result) => DwnPermissionGrant.parse(result));
      const firstSession = grants[0].connectSession;
      expect(firstSession).toBeDefined();
      expect(firstSession?.id).toBeDefined();
      expect(firstSession?.expiresAt).not.toBe('2040-06-25T16:09:16.693356Z');
      expect(Date.parse(firstSession!.expiresAt) - Date.parse(firstSession!.createdAt))
        .toBe(CONNECT_SESSION_DEFAULT_TTL_SECONDS * 1000);

      for (const grant of grants) {
        expect(grant.connectSession?.id).toBe(firstSession?.id);
        expect(grant.dateExpires).toBe(firstSession!.expiresAt);
      }
    });

    it('should delegate Messages.Read but not Modules.Query grants', async () => {
      sinon.stub(testHarness.agent.dwn, 'getRemoteDwnEndpointUrls').resolves(['https://dwn.example']);
      sinon.stub(testHarness.agent.rpc, 'sendDwnRequest').resolves({
        status: { code: 202, detail: 'Accepted' },
      } as any);

      const [messageGrant, moduleGrant] = await createPermissionGrants(
        providerIdentity.did.uri,
        delegateBearerDid.uri,
        testHarness.agent,
        [
          {
            interface : DwnInterfaceName.Messages,
            method    : DwnMethodName.Read,
            module    : moduleDefinition.module,
          },
          {
            interface : DwnInterfaceName.Modules,
            method    : DwnMethodName.Query,
            module    : moduleDefinition.module,
          },
        ],
      );

      expect(DwnPermissionGrant.parse(messageGrant).delegated).toBe(true);
      expect(DwnPermissionGrant.parse(moduleGrant).delegated).not.toBe(true);
    });

    it('should reuse pre-resolved owner endpoints without resolving the DID again', async () => {
      const endpointResolutionStub = sinon.stub(testHarness.agent.dwn, 'getRemoteDwnEndpointUrls');
      const sendStub = sinon.stub(testHarness.agent.rpc, 'sendDwnRequest').resolves({
        status: { code: 202, detail: 'Accepted' },
      } as any);

      await createPermissionGrants(
        providerIdentity.did.uri,
        delegateBearerDid.uri,
        testHarness.agent,
        permissionScopes,
        undefined,
        ['https://resolved-dwn.example'],
      );

      expect(endpointResolutionStub.notCalled).toBe(true);
      expect(sendStub.alwaysCalledWithMatch({ dwnUrl: 'https://resolved-dwn.example' })).toBe(true);
    });

    it('should serialize permission grant writes per endpoint while sending to independent endpoints concurrently', async () => {
      const endpointUrls = ['https://dwn-a.example', 'https://dwn-b.example'];
      sinon.stub(testHarness.agent.dwn, 'getRemoteDwnEndpointUrls').resolves(endpointUrls);

      const callsByEndpoint = new Map<string, number>();
      const releaseFirstCall = new Map<string, () => void>();
      const sendStub = sinon.stub(testHarness.agent.rpc, 'sendDwnRequest').callsFake(async ({ dwnUrl, signal }) => {
        const callCount = (callsByEndpoint.get(dwnUrl) ?? 0) + 1;
        callsByEndpoint.set(dwnUrl, callCount);

        expect(signal).toBeInstanceOf(AbortSignal);
        expect(signal?.aborted).toBe(false);
        if (callCount === 1) {
          await new Promise<void>((resolve) => releaseFirstCall.set(dwnUrl, resolve));
        }
        return { status: { code: 202, detail: 'Accepted' } } as any;
      });

      const result = createPermissionGrants(
        providerIdentity.did.uri,
        delegateBearerDid.uri,
        testHarness.agent,
        permissionScopes,
      );
      while (releaseFirstCall.size < endpointUrls.length) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }

      expect(sendStub.callCount).toBe(endpointUrls.length);
      releaseFirstCall.get(endpointUrls[0])!();
      while ((callsByEndpoint.get(endpointUrls[0]) ?? 0) < 2) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
      expect(callsByEndpoint.get(endpointUrls[1])).toBe(1);

      releaseFirstCall.get(endpointUrls[1])!();
      await result;

      expect(sendStub.callCount).toBe(endpointUrls.length * permissionScopes.length);
    });

    it('should continue after a request timeout and report the failed grant', async () => {
      const batchController = new AbortController();
      const requestController = new AbortController();
      const timeoutStub = sinon.stub(AbortSignal, 'timeout');
      timeoutStub.onFirstCall().returns(batchController.signal);
      timeoutStub.onSecondCall().returns(requestController.signal);
      timeoutStub.callsFake(() => new AbortController().signal);
      let rpcCallCount = 0;
      const sendStub = sinon.stub(testHarness.agent.rpc, 'sendDwnRequest').callsFake(async ({ signal }) => {
        rpcCallCount++;
        if (rpcCallCount === 1) {
          return new Promise((_, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        }
        return { status: { code: 202, detail: 'Accepted' } } as any;
      });

      const result = createPermissionGrants(
        providerIdentity.did.uri,
        delegateBearerDid.uri,
        testHarness.agent,
        permissionScopes,
        undefined,
        ['https://dwn.example'],
      );
      while (!sendStub.called) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
      requestController.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));

      await expect(result).rejects.toThrow(
        'Could not send permission grant to any DWN endpoint: grant 1 ' +
        '(Records.Write, module http://profile-module.xyz); ' +
        'https://dwn.example failed: permission grant request timed out after 10000ms',
      );
      expect(sendStub.callCount).toBe(permissionScopes.length);
      expect(timeoutStub.firstCall.args[0]).toBe(20_000);
      expect(timeoutStub.secondCall.args[0]).toBe(10_000);
    });

    it('should succeed when endpoints have complementary grant failures', async () => {
      const endpointA = 'https://dwn-a.example';
      const endpointB = 'https://dwn-b.example';
      sinon.stub(testHarness.agent.dwn, 'getRemoteDwnEndpointUrls').resolves([endpointA, endpointB]);
      const callsByEndpoint = new Map<string, number>();
      const sendStub = sinon.stub(testHarness.agent.rpc, 'sendDwnRequest').callsFake(async ({ dwnUrl }) => {
        const callCount = (callsByEndpoint.get(dwnUrl) ?? 0) + 1;
        callsByEndpoint.set(dwnUrl, callCount);
        if ((dwnUrl === endpointA && callCount === 1) || (dwnUrl === endpointB && callCount === 2)) {
          throw new TypeError('fetch failed');
        }
        return { status: { code: 202, detail: 'Accepted' } } as any;
      });

      const grants = await createPermissionGrants(
        providerIdentity.did.uri,
        delegateBearerDid.uri,
        testHarness.agent,
        permissionScopes,
      );

      expect(grants).toHaveLength(permissionScopes.length);
      expect(sendStub.callCount).toBe(2 * permissionScopes.length);
      expect(callsByEndpoint.get(endpointA)).toBe(permissionScopes.length);
      expect(callsByEndpoint.get(endpointB)).toBe(permissionScopes.length);
    });

    it('should apply one bounded deadline to the complete permission grant batch', async () => {
      const batchController = new AbortController();
      const timeoutStub = sinon.stub(AbortSignal, 'timeout');
      timeoutStub.onFirstCall().returns(batchController.signal);
      timeoutStub.callsFake(() => new AbortController().signal);
      const sendStub = sinon.stub(testHarness.agent.rpc, 'sendDwnRequest').callsFake(async ({ signal }) =>
        new Promise((_, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        })
      );

      const result = createPermissionGrants(
        providerIdentity.did.uri,
        delegateBearerDid.uri,
        testHarness.agent,
        permissionScopes,
        undefined,
        ['https://dwn.example'],
      );
      while (!sendStub.called) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
      batchController.abort(new DOMException('Permission grant batch timed out', 'TimeoutError'));

      await expect(result).rejects.toThrow('permission grant batch timed out after 20000ms');
      expect(timeoutStub.firstCall.args[0]).toBe(20_000);
      expect(sendStub.callCount).toBe(1);
    });

    it('should finish promptly after quorum tail grace when a secondary endpoint hangs', async () => {
      const healthyUrl = 'https://dwn-healthy.example';
      const hangingUrl = 'https://dwn-hanging.example';
      let hangingAborted = false;

      sinon.stub(testHarness.agent.rpc, 'sendDwnRequest').callsFake(async ({ dwnUrl, signal }) => {
        if (dwnUrl === hangingUrl) {
          return hangUntilAborted(signal, () => { hangingAborted = true; });
        }
        return { status: { code: 202, detail: 'Accepted' } } as any;
      });

      const start = Date.now();
      const grants = await createPermissionGrants(
        providerIdentity.did.uri,
        delegateBearerDid.uri,
        testHarness.agent,
        permissionScopes,
        undefined,
        [healthyUrl, hangingUrl],
      );
      const elapsed = Date.now() - start;

      expect(grants).toHaveLength(permissionScopes.length);
      expect(hangingAborted).toBe(true);
      // Healthy endpoint finishes immediately; quorum tail grace aborts the hung
      // secondary endpoint at ~1.5 s instead of stalling for the 20 s batch budget.
      expect(elapsed).toBeLessThan(5_000);
    }, 15_000);

    it('should resolve remote endpoints before creating local permission grants', async () => {
      sinon.stub(testHarness.agent.dwn, 'getRemoteDwnEndpointUrls')
        .rejects(new Error('DID does not advertise a #dwn service'));
      const createGrant = sinon.stub(AgentPermissionsApi.prototype, 'createGrant');

      await expect(createPermissionGrants(
        providerIdentity.did.uri,
        delegateBearerDid.uri,
        testHarness.agent,
        permissionScopes,
      )).rejects.toThrow('DID does not advertise a #dwn service');

      expect(createGrant.notCalled).toBe(true);
    });

    it('should reject obsolete read-like record grant scopes', async () => {
      for (const method of ['Query', 'Subscribe', 'Count']) {
        await expect(createPermissionGrants(
          providerIdentity.did.uri,
          delegateBearerDid.uri,
          testHarness.agent,
          [{
            interface : 'Records' as any,
            method    : method as any,
            module    : 'http://profile-module.xyz',
          }]
        )).rejects.toThrow(`Records.${method} grants are not supported by connect`);
      }
    });

    it('should reject delegated module configure scopes', async () => {
      await expect(createPermissionGrants(
        providerIdentity.did.uri,
        delegateBearerDid.uri,
        testHarness.agent,
        [{
          interface : 'Modules' as any,
          method    : 'Configure' as any,
          module    : 'http://profile-module.xyz',
        }]
      )).rejects.toThrow('Modules.Configure cannot be delegated through connect');
    });
  });

  describe('createConnectSessionMetadata', () => {
    it('should bound connect session display metadata', () => {
      const session = createConnectSessionMetadata({
        id             : 's'.repeat(200),
        appName        : 'a'.repeat(200),
        appIcon        : `https://example.com/${'i'.repeat(3000)}`,
        transport      : 'postMessage',
        clientMetadata : {
          origin    : `https://${'o'.repeat(600)}.example`,
          userAgent : 'u'.repeat(600),
          platform  : 'p'.repeat(200),
          language  : 'l'.repeat(100),
          languages : Array.from({ length: 20 }, (_, index) => `language-${index}-${'x'.repeat(80)}`),
          timezone  : 't'.repeat(200),
        },
      });

      expect(session.id).toHaveLength(128);
      expect(session.appName).toHaveLength(128);
      expect(session.appIcon).toHaveLength(2048);
      expect(session.origin).toHaveLength(512);
      expect(session.userAgent).toHaveLength(512);
      expect(session.platform).toHaveLength(128);
      expect(session.language).toHaveLength(64);
      expect(session.languages).toHaveLength(16);
      expect(session.languages?.every((language) => language.length <= 64)).toBe(true);
      expect(session.timezone).toHaveLength(128);
      expect(session.transport).toBe('postMessage');
    });
  });

  describe('executeConnectApproval', () => {
    it('rejects old and mixed module permission fields before approval side effects', async () => {
      const definition = { module: 'https://example.com/modules/cutover-approval', published: false, types: {}, structure: {} };
      const request = { moduleDefinition: definition, permissionScopes: [] };
      const process = sinon.spy(testHarness.agent, 'processDwnRequest');
      const grants = sinon.spy(ConnectCeremony, 'createPermissionGrants');
      const delegate = sinon.spy(DidJwk, 'create');
      for (const invalid of [
        { protocolDefinition: definition, permissionScopes: [] },
        { ...request, protocolDefinition: definition },
        { ...request, moduleDefinition: { ...definition, protocol: definition.module } },
        { ...request, permissionScopes: [{ interface: 'Records', method: 'Read', module: definition.module, protocol: definition.module }] },
        { ...request, permissionScopes: [{ interface: 'Protocols', method: 'Query', module: definition.module }] },
      ]) {
        await expect(executeConnectApproval({
          agent       : testHarness.agent,
          providerDid : providerIdentity.did.uri,
          transport   : 'relay',
          request     : { appName: 'Cutover', permissionRequests: [invalid] as unknown as ConnectPermissionRequest[] },
        })).rejects.toThrow();
      }
      expect(process.called).toBe(false);
      expect(grants.called).toBe(false);
      expect(delegate.called).toBe(false);
    });

    it('should reject delegated Modules/Configure scopes upfront before delegate DID or DWN mutations', async () => {
      const processSpy = sinon.spy(testHarness.agent, 'processDwnRequest');
      const rpcSendSpy = sinon.spy(testHarness.agent.rpc, 'sendDwnRequest');
      const delegateCreateSpy = sinon.spy(DidJwk, 'create');

      const otherModule: DwnModuleDefinition = {
        module    : 'https://example.com/modules/upfront-scope-check',
        published : false,
        types     : { item: { schema: 'https://example.com/schemas/item', dataFormats: ['application/json'] } },
        structure : { item: {} },
      };

      await expect(executeConnectApproval({
        agent       : testHarness.agent,
        providerDid : providerIdentity.did.uri,
        transport   : 'relay',
        request     : approvalRequest({
          permissionRequests: [
            {
              moduleDefinition,
              permissionScopes: [{
                interface : DwnInterfaceName.Records,
                method    : DwnMethodName.Read,
                module    : moduleDefinition.module,
              }],
            },
            {
              moduleDefinition : otherModule,
              permissionScopes : [
                {
                  interface : DwnInterfaceName.Records,
                  method    : DwnMethodName.Read,
                  module    : otherModule.module,
                },
                {
                  interface : DwnInterfaceName.Modules,
                  method    : DwnMethodName.Configure,
                  module    : otherModule.module,
                },
              ],
            },
          ],
        }),
      })).rejects.toThrow('Modules.Configure cannot be delegated through connect');

      expect(processSpy.callCount).toBe(0);
      expect(rpcSendSpy.callCount).toBe(0);
      expect(delegateCreateSpy.callCount).toBe(0);
    });

    it('should reject duplicate module URIs upfront when no uses dependencies are declared', async () => {
      const processSpy = sinon.spy(testHarness.agent, 'processDwnRequest');
      const rpcSendSpy = sinon.spy(testHarness.agent.rpc, 'sendDwnRequest');
      const delegateCreateSpy = sinon.spy(DidJwk, 'create');

      await expect(executeConnectApproval({
        agent       : testHarness.agent,
        providerDid : providerIdentity.did.uri,
        transport   : 'relay',
        request     : approvalRequest({
          permissionRequests: [
            {
              moduleDefinition,
              permissionScopes: [{
                interface : DwnInterfaceName.Records,
                method    : DwnMethodName.Read,
                module    : moduleDefinition.module,
              }],
            },
            {
              moduleDefinition : { ...moduleDefinition },
              permissionScopes : [{
                interface : DwnInterfaceName.Records,
                method    : DwnMethodName.Write,
                module    : moduleDefinition.module,
              }],
            },
          ],
        }),
      })).rejects.toThrow(`Connect contains duplicate module '${moduleDefinition.module}'.`);

      expect(processSpy.callCount).toBe(0);
      expect(rpcSendSpy.callCount).toBe(0);
      expect(delegateCreateSpy.callCount).toBe(0);
    });

    type ApprovalStubs = {
      capturedSessions: Array<{ createdAt: string; expiresAt: string }>;
      capturedDelegateDids: string[];
      createGrantsStub: sinon.SinonStub;
      revocationGrantStub: sinon.SinonStub;
    };

    /** The signed local ModulesQuery message reused for remote verification. */
    const signedModuleQuery = { descriptor: { interface: 'Modules', method: 'Query' } };

    function moduleQueryReply(definition?: DwnModuleDefinition): {
      status: { code: number; detail: string };
      entries: Array<{ descriptor: { interface: string; method: string; definition: DwnModuleDefinition } }>;
    } {
      return {
        status  : { code: 200, detail: 'OK' },
        entries : definition === undefined ? [] : [{ descriptor: { interface: 'Modules', method: 'Configure', definition } }],
      };
    }

    /**
     * Routes `agent.rpc.sendDwnRequest` the way a real endpoint would during
     * module preparation: the signed module query returns `before` on the
     * first query per endpoint and `after` on subsequent (postcondition)
     * queries; every other message (configure sends, grants) returns the
     * given status.
     */
    function stubRemoteModuleRpc(options: {
      before?: DwnModuleDefinition;
      after?: DwnModuleDefinition;
      sendStatus?: { code: number; detail: string };
    } = {}): sinon.SinonStub {
      const queriesSeen = new Map<string, number>();
      return sinon.stub(testHarness.agent.rpc, 'sendDwnRequest').callsFake(async (request: any) => {
        if (request.message === signedModuleQuery) {
          const seen = queriesSeen.get(request.dwnUrl) ?? 0;
          queriesSeen.set(request.dwnUrl, seen + 1);
          return moduleQueryReply(seen === 0 ? options.before : options.after) as any;
        }
        return { status: options.sendStatus ?? { code: 202, detail: 'Accepted' } } as any;
      });
    }

    /** Simulates a real hosted DWN while requested modules are installed locally and remotely. */
    async function stubMissingModulePreparation(
      definitions: DwnModuleDefinition[],
      options: {
        endpoints?: string[];
        otherReply?: (request: any) => Promise<{ status: { code: number; detail: string } }> | { status: { code: number; detail: string } };
      } = {},
    ): Promise<{
      installedDefinitions: Map<string, DwnModuleDefinition>;
      processDwnRequest: sinon.SinonStub;
      rpcSendDwnRequest: sinon.SinonStub;
    }> {
      const installedDefinitions = new Map<string, DwnModuleDefinition>();
      for (const definition of definitions) {
        const installedDefinition = Modules.requiresKeyAgreement(definition)
          ? await Modules.deriveAndInjectPublicEncryptionKeys(
            definition,
            await testHarness.agent.dwn.getEncryptionKeyDeriver(providerIdentity.did.uri),
          ) as DwnModuleDefinition
          : definition;
        installedDefinitions.set(definition.module, installedDefinition);
      }

      const remoteDefinitions = new Map<string, DwnModuleDefinition>();
      const processDwnRequest = sinon.stub(testHarness.agent, 'processDwnRequest').callsFake(async (request: any) => {
        const module = request.messageParams.definition?.module ?? request.messageParams.filter.module;
        if (request.messageType === DwnInterface.ModulesConfigure) {
          return {
            messageCid : '',
            reply      : { status: { code: 202, detail: 'Accepted' } },
            message    : {
              descriptor: {
                interface  : 'Modules',
                method     : 'Configure',
                definition : installedDefinitions.get(module),
              },
            },
          } as any;
        }
        return {
          messageCid : '',
          reply      : moduleQueryReply(),
          message    : { descriptor: { interface: 'Modules', method: 'Query', filter: { module } } },
        } as any;
      });
      sinon.stub(testHarness.agent.dwn, 'getRemoteDwnEndpointUrls')
        .resolves(options.endpoints ?? ['https://dwn.example/']);
      const rpcSendDwnRequest = sinon.stub(testHarness.agent.rpc, 'sendDwnRequest').callsFake(async (request: any) => {
        const descriptor = request.message?.descriptor;
        if (descriptor?.method === 'Query') {
          return moduleQueryReply(remoteDefinitions.get(descriptor.filter.module)) as any;
        }
        if (descriptor?.method === 'Configure') {
          remoteDefinitions.set(descriptor.definition.module, descriptor.definition);
          return { status: { code: 202, detail: 'Accepted' } } as any;
        }
        return options.otherReply?.(request) ?? { status: { code: 202, detail: 'Accepted' } };
      });

      return { installedDefinitions, processDwnRequest, rpcSendDwnRequest };
    }

    async function stubApprovalDependencies(
      definitions: DwnModuleDefinition[] = [moduleDefinition],
    ): Promise<ApprovalStubs> {
      const capturedSessions: Array<{ createdAt: string; expiresAt: string }> = [];
      const capturedDelegateDids: string[] = [];
      const createGrantsStub = sinon.stub(ConnectCeremony, 'createPermissionGrants').callsFake(async (
        _selectedDid,
        delegateDid,
        _agent,
        _scopes,
        connectSession,
      ): Promise<any> => {
        capturedDelegateDids.push(delegateDid);
        if (connectSession !== undefined) {
          capturedSessions.push(connectSession);
        }
        return permissionGrants.map((grant: any) => grant.message) as any;
      });
      const revocationGrantStub = sinon.stub(AgentPermissionsApi.prototype, 'createGrant').resolves({
        grant   : {} as any,
        message : { recordId: 'mock-revocation-grant-id', encodedData: btoa('{}') } as any,
      });
      sinon.stub(DidJwk, 'create').resolves(delegateBearerDid);
      await stubMissingModulePreparation(definitions);

      return { capturedDelegateDids, capturedSessions, createGrantsStub, revocationGrantStub };
    }

    /**
     * Stubs the three grant-construction seams every ceremony test needs: the
     * permission-grant creator (returns the shared `permissionGrants` message
     * fixtures unless overridden), the revocation grant creator, and the
     * delegate DID minter. Returns the stubs callers assert against.
     */
    function stubApprovalCeremony(overrides: { permissionGrants?: unknown } = {}): {
      createGrantsStub: sinon.SinonStub;
      revocationGrantStub: sinon.SinonStub;
    } {
      const createGrantsStub = sinon.stub(ConnectCeremony, 'createPermissionGrants')
        .resolves((overrides.permissionGrants ?? permissionGrants) as any);
      const revocationGrantStub = sinon.stub(AgentPermissionsApi.prototype, 'createGrant').resolves({
        grant   : {} as any,
        message : { recordId: 'mock-revocation-grant-id', encodedData: btoa('{}') } as any,
      });
      sinon.stub(DidJwk, 'create').resolves(delegateBearerDid);
      return { createGrantsStub, revocationGrantStub };
    }

    it('should mint a delegate DID with an appended X25519 key and return the ConnectApproval shape', async () => {
      const { revocationGrantStub } = await stubApprovalDependencies();

      const result = await executeConnectApproval({
        agent       : testHarness.agent,
        providerDid : providerIdentity.did.uri,
        transport   : 'relay',
        request     : approvalRequest(),
      });

      // Wallet-minted session: the delegate is the response signer and its
      // portable form carries both the Ed25519 root and the derived X25519 key.
      expect(result.delegateDid).toBe(delegateBearerDid.uri);
      expect(result.responseSigner).toBe(delegateBearerDid);
      expect(result.delegatePortableDid).toBeDefined();
      expect(result.delegatePortableDid!.uri).toBe(delegateBearerDid.uri);
      expect(result.delegatePortableDid!.privateKeys?.map((key) => key.crv)).toEqual(['Ed25519', 'X25519']);

      // The delegate grants contain the session grants plus one revocation
      // grant per session grant, and the revocation mapping references both.
      const sessionGrantCount = permissionGrants.length;
      expect(result.delegateGrants).toHaveLength(sessionGrantCount * 2);
      expect(revocationGrantStub.callCount).toBe(sessionGrantCount);
      expect(result.sessionRevocations).toEqual([{
        grantId           : permissionGrants[0].message.recordId,
        revocationGrantId : 'mock-revocation-grant-id',
      }]);

      // The approval output never carries in-band decryption keys.
      expect('delegateDecryptionKeys' in result).toBe(false);
    });

    it('snapshots approval request data before progress observers can change it', async () => {
      const original = structuredClone(approvalRequest({ clientMetadata: { origin: 'https://approved.example' } }));
      const request = {
        ...structuredClone(original),
        clientMetadata     : original.clientMetadata!,
        permissionRequests : structuredClone(original.permissionRequests),
      };
      const { createGrantsStub, capturedSessions } = await stubApprovalDependencies();
      const result = await executeConnectApproval({
        agent       : testHarness.agent, providerDid : providerIdentity.did.uri, transport   : 'relay', request,
        onProgress  : ({ phase }) => {
          if (phase === 'delegate') {
            request.clientMetadata.origin = 'https://changed.example';
            request.permissionRequests[0].permissionScopes[0].module = 'https://changed.example/module';
          }
        },
      });
      expect(createGrantsStub.firstCall.args[3]).toEqual(original.permissionRequests.flatMap(entry => entry.permissionScopes));
      expect(capturedSessions[0]).toMatchObject({ origin: 'https://approved.example' });
      expect(result.authenticationProof).toBeUndefined();
    });

    it('binds combined owner authentication to the original request while storing the verified popup origin', async () => {
      const client = await DidJwk.create();
      const responseKey = await X25519.generateKey();
      const request: ConnectRequest = {
        ...approvalRequest(),
        clientDid           : client.uri, supportedDidMethods : ['did:dht'], nonce               : randomToken(), state               : randomToken(),
        responseKey         : { kty: 'OKP', crv: 'X25519', x: responseKey.x }, reply               : { mode: 'post_message' },
        clientMetadata      : { origin: 'https://untrusted-hint.example' },
        authentication      : { version: 1, audience: 'https://login.example/', challenge: randomToken() },
      };
      const { capturedSessions, createGrantsStub, revocationGrantStub } = await stubApprovalDependencies();
      const ownerSign = sinon.spy(testHarness.agent.keyManager, 'sign');
      const result = await executeConnectApproval({
        agent                   : testHarness.agent, providerDid             : providerIdentity.did.uri, request,
        transport               : 'postMessage', verifiedRequesterOrigin : 'https://login.example',
      });
      expect(result.authenticationProof).toBeDefined();
      expect(ownerSign.calledAfter(createGrantsStub)).toBe(true);
      expect(ownerSign.calledAfter(revocationGrantStub)).toBe(true);
      expect(result.delegateGrants.length).toBeGreaterThan(0);
      expect(capturedSessions[0]).toMatchObject({ origin: 'https://login.example' });
      const resolver = { resolve: async (): Promise<DidResolutionResult> => ({
        didDocument: providerIdentity.did.document, didDocumentMetadata: {}, didResolutionMetadata: {},
      }) };
      const verified = await verifyOwnerAuthenticationProof({
        proof       : result.authenticationProof!, request, providerDid : providerIdentity.did.uri, resolver,
        expected    : { audience: 'https://login.example/', challenge: request.authentication!.challenge },
      });
      expect(verified.subject).toBe(providerIdentity.did.uri);
      await expect(verifyOwnerAuthenticationProof({
        proof       : result.authenticationProof!, providerDid : providerIdentity.did.uri, resolver,
        request     : { ...request, clientMetadata: { origin: 'https://login.example' } },
        expected    : { audience: 'https://login.example/', challenge: request.authentication!.challenge },
      })).rejects.toThrow('context-mismatch');
    });

    it('uses one approved request and origin for grants and proof despite progress-observer mutations', async () => {
      const client = await DidJwk.create();
      const responseKey = await X25519.generateKey();
      const request: ConnectRequest = {
        ...structuredClone(approvalRequest()), clientDid           : client.uri, supportedDidMethods : ['did:dht'], nonce               : randomToken(), state               : randomToken(),
        responseKey         : { kty: 'OKP', crv: 'X25519', x: responseKey.x }, reply               : { mode: 'post_message' },
        authentication      : { version: 1, audience: 'https://login.example/', challenge: randomToken() },
      };
      const original = structuredClone(request);
      const { createGrantsStub, capturedSessions } = await stubApprovalDependencies();
      const input: Parameters<typeof executeConnectApproval>[0] = {
        agent                   : testHarness.agent, providerDid             : providerIdentity.did.uri, request,
        transport               : 'postMessage', verifiedRequesterOrigin : 'https://login.example',
        onProgress              : ({ phase }) => {
          if (phase === 'delegate') {
            input.verifiedRequesterOrigin = 'https://unapproved.example';
            request.authentication!.audience = 'https://unapproved.example';
          }
          if (phase === 'permission-grants') {
            request.permissionRequests[0].permissionScopes[0].module = 'https://unapproved.example/module';
          }
        },
      };
      const result = await executeConnectApproval(input);
      expect(createGrantsStub.firstCall.args[3]).toEqual(original.permissionRequests.flatMap(entry => entry.permissionScopes));
      expect(capturedSessions[0]).toMatchObject({ origin: 'https://login.example' });
      const verified = await verifyOwnerAuthenticationProof({ proof       : result.authenticationProof!, request     : original,
        expected    : { audience: 'https://login.example/', challenge: original.authentication!.challenge },
        providerDid : providerIdentity.did.uri, resolver    : { resolve: async (): Promise<DidResolutionResult> => ({
          didDocument: providerIdentity.did.document, didDocumentMetadata: {}, didResolutionMetadata: {},
        }) } });
      expect(verified.audience).toBe('https://login.example/');
    });

    it('rejects a late owner-signing failure without claiming that previously written grants were rolled back', async () => {
      const client = await DidJwk.create();
      const responseKey = await X25519.generateKey();
      const request: ConnectRequest = {
        ...approvalRequest(),
        clientDid           : client.uri,
        supportedDidMethods : ['did:dht'],
        nonce               : randomToken(),
        state               : randomToken(),
        responseKey         : { kty: 'OKP', crv: 'X25519', x: responseKey.x },
        reply               : { mode: 'post_message' },
        authentication      : { version: 1, audience: 'https://login.example/', challenge: randomToken() },
      };
      const { createGrantsStub, revocationGrantStub } = await stubApprovalDependencies();
      // This collaborator owns grant persistence and fanout. Retain its state
      // after the later KMS failure rather than modeling a fictitious transaction.
      const writtenGrantIds = new Set<string>();
      const grantMessages: ConnectApproval['delegateGrants'] = permissionGrants.map((grant) => grant.message);
      createGrantsStub.callsFake(async (): Promise<ConnectApproval['delegateGrants']> => {
        for (const grant of grantMessages) { writtenGrantIds.add(grant.recordId); }
        return grantMessages;
      });
      const ownerSign = sinon.stub(testHarness.agent.keyManager, 'sign')
        .rejects(new Error('Owner authentication signer unavailable'));

      await expect(executeConnectApproval({
        agent                   : testHarness.agent,
        providerDid             : providerIdentity.did.uri,
        request,
        transport               : 'postMessage',
        verifiedRequesterOrigin : 'https://login.example',
      })).rejects.toThrow('Owner authentication signer unavailable');

      expect(createGrantsStub.calledOnce).toBe(true);
      expect(revocationGrantStub.callCount).toBe(permissionGrants.length);
      expect(ownerSign.calledAfter(createGrantsStub)).toBe(true);
      expect(ownerSign.calledAfter(revocationGrantStub)).toBe(true);
      expect([...writtenGrantIds]).toEqual(grantMessages.map((grant) => grant.recordId));
    });

    it('should report approval phases in order', async () => {
      await stubApprovalDependencies();
      const phases: ConnectApprovalProgressPhase[] = [];

      await executeConnectApproval({
        agent       : testHarness.agent,
        providerDid : providerIdentity.did.uri,
        transport   : 'relay',
        request     : approvalRequest(),
        onProgress  : ({ phase }) => {
          phases.push(phase);
        },
      });

      expect(phases).toEqual([
        'delegate',
        'modules',
        'permission-grants',
        'grant-keys',
        'revocations',
      ]);
    });

    it('should resolve owner DWN endpoints once and reuse them across approval phases', async () => {
      const { createGrantsStub } = await stubApprovalDependencies();
      const endpointResolutionStub = testHarness.agent.dwn.getRemoteDwnEndpointUrls as sinon.SinonStub;

      await executeConnectApproval({
        agent       : testHarness.agent,
        providerDid : providerIdentity.did.uri,
        transport   : 'relay',
        request     : approvalRequest(),
      });

      expect(endpointResolutionStub.calledOnceWith(providerIdentity.did.uri)).toBe(true);
      expect(createGrantsStub.firstCall.args[5]).toEqual(['https://dwn.example/']);
    });

    it('should execute an explicitly approved module definition replacement inside the ceremony', async () => {
      const { createGrantsStub } = stubApprovalCeremony();
      const olderDefinition = {
        ...moduleDefinition,
        types: { note: { schema: 'https://example.com/old-note' } },
      } as DwnModuleDefinition;
      const signedConfigure = {
        descriptor: {
          interface  : 'Modules',
          method     : 'Configure',
          definition : moduleDefinition,
        },
      };
      const processDwnRequest = sinon.stub(testHarness.agent, 'processDwnRequest').callsFake(async (request: any) => {
        if (request.messageType === DwnInterface.ModulesConfigure) {
          return {
            messageCid : '',
            reply      : { status: { code: 202, detail: 'Accepted' } },
            message    : signedConfigure,
          } as any;
        }
        return {
          messageCid : '',
          reply      : moduleQueryReply(olderDefinition),
          message    : signedModuleQuery,
        } as any;
      });
      sinon.stub(testHarness.agent.dwn, 'getRemoteDwnEndpointUrls').resolves(['https://dwn.example/']);
      let remoteQueryCount = 0;
      sinon.stub(testHarness.agent.rpc, 'sendDwnRequest').callsFake(async (request: any) => {
        if (request.message === signedModuleQuery) {
          remoteQueryCount++;
          return moduleQueryReply(remoteQueryCount === 1 ? olderDefinition : moduleDefinition) as any;
        }
        return { status: { code: 202, detail: 'Accepted' } } as any;
      });

      await executeConnectApproval({
        agent                   : testHarness.agent,
        providerDid             : providerIdentity.did.uri,
        transport               : 'relay',
        request                 : approvalRequest(),
        approvedModuleOverrides : [moduleDefinition.module],
      });

      expect(processDwnRequest.getCalls().filter(
        (call) => call.args[0].messageType === DwnInterface.ModulesConfigure,
      )).toHaveLength(1);
      expect(remoteQueryCount).toBe(2);
      expect(createGrantsStub.calledOnce).toBe(true);
    });

    it('should isolate a throwing progress observer and still complete the approval', async () => {
      const { revocationGrantStub } = await stubApprovalDependencies();
      const phases: ConnectApprovalProgressPhase[] = [];
      const logStub = sinon.stub(logger, 'error');

      const result = await executeConnectApproval({
        agent       : testHarness.agent,
        providerDid : providerIdentity.did.uri,
        transport   : 'relay',
        request     : approvalRequest(),
        onProgress  : ({ phase }) => {
          phases.push(phase);
          if (phase === 'modules') {
            throw new Error('observer failed');
          }
        },
      });

      expect(result.delegateDid).toBe(delegateBearerDid.uri);
      expect(revocationGrantStub.callCount).toBe(permissionGrants.length);
      expect(phases).toEqual([
        'delegate',
        'modules',
        'permission-grants',
        'grant-keys',
        'revocations',
      ]);
      expect(logStub.calledOnceWith(
        'Connect approval progress observer failed during \'modules\'.',
      )).toBe(true);
    });

    it('should create contextId-scoped revocation grants for each session grant', async () => {
      const { revocationGrantStub } = await stubApprovalDependencies();

      await executeConnectApproval({
        agent       : testHarness.agent,
        providerDid : providerIdentity.did.uri,
        transport   : 'relay',
        request     : approvalRequest(),
      });

      expect(revocationGrantStub.callCount).toBe(permissionGrants.length);
      const revocationParams = revocationGrantStub.firstCall.args[0];
      expect(revocationParams.delegated).toBe(true);
      expect(revocationParams.grantedTo).toBe(delegateBearerDid.uri);
      expect(revocationParams.scope.interface).toBe('Records');
      expect(revocationParams.scope.method).toBe('Write');
      expect(revocationParams.scope.module).toBe('https://identity.foundation/dwn/permissions');
      expect(revocationParams.scope.contextId).toBe(permissionGrants[0].message.recordId);
      expect(revocationParams.author).toBe(providerIdentity.did.uri);
    });

    it('should stamp requested session TTL onto permission and revocation grants', async () => {
      const requestedSessionTtlSeconds = 30 * 24 * 60 * 60;
      const { capturedSessions, revocationGrantStub } = await stubApprovalDependencies();

      await executeConnectApproval({
        agent       : testHarness.agent,
        providerDid : providerIdentity.did.uri,
        transport   : 'relay',
        request     : approvalRequest({ requestedSessionTtlSeconds }),
      });

      expect(capturedSessions).toHaveLength(1);
      const session = capturedSessions[0];
      expect(Date.parse(session.expiresAt) - Date.parse(session.createdAt)).toBe(requestedSessionTtlSeconds * 1000);
      expect(revocationGrantStub.firstCall.args[0].dateExpires).toBe(session.expiresAt);
    });

    it('should persist bounded request application IDs onto grant session metadata', async () => {
      const { capturedSessions } = await stubApprovalDependencies();

      await executeConnectApproval({
        agent       : testHarness.agent,
        providerDid : providerIdentity.did.uri,
        transport   : 'relay',
        request     : approvalRequest({ applicationId: 'com.example.sample' }),
      });

      const session = capturedSessions[0];
      expect(Date.parse(session.expiresAt) - Date.parse(session.createdAt))
        .toBe(CONNECT_SESSION_DEFAULT_TTL_SECONDS * 1000);
      expect(session.applicationId).toBe('com.example.sample');

      const oversizedAppId = 'x'.repeat(600);
      await executeConnectApproval({
        agent       : testHarness.agent,
        providerDid : providerIdentity.did.uri,
        transport   : 'relay',
        request     : approvalRequest({ applicationId: oversizedAppId }),
      });

      expect(capturedSessions[1].applicationId).toBe('x'.repeat(512));
    });

    it('should prefer the provider-approved session TTL over the requester preference', async () => {
      const { capturedSessions } = await stubApprovalDependencies();
      const approvedSessionTtlSeconds = 7 * 24 * 60 * 60;

      await executeConnectApproval({
        agent       : testHarness.agent,
        providerDid : providerIdentity.did.uri,
        transport   : 'relay',
        approvedSessionTtlSeconds,
        request     : approvalRequest({ requestedSessionTtlSeconds: 30 * 24 * 60 * 60 }),
      });

      const session = capturedSessions[0];
      expect(Date.parse(session.expiresAt) - Date.parse(session.createdAt))
        .toBe(approvedSessionTtlSeconds * 1000);
    });

    it('should clamp requested session TTL to the wallet maximum', async () => {
      const { capturedSessions } = await stubApprovalDependencies();

      await executeConnectApproval({
        agent       : testHarness.agent,
        providerDid : providerIdentity.did.uri,
        transport   : 'relay',
        request     : approvalRequest({ requestedSessionTtlSeconds: CONNECT_SESSION_MAX_TTL_SECONDS + 60 }),
      });

      expect(capturedSessions).toHaveLength(1);
      const session = capturedSessions[0];
      expect(Date.parse(session.expiresAt) - Date.parse(session.createdAt)).toBe(CONNECT_SESSION_MAX_TTL_SECONDS * 1000);
    });

    it('should grant to a pre-supplied delegate DID without returning delegate private material', async () => {
      const preSuppliedDelegateDid = 'did:jwk:requester-delegate';
      const { capturedDelegateDids, revocationGrantStub } = await stubApprovalDependencies();

      const result = await executeConnectApproval({
        agent       : testHarness.agent,
        providerDid : providerIdentity.did.uri,
        transport   : 'relay',
        request     : approvalRequest({ delegateDid: preSuppliedDelegateDid }),
      });

      expect(capturedDelegateDids).toEqual([preSuppliedDelegateDid]);
      expect(revocationGrantStub.firstCall.args[0].grantedTo).toBe(preSuppliedDelegateDid);
      expect(result.delegateDid).toBe(preSuppliedDelegateDid);
      expect(result.delegatePortableDid).toBeUndefined();
      // A fresh response DID is minted so the wallet can still sign the response.
      expect(result.responseSigner).toBe(delegateBearerDid);
    });

    it('should create public-key wrapped grantKeys for encrypted read scopes when using a pre-supplied delegate DID', async () => {
      const preSuppliedDelegate = await DidJwk.create();
      const grantKeyStub = sinon.stub(ConnectCeremony, 'createGrantKeyRecordsForGrants').resolves([]);
      const encryptedModule: DwnModuleDefinition = {
        module    : 'http://pre-supplied-encrypted.xyz',
        published : true,
        types     : {
          note: {
            schema             : 'http://pre-supplied-encrypted.xyz/note',
            dataFormats        : ['text/plain'],
            encryptionRequired : true,
          },
        },
        structure: { note: {} },
      };
      const readScopes: RecordsPermissionScope[] = [{
        interface : 'Records' as any,
        method    : 'Read' as any,
        module    : encryptedModule.module,
      }];
      const { capturedDelegateDids } = await stubApprovalDependencies([encryptedModule]);

      await executeConnectApproval({
        agent       : testHarness.agent,
        providerDid : providerIdentity.did.uri,
        transport   : 'relay',
        request     : approvalRequest({
          delegateDid        : preSuppliedDelegate.uri,
          permissionRequests : [{ moduleDefinition: encryptedModule, permissionScopes: readScopes }],
        }),
      });

      expect(capturedDelegateDids).toEqual([preSuppliedDelegate.uri]);
      expect(grantKeyStub.calledOnce).toBe(true);
      const grantKeyParams = grantKeyStub.firstCall.args[0] as any;
      expect(grantKeyParams.granteeDid).toBe(preSuppliedDelegate.uri);
      expect(grantKeyParams.granteeRootPrivateKey).toBeUndefined();
      expect(grantKeyParams.granteeRootPublicKey).toBeDefined();
      expect(grantKeyParams.granteeRootPublicKey.crv).toBe('X25519');
    });

    it('should reject unusable pre-supplied delegate encryption keys before creating grants', async () => {
      const { capturedDelegateDids, revocationGrantStub } = await stubApprovalDependencies();
      const grantKeyStub = sinon.stub(ConnectCeremony, 'createGrantKeyRecordsForGrants').resolves([]);
      const encryptedModule: DwnModuleDefinition = {
        module    : 'http://pre-supplied-invalid-encryption.xyz',
        published : true,
        types     : {
          note: {
            schema             : 'http://pre-supplied-invalid-encryption.xyz/note',
            dataFormats        : ['text/plain'],
            encryptionRequired : true,
          },
        },
        structure: { note: {} },
      };
      const readScopes: RecordsPermissionScope[] = [{
        interface : 'Records' as any,
        method    : 'Read' as any,
        module    : encryptedModule.module,
      }];

      await expect(executeConnectApproval({
        agent       : testHarness.agent,
        providerDid : providerIdentity.did.uri,
        transport   : 'relay',
        request     : approvalRequest({
          delegateDid        : 'did:example:delegate',
          permissionRequests : [{ moduleDefinition: encryptedModule, permissionScopes: readScopes }],
        }),
      })).rejects.toThrow();

      expect(capturedDelegateDids).toEqual([]);
      expect(grantKeyStub.called).toBe(false);
      expect(revocationGrantStub.called).toBe(false);
    });

    it('should reject malformed pre-supplied delegate DID values before creating a response DID', async () => {
      const delegateCreateStub = sinon.stub(DidJwk, 'create').resolves(delegateBearerDid);

      await expect(executeConnectApproval({
        agent       : testHarness.agent,
        providerDid : providerIdentity.did.uri,
        transport   : 'relay',
        request     : approvalRequest({ delegateDid: 'wallet.example' }),
      })).rejects.toThrow('Connect delegateDid must be a valid DID URI.');
      expect(delegateCreateStub.callCount).toBe(0);
    });

    it('should reject invalid requested session TTL before creating a delegate DID', async () => {
      for (const requestedSessionTtlSeconds of [0, 0.5]) {
        const delegateCreateStub = sinon.stub(DidJwk, 'create').resolves(delegateBearerDid);

        await expect(executeConnectApproval({
          agent       : testHarness.agent,
          providerDid : providerIdentity.did.uri,
          transport   : 'relay',
          request     : approvalRequest({ requestedSessionTtlSeconds }),
        })).rejects.toThrow('Connect requestedSessionTtlSeconds must resolve to at least one whole second.');
        expect(delegateCreateStub.callCount).toBe(0);
        delegateCreateStub.restore();
      }
    });

    it('should reject an invalid provider-approved TTL before creating a delegate DID', async () => {
      const delegateCreateStub = sinon.stub(DidJwk, 'create').resolves(delegateBearerDid);

      await expect(executeConnectApproval({
        agent                     : testHarness.agent,
        providerDid               : providerIdentity.did.uri,
        transport                 : 'relay',
        approvedSessionTtlSeconds : 0,
        request                   : approvalRequest(),
      })).rejects.toThrow('Connect approvedSessionTtlSeconds must resolve to at least one whole second.');
      expect(delegateCreateStub.callCount).toBe(0);
    });

    it('should reject a different wallet profile before creating grants or DIDs', async () => {
      const delegateCreateStub = sinon.stub(DidJwk, 'create').resolves(delegateBearerDid);
      const createGrantsStub = sinon.stub(ConnectCeremony, 'createPermissionGrants');

      await expect(executeConnectApproval({
        agent       : testHarness.agent,
        providerDid : providerIdentity.did.uri,
        transport   : 'relay',
        request     : approvalRequest({ expectedProviderDid: 'did:dht:another-profile' }),
      })).rejects.toThrow('Connect expected wallet profile');
      expect(delegateCreateStub.callCount).toBe(0);
      expect(createGrantsStub.callCount).toBe(0);
    });

    it('should emit a total perf log when the approval fails', async () => {
      const logStub = sinon.stub(logger, 'log');
      sinon.stub(DidJwk, 'create').rejects(new Error('delegate failed'));

      await expect(executeConnectApproval({
        agent       : testHarness.agent,
        providerDid : providerIdentity.did.uri,
        transport   : 'relay',
        request     : approvalRequest(),
      })).rejects.toThrow('delegate failed');

      const logMessages = logStub.getCalls().map((call) => call.args[0]);
      expect(logMessages.some(
        (message) => message.includes('[connect.perf] delegateDid.create fail')
      )).toBe(true);
      expect(logMessages.some(
        (message) => message.includes('[connect.perf] executeConnectApproval.total fail')
      )).toBe(true);
    });

    it('should verify remote endpoints without re-configuring when local and remote installs are current', async () => {
      // Scenario: the module is installed locally AND every owner DWN
      // endpoint already has the matching definition. The ceremony verifies
      // each endpoint with the signed module query (fail-closed conflict
      // detection) but issues ZERO ModulesConfigure sends — locally or
      // remotely — and never touches the sequential legacy
      // `agent.sendDwnRequest` path (the historical "Authorizing…" hang).

      stubApprovalCeremony();

      const sendRequestSpy = sinon.stub(testHarness.agent, 'sendDwnRequest').resolves({
        messageCid : '',
        reply      : { status: { code: 202, detail: 'OK' } }
      });
      const endpointUrls = ['https://dwn-a.example/', 'https://dwn-b.example/'];
      sinon.stub(testHarness.agent.dwn, 'getRemoteDwnEndpointUrls').resolves(endpointUrls);
      const rpcSendRequestSpy = stubRemoteModuleRpc({ before: moduleDefinition });

      const processDwnRequestStub = sinon
        .stub(testHarness.agent, 'processDwnRequest')
        .resolves({
          messageCid : '',
          reply      : moduleQueryReply(moduleDefinition),
          message    : signedModuleQuery,
        } as any);

      await executeConnectApproval({
        agent       : testHarness.agent,
        providerDid : providerIdentity.did.uri,
        transport   : 'relay',
        request     : approvalRequest(),
      });

      // Exactly one local read — the ModulesQuery — and no local configure.
      expect(processDwnRequestStub.callCount).toBe(1);
      expect(processDwnRequestStub.firstCall.args[0].messageType).toBe(DwnInterface.ModulesQuery);

      // Every endpoint was verified with the signed query, exactly once.
      const remoteQueries = rpcSendRequestSpy.getCalls().filter(
        (c) => c.args[0]?.message === signedModuleQuery,
      );
      expect(new Set(remoteQueries.map((c) => c.args[0].dwnUrl))).toEqual(new Set(endpointUrls));
      expect(remoteQueries).toHaveLength(endpointUrls.length);

      // No redundant remote ModulesConfigure send via either transport.
      expect(sendRequestSpy.callCount).toBe(0);
      expect(
        rpcSendRequestSpy.getCalls().some(
          (c) => (c.args[0]?.message as any)?.descriptor?.method === 'Configure'
        ),
      ).toBe(false);
    });

    it('should configure the module locally and fan out to all owner DWN endpoints when the module is missing locally', async () => {
      // Scenario: the ceremony's `prepareModule` runs in the safety-fallback
      // path (caller did not pre-install). It must (a) configure the module
      // on the LOCAL DWN via `processDwnRequest` so the agent can sign / encrypt
      // grants for it, and (b) push the configure message to every owner DWN
      // endpoint in PARALLEL via `agent.rpc.sendDwnRequest` (best-effort).
      //
      // The legacy `agent.sendDwnRequest` path — which iterated owner endpoints
      // sequentially and is the historical bottleneck — must NOT be used.

      stubApprovalCeremony();

      // Spy on both transports — only `agent.rpc.sendDwnRequest` should fire.
      const sendRequestSpy = sinon.stub(testHarness.agent, 'sendDwnRequest').resolves({
        messageCid : '',
        reply      : { status: { code: 202, detail: 'OK' } }
      });

      // Stub endpoint resolution to two URLs so we can observe parallel fan-out.
      const endpointUrls = ['https://dwn-a.example/', 'https://dwn-b.example/'];
      sinon.stub(testHarness.agent.dwn, 'getRemoteDwnEndpointUrls').resolves(endpointUrls);

      // Remotes are missing the module before fan-out and report the
      // requested definition on the postcondition re-query.
      const rpcSendRequestSpy = stubRemoteModuleRpc({ after: moduleDefinition });

      // ModulesQuery → empty entries (missing locally) on first call;
      // local ModulesConfigure → 202 with a synthetic descriptor on second.
      const processDwnRequestStub = sinon.stub(testHarness.agent, 'processDwnRequest');
      processDwnRequestStub
        .onFirstCall()
        .resolves({
          messageCid : '',
          reply      : { status: { code: 200, detail: 'OK' }, entries: [] },
          message    : signedModuleQuery,
        } as any);
      processDwnRequestStub
        .onSecondCall()
        .resolves({
          messageCid : '',
          reply      : { status: { code: 202, detail: 'OK' } },
          message    : { descriptor: { interface: 'Modules', method: 'Configure', definition: moduleDefinition } } as any,
        });

      await executeConnectApproval({
        agent       : testHarness.agent,
        providerDid : providerIdentity.did.uri,
        transport   : 'relay',
        request     : approvalRequest(),
      });

      // processDwnRequest is called twice: ModulesQuery, then a LOCAL
      // ModulesConfigure (with messageParams + optional encryption).
      expect(processDwnRequestStub.callCount).toBe(2);
      expect(processDwnRequestStub.firstCall.args[0].messageType).toBe(DwnInterface.ModulesQuery);
      expect(processDwnRequestStub.secondCall.args[0].messageType).toBe(DwnInterface.ModulesConfigure);
      expect((processDwnRequestStub.secondCall.args[0] as any).messageParams?.definition?.module)
        .toBe(moduleDefinition.module);

      // The legacy `agent.sendDwnRequest` is no longer used by prepareModule.
      expect(sendRequestSpy.callCount).toBe(0);

      // Each owner DWN endpoint receives the configure message exactly once via
      // the parallel `mapConcurrentSettled` fan-out.
      const configureSends = rpcSendRequestSpy.getCalls().filter(
        (c) => (c.args[0]?.message as any)?.descriptor?.method === 'Configure',
      );
      expect(configureSends).toHaveLength(endpointUrls.length);
      expect(new Set(configureSends.map((c) => c.args[0].dwnUrl))).toEqual(new Set(endpointUrls));

      // Every per-request send carries the connect-flow per-request abort
      // budget so a single unhealthy endpoint cannot stall the hot path.
      for (const call of configureSends) {
        expect(call.args[0].signal).toBeInstanceOf(AbortSignal);
      }
    });

    it('should fail if local ModulesConfigure fails when the module is missing locally', async () => {
      // Scenario: the ceremony's safety-fallback path attempts to install the
      // module locally before fanning out remotely. If the local install
      // itself fails (non-202/409), the connect flow MUST throw — without
      // a locally installed module, the agent cannot sign / encrypt grants.
      // Remote endpoint failures, in contrast, are best-effort (sync delivers
      // missed copies), so they do NOT abort the connect.

      sinon.stub(ConnectCeremony, 'createPermissionGrants').resolves(permissionGrants as any);
      sinon.stub(DidJwk, 'create').resolves(delegateBearerDid);

      const sendRequestSpy = sinon.stub(testHarness.agent, 'sendDwnRequest').resolves({
        reply      : { status: { code: 500, detail: 'Internal Server Error' } },
        messageCid : ''
      });
      sinon.stub(testHarness.agent.dwn, 'getRemoteDwnEndpointUrls').resolves(['https://dwn.example/']);
      sinon.stub(testHarness.agent.rpc, 'sendDwnRequest').resolves(moduleQueryReply() as any);

      // ModulesQuery → empty (missing locally). Local ModulesConfigure → 500.
      const processDwnRequestStub = sinon.stub(testHarness.agent, 'processDwnRequest');
      processDwnRequestStub
        .onFirstCall()
        .resolves({
          messageCid : '',
          reply      : { status: { code: 200, detail: 'OK' }, entries: [] },
          message    : signedModuleQuery,
        });
      processDwnRequestStub
        .onSecondCall()
        .resolves({ messageCid: '', reply: { status: { code: 500, detail: 'Local DWN error' } } });

      await expect(executeConnectApproval({
        agent       : testHarness.agent,
        providerDid : providerIdentity.did.uri,
        transport   : 'relay',
        request     : approvalRequest(),
      })).rejects.toThrow('Could not configure module locally: Local DWN error');

      // Local query + local configure = two processDwnRequest calls; no
      // legacy `agent.sendDwnRequest` calls because the new path uses the
      // RPC client directly and the failure happens before fan-out.
      expect(processDwnRequestStub.callCount).toBe(2);
      expect(sendRequestSpy.callCount).toBe(0);
    });

    it('should fail closed when no owner DWN endpoint is reachable for module verification', async () => {
      // Scenario: endpoints resolve for the provider but every one of them is
      // unreachable. The approval cannot verify the module state anywhere —
      // and grant delivery would be guaranteed to fail next — so the ceremony
      // aborts with the module-verification error instead of approving a
      // session the app can never use.

      stubApprovalCeremony();

      sinon.stub(testHarness.agent, 'sendDwnRequest').resolves({
        messageCid : '',
        reply      : { status: { code: 202, detail: 'OK' } }
      });
      const rpcSendRequestSpy = sinon.stub(testHarness.agent.rpc, 'sendDwnRequest')
        .rejects(new Error('every endpoint is unhealthy'));

      sinon.stub(testHarness.agent.dwn, 'getRemoteDwnEndpointUrls')
        .resolves(['https://dwn-a.example/', 'https://dwn-b.example/']);

      const processDwnRequestStub = sinon.stub(testHarness.agent, 'processDwnRequest');
      processDwnRequestStub
        .onFirstCall()
        .resolves({
          messageCid : '',
          reply      : { status: { code: 200, detail: 'OK' }, entries: [] },
          message    : signedModuleQuery,
        } as any);

      await expect(executeConnectApproval({
        agent       : testHarness.agent,
        providerDid : providerIdentity.did.uri,
        transport   : 'relay',
        request     : approvalRequest(),
      })).rejects.toThrow('Could not verify the module definition');

      // Verification was attempted on every endpoint before failing closed,
      // and no configure was issued anywhere.
      const remoteQueries = rpcSendRequestSpy.getCalls().filter(
        (c) => c.args[0]?.message === signedModuleQuery,
      );
      expect(remoteQueries).toHaveLength(2);
      expect(processDwnRequestStub.callCount).toBe(1);
    });

    it('should throw if module could not be fetched at all', async () => {
      sinon.stub(ConnectCeremony, 'createPermissionGrants').resolves(permissionGrants as any);
      sinon.stub(DidJwk, 'create').resolves(delegateBearerDid);

      // spy send request
      const sendRequestSpy = sinon.stub(testHarness.agent, 'sendDwnRequest').resolves({
        reply      : { status: { code: 500, detail: 'Internal Server Error' } },
        messageCid : ''
      });

      const processDwnRequestStub = sinon
        .stub(testHarness.agent, 'processDwnRequest')
        .resolves({ messageCid: '', reply: { status: { code: 500, detail: 'Some Error' }, } });

      await expect(executeConnectApproval({
        agent       : testHarness.agent,
        providerDid : providerIdentity.did.uri,
        transport   : 'relay',
        request     : approvalRequest(),
      })).rejects.toThrow('Could not fetch module: Some Error');

      expect(processDwnRequestStub.callCount).toBe(1);
      expect(sendRequestSpy.callCount).toBe(0);
    });

    it('should leave encryption policy on the module definition during the local configure', async () => {
      // Scenario: the ceremony's safety-fallback installs a module whose types
      // declare `encryptionRequired: true`. AgentDwnApi derives and injects the
      // owner's `$keyAgreement` keys from that definition before signing. The
      // ceremony must not add a second caller-controlled encryption switch.

      const encryptedModule: DwnModuleDefinition = {
        module    : 'http://encrypted-module.xyz',
        published : true,
        types     : {
          secret: {
            schema             : 'http://encrypted-module.xyz/schema/secret',
            dataFormats        : ['application/json'],
            encryptionRequired : true,
          },
        },
        structure: { secret: {} },
      };

      const encryptedScopes: RecordsPermissionScope[] = [{
        interface : 'Records' as any,
        method    : 'Write' as any,
        module    : 'http://encrypted-module.xyz',
      }];

      stubApprovalCeremony();
      const { processDwnRequest: processDwnRequestStub } = await stubMissingModulePreparation([encryptedModule]);

      await executeConnectApproval({
        agent       : testHarness.agent,
        providerDid : providerIdentity.did.uri,
        transport   : 'relay',
        request     : approvalRequest({
          permissionRequests: [{ moduleDefinition: encryptedModule, permissionScopes: encryptedScopes }],
        }),
      });

      // Verify the local configure carries only the definition-owned policy.
      const configureCall = processDwnRequestStub.getCalls().find(
        (call) => call.args[0].messageType === DwnInterface.ModulesConfigure,
      );
      expect(configureCall).toBeDefined();
      expect((configureCall!.args[0] as Record<string, unknown>).encryption).toBeUndefined();
      expect((configureCall!.args[0] as any).messageParams.definition.types.secret.encryptionRequired).toBe(true);
    });

    it('should use durable grantKey records instead of in-band decryption keys for mixed encrypted modules', async () => {
      const mixedModule: DwnModuleDefinition = {
        module    : 'http://mixed-encrypted.xyz',
        published : true,
        types     : {
          thread      : { schema: 'http://mixed-encrypted.xyz/thread', dataFormats: ['application/json'], encryptionRequired: true },
          participant : { schema: 'http://mixed-encrypted.xyz/participant', dataFormats: ['application/json'] },
          chat        : { schema: 'http://mixed-encrypted.xyz/chat', dataFormats: ['text/plain'], encryptionRequired: true },
          note        : { schema: 'http://mixed-encrypted.xyz/note', dataFormats: ['text/plain'], encryptionRequired: true },
        },
        structure: {
          thread: {
            participant : { $role: true },
            chat        : { $actions: [{ role: 'thread/participant', can: ['create', 'read'] }] },
          },
          note: {},
        },
      };

      const readScopes: RecordsPermissionScope[] = [{
        interface : 'Records' as any,
        method    : 'Read' as any,
        module    : 'http://mixed-encrypted.xyz',
      }];

      stubApprovalCeremony();
      const grantKeyStub = sinon.stub(ConnectCeremony, 'createGrantKeyRecordsForGrants').resolves([]);
      await stubMissingModulePreparation([mixedModule]);

      const result = await executeConnectApproval({
        agent       : testHarness.agent,
        providerDid : providerIdentity.did.uri,
        transport   : 'relay',
        request     : approvalRequest({
          permissionRequests: [{ moduleDefinition: mixedModule, permissionScopes: readScopes }],
        }),
      });

      expect(grantKeyStub.calledOnce).toBe(true);
      expect('delegateDecryptionKeys' in result).toBe(false);
    });

    it('should deliver one ordered grant batch and map encrypted grants back to their module', async () => {
      const encryptedModule: DwnModuleDefinition = {
        module    : 'http://ordered-encrypted.xyz',
        published : true,
        types     : {
          note: {
            schema             : 'http://ordered-encrypted.xyz/note',
            dataFormats        : ['text/plain'],
            encryptionRequired : true,
          },
        },
        structure: { note: {} },
      };
      const plainScopes = [permissionScopes[0]];
      const encryptedScopes: RecordsPermissionScope[] = [
        {
          interface : 'Records' as any,
          method    : 'Read' as any,
          module    : encryptedModule.module,
        },
        {
          interface : 'Records' as any,
          method    : 'Write' as any,
          module    : encryptedModule.module,
        },
      ];
      const createdGrants = ['plain', 'encrypted-read', 'encrypted-write'].map((recordId) => ({
        ...permissionGrants[0].message,
        recordId,
      }));

      const { createGrantsStub } = stubApprovalCeremony({ permissionGrants: createdGrants });
      const grantKeyStub = sinon.stub(ConnectCeremony, 'createGrantKeyRecordsForGrants').resolves([]);
      const { installedDefinitions } = await stubMissingModulePreparation([moduleDefinition, encryptedModule]);

      await executeConnectApproval({
        agent       : testHarness.agent,
        providerDid : providerIdentity.did.uri,
        transport   : 'relay',
        request     : approvalRequest({
          permissionRequests: [
            { moduleDefinition, permissionScopes: plainScopes },
            { moduleDefinition: encryptedModule, permissionScopes: encryptedScopes },
          ],
        }),
      });

      const expectedInstalledEncryptedModule = installedDefinitions.get(encryptedModule.module)!;
      expect(expectedInstalledEncryptedModule.$keyAgreement).toBeDefined();
      expect(createGrantsStub.calledOnce).toBe(true);
      expect(createGrantsStub.firstCall.args[3]).toEqual([...plainScopes, ...encryptedScopes]);
      expect(grantKeyStub.calledOnce).toBe(true);
      expect(grantKeyStub.firstCall.args[0].grantMessages).toEqual(createdGrants.slice(1));
      expect(grantKeyStub.firstCall.args[0].moduleDefinitions).toEqual([expectedInstalledEncryptedModule]);
    });

    async function queryGrantKeysForGrant(
      recipient: string,
      moduleUri: string,
      grantId: string,
    ): Promise<RecordsQueryReplyEntry[]> {
      const grantKeysQuery = await testHarness.agent.processDwnRequest({
        author        : providerIdentity.did.uri,
        target        : providerIdentity.did.uri,
        messageType   : DwnInterface.RecordsQuery,
        messageParams : {
          filter: {
            module : EncryptionModule.uri,
            recipient,
            tags   : { module: moduleUri },
          },
        },
      });
      expect(grantKeysQuery.reply.status.code).toBe(200);
      return (grantKeysQuery.reply.entries ?? [])
        .filter((entry) => entry.descriptor.tags?.grantId === grantId);
    }

    it('should create role-path grantKey records for write-only Records/Write grants on a $role module', async () => {
      const roleWriteModule: DwnModuleDefinition = {
        module    : 'https://example.com/modules/connect-grant-key-write-role',
        published : false,
        types     : {
          thread      : { schema: 'https://example.com/schemas/thread', dataFormats: ['application/json'], encryptionRequired: true },
          participant : { schema: 'https://example.com/schemas/participant', dataFormats: ['application/json'] },
          chat        : { schema: 'https://example.com/schemas/chat', dataFormats: ['text/plain'], encryptionRequired: true },
        },
        structure: {
          thread: {
            participant : { $role: true },
            chat        : { $actions: [{ role: 'thread/participant', can: ['create', 'read'] }] },
          },
        },
      };

      sinon.stub(testHarness.agent.dwn, 'getRemoteDwnEndpointUrls').resolves(['https://in-process.example']);
      const localRpc = createLocalDwnRpc(testHarness.agent.dwn.node);
      sinon.stub(testHarness.agent.rpc, 'sendDwnRequest').callsFake(localRpc.sendDwnRequest.bind(localRpc));

      // 1. Wallet-minted delegate with a module-wide write-only grant (no Records/Read scope).
      const mintedResult = await executeConnectApproval({
        agent       : testHarness.agent,
        providerDid : providerIdentity.did.uri,
        transport   : 'relay',
        request     : approvalRequest({
          permissionRequests: [{
            moduleDefinition : roleWriteModule,
            permissionScopes : [{
              interface : DwnInterfaceName.Records,
              method    : DwnMethodName.Write,
              module    : roleWriteModule.module,
            }],
          }],
        }),
      });

      const mintedWriteGrant = mintedResult.delegateGrants
        .map((message) => DwnPermissionGrant.parse(message))
        .find((grant) => grant.scope.module === roleWriteModule.module && grant.scope.method === DwnMethodName.Write);
      expect(mintedWriteGrant).toBeDefined();

      const mintedWriteGrantKeys = await queryGrantKeysForGrant(
        mintedResult.delegateDid,
        roleWriteModule.module,
        mintedWriteGrant!.id,
      );
      expect(mintedWriteGrantKeys).toHaveLength(1);
      expect(mintedWriteGrantKeys[0].descriptor.tags?.modulePath).toBe('thread/participant');

      // 2. Pre-supplied delegate with a subtree-scoped write-only grant covering the $role path.
      const preSuppliedDelegate = await DidJwk.create();
      const preSuppliedResult = await executeConnectApproval({
        agent       : testHarness.agent,
        providerDid : providerIdentity.did.uri,
        transport   : 'relay',
        request     : approvalRequest({
          delegateDid        : preSuppliedDelegate.uri,
          permissionRequests : [{
            moduleDefinition : roleWriteModule,
            permissionScopes : [{
              interface  : DwnInterfaceName.Records,
              method     : DwnMethodName.Write,
              module     : roleWriteModule.module,
              modulePath : 'thread',
            }],
          }],
        }),
      });

      const preSuppliedWriteGrant = preSuppliedResult.delegateGrants
        .map((message) => DwnPermissionGrant.parse(message))
        .find((grant) => grant.scope.module === roleWriteModule.module && grant.scope.method === DwnMethodName.Write);
      expect(preSuppliedWriteGrant).toBeDefined();

      const wrappedWriteGrantKeys = await queryGrantKeysForGrant(
        preSuppliedDelegate.uri,
        roleWriteModule.module,
        preSuppliedWriteGrant!.id,
      );
      expect(wrappedWriteGrantKeys).toHaveLength(1);
      expect(wrappedWriteGrantKeys[0].descriptor.modulePath).toBe(EncryptionModule.wrappedGrantKeyPath);
      expect(wrappedWriteGrantKeys[0].descriptor.tags?.modulePath).toBe('thread/participant');

      // 3. Ineligible (contextId-scoped) and non-role subtree write-only grants skip grantKey delivery.
      const grantKeySpy = sinon.spy(ConnectCeremony, 'createGrantKeyRecordsForGrants');
      await executeConnectApproval({
        agent       : testHarness.agent,
        providerDid : providerIdentity.did.uri,
        transport   : 'relay',
        request     : approvalRequest({
          permissionRequests: [{
            moduleDefinition : roleWriteModule,
            permissionScopes : [
              {
                interface : DwnInterfaceName.Records,
                method    : DwnMethodName.Write,
                module    : roleWriteModule.module,
                contextId : 'ctx-1',
              },
              {
                interface  : DwnInterfaceName.Records,
                method     : DwnMethodName.Write,
                module     : roleWriteModule.module,
                modulePath : 'thread/chat',
              },
            ],
          }],
        }),
      });
      expect(grantKeySpy.called).toBe(false);
    });

    it('should create grantKey records for both the scoped path and referenced $role path on path-scoped Records/Read grants', async () => {
      const scopedRoleReadModule: DwnModuleDefinition = {
        module    : 'https://example.com/modules/connect-grant-key-scoped-read-role',
        published : false,
        types     : {
          chat    : { schema: 'https://example.com/schemas/chat', dataFormats: ['application/json'] },
          member  : { schema: 'https://example.com/schemas/member', dataFormats: ['application/json'] },
          message : { schema: 'https://example.com/schemas/message', dataFormats: ['text/plain'], encryptionRequired: true },
        },
        structure: {
          chat: {
            member  : { $role: true },
            message : {
              $actions: [{ role: 'chat/member', can: ['create', 'read'] }],
            },
          },
        },
      };

      sinon.stub(testHarness.agent.dwn, 'getRemoteDwnEndpointUrls').resolves(['https://in-process.example']);
      const localRpc = createLocalDwnRpc(testHarness.agent.dwn.node);
      sinon.stub(testHarness.agent.rpc, 'sendDwnRequest').callsFake(localRpc.sendDwnRequest.bind(localRpc));

      const result = await executeConnectApproval({
        agent       : testHarness.agent,
        providerDid : providerIdentity.did.uri,
        transport   : 'relay',
        request     : approvalRequest({
          permissionRequests: [{
            moduleDefinition : scopedRoleReadModule,
            permissionScopes : [{
              interface  : DwnInterfaceName.Records,
              method     : DwnMethodName.Read,
              module     : scopedRoleReadModule.module,
              modulePath : 'chat/message',
            }],
          }],
        }),
      });

      const readGrant = result.delegateGrants
        .map((message) => DwnPermissionGrant.parse(message))
        .find((grant) => grant.scope.module === scopedRoleReadModule.module && grant.scope.method === DwnMethodName.Read);
      expect(readGrant).toBeDefined();

      const readGrantKeys = await queryGrantKeysForGrant(
        result.delegateDid,
        scopedRoleReadModule.module,
        readGrant!.id,
      );
      expect(readGrantKeys).toHaveLength(2);
      expect(readGrantKeys.map((entry) => entry.descriptor.tags?.modulePath).sort())
        .toEqual(['chat/member', 'chat/message']);
    });

    it('should fan out durable grantKey records with their encrypted data during connect', async () => {
      const encryptedModule: DwnModuleDefinition = {
        module    : 'http://grantkey-fanout-encrypted.xyz',
        published : true,
        types     : {
          note: {
            schema             : 'http://grantkey-fanout-encrypted.xyz/note',
            dataFormats        : ['text/plain'],
            encryptionRequired : true,
          },
        },
        structure: { note: {} },
      };
      const readScopes: RecordsPermissionScope[] = [{
        interface : 'Records' as any,
        method    : 'Read' as any,
        module    : encryptedModule.module,
      }];
      const grantKeyData = new Uint8Array([9, 8, 7, 6]);
      const grantKeyRecord = {
        recordId   : 'grant-key-fanout-record-id',
        descriptor : {
          interface  : 'Records',
          method     : 'Write',
          recipient  : delegateBearerDid.uri,
          module     : EncryptionModule.uri,
          modulePath : EncryptionModule.wrappedGrantKeyPath,
          dataFormat : 'application/json',
          tags       : { module: encryptedModule.module },
        },
        encodedData: Convert.uint8Array(grantKeyData).toBase64Url(),
      };
      const endpoints = ['https://dwn-a.example/', 'https://dwn-b.example/'];

      stubApprovalCeremony();
      sinon.stub(ConnectCeremony, 'createGrantKeyRecordsForGrants').resolves([grantKeyRecord] as any);
      const { rpcSendDwnRequest: rpcSendRequestStub } = await stubMissingModulePreparation(
        [encryptedModule],
        { endpoints },
      );

      await executeConnectApproval({
        agent       : testHarness.agent,
        providerDid : providerIdentity.did.uri,
        transport   : 'relay',
        request     : approvalRequest({
          permissionRequests: [{ moduleDefinition: encryptedModule, permissionScopes: readScopes }],
        }),
      });

      const grantKeySends = rpcSendRequestStub.getCalls()
        .filter((call) => call.args[0].message?.recordId === grantKeyRecord.recordId);
      expect(grantKeySends).toHaveLength(endpoints.length);
      for (const [index, call] of grantKeySends.entries()) {
        const sendRequest = call.args[0];
        expect(sendRequest.dwnUrl).toBe(endpoints[index]);
        expect(sendRequest.targetDid).toBe(providerIdentity.did.uri);
        expect((sendRequest.message as any).encodedData).toBeUndefined();
        expect((sendRequest.message as any).recordId).toBe(grantKeyRecord.recordId);
        expect(sendRequest.signal).toBeInstanceOf(AbortSignal);

        const sentBytes = new Uint8Array(await (sendRequest.data as Blob).arrayBuffer());
        expect([...sentBytes]).toEqual([...grantKeyData]);
      }
    });

    it('should stop the approval when durable grantKey fanout fails for every endpoint', async () => {
      const encryptedModule: DwnModuleDefinition = {
        module    : 'http://grantkey-fanout-fail-encrypted.xyz',
        published : true,
        types     : {
          note: {
            schema             : 'http://grantkey-fanout-fail-encrypted.xyz/note',
            dataFormats        : ['text/plain'],
            encryptionRequired : true,
          },
        },
        structure: { note: {} },
      };
      const readScopes: RecordsPermissionScope[] = [{
        interface : 'Records' as any,
        method    : 'Read' as any,
        module    : encryptedModule.module,
      }];
      const grantKeyRecord = {
        recordId   : 'grant-key-fanout-fail-record-id',
        descriptor : {
          interface  : 'Records',
          method     : 'Write',
          recipient  : delegateBearerDid.uri,
          module     : EncryptionModule.uri,
          modulePath : EncryptionModule.wrappedGrantKeyPath,
          dataFormat : 'application/json',
          tags       : { module: encryptedModule.module },
        },
        encodedData: Convert.uint8Array(new Uint8Array([1, 2, 3])).toBase64Url(),
      };

      const { revocationGrantStub } = stubApprovalCeremony();
      sinon.stub(ConnectCeremony, 'createGrantKeyRecordsForGrants').resolves([grantKeyRecord] as any);
      await stubMissingModulePreparation([encryptedModule], {
        endpoints  : ['https://dwn-a.example/', 'https://dwn-b.example/'],
        otherReply : () => ({ status: { code: 500, detail: 'nope' } }),
      });

      await expect(executeConnectApproval({
        agent       : testHarness.agent,
        providerDid : providerIdentity.did.uri,
        transport   : 'relay',
        request     : approvalRequest({
          permissionRequests: [{ moduleDefinition: encryptedModule, permissionScopes: readScopes }],
        }),
      })).rejects.toThrow('Could not send grantKey record to any DWN endpoint.');

      // The ceremony aborts before revocation grants are created.
      expect(revocationGrantStub.called).toBe(false);
    });

    it('should throw if a grant that is included in the request does not match the module definition', async () => {
      sinon.stub(ConnectCeremony, 'createPermissionGrants').resolves(permissionGrants as any);
      sinon.stub(DidJwk, 'create').resolves(delegateBearerDid);

      // Deep-clone before mutating so this test does not leak state into
      // subsequent tests in the same describe block (a spread would be a
      // shallow copy — `mismatchedScopes[0]` would BE `permissionScopes[0]`).
      const mismatchedScopes = permissionScopes.map((s) => ({ ...s }));
      mismatchedScopes[0].module = 'http://profile-module.xyz/other';

      await expect(executeConnectApproval({
        agent       : testHarness.agent,
        providerDid : providerIdentity.did.uri,
        transport   : 'relay',
        request     : approvalRequest({
          permissionRequests: [{ moduleDefinition, permissionScopes: mismatchedScopes }],
        }),
      })).rejects.toThrow('All permission scopes must match the module URI they are provided with.');
    });

    describe('connect-flow fan-out parallelism (regression: "Authorizing…" hang)', () => {
      it('should fan the safety-fallback ModulesConfigure out to all owner DWN endpoints in PARALLEL, not sequentially', async () => {
        // Each per-endpoint send takes 250 ms. With 4 endpoints, sequential
        // execution would take ≥ 1000 ms; parallel execution should take
        // ~250 ms. This test asserts a generous-but-still-meaningful upper
        // bound (700 ms) to prevent any future regression that re-introduces
        // sequential per-endpoint iteration in the connect hot path.
        const endpointUrls = [
          'https://dwn-a.example/',
          'https://dwn-b.example/',
          'https://dwn-c.example/',
          'https://dwn-d.example/',
        ];
        const PER_SEND_DELAY_MS = 250;

        stubApprovalCeremony();

        sinon.stub(testHarness.agent.dwn, 'getRemoteDwnEndpointUrls').resolves(endpointUrls);
        sinon.stub(testHarness.agent, 'sendDwnRequest').resolves({
          messageCid : '',
          reply      : { status: { code: 202, detail: 'OK' } }
        });
        const queriesSeen = new Map<string, number>();
        const rpcSendRequestStub = sinon.stub(testHarness.agent.rpc, 'sendDwnRequest')
          .callsFake(async (request: any) => {
            await new Promise<void>((resolve) => setTimeout(resolve, PER_SEND_DELAY_MS));
            if (request.message === signedModuleQuery) {
              const seen = queriesSeen.get(request.dwnUrl) ?? 0;
              queriesSeen.set(request.dwnUrl, seen + 1);
              return moduleQueryReply(seen === 0 ? undefined : moduleDefinition) as any;
            }
            return { status: { code: 202, detail: 'Accepted' } } as any;
          });

        const processDwnRequestStub = sinon.stub(testHarness.agent, 'processDwnRequest');
        processDwnRequestStub
          .onFirstCall()
          .resolves({
            messageCid : '',
            reply      : { status: { code: 200, detail: 'OK' }, entries: [] },
            message    : signedModuleQuery,
          } as any);
        processDwnRequestStub
          .onSecondCall()
          .resolves({
            messageCid : '',
            reply      : { status: { code: 202, detail: 'OK' } },
            message    : { descriptor: { interface: 'Modules', method: 'Configure', definition: moduleDefinition } } as any,
          });

        const start = Date.now();
        await executeConnectApproval({
          agent       : testHarness.agent,
          providerDid : providerIdentity.did.uri,
          transport   : 'relay',
          request     : approvalRequest(),
        });
        const elapsed = Date.now() - start;

        // Module preparation runs three endpoint-wide phases (verify query,
        // configure fan-out, postcondition re-query) — each parallel across
        // the 4 endpoints. Parallel: ~3 × 250 ms = 750 ms. Sequential
        // per-endpoint iteration would be ≥ 3 × 4 × 250 ms = 3000 ms; the
        // bound leaves CI slack while still failing loudly on a regression.
        expect(elapsed).toBeLessThan(1800);

        const configureSends = rpcSendRequestStub.getCalls().filter(
          (c) => (c.args[0]?.message as any)?.descriptor?.method === 'Configure',
        );
        expect(configureSends).toHaveLength(endpointUrls.length);
      });

      it('should attach a per-request AbortSignal with a bounded timeout to every connect-flow fan-out send', async () => {
        // The connect flow caps every `agent.rpc.sendDwnRequest` with a
        // bounded AbortSignal (per-request timeout for required phases and
        // whole-batch + quorum-tail deadline for revocation fan-out) so a
        // single unhealthy endpoint cannot burn the full 4 × 30 s HTTP retry
        // budget and stall the user-visible "Authorizing…" spinner.
        // This test asserts a signal is present on every send, that it is
        // an AbortSignal, and that it is NOT already aborted at dispatch
        // time (i.e. the budget genuinely starts when the request begins).
        stubApprovalCeremony();

        sinon.stub(testHarness.agent.dwn, 'getRemoteDwnEndpointUrls')
          .resolves(['https://dwn-a.example/', 'https://dwn-b.example/']);
        sinon.stub(testHarness.agent, 'sendDwnRequest').resolves({
          messageCid : '',
          reply      : { status: { code: 202, detail: 'OK' } }
        });
        const rpcSendRequestSpy = stubRemoteModuleRpc({ after: moduleDefinition });

        const processDwnRequestStub = sinon.stub(testHarness.agent, 'processDwnRequest');
        processDwnRequestStub
          .onFirstCall()
          .resolves({
            messageCid : '',
            reply      : { status: { code: 200, detail: 'OK' }, entries: [] },
            message    : signedModuleQuery,
          } as any);
        processDwnRequestStub
          .onSecondCall()
          .resolves({
            messageCid : '',
            reply      : { status: { code: 202, detail: 'OK' } },
            message    : { descriptor: { interface: 'Modules', method: 'Configure', definition: moduleDefinition } } as any,
          });

        await executeConnectApproval({
          agent       : testHarness.agent,
          providerDid : providerIdentity.did.uri,
          transport   : 'relay',
          request     : approvalRequest(),
        });

        // EVERY connect-flow send (verification queries + configure fan-out +
        // permission grants + revocation grants) must carry a non-aborted
        // AbortSignal so the HttpDwnRpcClient enforces the per-request budget.
        expect(rpcSendRequestSpy.callCount).toBeGreaterThan(0);
        for (const call of rpcSendRequestSpy.getCalls()) {
          const signal = call.args[0]?.signal;
          expect(signal).toBeInstanceOf(AbortSignal);
          expect(signal!.aborted).toBe(false);
        }
      });

      it('should still complete when one endpoint hangs forever — the abort signal short-circuits the retry budget', async () => {
        // Reproduces the original "Authorizing… for minutes" symptom: one
        // unhealthy endpoint that never responds. Without per-request abort
        // plumbing, `AbortSignal.timeout(...)` from the connect flow would
        // not reach the underlying fetch and the request would burn the
        // full 4 × 30 s retry budget. We simulate that by giving the second
        // endpoint a fake `sendDwnRequest` that respects the caller's
        // AbortSignal — exactly as the real HttpDwnRpcClient now does.
        stubApprovalCeremony();

        const healthyUrl = 'https://dwn-healthy.example/';
        const hangingUrl = 'https://dwn-hanging.example/';
        sinon.stub(testHarness.agent.dwn, 'getRemoteDwnEndpointUrls')
          .resolves([healthyUrl, hangingUrl]);
        sinon.stub(testHarness.agent, 'sendDwnRequest').resolves({
          messageCid : '',
          reply      : { status: { code: 202, detail: 'OK' } }
        });

        // Healthy endpoint resolves fast; hanging endpoint waits forever
        // unless the caller's AbortSignal fires (mirroring real HTTP fetch
        // semantics through `AbortSignal.any([caller, perAttemptTimeout])`).
        const queriesSeen = new Map<string, number>();
        sinon.stub(testHarness.agent.rpc, 'sendDwnRequest').callsFake((req: any) => {
          if (req.dwnUrl === hangingUrl) {
            return hangUntilAborted(req.signal);
          }
          if (req.message === signedModuleQuery) {
            const seen = queriesSeen.get(req.dwnUrl) ?? 0;
            queriesSeen.set(req.dwnUrl, seen + 1);
            return Promise.resolve(moduleQueryReply(seen === 0 ? undefined : moduleDefinition) as any);
          }
          return Promise.resolve({ status: { code: 202, detail: 'Accepted' } } as any);
        });

        const processDwnRequestStub = sinon.stub(testHarness.agent, 'processDwnRequest');
        processDwnRequestStub
          .onFirstCall()
          .resolves({
            messageCid : '',
            reply      : { status: { code: 200, detail: 'OK' }, entries: [] },
            message    : signedModuleQuery,
          } as any);
        processDwnRequestStub
          .onSecondCall()
          .resolves({
            messageCid : '',
            reply      : { status: { code: 202, detail: 'OK' } },
            message    : { descriptor: { interface: 'Modules', method: 'Configure', definition: moduleDefinition } } as any,
          });

        const start = Date.now();
        await executeConnectApproval({
          agent       : testHarness.agent,
          providerDid : providerIdentity.did.uri,
          transport   : 'relay',
          request     : approvalRequest(),
        });
        const elapsed = Date.now() - start;

        // The per-request budget is 10 s. The ceremony runs three sequential
        // phases that each touch every endpoint (prepareModule fan-out,
        // permission-grant fan-out — stubbed here, and revocation fan-out),
        // so a fully hung endpoint costs at most one budget per unstubbed
        // phase. We assert 25 s to leave generous CI slack while still
        // failing loudly on regressions that bypass the abort signal
        // (without this fix, the same scenario takes minutes).
        expect(elapsed).toBeLessThan(25_000);
      }, 60_000); // bun:test per-test timeout, kept above the assertion budget

      it('should bound grantKey and revocation fan-outs via quorum tail grace without starving healthy endpoints', async () => {
        const encryptedModule: DwnModuleDefinition = {
          module    : 'http://quorum-tail-starvation.xyz',
          published : true,
          types     : {
            note: {
              schema             : 'http://quorum-tail-starvation.xyz/note',
              dataFormats        : ['text/plain'],
              encryptionRequired : true,
            },
          },
          structure: { note: {} },
        };
        const itemCount = 10;
        const readScopes: RecordsPermissionScope[] = Array.from({ length: itemCount }, (_, i) => ({
          interface  : 'Records' as any,
          method     : 'Read' as any,
          module     : encryptedModule.module,
          modulePath : `note-${i}`,
        }));
        const grantKeyRecords = Array.from({ length: itemCount }, (_, i) => ({
          recordId   : `grant-key-starvation-${i}`,
          descriptor : {
            interface  : 'Records',
            method     : 'Write',
            recipient  : delegateBearerDid.uri,
            module     : EncryptionModule.uri,
            modulePath : EncryptionModule.wrappedGrantKeyPath,
            dataFormat : 'application/json',
            tags       : { module: encryptedModule.module },
          },
          encodedData: Convert.uint8Array(new Uint8Array([i])).toBase64Url(),
        }));

        const hangingUrl = 'https://dwn-hanging-first.example/';
        const healthyUrl = 'https://dwn-healthy-second.example/';
        let healthyGrantKeyDeliveries = 0;
        let healthyRevocationDeliveries = 0;
        let abortedHangingSends = 0;

        stubApprovalCeremony({
          permissionGrants: Array.from({ length: itemCount }, (_, i) => ({
            recordId   : `perm-grant-starvation-${i}`,
            descriptor : { interface: 'Records', method: 'Write' },
          })),
        });
        sinon.stub(ConnectCeremony, 'createGrantKeyRecordsForGrants').resolves(grantKeyRecords as any);
        await stubMissingModulePreparation([encryptedModule], {
          endpoints  : [hangingUrl, healthyUrl],
          otherReply : (req: any): Promise<{ status: { code: number; detail: string } }> | { status: { code: number; detail: string } } => {
            if (req.dwnUrl === hangingUrl) {
              return hangUntilAborted(req.signal, () => { abortedHangingSends++; });
            }
            if (req.message?.descriptor?.module === EncryptionModule.uri) {
              healthyGrantKeyDeliveries++;
            } else {
              healthyRevocationDeliveries++;
            }
            return { status: { code: 202, detail: 'Accepted' } };
          },
        });

        const start = Date.now();
        await executeConnectApproval({
          agent       : testHarness.agent,
          providerDid : providerIdentity.did.uri,
          transport   : 'relay',
          request     : approvalRequest({
            permissionRequests: [{ moduleDefinition: encryptedModule, permissionScopes: readScopes }],
          }),
        });
        const elapsed = Date.now() - start;

        expect(healthyGrantKeyDeliveries).toBe(itemCount);
        expect(healthyRevocationDeliveries).toBe(itemCount);
        // Sequential per-endpoint sending stops immediately after the first
        // hung send aborts in each of the grantKey and revocation phases.
        expect(abortedHangingSends).toBe(2);
        expect(elapsed).toBeLessThan(7_000);
      }, 20_000);
    });
  });
});
