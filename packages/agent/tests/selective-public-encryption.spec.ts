import type { BearerDid } from '@enbox/dids';
import type {
  DwnEncryption,
  GenericMessage,
  MessageSigner,
  ModuleDefinition,
  RecordsQueryReply,
  RecordsReadReply,
  RecordsSubscribeReply,
  RecordsWriteMessage,
} from '@enbox/dwn-sdk-js';
import type { EnboxRpc, EnboxRpcRequest } from '@enbox/dwn-clients';

import { X25519 } from '@enbox/crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import {
  ContentEncryptionAlgorithm,
  DataStream,
  DwnErrorCode,
  DwnInterfaceName,
  DwnMethodName,
  Encoder,
  Encryption,
  KeyAgreementAlgorithm,
  KeyDerivationScheme,
  RecordsQuery,
  RecordsRead,
  RecordsSubscribe,
  RecordsWrite,
  Time,
} from '@enbox/dwn-sdk-js';
import { DidJwk, UniversalResolver } from '@enbox/dids';

import { AnonymousDwnApi } from '../src/anonymous-dwn-api.js';
import { DwnInterface } from '../src/types/dwn.js';
import { PlatformAgentTestHarness } from '../src/test-harness.js';
import { TestAgent } from './utils/test-agent.js';
import { verifyRemoteDwnResponse } from '../src/remote-dwn-response.js';
import {
  AudienceDecryptError,
  createGrantKeyRecordsForGrants,
  decryptPublicRecordData,
  unwrapRecordCek,
} from '../src/dwn-encryption.js';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function createNotebookModule(uri: string): ModuleDefinition {
  return {
    module    : uri,
    published : true,
    types     : {
      notebook: {
        dataFormats        : ['application/json'],
        encryptionRequired : true,
        schema             : `${uri}/notebook`,
      },
      collaborator: {
        dataFormats : ['application/json'],
        schema      : `${uri}/collaborator`,
      },
      page: {
        dataFormats        : ['text/plain'],
        encryptionRequired : true,
        schema             : `${uri}/page`,
      },
      secret: {
        dataFormats        : ['text/plain'],
        encryptionRequired : true,
        schema             : `${uri}/secret`,
      },
    },
    structure: {
      notebook: {
        $publishable : true,
        collaborator : {
          $role: true,
        },
        page: {
          $publishable : true,
          $actions     : [
            { role: 'notebook/collaborator', can: ['create', 'read', 'co-update'] },
          ],
        },
      },
      secret: {},
    },
  };
}

/**
 * In-process EnboxRpc backed directly by the harness's DWN node so
 * AnonymousDwnApi and verifyRemoteDwnResponse run without network flakiness.
 */
function createInProcessRpc(harness: PlatformAgentTestHarness): EnboxRpc {
  return {
    transportProtocols : ['http:', 'https:'],
    sendDidRequest     : async (): Promise<never> => { throw new Error('unused'); },
    getServerInfo      : async (): Promise<{
      maxFileSize: number;
      registrationRequirements: string[];
      webSocketSupport: boolean;
    }> => ({
      maxFileSize              : 10_000_000,
      registrationRequirements : [],
      webSocketSupport         : false,
    }),
    sendDwnRequest: async (request: EnboxRpcRequest): Promise<any> => {
      const dataStream = request.data instanceof Blob
        ? request.data.stream() as ReadableStream<Uint8Array>
        : request.data as ReadableStream<Uint8Array> | undefined;
      return harness.agent.dwn.node.processMessage(
        request.targetDid,
        request.message as GenericMessage,
        {
          dataStream,
          subscriptionHandler: request.subscription?.handler,
        },
      );
    },
  } as unknown as EnboxRpc;
}

async function createBearerIdentity(harness: PlatformAgentTestHarness, name: string): Promise<BearerDid> {
  const identity = await harness.createIdentity({
    name,
    testDwnUrls: ['http://in-process.dwn'],
  });
  return identity.did;
}

async function signerForDid(did: BearerDid): Promise<MessageSigner> {
  const signer = await did.getSigner();
  return {
    algorithm : signer.algorithm,
    keyId     : signer.keyId,
    sign      : async (data: Uint8Array): Promise<Uint8Array> => signer.sign({ data }),
  };
}

describe('Selective public encryption (disclosedCek) in @enbox/agent', () => {
  let harness: PlatformAgentTestHarness;
  let aliceDid: BearerDid;
  let bobDid: BearerDid;
  let carolDid: BearerDid;
  let anonymousDwn: AnonymousDwnApi;

  beforeAll(async () => {
    harness = await PlatformAgentTestHarness.setup({
      agentClass       : TestAgent,
      agentStores      : 'memory',
      testDataLocation : `__TESTDATA__/selective-public-agent-${crypto.randomUUID()}`,
    });
    await harness.clearStorage();
    await harness.createAgentDid();

    const inProcessRpc = createInProcessRpc(harness);
    harness.agent.rpc = inProcessRpc;

    aliceDid = await createBearerIdentity(harness, 'Alice');
    bobDid = await createBearerIdentity(harness, 'Bob');
    carolDid = await createBearerIdentity(harness, 'Carol');

    anonymousDwn = new AnonymousDwnApi({
      didResolver : harness.agent.did,
      rpcClient   : inProcessRpc,
    });
  });

  beforeEach(async () => {
    await harness.dwnDataStore.clear();
    await harness.dwnMessageStore.clear();
    await harness.dwnResumableTaskStore.clear();
    harness.agent.dwn.clearDelegateDecryptionKeys();
  });

  afterAll(async () => {
    await harness.clearStorage();
    await harness.closeStorage();
  });

  async function installModule(tenantDid: string, definition: ModuleDefinition): Promise<void> {
    const { reply } = await harness.agent.dwn.processRequest({
      author        : tenantDid,
      target        : tenantDid,
      messageType   : DwnInterface.ModulesConfigure,
      messageParams : { definition },
    });
    expect(reply.status.code).toBe(202);
  }

  async function readRawRecord(authorDid: string, targetDid: string, recordId: string): Promise<{
    recordsWrite: RecordsWriteMessage;
    ciphertext: Uint8Array;
  }> {
    const { reply } = await harness.agent.dwn.processRequest({
      author        : authorDid,
      target        : targetDid,
      messageType   : DwnInterface.RecordsRead,
      messageParams : { filter: { recordId } },
    });
    expect(reply.status.code).toBe(200);
    return {
      recordsWrite : reply.entry!.recordsWrite,
      ciphertext   : await DataStream.toBytes(reply.entry!.data!),
    };
  }

  it('supports notebook/page metadata-only publish, anonymous/role/owner decrypt, withdraw, and data update', async () => {
    const moduleDef = createNotebookModule(`https://example.com/notebooks/${crypto.randomUUID()}`);
    await installModule(aliceDid.uri, moduleDef);
    await installModule(bobDid.uri, moduleDef);

    // 1. Initial write directly with published: true on $publishable path attaches disclosedCek from raw CEK.
    const notebookPlaintext = textEncoder.encode(JSON.stringify({ title: 'Public Notebook' }));
    const { reply: nbReply, message: notebookWrite } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data       : notebookPlaintext,
        dataFormat : 'application/json',
        module     : moduleDef.module,
        modulePath : 'notebook',
        published  : true,
        schema     : moduleDef.types.notebook.schema,
      },
    });
    expect(nbReply.status.code).toBe(202);
    expect(notebookWrite!.descriptor.published).toBe(true);
    expect(notebookWrite!.encryption?.disclosedCek).toBeDefined();

    // Assign Bob as notebook/collaborator so role-audience wrapping & delivery are active.
    const { reply: roleReply, audienceKeyDelivery } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      dataStream    : new Blob(['{}']),
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        dataFormat      : 'application/json',
        module          : moduleDef.module,
        modulePath      : 'notebook/collaborator',
        parentContextId : notebookWrite!.contextId,
        recipient       : bobDid.uri,
        schema          : moduleDef.types.collaborator.schema,
      },
    });
    expect(roleReply.status.code).toBe(202);
    expect(audienceKeyDelivery?.delivered).toBe(true);

    // 2. Create private encrypted notebook/page.
    const pagePlaintext = 'Secret draft page contents';
    const { reply: createPageReply, message: privatePageWrite } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data            : textEncoder.encode(pagePlaintext),
        dataFormat      : 'text/plain',
        module          : moduleDef.module,
        modulePath      : 'notebook/page',
        parentContextId : notebookWrite!.contextId,
        schema          : moduleDef.types.page.schema,
      },
    });
    expect(createPageReply.status.code).toBe(202);
    expect(privatePageWrite!.descriptor.published).toBeUndefined();
    expect(privatePageWrite!.encryption).toBeDefined();
    expect(privatePageWrite!.encryption!.disclosedCek).toBeUndefined();

    // Anonymous cannot query or read the private page.
    const privateAnonQuery = await anonymousDwn.recordsQuery(aliceDid.uri, {
      filter: {
        contextId  : notebookWrite!.contextId,
        module     : moduleDef.module,
        modulePath : 'notebook/page',
      },
    });
    expect(privateAnonQuery.status.code).toBe(200);
    expect(privateAnonQuery.entries).toHaveLength(0);

    const privateAnonRead = await anonymousDwn.recordsRead(aliceDid.uri, {
      filter: { recordId: privatePageWrite!.recordId },
    });
    expect(privateAnonRead.status.code).toBe(401);

    // 3. Metadata-only publish attaches disclosedCek without mutating caller's envelope or re-uploading data.
    const originalEncryptionSnapshot = structuredClone(privatePageWrite!.encryption!);
    await Time.minimalSleep();
    const { reply: publishReply, message: publishedPageWrite } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        dataCid         : privatePageWrite!.descriptor.dataCid,
        dataFormat      : privatePageWrite!.descriptor.dataFormat,
        dataSize        : privatePageWrite!.descriptor.dataSize,
        dateCreated     : privatePageWrite!.descriptor.dateCreated,
        encryption      : privatePageWrite!.encryption,
        module          : moduleDef.module,
        modulePath      : 'notebook/page',
        parentContextId : notebookWrite!.contextId,
        published       : true,
        recordId        : privatePageWrite!.recordId,
        schema          : moduleDef.types.page.schema,
      },
    });
    expect(publishReply.status.code).toBe(202);
    // Caller's original encryption object must remain untouched.
    expect(privatePageWrite!.encryption).toEqual(originalEncryptionSnapshot);
    expect(publishedPageWrite!.descriptor.published).toBe(true);
    expect(publishedPageWrite!.descriptor.dataCid).toBe(privatePageWrite!.descriptor.dataCid);
    expect(publishedPageWrite!.encryption?.disclosedCek).toBeDefined();
    expect(publishedPageWrite!.encryption?.algorithm).toBe(originalEncryptionSnapshot.algorithm);
    expect(publishedPageWrite!.encryption?.initializationVector).toBe(originalEncryptionSnapshot.initializationVector);
    expect(publishedPageWrite!.encryption?.keyEncryption).toEqual(originalEncryptionSnapshot.keyEncryption);

    // 4. Anonymous query & read both succeed and decrypt via decryptPublicRecordData.
    const publicAnonQuery = await anonymousDwn.recordsQuery(aliceDid.uri, {
      filter: {
        contextId  : notebookWrite!.contextId,
        module     : moduleDef.module,
        modulePath : 'notebook/page',
      },
    });
    expect(publicAnonQuery.status.code).toBe(200);
    expect(publicAnonQuery.entries).toHaveLength(1);
    const queriedEntry = publicAnonQuery.entries![0];
    const queriedPlaintext = await DataStream.toBytes(await decryptPublicRecordData(
      queriedEntry,
      DataStream.fromBytes(Encoder.base64UrlToBytes(queriedEntry.encodedData!)),
    ));
    expect(textDecoder.decode(queriedPlaintext)).toBe(pagePlaintext);

    const publicAnonRead = await anonymousDwn.recordsRead(aliceDid.uri, {
      filter: { recordId: privatePageWrite!.recordId },
    });
    expect(publicAnonRead.status.code).toBe(200);
    const readPlaintext = await DataStream.toBytes(await decryptPublicRecordData(
      publicAnonRead.entry!.recordsWrite,
      publicAnonRead.entry!.data!,
    ));
    expect(textDecoder.decode(readPlaintext)).toBe(pagePlaintext);

    // Non-owner Carol, collaborator Bob, and owner Alice all decrypt via decryptRecordData using disclosedCek.
    const { recordsWrite: latestPublished, ciphertext } = await readRawRecord(
      aliceDid.uri, aliceDid.uri, privatePageWrite!.recordId,
    );
    for (const readerDid of [carolDid.uri, bobDid.uri, aliceDid.uri]) {
      const decrypted = await DataStream.toBytes(await harness.agent.dwn.decryptRecordData({
        author       : readerDid,
        dataStream   : DataStream.fromBytes(ciphertext),
        recordsWrite : latestPublished,
        target       : aliceDid.uri,
      }));
      expect(textDecoder.decode(decrypted)).toBe(pagePlaintext);
    }

    // 5. Metadata-only tag update on an ALREADY-published record keeps disclosedCek intact.
    await Time.minimalSleep();
    const { reply: tagUpdateReply, message: tagUpdatedWrite } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        dataCid         : publishedPageWrite!.descriptor.dataCid,
        dataFormat      : publishedPageWrite!.descriptor.dataFormat,
        dataSize        : publishedPageWrite!.descriptor.dataSize,
        dateCreated     : publishedPageWrite!.descriptor.dateCreated,
        datePublished   : publishedPageWrite!.descriptor.datePublished,
        encryption      : publishedPageWrite!.encryption,
        module          : moduleDef.module,
        modulePath      : 'notebook/page',
        parentContextId : notebookWrite!.contextId,
        published       : true,
        recordId        : publishedPageWrite!.recordId,
        schema          : moduleDef.types.page.schema,
        tags            : { revision: '2' },
      },
    });
    expect(tagUpdateReply.status.code).toBe(202);
    expect(tagUpdatedWrite!.encryption?.disclosedCek).toBe(publishedPageWrite!.encryption!.disclosedCek);

    // 6. Metadata-only withdraw strips disclosedCek while keeping base encryption identical; anonymous blocked.
    await Time.minimalSleep();
    const { reply: withdrawReply, message: withdrawnWrite } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        dataCid         : tagUpdatedWrite!.descriptor.dataCid,
        dataFormat      : tagUpdatedWrite!.descriptor.dataFormat,
        dataSize        : tagUpdatedWrite!.descriptor.dataSize,
        dateCreated     : tagUpdatedWrite!.descriptor.dateCreated,
        encryption      : tagUpdatedWrite!.encryption,
        module          : moduleDef.module,
        modulePath      : 'notebook/page',
        parentContextId : notebookWrite!.contextId,
        published       : false,
        recordId        : tagUpdatedWrite!.recordId,
        schema          : moduleDef.types.page.schema,
      },
    });
    expect(withdrawReply.status.code).toBe(202);
    expect(withdrawnWrite!.descriptor.published).toBe(false);
    expect(withdrawnWrite!.encryption?.disclosedCek).toBeUndefined();
    expect(withdrawnWrite!.encryption?.algorithm).toBe(originalEncryptionSnapshot.algorithm);
    expect(withdrawnWrite!.encryption?.initializationVector).toBe(originalEncryptionSnapshot.initializationVector);
    expect(withdrawnWrite!.encryption?.keyEncryption).toEqual(originalEncryptionSnapshot.keyEncryption);

    const withdrawnAnonRead = await anonymousDwn.recordsRead(aliceDid.uri, {
      filter: { recordId: withdrawnWrite!.recordId },
    });
    expect(withdrawnAnonRead.status.code).toBe(401);

    // Owner and collaborator still decrypt withdrawn record; non-owner Carol cannot.
    const { recordsWrite: latestWithdrawn, ciphertext: withdrawnCiphertext } = await readRawRecord(
      aliceDid.uri, aliceDid.uri, withdrawnWrite!.recordId,
    );
    for (const authorizedDid of [aliceDid.uri, bobDid.uri]) {
      const decrypted = await DataStream.toBytes(await harness.agent.dwn.decryptRecordData({
        author       : authorizedDid,
        dataStream   : DataStream.fromBytes(withdrawnCiphertext),
        recordsWrite : latestWithdrawn,
        target       : aliceDid.uri,
      }));
      expect(textDecoder.decode(decrypted)).toBe(pagePlaintext);
    }
    await expect(harness.agent.dwn.decryptRecordData({
      author       : carolDid.uri,
      dataStream   : DataStream.fromBytes(withdrawnCiphertext),
      recordsWrite : latestWithdrawn,
      target       : aliceDid.uri,
    })).rejects.toThrow();

    // 7. Collaborator Bob (active $role holder) can metadata-only publish the withdrawn record.
    await Time.minimalSleep();
    const { reply: bobPublishReply, message: bobPublishedWrite } = await harness.agent.dwn.processRequest({
      author        : bobDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        dataCid         : withdrawnWrite!.descriptor.dataCid,
        dataFormat      : withdrawnWrite!.descriptor.dataFormat,
        dataSize        : withdrawnWrite!.descriptor.dataSize,
        dateCreated     : withdrawnWrite!.descriptor.dateCreated,
        encryption      : withdrawnWrite!.encryption,
        module          : moduleDef.module,
        modulePath      : 'notebook/page',
        moduleRole      : 'notebook/collaborator',
        parentContextId : notebookWrite!.contextId,
        published       : true,
        recordId        : withdrawnWrite!.recordId,
        schema          : moduleDef.types.page.schema,
      },
    });
    expect(bobPublishReply.status.code).toBe(202);
    expect(bobPublishedWrite!.encryption?.disclosedCek).toBe(publishedPageWrite!.encryption!.disclosedCek);

    // 8. Replacement-data update mints a fresh CEK and IV.
    await Time.minimalSleep();
    const updatedPlaintext = 'Updated public page with fresh CEK';
    const { reply: dataUpdateReply, message: dataUpdatedWrite } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data            : textEncoder.encode(updatedPlaintext),
        dataFormat      : 'text/plain',
        dateCreated     : bobPublishedWrite!.descriptor.dateCreated,
        module          : moduleDef.module,
        modulePath      : 'notebook/page',
        parentContextId : notebookWrite!.contextId,
        published       : true,
        recordId        : bobPublishedWrite!.recordId,
        schema          : moduleDef.types.page.schema,
      },
    });
    expect(dataUpdateReply.status.code).toBe(202);
    expect(dataUpdatedWrite!.encryption?.disclosedCek).toBeDefined();
    expect(dataUpdatedWrite!.encryption?.disclosedCek).not.toBe(publishedPageWrite!.encryption!.disclosedCek);
    expect(dataUpdatedWrite!.encryption?.initializationVector).not.toBe(publishedPageWrite!.encryption!.initializationVector);

    const updatedRead = await anonymousDwn.recordsRead(aliceDid.uri, {
      filter: { recordId: dataUpdatedWrite!.recordId },
    });
    expect(updatedRead.status.code).toBe(200);
    const updatedDecrypted = await DataStream.toBytes(await decryptPublicRecordData(
      updatedRead.entry!.recordsWrite,
      updatedRead.entry!.data!,
    ));
    expect(textDecoder.decode(updatedDecrypted)).toBe(updatedPlaintext);
  });

  it('fails fast when publishing on a non-$publishable encrypted path', async () => {
    const moduleDef = createNotebookModule(`https://example.com/notebooks/${crypto.randomUUID()}`);
    await installModule(aliceDid.uri, moduleDef);

    // Initial write with published: true must fail fast before storing.
    await expect(harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data       : textEncoder.encode('cannot publish'),
        dataFormat : 'text/plain',
        module     : moduleDef.module,
        modulePath : 'secret',
        published  : true,
        schema     : moduleDef.types.secret.schema,
      },
    })).rejects.toThrow('does not allow publishing');

    // Create private secret, then verify metadata-only publish fails fast.
    const { reply, message: secretWrite } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data       : textEncoder.encode('stays private'),
        dataFormat : 'text/plain',
        module     : moduleDef.module,
        modulePath : 'secret',
        schema     : moduleDef.types.secret.schema,
      },
    });
    expect(reply.status.code).toBe(202);

    await Time.minimalSleep();
    await expect(harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        dataCid     : secretWrite!.descriptor.dataCid,
        dataFormat  : secretWrite!.descriptor.dataFormat,
        dataSize    : secretWrite!.descriptor.dataSize,
        dateCreated : secretWrite!.descriptor.dateCreated,
        encryption  : secretWrite!.encryption,
        module      : moduleDef.module,
        modulePath  : 'secret',
        published   : true,
        recordId    : secretWrite!.recordId,
        schema      : moduleDef.types.secret.schema,
      },
    })).rejects.toThrow('does not allow publishing');

    // Even with published: false, passing a pre-populated disclosedCek on a non-$publishable path fails fast.
    await expect(harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        dataCid     : secretWrite!.descriptor.dataCid,
        dataFormat  : secretWrite!.descriptor.dataFormat,
        dataSize    : secretWrite!.descriptor.dataSize,
        dateCreated : secretWrite!.descriptor.dateCreated,
        encryption  : {
          ...secretWrite!.encryption!,
          disclosedCek: Encoder.bytesToBase64Url(new Uint8Array(32).fill(7)),
        },
        module     : moduleDef.module,
        modulePath : 'secret',
        published  : false,
        recordId   : secretWrite!.recordId,
        schema     : moduleDef.types.secret.schema,
      },
    })).rejects.toThrow('does not allow publishing');
  });

  it('allows a delegate with read grantKey to publish, while failing fast for a write-only delegate', async () => {
    const moduleDef = createNotebookModule(`https://example.com/notebooks/${crypto.randomUUID()}`);
    await installModule(aliceDid.uri, moduleDef);

    const { reply: nbReply, message: notebookWrite } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data       : textEncoder.encode(JSON.stringify({ title: 'Delegated Notebook' })),
        dataFormat : 'application/json',
        module     : moduleDef.module,
        modulePath : 'notebook',
        schema     : moduleDef.types.notebook.schema,
      },
    });
    expect(nbReply.status.code).toBe(202);

    const { reply: pageReply, message: pageWrite } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data            : textEncoder.encode('delegated page secret'),
        dataFormat      : 'text/plain',
        module          : moduleDef.module,
        modulePath      : 'notebook/page',
        parentContextId : notebookWrite!.contextId,
        schema          : moduleDef.types.page.schema,
      },
    });
    expect(pageReply.status.code).toBe(202);

    // Write-only delegate: has Records.Write grant, NO Records.Read grant and NO grantKey.
    const writeOnlyDelegate = await createBearerIdentity(harness, 'Write-Only Delegate');
    const writeOnlyGrant = await harness.agent.permissions.createGrant({
      author      : aliceDid.uri,
      dateExpires : '2099-01-01T00:00:00.000000Z',
      delegated   : true,
      grantedTo   : writeOnlyDelegate.uri,
      scope       : {
        interface : DwnInterfaceName.Records,
        method    : DwnMethodName.Write,
        module    : moduleDef.module,
      },
      store: true,
    });

    await Time.minimalSleep();
    await expect(harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      granteeDid    : writeOnlyDelegate.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        dataCid         : pageWrite!.descriptor.dataCid,
        dataFormat      : pageWrite!.descriptor.dataFormat,
        dataSize        : pageWrite!.descriptor.dataSize,
        dateCreated     : pageWrite!.descriptor.dateCreated,
        delegatedGrant  : writeOnlyGrant.message,
        encryption      : pageWrite!.encryption,
        module          : moduleDef.module,
        modulePath      : 'notebook/page',
        parentContextId : notebookWrite!.contextId,
        published       : true,
        recordId        : pageWrite!.recordId,
        schema          : moduleDef.types.page.schema,
      },
    })).rejects.toThrow(AudienceDecryptError);

    // Read+Write delegate: has Records.Write + Records.Read grants + delivered grantKey record.
    const readWriteDelegate = await createBearerIdentity(harness, 'Read-Write Delegate');
    const rwWriteGrant = await harness.agent.permissions.createGrant({
      author      : aliceDid.uri,
      dateExpires : '2099-01-01T00:00:00.000000Z',
      delegated   : true,
      grantedTo   : readWriteDelegate.uri,
      scope       : {
        interface : DwnInterfaceName.Records,
        method    : DwnMethodName.Write,
        module    : moduleDef.module,
      },
      store: true,
    });
    const rwReadGrant = await harness.agent.permissions.createGrant({
      author      : aliceDid.uri,
      dateExpires : '2099-01-01T00:00:00.000000Z',
      delegated   : true,
      grantedTo   : readWriteDelegate.uri,
      scope       : {
        interface : DwnInterfaceName.Records,
        method    : DwnMethodName.Read,
        module    : moduleDef.module,
      },
      store: true,
    });

    // Deliver grantKey wrapped to the delegate's root X25519 key.
    const delegateDoc = await harness.agent.did.resolve(readWriteDelegate.uri);
    const encVm = delegateDoc.didDocument!.verificationMethod!.find((vm): boolean => vm.publicKeyJwk?.crv === 'X25519')!;
    const grantKeyRecords = await createGrantKeyRecordsForGrants({
      agent                : harness.agent,
      grantMessages        : [rwReadGrant.message],
      granteeDid           : readWriteDelegate.uri,
      granteeRootPublicKey : encVm.publicKeyJwk as any,
      ownerDid             : aliceDid.uri,
    });
    expect(grantKeyRecords.length).toBeGreaterThan(0);

    await Time.minimalSleep();
    const { reply: delegatePublishReply, message: delegatePublishedWrite } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      granteeDid    : readWriteDelegate.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        dataCid         : pageWrite!.descriptor.dataCid,
        dataFormat      : pageWrite!.descriptor.dataFormat,
        dataSize        : pageWrite!.descriptor.dataSize,
        dateCreated     : pageWrite!.descriptor.dateCreated,
        delegatedGrant  : rwWriteGrant.message,
        encryption      : pageWrite!.encryption,
        module          : moduleDef.module,
        modulePath      : 'notebook/page',
        parentContextId : notebookWrite!.contextId,
        published       : true,
        recordId        : pageWrite!.recordId,
        schema          : moduleDef.types.page.schema,
      },
    });
    expect(delegatePublishReply.status.code).toBe(202);
    expect(delegatePublishedWrite!.encryption?.disclosedCek).toBeDefined();

    // Verify the delegate-published page decrypts anonymously.
    const anonRead = await anonymousDwn.recordsRead(aliceDid.uri, {
      filter: { recordId: pageWrite!.recordId },
    });
    expect(anonRead.status.code).toBe(200);
    const plaintext = await DataStream.toBytes(await decryptPublicRecordData(
      anonRead.entry!.recordsWrite,
      anonRead.entry!.data!,
    ));
    expect(textDecoder.decode(plaintext)).toBe('delegated page secret');
  });

  it('rejects tampered ciphertext/size in decryptPublicRecordData and invalid inputs in unwrapRecordCek', async () => {
    const moduleDef = createNotebookModule(`https://example.com/notebooks/${crypto.randomUUID()}`);
    await installModule(aliceDid.uri, moduleDef);

    const { reply, message: publishedWrite } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data       : textEncoder.encode(JSON.stringify({ title: 'Integrity Check' })),
        dataFormat : 'application/json',
        module     : moduleDef.module,
        modulePath : 'notebook',
        published  : true,
        schema     : moduleDef.types.notebook.schema,
      },
    });
    expect(reply.status.code).toBe(202);

    const { recordsWrite, ciphertext } = await readRawRecord(aliceDid.uri, aliceDid.uri, publishedWrite!.recordId);

    // Tampered ciphertext (same length, flipped byte) -> CID mismatch.
    const tampered = new Uint8Array(ciphertext);
    tampered[0] ^= 0xff;
    await expect(
      decryptPublicRecordData(recordsWrite, DataStream.fromBytes(tampered)),
    ).rejects.toThrow(DwnErrorCode.RecordsWriteDataCidMismatch);

    // Truncated ciphertext -> CID mismatch (checked before size) or size mismatch.
    await expect(
      decryptPublicRecordData(recordsWrite, DataStream.fromBytes(ciphertext.slice(0, -1))),
    ).rejects.toThrow();

    // Unpublished encrypted record (no disclosedCek) -> missing disclosedCek error.
    const { message: privateWrite } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data       : textEncoder.encode(JSON.stringify({ title: 'Private Only' })),
        dataFormat : 'application/json',
        module     : moduleDef.module,
        modulePath : 'notebook',
        schema     : moduleDef.types.notebook.schema,
      },
    });
    await expect(
      decryptPublicRecordData(privateWrite!, DataStream.fromBytes(ciphertext)),
    ).rejects.toThrow(DwnErrorCode.RecordsDecryptDisclosedCekMissing);

    // unwrapRecordCek rejects records without an encryption envelope.
    const plaintextLikeMessage = { ...privateWrite!, encryption: undefined } as RecordsWriteMessage;
    await expect(unwrapRecordCek({
      agent        : harness.agent,
      author       : aliceDid.uri,
      recordsWrite : plaintextLikeMessage,
      target       : aliceDid.uri,
    })).rejects.toThrow('does not have an encryption envelope');

    // unwrapRecordCek rejects callers whose derived key has no matching keyEncryption entry.
    await expect(unwrapRecordCek({
      agent        : harness.agent,
      author       : carolDid.uri,
      recordsWrite : privateWrite!,
      target       : aliceDid.uri,
    })).rejects.toThrow('Unable to find a matching key encryption entry');
  });

  it('rejects anonymous encrypted records without disclosedCek in verifyRemoteDwnResponse', async () => {
    const didResolver = new UniversalResolver({ didResolvers: [DidJwk] });
    const jwkTarget = await DidJwk.create();
    const signer = await signerForDid(jwkTarget);
    const moduleUri = 'https://example.com/verify-selective-public';

    const cek = crypto.getRandomValues(new Uint8Array(32));
    const iv = crypto.getRandomValues(new Uint8Array(16));
    const recipientPriv = await X25519.generateKey();
    const recipientPub = await X25519.getPublicKey({ key: recipientPriv });
    const ciphertext = await Encryption.encrypt(
      ContentEncryptionAlgorithm.A256CTR,
      cek,
      iv,
      textEncoder.encode('encrypted payload'),
    );
    const baseEncryption: DwnEncryption = await Encryption.buildEncryptionProperty({
      algorithm            : ContentEncryptionAlgorithm.A256CTR,
      initializationVector : iv,
      key                  : cek,
      keyEncryptionInputs  : [{
        algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
        derivationScheme : KeyDerivationScheme.ModulePath,
        keyId            : await Encryption.getKeyId(recipientPub as any),
        publicKey        : recipientPub as any,
      }],
    });

    const unpublishedEncrypted = await RecordsWrite.create({
      data       : ciphertext,
      dataFormat : 'text/plain',
      encryption : baseEncryption,
      module     : moduleUri,
      modulePath : 'note',
      signer,
    });
    const publishedEncrypted = await RecordsWrite.create({
      data       : ciphertext,
      dataFormat : 'text/plain',
      encryption : { ...baseEncryption, disclosedCek: Encoder.bytesToBase64Url(cek) },
      module     : moduleUri,
      modulePath : 'note',
      published  : true,
      signer,
    });

    // Anonymous RecordsRead MUST reject an unpublished encrypted record (missing disclosedCek).
    const anonReadUnpublished = await RecordsRead.create({
      filter: { recordId: unpublishedEncrypted.message.recordId },
    });
    const unpublishedReadReply: RecordsReadReply = {
      entry  : { data: DataStream.fromBytes(ciphertext), recordsWrite: unpublishedEncrypted.message },
      status : { code: 200, detail: 'OK' },
    };
    await expect(verifyRemoteDwnResponse({
      didResolver,
      message   : anonReadUnpublished.message,
      reply     : unpublishedReadReply,
      targetDid : jwkTarget.uri,
    })).rejects.toThrow('without a valid disclosedCek');

    // Anonymous RecordsRead ACCEPTS a published encrypted record with a valid disclosedCek.
    const anonReadPublished = await RecordsRead.create({
      filter: { recordId: publishedEncrypted.message.recordId },
    });
    const publishedReadReply: RecordsReadReply = {
      entry  : { data: DataStream.fromBytes(ciphertext), recordsWrite: publishedEncrypted.message },
      status : { code: 200, detail: 'OK' },
    };
    await expect(verifyRemoteDwnResponse({
      didResolver,
      message   : anonReadPublished.message,
      reply     : publishedReadReply,
      targetDid : jwkTarget.uri,
    })).resolves.toBeUndefined();

    // Anonymous RecordsQuery & RecordsSubscribe accept published encrypted records with disclosedCek.
    const anonQuery = await RecordsQuery.create({ filter: { module: moduleUri } });
    const publishedQueryReply: RecordsQueryReply = {
      entries : [{ ...publishedEncrypted.message, encodedData: Encoder.bytesToBase64Url(ciphertext) }],
      status  : { code: 200, detail: 'OK' },
    };
    await expect(verifyRemoteDwnResponse({
      didResolver,
      message   : anonQuery.message,
      reply     : publishedQueryReply,
      targetDid : jwkTarget.uri,
    })).resolves.toBeUndefined();

    const anonSubscribe = await RecordsSubscribe.create({ filter: { module: moduleUri } });
    const publishedSubReply: RecordsSubscribeReply = {
      entries      : [{ ...publishedEncrypted.message, encodedData: Encoder.bytesToBase64Url(ciphertext) }],
      status       : { code: 200, detail: 'OK' },
      subscription : { id: 'sub-pub', close: async (): Promise<void> => {} },
    };
    await expect(verifyRemoteDwnResponse({
      didResolver,
      message   : anonSubscribe.message,
      reply     : publishedSubReply,
      targetDid : jwkTarget.uri,
    })).resolves.toBeUndefined();

    // Remote RecordsWrite carrying a malformed disclosedCek fails verification.
    const malformedEncrypted = structuredClone(publishedEncrypted.message);
    malformedEncrypted.encryption!.disclosedCek = 'not-a-valid-32-byte-cek';
    const signedQuery = await RecordsQuery.create({ filter: { module: moduleUri }, signer });
    await expect(verifyRemoteDwnResponse({
      didResolver,
      message : signedQuery.message,
      reply   : {
        entries : [{ ...malformedEncrypted, encodedData: Encoder.bytesToBase64Url(ciphertext) }],
        status  : { code: 200, detail: 'OK' },
      },
      targetDid: jwkTarget.uri,
    })).rejects.toThrow();
  });
});
