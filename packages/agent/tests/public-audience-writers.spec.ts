import type { BearerDid } from '@enbox/dids';
import type { EnboxRpc, EnboxRpcRequest } from '@enbox/dwn-clients';
import type {
  GenericMessage,
  MessageSigner,
  ModuleDefinition,
  PublicAudienceKeyEncryption,
  PublicKeyJwk,
  RecordsWriteMessage,
} from '@enbox/dwn-sdk-js';

import sinon from 'sinon';
import { X25519 } from '@enbox/crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import {
  DataStream,
  DwnErrorCode,
  DwnInterfaceName,
  DwnMethodName,
  Encoder,
  Encryption,
  PermissionConditionPublication,
  PUBLIC_AUDIENCE_DERIVATION_SCHEME,
  PUBLIC_AUDIENCE_SEAL_DERIVATION_SCHEME,
  Records,
  RecordsWrite,
  ROLE_AUDIENCE_DERIVATION_SCHEME,
  Time,
} from '@enbox/dwn-sdk-js';

import { AgentDwnApi } from '../src/dwn-api.js';
import { DwnInterface } from '../src/types/dwn.js';
import { PlatformAgentTestHarness } from '../src/test-harness.js';
import { TestAgent } from './utils/test-agent.js';
import {
  AudienceDecryptError,
  createGrantKeyRecordsForGrants,
  createPublicAudienceBundle,
  unsealPublicAudiencePrivateKey,
  verifyAuthenticatedPublicAudienceRootRecord,
  verifyPublicAudiencePrivateKeyBytes,
} from '../src/dwn-encryption.js';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function createNotesdNotebookModule(uri: string): ModuleDefinition {
  return {
    module    : uri,
    published : true,
    types     : {
      notebook: {
        dataFormats        : ['application/json'],
        encryptionRequired : true,
        schema             : `${uri}/notebook`,
      },
      admin: {
        dataFormats : ['application/json'],
        schema      : `${uri}/admin`,
      },
      editor: {
        dataFormats : ['application/json'],
        schema      : `${uri}/editor`,
      },
      viewer: {
        dataFormats : ['application/json'],
        schema      : `${uri}/viewer`,
      },
      page: {
        dataFormats        : ['application/json'],
        encryptionRequired : true,
        schema             : `${uri}/page`,
      },
      delta: {
        dataFormats        : ['application/octet-stream'],
        encryptionRequired : true,
        schema             : `${uri}/delta`,
      },
      attachment: {
        dataFormats        : ['application/octet-stream'],
        encryptionRequired : true,
        schema             : `${uri}/attachment`,
      },
      privateNote: {
        dataFormats        : ['text/plain'],
        encryptionRequired : true,
        schema             : `${uri}/private-note`,
      },
      standalonePage: {
        dataFormats        : ['application/json'],
        encryptionRequired : true,
        schema             : `${uri}/standalone-page`,
      },
      standaloneBlock: {
        dataFormats        : ['text/plain'],
        encryptionRequired : true,
        schema             : `${uri}/standalone-block`,
      },
      plainPublishable: {
        dataFormats        : ['text/plain'],
        encryptionRequired : true,
        schema             : `${uri}/plain-publishable`,
      },
    },
    structure: {
      notebook: {
        $actions: [
          { role: 'notebook/admin', can: ['read'] },
          { role: 'notebook/editor', can: ['read'] },
          { role: 'notebook/viewer', can: ['read'] },
        ],
        admin  : { $role: true },
        editor : { $role: true },
        viewer : { $role: true },
        page   : {
          $publishable    : true,
          $publicAudience : ['delta', 'attachment'],
          $actions        : [
            { role: 'notebook/admin', can: ['read'] },
            { role: 'notebook/editor', can: ['read'] },
            { role: 'notebook/viewer', can: ['read'] },
          ],
          delta: {
            $immutable : true,
            $squash    : true,
            $actions   : [
              { role: 'notebook/admin', can: ['create', 'read', 'squash', 'co-delete'] },
              { role: 'notebook/editor', can: ['create', 'read'] },
              { role: 'notebook/viewer', can: ['read'] },
            ],
          },
          attachment: {
            $immutable : true,
            $actions   : [
              { role: 'notebook/admin', can: ['create', 'read', 'co-delete'] },
              { role: 'notebook/editor', can: ['create', 'read'] },
              { role: 'notebook/viewer', can: ['read'] },
            ],
          },
          privateNote: {
            $actions: [
              { role: 'notebook/editor', can: ['create', 'read'] },
            ],
          },
        },
      },
      standalonePage: {
        $publishable    : true,
        $publicAudience : ['standaloneBlock'],
        standaloneBlock : {
          $immutable: true,
        },
      },
      plainPublishable: {
        $publishable: true,
      },
    },
  };
}

function createInProcessRpc(dwnNode: PlatformAgentTestHarness['agent']['dwn']['node']): EnboxRpc {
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
      return dwnNode.processMessage(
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

describe('Public audience ($publicAudience) writers in @enbox/agent', () => {
  let harness: PlatformAgentTestHarness;
  let aliceDid: BearerDid;
  let adminDid: BearerDid;
  let editorDid: BearerDid;
  let carolDid: BearerDid;

  beforeAll(async () => {
    harness = await PlatformAgentTestHarness.setup({
      agentClass       : TestAgent,
      agentStores      : 'memory',
      testDataLocation : `__TESTDATA__/public-audience-agent-${crypto.randomUUID()}`,
    });
    await harness.clearStorage();
    await harness.createAgentDid();

    harness.agent.rpc = createInProcessRpc(harness.agent.dwn.node);

    aliceDid = await createBearerIdentity(harness, 'Alice');
    adminDid = await createBearerIdentity(harness, 'Admin');
    editorDid = await createBearerIdentity(harness, 'Editor');
    carolDid = await createBearerIdentity(harness, 'Carol');
  });

  beforeEach(async () => {
    sinon.restore();
    await harness.dwnDataStore.clear();
    await harness.dwnMessageStore.clear();
    await harness.dwnResumableTaskStore.clear();
    await harness.agent.permissions.clear();
    harness.agent.dwn.clearDelegateDecryptionKeys();
  });

  afterEach(() => {
    sinon.restore();
  });

  afterAll(async () => {
    sinon.restore();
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

  async function readStoredRecord(
    authorDid: string,
    targetDid: string,
    recordId: string,
    moduleRole?: string,
  ): Promise<{ recordsWrite: RecordsWriteMessage; ciphertext: Uint8Array }> {
    const { reply } = await harness.agent.dwn.processRequest({
      author        : authorDid,
      target        : targetDid,
      messageType   : DwnInterface.RecordsRead,
      messageParams : {
        filter: { recordId },
        ...(moduleRole === undefined ? {} : { moduleRole }),
      },
    });
    expect(reply.status.code).toBe(200);
    return {
      recordsWrite : reply.entry!.recordsWrite,
      ciphertext   : await DataStream.toBytes(reply.entry!.data!),
    };
  }

  async function setupNotebookWithRoles(moduleDef: ModuleDefinition): Promise<{ notebookWrite: RecordsWriteMessage }> {
    await installModule(aliceDid.uri, moduleDef);
    await installModule(adminDid.uri, moduleDef);
    await installModule(editorDid.uri, moduleDef);

    const { reply: nbReply, message: notebookWrite } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data       : textEncoder.encode(JSON.stringify({ title: 'Team Notebook' })),
        dataFormat : 'application/json',
        module     : moduleDef.module,
        modulePath : 'notebook',
        schema     : moduleDef.types.notebook.schema,
      },
    });
    expect(nbReply.status.code).toBe(202);

    for (const [rolePath, holderDid, schema] of [
      ['notebook/admin', adminDid.uri, moduleDef.types.admin.schema],
      ['notebook/editor', editorDid.uri, moduleDef.types.editor.schema],
    ] as const) {
      const { reply: roleReply, audienceKeyDelivery } = await harness.agent.dwn.processRequest({
        author        : aliceDid.uri,
        dataStream    : new Blob(['{}']),
        target        : aliceDid.uri,
        messageType   : DwnInterface.RecordsWrite,
        messageParams : {
          dataFormat      : 'application/json',
          module          : moduleDef.module,
          modulePath      : rolePath,
          parentContextId : notebookWrite!.contextId,
          recipient       : holderDid,
          schema,
        },
      });
      expect(roleReply.status.code).toBe(202);
      expect(audienceKeyDelivery?.delivered).toBe(true);
    }

    return { notebookWrite: notebookWrite! };
  }

  async function deliverGrantKeyForDelegate(
    ownerDid: string,
    delegateDid: string,
    readGrantMessage: any,
  ): Promise<void> {
    const delegateDoc = await harness.agent.did.resolve(delegateDid);
    const encVm = delegateDoc.didDocument!.verificationMethod!.find(
      (vm): boolean => vm.publicKeyJwk?.crv === 'X25519',
    )!;
    const records = await createGrantKeyRecordsForGrants({
      agent                : harness.agent,
      grantMessages        : [readGrantMessage],
      granteeDid           : delegateDid,
      granteeRootPublicKey : encVm.publicKeyJwk as PublicKeyJwk,
      ownerDid,
    });
    expect(records.length).toBeGreaterThan(0);
  }

  it('runs the full Notesd page lifecycle: create private + members -> 1-write publish -> offline editor delta & admin squash -> withdraw -> republish -> replacement-data update', async () => {
    const moduleDef = createNotesdNotebookModule(`https://example.com/notesd/${crypto.randomUUID()}`);
    const { notebookWrite } = await setupNotebookWithRoles(moduleDef);

    // 1. Create private $publicAudience root page.
    const pagePayloadV1 = JSON.stringify({ title: 'Live Spec Page' });
    const { reply: pageReply, message: privatePage } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data            : textEncoder.encode(pagePayloadV1),
        dataFormat      : 'application/json',
        module          : moduleDef.module,
        modulePath      : 'notebook/page',
        parentContextId : notebookWrite.contextId,
        schema          : moduleDef.types.page.schema,
      },
    });
    expect(pageReply.status.code).toBe(202);
    expect(privatePage!.descriptor.published).toBeUndefined();
    expect(privatePage!.encryption?.publicAudience).toBeDefined();
    expect(privatePage!.encryption?.publicAudience?.sealedPrivateKey.derivationScheme).toBe(
      PUBLIC_AUDIENCE_SEAL_DERIVATION_SCHEME,
    );
    expect(privatePage!.encryption?.disclosedCek).toBeUndefined();
    expect(privatePage!.encryption?.disclosedAudienceKey).toBeUndefined();
    const initialBundle = structuredClone(privatePage!.encryption!.publicAudience!);

    // 2. Create immutable delta, immutable attachment, and unlisted privateNote while page is private.
    const delta1Bytes = textEncoder.encode('crdt-delta-1');
    const { reply: delta1Reply, message: delta1Write } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data            : delta1Bytes,
        dataFormat      : 'application/octet-stream',
        module          : moduleDef.module,
        modulePath      : 'notebook/page/delta',
        parentContextId : privatePage!.contextId,
        schema          : moduleDef.types.delta.schema,
      },
    });
    expect(delta1Reply.status.code).toBe(202);
    const delta1AudienceEntries = delta1Write!.encryption!.keyEncryption.filter(
      (entry): entry is PublicAudienceKeyEncryption => entry.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME,
    );
    expect(delta1AudienceEntries).toHaveLength(1);
    expect(delta1AudienceEntries[0]).toMatchObject({
      derivationScheme : PUBLIC_AUDIENCE_DERIVATION_SCHEME,
      keyId            : initialBundle.keyId,
      module           : moduleDef.module,
      rootContextId    : privatePage!.contextId,
      rootPath         : 'notebook/page',
    });
    expect(delta1Write!.encryption!.keyEncryption.some(
      (entry): boolean => entry.derivationScheme === ROLE_AUDIENCE_DERIVATION_SCHEME,
    )).toBe(true);

    const attachmentBytes = textEncoder.encode('binary-image-payload');
    const { reply: attReply, message: attachmentWrite } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data            : attachmentBytes,
        dataFormat      : 'application/octet-stream',
        module          : moduleDef.module,
        modulePath      : 'notebook/page/attachment',
        parentContextId : privatePage!.contextId,
        schema          : moduleDef.types.attachment.schema,
      },
    });
    expect(attReply.status.code).toBe(202);
    expect(attachmentWrite!.encryption!.keyEncryption.filter(
      (entry): boolean => entry.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME,
    )).toHaveLength(1);

    // Unlisted sibling privateNote gets NO publicAudience wrap.
    const { reply: noteReply, message: privateNoteWrite } = await harness.agent.dwn.processRequest({
      author        : editorDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data            : textEncoder.encode('editor internal note'),
        dataFormat      : 'text/plain',
        module          : moduleDef.module,
        modulePath      : 'notebook/page/privateNote',
        moduleRole      : 'notebook/editor',
        parentContextId : privatePage!.contextId,
        schema          : moduleDef.types.privateNote.schema,
      },
    });
    expect(noteReply.status.code).toBe(202);
    expect(privateNoteWrite!.encryption!.keyEncryption.some(
      (entry): boolean => entry.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME,
    )).toBe(false);

    // Capture child CIDs & ciphertexts before publishing.
    const { ciphertext: delta1CiphertextBefore } = await readStoredRecord(
      aliceDid.uri, aliceDid.uri, delta1Write!.recordId,
    );
    const { ciphertext: attachmentCiphertextBefore } = await readStoredRecord(
      aliceDid.uri, aliceDid.uri, attachmentWrite!.recordId,
    );

    // 3. Publish in ONE metadata-only page write (zero child writes, zero data re-upload).
    const processMsgSpy = sinon.spy(harness.agent.dwn.node, 'processMessage');
    await Time.minimalSleep();
    const { reply: publishReply, message: publishedPage } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        dataCid         : privatePage!.descriptor.dataCid,
        dataFormat      : privatePage!.descriptor.dataFormat,
        dataSize        : privatePage!.descriptor.dataSize,
        dateCreated     : privatePage!.descriptor.dateCreated,
        encryption      : privatePage!.encryption,
        module          : moduleDef.module,
        modulePath      : 'notebook/page',
        parentContextId : notebookWrite.contextId,
        published       : true,
        recordId        : privatePage!.recordId,
        schema          : moduleDef.types.page.schema,
      },
    });
    expect(publishReply.status.code).toBe(202);
    const recordsWriteCalls = processMsgSpy.getCalls().filter(
      (call): boolean =>
        call.args[1].descriptor.interface === DwnInterfaceName.Records &&
        call.args[1].descriptor.method === DwnMethodName.Write,
    );
    expect(recordsWriteCalls).toHaveLength(1);
    processMsgSpy.restore();

    // Caller's original private encryption object must not be mutated.
    expect(privatePage!.encryption!.disclosedCek).toBeUndefined();
    expect(privatePage!.encryption!.disclosedAudienceKey).toBeUndefined();

    expect(publishedPage!.descriptor.published).toBe(true);
    expect(publishedPage!.descriptor.dataCid).toBe(privatePage!.descriptor.dataCid);
    expect(publishedPage!.encryption?.publicAudience).toEqual(initialBundle);
    expect(publishedPage!.encryption?.disclosedCek).toBeDefined();
    expect(publishedPage!.encryption?.disclosedAudienceKey).toBeDefined();

    const disclosedAudienceKeyBytes = Records.getDisclosedAudienceKeyBytes(publishedPage!)!;
    expect(disclosedAudienceKeyBytes).toHaveLength(32);

    // Child CIDs & ciphertexts are completely unchanged and decrypt with the disclosed audience key!
    const { recordsWrite: delta1After, ciphertext: delta1CiphertextAfter } = await readStoredRecord(
      aliceDid.uri, aliceDid.uri, delta1Write!.recordId,
    );
    const { recordsWrite: attAfter, ciphertext: attachmentCiphertextAfter } = await readStoredRecord(
      aliceDid.uri, aliceDid.uri, attachmentWrite!.recordId,
    );
    expect(delta1After.descriptor.dataCid).toBe(delta1Write!.descriptor.dataCid);
    expect(delta1CiphertextAfter).toEqual(delta1CiphertextBefore);
    expect(attAfter.descriptor.dataCid).toBe(attachmentWrite!.descriptor.dataCid);
    expect(attachmentCiphertextAfter).toEqual(attachmentCiphertextBefore);

    const decryptedDelta1 = await DataStream.toBytes(await Records.decryptWithPublicAudience(
      delta1After,
      DataStream.fromBytes(delta1CiphertextAfter),
      disclosedAudienceKeyBytes,
    ));
    expect(decryptedDelta1).toEqual(delta1Bytes);

    const decryptedAttachment = await DataStream.toBytes(await Records.decryptWithPublicAudience(
      attAfter,
      DataStream.fromBytes(attachmentCiphertextAfter),
      disclosedAudienceKeyBytes,
    ));
    expect(decryptedAttachment).toEqual(attachmentBytes);

    // 4. Editor writes a new delta and admin squashes while owner's KMS & remote RPC are offline!
    const derivePrivateStub = sinon.stub(harness.agent.keyManager, 'derivePrivateKeyBytes').rejects(
      new Error('owner KMS offline'),
    );
    const rpcStub = sinon.stub(harness.agent.rpc, 'sendDwnRequest').rejects(
      new Error('remote DWN offline'),
    );

    const delta2Bytes = textEncoder.encode('crdt-delta-2-from-editor');
    await Time.minimalSleep();
    const { reply: delta2Reply, message: delta2Write } = await harness.agent.dwn.processRequest({
      author        : editorDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data            : delta2Bytes,
        dataFormat      : 'application/octet-stream',
        module          : moduleDef.module,
        modulePath      : 'notebook/page/delta',
        moduleRole      : 'notebook/editor',
        parentContextId : privatePage!.contextId,
        schema          : moduleDef.types.delta.schema,
      },
    });
    expect(delta2Reply.status.code).toBe(202);

    const squashBytes = textEncoder.encode('crdt-squash-snapshot-by-admin');
    await Time.minimalSleep();
    const { reply: squashReply, message: squashWrite } = await harness.agent.dwn.processRequest({
      author        : adminDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data            : squashBytes,
        dataFormat      : 'application/octet-stream',
        module          : moduleDef.module,
        modulePath      : 'notebook/page/delta',
        moduleRole      : 'notebook/admin',
        parentContextId : privatePage!.contextId,
        schema          : moduleDef.types.delta.schema,
        squash          : true,
      },
    });
    expect(squashReply.status.code).toBe(202);
    expect(squashWrite!.descriptor.squash).toBe(true);

    derivePrivateStub.restore();
    rpcStub.restore();

    // Squash delta decrypts using the SAME disclosed audience key!
    expect(delta2Write!.encryption!.keyEncryption.some(
      (entry): boolean =>
        entry.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME && entry.keyId === initialBundle.keyId,
    )).toBe(true);
    const { recordsWrite: storedSquash, ciphertext: squashCiphertext } = await readStoredRecord(
      aliceDid.uri, aliceDid.uri, squashWrite!.recordId,
    );
    const decryptedSquash = await DataStream.toBytes(await Records.decryptWithPublicAudience(
      storedSquash,
      DataStream.fromBytes(squashCiphertext),
      disclosedAudienceKeyBytes,
    ));
    expect(decryptedSquash).toEqual(squashBytes);

    // 5. Metadata-only tag update on already-published page retains both disclosures.
    await Time.minimalSleep();
    const { reply: tagReply, message: taggedPage } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        dataCid         : publishedPage!.descriptor.dataCid,
        dataFormat      : publishedPage!.descriptor.dataFormat,
        dataSize        : publishedPage!.descriptor.dataSize,
        dateCreated     : publishedPage!.descriptor.dateCreated,
        datePublished   : publishedPage!.descriptor.datePublished,
        encryption      : publishedPage!.encryption,
        module          : moduleDef.module,
        modulePath      : 'notebook/page',
        parentContextId : notebookWrite.contextId,
        published       : true,
        recordId        : publishedPage!.recordId,
        schema          : moduleDef.types.page.schema,
        tags            : { rev: '2' },
      },
    });
    expect(tagReply.status.code).toBe(202);
    expect(taggedPage!.encryption?.disclosedCek).toBe(publishedPage!.encryption!.disclosedCek);
    expect(taggedPage!.encryption?.disclosedAudienceKey).toBe(publishedPage!.encryption!.disclosedAudienceKey);

    // 6. Withdraw in ONE page write: strips both disclosures & datePublished while preserving publicAudience.
    await Time.minimalSleep();
    const { reply: withdrawReply, message: withdrawnPage } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        dataCid         : taggedPage!.descriptor.dataCid,
        dataFormat      : taggedPage!.descriptor.dataFormat,
        dataSize        : taggedPage!.descriptor.dataSize,
        dateCreated     : taggedPage!.descriptor.dateCreated,
        datePublished   : taggedPage!.descriptor.datePublished,
        encryption      : taggedPage!.encryption,
        module          : moduleDef.module,
        modulePath      : 'notebook/page',
        parentContextId : notebookWrite.contextId,
        published       : false,
        recordId        : taggedPage!.recordId,
        schema          : moduleDef.types.page.schema,
      },
    });
    expect(withdrawReply.status.code).toBe(202);
    expect(withdrawnPage!.descriptor.published).toBe(false);
    expect(withdrawnPage!.descriptor.datePublished).toBeUndefined();
    expect(withdrawnPage!.encryption?.disclosedCek).toBeUndefined();
    expect(withdrawnPage!.encryption?.disclosedAudienceKey).toBeUndefined();
    expect(withdrawnPage!.encryption?.publicAudience).toEqual(initialBundle);

    // 7. Republish reopens the exact same seal -> identical disclosedCek and disclosedAudienceKey.
    await Time.minimalSleep();
    const { reply: republishReply, message: republishedPage } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        dataCid         : withdrawnPage!.descriptor.dataCid,
        dataFormat      : withdrawnPage!.descriptor.dataFormat,
        dataSize        : withdrawnPage!.descriptor.dataSize,
        dateCreated     : withdrawnPage!.descriptor.dateCreated,
        encryption      : withdrawnPage!.encryption,
        module          : moduleDef.module,
        modulePath      : 'notebook/page',
        parentContextId : notebookWrite.contextId,
        published       : true,
        recordId        : withdrawnPage!.recordId,
        schema          : moduleDef.types.page.schema,
      },
    });
    expect(republishReply.status.code).toBe(202);
    expect(republishedPage!.encryption?.disclosedCek).toBe(publishedPage!.encryption!.disclosedCek);
    expect(republishedPage!.encryption?.disclosedAudienceKey).toBe(publishedPage!.encryption!.disclosedAudienceKey);
    expect(republishedPage!.encryption?.publicAudience).toEqual(initialBundle);

    // 8. Replacement-data update while published: fresh CEK, preserved publicAudience, same disclosedAudienceKey.
    const pagePayloadV2 = JSON.stringify({ title: 'Updated Live Spec Page' });
    await Time.minimalSleep();
    const { reply: replacePubReply, message: replacedPublishedPage } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data            : textEncoder.encode(pagePayloadV2),
        dataFormat      : 'application/json',
        dateCreated     : republishedPage!.descriptor.dateCreated,
        module          : moduleDef.module,
        modulePath      : 'notebook/page',
        parentContextId : notebookWrite.contextId,
        published       : true,
        recordId        : republishedPage!.recordId,
        schema          : moduleDef.types.page.schema,
      },
    });
    expect(replacePubReply.status.code).toBe(202);
    expect(replacedPublishedPage!.encryption?.publicAudience).toEqual(initialBundle);
    expect(replacedPublishedPage!.encryption?.disclosedAudienceKey).toBe(publishedPage!.encryption!.disclosedAudienceKey);
    expect(replacedPublishedPage!.encryption?.disclosedCek).toBeDefined();
    expect(replacedPublishedPage!.encryption?.disclosedCek).not.toBe(publishedPage!.encryption!.disclosedCek);

    const { recordsWrite: latestPage, ciphertext: latestPageCiphertext } = await readStoredRecord(
      aliceDid.uri, aliceDid.uri, replacedPublishedPage!.recordId,
    );
    const decryptedPageV2 = await DataStream.toBytes(await Records.decryptPublic(
      latestPage,
      DataStream.fromBytes(latestPageCiphertext),
    ));
    expect(textDecoder.decode(decryptedPageV2)).toBe(pagePayloadV2);

    // 9. Replacement-data update while withdrawing (published: false): preserves publicAudience, strips disclosures.
    const pagePayloadV3 = JSON.stringify({ title: 'Private Replacement Page' });
    await Time.minimalSleep();
    const { reply: replacePrivReply, message: replacedPrivatePage } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data            : textEncoder.encode(pagePayloadV3),
        dataFormat      : 'application/json',
        dateCreated     : replacedPublishedPage!.descriptor.dateCreated,
        datePublished   : replacedPublishedPage!.descriptor.datePublished,
        module          : moduleDef.module,
        modulePath      : 'notebook/page',
        parentContextId : notebookWrite.contextId,
        published       : false,
        recordId        : replacedPublishedPage!.recordId,
        schema          : moduleDef.types.page.schema,
      },
    });
    expect(replacePrivReply.status.code).toBe(202);
    expect(replacedPrivatePage!.descriptor.published).toBe(false);
    expect(replacedPrivatePage!.descriptor.datePublished).toBeUndefined();
    expect(replacedPrivatePage!.encryption?.publicAudience).toEqual(initialBundle);
    expect(replacedPrivatePage!.encryption?.disclosedCek).toBeUndefined();
    expect(replacedPrivatePage!.encryption?.disclosedAudienceKey).toBeUndefined();
  });

  it('supports direct published creation on a top-level $publicAudience root and its child writes', async () => {
    const moduleDef = createNotesdNotebookModule(`https://example.com/standalone/${crypto.randomUUID()}`);
    await installModule(aliceDid.uri, moduleDef);

    const { reply: rootReply, message: rootPage } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data       : textEncoder.encode(JSON.stringify({ title: 'Instant Public Page' })),
        dataFormat : 'application/json',
        module     : moduleDef.module,
        modulePath : 'standalonePage',
        published  : true,
        schema     : moduleDef.types.standalonePage.schema,
      },
    });
    expect(rootReply.status.code).toBe(202);
    expect(rootPage!.contextId).toBe(rootPage!.recordId);
    expect(rootPage!.encryption?.publicAudience).toBeDefined();
    expect(rootPage!.encryption?.disclosedCek).toBeDefined();
    expect(rootPage!.encryption?.disclosedAudienceKey).toBeDefined();

    const blockBytes = textEncoder.encode('block content');
    const { reply: blockReply, message: blockWrite } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data            : blockBytes,
        dataFormat      : 'text/plain',
        module          : moduleDef.module,
        modulePath      : 'standalonePage/standaloneBlock',
        parentContextId : rootPage!.contextId,
        schema          : moduleDef.types.standaloneBlock.schema,
      },
    });
    expect(blockReply.status.code).toBe(202);
    const { recordsWrite: storedBlock, ciphertext: blockCiphertext } = await readStoredRecord(
      aliceDid.uri, aliceDid.uri, blockWrite!.recordId,
    );
    const decryptedBlock = await DataStream.toBytes(await Records.decryptWithPublicAudience(
      storedBlock,
      DataStream.fromBytes(blockCiphertext),
      Records.getDisclosedAudienceKeyBytes(rootPage!)!,
    ));
    expect(decryptedBlock).toEqual(blockBytes);
  });

  it('enforces delegate authority: read+write delegate succeeds, write-only delegate fails fast with zero partial writes, and prohibited grant is rejected', async () => {
    const moduleDef = createNotesdNotebookModule(`https://example.com/delegates/${crypto.randomUUID()}`);
    const { notebookWrite } = await setupNotebookWithRoles(moduleDef);

    // 1. Read+Write delegate with delivered grantKey creates, publishes, withdraws, and edits a page.
    const rwDelegate = await createBearerIdentity(harness, 'RW Delegate');
    const rwWriteGrant = await harness.agent.permissions.createGrant({
      author      : aliceDid.uri,
      dateExpires : '2099-01-01T00:00:00.000000Z',
      delegated   : true,
      grantedTo   : rwDelegate.uri,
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
      grantedTo   : rwDelegate.uri,
      scope       : {
        interface : DwnInterfaceName.Records,
        method    : DwnMethodName.Read,
        module    : moduleDef.module,
      },
      store: true,
    });
    await deliverGrantKeyForDelegate(aliceDid.uri, rwDelegate.uri, rwReadGrant.message);

    // Create page via delegatedGrant (standard delegate write path).
    const { reply: createReply, message: delegatedPage } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      granteeDid    : rwDelegate.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data            : textEncoder.encode(JSON.stringify({ title: 'Delegate Page' })),
        dataFormat      : 'application/json',
        delegatedGrant  : rwWriteGrant.message,
        module          : moduleDef.module,
        modulePath      : 'notebook/page',
        parentContextId : notebookWrite.contextId,
        schema          : moduleDef.types.page.schema,
      },
    });
    expect(createReply.status.code).toBe(202);
    expect(delegatedPage!.authorization.authorDelegatedGrant).toBeDefined();
    expect(delegatedPage!.encryption?.publicAudience).toBeDefined();

    // Also verify permissionGrantId delegate creation resolves delegatedGrant + deterministic recordId.
    const { reply: grantIdCreateReply, message: grantIdPage } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      granteeDid    : rwDelegate.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data              : textEncoder.encode(JSON.stringify({ title: 'GrantId Delegate Page' })),
        dataFormat        : 'application/json',
        module            : moduleDef.module,
        modulePath        : 'notebook/page',
        parentContextId   : notebookWrite.contextId,
        permissionGrantId : rwWriteGrant.grant.id,
        schema            : moduleDef.types.page.schema,
      },
    });
    expect(grantIdCreateReply.status.code).toBe(202);
    expect(grantIdPage!.authorization.authorDelegatedGrant).toBeDefined();
    expect(grantIdPage!.encryption?.publicAudience).toBeDefined();

    // Editor writes a delta under the delegate-authored page (exercises embedded authorDelegatedGrant verification!).
    const { reply: editorDeltaReply } = await harness.agent.dwn.processRequest({
      author        : editorDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data            : textEncoder.encode('delta-on-delegate-page'),
        dataFormat      : 'application/octet-stream',
        module          : moduleDef.module,
        modulePath      : 'notebook/page/delta',
        moduleRole      : 'notebook/editor',
        parentContextId : delegatedPage!.contextId,
        schema          : moduleDef.types.delta.schema,
      },
    });
    expect(editorDeltaReply.status.code).toBe(202);

    // 2. Write-only delegate (no Records.Read grantKey) MUST fail fast with ZERO writes sent!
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

    const dwnWriteSpy = sinon.spy(harness.agent.dwn.node, 'processMessage');
    await Time.minimalSleep();
    // Metadata-only publish fails fast before any DWN write.
    await expect(harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      granteeDid    : writeOnlyDelegate.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        dataCid         : delegatedPage!.descriptor.dataCid,
        dataFormat      : delegatedPage!.descriptor.dataFormat,
        dataSize        : delegatedPage!.descriptor.dataSize,
        dateCreated     : delegatedPage!.descriptor.dateCreated,
        delegatedGrant  : writeOnlyGrant.message,
        encryption      : delegatedPage!.encryption,
        module          : moduleDef.module,
        modulePath      : 'notebook/page',
        parentContextId : notebookWrite.contextId,
        published       : true,
        recordId        : delegatedPage!.recordId,
        schema          : moduleDef.types.page.schema,
      },
    })).rejects.toThrow(AudienceDecryptError);

    // Replacement-data publish also fails fast before any DWN write (cannot unseal publicAudience!).
    await expect(harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      granteeDid    : writeOnlyDelegate.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data            : textEncoder.encode(JSON.stringify({ title: 'Attempted Public Replace' })),
        dataFormat      : 'application/json',
        dateCreated     : delegatedPage!.descriptor.dateCreated,
        delegatedGrant  : writeOnlyGrant.message,
        module          : moduleDef.module,
        modulePath      : 'notebook/page',
        parentContextId : notebookWrite.contextId,
        published       : true,
        recordId        : delegatedPage!.recordId,
        schema          : moduleDef.types.page.schema,
      },
    })).rejects.toThrow('can unseal');

    const sentPageWrites = dwnWriteSpy.getCalls().filter(
      (call): boolean =>
        call.args[1].descriptor.interface === DwnInterfaceName.Records &&
        call.args[1].descriptor.method === DwnMethodName.Write &&
        (call.args[1] as RecordsWriteMessage).recordId === delegatedPage!.recordId,
    );
    expect(sentPageWrites).toHaveLength(0);
    dwnWriteSpy.restore();

    // Private replacement-data update by write-only delegate preserves publicAudience without unsealing.
    await Time.minimalSleep();
    const { reply: privReplaceReply, message: privReplacedPage } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      granteeDid    : writeOnlyDelegate.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data            : textEncoder.encode(JSON.stringify({ title: 'Private Delegate Edit' })),
        dataFormat      : 'application/json',
        dateCreated     : delegatedPage!.descriptor.dateCreated,
        delegatedGrant  : writeOnlyGrant.message,
        module          : moduleDef.module,
        modulePath      : 'notebook/page',
        parentContextId : notebookWrite.contextId,
        published       : false,
        recordId        : delegatedPage!.recordId,
        schema          : moduleDef.types.page.schema,
      },
    });
    expect(privReplaceReply.status.code).toBe(202);
    expect(privReplacedPage!.encryption?.publicAudience).toEqual(delegatedPage!.encryption!.publicAudience);
    expect(privReplacedPage!.encryption?.disclosedAudienceKey).toBeUndefined();

    // 3. Delegate with PermissionConditionPublication.Prohibited (+ read grantKey) MUST fail fast
    // BEFORE unwrapping/unsealing or transmitting any RecordsWrite (both metadata-only and replacement-data).
    const prohibitedDelegate = await createBearerIdentity(harness, 'Prohibited Delegate');
    const prohibitedWriteGrant = await harness.agent.permissions.createGrant({
      author      : aliceDid.uri,
      conditions  : { publication: PermissionConditionPublication.Prohibited },
      dateExpires : '2099-01-01T00:00:00.000000Z',
      delegated   : true,
      grantedTo   : prohibitedDelegate.uri,
      scope       : {
        interface : DwnInterfaceName.Records,
        method    : DwnMethodName.Write,
        module    : moduleDef.module,
      },
      store: true,
    });
    const prohibitedReadGrant = await harness.agent.permissions.createGrant({
      author      : aliceDid.uri,
      dateExpires : '2099-01-01T00:00:00.000000Z',
      delegated   : true,
      grantedTo   : prohibitedDelegate.uri,
      scope       : {
        interface : DwnInterfaceName.Records,
        method    : DwnMethodName.Read,
        module    : moduleDef.module,
      },
      store: true,
    });
    await deliverGrantKeyForDelegate(aliceDid.uri, prohibitedDelegate.uri, prohibitedReadGrant.message);

    const prohibitedWriteSpy = sinon.spy(harness.agent.dwn.node, 'processMessage');
    await Time.minimalSleep();
    // Metadata-only publish via delegatedGrant fails fast with 0 writes sent.
    await expect(harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      granteeDid    : prohibitedDelegate.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        dataCid         : privReplacedPage!.descriptor.dataCid,
        dataFormat      : privReplacedPage!.descriptor.dataFormat,
        dataSize        : privReplacedPage!.descriptor.dataSize,
        dateCreated     : privReplacedPage!.descriptor.dateCreated,
        delegatedGrant  : prohibitedWriteGrant.message,
        encryption      : privReplacedPage!.encryption,
        module          : moduleDef.module,
        modulePath      : 'notebook/page',
        parentContextId : notebookWrite.contextId,
        published       : true,
        recordId        : privReplacedPage!.recordId,
        schema          : moduleDef.types.page.schema,
      },
    })).rejects.toThrow('prohibits publishing');

    // Replacement-data publish via permissionGrantId also resolves the grant and fails fast with 0 writes sent.
    await expect(harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      granteeDid    : prohibitedDelegate.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data              : textEncoder.encode(JSON.stringify({ title: 'Prohibited Public Replace' })),
        dataFormat        : 'application/json',
        dateCreated       : privReplacedPage!.descriptor.dateCreated,
        module            : moduleDef.module,
        modulePath        : 'notebook/page',
        parentContextId   : notebookWrite.contextId,
        permissionGrantId : prohibitedWriteGrant.grant.id,
        published         : true,
        recordId          : privReplacedPage!.recordId,
        schema            : moduleDef.types.page.schema,
      },
    })).rejects.toThrow('prohibits publishing');

    // Unresolvable permissionGrantId fails closed before unwrapping/unsealing.
    await expect(harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      granteeDid    : prohibitedDelegate.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        dataCid           : privReplacedPage!.descriptor.dataCid,
        dataFormat        : privReplacedPage!.descriptor.dataFormat,
        dataSize          : privReplacedPage!.descriptor.dataSize,
        dateCreated       : privReplacedPage!.descriptor.dateCreated,
        encryption        : privReplacedPage!.encryption,
        module            : moduleDef.module,
        modulePath        : 'notebook/page',
        parentContextId   : notebookWrite.contextId,
        permissionGrantId : 'bafyreimissinggrantrecord0000000000000000000000000000000000',
        published         : true,
        recordId          : privReplacedPage!.recordId,
        schema            : moduleDef.types.page.schema,
      },
    })).rejects.toThrow('Unable to resolve delegated permission grant');

    const prohibitedSentWrites = prohibitedWriteSpy.getCalls().filter(
      (call): boolean =>
        call.args[1].descriptor.interface === DwnInterfaceName.Records &&
        call.args[1].descriptor.method === DwnMethodName.Write,
    );
    expect(prohibitedSentWrites).toHaveLength(0);
    prohibitedWriteSpy.restore();

    // Defense-in-depth: a raw RecordsWrite bypassing AgentDwnApi is still rejected by the DWN with 401.
    const rawProhibitedWrite = await RecordsWrite.createFrom({
      delegatedGrant : prohibitedWriteGrant.message,
      encryption     : {
        ...privReplacedPage!.encryption!,
        disclosedCek         : Encoder.bytesToBase64Url(new Uint8Array(32).fill(1)),
        disclosedAudienceKey : Encoder.bytesToBase64Url(await unsealPublicAudiencePrivateKey({
          agent          : harness.agent,
          authorDid      : aliceDid.uri,
          module         : moduleDef.module,
          publicAudience : privReplacedPage!.encryption!.publicAudience!,
          rootContextId  : privReplacedPage!.contextId,
          rootPath       : 'notebook/page',
          targetDid      : aliceDid.uri,
        })),
      },
      published           : true,
      recordsWriteMessage : privReplacedPage!,
      signer              : await signerForDid(prohibitedDelegate),
    });
    const rawProhibitedReply = await harness.agent.dwn.node.processMessage(aliceDid.uri, rawProhibitedWrite.message);
    expect(rawProhibitedReply.status.code).toBe(401);
    expect(rawProhibitedReply.status.detail).toContain(DwnErrorCode.RecordsGrantAuthorizationConditionPublicationProhibited);

    // 4. Authorized Read+Write delegate publishes and withdraws cleanly.
    await Time.minimalSleep();
    const { reply: rwPublishReply, message: rwPublishedPage } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      granteeDid    : rwDelegate.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        dataCid         : privReplacedPage!.descriptor.dataCid,
        dataFormat      : privReplacedPage!.descriptor.dataFormat,
        dataSize        : privReplacedPage!.descriptor.dataSize,
        dateCreated     : privReplacedPage!.descriptor.dateCreated,
        delegatedGrant  : rwWriteGrant.message,
        encryption      : privReplacedPage!.encryption,
        module          : moduleDef.module,
        modulePath      : 'notebook/page',
        parentContextId : notebookWrite.contextId,
        published       : true,
        recordId        : privReplacedPage!.recordId,
        schema          : moduleDef.types.page.schema,
      },
    });
    expect(rwPublishReply.status.code).toBe(202);
    expect(rwPublishedPage!.encryption?.disclosedCek).toBeDefined();
    expect(rwPublishedPage!.encryption?.disclosedAudienceKey).toBeDefined();

    await Time.minimalSleep();
    const { reply: rwWithdrawReply, message: rwWithdrawnPage } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      granteeDid    : rwDelegate.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        dataCid         : rwPublishedPage!.descriptor.dataCid,
        dataFormat      : rwPublishedPage!.descriptor.dataFormat,
        dataSize        : rwPublishedPage!.descriptor.dataSize,
        dateCreated     : rwPublishedPage!.descriptor.dateCreated,
        datePublished   : rwPublishedPage!.descriptor.datePublished,
        delegatedGrant  : rwWriteGrant.message,
        encryption      : rwPublishedPage!.encryption,
        module          : moduleDef.module,
        modulePath      : 'notebook/page',
        parentContextId : notebookWrite.contextId,
        published       : false,
        recordId        : rwPublishedPage!.recordId,
        schema          : moduleDef.types.page.schema,
      },
    });
    expect(rwWithdrawReply.status.code).toBe(202);
    expect(rwWithdrawnPage!.descriptor.published).toBe(false);
    expect(rwWithdrawnPage!.descriptor.datePublished).toBeUndefined();
    expect(rwWithdrawnPage!.encryption?.disclosedCek).toBeUndefined();
    expect(rwWithdrawnPage!.encryption?.disclosedAudienceKey).toBeUndefined();
    expect(rwWithdrawnPage!.encryption?.publicAudience).toEqual(delegatedPage!.encryption!.publicAudience);
  });

  it('fetches authenticated parent page via RecordsRead fallback in remote mode (including delegate read grant lookup)', async () => {
    const moduleDef = createNotesdNotebookModule(`https://example.com/remote-mode/${crypto.randomUUID()}`);
    const { notebookWrite } = await setupNotebookWithRoles(moduleDef);

    // Create page and update it once so RecordsRead returns both recordsWrite and initialWrite.
    const { message: initialPage } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data            : textEncoder.encode(JSON.stringify({ title: 'Remote Parent v1' })),
        dataFormat      : 'application/json',
        module          : moduleDef.module,
        modulePath      : 'notebook/page',
        parentContextId : notebookWrite.contextId,
        schema          : moduleDef.types.page.schema,
      },
    });
    await Time.minimalSleep();
    await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        dataCid         : initialPage!.descriptor.dataCid,
        dataFormat      : initialPage!.descriptor.dataFormat,
        dataSize        : initialPage!.descriptor.dataSize,
        dateCreated     : initialPage!.descriptor.dateCreated,
        encryption      : initialPage!.encryption,
        module          : moduleDef.module,
        modulePath      : 'notebook/page',
        parentContextId : notebookWrite.contextId,
        recordId        : initialPage!.recordId,
        schema          : moduleDef.types.page.schema,
        tags            : { version: '2' },
      },
    });

    // Spin up a remote-mode AgentDwnApi backed by the same in-process RPC (no direct local `_dwn`).
    const remoteDwnApi = new AgentDwnApi({
      agent            : harness.agent,
      localDwnEndpoint : 'http://in-process.dwn',
    });

    try {
      // 1. Editor writes a delta via remote-mode API -> fetches parent via RecordsRead (`entry.initialWrite`).
      const { reply: remoteDeltaReply, message: remoteDelta } = await remoteDwnApi.sendRequest({
        author         : editorDid.uri,
        remoteEndpoint : 'http://in-process.dwn',
        target         : aliceDid.uri,
        messageType    : DwnInterface.RecordsWrite,
        messageParams  : {
          data            : textEncoder.encode('remote-editor-delta'),
          dataFormat      : 'application/octet-stream',
          module          : moduleDef.module,
          modulePath      : 'notebook/page/delta',
          moduleRole      : 'notebook/editor',
          parentContextId : initialPage!.contextId,
          schema          : moduleDef.types.delta.schema,
        },
      });
      expect(remoteDeltaReply.status.code).toBe(202);
      expect(remoteDelta!.encryption!.keyEncryption.some(
        (entry): boolean =>
          entry.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME &&
          entry.keyId === initialPage!.encryption!.publicAudience!.keyId,
      )).toBe(true);

      // 2. Delegate with Records.Read + Records.Write grants writes a delta in remote mode -> resolves read grant!
      const rwDelegate = await createBearerIdentity(harness, 'Remote Delegate');
      const writeGrant = await harness.agent.permissions.createGrant({
        author      : aliceDid.uri,
        dateExpires : '2099-01-01T00:00:00.000000Z',
        delegated   : true,
        grantedTo   : rwDelegate.uri,
        scope       : {
          interface : DwnInterfaceName.Records,
          method    : DwnMethodName.Write,
          module    : moduleDef.module,
        },
        store: true,
      });
      const readGrant = await harness.agent.permissions.createGrant({
        author      : aliceDid.uri,
        dateExpires : '2099-01-01T00:00:00.000000Z',
        delegated   : true,
        grantedTo   : rwDelegate.uri,
        scope       : {
          interface : DwnInterfaceName.Records,
          method    : DwnMethodName.Read,
          module    : moduleDef.module,
        },
        store: true,
      });
      // Store the read grant on the delegate's own DWN so permissions.getPermissionForRequest discovers it.
      const { encodedData: readGrantData, ...readGrantRaw } = readGrant.message;
      const storeReadGrantReply = await harness.agent.dwn.processRequest({
        author      : rwDelegate.uri,
        dataStream  : new Blob([Encoder.base64UrlToBytes(readGrantData) as BlobPart]),
        rawMessage  : readGrantRaw,
        signAsOwner : true,
        target      : rwDelegate.uri,
        messageType : DwnInterface.RecordsWrite,
      });
      expect(storeReadGrantReply.reply.status.code).toBe(202);
      const modulesQueryGrant = await harness.agent.permissions.createGrant({
        author      : aliceDid.uri,
        dateExpires : '2099-01-01T00:00:00.000000Z',
        delegated   : true,
        grantedTo   : rwDelegate.uri,
        scope       : {
          interface : DwnInterfaceName.Modules,
          method    : DwnMethodName.Query,
          module    : moduleDef.module,
        },
        store: true,
      });
      const { encodedData: modQueryGrantData, ...modQueryGrantRaw } = modulesQueryGrant.message;
      const storeModQueryGrantReply = await harness.agent.dwn.processRequest({
        author      : rwDelegate.uri,
        dataStream  : new Blob([Encoder.base64UrlToBytes(modQueryGrantData) as BlobPart]),
        rawMessage  : modQueryGrantRaw,
        signAsOwner : true,
        target      : rwDelegate.uri,
        messageType : DwnInterface.RecordsWrite,
      });
      expect(storeModQueryGrantReply.reply.status.code).toBe(202);

      const { reply: remoteDelegateDeltaReply } = await remoteDwnApi.processRequest({
        author        : aliceDid.uri,
        granteeDid    : rwDelegate.uri,
        target        : aliceDid.uri,
        messageType   : DwnInterface.RecordsWrite,
        messageParams : {
          data            : textEncoder.encode('remote-delegate-delta'),
          dataFormat      : 'application/octet-stream',
          delegatedGrant  : writeGrant.message,
          module          : moduleDef.module,
          modulePath      : 'notebook/page/delta',
          parentContextId : initialPage!.contextId,
          schema          : moduleDef.types.delta.schema,
        },
      });
      expect(remoteDelegateDeltaReply.status.code).toBe(202);

      // 3. Write-only delegate in remote mode fails fast when trying to write a delta (no read grant to fetch parent).
      const writeOnlyDelegate = await createBearerIdentity(harness, 'Remote Write-Only Delegate');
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
      await expect(remoteDwnApi.processRequest({
        author        : aliceDid.uri,
        granteeDid    : writeOnlyDelegate.uri,
        target        : aliceDid.uri,
        messageType   : DwnInterface.RecordsWrite,
        messageParams : {
          data            : textEncoder.encode('remote-write-only-delta'),
          dataFormat      : 'application/octet-stream',
          delegatedGrant  : writeOnlyGrant.message,
          module          : moduleDef.module,
          modulePath      : 'notebook/page/delta',
          parentContextId : initialPage!.contextId,
          schema          : moduleDef.types.delta.schema,
        },
      })).rejects.toThrow('Unable to obtain authenticated \'$publicAudience\' root');
    } finally {
      await remoteDwnApi.close();
    }
  });

  it('fails fast on missing/invalid parent bundles, invalid metadata-only envelopes, and invalid key material', async () => {
    const moduleDef = createNotesdNotebookModule(`https://example.com/negative/${crypto.randomUUID()}`);
    const { notebookWrite } = await setupNotebookWithRoles(moduleDef);

    const { message: pageWrite } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data            : textEncoder.encode(JSON.stringify({ title: 'Target Page' })),
        dataFormat      : 'application/json',
        module          : moduleDef.module,
        modulePath      : 'notebook/page',
        parentContextId : notebookWrite.contextId,
        schema          : moduleDef.types.page.schema,
      },
    });

    // 1. Member write without parentContextId fails fast.
    await expect(harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data       : textEncoder.encode('orphan-delta'),
        dataFormat : 'application/octet-stream',
        module     : moduleDef.module,
        modulePath : 'notebook/page/delta',
        schema     : moduleDef.types.delta.schema,
      },
    })).rejects.toThrow('requires parentContextId');

    // 2. Member write with non-existent parent page fails fast.
    await expect(harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data            : textEncoder.encode('missing-parent-delta'),
        dataFormat      : 'application/octet-stream',
        module          : moduleDef.module,
        modulePath      : 'notebook/page/delta',
        parentContextId : `${notebookWrite.contextId}/bafyreimissingparentrecord0000000000000000000000000000000`,
        schema          : moduleDef.types.delta.schema,
      },
    })).rejects.toThrow('Unable to obtain authenticated \'$publicAudience\' root');

    // 3. Publishing a listed member (or passing disclosedAudienceKey on a non-$publishable path) fails fast.
    await expect(harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data            : textEncoder.encode('illegal-public-delta'),
        dataFormat      : 'application/octet-stream',
        module          : moduleDef.module,
        modulePath      : 'notebook/page/delta',
        parentContextId : pageWrite!.contextId,
        published       : true,
        schema          : moduleDef.types.delta.schema,
      },
    })).rejects.toThrow('does not allow publishing');

    // 4. Passing disclosedAudienceKey on a plain $publishable (non-$publicAudience) root fails fast.
    const { message: plainPubWrite } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data       : textEncoder.encode('plain publishable'),
        dataFormat : 'text/plain',
        module     : moduleDef.module,
        modulePath : 'plainPublishable',
        schema     : moduleDef.types.plainPublishable.schema,
      },
    });
    await expect(harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        dataCid     : plainPubWrite!.descriptor.dataCid,
        dataFormat  : plainPubWrite!.descriptor.dataFormat,
        dataSize    : plainPubWrite!.descriptor.dataSize,
        dateCreated : plainPubWrite!.descriptor.dateCreated,
        encryption  : {
          ...plainPubWrite!.encryption!,
          disclosedAudienceKey: Encoder.bytesToBase64Url(new Uint8Array(32).fill(9)),
        },
        module     : moduleDef.module,
        modulePath : 'plainPublishable',
        published  : true,
        recordId   : plainPubWrite!.recordId,
        schema     : moduleDef.types.plainPublishable.schema,
      },
    })).rejects.toThrow('disclosedAudienceKey is only allowed on \'$publicAudience\' roots');

    // 5. Metadata-only publish on $publicAudience root missing publicAudience fails fast.
    const { publicAudience: _omitted, ...withoutPublicAudience } = pageWrite!.encryption!;
    await expect(harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        dataCid         : pageWrite!.descriptor.dataCid,
        dataFormat      : pageWrite!.descriptor.dataFormat,
        dataSize        : pageWrite!.descriptor.dataSize,
        dateCreated     : pageWrite!.descriptor.dateCreated,
        encryption      : withoutPublicAudience,
        module          : moduleDef.module,
        modulePath      : 'notebook/page',
        parentContextId : notebookWrite.contextId,
        published       : true,
        recordId        : pageWrite!.recordId,
        schema          : moduleDef.types.page.schema,
      },
    })).rejects.toThrow('requires encryption.publicAudience');

    // 6. Metadata-only publish on $publicAudience root without recordId (cannot determine contextId) fails fast.
    await expect(harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        dataCid     : pageWrite!.descriptor.dataCid,
        dataFormat  : pageWrite!.descriptor.dataFormat,
        dataSize    : pageWrite!.descriptor.dataSize,
        dateCreated : pageWrite!.descriptor.dateCreated,
        encryption  : {
          ...pageWrite!.encryption!,
          disclosedCek: Encoder.bytesToBase64Url(new Uint8Array(32).fill(1)),
        },
        module     : moduleDef.module,
        modulePath : 'standalonePage',
        published  : true,
        schema     : moduleDef.types.standalonePage.schema,
      },
    })).rejects.toThrow('Unable to determine contextId');

    // 7. Non-tenant collaborator cannot unseal owner's publicAudience key.
    await expect(unsealPublicAudiencePrivateKey({
      agent          : harness.agent,
      authorDid      : editorDid.uri,
      module         : moduleDef.module,
      publicAudience : pageWrite!.encryption!.publicAudience!,
      rootContextId  : pageWrite!.contextId,
      rootPath       : 'notebook/page',
      targetDid      : aliceDid.uri,
    })).rejects.toThrow('as non-tenant author');

    // 8. verifyPublicAudiencePrivateKeyBytes rejects wrong length, non-X25519 JWK, and wrong private key bytes.
    const sealingPriv = await X25519.generateKey();
    const sealingPub = await X25519.getPublicKey({ key: sealingPriv }) as PublicKeyJwk;
    const { bundle, privateKeyBytes } = await createPublicAudienceBundle({
      module           : moduleDef.module,
      rootContextId    : pageWrite!.contextId,
      rootPath         : 'notebook/page',
      sealingPublicKey : sealingPub,
    });
    await expect(verifyPublicAudiencePrivateKeyBytes(privateKeyBytes, bundle)).resolves.toBeUndefined();
    await expect(verifyPublicAudiencePrivateKeyBytes(new Uint8Array(16), bundle)).rejects.toThrow('must be 32 bytes');
    await expect(verifyPublicAudiencePrivateKeyBytes(privateKeyBytes, {
      ...bundle,
      publicKeyJwk: { kty: 'RSA', n: 'abc', e: 'AQAB' } as unknown as PublicKeyJwk,
    })).rejects.toThrow('must be a canonical OKP X25519 public key');
    await expect(verifyPublicAudiencePrivateKeyBytes(new Uint8Array(32).fill(42), bundle)).rejects.toThrow(
      'does not match publicKeyJwk or keyId',
    );
  });

  it('rejects forged, non-tenant, out-of-scope, expired, condition-violating, and bundle-less parent records in verifyAuthenticatedPublicAudienceRootRecord', async () => {
    const moduleUri = `https://example.com/verify-root/${crypto.randomUUID()}`;
    const aliceSigner = await signerForDid(aliceDid);
    const carolSigner = await signerForDid(carolDid);
    const delegateSigner = await signerForDid(editorDid);
    const sealingPriv = await X25519.generateKey();
    const sealingPub = await X25519.getPublicKey({ key: sealingPriv }) as PublicKeyJwk;

    async function buildSignedRoot(options: {
      authorSigner: MessageSigner;
      delegatedGrant?: any;
      includeBundle?: boolean;
      module?: string;
      modulePath?: string;
      published?: boolean;
      messageTimestamp?: string;
      signAsOwner?: MessageSigner;
    }): Promise<RecordsWriteMessage> {
      const data = textEncoder.encode('{}');
      const cek = crypto.getRandomValues(new Uint8Array(32));
      const iv = crypto.getRandomValues(new Uint8Array(16));
      const ts = options.messageTimestamp ?? Time.getCurrentTimestamp();
      const descriptor = await RecordsWrite.createDescriptor({
        data,
        dataFormat       : 'application/json',
        dateCreated      : ts,
        datePublished    : options.published === true ? ts : undefined,
        messageTimestamp : ts,
        module           : options.module ?? moduleUri,
        modulePath       : options.modulePath ?? 'page',
        published        : options.published,
      });
      const logicalAuthor = options.delegatedGrant === undefined ? aliceDid.uri : aliceDid.uri;
      const authorForId = options.authorSigner === carolSigner && options.delegatedGrant === undefined
        ? carolDid.uri
        : logicalAuthor;
      const recordId = await RecordsWrite.getEntryId(authorForId, descriptor);
      const bundleResult = options.includeBundle === false
        ? undefined
        : await createPublicAudienceBundle({
          module           : options.module ?? moduleUri,
          rootContextId    : recordId,
          rootPath         : options.modulePath ?? 'page',
          sealingPublicKey : sealingPub,
        });
      const rw = await RecordsWrite.create({
        data,
        dataFormat      : 'application/json',
        dateCreated     : ts,
        datePublished   : options.published === true ? ts : undefined,
        delegatedGrant  : options.delegatedGrant,
        encryptionInput : {
          initializationVector : iv,
          key                  : cek,
          keyEncryptionInputs  : [{
            algorithm        : 'X25519-HKDF-SHA256+A256KW' as any,
            derivationScheme : 'modulePath' as any,
            keyId            : await Encryption.getKeyId(sealingPub),
            publicKey        : sealingPub,
          }],
          ...(bundleResult === undefined ? {} : { publicAudience: bundleResult.bundle }),
          ...(options.published === true ? {
            disclosedCek         : Encoder.bytesToBase64Url(cek),
            disclosedAudienceKey : bundleResult === undefined
              ? undefined
              : Encoder.bytesToBase64Url(bundleResult.privateKeyBytes),
          } : {}),
        },
        messageTimestamp : ts,
        module           : options.module ?? moduleUri,
        modulePath       : options.modulePath ?? 'page',
        published        : options.published,
        signer           : options.authorSigner,
      });
      if (options.signAsOwner !== undefined) {
        await rw.signAsOwner(options.signAsOwner);
      }
      return rw.message;
    }

    // 1. Non-tenant author (even with ownerSignature!) is rejected.
    const carolOwnedByAlice = await buildSignedRoot({ authorSigner: carolSigner, signAsOwner: aliceSigner });
    await expect(verifyAuthenticatedPublicAudienceRootRecord({
      didResolver       : harness.agent.did,
      expectedContextId : carolOwnedByAlice.contextId,
      expectedModule    : moduleUri,
      expectedRecordId  : carolOwnedByAlice.recordId,
      expectedRootPath  : 'page',
      message           : carolOwnedByAlice,
      tenantDid         : aliceDid.uri,
    })).rejects.toThrow('expected tenant');

    // 2. Non-delegated grant and out-of-scope delegated grant are rejected.
    const nonDelegatedGrant = await harness.agent.permissions.createGrant({
      author      : aliceDid.uri,
      dateExpires : '2099-01-01T00:00:00.000000Z',
      delegated   : false,
      grantedTo   : editorDid.uri,
      scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: moduleUri },
    });
    const nonDelegatedMsg = await buildSignedRoot({
      authorSigner   : delegateSigner,
      delegatedGrant : nonDelegatedGrant.message,
    });
    await expect(verifyAuthenticatedPublicAudienceRootRecord({
      didResolver       : harness.agent.did,
      expectedContextId : nonDelegatedMsg.contextId,
      expectedModule    : moduleUri,
      expectedRecordId  : nonDelegatedMsg.recordId,
      expectedRootPath  : 'page',
      message           : nonDelegatedMsg,
      tenantDid         : aliceDid.uri,
    })).rejects.toThrow(DwnErrorCode.RecordsAuthorDelegatedGrantNotADelegatedGrant);

    const outOfScopeGrant = await harness.agent.permissions.createGrant({
      author      : aliceDid.uri,
      dateExpires : '2099-01-01T00:00:00.000000Z',
      delegated   : true,
      grantedTo   : editorDid.uri,
      scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Read, module: moduleUri },
    });
    const outOfScopeMsg = await buildSignedRoot({
      authorSigner   : delegateSigner,
      delegatedGrant : outOfScopeGrant.message,
    });
    await expect(verifyAuthenticatedPublicAudienceRootRecord({
      didResolver       : harness.agent.did,
      expectedContextId : outOfScopeMsg.contextId,
      expectedModule    : moduleUri,
      expectedRecordId  : outOfScopeMsg.recordId,
      expectedRootPath  : 'page',
      message           : outOfScopeMsg,
      tenantDid         : aliceDid.uri,
    })).rejects.toThrow('invalid or out-of-scope authorDelegatedGrant');

    // 3. Expired embedded authorDelegatedGrant is rejected.
    const expiredGrant = await harness.agent.permissions.createGrant({
      author      : aliceDid.uri,
      dateExpires : '2020-01-01T00:00:00.000000Z',
      delegated   : true,
      grantedTo   : editorDid.uri,
      scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: moduleUri },
    });
    const expiredGrantMsg = await buildSignedRoot({
      authorSigner   : delegateSigner,
      delegatedGrant : expiredGrant.message,
    });
    await expect(verifyAuthenticatedPublicAudienceRootRecord({
      didResolver       : harness.agent.did,
      expectedContextId : expiredGrantMsg.contextId,
      expectedModule    : moduleUri,
      expectedRecordId  : expiredGrantMsg.recordId,
      expectedRootPath  : 'page',
      message           : expiredGrantMsg,
      tenantDid         : aliceDid.uri,
    })).rejects.toThrow('was not active');

    // 4. Publication condition violation on embedded authorDelegatedGrant is rejected.
    const prohibitedGrant = await harness.agent.permissions.createGrant({
      author      : aliceDid.uri,
      conditions  : { publication: PermissionConditionPublication.Prohibited },
      dateExpires : '2099-01-01T00:00:00.000000Z',
      delegated   : true,
      grantedTo   : editorDid.uri,
      scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: moduleUri },
    });
    const violatedGrantMsg = await buildSignedRoot({
      authorSigner   : delegateSigner,
      delegatedGrant : prohibitedGrant.message,
      published      : true,
    });
    await expect(verifyAuthenticatedPublicAudienceRootRecord({
      didResolver       : harness.agent.did,
      expectedContextId : violatedGrantMsg.contextId,
      expectedModule    : moduleUri,
      expectedRecordId  : violatedGrantMsg.recordId,
      expectedRootPath  : 'page',
      message           : violatedGrantMsg,
      tenantDid         : aliceDid.uri,
    })).rejects.toThrow('publication condition');

    const requiredGrant = await harness.agent.permissions.createGrant({
      author      : aliceDid.uri,
      conditions  : { publication: PermissionConditionPublication.Required },
      dateExpires : '2099-01-01T00:00:00.000000Z',
      delegated   : true,
      grantedTo   : editorDid.uri,
      scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: moduleUri },
    });
    const requiredViolatedMsg = await buildSignedRoot({
      authorSigner   : delegateSigner,
      delegatedGrant : requiredGrant.message,
      published      : false,
    });
    await expect(verifyAuthenticatedPublicAudienceRootRecord({
      didResolver       : harness.agent.did,
      expectedContextId : requiredViolatedMsg.contextId,
      expectedModule    : moduleUri,
      expectedRecordId  : requiredViolatedMsg.recordId,
      expectedRootPath  : 'page',
      message           : requiredViolatedMsg,
      tenantDid         : aliceDid.uri,
    })).rejects.toThrow('publication condition');

    // 5. Coordinate mismatch (wrong expectedRootPath / expectedContextId) is rejected.
    const validAliceRoot = await buildSignedRoot({ authorSigner: aliceSigner });
    await expect(verifyAuthenticatedPublicAudienceRootRecord({
      didResolver       : harness.agent.did,
      expectedContextId : validAliceRoot.contextId,
      expectedModule    : moduleUri,
      expectedRecordId  : validAliceRoot.recordId,
      expectedRootPath  : 'otherPage',
      message           : validAliceRoot,
      tenantDid         : aliceDid.uri,
    })).rejects.toThrow('does not match expected');

    // 6. Missing encryption.publicAudience bundle is rejected.
    const missingBundleRoot = await buildSignedRoot({ authorSigner: aliceSigner, includeBundle: false });
    await expect(verifyAuthenticatedPublicAudienceRootRecord({
      didResolver       : harness.agent.did,
      expectedContextId : missingBundleRoot.contextId,
      expectedModule    : moduleUri,
      expectedRecordId  : missingBundleRoot.recordId,
      expectedRootPath  : 'page',
      message           : missingBundleRoot,
      tenantDid         : aliceDid.uri,
    })).rejects.toThrow('missing encryption.publicAudience');

    // 7. Tampered encodedData on a real tenant-signed grant (dataCid/dataSize mismatch) is rejected.
    const forgedGrantBytes = Encoder.objectToBytes({
      dateExpires : '2099-01-01T00:00:00.000000Z',
      delegated   : true,
      scope       : {
        interface : DwnInterfaceName.Records,
        method    : DwnMethodName.Write,
        module    : moduleUri,
      },
    });
    const tamperedGrant = {
      ...expiredGrant.message,
      encodedData: Encoder.bytesToBase64Url(forgedGrantBytes),
    };
    const tamperedGrantRoot = await buildSignedRoot({
      authorSigner   : delegateSigner,
      delegatedGrant : tamperedGrant,
    });
    await expect(verifyAuthenticatedPublicAudienceRootRecord({
      didResolver       : harness.agent.did,
      expectedContextId : tamperedGrantRoot.contextId,
      expectedModule    : moduleUri,
      expectedRecordId  : tamperedGrantRoot.recordId,
      expectedRootPath  : 'page',
      message           : tamperedGrantRoot,
      tenantDid         : aliceDid.uri,
    })).rejects.toThrow(DwnErrorCode.RecordsWriteDataCidMismatch);

    // 8. Tenant-signed non-PermissionsModule record carrying PermissionGrantData JSON is rejected.
    const fakeGrantRecord = await RecordsWrite.create({
      data       : forgedGrantBytes,
      dataFormat : 'application/json',
      module     : 'https://example.com/unrelated-module',
      modulePath : 'note',
      recipient  : editorDid.uri,
      signer     : aliceSigner,
    });
    const fakeGrantWithData = {
      ...fakeGrantRecord.message,
      encodedData: Encoder.bytesToBase64Url(forgedGrantBytes),
    };
    const confusedRecordRoot = await buildSignedRoot({
      authorSigner   : delegateSigner,
      delegatedGrant : fakeGrantWithData,
    });
    await expect(verifyAuthenticatedPublicAudienceRootRecord({
      didResolver       : harness.agent.did,
      expectedContextId : confusedRecordRoot.contextId,
      expectedModule    : moduleUri,
      expectedRecordId  : confusedRecordRoot.recordId,
      expectedRootPath  : 'page',
      message           : confusedRecordRoot,
      tenantDid         : aliceDid.uri,
    })).rejects.toThrow('not a valid PermissionsModule grant record');
  });
});
