import type { Persona } from '../utils/test-data-generator.js';
import type {
  ContextKeyBundle,
  DisclosedContextKey,
  EncryptionInput,
  ModuleDefinition,
  RecordsFilter,
  RecordsQueryReply,
  RecordsReadReply,
  RecordsWriteMessage,
  X25519KeyEncryptionInput,
} from '../../src/index.js';
import type { PrivateKeyJwk, PublicKeyJwk } from '../../src/types/jose-types.js';

import { X25519 } from '@enbox/crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { DidKey, UniversalResolver } from '@enbox/dids';

import { ModuleAction } from '../../src/types/modules-types.js';
import { RecordingValidationStateReader } from '../../src/core/recording-validation-state-reader.js';
import { StoreValidationStateReader } from '../../src/core/validation-state-reader.js';
import { TestDataGenerator } from '../utils/test-data-generator.js';
import { TestEventLog } from '../test-event-stream.js';
import { TestStores } from '../test-stores.js';
import {
  ContentEncryptionAlgorithm,
  CONTEXT_DERIVATION_SCHEME,
  CONTEXT_SEAL_DERIVATION_SCHEME,
  DataStream,
  DateSort,
  Dwn,
  DwnMethodName,
  Encoder,
  Encryption,
  getRuleSetAtPath,
  Jws,
  KeyAgreementAlgorithm,
  KeyDerivationScheme,
  queryModuleConfigure,
  Records,
  RecordsCount,
  RecordsDelete,
  RecordsQuery,
  RecordsRead,
  RecordsWrite,
  ROLE_AUDIENCE_DERIVATION_SCHEME,
} from '../../src/index.js';
import {
  createAudienceControlWrite,
  installEncryptedModule,
  processControlWrite,
} from '../utils/encryption-control-test-utils.js';

type ContextKeyPair = {
  keyId: string;
  publicKeyJwk: PublicKeyJwk;
  privateKeyJwk: PrivateKeyJwk;
  privateKeyBytes: Uint8Array;
};

type BuiltWrite = {
  message: RecordsWriteMessage;
  dataStream: ReadableStream<Uint8Array>;
  ciphertext: Uint8Array;
};

async function generateContextKeyPair(): Promise<ContextKeyPair> {
  const generated = await X25519.generateKey();
  const publicKeyJwk: PublicKeyJwk = { kty: 'OKP', crv: 'X25519', x: generated.x! };
  const privateKeyJwk: PrivateKeyJwk = { kty: 'OKP', crv: 'X25519', x: generated.x!, d: generated.d! };
  return {
    keyId           : await Encryption.getKeyId(publicKeyJwk),
    publicKeyJwk,
    privateKeyJwk,
    privateKeyBytes : await X25519.privateKeyToBytes({ privateKey: privateKeyJwk }),
  };
}

async function buildEncryptedWrite(input: {
  author: Persona;
  definition: ModuleDefinition;
  modulePath: string;
  plaintext?: string;
  parentContextId?: string;
  recipient?: string;
  published?: boolean;
  ts?: string;
  contextKey?: ContextKeyPair;
  ancestorWrap?: { contextPath: string; contextId: string; contextKey: ContextKeyPair };
  roleAudience?: { rolePath: string; audienceKeyId: string; publicKey: PublicKeyJwk };
}): Promise<BuiltWrite> {
  const cek = TestDataGenerator.randomBytes(32);
  const iv = TestDataGenerator.randomBytes(16);
  const ciphertext = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, cek, iv, Encoder.stringToBytes(input.plaintext ?? 'payload'));
  const pathKey = getRuleSetAtPath(input.modulePath, input.definition.structure)!.$keyAgreement!.publicKeyJwk;
  const pathKeyId = await Encryption.getKeyId(pathKey);

  const baseKeyInputs: X25519KeyEncryptionInput[] = [{
    algorithm: KeyAgreementAlgorithm.X25519HkdfSha256A256Kw, derivationScheme: KeyDerivationScheme.ModulePath, keyId: pathKeyId, publicKey: pathKey,
  }];
  if (input.roleAudience !== undefined) {
    baseKeyInputs.push({
      algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
      derivationScheme : ROLE_AUDIENCE_DERIVATION_SCHEME,
      module           : input.definition.module,
      rolePath         : input.roleAudience.rolePath,
      keyId            : input.roleAudience.audienceKeyId,
      publicKey        : input.roleAudience.publicKey,
    });
  }
  if (input.ancestorWrap !== undefined) {
    baseKeyInputs.push({
      algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
      derivationScheme : CONTEXT_DERIVATION_SCHEME,
      module           : input.definition.module,
      contextPath      : input.ancestorWrap.contextPath,
      contextId        : input.ancestorWrap.contextId,
      keyId            : input.ancestorWrap.contextKey.keyId,
      publicKey        : input.ancestorWrap.contextKey.publicKeyJwk,
    });
  }

  const createOpts = {
    signer           : Jws.createSigner(input.author),
    data             : ciphertext,
    dataFormat       : 'text/plain',
    module           : input.definition.module,
    modulePath       : input.modulePath,
    parentContextId  : input.parentContextId,
    recipient        : input.recipient,
    published        : input.published,
    dateCreated      : input.ts,
    messageTimestamp : input.ts,
    datePublished    : input.published === true ? input.ts : undefined,
  };

  // First pass computes the deterministic recordId; second pass binds contextId-dependent wrap/seal.
  const firstPass = await RecordsWrite.create(createOpts);
  const selfContextId = input.parentContextId ? `${input.parentContextId}/${firstPass.message.recordId}` : firstPass.message.recordId;
  const keyEncryptionInputs = [...baseKeyInputs];
  let contextKeyBundle: ContextKeyBundle | undefined;
  let publicKeys: DisclosedContextKey[] | undefined;

  if (input.contextKey !== undefined) {
    const sealedPrivateKey = await Encryption.wrapContextSeal({
      privateKeyBytes : input.contextKey.privateKeyBytes,
      keyInput        : {
        algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
        derivationScheme : CONTEXT_SEAL_DERIVATION_SCHEME,
        keyId            : pathKeyId,
        publicKey        : pathKey,
        module           : input.definition.module,
        contextPath      : input.modulePath,
        contextId        : selfContextId,
        contextKeyId     : input.contextKey.keyId,
      },
    });
    contextKeyBundle = { keyId: input.contextKey.keyId, publicKeyJwk: input.contextKey.publicKeyJwk, sealedPrivateKey };
    keyEncryptionInputs.push({
      algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
      derivationScheme : CONTEXT_DERIVATION_SCHEME,
      module           : input.definition.module,
      contextPath      : input.modulePath,
      contextId        : selfContextId,
      keyId            : input.contextKey.keyId,
      publicKey        : input.contextKey.publicKeyJwk,
    });
    if (input.published === true) {
      publicKeys = [{ keyId: input.contextKey.keyId, privateKeyJwk: input.contextKey.privateKeyJwk }];
    }
  }

  const encryptionInput: EncryptionInput = {
    algorithm: ContentEncryptionAlgorithm.A256CTR, initializationVector: iv, key: cek, keyEncryptionInputs, contextKey: contextKeyBundle, publicKeys,
  };
  const signed = await RecordsWrite.create({
    ...createOpts,
    dateCreated      : firstPass.message.descriptor.dateCreated,
    messageTimestamp : firstPass.message.descriptor.messageTimestamp,
    datePublished    : firstPass.message.descriptor.datePublished,
    encryptionInput,
  });
  return { message: signed.message, dataStream: DataStream.fromBytes(ciphertext), ciphertext };
}

async function createPublishToggleUpdate(
  sourceMessage: RecordsWriteMessage,
  signer: Persona,
  published: boolean,
  contextKey: ContextKeyPair,
  messageTimestamp: string,
): Promise<RecordsWriteMessage> {
  const { publicKeys: _dropped, ...baseEncryption } = sourceMessage.encryption!;
  const encryption = published
    ? { ...baseEncryption, publicKeys: [{ keyId: contextKey.keyId, privateKeyJwk: contextKey.privateKeyJwk }] }
    : baseEncryption;

  const updated = await RecordsWrite.createFrom({
    recordsWriteMessage : sourceMessage,
    published,
    datePublished       : published ? messageTimestamp : undefined,
    messageTimestamp,
    encryption,
    signer              : Jws.createSigner(signer),
  });
  return updated.message;
}

function buildNotebookDefinition(options?: { moduleUri?: string; published?: boolean; includeViewerRole?: boolean }): ModuleDefinition {
  const includeRole = options?.includeViewerRole === true;
  return {
    module    : options?.moduleUri ?? 'https://example.com/modules/notebook-vis',
    published : options?.published ?? true,
    types     : {
      ...(includeRole ? { viewer: { dataFormats: ['application/json'] } } : {}),
      page        : { dataFormats: ['text/plain'], encryptionRequired: true },
      delta       : { dataFormats: ['text/plain'], encryptionRequired: true },
      attachment  : { dataFormats: ['text/plain'], encryptionRequired: true },
      privateNote : { dataFormats: ['text/plain'], encryptionRequired: true },
    },
    structure: {
      page: {
        $publishable : true,
        ...(includeRole ? { viewer: { $role: true } } : {}),
        delta        : { $publishable: 'inherit' },
        attachment   : {
          $publishable: 'inherit',
          ...(includeRole ? { $actions: [{ role: 'page/viewer', can: [ModuleAction.Read] }] } : {}),
        },
        privateNote: {},
      },
    },
  };
}

function buildMediaLibraryDefinition(): ModuleDefinition {
  return {
    module    : 'https://example.com/modules/media-vis',
    published : true,
    types     : {
      series     : { dataFormats: ['text/plain'], encryptionRequired: true },
      episode    : { dataFormats: ['text/plain'], encryptionRequired: true },
      annotation : { dataFormats: ['text/plain'], encryptionRequired: true },
      workspace  : { dataFormats: ['text/plain'], encryptionRequired: true },
      folder     : { dataFormats: ['text/plain'], encryptionRequired: true },
      file       : { dataFormats: ['text/plain'], encryptionRequired: true },
    },
    structure: {
      series    : { $publishable: true, episode: { $publishable: 'inherit', annotation: { $publishable: 'inherit' } } },
      workspace : { folder: { $publishable: true, file: { $publishable: 'inherit' } } },
    },
  };
}

export function testSelectivePublishVisibility(): void {
  describe('Selective publication subtree visibility (read, query, count)', () => {
    let dwn: Dwn;
    let alice: Persona;
    let bob: Persona;
    let carol: Persona;
    let dave: Persona;

    beforeAll(async () => {
      dwn = await Dwn.create({
        ...TestStores.get(),
        eventLog    : TestEventLog.get(),
        didResolver : new UniversalResolver({ didResolvers: [DidKey] }),
      });
    });

    beforeEach(async () => {
      const stores = TestStores.get();
      await stores.messageStore.clear();
      await stores.dataStore.clear();
      await stores.resumableTaskStore.clear();
      alice = await TestDataGenerator.generateDidKeyPersona();
      bob = await TestDataGenerator.generateDidKeyPersona();
      carol = await TestDataGenerator.generateDidKeyPersona();
      dave = await TestDataGenerator.generateDidKeyPersona();
    });

    afterAll(async () => {
      await dwn.close();
    });

    async function write(built: BuiltWrite): Promise<void> {
      const reply = await dwn.processMessage(alice.did, built.message, { dataStream: built.dataStream });
      expect(reply.status.code, reply.status.detail).toBe(202);
    }

    async function togglePublish(
      source: RecordsWriteMessage,
      ciphertext: Uint8Array,
      published: boolean,
      ck: ContextKeyPair,
      ts: string,
    ): Promise<RecordsWriteMessage> {
      const msg = await createPublishToggleUpdate(source, alice, published, ck, ts);
      const reply = await dwn.processMessage(alice.did, msg, { dataStream: DataStream.fromBytes(ciphertext) });
      expect(reply.status.code, reply.status.detail).toBe(202);
      return msg;
    }

    async function delRecord(recordId: string, ts: string, prune?: boolean): Promise<void> {
      const del = await RecordsDelete.create({ recordId, messageTimestamp: ts, prune, signer: Jws.createSigner(alice) });
      expect((await dwn.processMessage(alice.did, del.message)).status.code).toBe(202);
    }

    async function readRec(
      filter: RecordsFilter,
      options?: { signer?: Persona; moduleRole?: string; includeReplicationSupport?: boolean; dateSort?: DateSort },
    ): Promise<RecordsReadReply> {
      const readMsg = await RecordsRead.create({
        filter,
        ...(options?.signer === undefined ? {} : { signer: Jws.createSigner(options.signer) }),
        ...(options?.moduleRole === undefined ? {} : { moduleRole: options.moduleRole }),
        ...(options?.includeReplicationSupport === undefined ? {} : { includeReplicationSupport: options.includeReplicationSupport }),
        ...(options?.dateSort === undefined ? {} : { dateSort: options.dateSort }),
      });
      return dwn.processMessage(alice.did, readMsg.message);
    }

    async function queryRecs(
      filter: RecordsFilter,
      options?: { signer?: Persona; moduleRole?: string; dateSort?: DateSort; pagination?: { limit?: number; cursor?: any } },
    ): Promise<RecordsQueryReply> {
      const queryMsg = await RecordsQuery.create({
        filter,
        ...(options?.signer === undefined ? {} : { signer: Jws.createSigner(options.signer) }),
        ...(options?.moduleRole === undefined ? {} : { moduleRole: options.moduleRole }),
        ...(options?.dateSort === undefined ? {} : { dateSort: options.dateSort }),
        ...(options?.pagination === undefined ? {} : { pagination: options.pagination }),
      });
      return dwn.processMessage(alice.did, queryMsg.message);
    }

    async function countRecs(filter: RecordsFilter, signer?: Persona): Promise<number> {
      const countMsg = await RecordsCount.create({ filter, ...(signer === undefined ? {} : { signer: Jws.createSigner(signer) }) });
      const reply = await dwn.processMessage(alice.did, countMsg.message);
      expect(reply.status.code, reply.status.detail).toBe(200);
      return reply.count!;
    }

    it('tracks latest record state via ValidationStateReader and reads unpublished module definitions via queryModuleConfigure', async () => {
      const privateDef = await installEncryptedModule(dwn, alice, buildNotebookDefinition({
        moduleUri: 'https://example.com/modules/private-nb', published: false,
      }));
      const configured = await queryModuleConfigure(dwn.storage.messageStore, alice.did, privateDef.module);
      expect(configured?.descriptor.definition.module).toBe(privateDef.module);
      expect(configured?.descriptor.definition.published).toBe(false);

      const reader = new RecordingValidationStateReader(new StoreValidationStateReader({
        messageStore: dwn.storage.messageStore, dataStore: dwn.storage.dataStore,
      }));
      expect(await reader.fetchLatestRecordState(alice.did, 'missing-record-id')).toBeUndefined();

      const ck = await generateContextKeyPair();
      const page = await buildEncryptedWrite({
        author: alice, definition: privateDef, modulePath: 'page', contextKey: ck, published: false, ts: '2025-05-01T00:00:00.000000Z',
      });
      await write(page);
      expect((await reader.fetchLatestRecordState(alice.did, page.message.recordId) as RecordsWriteMessage).descriptor.published).toBe(false);

      await togglePublish(page.message, page.ciphertext, true, ck, '2025-05-01T00:01:00.000000Z');
      expect((await reader.fetchLatestRecordState(alice.did, page.message.recordId) as RecordsWriteMessage).descriptor.published).toBe(true);

      await delRecord(page.message.recordId, '2025-05-01T00:02:00.000000Z');
      expect((await reader.fetchLatestRecordState(alice.did, page.message.recordId))?.descriptor.method).toBe(DwnMethodName.Delete);
      expect(reader.reads.filter((r): boolean => r.method === 'fetchLatestRecordState')).toHaveLength(4);
    });

    it('enforces notebook publish/withdraw/republish, decoupled publishedAncestors, broad reads, and replication support', async () => {
      const def = await installEncryptedModule(dwn, alice, buildNotebookDefinition({ includeViewerRole: true }));
      const viewerRuleSet = getRuleSetAtPath('page/viewer', def.structure)!;

      // Private page + attachment (older created date to verify broad RecordsRead skips private siblings).
      const privCk = await generateContextKeyPair();
      const privPage = await buildEncryptedWrite({
        author: alice, definition: def, modulePath: 'page', contextKey: privCk, published: false, ts: '2025-05-02T00:00:00.000000Z',
      });
      await write(privPage);
      const privAudienceControl = await createAudienceControlWrite({
        author: alice, module: def.module, rolePath: 'page/viewer', contextId: privPage.message.contextId, roleRuleSet: viewerRuleSet,
      });
      await processControlWrite(dwn, alice.did, privAudienceControl);
      const privAtt = await buildEncryptedWrite({
        author          : alice, definition      : def, modulePath      : 'page/attachment', parentContextId : privPage.message.contextId,
        plaintext       : 'secret', ts              : '2025-05-02T00:00:01.000000Z',
        ancestorWrap    : { contextPath: 'page', contextId: privPage.message.contextId, contextKey: privCk },
        roleAudience    : { rolePath: 'page/viewer', audienceKeyId: privAudienceControl.keyId, publicKey: alice.encryptionKeyPair.publicJwk },
      });
      await write(privAtt);

      // Target page (starts private) with context-scoped `page/viewer` role for Bob, delta, attachment (recipient Carol), and omitted privateNote.
      const ck = await generateContextKeyPair();
      const page = await buildEncryptedWrite({
        author     : alice, definition : def, modulePath : 'page', plaintext  : 'hello notebook', contextKey : ck, published  : false,
        ts         : '2025-05-02T00:01:00.000000Z',
      });
      await write(page);

      const audienceControl = await createAudienceControlWrite({
        author: alice, module: def.module, rolePath: 'page/viewer', contextId: page.message.contextId, roleRuleSet: viewerRuleSet,
      });
      await processControlWrite(dwn, alice.did, audienceControl);
      const viewerRole = await RecordsWrite.create({
        signer          : Jws.createSigner(alice), recipient       : bob.did, parentContextId : page.message.contextId,
        data            : Encoder.stringToBytes('{}'), dataFormat      : 'application/json', module          : def.module, modulePath      : 'page/viewer',
      });
      expect((await dwn.processMessage(alice.did, viewerRole.message, { dataStream: DataStream.fromBytes(Encoder.stringToBytes('{}')) })).status.code)
        .toBe(202);

      const delta = await buildEncryptedWrite({
        author          : alice, definition      : def, modulePath      : 'page/delta', parentContextId : page.message.contextId,
        plaintext       : 'delta-1', ts              : '2025-05-02T00:01:01.000000Z',
        ancestorWrap    : { contextPath: 'page', contextId: page.message.contextId, contextKey: ck },
      });
      await write(delta);

      const att = await buildEncryptedWrite({
        author          : alice, definition      : def, modulePath      : 'page/attachment', parentContextId : page.message.contextId,
        recipient       : carol.did, plaintext       : 'attachment payload', ts              : '2025-05-02T00:01:02.000000Z',
        ancestorWrap    : { contextPath: 'page', contextId: page.message.contextId, contextKey: ck },
        roleAudience    : { rolePath: 'page/viewer', audienceKeyId: audienceControl.keyId, publicKey: alice.encryptionKeyPair.publicJwk },
      });
      await write(att);

      const note = await buildEncryptedWrite({
        author          : alice, definition      : def, modulePath      : 'page/privateNote', parentContextId : page.message.contextId,
        plaintext       : 'always private', ts              : '2025-05-02T00:01:03.000000Z',
      });
      await write(note);

      const attFilter: RecordsFilter = { module: def.module, modulePath: 'page/attachment', parentId: page.message.recordId };

      // Before publish: anonymous & signed-in non-owner (Dave) are denied.
      for (const signer of [undefined, dave]) {
        expect((await readRec({ recordId: att.message.recordId }, { signer })).status.code).toBe(401);
        expect((await queryRecs(attFilter, { signer })).entries).toEqual([]);
        expect(await countRecs(attFilter, signer)).toBe(0);
      }

      // Publish page -> unlocks page, delta, and attachment (NOT privateNote).
      const pubPage = await togglePublish(page.message, page.ciphertext, true, ck, '2025-05-02T00:02:00.000000Z');

      for (const signer of [undefined, dave]) {
        const pageRead = await readRec({ recordId: page.message.recordId }, { signer });
        expect(pageRead.status.code).toBe(200);
        expect(pageRead.publishedAncestors).toBeUndefined();
        expect(Encoder.bytesToString(await DataStream.toBytes(await Records.decryptPublic(pageRead.entry!.recordsWrite!, pageRead.entry!.data!))))
          .toBe('hello notebook');

        const attRead = await readRec({ recordId: att.message.recordId }, { signer });
        expect(attRead.status.code).toBe(200);
        expect(attRead.publishedAncestors?.map((a): string => a.recordId)).toEqual([page.message.recordId]);
        expect((attRead.publishedAncestors![0] as any).encodedData).toBeUndefined();
        expect(Encoder.bytesToString(
          await DataStream.toBytes(await Records.decryptPublic(attRead.entry!.recordsWrite!, attRead.entry!.data!, attRead.publishedAncestors)),
        )).toBe('attachment payload');

        const deltaQ = await queryRecs({ module: def.module, modulePath: 'page/delta', contextId: page.message.contextId }, { signer });
        expect(deltaQ.entries?.map((e): string => e.recordId)).toEqual([delta.message.recordId]);
        expect(deltaQ.publishedAncestors?.map((a): string => a.recordId)).toEqual([page.message.recordId]);
        expect(await countRecs(attFilter, signer)).toBe(1);

        // Omitted sibling stays private.
        expect((await readRec({ recordId: note.message.recordId }, { signer })).status.code).toBe(401);
        expect((await queryRecs({ module: def.module, modulePath: 'page/privateNote', parentId: page.message.recordId }, { signer })).entries)
          .toEqual([]);
      }

      // Decoupled publishedAncestors across owner (Alice), context-role holder (Bob + replication support), and recipient (Carol).
      for (const opts of [
        { signer: alice },
        { signer: bob, moduleRole: 'page/viewer', includeReplicationSupport: true },
        { signer: carol },
      ]) {
        const reply = await readRec({ recordId: att.message.recordId }, opts);
        expect(reply.status.code, reply.status.detail).toBe(200);
        expect(reply.publishedAncestors?.map((a): string => a.recordId)).toEqual([page.message.recordId]);
        if (opts.includeReplicationSupport) {
          expect(reply.roleRecordId).toBe(viewerRole.message.recordId);
          expect(reply.support).toBeDefined();
        }
      }

      // includeReplicationSupport still requires a valid resolved role (does not bypass via inherited public access).
      expect((await readRec({ recordId: att.message.recordId }, {
        signer: dave, moduleRole: 'page/viewer', includeReplicationSupport: true,
      })).status.code).toBe(401);

      // Broad RecordsRead skips private `privAtt` and returns published `att`.
      const broad = await readRec({ module: def.module, modulePath: 'page/attachment' }, { dateSort: DateSort.CreatedAscending });
      expect(broad.status.code).toBe(200);
      expect(broad.entry?.recordsWrite?.recordId).toBe(att.message.recordId);
      expect(broad.publishedAncestors?.map((a): string => a.recordId)).toEqual([page.message.recordId]);

      // Withdraw page -> immediately denied; owner gets no publishedAncestors.
      const withdrawPage = await togglePublish(pubPage, page.ciphertext, false, ck, '2025-05-02T00:03:00.000000Z');
      for (const signer of [undefined, dave]) {
        expect((await readRec({ recordId: att.message.recordId }, { signer })).status.code).toBe(401);
        expect((await queryRecs(attFilter, { signer })).entries).toEqual([]);
        expect(await countRecs(attFilter, signer)).toBe(0);
      }
      expect((await readRec({ recordId: att.message.recordId }, { signer: alice })).publishedAncestors).toBeUndefined();

      // Republish page -> immediately visible again.
      await togglePublish(withdrawPage, page.ciphertext, true, ck, '2025-05-02T00:04:00.000000Z');
      expect((await readRec({ recordId: att.message.recordId })).publishedAncestors?.map((a): string => a.recordId)).toEqual([page.message.recordId]);
    });

    it('resolves multi-level inherit (series -> episode -> annotation), contextId depth/intersection, and soft-delete vs prune', async () => {
      const def = await installEncryptedModule(dwn, alice, buildMediaLibraryDefinition());
      const seriesCk = await generateContextKeyPair();
      const series = await buildEncryptedWrite({
        author: alice, definition: def, modulePath: 'series', contextKey: seriesCk, published: true, ts: '2025-05-03T00:00:00.000000Z',
      });
      await write(series);

      const ep1 = await buildEncryptedWrite({
        author          : alice, definition      : def, modulePath      : 'series/episode', parentContextId : series.message.contextId,
        ts              : '2025-05-03T00:00:01.000000Z',
        ancestorWrap    : { contextPath: 'series', contextId: series.message.contextId, contextKey: seriesCk },
      });
      const ep2 = await buildEncryptedWrite({
        author          : alice, definition      : def, modulePath      : 'series/episode', parentContextId : series.message.contextId,
        ts              : '2025-05-03T00:00:02.000000Z',
        ancestorWrap    : { contextPath: 'series', contextId: series.message.contextId, contextKey: seriesCk },
      });
      await write(ep1);
      await write(ep2);

      const ann1 = await buildEncryptedWrite({
        author          : alice, definition      : def, modulePath      : 'series/episode/annotation', parentContextId : ep1.message.contextId,
        plaintext       : 'deep annotation', ts              : '2025-05-03T00:00:03.000000Z',
        ancestorWrap    : { contextPath: 'series', contextId: series.message.contextId, contextKey: seriesCk },
      });
      const ann2 = await buildEncryptedWrite({
        author          : alice, definition      : def, modulePath      : 'series/episode/annotation', parentContextId : ep2.message.contextId,
        plaintext       : 'pruned annotation', ts              : '2025-05-03T00:00:04.000000Z',
        ancestorWrap    : { contextPath: 'series', contextId: series.message.contextId, contextKey: seriesCk },
      });
      await write(ann1);
      await write(ann2);

      for (const filter of [
        { module: def.module, modulePath: 'series/episode/annotation', contextId: series.message.contextId },
        { module: def.module, modulePath: 'series/episode/annotation', contextId: ep1.message.contextId },
        { module: def.module, modulePath: 'series/episode/annotation', parentId: ep1.message.recordId },
        { module: def.module, modulePath: 'series/episode/annotation', contextId: series.message.contextId, parentId: ep1.message.recordId },
      ]) {
        const res = await queryRecs(filter);
        expect(res.entries?.some((e): boolean => e.recordId === ann1.message.recordId)).toBe(true);
        expect(res.publishedAncestors?.map((a): string => a.recordId)).toEqual([series.message.recordId]);
      }

      // Mismatched contextId + parentId and uninstalled module return empty cleanly.
      expect((await queryRecs({
        module: def.module, modulePath: 'series/episode/annotation', contextId: 'otherseriesid', parentId: ep1.message.recordId,
      })).entries).toEqual([]);
      expect((await queryRecs({
        module: 'https://example.com/modules/not-installed', modulePath: 'series/episode', parentId: series.message.recordId,
      })).entries).toEqual([]);

      // Soft-delete intermediate ep1 preserves ann1 visibility; pruning ep2 removes ann2 & excludes ep2.
      await delRecord(ep1.message.recordId, '2025-05-03T00:01:00.000000Z');
      expect((await queryRecs({ module: def.module, modulePath: 'series/episode/annotation', parentId: ep1.message.recordId })).entries
        ?.map((e): string => e.recordId)).toEqual([ann1.message.recordId]);
      expect(await countRecs({ module: def.module, modulePath: 'series/episode/annotation', parentId: ep1.message.recordId })).toBe(1);

      await delRecord(ep2.message.recordId, '2025-05-03T00:01:01.000000Z', true);
      expect((await queryRecs({ module: def.module, modulePath: 'series/episode/annotation', parentId: ep2.message.recordId })).entries).toEqual([]);

      // Shallow contextId at private root `workspace` does NOT widen `workspace/folder/file` (folder is depth 2).
      const ws = await buildEncryptedWrite({ author: alice, definition: def, modulePath: 'workspace' });
      await write(ws);
      const folderCk = await generateContextKeyPair();
      const folder = await buildEncryptedWrite({
        author: alice, definition: def, modulePath: 'workspace/folder', parentContextId: ws.message.contextId, contextKey: folderCk, published: true,
      });
      await write(folder);
      const file = await buildEncryptedWrite({
        author          : alice, definition      : def, modulePath      : 'workspace/folder/file', parentContextId : folder.message.contextId,
        ancestorWrap    : { contextPath: 'workspace/folder', contextId: folder.message.contextId, contextKey: folderCk },
      });
      await write(file);

      expect((await queryRecs({ module: def.module, modulePath: 'workspace/folder/file', contextId: ws.message.contextId })).entries).toEqual([]);
      const scoped = await queryRecs({ module: def.module, modulePath: 'workspace/folder/file', contextId: folder.message.contextId });
      expect(scoped.entries?.map((e): string => e.recordId)).toEqual([file.message.recordId]);
      expect(scoped.publishedAncestors?.map((a): string => a.recordId)).toEqual([folder.message.recordId]);
    });

    it('evaluates mixed parentId arrays independently, keeps explicit publish filters strict, and preserves pagination & $recordLimit', async () => {
      const def = await installEncryptedModule(dwn, alice, buildNotebookDefinition());

      const makePage = async (published: boolean, tsPrefix: string, count: number): Promise<{ page: BuiltWrite; atts: BuiltWrite[] }> => {
        const ck = await generateContextKeyPair();
        const page = await buildEncryptedWrite({
          author: alice, definition: def, modulePath: 'page', contextKey: ck, published, ts: `${tsPrefix}0.000000Z`,
        });
        await write(page);
        const atts: BuiltWrite[] = [];
        for (let i = 1; i <= count; i += 1) {
          const att = await buildEncryptedWrite({
            author          : alice, definition      : def, modulePath      : 'page/attachment', parentContextId : page.message.contextId,
            ts              : `${tsPrefix}${i}.000000Z`,
            ancestorWrap    : { contextPath: 'page', contextId: page.message.contextId, contextKey: ck },
          });
          await write(att);
          atts.push(att);
        }
        return { page, atts };
      };

      const pub1 = await makePage(true, '2025-05-04T00:00:0', 2);
      const priv = await makePage(false, '2025-05-04T00:01:0', 2);
      const pub2 = await makePage(true, '2025-05-04T00:02:0', 1);

      const mixedParentIds = [pub1.page.message.recordId, priv.page.message.recordId, pub2.page.message.recordId];
      const expectedIds = [...pub1.atts.map((a): string => a.message.recordId), pub2.atts[0].message.recordId];

      for (const signer of [undefined, dave]) {
        const p1 = await queryRecs(
          { module: def.module, modulePath: 'page/attachment', parentId: mixedParentIds },
          { signer, dateSort: DateSort.CreatedAscending, pagination: { limit: 2 } },
        );
        expect(p1.entries?.map((e): string => e.recordId)).toEqual(expectedIds.slice(0, 2));
        expect(p1.cursor).toBeDefined();
        expect(p1.publishedAncestors?.map((a): string => a.recordId)).toEqual([pub1.page.message.recordId]);

        const p2 = await queryRecs(
          { module: def.module, modulePath: 'page/attachment', parentId: mixedParentIds },
          { signer, dateSort: DateSort.CreatedAscending, pagination: { limit: 2, cursor: p1.cursor } },
        );
        expect(p2.entries?.map((e): string => e.recordId)).toEqual(expectedIds.slice(2));
        expect(p2.cursor).toBeUndefined();
        expect(p2.publishedAncestors?.map((a): string => a.recordId)).toEqual([pub2.page.message.recordId]);
        expect(await countRecs({ module: def.module, modulePath: 'page/attachment', parentId: mixedParentIds }, signer)).toBe(3);
      }

      // Explicit published: true, datePublished, Published* sorts, and non-owner published: false stay strict.
      const baseFilter = { module: def.module, modulePath: 'page/attachment', parentId: pub1.page.message.recordId };
      expect((await queryRecs({ ...baseFilter, published: true })).entries).toEqual([]);
      expect((await queryRecs({ ...baseFilter, datePublished: { from: '2025-01-01T00:00:00.000000Z' } })).entries).toEqual([]);
      expect((await queryRecs(baseFilter, { dateSort: DateSort.PublishedAscending })).entries).toEqual([]);
      expect((await queryRecs({ ...baseFilter, published: false }, { signer: dave })).entries).toEqual([]);

      // $recordLimit occupancy parity on inherited public queries, counts, and reads.
      const limitDef = await installEncryptedModule(dwn, alice, {
        module    : 'https://example.com/modules/limit-vis',
        published : true,
        types     : {
          workspace : { dataFormats: ['text/plain'], encryptionRequired: true },
          item      : { dataFormats: ['text/plain'], encryptionRequired: true },
        },
        structure: { workspace: { $publishable: true, item: { $publishable: 'inherit', $recordLimit: { max: 2 } } } },
      });
      const wsCk = await generateContextKeyPair();
      const ws = await buildEncryptedWrite({
        author: alice, definition: limitDef, modulePath: 'workspace', contextKey: wsCk, published: true, ts: '2025-05-04T00:05:00.000000Z',
      });
      await write(ws);
      const items: BuiltWrite[] = [];
      for (let i = 1; i <= 3; i += 1) {
        const item = await buildEncryptedWrite({
          author          : alice, definition      : limitDef, modulePath      : 'workspace/item', parentContextId : ws.message.contextId,
          ts              : `2025-05-04T00:05:0${i}.000000Z`,
          ancestorWrap    : { contextPath: 'workspace', contextId: ws.message.contextId, contextKey: wsCk },
        });
        await write(item);
        items.push(item);
      }

      const itemFilter: RecordsFilter = { module: limitDef.module, modulePath: 'workspace/item', parentId: ws.message.recordId };
      const limitQ = await queryRecs(itemFilter, { dateSort: DateSort.CreatedAscending });
      expect(limitQ.entries).toHaveLength(2);
      expect(limitQ.publishedAncestors?.map((a): string => a.recordId)).toEqual([ws.message.recordId]);
      expect(await countRecs(itemFilter)).toBe(2);
      expect((await readRec({ recordId: items[2].message.recordId })).status.code).toBe(404);
    });

    it('handles anonymous encrypted delete tombstones across private, published, withdrawn, and inherited delete histories', async () => {
      const def = await installEncryptedModule(dwn, alice, buildNotebookDefinition());

      // 1. create private -> delete: 401 anon; 404+entry owner.
      const h1 = await buildEncryptedWrite({
        author     : alice, definition : def, modulePath : 'page', contextKey : await generateContextKeyPair(), published  : false,
        ts         : '2025-05-05T00:00:00.000000Z',
      });
      await write(h1);
      await delRecord(h1.message.recordId, '2025-05-05T00:00:01.000000Z');
      expect((await readRec({ recordId: h1.message.recordId })).status.code).toBe(401);
      expect((await readRec({ recordId: h1.message.recordId }, { signer: alice })).entry?.recordsDelete?.descriptor.recordId)
        .toBe(h1.message.recordId);

      // 2. create published -> withdraw -> delete: 401 anon & non-owner (never leaks initialWrite publicKeys).
      const h2Ck = await generateContextKeyPair();
      const h2 = await buildEncryptedWrite({
        author: alice, definition: def, modulePath: 'page', contextKey: h2Ck, published: true, ts: '2025-05-05T00:01:00.000000Z',
      });
      await write(h2);
      await togglePublish(h2.message, h2.ciphertext, false, h2Ck, '2025-05-05T00:01:01.000000Z');
      await delRecord(h2.message.recordId, '2025-05-05T00:01:02.000000Z');
      expect((await readRec({ recordId: h2.message.recordId })).status.code).toBe(401);
      expect((await readRec({ recordId: h2.message.recordId }, { signer: dave })).status.code).toBe(401);

      // 3. create private -> publish -> delete: opaque 404 (no entry) for anonymous; 404+entry for authenticated non-owner.
      const h3Ck = await generateContextKeyPair();
      const h3 = await buildEncryptedWrite({
        author: alice, definition: def, modulePath: 'page', contextKey: h3Ck, published: false, ts: '2025-05-05T00:02:00.000000Z',
      });
      await write(h3);
      await togglePublish(h3.message, h3.ciphertext, true, h3Ck, '2025-05-05T00:02:01.000000Z');
      await delRecord(h3.message.recordId, '2025-05-05T00:02:02.000000Z');

      const h3Anon = await readRec({ recordId: h3.message.recordId });
      expect(h3Anon.status.code).toBe(404);
      expect(h3Anon.entry).toBeUndefined();
      expect((await readRec({ recordId: h3.message.recordId }, { signer: dave })).entry?.recordsDelete?.descriptor.recordId)
        .toBe(h3.message.recordId);

      // 4. create published -> delete: 404+entry for anonymous & authenticated.
      const h4 = await buildEncryptedWrite({
        author     : alice, definition : def, modulePath : 'page', contextKey : await generateContextKeyPair(), published  : true,
        ts         : '2025-05-05T00:03:00.000000Z',
      });
      await write(h4);
      await delRecord(h4.message.recordId, '2025-05-05T00:03:01.000000Z');
      const h4Anon = await readRec({ recordId: h4.message.recordId });
      expect(h4Anon.status.code).toBe(404);
      expect(h4Anon.entry?.recordsDelete?.descriptor.recordId).toBe(h4.message.recordId);
      expect(h4Anon.entry?.initialWrite?.descriptor.published).toBe(true);

      // 5. Inherited child delete under live published parent vs withdrawn parent.
      const h5Ck = await generateContextKeyPair();
      const h5Page = await buildEncryptedWrite({
        author: alice, definition: def, modulePath: 'page', contextKey: h5Ck, published: true, ts: '2025-05-05T00:04:00.000000Z',
      });
      await write(h5Page);
      const h5Att = await buildEncryptedWrite({
        author          : alice, definition      : def, modulePath      : 'page/attachment', parentContextId : h5Page.message.contextId,
        ts              : '2025-05-05T00:04:01.000000Z',
        ancestorWrap    : { contextPath: 'page', contextId: h5Page.message.contextId, contextKey: h5Ck },
      });
      await write(h5Att);
      await delRecord(h5Att.message.recordId, '2025-05-05T00:04:02.000000Z');

      const h5AnonLive = await readRec({ recordId: h5Att.message.recordId });
      expect(h5AnonLive.status.code).toBe(404);
      expect(h5AnonLive.entry?.recordsDelete?.descriptor.recordId).toBe(h5Att.message.recordId);
      expect(h5AnonLive.publishedAncestors?.map((a): string => a.recordId)).toEqual([h5Page.message.recordId]);

      await togglePublish(h5Page.message, h5Page.ciphertext, false, h5Ck, '2025-05-05T00:04:03.000000Z');
      expect((await readRec({ recordId: h5Att.message.recordId })).status.code).toBe(401);
      const h5OwnerAfterWithdraw = await readRec({ recordId: h5Att.message.recordId }, { signer: alice });
      expect(h5OwnerAfterWithdraw.status.code).toBe(404);
      expect(h5OwnerAfterWithdraw.publishedAncestors).toBeUndefined();
    });
  });
}
