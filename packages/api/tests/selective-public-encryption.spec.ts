import type { AnonymousDwnApi } from '@enbox/agent';
import type { BearerDid } from '@enbox/dids';
import type { ModuleDefinition, RecordsQueryReply, RecordsReadReply, RecordsWriteMessage } from '@enbox/dwn-sdk-js';

import sinon from 'sinon';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';

import { PlatformAgentTestHarness } from '@enbox/agent/test';
import { processConnectedGrants } from '@enbox/auth';
import {
  CONTEXT_DERIVATION_SCHEME,
  DwnConstant,
  DwnInterfaceName,
  DwnMethodName,
  Encoder,
  Time,
} from '@enbox/dwn-sdk-js';
import {
  createGrantKeyRecordsForGrants,
  DwnInterface,
  EnboxUserAgent,
  getEncryptionKeyInfo,
  PublishableContextKeyError,
} from '@enbox/agent';

import { DwnApi } from '../src/dwn-api.js';
import { DwnReaderApi } from '../src/dwn-reader-api.js';
import { Enbox } from '../src/enbox.js';
import { ReadOnlyRecord } from '../src/read-only-record.js';
import { Record } from '../src/record.js';
import { recordCodecs } from '../src/record-codec.js';
import { recordRepresentationsEqual } from '../src/module-definition-utils.js';
import { TestDataGenerator } from './utils/test-data-generator.js';
import { testDwnUrl } from './utils/test-config.js';
import { TypedEnbox } from '../src/typed-enbox.js';
import { defineModule, resolveTypedModuleGraph } from '../src/define-module.js';
import { publishModule, publishRecord } from './utils/test-dwn-operations.js';

const testDwnUrls: string[] = [testDwnUrl];

function createNotebookDefinition(suffix: string): ModuleDefinition {
  return {
    module    : `https://example.com/modules/notebook-${suffix}`,
    published : true,
    types     : {
      page        : { dataFormats: ['application/json', 'text/plain'], encryptionRequired: true },
      delta       : { dataFormats: ['application/json', 'text/plain'], encryptionRequired: true },
      attachment  : { dataFormats: ['application/octet-stream'], encryptionRequired: true },
      summary     : { dataFormats: ['application/json'], encryptionRequired: true },
      privateNote : { dataFormats: ['text/plain'], encryptionRequired: true },
      plainNote   : { dataFormats: ['text/plain'] },
      editor      : { dataFormats: ['application/json'] },
      file        : { dataFormats: ['text/plain'], encryptionRequired: true },
    },
    structure: {
      page: {
        $publishable : true,
        $actions     : [{ role: 'page/editor', can: ['read'] }],
        editor       : { $role: true, $actions: [{ who: 'recipient', of: 'page/editor', can: ['read'] }] },
        delta        : {
          $publishable : 'inherit',
          $actions     : [{ role: 'page/editor', can: ['create', 'update', 'co-update', 'read'] }],
        },
        attachment  : { $publishable: 'inherit' },
        summary     : { $publishable: 'inherit', $recordLimit: { max: 1 } },
        privateNote : {},
        plainNote   : { $actions: [{ who: 'anyone', can: ['read'] }] },
      },
      file: { $publishable: true },
    },
  };
}

function makeStubWrite(
  recordId: string,
  contextId: string,
  opts: { published?: boolean; keyId?: string; wrap?: { contextId: string; keyId: string } } = {},
): RecordsWriteMessage {
  const keyId = opts.keyId ?? `key-${recordId}`;
  const jwk = { kty: 'OKP', crv: 'X25519', x: 'x' } as const;
  return {
    recordId,
    contextId,
    authorization : { signature: { payload: '', signatures: [] } } as unknown as RecordsWriteMessage['authorization'],
    descriptor    : {
      interface        : DwnInterfaceName.Records,
      method           : DwnMethodName.Write,
      module           : 'https://example.com/mod',
      modulePath       : opts.wrap ? 'page/delta' : 'page',
      dataFormat       : 'text/plain',
      dataCid          : `cid-${recordId}`,
      dataSize         : 10,
      dateCreated      : '2026-01-01T00:00:00.000000Z',
      messageTimestamp : '2026-01-01T00:00:00.000000Z',
      ...(opts.published === undefined ? {} : { published: opts.published }),
    },
    encryption: {
      algorithm            : 'A256CTR' as any,
      initializationVector : 'iv',
      keyEncryption        : opts.wrap ? [{
        algorithm          : 'X25519-HKDF-SHA256+A256KW' as any,
        derivationScheme   : CONTEXT_DERIVATION_SCHEME,
        encryptedKey       : 'enc',
        ephemeralPublicKey : jwk,
        module             : 'https://example.com/mod',
        contextPath        : 'page',
        ...opts.wrap,
      }] : [],
      ...(opts.published ? {
        contextKey: {
          keyId, publicKeyJwk     : jwk,
          sealedPrivateKey : {
            algorithm          : 'X25519-HKDF-SHA256+A256KW' as any, derivationScheme   : 'contextSeal',
            encryptedKey       : 'enc', ephemeralPublicKey : jwk, keyId              : 'seal-key',
          },
        },
        publicKeys: [{ keyId, privateKeyJwk: { ...jwk, d: 'd' } }],
      } : {}),
    },
  };
}

describe('Selective public encryption (@enbox/api)', () => {
  let harnesses: PlatformAgentTestHarness[];
  let aliceHarness: PlatformAgentTestHarness;
  let bobHarness: PlatformAgentTestHarness;
  let daveHarness: PlatformAgentTestHarness;
  let delegateHarness: PlatformAgentTestHarness;
  let aliceDid: BearerDid;
  let bobDid: BearerDid;
  let daveDid: BearerDid;
  let delegateDid: BearerDid;
  let dwnAlice: DwnApi;
  let dwnBob: DwnApi;
  let dwnDave: DwnApi;
  let definition: ModuleDefinition;

  beforeAll(async () => {
    harnesses = await Promise.all(['alice', 'bob', 'dave', 'delegate'].map(async (name) => {
      const h = await PlatformAgentTestHarness.setup({
        agentClass: EnboxUserAgent, agentStores: 'memory', testDataLocation: `__TESTDATA__/api-selective-publish-${name}`,
      });
      await h.clearStorage();
      await h.createAgentDid();
      return h;
    }));
    [aliceHarness, bobHarness, daveHarness, delegateHarness] = harnesses;
    aliceDid = (await aliceHarness.createIdentity({ name: 'Alice', testDwnUrls })).did;
    bobDid = (await bobHarness.createIdentity({ name: 'Bob', testDwnUrls })).did;
    daveDid = (await daveHarness.createIdentity({ name: 'Dave', testDwnUrls })).did;
    delegateDid = (await delegateHarness.createIdentity({ name: 'Delegate', testDwnUrls })).did;
    dwnAlice = new DwnApi({ agent: aliceHarness.agent, connectedDid: aliceDid.uri });
    dwnBob = new DwnApi({ agent: bobHarness.agent, connectedDid: bobDid.uri });
    dwnDave = new DwnApi({ agent: daveHarness.agent, connectedDid: daveDid.uri });
  });

  beforeEach(async () => {
    sinon.restore();
    for (const h of harnesses) {
      await h.syncStore.clear();
      await h.dwnDataStore.clear();
      await h.dwnMessageStore.clear();
      await h.dwnResumableTaskStore.clear();
      await h.agent.permissions.clear();
      h.dwnStores.clear();
      h.agent.dwn.clearDelegateDecryptionKeys();
    }
    definition = createNotebookDefinition(TestDataGenerator.randomString(12));
  });

  afterEach(() => { sinon.restore(); });

  afterAll(async () => {
    sinon.restore();
    for (const h of [...harnesses].reverse()) {
      await h.clearStorage();
      await h.closeStorage();
    }
  });

  async function installOnAlice(publishToRemote = false): Promise<ModuleDefinition> {
    const { status, module } = await dwnAlice.modules.configure({ definition });
    expect(status.code).toBe(202);
    if (publishToRemote) {
      expect((await publishModule(aliceHarness.agent, module!, aliceDid.uri, aliceDid.uri)).status.code).toBe(202);
    }
    return module!.definition;
  }

  async function writeAlice(
    modulePath: string,
    data: string | Blob,
    extra: { dataFormat?: string; parentContextId?: string; published?: boolean; recipient?: string } = {},
  ): Promise<Record> {
    const { status, record } = await dwnAlice.records.write({
      data, dataFormat: extra.dataFormat ?? 'text/plain', module: definition.module, modulePath, ...extra,
    });
    expect(status.code).toBe(202);
    return record!;
  }

  it('should handle Record.update() publish/withdraw/replace transitions and clear cached ancestors on mutation', async () => {
    await installOnAlice();

    const page = await writeAlice('page', 'initial private page');
    expect(page.effectivePublicVisibility).toBe('private');
    expect(page.publishedAncestors).toEqual([]);
    const initialContextKey = structuredClone(page.encryption!.contextKey!);

    // Metadata-only publish -> 'direct', 0 RecordsRead lookups, immutable contextKey.
    const processSpy = sinon.spy(aliceHarness.agent, 'processDwnRequest');
    await page.update({ published: true });
    expect(processSpy.getCalls().filter(c => c.args[0].messageType === DwnInterface.RecordsRead)).toHaveLength(0);
    expect(page.published).toBe(true);
    expect(page.encryption?.contextKey).toEqual(initialContextKey);
    expect(page.encryption?.publicKeys?.map(k => k.keyId)).toEqual([initialContextKey.keyId]);
    expect(page.effectivePublicVisibility).toBe('direct');
    expect(page.toJSON().effectivePublicVisibility).toBe('direct');

    // Tag-only edit while published preserves publicKeys; metadata-only withdraw strips publicKeys (0 reads).
    processSpy.resetHistory();
    await page.update({ tags: { stage: 'live' } });
    await page.update({ published: false });
    expect(processSpy.getCalls().filter(c => c.args[0].messageType === DwnInterface.RecordsRead)).toHaveLength(0);
    expect(page.encryption?.publicKeys).toBeUndefined();
    expect(page.encryption?.contextKey).toEqual(initialContextKey);
    expect(page.effectivePublicVisibility).toBe('private');

    // Replacement-data publish preserves immutable contextKey.
    await page.update({ data: 'replaced published body', published: true });
    expect(page.encryption?.contextKey).toEqual(initialContextKey);
    expect(page.effectivePublicVisibility).toBe('direct');
    expect(await page.data.text()).toBe('replaced published body');

    // Inheriting child: newly created is 'unknown'; read under published parent is 'inherited'.
    const delta = await writeAlice('page/delta', 'v1 delta', { parentContextId: page.contextId });
    expect(delta.effectivePublicVisibility).toBe('unknown');

    const { record: cachedInherited } = await dwnAlice.records.read({ filter: { recordId: delta.id } });
    expect(cachedInherited!.effectivePublicVisibility).toBe('inherited');
    expect(cachedInherited!.publishedAncestors.map(a => a.recordId)).toEqual([page.id]);

    // Out-of-band parent withdrawal -> updating earlier handle clears cached ancestors ('unknown', NOT stale 'inherited').
    await page.update({ published: false });
    expect(page.effectivePublicVisibility).toBe('private');
    await cachedInherited!.update({ data: 'v2 delta' });
    expect(cachedInherited!.effectivePublicVisibility).toBe('unknown');
    expect(cachedInherited!.publishedAncestors).toEqual([]);
    const { record: freshPrivate } = await dwnAlice.records.read({ filter: { recordId: delta.id } });
    expect(freshPrivate!.effectivePublicVisibility).toBe('private');

    // Out-of-band parent publication -> updating earlier private handle clears cached ancestors ('unknown', NOT stale 'private').
    await page.update({ published: true });
    await freshPrivate!.update({ data: 'v3 delta' });
    expect(freshPrivate!.effectivePublicVisibility).toBe('unknown');
    const { record: freshInherited } = await dwnAlice.records.read({ filter: { recordId: delta.id } });
    expect(freshInherited!.effectivePublicVisibility).toBe('inherited');
    expect(freshInherited!.publishedAncestors.map(a => a.recordId)).toEqual([page.id]);

    await freshInherited!.delete();
    expect(freshInherited!.deleted).toBe(true);
    expect(freshInherited!.publishedAncestors).toEqual([]);
    expect(freshInherited!.effectivePublicVisibility).toBe('private');
  });

  it('should scope publishedAncestors per record in mixed public/private parent queries', async () => {
    await installOnAlice();

    const pubPage = await writeAlice('page', 'public', { published: true });
    const privPage = await writeAlice('page', 'private');
    const pubDelta = await writeAlice('page/delta', 'd1', { parentContextId: pubPage.contextId });
    const privDelta = await writeAlice('page/delta', 'd2', { parentContextId: privPage.contextId });
    const privateNote = await writeAlice('page/privateNote', 'secret', { parentContextId: pubPage.contextId });
    expect(privateNote.effectivePublicVisibility).toBe('private');

    const { records } = await dwnAlice.records.query({
      filter: { module: definition.module, modulePath: 'page/delta', parentId: [pubPage.id, privPage.id] },
    });
    expect(records).toHaveLength(2);
    const hitPub = records.find(r => r.id === pubDelta.id)!;
    const hitPriv = records.find(r => r.id === privDelta.id)!;
    expect(hitPub.effectivePublicVisibility).toBe('inherited');
    expect(hitPub.publishedAncestors.map(a => a.recordId)).toEqual([pubPage.id]);
    expect(hitPriv.effectivePublicVisibility).toBe('private');
    expect(hitPriv.publishedAncestors).toEqual([]);

    const { records: notes } = await dwnAlice.records.query({
      filter: { module: definition.module, modulePath: 'page/privateNote', contextId: pubPage.contextId },
    });
    expect(notes[0].effectivePublicVisibility).toBe('private');
    expect(notes[0].publishedAncestors).toEqual([]);
  });

  it('should decrypt inline and lazy (>30KB) records across owner, role, non-owner, and anonymous DwnReaderApi', async () => {
    await installOnAlice(true);
    const { module: bobMod } = await dwnBob.modules.configure({ definition });
    expect((await publishModule(bobHarness.agent, bobMod!, bobDid.uri, bobDid.uri)).status.code).toBe(202);

    const largePageBytes = new Uint8Array(DwnConstant.maxDataSizeAllowedToBeEncoded + 1024).fill(0x41);
    const largeAttachmentBytes = new Uint8Array(DwnConstant.maxDataSizeAllowedToBeEncoded + 1536).fill(0x42);

    const page = await writeAlice('page', new Blob([largePageBytes], { type: 'text/plain' }), { published: true });
    const editorRole = await writeAlice('page/editor', JSON.stringify({ role: 'editor' }), {
      dataFormat: 'application/json', parentContextId: page.contextId, recipient: bobDid.uri,
    });
    const delta = await writeAlice('page/delta', 'inline delta', { parentContextId: page.contextId });
    const attachment = await writeAlice(
      'page/attachment',
      new Blob([largeAttachmentBytes], { type: 'application/octet-stream' }),
      { dataFormat: 'application/octet-stream', parentContextId: page.contextId },
    );

    const audiences = (await dwnAlice.records.query({ filter: { module: definition.module, modulePath: '$encryption/audience' } })).records;
    const deliveries = (await dwnAlice.records.query({ filter: { module: definition.module, modulePath: '$encryption/delivery' } })).records;
    for (const record of [...audiences, page, editorRole, ...deliveries, delta, attachment]) {
      await publishRecord(aliceHarness.agent, record, aliceDid.uri, aliceDid.uri);
    }

    // 1. Owner read
    const ownerRead = await dwnAlice.records.read({ filter: { recordId: delta.id } });
    expect(ownerRead.record!.effectivePublicVisibility).toBe('inherited');
    expect(await ownerRead.record!.data.text()).toBe('inline delta');

    // 2. Role collaborator (Bob) reads and updates inheriting child on Alice's remote DWN
    const roleRead = await dwnBob.records.read({
      from: aliceDid.uri, filter: { recordId: delta.id }, moduleRole: 'page/editor',
    });
    expect(roleRead.record!.effectivePublicVisibility).toBe('inherited');
    await roleRead.record!.update({ from: aliceDid.uri, moduleRole: 'page/editor', data: 'bob updated delta' });
    expect(roleRead.record!.effectivePublicVisibility).toBe('unknown');

    // 3. Signed-in non-owner (Dave) queries inline & lazy >30KB inherited children
    const daveDeltas = await dwnDave.records.query({
      from: aliceDid.uri, filter: { module: definition.module, modulePath: 'page/delta', parentId: page.id },
    });
    expect(daveDeltas.records[0].effectivePublicVisibility).toBe('inherited');
    expect(await daveDeltas.records[0].data.text()).toBe('bob updated delta');

    const daveAttachments = await dwnDave.records.query({
      from: aliceDid.uri, filter: { module: definition.module, modulePath: 'page/attachment', contextId: page.contextId },
    });
    expect(await daveAttachments.records[0].data.bytes()).toEqual(largeAttachmentBytes);
    expect(daveAttachments.records[0].publishedAncestors.map(a => a.recordId)).toEqual([page.id]);

    // 4. Anonymous DwnReaderApi: query (>30KB page + inherited attachment), same-dataCid metadata refresh, read, count
    const { dwn: reader } = Enbox.anonymous();
    const anonPage = (await reader.records.query({
      from: aliceDid.uri, filter: { module: definition.module, modulePath: 'page' },
    })).records[0];
    const davePage = (await dwnDave.records.query({
      from: aliceDid.uri, filter: { module: definition.module, modulePath: 'page' },
    })).records[0];
    expect((davePage.rawMessage as RecordsWriteMessage).descriptor.tags).toBeUndefined();

    await page.update({ tags: { rev: '2' } });
    await publishRecord(aliceHarness.agent, page, aliceDid.uri, aliceDid.uri);

    expect(await anonPage.data.bytes()).toEqual(largePageBytes);
    expect(anonPage.effectivePublicVisibility).toBe('direct');
    expect(anonPage.tags?.rev).toBe('2');
    expect(await davePage.data.bytes()).toEqual(largePageBytes);
    expect((davePage.rawMessage as RecordsWriteMessage).descriptor.tags?.rev).toBe('2');

    const anonAttachments = await reader.records.query({
      from: aliceDid.uri, filter: { module: definition.module, modulePath: 'page/attachment', parentId: page.id },
    });
    expect(anonAttachments.records[0].effectivePublicVisibility).toBe('inherited');
    expect(await anonAttachments.records[0].data.bytes()).toEqual(largeAttachmentBytes);

    const anonDeltaRead = await reader.records.read({ from: aliceDid.uri, filter: { recordId: delta.id } });
    expect(anonDeltaRead.record!.effectivePublicVisibility).toBe('inherited');
    expect(await anonDeltaRead.record!.data.text()).toBe('bob updated delta');
    expect((await reader.records.count({
      from: aliceDid.uri, filter: { module: definition.module, modulePath: 'page/delta', parentId: page.id },
    })).count).toBe(1);

    // 5. Local lazy Record refreshes publishedAncestors ('unknown' -> 'inherited' -> 'private')
    const lazyRecord = new Record(aliceHarness.agent, {
      ...attachment.rawMessage as RecordsWriteMessage,
      author       : aliceDid.uri, connectedDid : aliceDid.uri,
      dataAccess   : { author: aliceDid.uri, remote: false, target: aliceDid.uri },
    });
    expect(lazyRecord.effectivePublicVisibility).toBe('unknown');
    expect(await lazyRecord.data.bytes()).toEqual(largeAttachmentBytes);
    expect(lazyRecord.effectivePublicVisibility).toBe('inherited');

    const dataAccessHandle = new Record(aliceHarness.agent, {
      ...attachment.rawMessage as RecordsWriteMessage,
      author       : aliceDid.uri, connectedDid : aliceDid.uri,
      dataAccess   : { author: aliceDid.uri, remote: false, target: aliceDid.uri, publishedAncestors: [page.rawMessage as RecordsWriteMessage] },
    });
    expect(dataAccessHandle.effectivePublicVisibility).toBe('inherited');

    await page.update({ published: false });
    await publishRecord(aliceHarness.agent, page, aliceDid.uri, aliceDid.uri);
    expect(await lazyRecord.data.bytes()).toEqual(largeAttachmentBytes);
    expect(lazyRecord.effectivePublicVisibility).toBe('private');

    const postWithdrawRead = await reader.records.read({ from: aliceDid.uri, filter: { recordId: delta.id } });
    expect(postWithdrawRead.status.code).toBe(401);
    expect(postWithdrawRead.record).toBeUndefined();
  });

  it('should enforce delegate read grantKey for publish/withdraw via PublishableContextKeyError', async () => {
    const installedDef = await installOnAlice(true);
    const delegateKeyInfo = await getEncryptionKeyInfo(delegateHarness.agent, delegateDid.uri);

    const grantAndImport = async (method: DwnMethodName): Promise<void> => {
      const { message: grant } = await aliceHarness.agent.permissions.createGrant({
        author      : aliceDid.uri,
        grantedTo   : delegateDid.uri,
        dateExpires : Time.createOffsetTimestamp({ seconds: 300 }),
        delegated   : true,
        scope       : { interface: DwnInterfaceName.Records, method, module: definition.module },
        store       : true,
      });
      const grantKeys = await createGrantKeyRecordsForGrants({
        agent                : aliceHarness.agent,
        ownerDid             : aliceDid.uri,
        granteeDid           : delegateDid.uri,
        granteeRootPublicKey : delegateKeyInfo.publicKeyJwk,
        grantMessages        : [grant],
        moduleDefinitions    : [installedDef],
      });
      for (const { encodedData, ...rawMessage } of [grant, ...grantKeys]) {
        const { reply } = await aliceHarness.agent.sendDwnRequest({
          author      : aliceDid.uri, target      : aliceDid.uri, messageType : DwnInterface.RecordsWrite, rawMessage,
          dataStream  : new Blob([Encoder.base64UrlToBytes(encodedData)]),
        });
        expect(reply.status.code).toBe(202);
      }
      await processConnectedGrants({
        grants: [grant], connectedDid: aliceDid.uri, delegateDid: delegateDid.uri, agent: delegateHarness.agent as EnboxUserAgent,
      });
    };

    await grantAndImport(DwnMethodName.Write);
    const { modules } = await dwnAlice.modules.query({ filter: { module: definition.module } });
    const dwnDelegate = new DwnApi({ agent: delegateHarness.agent, connectedDid: aliceDid.uri, delegateDid: delegateDid.uri });
    expect((await dwnDelegate.importModuleConfiguration(modules[0].toJSON())).status.code).toBe(202);

    const { record: file } = await dwnDelegate.records.write({
      data: 'delegate private file', dataFormat: 'text/plain', module: definition.module, modulePath: 'file',
    });
    expect(file!.effectivePublicVisibility).toBe('private');

    let err: unknown;
    try { await file!.update({ published: true }); } catch (error) { err = error; }
    expect(err).toBeInstanceOf(PublishableContextKeyError);
    expect((err as PublishableContextKeyError).reason).toBe('missing-read-grant-key');
    expect(file!.effectivePublicVisibility).toBe('private');

    await grantAndImport(DwnMethodName.Read);
    delegateHarness.agent.permissions.clear();
    delegateHarness.agent.dwn.clearDelegateDecryptionKeys();

    await file!.update({ published: true });
    expect(file!.effectivePublicVisibility).toBe('direct');
    await file!.update({ published: false });
    expect(file!.effectivePublicVisibility).toBe('private');
  });

  it('should scope mixed DwnReaderApi queries and guard ReadOnlyRecord lazy re-fetches', async () => {
    await installOnAlice();
    const page = await writeAlice('page', 'p', { published: true });
    const delta = await writeAlice('page/delta', 'lazy ciphertext', { parentContextId: page.contextId });
    const { reply: rawRead } = await aliceHarness.agent.processDwnRequest({
      author: aliceDid.uri, target: aliceDid.uri, messageType: DwnInterface.RecordsRead, messageParams: { filter: { recordId: delta.id } },
    });
    const cipherBytes = await new Response(rawRead.entry!.data!).bytes();

    const anonStub = { recordsQuery: sinon.stub(), recordsRead: sinon.stub() } as unknown as sinon.SinonStubbedInstance<AnonymousDwnApi>;
    anonStub.recordsRead.resolves({
      status             : { code: 200, detail: 'OK' },
      publishedAncestors : [page.rawMessage as RecordsWriteMessage],
      entry              : {
        recordsWrite : delta.rawMessage as RecordsWriteMessage,
        data         : new ReadableStream({ start(c): void { c.enqueue(cipherBytes); c.close(); } }),
      },
    } as RecordsReadReply);

    const lazyRo = new ReadOnlyRecord({
      rawMessage: delta.rawMessage as RecordsWriteMessage, remoteOrigin: aliceDid.uri, anonymousDwn: anonStub as unknown as AnonymousDwnApi,
    });
    expect(lazyRo.effectivePublicVisibility).toBe('unknown');
    expect(await lazyRo.data.text()).toBe('lazy ciphertext');
    expect(lazyRo.effectivePublicVisibility).toBe('inherited');
    expect(lazyRo.toJSON().effectivePublicVisibility).toBe('inherited');

    const plainMsg = makeStubWrite('plain-0', 'plain-0', { published: true });
    delete (plainMsg as Partial<RecordsWriteMessage>).encryption;
    const emptyRo = new ReadOnlyRecord({
      rawMessage: plainMsg, encodedData: '', remoteOrigin: aliceDid.uri, anonymousDwn: anonStub as unknown as AnonymousDwnApi,
    });
    expect(await emptyRo.data.text()).toBe('');
    expect(anonStub.recordsRead.callCount).toBe(1);

    const ancestorA = makeStubWrite('page-a', 'page-a', { published: true, keyId: 'ka' });
    const childA = makeStubWrite('c-a', 'page-a/c-a', { wrap: { contextId: 'page-a', keyId: 'ka' } });
    const childB = makeStubWrite('c-b', 'page-b/c-b', { wrap: { contextId: 'page-b', keyId: 'kb' } });
    anonStub.recordsQuery.resolves({
      status: { code: 200, detail: 'OK' }, entries: [childA, childB], publishedAncestors: [ancestorA],
    } as unknown as RecordsQueryReply);
    const { records } = await new DwnReaderApi(anonStub as unknown as AnonymousDwnApi).records.query({
      from: aliceDid.uri, filter: { module: 'https://example.com/mod' },
    });
    expect(records[0].effectivePublicVisibility).toBe('inherited');
    expect(records[0].publishedAncestors.map(a => a.recordId)).toEqual(['page-a']);
    expect(records[1].effectivePublicVisibility).toBe('private');
    expect(records[1].publishedAncestors).toEqual([]);

    const emptyStream = (): ReadableStream<Uint8Array> => new ReadableStream({ start(c): void { c.close(); } });
    const badIdStub = { recordsRead: sinon.stub().resolves({
      status: { code: 200, detail: 'OK' }, entry: { recordsWrite: makeStubWrite('other', 'other'), data: emptyStream() },
    }) } as unknown as AnonymousDwnApi;
    await expect(new ReadOnlyRecord({ rawMessage: plainMsg, remoteOrigin: aliceDid.uri, anonymousDwn: badIdStub }).data.text())
      .rejects.toThrow('returned record \'other\'');

    const badCidMsg = makeStubWrite('plain-0', 'plain-0');
    badCidMsg.descriptor.dataCid = 'wrong-cid';
    const badCidStub = { recordsRead: sinon.stub().resolves({
      status: { code: 200, detail: 'OK' }, entry: { recordsWrite: badCidMsg, data: emptyStream() },
    }) } as unknown as AnonymousDwnApi;
    await expect(new ReadOnlyRecord({ rawMessage: plainMsg, remoteOrigin: aliceDid.uri, anonymousDwn: badCidStub }).data.text())
      .rejects.toThrow('returned data CID \'wrong-cid\'');
  });

  it('should support TypedEnbox selective publish lifecycle and installed-module $publishable checks', async () => {
    const typedModule = defineModule({
      definition,
      codecs: {
        page        : recordCodecs.json<{ title: string; body: string }>(),
        delta       : recordCodecs.json<{ op: string }>(),
        attachment  : recordCodecs.bytes(),
        summary     : recordCodecs.json<{ text: string }>(),
        privateNote : recordCodecs.text(),
        plainNote   : recordCodecs.text(),
        editor      : recordCodecs.json<{ role: string }>(),
        file        : recordCodecs.text(),
      },
    });
    const enboxAlice = new Enbox({ agent: aliceHarness.agent, connectedDid: aliceDid.uri });
    const app = enboxAlice.using(typedModule);

    const page = await app.records.create('page', { data: { title: 'Draft', body: 'v1' } });
    expect(page.effectivePublicVisibility).toBe('private');
    const delta = await app.records.create('page/delta', { data: { op: 'ins-1' }, parentContextId: page.contextId });
    expect(delta.effectivePublicVisibility).toBe('unknown');
    await app.records.create('page/plainNote', { data: 'plain', parentContextId: page.contextId });
    const summary = await app.records.set('page/summary', { within: page.contextId, data: { text: 'v1' } });
    expect(summary.effectivePublicVisibility).toBe('unknown');

    await page.update({ published: true });
    expect(page.effectivePublicVisibility).toBe('direct');
    expect((await app.records.read('page/delta', delta.id))!.effectivePublicVisibility).toBe('inherited');
    expect((await app.records.query('page/delta', { within: page.contextId })).records[0].effectivePublicVisibility).toBe('inherited');

    const origKey = structuredClone(page.encryption!.contextKey!);
    const patched = await app.records.patch('page', page.id, { title: 'Live' });
    expect(patched.effectivePublicVisibility).toBe('direct');
    expect(patched.encryption?.contextKey).toEqual(origKey);

    const updatedSummary = await app.records.set('page/summary', { within: page.contextId, data: { text: 'v2' } });
    expect(updatedSummary.effectivePublicVisibility).toBe('unknown');
    expect((await app.records.read('page/summary', updatedSummary.id))!.effectivePublicVisibility).toBe('inherited');

    const scoped = app.scope({ contextId: page.contextId, contextPath: 'page', allowedPaths: new Set(['page', 'page/delta']) });
    const scopedDelta = await scoped.read('page/delta', delta.id);
    expect(scopedDelta!.effectivePublicVisibility).toBe('inherited');
    await scopedDelta!.update({ data: { op: 'ins-2' } });
    expect(scopedDelta!.effectivePublicVisibility).toBe('unknown');

    await patched.update({ published: false });
    expect((await app.records.read('page/delta', delta.id))!.effectivePublicVisibility).toBe('private');

    await expect(app.records.create('page/delta', {
      data: { op: 'bad' }, parentContextId: page.contextId, published: true,
    })).rejects.toThrow('does not declare $publishable: true');
    await expect(new TypedEnbox(dwnBob, typedModule).records.create('page/delta', {
      from: aliceDid.uri, data: { op: 'bad' }, parentContextId: 'somepageid123', published: true,
    })).rejects.toThrow('does not declare $publishable: true');

    const makeDef = (uri: string, structure: ModuleDefinition['structure'], extraType = false): ModuleDefinition => ({
      module    : uri,
      published : true,
      types     : {
        note: { dataFormats: ['application/json'], encryptionRequired: true },
        ...(extraType ? { publicPage: { dataFormats: ['application/json'], encryptionRequired: true } } : {}),
      },
      structure,
    });
    const noteCodecs = { note: recordCodecs.json<{ text: string }>() };
    const uri = `https://example.com/modules/cap-${TestDataGenerator.randomString(10)}`;
    const privDef = makeDef(uri, { note: { $recordLimit: { max: 1 } } });
    const pubDef = makeDef(uri, { note: { $publishable: true, $recordLimit: { max: 1 } } });
    const privMod = defineModule({ definition: privDef, codecs: noteCodecs });
    const pubMod = defineModule({ definition: pubDef, codecs: noteCodecs });
    expect(recordRepresentationsEqual(
      resolveTypedModuleGraph(privMod).nodesByDeclaredPath.get('note')!,
      resolveTypedModuleGraph(pubMod).nodesByDeclaredPath.get('note')!,
    )).toBe(false);

    expect((await dwnAlice.modules.configure({ definition: privDef })).status.code).toBe(202);
    await expect(new TypedEnbox(dwnAlice, pubMod).records.create('note', { data: { text: 'x' } }))
      .rejects.toThrow('different $publishable policy at \'note\'');

    const typedPriv = new TypedEnbox(dwnAlice, privMod);
    await expect(typedPriv.records.create('note', { data: { text: 'x' }, published: true }))
      .rejects.toThrow('does not declare $publishable: true');
    await typedPriv.records.create('note', { data: { text: 'ok' } });
    await expect(typedPriv.records.set('note', { data: { text: 'x' }, published: true }))
      .rejects.toThrow('does not declare $publishable: true');

    const upUri = `https://example.com/modules/up-${TestDataGenerator.randomString(10)}`;
    expect((await dwnAlice.modules.configure({ definition: makeDef(upUri, { note: {} }) })).status.code).toBe(202);
    const typedV2 = new TypedEnbox(dwnAlice, defineModule({
      definition : makeDef(upUri, { note: {}, publicPage: { $publishable: true } }, true),
      codecs     : { note: recordCodecs.json<{ text: string }>(), publicPage: recordCodecs.json<{ title: string }>() },
    }));
    await expect(typedV2.records.create('publicPage', { data: { title: 't' }, published: true }))
      .rejects.toThrow('does not define path \'publicPage\'');
    expect((await typedV2.configure()).status.code).toBe(202);
    expect((await typedV2.records.create('publicPage', { data: { title: 't' }, published: true })).effectivePublicVisibility).toBe('direct');

    enboxAlice.close();
  });
});
