import type { BearerDid } from '@enbox/dids';
import type { PublicKeyJwk } from '@enbox/crypto';
import type {
  DataEncodedRecordsWriteMessage,
  MessageSigner,
  ModuleDefinition,
  RecordsQueryReply,
  RecordsReadReply,
  RecordsWriteMessage,
} from '@enbox/dwn-sdk-js';
import type { DwnPermissionConditions, DwnPermissionScope, DwnResponse } from '../src/index.js';

import sinon from 'sinon';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';

import { rmSync } from 'node:fs';
import { X25519 } from '@enbox/crypto';
import {
  DataStream,
  DwnErrorCode,
  DwnInterfaceName,
  DwnMethodName,
  Encoder,
  Encryption,
  EncryptionControl,
  KeyAgreementAlgorithm,
  PermissionConditionPublication,
  PermissionsModule,
  PUBLIC_AUDIENCE_DERIVATION_SCHEME,
  PUBLIC_AUDIENCE_SEAL_DERIVATION_SCHEME,
  Records,
  RecordsQuery,
  RecordsRead,
  RecordsWrite,
  ROLE_AUDIENCE_DERIVATION_SCHEME,
  Time,
} from '@enbox/dwn-sdk-js';
import { DidJwk, UniversalResolver } from '@enbox/dids';

import { AgentDwnApi } from '../src/dwn-api.js';
import { DwnInterface } from '../src/types/dwn.js';
import { PlatformAgentTestHarness } from '../src/test-harness.js';
import { verifyRemoteDwnResponse } from '../src/remote-dwn-response.js';
import {
  createGrantKeyRecordsForGrants,
  createPublicAudienceBundle,
  decryptRecordData,
  getEncryptionKeyInfo,
  unsealPublicAudiencePrivateKey,
  verifyAuthenticatedPublicAudienceRootRecord,
} from '../src/dwn-encryption.js';

import { createLocalDwnRpc } from './utils/local-dwn-rpc-shim.js';
import { signerForDid } from './utils/did-signer.js';
import { TestAgent } from './utils/test-agent.js';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const inProcessEndpoint = 'http://in-process.dwn';
const validContextCid = 'bafyreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

const notesdModuleDefinition: ModuleDefinition = {
  module    : 'https://example.com/modules/notesd',
  published : true,
  types     : {
    notebook         : { dataFormats: ['application/json'], encryptionRequired: true, schema: 'https://example.com/schemas/notebook' },
    admin            : { dataFormats: ['application/json'], schema: 'https://example.com/schemas/admin' },
    editor           : { dataFormats: ['application/json'], schema: 'https://example.com/schemas/editor' },
    page             : { dataFormats: ['application/json'], encryptionRequired: true, schema: 'https://example.com/schemas/page' },
    delta            : { dataFormats: ['application/octet-stream'], encryptionRequired: true },
    attachment       : { dataFormats: ['application/octet-stream'], encryptionRequired: true },
    privateNote      : { dataFormats: ['text/plain'], encryptionRequired: true },
    secretFile       : { dataFormats: ['text/plain'], encryptionRequired: true },
    standalonePublic : { dataFormats: ['text/plain'], encryptionRequired: true },
  },
  structure: {
    secretFile       : {},
    standalonePublic : { $publishable: true },
    notebook         : {
      admin  : { $role: true },
      editor : { $role: true },
      page   : {
        $publishable    : true,
        $publicAudience : ['delta', 'attachment'],
        $actions        : [{ role: 'notebook/admin', can: ['read'] }, { role: 'notebook/editor', can: ['read'] }],
        delta           : {
          $immutable : true,
          $squash    : true,
          $actions   : [{ role: 'notebook/admin', can: ['read', 'create', 'squash'] }, { role: 'notebook/editor', can: ['read', 'create'] }],
        },
        attachment: {
          $immutable : true,
          $actions   : [{ role: 'notebook/admin', can: ['read', 'create'] }, { role: 'notebook/editor', can: ['read', 'create'] }],
        },
        privateNote: {
          $actions: [{ role: 'notebook/admin', can: ['read', 'create'] }, { role: 'notebook/editor', can: ['read', 'create'] }],
        },
      },
    },
  },
};

const pathDefaults: Record<string, { dataFormat: string; schema?: string }> = {
  notebook                    : { dataFormat: 'application/json', schema: 'https://example.com/schemas/notebook' },
  'notebook/admin'            : { dataFormat: 'application/json', schema: 'https://example.com/schemas/admin' },
  'notebook/editor'           : { dataFormat: 'application/json', schema: 'https://example.com/schemas/editor' },
  'notebook/page'             : { dataFormat: 'application/json', schema: 'https://example.com/schemas/page' },
  'notebook/page/delta'       : { dataFormat: 'application/octet-stream' },
  'notebook/page/attachment'  : { dataFormat: 'application/octet-stream' },
  'notebook/page/privateNote' : { dataFormat: 'text/plain' },
  secretFile                  : { dataFormat: 'text/plain' },
  standalonePublic            : { dataFormat: 'text/plain' },
};

function metadataUpdateParams(
  message: RecordsWriteMessage,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const { messageTimestamp: _ts, parentId: _pid, ...restDescriptor } = message.descriptor;
  return { ...restDescriptor, encryption: message.encryption, recordId: message.recordId, ...overrides };
}

describe('publicAudience writers & key lifecycle', () => {
  let harness: PlatformAgentTestHarness;
  let owner: BearerDid;
  let editor: BearerDid;
  let admin: BearerDid;
  let delegateRw: BearerDid;
  let delegateWriteOnly: BearerDid;
  let delegateProhibited: BearerDid;
  let stranger: BearerDid;
  let configuredDefinition: ModuleDefinition;
  let delegateRwWriteGrant: DataEncodedRecordsWriteMessage;
  let delegateWoWriteGrant: DataEncodedRecordsWriteMessage;
  let delegateProhibitedWriteGrant: DataEncodedRecordsWriteMessage;

  function writeRecord(opts: {
    author?: string;
    granteeDid?: string;
    data?: string | Uint8Array | Record<string, unknown>;
    messageParams: Record<string, unknown>;
    dwnApi?: AgentDwnApi;
    remote?: boolean;
  }): Promise<DwnResponse<DwnInterface.RecordsWrite>> {
    const { author = owner.uri, granteeDid, data, messageParams, dwnApi = harness.agent.dwn, remote = false } = opts;
    const defaults = typeof messageParams.modulePath === 'string' ? pathDefaults[messageParams.modulePath] : undefined;
    const dataStream = data === undefined
      ? undefined
      : new Blob([typeof data === 'string' ? data : data instanceof Uint8Array ? data : JSON.stringify(data)] as BlobPart[]);
    const req = {
      author,
      target        : owner.uri,
      granteeDid,
      messageType   : DwnInterface.RecordsWrite as const,
      dataStream,
      messageParams : { module: notesdModuleDefinition.module, ...defaults, ...messageParams },
    };
    return remote ? dwnApi.sendRequest(req) : dwnApi.processRequest(req);
  }

  async function writeOk(opts: Parameters<typeof writeRecord>[0]): Promise<RecordsWriteMessage> {
    const res = await writeRecord(opts);
    expect(res.reply.status.code).toBe(202);
    return res.message;
  }

  async function createDelegateGrant(params: {
    granteeDid: string;
    scope: DwnPermissionScope;
    conditions?: DwnPermissionConditions;
    deliverGrantKey?: boolean;
    moduleDefinition?: ModuleDefinition;
  }): Promise<DataEncodedRecordsWriteMessage> {
    const created = await harness.agent.permissions.createGrant({
      author      : owner.uri,
      grantedTo   : params.granteeDid,
      dateExpires : Time.createOffsetTimestamp({ seconds: 3600 }),
      delegated   : true,
      scope       : params.scope,
      conditions  : params.conditions,
      store       : true,
    });
    const { encodedData, ...rawGrantMessage } = created.message;
    const mirror = await harness.agent.dwn.processRequest({
      author      : params.granteeDid,
      target      : params.granteeDid,
      messageType : DwnInterface.RecordsWrite,
      rawMessage  : rawGrantMessage,
      dataStream  : new Blob([Encoder.base64UrlToBytes(encodedData)]),
      signAsOwner : true,
    });
    expect(mirror.reply.status.code).toBe(202);
    if (params.deliverGrantKey) {
      const granteeKeyInfo = await getEncryptionKeyInfo(harness.agent, params.granteeDid);
      await createGrantKeyRecordsForGrants({
        agent                : harness.agent,
        ownerDid             : owner.uri,
        granteeDid           : params.granteeDid,
        granteeRootPublicKey : granteeKeyInfo.publicKeyJwk,
        grantMessages        : [created.message],
        moduleDefinitions    : [params.moduleDefinition ?? configuredDefinition],
      });
    }
    return created.message;
  }

  async function setupNotebookWithRoles(roles: Array<'editor' | 'admin'> = ['editor', 'admin']): Promise<string> {
    const nb = await writeOk({ data: { title: 'Team Notebook' }, messageParams: { modulePath: 'notebook' } });
    for (const role of roles) {
      await writeOk({
        data          : { role: `notebook/${role}` },
        messageParams : { modulePath: `notebook/${role}`, parentContextId: nb.recordId, recipient: role === 'editor' ? editor.uri : admin.uri },
      });
    }
    return nb.recordId;
  }

  async function readRawEntry(target: string, recordId: string): Promise<{ message: RecordsWriteMessage; ciphertext: Uint8Array }> {
    const reply = await harness.agent.dwn.node.processMessage(target, (await RecordsRead.create({
      filter : { recordId },
      signer : await signerForDid(owner),
    })).message) as RecordsReadReply;
    expect(reply.status.code).toBe(200);
    return { message: reply.entry!.recordsWrite!, ciphertext: await DataStream.toBytes(reply.entry!.data!) };
  }

  const decryptPublicText = async (message: RecordsWriteMessage, ciphertext: Uint8Array): Promise<string> =>
    textDecoder.decode(await DataStream.toBytes(await Records.decryptPublic(message, DataStream.fromBytes(ciphertext))));

  const decryptChildText = async (message: RecordsWriteMessage, ciphertext: Uint8Array, audienceKeyBytes: Uint8Array): Promise<string> =>
    textDecoder.decode(await DataStream.toBytes(
      await Records.decryptWithPublicAudience(message, DataStream.fromBytes(ciphertext), audienceKeyBytes),
    ));

  const testDataLocation = '__TESTDATA__/public-audience-writers';

  beforeAll(async () => {
    harness = await PlatformAgentTestHarness.setup({ agentClass: TestAgent, agentStores: 'memory', testDataLocation });
    await harness.clearStorage();
    await harness.createAgentDid();

    const makeIdentity = async (name: string): Promise<BearerDid> =>
      (await harness.createIdentity({ name, testDwnUrls: [inProcessEndpoint] })).did;

    [owner, editor, admin, delegateRw, delegateWriteOnly, delegateProhibited, stranger] = await Promise.all([
      makeIdentity('Owner'), makeIdentity('Editor'), makeIdentity('Admin'),
      makeIdentity('DelegateRW'), makeIdentity('DelegateWO'), makeIdentity('DelegateProhibited'), makeIdentity('Stranger'),
    ]);

    harness.agent.rpc.sendDwnRequest = createLocalDwnRpc(harness.agent.dwn.node).sendDwnRequest;

    const modRes = await harness.agent.dwn.processRequest({
      author        : owner.uri,
      target        : owner.uri,
      messageType   : DwnInterface.ModulesConfigure,
      messageParams : { definition: notesdModuleDefinition },
    });
    expect(modRes.reply.status.code).toBe(202);
    configuredDefinition = modRes.message.descriptor.definition;

    const readScope = { interface: DwnInterfaceName.Records, method: DwnMethodName.Read, module: notesdModuleDefinition.module };
    const writeScope = { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: notesdModuleDefinition.module };
    await createDelegateGrant({ granteeDid: delegateRw.uri, scope: readScope, deliverGrantKey: true });
    delegateRwWriteGrant = await createDelegateGrant({ granteeDid: delegateRw.uri, scope: writeScope });
    delegateWoWriteGrant = await createDelegateGrant({ granteeDid: delegateWriteOnly.uri, scope: writeScope });
    await createDelegateGrant({ granteeDid: delegateProhibited.uri, scope: readScope, deliverGrantKey: true });
    delegateProhibitedWriteGrant = await createDelegateGrant({
      granteeDid : delegateProhibited.uri,
      scope      : writeScope,
      conditions : { publication: PermissionConditionPublication.Prohibited },
    });
  });

  afterEach(() => {
    sinon.restore();
  });

  afterAll(async () => {
    await harness?.clearStorage();
    await harness?.closeStorage();
    rmSync(testDataLocation, { force: true, recursive: true });
  });

  describe('$publishable & $publicAudience writer lifecycle', () => {
    it('publishes page & children in 1 write, supports offline editor delta & admin squash, withdraws/republishes & replaces page data', async () => {
      const notebookId = await setupNotebookWithRoles();
      const page = await writeOk({ data: { title: 'Spec v1' }, messageParams: { modulePath: 'notebook/page', parentContextId: notebookId } });
      const pageContextId = page.contextId!;
      expect(page.encryption?.publicAudience).toBeDefined();
      expect(page.encryption?.disclosedAudienceKey).toBeUndefined();
      expect(page.encryption?.keyEncryption.some((e): boolean => e.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME)).toBe(true);

      const delta1 = await writeOk({
        data          : textEncoder.encode('delta-1'),
        messageParams : { modulePath: 'notebook/page/delta', parentContextId: pageContextId },
      });
      const att = await writeOk({
        data          : textEncoder.encode('attachment-1'),
        messageParams : { modulePath: 'notebook/page/attachment', parentContextId: pageContextId },
      });
      const priv = await writeOk({
        data          : 'eyes only',
        messageParams : { modulePath: 'notebook/page/privateNote', parentContextId: pageContextId },
      });

      for (const child of [delta1, att]) {
        expect(child.encryption?.publicAudience).toBeUndefined();
        expect(child.encryption?.disclosedAudienceKey).toBeUndefined();
        const wrap = child.encryption?.keyEncryption.find((e): boolean => e.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME);
        expect(wrap?.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME && wrap.rootContextId).toBe(pageContextId);
        expect(wrap?.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME && wrap.keyId).toBe(page.encryption?.publicAudience?.keyId);
      }
      expect(priv.encryption?.keyEncryption.some((e): boolean => e.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME)).toBe(false);

      const delta1Before = await readRawEntry(owner.uri, delta1.recordId);
      const attBefore = await readRawEntry(owner.uri, att.recordId);

      // 1-write metadata-only publish leaves page IV/CID and child CIDs/ciphertexts untouched.
      const pubPage = await writeOk({ messageParams: metadataUpdateParams(page, { parentContextId: notebookId, published: true }) });
      expect(pubPage.descriptor.dataCid).toBe(page.descriptor.dataCid);
      expect(pubPage.encryption?.initializationVector).toBe(page.encryption?.initializationVector);
      expect(pubPage.encryption?.publicAudience).toEqual(page.encryption?.publicAudience);
      const disclosedKeyBytes = Records.getDisclosedAudienceKeyBytes(pubPage)!;

      // Stranger decrypts published page via decryptRecordData fast-path (zero KMS access).
      const pageRaw = await readRawEntry(owner.uri, page.recordId);
      const strangerStream = await decryptRecordData({
        agent        : harness.agent,
        author       : stranger.uri,
        dataStream   : DataStream.fromBytes(pageRaw.ciphertext),
        recordsWrite : pubPage,
        target       : owner.uri,
      });
      expect(textDecoder.decode(await DataStream.toBytes(strangerStream))).toBe(JSON.stringify({ title: 'Spec v1' }));

      const delta1After = await readRawEntry(owner.uri, delta1.recordId);
      const attAfter = await readRawEntry(owner.uri, att.recordId);
      expect(delta1After.message.descriptor.dataCid).toBe(delta1Before.message.descriptor.dataCid);
      expect(delta1After.ciphertext).toEqual(delta1Before.ciphertext);
      expect(attAfter.message.descriptor.dataCid).toBe(attBefore.message.descriptor.dataCid);
      expect(attAfter.ciphertext).toEqual(attBefore.ciphertext);
      expect(await decryptChildText(delta1After.message, delta1After.ciphertext, disclosedKeyBytes)).toBe('delta-1');
      expect(await decryptChildText(attAfter.message, attAfter.ciphertext, disclosedKeyBytes)).toBe('attachment-1');

      const privEntry = await readRawEntry(owner.uri, priv.recordId);
      await expect(decryptChildText(privEntry.message, privEntry.ciphertext, disclosedKeyBytes)).rejects.toThrow();

      // Metadata-only tag update while already published reuses disclosedAudienceKey without re-unsealing.
      const taggedPage = await writeOk({
        messageParams: metadataUpdateParams(pubPage, { parentContextId: notebookId, published: true, tags: { edition: '2' } }),
      });
      expect(taggedPage.encryption?.disclosedAudienceKey).toBe(pubPage.encryption?.disclosedAudienceKey);

      // Offline collaborator writes: stub owner KMS decryption AND outbound RPC offline.
      const kmsStub = sinon.stub(harness.agent.keyManager, 'derivePrivateKeyBytes').rejects(new Error('offline kms'));
      const rpcStub = sinon.stub(harness.agent.rpc, 'sendDwnRequest').rejects(new Error('offline rpc'));
      try {
        await writeOk({
          author        : editor.uri,
          data          : textEncoder.encode('editor-offline-delta'),
          messageParams : { modulePath: 'notebook/page/delta', moduleRole: 'notebook/editor', parentContextId: pageContextId },
        });
        const adminSquash = await writeOk({
          author        : admin.uri,
          data          : textEncoder.encode('admin-offline-squash'),
          messageParams : { modulePath: 'notebook/page/delta', moduleRole: 'notebook/admin', parentContextId: pageContextId, squash: true },
        });
        const squashEntry = await readRawEntry(owner.uri, adminSquash.recordId);
        expect(await decryptChildText(squashEntry.message, squashEntry.ciphertext, disclosedKeyBytes)).toBe('admin-offline-squash');
      } finally {
        kmsStub.restore();
        rpcStub.restore();
      }

      // Withdraw strips disclosedAudienceKey and datePublished while preserving publicAudience; republish reopens exact same seal.
      const withdrawn = await writeOk({ messageParams: metadataUpdateParams(taggedPage, { parentContextId: notebookId, published: false }) });
      expect(withdrawn.descriptor.datePublished).toBeUndefined();
      expect(withdrawn.encryption?.disclosedAudienceKey).toBeUndefined();
      expect(withdrawn.encryption?.publicAudience).toEqual(page.encryption?.publicAudience);
      await expect(decryptPublicText(withdrawn, pageRaw.ciphertext)).rejects.toThrow();

      const republished = await writeOk({ messageParams: metadataUpdateParams(withdrawn, { parentContextId: notebookId, published: true }) });
      expect(republished.encryption?.disclosedAudienceKey).toBe(pubPage.encryption?.disclosedAudienceKey);

      // Replacement-data update while published rotates IV/CID, preserves publicAudience, and discloses the exact same key.
      const replaced = await writeOk({
        data          : { title: 'Spec v2' },
        messageParams : {
          dateCreated     : page.descriptor.dateCreated,
          modulePath      : 'notebook/page',
          parentContextId : notebookId,
          published       : true,
          recordId        : page.recordId,
        },
      });
      expect(replaced.descriptor.dataCid).not.toBe(page.descriptor.dataCid);
      expect(replaced.encryption?.initializationVector).not.toBe(page.encryption?.initializationVector);
      expect(replaced.encryption?.publicAudience).toEqual(page.encryption?.publicAudience);
      expect(replaced.encryption?.disclosedAudienceKey).toBe(pubPage.encryption?.disclosedAudienceKey);
      const replacedRaw = await readRawEntry(owner.uri, page.recordId);
      expect(await decryptPublicText(replaced, replacedRaw.ciphertext)).toBe(JSON.stringify({ title: 'Spec v2' }));
    });

    it('supports direct published creation and rejects non-$publishable or orphan member writes', async () => {
      const direct = await writeOk({ data: 'born public', messageParams: { modulePath: 'standalonePublic', published: true } });
      expect(direct.encryption?.disclosedAudienceKey).toBeDefined();
      const directEntry = await readRawEntry(owner.uri, direct.recordId);
      expect(await decryptPublicText(direct, directEntry.ciphertext)).toBe('born public');

      await expect(writeRecord({ data: 'secret', messageParams: { modulePath: 'secretFile', published: true } }))
        .rejects.toThrow('does not allow publishing');

      await expect(writeRecord({ data: textEncoder.encode('orphan'), messageParams: { modulePath: 'notebook/page/delta' } }))
        .rejects.toThrow('requires parentContextId');
    });
  });

  describe('delegates, remote-mode resolution & page-scoped roles', () => {
    it('supports read+write delegate, blocks write-only & prohibited delegates with 0 writes, and resolves parent via remote fallback', async () => {
      const notebookId = await setupNotebookWithRoles(['editor']);

      // Read+Write delegate creates page, editor wraps delta against delegate-authored root, delegate publishes & withdraws.
      const delPage = await writeOk({
        granteeDid    : delegateRw.uri,
        data          : { title: 'Delegate Page' },
        messageParams : { delegatedGrant: delegateRwWriteGrant, modulePath: 'notebook/page', parentContextId: notebookId },
      });
      const deltaOnDelPage = await writeOk({
        author        : editor.uri,
        data          : textEncoder.encode('delta-on-delegate-page'),
        messageParams : { modulePath: 'notebook/page/delta', moduleRole: 'notebook/editor', parentContextId: delPage.contextId! },
      });
      const delPub = await writeOk({
        granteeDid    : delegateRw.uri,
        messageParams : metadataUpdateParams(delPage, { delegatedGrant: delegateRwWriteGrant, parentContextId: notebookId, published: true }),
      });
      const deltaEntry = await readRawEntry(owner.uri, deltaOnDelPage.recordId);
      expect(await decryptChildText(deltaEntry.message, deltaEntry.ciphertext, Records.getDisclosedAudienceKeyBytes(delPub)!)).toBe(
        'delta-on-delegate-page',
      );
      const delWithdraw = await writeOk({
        granteeDid    : delegateRw.uri,
        messageParams : metadataUpdateParams(delPub, { delegatedGrant: delegateRwWriteGrant, parentContextId: notebookId, published: false }),
      });
      expect(delWithdraw.encryption?.disclosedAudienceKey).toBeUndefined();

      // Write-only delegate can perform private replacement edits, while write-only & prohibited delegates fail fast with 0 writes on publish.
      const woEdit = await writeOk({
        granteeDid    : delegateWriteOnly.uri,
        data          : { title: 'WO Private Edit' },
        messageParams : {
          dateCreated     : delPage.descriptor.dateCreated,
          delegatedGrant  : delegateWoWriteGrant,
          modulePath      : 'notebook/page',
          parentContextId : notebookId,
          recordId        : delPage.recordId,
        },
      });
      expect(woEdit.encryption?.publicAudience).toEqual(delPage.encryption?.publicAudience);

      const processSpy = sinon.spy(harness.agent.dwn.node, 'processMessage');
      try {
        await expect(writeRecord({
          granteeDid    : delegateWriteOnly.uri,
          messageParams : metadataUpdateParams(woEdit, { delegatedGrant: delegateWoWriteGrant, parentContextId: notebookId, published: true }),
        })).rejects.toThrow('No owner key or covering delegate read grantKey');

        await expect(writeRecord({
          granteeDid    : delegateProhibited.uri,
          messageParams : metadataUpdateParams(woEdit, {
            parentContextId   : notebookId,
            permissionGrantId : delegateProhibitedWriteGrant.recordId,
            published         : true,
          }),
        })).rejects.toThrow('prohibits publishing');

        await expect(writeRecord({
          granteeDid    : stranger.uri,
          messageParams : metadataUpdateParams(woEdit, { parentContextId: notebookId, permissionGrantId: 'missing-grant', published: true }),
        })).rejects.toThrow('Unable to resolve delegated permission grant');

        const writeCalls = processSpy.getCalls().filter(
          (call): boolean => (call.args[1] as { descriptor?: { method?: string } })?.descriptor?.method === DwnMethodName.Write,
        );
        expect(writeCalls).toHaveLength(0);
      } finally {
        processSpy.restore();
      }

      // Remote-only AgentDwnApi (no local DWN): resolves parent bundle via authorized RecordsRead fallback.
      const remoteDwnApi = new AgentDwnApi({ agent: harness.agent });
      try {
        await writeOk({
          author        : editor.uri,
          data          : textEncoder.encode('remote-editor-delta'),
          dwnApi        : remoteDwnApi,
          remote        : true,
          messageParams : { modulePath: 'notebook/page/delta', moduleRole: 'notebook/editor', parentContextId: delPage.contextId! },
        });
        await writeOk({
          granteeDid    : delegateRw.uri,
          data          : textEncoder.encode('remote-delegate-delta'),
          dwnApi        : remoteDwnApi,
          remote        : true,
          messageParams : { delegatedGrant: delegateRwWriteGrant, modulePath: 'notebook/page/delta', parentContextId: delPage.contextId! },
        });
        await expect(writeRecord({
          granteeDid    : delegateWriteOnly.uri,
          data          : textEncoder.encode('wo-remote-delta'),
          dwnApi        : remoteDwnApi,
          remote        : true,
          messageParams : { delegatedGrant: delegateWoWriteGrant, modulePath: 'notebook/page/delta', parentContextId: delPage.contextId! },
        })).rejects.toThrow('Unable to obtain authenticated');

        await expect(writeRecord({
          data          : textEncoder.encode('missing-parent'),
          dwnApi        : remoteDwnApi,
          remote        : true,
          messageParams : { modulePath: 'notebook/page/delta', parentContextId: `${notebookId}/nonexistent-page-id` },
        })).rejects.toThrow('Unable to obtain authenticated');
      } finally {
        await remoteDwnApi.close();
      }
    });

    it('creates a publishable page with page-scoped roles for both owner and delegate under one context', async () => {
      const pageRoleModule: ModuleDefinition = {
        module    : 'https://example.com/modules/notesd-page-roles',
        published : true,
        types     : {
          notebook : { dataFormats: ['application/json'], encryptionRequired: true, schema: 'https://example.com/schemas/notebook' },
          page     : { dataFormats: ['application/json'], encryptionRequired: true, schema: 'https://example.com/schemas/page' },
          viewer   : { dataFormats: ['application/json'], schema: 'https://example.com/schemas/viewer' },
          delta    : { dataFormats: ['application/octet-stream'], encryptionRequired: true },
        },
        structure: {
          notebook: {
            page: {
              $publishable    : true,
              $publicAudience : ['delta'],
              $actions        : [{ role: 'notebook/page/viewer', can: ['read'] }],
              viewer          : { $role: true },
              delta           : { $immutable: true },
            },
          },
        },
      };

      const cfgRes = await harness.agent.dwn.processRequest({
        author        : owner.uri,
        target        : owner.uri,
        messageType   : DwnInterface.ModulesConfigure,
        messageParams : { definition: pageRoleModule },
      });
      expect(cfgRes.reply.status.code).toBe(202);

      await createDelegateGrant({
        granteeDid       : delegateRw.uri,
        scope            : { interface: DwnInterfaceName.Records, method: DwnMethodName.Read, module: pageRoleModule.module },
        deliverGrantKey  : true,
        moduleDefinition : cfgRes.message.descriptor.definition,
      });
      const pageRoleWriteGrant = await createDelegateGrant({
        granteeDid : delegateRw.uri,
        scope      : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: pageRoleModule.module },
      });

      const nb = await writeOk({ data: { title: 'Scoped Roles' }, messageParams: { module: pageRoleModule.module, modulePath: 'notebook' } });

      const pages: RecordsWriteMessage[] = [];
      for (const actor of [
        { label: 'owner', granteeDid: undefined, delegatedGrant: undefined },
        { label: 'delegate', granteeDid: delegateRw.uri, delegatedGrant: pageRoleWriteGrant },
      ]) {
        const created = await writeOk({
          granteeDid    : actor.granteeDid,
          data          : { title: `${actor.label}-page-v1` },
          messageParams : {
            delegatedGrant  : actor.delegatedGrant,
            module          : pageRoleModule.module,
            modulePath      : 'notebook/page',
            parentContextId : nb.recordId,
          },
        });
        const pageContextId = created.contextId!;
        expect(pageContextId).toBe(`${nb.recordId}/${created.recordId}`);

        const roleWrap = created.encryption?.keyEncryption.find((e): boolean => e.derivationScheme === ROLE_AUDIENCE_DERIVATION_SCHEME);
        const publicWrap = created.encryption?.keyEncryption.find((e): boolean => e.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME);
        expect(roleWrap?.derivationScheme === ROLE_AUDIENCE_DERIVATION_SCHEME && roleWrap.rolePath).toBe('notebook/page/viewer');
        expect(publicWrap?.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME && publicWrap.rootContextId).toBe(pageContextId);
        expect(
          publicWrap?.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME && publicWrap.keyId,
        ).toBe(created.encryption?.publicAudience?.keyId);

        const provisioned = await EncryptionControl.resolveCurrentAudienceRecord({
          contextId    : pageContextId,
          messageStore : harness.agent.dwn.node.storage.messageStore,
          module       : pageRoleModule.module,
          rolePath     : 'notebook/page/viewer',
          tenant       : owner.uri,
        });
        expect(provisioned?.descriptor.tags?.keyId).toBe(roleWrap?.keyId);
        pages.push(created);
      }

      // Publish -> withdraw -> republish the delegated dual-wrap page without changing publicAudience.
      const delCreated = pages[1];
      const shared = { delegatedGrant: pageRoleWriteGrant, parentContextId: nb.recordId };
      const pub = await writeOk({ granteeDid: delegateRw.uri, messageParams: metadataUpdateParams(delCreated, { ...shared, published: true }) });
      const raw = await readRawEntry(owner.uri, delCreated.recordId);
      expect(await decryptPublicText(pub, raw.ciphertext)).toBe(JSON.stringify({ title: 'delegate-page-v1' }));

      const wd = await writeOk({ granteeDid: delegateRw.uri, messageParams: metadataUpdateParams(pub, { ...shared, published: false }) });
      expect(wd.encryption?.disclosedAudienceKey).toBeUndefined();
      expect(wd.encryption?.publicAudience).toEqual(delCreated.encryption?.publicAudience);

      const repub = await writeOk({ granteeDid: delegateRw.uri, messageParams: metadataUpdateParams(wd, { ...shared, published: true }) });
      expect(repub.encryption?.publicAudience).toEqual(delCreated.encryption?.publicAudience);
      expect(repub.encryption?.disclosedAudienceKey).toBe(pub.encryption?.disclosedAudienceKey);
    });
  });

  describe('security verification & negative checks', () => {
    it('enforces disclosedAudienceKey on anonymous remote responses', async () => {
      const pubMsg = await writeOk({ data: 'anon-public', messageParams: { modulePath: 'standalonePublic', published: true } });
      const privMsg = await writeOk({ data: 'anon-private', messageParams: { modulePath: 'standalonePublic' } });
      const { ciphertext: pubCipher } = await readRawEntry(owner.uri, pubMsg.recordId);
      const { ciphertext: privCipher } = await readRawEntry(owner.uri, privMsg.recordId);

      const anonQuery = await RecordsQuery.create({ filter: { module: notesdModuleDefinition.module } });
      const validQueryReply: RecordsQueryReply = {
        status  : { code: 200, detail: 'OK' },
        entries : [{ ...pubMsg, encodedData: Encoder.bytesToBase64Url(pubCipher) }],
      };
      await expect(verifyRemoteDwnResponse({
        didResolver: harness.agent.did, message: anonQuery.message, reply: validQueryReply, targetDid: owner.uri,
      })).resolves.toBeUndefined();

      // Unpublished encrypted record returned on anonymous RecordsRead (where publishedOnly is false) is rejected.
      const anonReadPriv = await RecordsRead.create({ filter: { recordId: privMsg.recordId } });
      const badReadReply: RecordsReadReply = {
        status : { code: 200, detail: 'OK' },
        entry  : { recordsWrite: privMsg, data: DataStream.fromBytes(privCipher) },
      };
      await expect(verifyRemoteDwnResponse({
        didResolver: harness.agent.did, message: anonReadPriv.message, reply: badReadReply, targetDid: owner.uri,
      })).rejects.toThrow('without a valid disclosedAudienceKey');
    });

    it('rejects unauthenticated, forged, out-of-scope, expired, and tampered-grant publicAudience roots and bad seals', async () => {
      const [tenantDid, delegateDid, attackerDid] = await Promise.all([DidJwk.create(), DidJwk.create(), DidJwk.create()]);
      const [tenantSigner, delegateSigner, attackerSigner] = await Promise.all([
        signerForDid(tenantDid), signerForDid(delegateDid), signerForDid(attackerDid),
      ]);
      const didResolver = new UniversalResolver({ didResolvers: [DidJwk] });
      const rootPubKey = await X25519.getPublicKey({ key: await X25519.generateKey() }) as PublicKeyJwk;
      const { bundle } = await createPublicAudienceBundle({
        module           : notesdModuleDefinition.module,
        rootContextId    : validContextCid,
        rootPath         : 'standalonePublic',
        sealingPublicKey : rootPubKey,
      });
      const encInput = {
        initializationVector : crypto.getRandomValues(new Uint8Array(16)),
        key                  : crypto.getRandomValues(new Uint8Array(32)),
        keyEncryptionInputs  : [{
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          derivationScheme : PUBLIC_AUDIENCE_DERIVATION_SCHEME,
          keyId            : bundle.keyId,
          module           : notesdModuleDefinition.module,
          publicKey        : bundle.publicKeyJwk,
          rootContextId    : validContextCid,
          rootPath         : 'standalonePublic',
        }],
        publicAudience: bundle,
      };

      const makeRoot = async (opts: {
        signer?: MessageSigner;
        delegatedGrant?: DataEncodedRecordsWriteMessage;
        includeBundle?: boolean;
        published?: boolean;
        ownerSign?: boolean;
      } = {}): Promise<RecordsWriteMessage> => {
        const write = await RecordsWrite.create({
          data           : textEncoder.encode('root'),
          dataFormat     : 'text/plain',
          delegatedGrant : opts.delegatedGrant,
          module         : notesdModuleDefinition.module,
          modulePath     : 'standalonePublic',
          published      : opts.published,
          signer         : opts.signer ?? tenantSigner,
          ...(opts.includeBundle === false ? {} : { encryptionInput: encInput }),
        });
        if (opts.ownerSign) {
          await write.signAsOwner(tenantSigner);
        }
        return write.message;
      };

      const makeGrant = async (overrides: {
        module?: string;
        modulePath?: string;
        scope?: DwnPermissionScope;
        dateExpires?: string;
        conditions?: DwnPermissionConditions;
      } = {}): Promise<DataEncodedRecordsWriteMessage> => {
        const bytes = Encoder.objectToBytes({
          dateExpires : overrides.dateExpires ?? Time.createOffsetTimestamp({ seconds: 3600 }),
          delegated   : true,
          scope       : overrides.scope ?? {
            interface : DwnInterfaceName.Records,
            method    : DwnMethodName.Write,
            module    : notesdModuleDefinition.module,
          },
          ...(overrides.conditions ? { conditions: overrides.conditions } : {}),
        });
        const gw = await RecordsWrite.create({
          data       : bytes,
          dataFormat : 'application/json',
          module     : overrides.module ?? PermissionsModule.uri,
          modulePath : overrides.modulePath ?? PermissionsModule.grantPath,
          recipient  : delegateDid.uri,
          signer     : tenantSigner,
        });
        return { ...gw.message, encodedData: Encoder.bytesToBase64Url(bytes) };
      };

      const verifyRoot = (message: RecordsWriteMessage, expectedRootPath = 'standalonePublic'): Promise<unknown> =>
        verifyAuthenticatedPublicAudienceRootRecord({
          didResolver,
          expectedContextId : message.contextId!,
          expectedModule    : notesdModuleDefinition.module,
          expectedRecordId  : message.recordId,
          expectedRootPath,
          message,
          tenantDid         : tenantDid.uri,
        });

      await expect(verifyRoot(await makeRoot({ signer: attackerSigner, ownerSign: true }))).rejects.toThrow('expected tenant');
      await expect(verifyRoot(await makeRoot(), 'notebook/page')).rejects.toThrow('does not match expected');
      await expect(verifyRoot(await makeRoot({ includeBundle: false }))).rejects.toThrow('missing encryption.publicAudience');

      const validGrant = await makeGrant();
      const nonInitialGrantWrite = await RecordsWrite.createFrom({
        messageTimestamp    : Time.createOffsetTimestamp({ seconds: 1 }),
        recordsWriteMessage : validGrant,
        signer              : tenantSigner,
      });
      const badGrantCases: Array<[DataEncodedRecordsWriteMessage, boolean | undefined, string]> = [
        [await makeGrant({ module: 'https://example.com/ordinary-app', modulePath: 'comment' }), undefined, DwnErrorCode.PermissionGrantParseInvalidModule],
        [{ ...nonInitialGrantWrite.message, encodedData: validGrant.encodedData }, undefined, DwnErrorCode.AuthenticateDelegatedGrantNotInitialWrite],
        [{
          ...validGrant,
          encodedData: Encoder.bytesToBase64Url(Encoder.objectToBytes({
            dateExpires : Time.createOffsetTimestamp({ seconds: 7200 }),
            delegated   : true,
            scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: notesdModuleDefinition.module },
          })),
        }, undefined, DwnErrorCode.RecordsWriteDataCidMismatch],
        [await makeGrant({
          scope: { interface: DwnInterfaceName.Records, method: DwnMethodName.Read, module: notesdModuleDefinition.module },
        }), undefined, 'invalid or out-of-scope'],
        [await makeGrant({ dateExpires: '2020-01-01T00:00:00.000000Z' }), undefined, 'was not active'],
        [await makeGrant({ conditions: { publication: PermissionConditionPublication.Required } }), false, 'publication condition'],
      ];
      for (const [delegatedGrant, published, expectedError] of badGrantCases) {
        await expect(verifyRoot(await makeRoot({ signer: delegateSigner, delegatedGrant, published }))).rejects.toThrow(expectedError);
      }

      // unsealPublicAudiencePrivateKey rejects non-tenant author and mismatched sealed private key.
      await expect(unsealPublicAudiencePrivateKey({
        agent          : harness.agent,
        authorDid      : editor.uri,
        module         : notesdModuleDefinition.module,
        publicAudience : bundle,
        rootContextId  : validContextCid,
        rootPath       : 'standalonePublic',
        targetDid      : owner.uri,
      })).rejects.toThrow('non-tenant author');

      const ownerPathKey = (configuredDefinition.structure.standalonePublic.$keyAgreement as { publicKeyJwk: PublicKeyJwk }).publicKeyJwk;
      const wrongSealed = await Encryption.wrapSeal({
        privateKeyBytes : crypto.getRandomValues(new Uint8Array(32)),
        keyInput        : {
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          audienceKeyId    : bundle.keyId,
          derivationScheme : PUBLIC_AUDIENCE_SEAL_DERIVATION_SCHEME,
          keyId            : await Encryption.getKeyId(ownerPathKey),
          module           : notesdModuleDefinition.module,
          publicKey        : ownerPathKey,
          rootContextId    : 'ctx-bad-seal',
          rootPath         : 'standalonePublic',
        },
      });
      await expect(unsealPublicAudiencePrivateKey({
        agent          : harness.agent,
        authorDid      : owner.uri,
        module         : notesdModuleDefinition.module,
        publicAudience : { ...bundle, sealedPrivateKey: wrongSealed },
        rootContextId  : 'ctx-bad-seal',
        rootPath       : 'standalonePublic',
        targetDid      : owner.uri,
      })).rejects.toThrow('does not match publicAudience keyId');
    });
  });
});
