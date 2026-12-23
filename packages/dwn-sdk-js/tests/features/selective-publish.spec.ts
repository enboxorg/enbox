import type { DidResolver } from '@enbox/dids';
import type { Persona } from '../utils/test-data-generator.js';
import type { DataStore, MessageStore, ModuleDefinition, PublicKeyJwk, ResumableTaskStore } from '../../src/index.js';
import type { EventLog, MessageEvent } from '../../src/types/subscriptions.js';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { DidKey, UniversalResolver } from '@enbox/dids';

import { ArrayUtility } from '../../src/utils/array.js';
import { DataStream } from '../../src/utils/data-stream.js';
import { Dwn } from '../../src/dwn.js';
import { DwnErrorCode } from '../../src/core/dwn-error.js';
import { Encoder } from '../../src/utils/encoder.js';
import { getRuleSetAtPath } from '../../src/utils/modules.js';
import { Jws } from '../../src/utils/jws.js';
import { KeyDerivationScheme } from '../../src/utils/hd-key.js';
import { Poller } from '../utils/poller.js';
import { Records } from '../../src/utils/records.js';
import { RecordsCount } from '../../src/interfaces/records-count.js';
import { RecordsQuery } from '../../src/interfaces/records-query.js';
import { RecordsRead } from '../../src/interfaces/records-read.js';
import { RecordsSubscribe } from '../../src/interfaces/records-subscribe.js';
import { RecordsWrite } from '../../src/interfaces/records-write.js';
import { TestDataGenerator } from '../utils/test-data-generator.js';
import { TestEventLog } from '../test-event-stream.js';
import { TestStores } from '../test-stores.js';
import { Time } from '../../src/utils/time.js';
import {
  ContentEncryptionAlgorithm,
  Encryption,
  KeyAgreementAlgorithm,
  ROLE_AUDIENCE_DERIVATION_SCHEME,
} from '../../src/utils/encryption.js';
import {
  createAudienceControlWrite,
  installEncryptedModule,
  processControlWrite,
} from '../utils/encryption-control-test-utils.js';

const MODULE_URI = 'https://example.com/modules/selective-publish-notebook';

function notebookModuleDefinition(): ModuleDefinition {
  return {
    module    : MODULE_URI,
    published : true,
    types     : {
      notebook : { dataFormats: ['application/json'] },
      member   : { dataFormats: ['application/json'] },
      page     : { dataFormats: ['text/markdown'], encryptionRequired: true },
      secret   : { dataFormats: ['text/plain'], encryptionRequired: true },
    },
    structure: {
      notebook: {
        member : { $role: true },
        page   : {
          $publishable : true,
          $actions     : [{ role: 'notebook/member', can: ['read'] }],
        },
        secret: {},
      },
    },
  };
}

export function testSelectivePublish(): void {
  describe('Selective Public Encryption (disclosedCek)', () => {
    let didResolver: DidResolver;
    let messageStore: MessageStore;
    let dataStore: DataStore;
    let resumableTaskStore: ResumableTaskStore;
    let eventLog: EventLog;
    let dwn: Dwn;

    beforeAll(async () => {
      didResolver = new UniversalResolver({ didResolvers: [DidKey] });

      const stores = TestStores.get();
      messageStore = stores.messageStore;
      dataStore = stores.dataStore;
      resumableTaskStore = stores.resumableTaskStore;
      eventLog = TestEventLog.get();

      dwn = await Dwn.create({ didResolver, messageStore, dataStore, eventLog, resumableTaskStore });
    });

    beforeEach(async () => {
      await messageStore.clear();
      await dataStore.clear();
      await resumableTaskStore.clear();
    });

    afterAll(async () => {
      await dwn.close();
    });

    async function setupNotebookContext(alice: Persona): Promise<{
      audienceKeyId: string;
      audiencePublicKey: PublicKeyJwk;
      definition: ModuleDefinition;
      notebookId: string;
      pagePublicKey: PublicKeyJwk;
      secretPublicKey: PublicKeyJwk;
    }> {
      const definition = await installEncryptedModule(dwn, alice, notebookModuleDefinition());
      const notebookWrite = await RecordsWrite.create({
        data       : Encoder.objectToBytes({ title: 'Field Notes' }),
        dataFormat : 'application/json',
        module     : MODULE_URI,
        modulePath : 'notebook',
        signer     : Jws.createSigner(alice),
      });
      expect((await dwn.processMessage(
        alice.did,
        notebookWrite.message,
        { dataStream: DataStream.fromObject({ title: 'Field Notes' }) },
      )).status.code).toBe(202);

      const memberRuleSet = getRuleSetAtPath('notebook/member', definition.structure)!;
      const audienceWrite = await createAudienceControlWrite({
        author      : alice,
        contextId   : notebookWrite.message.recordId,
        module      : MODULE_URI,
        rolePath    : 'notebook/member',
        roleRuleSet : memberRuleSet,
      });
      await processControlWrite(dwn, alice.did, audienceWrite);

      return {
        audienceKeyId     : audienceWrite.keyId,
        audiencePublicKey : alice.encryptionKeyPair.publicJwk,
        definition,
        notebookId        : notebookWrite.message.recordId,
        pagePublicKey     : getRuleSetAtPath('notebook/page', definition.structure)!.$keyAgreement!.publicKeyJwk,
        secretPublicKey   : getRuleSetAtPath('notebook/secret', definition.structure)!.$keyAgreement!.publicKeyJwk,
      };
    }

    async function createEncryptedPageWrite(input: {
      alice: Persona;
      audienceKeyId: string;
      audiencePublicKey: PublicKeyJwk;
      notebookId: string;
      pagePublicKey: PublicKeyJwk;
      plaintext: Uint8Array;
    }): Promise<{ cek: Uint8Array; ciphertext: Uint8Array; iv: Uint8Array; write: RecordsWrite }> {
      const cek = TestDataGenerator.randomBytes(32);
      const iv = TestDataGenerator.randomBytes(16);
      const ciphertext = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, cek, iv, input.plaintext);
      const write = await RecordsWrite.create({
        data            : ciphertext,
        dataFormat      : 'text/markdown',
        parentContextId : input.notebookId,
        module          : MODULE_URI,
        modulePath      : 'notebook/page',
        signer          : Jws.createSigner(input.alice),
        encryptionInput : {
          initializationVector : iv,
          key                  : cek,
          keyEncryptionInputs  : [
            {
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              derivationScheme : KeyDerivationScheme.ModulePath,
              keyId            : await Encryption.getKeyId(input.pagePublicKey),
              publicKey        : input.pagePublicKey,
            },
            {
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              derivationScheme : ROLE_AUDIENCE_DERIVATION_SCHEME,
              keyId            : input.audienceKeyId,
              module           : MODULE_URI,
              publicKey        : input.audiencePublicKey,
              rolePath         : 'notebook/member',
            },
          ],
        },
      });
      return { cek, ciphertext, iv, write };
    }

    it('should selectively publish, read, query, count, subscribe, and withdraw an encrypted record', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const ctx = await setupNotebookContext(alice);
      const plaintext = Encoder.stringToBytes('# Public Chapter\nHello selective public world!');
      const { cek, ciphertext, write: pageWrite } = await createEncryptedPageWrite({
        alice,
        audienceKeyId     : ctx.audienceKeyId,
        audiencePublicKey : ctx.audiencePublicKey,
        notebookId        : ctx.notebookId,
        pagePublicKey     : ctx.pagePublicKey,
        plaintext,
      });

      const createReply = await dwn.processMessage(alice.did, pageWrite.message, {
        dataStream: DataStream.fromBytes(ciphertext),
      });
      expect(createReply.status.code).toBe(202);

      // Private record: anonymous read, query, count, and subscribe must not observe it.
      const anonReadPrivate = await RecordsRead.create({ filter: { recordId: pageWrite.message.recordId } });
      expect((await dwn.processMessage(alice.did, anonReadPrivate.message)).status.code).toBe(401);

      const anonFilter = { module: MODULE_URI, modulePath: 'notebook/page', parentId: ctx.notebookId };
      const anonQueryPrivate = await RecordsQuery.create({ filter: anonFilter });
      const queryPrivateReply = await dwn.processMessage(alice.did, anonQueryPrivate.message);
      expect(queryPrivateReply.status.code).toBe(200);
      expect(queryPrivateReply.entries).toHaveLength(0);

      const anonCountPrivate = await RecordsCount.create({ filter: anonFilter });
      const countPrivateReply = await dwn.processMessage(alice.did, anonCountPrivate.message);
      expect(countPrivateReply.status.code).toBe(200);
      expect(countPrivateReply.count).toBe(0);

      const liveEvents: MessageEvent[] = [];
      const anonSubscribe = await RecordsSubscribe.create({ filter: anonFilter });
      const subscribeReply = await dwn.processMessage(alice.did, anonSubscribe.message, {
        subscriptionHandler: (event): void => {
          if (event.type === 'event') {
            liveEvents.push(event.event);
          }
        },
      });
      expect(subscribeReply.status.code).toBe(200);
      expect(subscribeReply.entries).toHaveLength(0);

      // Metadata-only publish attaches disclosedCek without re-uploading data.
      await Time.minimalSleep();
      const disclosedCek = Encoder.bytesToBase64Url(cek);
      const publishWrite = await RecordsWrite.createFrom({
        recordsWriteMessage : pageWrite.message,
        published           : true,
        encryption          : { ...pageWrite.message.encryption!, disclosedCek },
        signer              : Jws.createSigner(alice),
      });
      const publishReply = await dwn.processMessage(alice.did, publishWrite.message);
      expect(publishReply.status.code).toBe(202);

      // Live anonymous subscription receives the published record natively.
      await Poller.pollUntilSuccessOrTimeout(async () => {
        expect(liveEvents).toHaveLength(1);
      });
      expect(Records.isRecordsWrite(liveEvents[0].message) && liveEvents[0].message.recordId).toBe(pageWrite.message.recordId);

      // Anonymous RecordsRead returns ciphertext + disclosedCek; Records.decryptPublic recovers plaintext.
      const anonReadPublished = await RecordsRead.create({ filter: { recordId: pageWrite.message.recordId } });
      const readPublishedReply = await dwn.processMessage(alice.did, anonReadPublished.message);
      expect(readPublishedReply.status.code).toBe(200);
      const readMessage = readPublishedReply.entry!.recordsWrite!;
      expect(ArrayUtility.byteArraysEqual(Records.getDisclosedCekBytes(readMessage)!, cek)).toBe(true);
      const decryptedStream = await Records.decryptPublic(readMessage, readPublishedReply.entry!.data!);
      expect(ArrayUtility.byteArraysEqual(await DataStream.toBytes(decryptedStream), plaintext)).toBe(true);

      // Anonymous RecordsQuery, RecordsCount, and fresh RecordsSubscribe snapshot all observe it.
      const anonQueryPublished = await RecordsQuery.create({ filter: anonFilter });
      const queryPublishedReply = await dwn.processMessage(alice.did, anonQueryPublished.message);
      expect(queryPublishedReply.status.code).toBe(200);
      expect(queryPublishedReply.entries).toHaveLength(1);
      expect(queryPublishedReply.entries![0].encryption?.disclosedCek).toBe(disclosedCek);

      const anonCountPublished = await RecordsCount.create({ filter: anonFilter });
      const countPublishedReply = await dwn.processMessage(alice.did, anonCountPublished.message);
      expect(countPublishedReply.status.code).toBe(200);
      expect(countPublishedReply.count).toBe(1);

      // Metadata-only tag update while published preserves disclosedCek and anonymous readability.
      await Time.minimalSleep();
      const tagUpdateWrite = await RecordsWrite.createFrom({
        recordsWriteMessage : publishWrite.message,
        tags                : { category: 'public' },
        signer              : Jws.createSigner(alice),
      });
      expect((await dwn.processMessage(alice.did, tagUpdateWrite.message)).status.code).toBe(202);

      // Metadata-only withdraw strips disclosedCek and blocks anonymous access immediately.
      await Time.minimalSleep();
      const { disclosedCek: _stripped, ...privateEncryption } = tagUpdateWrite.message.encryption!;
      const withdrawWrite = await RecordsWrite.createFrom({
        recordsWriteMessage : tagUpdateWrite.message,
        published           : false,
        encryption          : privateEncryption,
        signer              : Jws.createSigner(alice),
      });
      expect((await dwn.processMessage(alice.did, withdrawWrite.message)).status.code).toBe(202);

      const anonReadWithdrawn = await RecordsRead.create({ filter: { recordId: pageWrite.message.recordId } });
      expect((await dwn.processMessage(alice.did, anonReadWithdrawn.message)).status.code).toBe(401);

      const anonQueryWithdrawn = await RecordsQuery.create({ filter: anonFilter });
      expect((await dwn.processMessage(alice.did, anonQueryWithdrawn.message)).entries).toHaveLength(0);

      const anonCountWithdrawn = await RecordsCount.create({ filter: anonFilter });
      expect((await dwn.processMessage(alice.did, anonCountWithdrawn.message)).count).toBe(0);

      // Tenant can still read and decrypt with modulePath key after withdraw.
      const ownerRead = await RecordsRead.create({
        filter : { recordId: pageWrite.message.recordId },
        signer : Jws.createSigner(alice),
      });
      const ownerReadReply = await dwn.processMessage(alice.did, ownerRead.message);
      expect(ownerReadReply.status.code).toBe(200);
      const ownerPlaintext = await DataStream.toBytes(await Records.decrypt(
        ownerReadReply.entry!.recordsWrite!,
        TestDataGenerator.createKeyDecrypter({
          derivedPrivateKey : alice.encryptionKeyPair.privateJwk,
          derivationScheme  : KeyDerivationScheme.ModulePath,
          rootKeyId         : alice.keyId,
        }),
        ownerReadReply.entry!.data!,
      ));
      expect(ArrayUtility.byteArraysEqual(ownerPlaintext, plaintext)).toBe(true);

      await subscribeReply.subscription?.close();
    });

    it('should allow replacement-data updates to mint a fresh CEK and IV', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const ctx = await setupNotebookContext(alice);
      const { ciphertext, write: initialWrite } = await createEncryptedPageWrite({
        alice,
        audienceKeyId     : ctx.audienceKeyId,
        audiencePublicKey : ctx.audiencePublicKey,
        notebookId        : ctx.notebookId,
        pagePublicKey     : ctx.pagePublicKey,
        plaintext         : Encoder.stringToBytes('draft v1'),
      });
      expect((await dwn.processMessage(
        alice.did,
        initialWrite.message,
        { dataStream: DataStream.fromBytes(ciphertext) },
      )).status.code).toBe(202);

      // Replace data with fresh CEK/IV and publish immediately with the new disclosedCek.
      await Time.minimalSleep();
      const updatedPlaintext = Encoder.stringToBytes('published v2 with fresh key');
      const newCek = TestDataGenerator.randomBytes(32);
      const newIv = TestDataGenerator.randomBytes(16);
      const newCiphertext = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, newCek, newIv, updatedPlaintext);
      const newEncryption = await Encryption.buildEncryptionProperty({
        initializationVector : newIv,
        key                  : newCek,
        keyEncryptionInputs  : [
          {
            algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
            derivationScheme : KeyDerivationScheme.ModulePath,
            keyId            : await Encryption.getKeyId(ctx.pagePublicKey),
            publicKey        : ctx.pagePublicKey,
          },
          {
            algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
            derivationScheme : ROLE_AUDIENCE_DERIVATION_SCHEME,
            keyId            : ctx.audienceKeyId,
            module           : MODULE_URI,
            publicKey        : ctx.audiencePublicKey,
            rolePath         : 'notebook/member',
          },
        ],
      });
      newEncryption.disclosedCek = Encoder.bytesToBase64Url(newCek);

      const replacementWrite = await RecordsWrite.createFrom({
        recordsWriteMessage : initialWrite.message,
        data                : newCiphertext,
        published           : true,
        encryption          : newEncryption,
        signer              : Jws.createSigner(alice),
      });
      const replaceReply = await dwn.processMessage(alice.did, replacementWrite.message, {
        dataStream: DataStream.fromBytes(newCiphertext),
      });
      expect(replaceReply.status.code).toBe(202);

      const anonRead = await RecordsRead.create({ filter: { recordId: initialWrite.message.recordId } });
      const readReply = await dwn.processMessage(alice.did, anonRead.message);
      expect(readReply.status.code).toBe(200);
      expect(readReply.entry!.recordsWrite!.encryption!.initializationVector).toBe(Encoder.bytesToBase64Url(newIv));
      const recovered = await DataStream.toBytes(await Records.decryptPublic(
        readReply.entry!.recordsWrite!,
        readReply.entry!.data!,
      ));
      expect(ArrayUtility.byteArraysEqual(recovered, updatedPlaintext)).toBe(true);
    });

    it('should reject published: true on a non-$publishable encrypted path', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const ctx = await setupNotebookContext(alice);
      const cek = TestDataGenerator.randomBytes(32);
      const iv = TestDataGenerator.randomBytes(16);
      const ciphertext = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, cek, iv, Encoder.stringToBytes('top secret'));
      const encryption = await Encryption.buildEncryptionProperty({
        initializationVector : iv,
        key                  : cek,
        keyEncryptionInputs  : [{
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          derivationScheme : KeyDerivationScheme.ModulePath,
          keyId            : await Encryption.getKeyId(ctx.secretPublicKey),
          publicKey        : ctx.secretPublicKey,
        }],
      });

      const publishedSecret = await RecordsWrite.create({
        data            : ciphertext,
        dataFormat      : 'text/plain',
        parentContextId : ctx.notebookId,
        module          : MODULE_URI,
        modulePath      : 'notebook/secret',
        published       : true,
        encryption      : { ...encryption, disclosedCek: Encoder.bytesToBase64Url(cek) },
        signer          : Jws.createSigner(alice),
      });
      const reply = await dwn.processMessage(alice.did, publishedSecret.message, {
        dataStream: DataStream.fromBytes(ciphertext),
      });
      expect(reply.status.code).toBe(400);
      expect(reply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationEncryptedPublishNotAllowed);
    });

    it('should reject metadata-only updates that mutate initializationVector, keyEncryption, or disclosedCek', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const ctx = await setupNotebookContext(alice);
      const { cek, ciphertext, write: pageWrite } = await createEncryptedPageWrite({
        alice,
        audienceKeyId     : ctx.audienceKeyId,
        audiencePublicKey : ctx.audiencePublicKey,
        notebookId        : ctx.notebookId,
        pagePublicKey     : ctx.pagePublicKey,
        plaintext         : Encoder.stringToBytes('immutable envelope body'),
      });
      expect((await dwn.processMessage(
        alice.did,
        pageWrite.message,
        { dataStream: DataStream.fromBytes(ciphertext) },
      )).status.code).toBe(202);

      const disclosedCek = Encoder.bytesToBase64Url(cek);

      // 1. Dataless metadata-only publish mutating initializationVector must be rejected.
      await Time.minimalSleep();
      const mutatedIvWrite = await RecordsWrite.createFrom({
        recordsWriteMessage : pageWrite.message,
        published           : true,
        encryption          : {
          ...pageWrite.message.encryption!,
          initializationVector: Encoder.bytesToBase64Url(TestDataGenerator.randomBytes(16)),
          disclosedCek,
        },
        signer: Jws.createSigner(alice),
      });
      const mutatedIvReply = await dwn.processMessage(alice.did, mutatedIvWrite.message);
      expect(mutatedIvReply.status.code).toBe(400);
      expect(mutatedIvReply.status.detail).toContain(DwnErrorCode.RecordsWriteEncryptionMetadataMutationNotAllowed);

      // 2. Dataless metadata-only publish altering keyEncryption (e.g. re-wrapping with fresh ephemeral key) must be rejected.
      await Time.minimalSleep();
      const rewrappedEncryption = await Encryption.buildEncryptionProperty({
        initializationVector : Encoder.base64UrlToBytes(pageWrite.message.encryption!.initializationVector),
        key                  : cek,
        keyEncryptionInputs  : [
          {
            algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
            derivationScheme : KeyDerivationScheme.ModulePath,
            keyId            : await Encryption.getKeyId(ctx.pagePublicKey),
            publicKey        : ctx.pagePublicKey,
          },
          {
            algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
            derivationScheme : ROLE_AUDIENCE_DERIVATION_SCHEME,
            keyId            : ctx.audienceKeyId,
            module           : MODULE_URI,
            publicKey        : ctx.audiencePublicKey,
            rolePath         : 'notebook/member',
          },
        ],
      });
      const mutatedKeyEncWrite = await RecordsWrite.createFrom({
        recordsWriteMessage : pageWrite.message,
        published           : true,
        encryption          : { ...rewrappedEncryption, disclosedCek },
        signer              : Jws.createSigner(alice),
      });
      const mutatedKeyEncReply = await dwn.processMessage(alice.did, mutatedKeyEncWrite.message);
      expect(mutatedKeyEncReply.status.code).toBe(400);
      expect(mutatedKeyEncReply.status.detail).toContain(DwnErrorCode.RecordsWriteEncryptionMetadataMutationNotAllowed);

      // 3. Re-uploading identical ciphertext bytes while mutating initializationVector must also be rejected.
      await Time.minimalSleep();
      const replaySameCiphertextMutatedIv = await RecordsWrite.createFrom({
        recordsWriteMessage : pageWrite.message,
        data                : ciphertext,
        published           : true,
        encryption          : {
          ...pageWrite.message.encryption!,
          initializationVector: Encoder.bytesToBase64Url(TestDataGenerator.randomBytes(16)),
          disclosedCek,
        },
        signer: Jws.createSigner(alice),
      });
      const replayMutatedReply = await dwn.processMessage(alice.did, replaySameCiphertextMutatedIv.message, {
        dataStream: DataStream.fromBytes(ciphertext),
      });
      expect(replayMutatedReply.status.code).toBe(400);
      expect(replayMutatedReply.status.detail).toContain(DwnErrorCode.RecordsWriteEncryptionMetadataMutationNotAllowed);

      // 4. Legitimate publish succeeds, then mutating disclosedCek on a subsequent metadata-only update is rejected.
      await Time.minimalSleep();
      const validPublish = await RecordsWrite.createFrom({
        recordsWriteMessage : pageWrite.message,
        published           : true,
        encryption          : { ...pageWrite.message.encryption!, disclosedCek },
        signer              : Jws.createSigner(alice),
      });
      expect((await dwn.processMessage(alice.did, validPublish.message)).status.code).toBe(202);

      await Time.minimalSleep();
      const swappedDisclosedCekWrite = await RecordsWrite.createFrom({
        recordsWriteMessage : validPublish.message,
        published           : true,
        encryption          : {
          ...validPublish.message.encryption!,
          disclosedCek: Encoder.bytesToBase64Url(TestDataGenerator.randomBytes(32)),
        },
        signer: Jws.createSigner(alice),
      });
      const swappedReply = await dwn.processMessage(alice.did, swappedDisclosedCekWrite.message);
      expect(swappedReply.status.code).toBe(400);
      expect(swappedReply.status.detail).toContain(DwnErrorCode.RecordsWriteEncryptionMetadataMutationNotAllowed);
    });
  });
}
