import type { BearerIdentity } from '../src/bearer-identity.js';
import type { ModuleDefinition, RecordsWriteMessage } from '@enbox/dwn-sdk-js';

import sinon from 'sinon';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';

import { EnboxRpcClient } from '@enbox/dwn-clients';
import {
  CONTEXT_DERIVATION_SCHEME,
  DataStream,
  DwnErrorCode,
  DwnInterfaceName,
  DwnMethodName,
  Encoder,
  PermissionConditionPublication,
  RecordsRead,
  RecordsWrite,
  ROLE_AUDIENCE_DERIVATION_SCHEME,
  TestDataGenerator,
  Time,
} from '@enbox/dwn-sdk-js';

import { AgentDwnApi } from '../src/dwn-api.js';
import { AnonymousDwnApi } from '../src/anonymous-dwn-api.js';
import { DwnInterface } from '../src/types/dwn.js';
import { PlatformAgentTestHarness } from '../src/test-harness.js';
import { requireDwnServer } from './utils/require-dwn-server.js';
import { TestAgent } from './utils/test-agent.js';
import { testDwnUrl } from './utils/test-config.js';
import {
  createGrantKeyRecordsForGrants,
  decryptPublicRecordData,
  getEncryptionKeyInfo,
} from '../src/dwn-encryption.js';

const testDwnUrls: string[] = [testDwnUrl];
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function createSelectivePublishModule(suffix: string): ModuleDefinition {
  return {
    module    : `https://example.com/selective-publish/${suffix}`,
    published : true,
    types     : {
      page        : { dataFormats: ['text/plain', 'application/json'], encryptionRequired: true },
      delta       : { dataFormats: ['text/plain', 'application/json'], encryptionRequired: true },
      attachment  : { dataFormats: ['text/plain'], encryptionRequired: true },
      privateNote : { dataFormats: ['text/plain'], encryptionRequired: true },
      editor      : { dataFormats: ['application/json'] },
      file        : { dataFormats: ['text/plain'], encryptionRequired: true },
      content     : { dataFormats: ['text/plain'], encryptionRequired: true },
      series      : { dataFormats: ['text/plain'], encryptionRequired: true },
      episode     : { dataFormats: ['text/plain'], encryptionRequired: true },
      annotation  : { dataFormats: ['text/plain'], encryptionRequired: true },
    },
    structure: {
      page: {
        $publishable : true,
        $actions     : [{ role: 'page/editor', can: ['read'] }],
        editor       : { $role: true, $actions: [{ who: 'recipient', of: 'page/editor', can: ['read'] }] },
        delta        : { $publishable: 'inherit', $actions: [{ role: 'page/editor', can: ['create', 'update', 'read'] }] },
        attachment   : { $publishable: 'inherit' },
        privateNote  : {},
      },
      file   : { $publishable: true, content: { $publishable: 'inherit' } },
      series : { $publishable: true, episode: { $publishable: 'inherit', annotation: { $publishable: 'inherit' } } },
    },
  };
}

async function readStreamText(stream: ReadableStream<Uint8Array>): Promise<string> {
  return textDecoder.decode(await DataStream.toBytes(stream));
}

describe('Selective public encryption (@enbox/agent)', () => {
  let ownerHarness: PlatformAgentTestHarness;
  let collaboratorHarness: PlatformAgentTestHarness;
  let outsiderHarness: PlatformAgentTestHarness;
  let delegateHarness: PlatformAgentTestHarness;

  let aliceDid: string;
  let bobDid: string;
  let carolDid: string;
  let delegateDid: string;

  beforeAll(async () => {
    [ownerHarness, collaboratorHarness, outsiderHarness, delegateHarness] = await Promise.all(
      ['owner', 'collaborator', 'outsider', 'delegate'].map(async (name): Promise<PlatformAgentTestHarness> => {
        const harness = await PlatformAgentTestHarness.setup({
          agentClass       : TestAgent,
          agentStores      : 'memory',
          testDataLocation : `__TESTDATA__/selective-publish-${name}`,
        });
        await harness.clearStorage();
        await harness.createAgentDid({ publish: false });
        return harness;
      }),
    );

    const harnesses = [ownerHarness, collaboratorHarness, outsiderHarness, delegateHarness];
    for (const harness of harnesses) {
      for (const peer of harnesses) {
        const resolution = {
          didDocument           : peer.agent.agentDid.document,
          didDocumentMetadata   : peer.agent.agentDid.metadata,
          didResolutionMetadata : {},
        };
        await harness.didResolverCache.set(peer.agent.agentDid.uri, resolution);
        await harness.agent.did.cacheResolution(peer.agent.agentDid.uri, resolution);
      }
    }

    collaboratorHarness.agent.dwn = new AgentDwnApi({ agent: collaboratorHarness.agent, dwn: ownerHarness.agent.dwn.node });
    outsiderHarness.agent.dwn = new AgentDwnApi({ agent: outsiderHarness.agent, dwn: ownerHarness.agent.dwn.node });
    delegateHarness.agent.dwn = new AgentDwnApi({ agent: delegateHarness.agent, dwn: ownerHarness.agent.dwn.node });

    aliceDid = ownerHarness.agent.agentDid.uri;
    bobDid = collaboratorHarness.agent.agentDid.uri;
    carolDid = outsiderHarness.agent.agentDid.uri;
    delegateDid = delegateHarness.agent.agentDid.uri;
  });

  afterEach(() => {
    sinon.restore();
    delegateHarness.agent.dwn.clearDelegateDecryptionKeys();
    delegateHarness.agent.permissions.clear();
  });

  afterAll(async () => {
    sinon.restore();
    for (const harness of [delegateHarness, outsiderHarness, collaboratorHarness, ownerHarness]) {
      await harness.clearStorage();
      await harness.closeStorage();
    }
  });

  async function install(definition: ModuleDefinition): Promise<void> {
    const { reply } = await ownerHarness.agent.dwn.processRequest({
      author        : aliceDid,
      target        : aliceDid,
      messageType   : DwnInterface.ModulesConfigure,
      messageParams : { definition },
    });
    expect(reply.status.code).toBe(202);
  }

  type WriteOptions = {
    harness?: PlatformAgentTestHarness;
    author?: string;
    target?: string;
    module: string;
    modulePath: string;
    text?: string;
    dataFormat?: string;
    parentContextId?: string;
    recordId?: string;
    dateCreated?: string;
    published?: boolean;
    tags?: Record<string, string>;
    recipient?: string;
    moduleRole?: string;
    granteeDid?: string;
    delegatedGrant?: any;
    permissionGrantId?: string;
    encryption?: any;
    dataCid?: string;
    dataSize?: number;
  };

  async function writeRecord(opts: WriteOptions): Promise<{ message: RecordsWriteMessage; status: { code: number; detail: string } }> {
    const harness = opts.harness ?? ownerHarness;
    const { message, reply } = await harness.agent.dwn.processRequest({
      author        : opts.author ?? aliceDid,
      target        : opts.target ?? aliceDid,
      granteeDid    : opts.granteeDid,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        dataFormat : opts.dataFormat ?? 'text/plain',
        module     : opts.module,
        modulePath : opts.modulePath,
        ...(opts.parentContextId !== undefined ? { parentContextId: opts.parentContextId } : {}),
        ...(opts.recordId !== undefined ? { recordId: opts.recordId } : {}),
        ...(opts.dateCreated !== undefined ? { dateCreated: opts.dateCreated } : {}),
        ...(opts.published !== undefined ? { published: opts.published } : {}),
        ...(opts.tags !== undefined ? { tags: opts.tags } : {}),
        ...(opts.recipient !== undefined ? { recipient: opts.recipient } : {}),
        ...(opts.moduleRole !== undefined ? { moduleRole: opts.moduleRole } : {}),
        ...(opts.delegatedGrant !== undefined ? { delegatedGrant: opts.delegatedGrant } : {}),
        ...(opts.permissionGrantId !== undefined ? { permissionGrantId: opts.permissionGrantId } : {}),
        ...(opts.encryption !== undefined ? { encryption: opts.encryption } : {}),
        ...(opts.dataCid !== undefined ? { dataCid: opts.dataCid } : {}),
        ...(opts.dataSize !== undefined ? { dataSize: opts.dataSize } : {}),
      },
      ...(opts.text === undefined ? {} : { dataStream: new Blob([textEncoder.encode(opts.text)]) }),
    });
    return { message: message!, status: reply.status };
  }

  function metaUpdateParams(
    prev: RecordsWriteMessage,
    overrides: Partial<WriteOptions>,
  ): WriteOptions {
    return {
      module      : prev.descriptor.module,
      modulePath  : prev.descriptor.modulePath,
      recordId    : prev.recordId,
      dateCreated : prev.descriptor.dateCreated,
      dataCid     : prev.descriptor.dataCid,
      dataSize    : prev.descriptor.dataSize,
      encryption  : prev.encryption,
      ...overrides,
    };
  }

  async function storeGrantOn(harness: PlatformAgentTestHarness, recipientDid: string, grantMessage: any): Promise<void> {
    const { encodedData, ...rawMessage } = grantMessage;
    const { reply } = await harness.agent.dwn.processRequest({
      author      : recipientDid,
      target      : recipientDid,
      signAsOwner : true,
      messageType : DwnInterface.RecordsWrite,
      rawMessage,
      dataStream  : new Blob([Encoder.base64UrlToBytes(encodedData)]),
    });
    expect(reply.status.code).toBe(202);
  }

  it('fails fast when published: true is requested on a non-publishable or inherit encrypted path', async () => {
    const def = createSelectivePublishModule(`fail-fast-${TestDataGenerator.randomString(8)}`);
    await install(def);

    const page = await writeRecord({ module: def.module, modulePath: 'page', text: 'parent page' });
    expect(page.status.code).toBe(202);

    await expect(writeRecord({
      module: def.module, modulePath: 'page/privateNote', parentContextId: page.message.contextId, published: true, text: 'secret',
    })).rejects.toThrow('does not declare $publishable: true');

    await expect(writeRecord({
      module: def.module, modulePath: 'page/delta', parentContextId: page.message.contextId, published: true, text: 'delta',
    })).rejects.toThrow('does not declare $publishable: true');
  });

  it('supports notebook/page private create -> O(1) publish -> multi-route decrypt -> edits preserving contextKey -> withdraw -> republish', async () => {
    const def = createSelectivePublishModule(`notebook-${TestDataGenerator.randomString(8)}`);
    await install(def);

    // 1. Private create: page + editor role (Bob) + delta (addressed to Carol) + privateNote.
    const pageCreate = await writeRecord({ module: def.module, modulePath: 'page', text: 'page v1' });
    expect(pageCreate.status.code).toBe(202);
    const initialContextKey = pageCreate.message.encryption!.contextKey!;
    expect(pageCreate.message.encryption!.publicKeys).toBeUndefined();
    expect(pageCreate.message.encryption!.keyEncryption.some((e): boolean =>
      e.derivationScheme === CONTEXT_DERIVATION_SCHEME && e.contextId === pageCreate.message.contextId && e.keyId === initialContextKey.keyId
    )).toBe(true);

    expect((await writeRecord({
      module          : def.module, modulePath      : 'page/editor', parentContextId : pageCreate.message.contextId,
      recipient       : bobDid, dataFormat      : 'application/json', text            : '{}',
    })).status.code).toBe(202);

    const deltaCreate = await writeRecord({
      module          : def.module, modulePath      : 'page/delta', parentContextId : pageCreate.message.contextId,
      recipient       : carolDid, text            : 'delta v1',
    });
    expect(deltaCreate.status.code).toBe(202);
    expect(deltaCreate.message.encryption!.keyEncryption.some((e): boolean =>
      e.derivationScheme === CONTEXT_DERIVATION_SCHEME && e.contextId === pageCreate.message.contextId && e.keyId === initialContextKey.keyId
    )).toBe(true);
    expect(deltaCreate.message.encryption!.keyEncryption.some((e): boolean =>
      e.derivationScheme === ROLE_AUDIENCE_DERIVATION_SCHEME
    )).toBe(true);

    const privateNote = await writeRecord({
      module: def.module, modulePath: 'page/privateNote', parentContextId: pageCreate.message.contextId, text: 'owner-only note',
    });
    expect(privateNote.status.code).toBe(202);
    expect(privateNote.message.encryption!.keyEncryption.some((e): boolean => e.derivationScheme === CONTEXT_DERIVATION_SCHEME)).toBe(false);

    // 2. O(1) metadata-only publish (`false -> true`) attaches publicKeys without re-encrypting data.
    await Time.minimalSleep();
    const pagePublish = await writeRecord(metaUpdateParams(pageCreate.message, { published: true }));
    expect(pagePublish.status.code).toBe(202);
    expect(pagePublish.message.encryption!.contextKey).toEqual(initialContextKey);
    expect(pagePublish.message.encryption!.publicKeys).toHaveLength(1);

    // 3. Multi-route decryption: owner, role holder (Bob), foreign recipient without role (Carol, zero
    //    wasted `$encryption/delivery` lookups!), and anonymous reader (`decryptPublicRecordData`).
    const ownerRead = await ownerHarness.agent.dwn.processRequest({
      author        : aliceDid, target        : aliceDid, messageType   : DwnInterface.RecordsRead,
      messageParams : { filter: { recordId: deltaCreate.message.recordId } },
    });
    expect(ownerRead.reply.publishedAncestors).toHaveLength(1);
    expect(await readStreamText(await ownerHarness.agent.dwn.decryptRecordData({
      author             : aliceDid, target             : aliceDid, recordsWrite       : ownerRead.reply.entry!.recordsWrite!,
      dataStream         : ownerRead.reply.entry!.data!, publishedAncestors : ownerRead.reply.publishedAncestors,
    }))).toBe('delta v1');

    const bobRead = await collaboratorHarness.agent.dwn.processRequest({
      author        : bobDid, target        : aliceDid, messageType   : DwnInterface.RecordsRead,
      messageParams : { filter: { recordId: deltaCreate.message.recordId }, moduleRole: 'page/editor' },
    });
    expect(bobRead.reply.status.code).toBe(200);
    expect(await readStreamText(await collaboratorHarness.agent.dwn.decryptRecordData({
      author             : bobDid, target             : aliceDid, moduleRole         : 'page/editor', recordsWrite       : bobRead.reply.entry!.recordsWrite!,
      dataStream         : bobRead.reply.entry!.data!, publishedAncestors : bobRead.reply.publishedAncestors,
    }))).toBe('delta v1');

    const carolRead = await outsiderHarness.agent.dwn.processRequest({
      author        : carolDid, target        : aliceDid, messageType   : DwnInterface.RecordsRead,
      messageParams : { filter: { recordId: deltaCreate.message.recordId } },
    });
    expect(carolRead.reply.status.code).toBe(200);
    const carolSendSpy = sinon.spy(outsiderHarness.agent.dwn, 'sendRequest');
    const carolProcessSpy = sinon.spy(outsiderHarness.agent.dwn, 'processRequest');
    expect(await readStreamText(await outsiderHarness.agent.dwn.decryptRecordData({
      author             : carolDid, target             : aliceDid, recordsWrite       : carolRead.reply.entry!.recordsWrite!,
      dataStream         : carolRead.reply.entry!.data!, publishedAncestors : carolRead.reply.publishedAncestors,
    }))).toBe('delta v1');
    expect(carolSendSpy.called).toBe(false);
    expect(carolProcessSpy.called).toBe(false);
    carolSendSpy.restore();
    carolProcessSpy.restore();

    const anonDeltaRead = await ownerHarness.agent.dwn.node.processMessage(
      aliceDid, (await RecordsRead.create({ filter: { recordId: deltaCreate.message.recordId } })).message,
    );
    expect(anonDeltaRead.status.code).toBe(200);
    expect(await readStreamText(
      await decryptPublicRecordData(anonDeltaRead.entry!.recordsWrite!, anonDeltaRead.entry!.data!, anonDeltaRead.publishedAncestors)
    )).toBe('delta v1');

    const anonPrivateRead = await ownerHarness.agent.dwn.node.processMessage(
      aliceDid, (await RecordsRead.create({ filter: { recordId: privateNote.message.recordId } })).message,
    );
    expect(anonPrivateRead.status.code).toBe(401);

    // 4. Tag-only metadata edit + replacement-data updates preserve `contextKey` verbatim.
    await Time.minimalSleep();
    const tagEdit = await writeRecord(metaUpdateParams(pagePublish.message, { published: true, tags: { topic: 'enbox' } }));
    expect(tagEdit.status.code).toBe(202);
    expect(tagEdit.message.encryption!.contextKey).toEqual(initialContextKey);
    expect(tagEdit.message.encryption!.publicKeys).toHaveLength(1);

    await Time.minimalSleep();
    const pageDataUpdate = await writeRecord({
      module      : def.module, modulePath  : 'page', recordId    : pageCreate.message.recordId,
      dateCreated : pageCreate.message.descriptor.dateCreated, published   : true, text        : 'page v2 replaced',
    });
    expect(pageDataUpdate.status.code).toBe(202);
    expect(pageDataUpdate.message.encryption!.contextKey).toEqual(initialContextKey);
    expect(pageDataUpdate.message.encryption!.publicKeys).toHaveLength(1);

    await Time.minimalSleep();
    const deltaDataUpdate = await writeRecord({
      module          : def.module, modulePath      : 'page/delta', parentContextId : pageCreate.message.contextId,
      recordId        : deltaCreate.message.recordId, dateCreated     : deltaCreate.message.descriptor.dateCreated,
      recipient       : carolDid, text            : 'delta v2 replaced',
    });
    expect(deltaDataUpdate.status.code).toBe(202);
    expect(deltaDataUpdate.message.encryption!.keyEncryption.some((e): boolean =>
      e.derivationScheme === CONTEXT_DERIVATION_SCHEME && e.contextId === pageCreate.message.contextId && e.keyId === initialContextKey.keyId
    )).toBe(true);

    // 5. O(1) withdraw (`true -> false`) strips `publicKeys` preserving `contextKey`; republish restores access.
    await Time.minimalSleep();
    const pageWithdraw = await writeRecord(metaUpdateParams(pageDataUpdate.message, { published: false }));
    expect(pageWithdraw.status.code).toBe(202);
    expect(pageWithdraw.message.encryption!.contextKey).toEqual(initialContextKey);
    expect(pageWithdraw.message.encryption!.publicKeys).toBeUndefined();

    const anonAfterWithdraw = await ownerHarness.agent.dwn.node.processMessage(
      aliceDid, (await RecordsRead.create({ filter: { recordId: deltaCreate.message.recordId } })).message,
    );
    expect(anonAfterWithdraw.status.code).toBe(401);

    await Time.minimalSleep();
    const pageRepublish = await writeRecord(metaUpdateParams(pageWithdraw.message, { published: true }));
    expect(pageRepublish.status.code).toBe(202);
    expect(pageRepublish.message.encryption!.contextKey).toEqual(initialContextKey);
    expect(pageRepublish.message.encryption!.publicKeys).toHaveLength(1);
  });

  it('supports directly-published initial writes (files/file -> content) and multi-level inherit (series -> episode -> annotation)', async () => {
    const def = createSelectivePublishModule(`multi-level-${TestDataGenerator.randomString(8)}`);
    await install(def);

    const fileCreate = await writeRecord({ module: def.module, modulePath: 'file', published: true, text: 'public file metadata' });
    expect(fileCreate.status.code).toBe(202);
    expect(fileCreate.message.encryption!.publicKeys).toHaveLength(1);
    expect((await writeRecord({
      module: def.module, modulePath: 'file/content', parentContextId: fileCreate.message.contextId, text: 'public file bytes',
    })).status.code).toBe(202);

    const series = await writeRecord({ module: def.module, modulePath: 'series', published: true, text: 'series root' });
    const episode = await writeRecord({
      module: def.module, modulePath: 'series/episode', parentContextId: series.message.contextId, text: 'episode 1',
    });
    const annotation = await writeRecord({
      module: def.module, modulePath: 'series/episode/annotation', parentContextId: episode.message.contextId, text: 'timestamp note',
    });
    expect(annotation.status.code).toBe(202);

    const anonAnnotation = await ownerHarness.agent.dwn.node.processMessage(
      aliceDid, (await RecordsRead.create({ filter: { recordId: annotation.message.recordId } })).message,
    );
    expect(anonAnnotation.status.code).toBe(200);
    expect(anonAnnotation.publishedAncestors).toHaveLength(1);
    expect(anonAnnotation.publishedAncestors![0].recordId).toBe(series.message.recordId);
    expect(await readStreamText(
      await decryptPublicRecordData(anonAnnotation.entry!.recordsWrite!, anonAnnotation.entry!.data!, anonAnnotation.publishedAncestors)
    )).toBe('timestamp note');
  });

  it('enforces delegation & collaborator matrix: authorized read+write delegate, write-only/context-scoped rejection, Prohibited condition, and role/grant collaborators', async () => {
    const def = createSelectivePublishModule(`delegation-${TestDataGenerator.randomString(8)}`);
    await install(def);

    const page = await writeRecord({ module: def.module, modulePath: 'page', text: 'private page for delegation' });
    const delegateKeyInfo = await getEncryptionKeyInfo(delegateHarness.agent, delegateDid);
    const expires = Time.createOffsetTimestamp({ seconds: 600 });

    // 1. Authorized delegate with non-context-scoped RecordsRead grantKey + RecordsWrite grant can publish & withdraw.
    const writeGrant = await ownerHarness.agent.permissions.createGrant({
      store       : true, author      : aliceDid, grantedTo   : delegateDid, delegated   : true, dateExpires : expires,
      scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: def.module, modulePath: 'page' },
    });
    const readGrant = await ownerHarness.agent.permissions.createGrant({
      store       : true, author      : aliceDid, grantedTo   : delegateDid, delegated   : true, dateExpires : expires,
      scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Read, module: def.module, modulePath: 'page' },
    });
    await createGrantKeyRecordsForGrants({
      agent                : ownerHarness.agent, ownerDid             : aliceDid, granteeDid           : delegateDid,
      granteeRootPublicKey : delegateKeyInfo.publicKeyJwk, grantMessages        : [readGrant.message],
    });
    await storeGrantOn(delegateHarness, delegateDid, writeGrant.message);
    await storeGrantOn(delegateHarness, delegateDid, readGrant.message);

    await Time.minimalSleep();
    const delegatePublish = await writeRecord(metaUpdateParams(page.message, {
      harness: delegateHarness, granteeDid: delegateDid, delegatedGrant: writeGrant.message, published: true,
    }));
    expect(delegatePublish.status.code).toBe(202);
    expect(delegatePublish.message.encryption!.publicKeys).toHaveLength(1);

    await Time.minimalSleep();
    const delegateWithdraw = await writeRecord(metaUpdateParams(delegatePublish.message, {
      harness: delegateHarness, granteeDid: delegateDid, delegatedGrant: writeGrant.message, published: false,
    }));
    expect(delegateWithdraw.status.code).toBe(202);
    expect(delegateWithdraw.message.encryption!.publicKeys).toBeUndefined();

    // 2. Write-only + context-scoped read delegate fails fast with PublishableContextKeyError on publish,
    //    and on `page/delta` fails under private parent but succeeds under an already-published parent.
    const def2 = createSelectivePublishModule(`write-only-${TestDataGenerator.randomString(8)}`);
    await install(def2);
    const privPage2 = await writeRecord({ module: def2.module, modulePath: 'page', text: 'private page 2' });
    const pubPage2 = await writeRecord({ module: def2.module, modulePath: 'page', published: true, text: 'published page 2' });

    const writeOnlyGrant = await ownerHarness.agent.permissions.createGrant({
      store       : true, author      : aliceDid, grantedTo   : delegateDid, delegated   : true, dateExpires : expires,
      scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: def2.module },
    });
    const contextScopedReadGrant = await ownerHarness.agent.permissions.createGrant({
      store       : true, author      : aliceDid, grantedTo   : delegateDid, delegated   : true, dateExpires : expires,
      scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Read, module: def2.module, contextId: privPage2.message.contextId },
    });
    await createGrantKeyRecordsForGrants({
      agent                : ownerHarness.agent, ownerDid             : aliceDid, granteeDid           : delegateDid,
      granteeRootPublicKey : delegateKeyInfo.publicKeyJwk, grantMessages        : [writeOnlyGrant.message, contextScopedReadGrant.message],
    });
    await storeGrantOn(delegateHarness, delegateDid, writeOnlyGrant.message);

    await expect(writeRecord(metaUpdateParams(privPage2.message, {
      harness: delegateHarness, granteeDid: delegateDid, delegatedGrant: writeOnlyGrant.message, published: true,
    }))).rejects.toMatchObject({ name: 'PublishableContextKeyError', reason: 'missing-read-grant-key' });

    await expect(writeRecord({
      harness         : delegateHarness, granteeDid      : delegateDid, delegatedGrant  : writeOnlyGrant.message,
      module          : def2.module, modulePath      : 'page/delta', parentContextId : privPage2.message.contextId, text            : 'blocked',
    })).rejects.toThrow('Unable to resolve retained initialWrite');

    expect((await writeRecord({
      harness         : delegateHarness, granteeDid      : delegateDid, delegatedGrant  : writeOnlyGrant.message,
      module          : def2.module, modulePath      : 'page/delta', parentContextId : pubPage2.message.contextId, text            : 'allowed under pub',
    })).status.code).toBe(202);

    // 3. `Prohibited` delegate cannot publish root directly, but CAN write inheriting child under published parent.
    const prohibitedGrant = await ownerHarness.agent.permissions.createGrant({
      store       : true, author      : aliceDid, grantedTo   : delegateDid, delegated   : true, dateExpires : expires,
      conditions  : { publication: PermissionConditionPublication.Prohibited },
      scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: def2.module },
    });
    expect((await writeRecord({
      harness        : delegateHarness, granteeDid     : delegateDid, delegatedGrant : prohibitedGrant.message,
      module         : def2.module, modulePath     : 'page', published      : true, text           : 'blocked direct publish',
    })).status.code).toBe(401);
    expect((await writeRecord({
      harness         : delegateHarness, granteeDid      : delegateDid, delegatedGrant  : prohibitedGrant.message,
      module          : def2.module, modulePath      : 'page/delta', parentContextId : pubPage2.message.contextId, text            : 'allowed inherit',
    })).status.code).toBe(202);

    // 4. Collaborators: role-holder (Bob) and non-delegated read-grant holder (Carol) write `page/delta` under private page.
    await writeRecord({
      module          : def2.module, modulePath      : 'page/editor', parentContextId : privPage2.message.contextId,
      recipient       : bobDid, dataFormat      : 'application/json', text            : '{}',
    });
    expect((await writeRecord({
      harness         : collaboratorHarness, author          : bobDid, module          : def2.module, modulePath      : 'page/delta',
      parentContextId : privPage2.message.contextId, moduleRole      : 'page/editor', text            : 'bob role delta',
    })).status.code).toBe(202);

    const carolReadGrant = await ownerHarness.agent.permissions.createGrant({
      store       : true, author      : aliceDid, grantedTo   : carolDid, delegated   : false, dateExpires : expires,
      scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Read, module: def2.module, modulePath: 'page' },
    });
    const carolWriteGrant = await ownerHarness.agent.permissions.createGrant({
      store       : true, author      : aliceDid, grantedTo   : carolDid, delegated   : false, dateExpires : expires,
      scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: def2.module, modulePath: 'page/delta' },
    });
    await storeGrantOn(outsiderHarness, carolDid, carolReadGrant.message);
    expect((await writeRecord({
      harness           : outsiderHarness, author            : carolDid, permissionGrantId : carolWriteGrant.grant.id,
      module            : def2.module, modulePath        : 'page/delta', parentContextId   : privPage2.message.contextId, text              : 'carol grant delta',
    })).status.code).toBe(202);
  });

  it('validates decryptPublicRecordData integrity and dwn-api metadata-only / ancestor guard paths', async () => {
    const def = createSelectivePublishModule(`guards-${TestDataGenerator.randomString(8)}`);
    await install(def);

    const page = await writeRecord({
      module: def.module, modulePath: 'page', published: true, text: 'integrity checked payload '.repeat(64),
    });

    // 1. decryptPublicRecordData rejects same-length last-byte corruption & passes plaintext through.
    const read = await ownerHarness.agent.dwn.processRequest({
      author        : aliceDid, target        : aliceDid, messageType   : DwnInterface.RecordsRead,
      messageParams : { filter: { recordId: page.message.recordId } },
    });
    const corrupted = new Uint8Array(await DataStream.toBytes(read.reply.entry!.data!));
    corrupted[corrupted.length - 1] ^= 0xff;
    await expect(
      decryptPublicRecordData(read.reply.entry!.recordsWrite!, DataStream.fromBytes(corrupted))
    ).rejects.toThrow(DwnErrorCode.RecordsWriteDataCidMismatch);

    const plaintextRecord = { ...page.message, encryption: undefined } as unknown as RecordsWriteMessage;
    expect(await readStreamText(
      await decryptPublicRecordData(plaintextRecord, DataStream.fromBytes(textEncoder.encode('plain')))
    )).toBe('plain');

    // 2. Metadata-only update on `$publishable: 'inherit'` preserves encryption; missing contextKey/recordId fail fast.
    const delta = await writeRecord({
      module: def.module, modulePath: 'page/delta', parentContextId: page.message.contextId, text: 'delta payload',
    });
    await Time.minimalSleep();
    expect((await writeRecord(metaUpdateParams(delta.message, {
      parentContextId: page.message.contextId, tags: { label: 'edited' },
    }))).status.code).toBe(202);

    const noCtxEnc = { ...page.message.encryption };
    delete noCtxEnc.contextKey;
    await expect(writeRecord(metaUpdateParams(page.message, { encryption: noCtxEnc, published: false })))
      .rejects.toThrow('is missing encryption.contextKey');
    await expect(writeRecord(metaUpdateParams(page.message, { recordId: undefined, published: true })))
      .rejects.toThrow('recordId is required for metadata-only updates');

    // 3. Invalid `parentContextId` depth on `$publishable: 'inherit'` fails fast.
    await expect(writeRecord({ module: def.module, modulePath: 'page/delta', text: 'missing parentContextId' }))
      .rejects.toThrow('does not match expected physical depth');

    // 4. Missing contextKey on existing/ancestor record, local fetchInitialRecordsWriteMessage fallback, and 404 tombstone initialWrite.
    const noCtxWrite: RecordsWriteMessage = { ...page.message, encryption: { ...page.message.encryption!, contextKey: undefined } };
    const fallbackStub = sinon.stub(ownerHarness.agent.dwn as any, 'processRequestWithRemoteFallback');
    fallbackStub.resolves({ reply: { status: { code: 200, detail: 'OK' }, entry: { recordsWrite: noCtxWrite } } });
    await expect(writeRecord({
      module      : def.module, modulePath  : 'page', recordId    : page.message.recordId,
      dateCreated : page.message.descriptor.dateCreated, text        : 'missing existing contextKey',
    })).rejects.toThrow('has no encryption.contextKey');
    await expect(writeRecord({
      module: def.module, modulePath: 'page/delta', parentContextId: page.message.contextId, text: 'missing ancestor contextKey',
    })).rejects.toThrow('has no encryption.contextKey');

    fallbackStub.resolves({ reply: { status: { code: 404, detail: 'Not Found' } } });
    const fetchInitialSpy = sinon.spy(RecordsWrite, 'fetchInitialRecordsWriteMessage');
    await Time.minimalSleep();
    expect((await writeRecord({
      module      : def.module, modulePath  : 'page', recordId    : page.message.recordId,
      dateCreated : page.message.descriptor.dateCreated, published   : true, text        : 'local fallback',
    })).status.code).toBe(202);
    expect(fetchInitialSpy.called).toBe(true);

    fallbackStub.resolves({ reply: { status: { code: 404, detail: 'Not Found' }, entry: { initialWrite: page.message } } });
    expect((await writeRecord({
      module: def.module, modulePath: 'page/delta', parentContextId: page.message.contextId, text: '404 tombstone initialWrite',
    })).status.code).toBe(202);

    // 5. Unexpected (non-PermissionGrantNotFoundError) permission errors propagate cleanly.
    fallbackStub.restore();
    fetchInitialSpy.restore();
    const permWriteGrant = await ownerHarness.agent.permissions.createGrant({
      store       : true, author      : aliceDid, grantedTo   : delegateDid, delegated   : true,
      dateExpires : Time.createOffsetTimestamp({ seconds: 600 }),
      scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: def.module, modulePath: 'page/delta' },
    });
    sinon.stub(delegateHarness.agent.permissions, 'getPermissionForRequest').rejects(new Error('delegate perm store corrupt'));
    await expect(writeRecord({
      harness         : delegateHarness, granteeDid      : delegateDid, delegatedGrant  : permWriteGrant.message,
      module          : def.module, modulePath      : 'page/delta', parentContextId : page.message.contextId, text            : 'boom delegate',
    })).rejects.toThrow('delegate perm store corrupt');

    sinon.stub(outsiderHarness.agent.permissions, 'getPermissionForRequest').rejects(new Error('outsider perm store corrupt'));
    await expect(writeRecord({
      harness         : outsiderHarness, author          : carolDid, module          : def.module, modulePath      : 'page/delta',
      parentContextId : page.message.contextId, text            : 'boom outsider',
    })).rejects.toThrow('outsider perm store corrupt');
  });

  describe('remote fallback & AnonymousDwnApi read/query e2e', () => {
    let serverHarness: PlatformAgentTestHarness;
    let remoteAlice: BearerIdentity;

    beforeAll(async () => {
      await requireDwnServer();
      serverHarness = await PlatformAgentTestHarness.setup({
        agentClass       : TestAgent,
        agentStores      : 'memory',
        testDataLocation : '__TESTDATA__/selective-publish-remote-e2e',
      });
      await serverHarness.clearStorage();
      await serverHarness.createAgentDid();
      remoteAlice = await serverHarness.createIdentity({ name: 'RemoteAlice', testDwnUrls });
    });

    afterAll(async () => {
      await serverHarness.clearStorage();
      await serverHarness.closeStorage();
    });

    it('falls back to remote DWN for retained initialWrite and serves verified AnonymousDwnApi reads and queries', async () => {
      const def = createSelectivePublishModule(`remote-e2e-${TestDataGenerator.randomString(8)}`);

      expect((await serverHarness.agent.dwn.sendRequest({
        author        : remoteAlice.did.uri, target        : remoteAlice.did.uri,
        messageType   : DwnInterface.ModulesConfigure, messageParams : { definition: def },
      })).reply.status.code).toBe(202);

      const seriesCreate = await serverHarness.agent.dwn.sendRequest({
        author        : remoteAlice.did.uri, target        : remoteAlice.did.uri, messageType   : DwnInterface.RecordsWrite,
        messageParams : { dataFormat: 'text/plain', module: def.module, modulePath: 'series', published: true },
        dataStream    : new Blob([textEncoder.encode('remote series v1')]),
      });
      expect(seriesCreate.reply.status.code).toBe(202);
      const initialContextKey = seriesCreate.message!.encryption!.contextKey!;

      await Time.minimalSleep();
      const seriesUpdate = await serverHarness.agent.dwn.sendRequest({
        author        : remoteAlice.did.uri, target        : remoteAlice.did.uri, messageType   : DwnInterface.RecordsWrite,
        messageParams : {
          dataFormat  : 'text/plain', module      : def.module, modulePath  : 'series',
          recordId    : seriesCreate.message!.recordId, dateCreated : seriesCreate.message!.descriptor.dateCreated, published   : true,
        },
        dataStream: new Blob([textEncoder.encode('remote series v2')]),
      });
      expect(seriesUpdate.reply.status.code).toBe(202);
      expect(seriesUpdate.message!.encryption!.contextKey).toEqual(initialContextKey);

      const episodeCreate = await serverHarness.agent.dwn.sendRequest({
        author        : remoteAlice.did.uri, target        : remoteAlice.did.uri, messageType   : DwnInterface.RecordsWrite,
        messageParams : { dataFormat: 'text/plain', module: def.module, modulePath: 'series/episode', parentContextId: seriesCreate.message!.contextId },
        dataStream    : new Blob([textEncoder.encode('remote episode v1')]),
      });
      expect(episodeCreate.reply.status.code).toBe(202);

      await Time.minimalSleep();
      const episodeUpdate = await serverHarness.agent.dwn.sendRequest({
        author        : remoteAlice.did.uri, target        : remoteAlice.did.uri, messageType   : DwnInterface.RecordsWrite,
        messageParams : {
          dataFormat      : 'text/plain', module          : def.module, modulePath      : 'series/episode',
          parentContextId : seriesCreate.message!.contextId,
          recordId        : episodeCreate.message!.recordId, dateCreated     : episodeCreate.message!.descriptor.dateCreated,
        },
        dataStream: new Blob([textEncoder.encode('remote episode v2')]),
      });
      expect(episodeUpdate.reply.status.code).toBe(202);

      const anonymousDwn = new AnonymousDwnApi({ didResolver: serverHarness.agent.did, rpcClient: new EnboxRpcClient() });

      const anonRead = await anonymousDwn.recordsRead(remoteAlice.did.uri, { filter: { recordId: episodeCreate.message!.recordId } });
      expect(anonRead.status.code).toBe(200);
      expect(anonRead.publishedAncestors).toHaveLength(1);
      expect(await readStreamText(
        await decryptPublicRecordData(anonRead.entry!.recordsWrite!, anonRead.entry!.data!, anonRead.publishedAncestors)
      )).toBe('remote episode v2');

      const anonQuery = await anonymousDwn.recordsQuery(remoteAlice.did.uri, {
        filter: { module: def.module, modulePath: 'series/episode', parentId: seriesCreate.message!.recordId },
      });
      expect(anonQuery.status.code).toBe(200);
      expect(anonQuery.entries).toHaveLength(1);
      expect(anonQuery.publishedAncestors).toHaveLength(1);
      expect(await readStreamText(await decryptPublicRecordData(
        anonQuery.entries![0],
        DataStream.fromBytes(Encoder.base64UrlToBytes(anonQuery.entries![0].encodedData!)),
        anonQuery.publishedAncestors,
      ))).toBe('remote episode v2');
    });
  });
});
