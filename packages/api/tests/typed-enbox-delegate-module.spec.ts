import type { DwnApi, ModulesConfigureResponse, ModulesQueryRequest } from '../src/dwn-api.js';
import type { ModuleDefinition, PublicKeyJwk } from '@enbox/dwn-sdk-js';

import { ModulesConfigure } from '@enbox/dwn-sdk-js';
import { X25519 } from '@enbox/crypto';
import { describe, expect, it } from 'bun:test';
import { DidJwk, DidResolutionErrorCause } from '@enbox/dids';
import { DwnRpcError, JsonRpcErrorCodes } from '@enbox/dwn-clients';

import { defineModule } from '../src/define-module.js';
import { DwnResponseError } from '../src/dwn-response-error.js';
import { Module } from '../src/module.js';
import { recordCodecs } from '../src/record-codec.js';
import { TypedEnbox, WalletReapprovalRequiredError } from '../src/typed-enbox.js';

/**
 * Builds a TypedEnbox instance over a stubbed DwnApi so the private
 * delegate configure path can be exercised without an agent.
 */
function createDelegateTypedEnbox(queryResult: unknown): any {
  const dwn = {
    connectedDid : 'did:dht:owner',
    isDelegate   : true,
    modules      : {
      query: async (): Promise<unknown> => queryResult,
    },
  } as unknown as DwnApi;
  return new TypedEnbox(dwn, defineModule({
    definition : { module: 'https://example.com/modules/demo', published: true, types: {}, structure: {} },
    codecs     : {},
  }));
}

const EncryptedModule = defineModule({
  definition: {
    module    : 'https://example.com/modules/delegate-duplicate',
    published : true,
    types     : { secret: { dataFormats: ['application/json'], encryptionRequired: true } },
    structure : { secret: {} },
  },
  codecs: { secret: recordCodecs.json<{ value: string }>() },
});

async function createDelegateImportFixture(options: {
  changeLocalDefinition?: (definition: ModuleDefinition) => ModuleDefinition;
  importStatus?: ModulesConfigureResponse['status'];
  localMissing?: boolean;
  localQueryStatus?: ModulesConfigureResponse['status'];
  remoteError?: unknown;
  remoteQueryStatus?: ModulesConfigureResponse['status'];
} = {}): Promise<{
    importedMessages: unknown[];
    importResult: ModulesConfigureResponse;
    localModule: Module;
    remoteModule: Module;
    typed: TypedEnbox<typeof EncryptedModule.definition, typeof EncryptedModule.codecs>;
  }> {
  const owner = await DidJwk.create();
  const ownerSigner = await owner.getSigner();
  const publicKeyJwk = await X25519.computePublicKey({ key: await X25519.generateKey() }) as PublicKeyJwk;
  const keyAgreement = { publicKeyJwk };
  const definition: ModuleDefinition = {
    ...EncryptedModule.definition,
    $keyAgreement : keyAgreement,
    structure     : { secret: { $keyAgreement: keyAgreement } },
  };
  const signer = {
    algorithm : ownerSigner.algorithm,
    keyId     : ownerSigner.keyId,
    sign      : (data: Uint8Array): Promise<Uint8Array> => ownerSigner.sign({ data }),
  };
  const remoteModule = new Module((await ModulesConfigure.create({
    definition, signer, messageTimestamp: '2026-11-06T00:00:00.000000Z',
  })).message);
  const localModule = new Module((await ModulesConfigure.create({
    definition       : options.changeLocalDefinition?.(structuredClone(definition)) ?? definition,
    signer,
    messageTimestamp : '2026-11-06T00:00:01.000000Z',
  })).message);
  const importResult: ModulesConfigureResponse = {
    status : options.importStatus ?? { code: 409, detail: 'Conflict' },
    module : remoteModule,
  };
  const importedMessages: unknown[] = [];
  const dwn = {
    connectedDid : owner.uri,
    isDelegate   : true,
    modules      : {
      query: async (request: ModulesQueryRequest): Promise<unknown> => {
        if (request.from === undefined) {
          return {
            status  : options.localQueryStatus ?? { code: 200, detail: 'OK' },
            modules : options.localMissing ? [] : [localModule],
          };
        }
        if (options.remoteError !== undefined) {
          throw options.remoteError;
        }
        if (options.remoteQueryStatus !== undefined) {
          return { status: options.remoteQueryStatus, modules: [] };
        }
        return { status: { code: 200, detail: 'OK' }, modules: [remoteModule] };
      },
    },
    importModuleConfiguration: async (message: unknown): Promise<ModulesConfigureResponse> => {
      importedMessages.push(message);
      return importResult;
    },
  } as unknown as DwnApi;
  return { importedMessages, importResult, localModule, remoteModule, typed: new TypedEnbox(dwn, EncryptedModule) };
}

describe('TypedEnbox delegate module ensure', () => {
  it('should surface authorization failures instead of reporting a missing module', async () => {
    const typed = createDelegateTypedEnbox({
      status  : { code: 401, detail: 'GrantAuthorizationGrantRevoked: grant has been revoked' },
      modules : [],
    });

    await expect(typed.configure()).rejects.toMatchObject({
      status: {
        code   : 401,
        detail : 'GrantAuthorizationGrantRevoked: grant has been revoked',
      },
    });
  });

  it('should require wallet reapproval when the wallet has not installed the module', async () => {
    const typed = createDelegateTypedEnbox({
      status  : { code: 200, detail: 'OK' },
      modules : [],
    });

    await expect(typed.configure()).rejects.toBeInstanceOf(WalletReapprovalRequiredError);
  });

  it('should reuse a matching local wallet configuration for implicit readiness', async () => {
    const requests: unknown[] = [];
    const typed = createDelegateTypedEnbox({
      status  : { code: 200, detail: 'OK' },
      modules : [{ definition: { module: 'https://example.com/modules/demo', published: true, types: {}, structure: {} } }],
    });
    const query = typed._dwn.modules.query;
    typed._dwn.modules.query = async (request: unknown): Promise<unknown> => {
      requests.push(request);
      return query(request);
    };

    await typed._autoConfigureOnce();

    expect(typed._configured).toBe(true);
    expect(requests).toEqual([{ filter: { module: 'https://example.com/modules/demo' } }]);
  });

  it('should return success and the active local module after a verified duplicate import', async () => {
    const fixture = await createDelegateImportFixture();
    const result = await fixture.typed.configure();

    expect(result.status).toEqual({ code: 200, detail: 'OK' });
    expect(result.module).toBe(fixture.localModule);
    expect(result.module).not.toBe(fixture.remoteModule);
    expect(fixture.importedMessages).toEqual([fixture.remoteModule.toJSON()]);
    expect(fixture.importResult.status.code).toBe(409);
    expect(fixture.typed.isConfigured).toBe(true);
  });

  it('should preserve a successful non-conflict import response', async () => {
    const fixture = await createDelegateImportFixture({ importStatus: { code: 202, detail: 'Accepted' } });
    expect(await fixture.typed.configure()).toBe(fixture.importResult);
    expect(fixture.typed.isConfigured).toBe(true);
  });

  it('should reject a duplicate when a different local policy remains active', async () => {
    const fixture = await createDelegateImportFixture({
      changeLocalDefinition: definition => ({ ...definition, published: false }),
    });
    await expect(fixture.typed.configure()).rejects.toThrow('not the active local definition');
    expect(fixture.typed.isConfigured).toBe(false);
  });

  it('should reject a duplicate when the active local encryption keys differ', async () => {
    const otherPublicKey = await X25519.computePublicKey({ key: await X25519.generateKey() }) as PublicKeyJwk;
    const fixture = await createDelegateImportFixture({
      changeLocalDefinition: definition => ({ ...definition, $keyAgreement: { publicKeyJwk: otherPublicKey } }),
    });
    await expect(fixture.typed.configure()).rejects.toThrow('not the active local definition');
    expect(fixture.typed.isConfigured).toBe(false);
  });

  it('should reject a duplicate without an active local module', async () => {
    const fixture = await createDelegateImportFixture({ localMissing: true });
    await expect(fixture.typed.configure()).rejects.toThrow('not the active local definition');
    expect(fixture.typed.isConfigured).toBe(false);
  });

  it('should preserve a non-conflict import error even when a matching local module exists', async () => {
    const fixture = await createDelegateImportFixture({ importStatus: { code: 401, detail: 'Unauthorized' } });
    await expect(fixture.typed.configure()).rejects.toMatchObject({ status: { code: 401, detail: 'Unauthorized' } });
    expect(fixture.typed.isConfigured).toBe(false);
  });

  it('should reject a duplicate when the local verification query fails', async () => {
    const fixture = await createDelegateImportFixture({ localQueryStatus: { code: 503, detail: 'Service Unavailable' } });
    await expect(fixture.typed.configure()).rejects.toMatchObject({ status: { code: 503, detail: 'Service Unavailable' } });
    expect(fixture.typed.isConfigured).toBe(false);
  });

  describe('offline fallback', () => {
    it('reuses a verified locally installed module when remote RPC fails offline', async () => {
      const rpcOfflineError = new Error(
        'Failed to send DWN RPC request: [{"url":"https://dev.dwn.enbox.id","message":"Failed to fetch"}]',
      );
      const fixture = await createDelegateImportFixture({ remoteError: rpcOfflineError });

      const result = await fixture.typed.configure();

      expect(result.status).toEqual({ code: 200, detail: 'OK' });
      expect(result.module).toBe(fixture.localModule);
      expect(fixture.importedMessages).toEqual([]);
      expect(fixture.typed.isConfigured).toBe(true);
    });

    it('reuses a verified locally installed module when DID resolution reports NetworkUnavailable', async () => {
      const didOfflineError = new Error('Unable to resolve DID', {
        cause: {
          status          : 'resolution-failed',
          didUri          : 'did:dht:owner',
          message         : 'DHT gateway unreachable',
          resolutionError : 'internalError',
          cause           : { errorCause: DidResolutionErrorCause.NetworkUnavailable },
        },
      });
      const fixture = await createDelegateImportFixture({ remoteError: didOfflineError });

      const result = await fixture.typed.configure();

      expect(result.status).toEqual({ code: 200, detail: 'OK' });
      expect(result.module).toBe(fixture.localModule);
      expect(fixture.typed.isConfigured).toBe(true);
    });

    it('rethrows the network error when offline and no local module is installed', async () => {
      const rpcOfflineError = new Error(
        'Failed to send DWN RPC request: [{"url":"https://dev.dwn.enbox.id","message":"Failed to fetch"}]',
      );
      const fixture = await createDelegateImportFixture({
        localMissing : true,
        remoteError  : rpcOfflineError,
      });

      await expect(fixture.typed.configure()).rejects.toBe(rpcOfflineError);
      expect(fixture.typed.isConfigured).toBe(false);
    });

    it('rejects with WalletReapprovalRequiredError when offline and the local module drifted', async () => {
      const rpcOfflineError = new TypeError('Failed to fetch');
      const fixture = await createDelegateImportFixture({
        changeLocalDefinition : definition => ({ ...definition, published: false }),
        remoteError           : rpcOfflineError,
      });

      await expect(fixture.typed.configure()).rejects.toBeInstanceOf(WalletReapprovalRequiredError);
      expect(fixture.typed.isConfigured).toBe(false);
    });

    it('rejects with WalletReapprovalRequiredError when offline and the local module lacks $keyAgreement keys', async () => {
      const rpcOfflineError = new TypeError('Failed to fetch');
      const dwn = {
        connectedDid : 'did:dht:owner',
        isDelegate   : true,
        modules      : {
          query: async (request: ModulesQueryRequest): Promise<unknown> => {
            if (request.from !== undefined) {
              throw rpcOfflineError;
            }
            return {
              status  : { code: 200, detail: 'OK' },
              modules : [{ definition: EncryptedModule.definition }],
            };
          },
        },
      } as unknown as DwnApi;
      const typed = new TypedEnbox(dwn, EncryptedModule);

      await expect(typed.configure()).rejects.toBeInstanceOf(WalletReapprovalRequiredError);
      expect(typed.isConfigured).toBe(false);
    });

    it('never masks remote 401 or 403 authorization errors even when a valid local module exists', async () => {
      for (const status of [
        { code: 401, detail: 'GrantAuthorizationGrantRevoked: grant has been revoked' },
        { code: 403, detail: 'Forbidden' },
      ]) {
        const fixture = await createDelegateImportFixture({ remoteQueryStatus: status });

        await expect(fixture.typed.configure()).rejects.toMatchObject({
          name: DwnResponseError.name,
          status,
        });
        expect(fixture.typed.isConfigured).toBe(false);
      }
    });

    it('never masks untrusted, tampered, or malformed remote errors even when a valid local module exists', async () => {
      const untrustedErrors: unknown[] = [
        new Error('Failed to send DWN RPC request: [{"url":"https://dwn.example","message":"Remote DWN response verification failed: invalid signature."}]'),
        new Error('Failed to send DWN RPC request: [{"url":"https://dwn.example","message":"(-50401) - Unauthorized"}]'),
        new Error('Failed to send DWN RPC request: [{"url":"https://dwn.example","message":"failed to parse json rpc response. dwn url: https://dwn.example, status: 502"}]'),
        new DwnRpcError(JsonRpcErrorCodes.Forbidden, 'Forbidden'),
      ];

      for (const remoteError of untrustedErrors) {
        const fixture = await createDelegateImportFixture({ remoteError });

        await expect(fixture.typed.configure()).rejects.toBe(remoteError);
        expect(fixture.typed.isConfigured).toBe(false);
      }
    });

    it('keeps explicit verifyInstalled() strict when offline instead of falsely reporting up-to-date', async () => {
      const rpcOfflineError = new Error(
        'Failed to send DWN RPC request: [{"url":"https://dev.dwn.enbox.id","message":"Failed to fetch"}]',
      );
      const fixture = await createDelegateImportFixture({ remoteError: rpcOfflineError });

      await expect(fixture.typed.verifyInstalled()).rejects.toBe(rpcOfflineError);
    });

    it('reuses a verified composed local dependency graph when offline and rejects incompatible local dependencies', async () => {
      const Provider = defineModule({
        definition: {
          module    : 'https://example.com/modules/offline-provider',
          published : true,
          types     : { note: { dataFormats: ['text/plain'] } },
          structure : { note: {} },
        },
        codecs: { note: recordCodecs.text() },
      });
      const Consumer = defineModule({
        definition: {
          module    : 'https://example.com/modules/offline-consumer',
          published : true,
          uses      : { provider: Provider.definition.module },
          types     : { comment: { dataFormats: ['text/plain'] } },
          structure : { note: { $ref: 'provider:note', comment: {} } },
        },
        codecs       : { comment: recordCodecs.text() },
        dependencies : { provider: Provider },
      });

      const localModules = new Map<string, Module>([
        [Provider.definition.module, { definition: Provider.definition } as unknown as Module],
        [Consumer.definition.module, { definition: Consumer.definition } as unknown as Module],
      ]);
      const offlineError = new Error(
        'Failed to send DWN RPC request: [{"url":"https://dev.dwn.enbox.id","message":"Failed to fetch"}]',
      );
      const dwn = {
        connectedDid : 'did:dht:owner',
        isDelegate   : true,
        modules      : {
          query: async (request: ModulesQueryRequest): Promise<unknown> => {
            if (request.from !== undefined) {
              throw offlineError;
            }
            const found = localModules.get(request.filter.module);
            return { status: { code: 200, detail: 'OK' }, modules: found === undefined ? [] : [found] };
          },
        },
      } as unknown as DwnApi;

      // 1. Valid local dependency graph succeeds offline.
      const validTyped = new TypedEnbox(dwn, Consumer);
      const configured = await validTyped.configure();
      expect(configured.status).toEqual({ code: 200, detail: 'OK' });
      expect(validTyped.isConfigured).toBe(true);

      // 2. Incompatible local dependency representation is rejected even offline.
      localModules.set(Provider.definition.module, {
        definition: {
          ...Provider.definition,
          types: { note: { dataFormats: ['application/json'] } },
        },
      } as unknown as Module);
      const driftedTyped = new TypedEnbox(dwn, Consumer);
      await expect(driftedTyped.configure()).rejects.toThrow('incompatible attachment');
      expect(driftedTyped.isConfigured).toBe(false);

      // 3. Missing local dependency fails cleanly with the network error.
      localModules.delete(Provider.definition.module);
      const missingDepTyped = new TypedEnbox(dwn, Consumer);
      await expect(missingDepTyped.configure()).rejects.toBe(offlineError);
      expect(missingDepTyped.isConfigured).toBe(false);
    });

    it('restarts from the complete local graph when connectivity drops mid-preload and never masks 401/403', async () => {
      const Provider = defineModule({
        definition: {
          module    : 'https://example.com/modules/partial-provider',
          published : true,
          types     : { note: { dataFormats: ['text/plain'] } },
          structure : { note: {} },
        },
        codecs: { note: recordCodecs.text() },
      });
      const Consumer = defineModule({
        definition: {
          module    : 'https://example.com/modules/partial-consumer',
          published : true,
          uses      : { provider: Provider.definition.module },
          types     : { comment: { dataFormats: ['text/plain'] } },
          structure : { note: { $ref: 'provider:note', comment: {} } },
        },
        codecs       : { comment: recordCodecs.text() },
        dependencies : { provider: Provider },
      });

      const localModules = new Map<string, Module>([
        [Provider.definition.module, { definition: Provider.definition } as unknown as Module],
        [Consumer.definition.module, { definition: Consumer.definition } as unknown as Module],
      ]);
      const networkError = new TypeError('Failed to fetch');

      // 1. Remote Provider (prepareDependencies + verifyDependencyContracts) and Consumer root succeed,
      //    then Consumer's preload query for Provider fails with TypeError('Failed to fetch').
      let remoteProviderCalls = 0;
      let importCalls = 0;
      const dwn = {
        connectedDid : 'did:dht:owner',
        isDelegate   : true,
        modules      : {
          query: async (request: ModulesQueryRequest): Promise<unknown> => {
            if (request.from !== undefined) {
              if (request.filter.module === Provider.definition.module) {
                remoteProviderCalls++;
                if (remoteProviderCalls >= 3) {
                  throw networkError;
                }
                return {
                  status  : { code: 200, detail: 'OK' },
                  modules : [{ definition: Provider.definition, toJSON: (): unknown => ({}) }],
                };
              }
              return {
                status  : { code: 200, detail: 'OK' },
                modules : [{ definition: Consumer.definition, toJSON: (): unknown => ({}) }],
              };
            }
            const found = localModules.get(request.filter.module);
            return { status: { code: 200, detail: 'OK' }, modules: found === undefined ? [] : [found] };
          },
        },
        importModuleConfiguration: async (): Promise<unknown> => {
          importCalls++;
          return { status: { code: 202, detail: 'Accepted' } };
        },
      } as unknown as DwnApi;

      const typed = new TypedEnbox(dwn, Consumer);
      const configured = await typed.configure();
      expect(configured.status).toEqual({ code: 200, detail: 'OK' });
      expect(typed.isConfigured).toBe(true);
      expect(remoteProviderCalls).toBe(3);
      expect(importCalls).toBe(1); // Only Provider was imported during ensureInstalled; Consumer fell back cleanly before import.

      // 2. If local Consumer drifted, mid-preload fallback must re-validate local Consumer and reject.
      remoteProviderCalls = 0;
      localModules.set(Consumer.definition.module, {
        definition: {
          ...Consumer.definition,
          types: { comment: { dataFormats: ['application/json'] } },
        },
      } as unknown as Module);
      const driftedTyped = new TypedEnbox(dwn, Consumer);
      await expect(driftedTyped.configure()).rejects.toThrow(WalletReapprovalRequiredError);
      expect(driftedTyped.isConfigured).toBe(false);

      // 3. A 403 on the dependency preload query must surface DwnResponseError, never fall back to local.
      localModules.set(Consumer.definition.module, { definition: Consumer.definition } as unknown as Module);
      let authProviderCalls = 0;
      const forbiddenDwn = {
        ...dwn,
        modules: {
          query: async (request: ModulesQueryRequest): Promise<unknown> => {
            if (request.from !== undefined && request.filter.module === Provider.definition.module) {
              authProviderCalls++;
              if (authProviderCalls >= 3) {
                return { status: { code: 403, detail: 'Forbidden' }, modules: [] };
              }
            }
            return dwn.modules.query(request);
          },
        },
      } as unknown as DwnApi;
      const forbiddenTyped = new TypedEnbox(forbiddenDwn, Consumer);
      await expect(forbiddenTyped.configure()).rejects.toMatchObject({
        name   : DwnResponseError.name,
        status : { code: 403, detail: 'Forbidden' },
      });
      expect(forbiddenTyped.isConfigured).toBe(false);
    });

    it('never mixes remote and local revisions when multi-dependency contract verification loses connectivity partway through', async () => {
      const DepA = defineModule({
        definition: {
          module    : 'https://example.com/modules/dep-a',
          published : true,
          types     : { item: { dataFormats: ['text/plain'] } },
          structure : { item: {} },
        },
        codecs: { item: recordCodecs.text() },
      });
      const DepB = defineModule({
        definition: {
          module    : 'https://example.com/modules/dep-b',
          published : true,
          types     : { tag: { dataFormats: ['text/plain'] } },
          structure : { tag: {} },
        },
        codecs: { tag: recordCodecs.text() },
      });
      const App = defineModule({
        definition: {
          module    : 'https://example.com/modules/multi-dep-app',
          published : true,
          uses      : { a: DepA.definition.module, b: DepB.definition.module },
          types     : { note: { dataFormats: ['text/plain'] } },
          structure : {
            item : { $ref: 'a:item', note: {} },
            tag  : { $ref: 'b:tag', note: {} },
          },
        },
        codecs       : { note: recordCodecs.text() },
        dependencies : { a: DepA, b: DepB },
      });

      const networkError = new TypeError('Failed to fetch');
      const localModules = new Map<string, Module>([
        // Local DepA is incompatible while remote DepA matches — mixing remote DepA + local DepB would falsely pass!
        [DepA.definition.module, {
          definition: {
            ...DepA.definition,
            types: { item: { dataFormats: ['application/json'] } },
          },
        } as unknown as Module],
        [DepB.definition.module, { definition: DepB.definition } as unknown as Module],
        [App.definition.module, { definition: App.definition } as unknown as Module],
      ]);

      let depARemoteCalls = 0;
      const dwn = {
        connectedDid : 'did:dht:owner',
        isDelegate   : true,
        modules      : {
          query: async (request: ModulesQueryRequest): Promise<unknown> => {
            if (request.from !== undefined) {
              if (request.filter.module === DepA.definition.module) {
                depARemoteCalls++;
                // First call is DepA.ensureInstalled() (falls back to local); second call is verifyDependencyContracts()
                // where DepA succeeds remotely while DepB fails — proving partial remote + local graphs are never mixed.
                if (depARemoteCalls >= 2) {
                  return {
                    status  : { code: 200, detail: 'OK' },
                    modules : [{ definition: DepA.definition, toJSON: (): unknown => ({}) }],
                  };
                }
              }
              throw networkError;
            }
            const found = localModules.get(request.filter.module);
            return { status: { code: 200, detail: 'OK' }, modules: found === undefined ? [] : [found] };
          },
        },
        importModuleConfiguration: async (): Promise<unknown> => ({ status: { code: 202, detail: 'Accepted' } }),
      } as unknown as DwnApi;

      // Restarting contract verification from the complete local graph detects incompatible local DepA.
      const mixedTyped = new TypedEnbox(dwn, App);
      await expect(mixedTyped.configure()).rejects.toThrow('incompatible attachment');
      expect(depARemoteCalls).toBe(2);
      expect(mixedTyped.isConfigured).toBe(false);

      // Explicit verifyInstalled() stays strictly remote and surfaces the raw network error.
      const verifyTyped = new TypedEnbox(dwn, App);
      await expect(verifyTyped.verifyInstalled()).rejects.toBe(networkError);
    });
  });

});
