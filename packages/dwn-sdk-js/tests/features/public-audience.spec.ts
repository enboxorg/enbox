import type { DidResolver } from '@enbox/dids';
import type { DataStore, DwnEncryption, EventLog, MessageStore, ResumableTaskStore } from '../../src/index.js';
import type { PrivateKeyJwk, PublicKeyJwk } from '../../src/types/jose-types.js';

import sinon from 'sinon';
import { X25519 } from '@enbox/crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';

import { ArrayUtility } from '../../src/utils/array.js';
import { DataStream } from '../../src/utils/data-stream.js';
import { DwnConstant } from '../../src/core/dwn-constant.js';
import { Encoder } from '../../src/utils/encoder.js';
import { Jws } from '../../src/utils/jws.js';
import { ModuleAuthorization } from '../../src/core/module-authorization.js';
import { PermissionConditionPublication } from '../../src/types/permission-types.js';
import { Records } from '../../src/utils/records.js';
import { replicationApplyResultFromReply } from '../../src/core/replication-apply.js';
import { StoreValidationStateReader } from '../../src/core/validation-state-reader.js';
import { TestDataGenerator } from '../utils/test-data-generator.js';
import { TestEventLog } from '../test-event-stream.js';
import { TestStores } from '../test-stores.js';
import { Time } from '../../src/utils/time.js';
import {
  buildPublicAudienceMemberWrite,
  buildPublicAudienceRootReplacement,
  buildPublicAudienceRootWrite,
  buildPublishRootUpdate,
  buildWithdrawRootUpdate,
  createPublicAudienceDwnHelpers,
  createPublicAudienceWrapInput,
  setupNotesdPublicAudienceNotebook,
} from '../utils/public-audience-test-helpers.js';
import { DidKey, UniversalResolver } from '@enbox/dids';
import {
  Dwn,
  DwnErrorCode,
  DwnInterfaceName,
  DwnMethodName,
  getRuleSetAtPath,
  RecordsDelete,
  RecordsWrite,
} from '../../src/index.js';
import {
  Encryption,
  KeyAgreementAlgorithm,
  PUBLIC_AUDIENCE_DERIVATION_SCHEME,
  PUBLIC_AUDIENCE_SEAL_DERIVATION_SCHEME,
} from '../../src/utils/encryption.js';

export function testPublicAudience(): void {
  describe('Public Audience ($publishable + $publicAudience)', () => {
    let didResolver: DidResolver;
    let messageStore: MessageStore;
    let dataStore: DataStore;
    let resumableTaskStore: ResumableTaskStore;
    let eventLog: EventLog;
    let dwn: Dwn;
    let helpers: ReturnType<typeof createPublicAudienceDwnHelpers>;

    beforeAll(async () => {
      didResolver = new UniversalResolver({ didResolvers: [DidKey] });
      const stores = TestStores.get();
      messageStore = stores.messageStore;
      dataStore = stores.dataStore;
      resumableTaskStore = stores.resumableTaskStore;
      eventLog = TestEventLog.get();
      dwn = await Dwn.create({ didResolver, messageStore, dataStore, eventLog, resumableTaskStore });
      helpers = createPublicAudienceDwnHelpers(dwn);
    });

    beforeEach(async () => {
      sinon.restore();
      await messageStore.clear();
      await dataStore.clear();
      await resumableTaskStore.clear();
    });

    afterAll(async () => {
      sinon.restore();
      await dwn.close();
    });

    it('should support standalone $publishable root private -> publish -> decryptPublic -> withdraw -> replacement update', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const { definition } = await setupNotesdPublicAudienceNotebook(dwn, alice);

      const initialPlaintext = Encoder.objectToBytes({ doc: 'v1-secret' });
      const doc = await helpers.admitPage(alice, {
        author     : alice,
        definition,
        modulePath : 'standaloneDoc',
        plaintext  : initialPlaintext,
      });
      expect(Records.hasDisclosedAudienceKey(doc.message)).toBe(false);
      expect(Records.getDisclosedAudienceKeyBytes(doc.message)).toBeUndefined();
      await expect(Records.decryptPublic(doc.message, DataStream.fromBytes(doc.ciphertext)))
        .rejects.toThrow(DwnErrorCode.RecordsDecryptDisclosedAudienceKeyMissing);

      // Publish in a single dataless write by unsealing the sealed public-audience private key.
      const published = await buildPublishRootUpdate({ sourceMessage: doc.message, tenant: alice });
      expect((await dwn.processMessage(alice.did, published.recordsWrite.message)).status.code).toBe(202);
      expect(Records.hasDisclosedAudienceKey(published.recordsWrite.message)).toBe(true);
      expect(Records.hasDisclosedAudienceKey({
        ...published.recordsWrite.message,
        encryption: { ...published.recordsWrite.message.encryption!, disclosedAudienceKey: 'invalid' },
      })).toBe(false);

      const decryptedV1 = await DataStream.toBytes(
        await Records.decryptPublic(published.recordsWrite.message, DataStream.fromBytes(doc.ciphertext))
      );
      expect(ArrayUtility.byteArraysEqual(decryptedV1, initialPlaintext)).toBe(true);

      // Withdraw in a single dataless write — strips disclosedAudienceKey while retaining publicAudience.
      const withdrawn = await buildWithdrawRootUpdate({ sourceMessage: published.recordsWrite.message, tenant: alice });
      expect(withdrawn.message.encryption?.disclosedAudienceKey).toBeUndefined();
      expect(withdrawn.message.encryption?.publicAudience).toEqual(doc.publicAudience);
      expect((await dwn.processMessage(alice.did, withdrawn.message)).status.code).toBe(202);

      // Replacement data update while published (new CEK/IV/ciphertext, immutable publicAudience).
      const v2Plaintext = Encoder.objectToBytes({ doc: 'v2-public' });
      const v2 = await buildPublicAudienceRootReplacement({
        definition,
        disclosedAudienceKey : published.disclosedAudienceKey,
        plaintext            : v2Plaintext,
        published            : true,
        signer               : alice,
        sourceMessage        : withdrawn.message,
      });
      expect((await dwn.processMessage(alice.did, v2.message, { dataStream: v2.dataStream })).status.code).toBe(202);

      const decryptedV2 = await DataStream.toBytes(
        await Records.decryptPublic(v2.message, DataStream.fromBytes(v2.ciphertext))
      );
      expect(ArrayUtility.byteArraysEqual(decryptedV2, v2Plaintext)).toBe(true);
    });

    it('should support Notesd notebook/page + immutable $squash delta + attachment round-trip, publish, withdraw, and replacement', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bobAdmin = await TestDataGenerator.generateDidKeyPersona();
      const carolEditor = await TestDataGenerator.generateDidKeyPersona();
      const daveViewer = await TestDataGenerator.generateDidKeyPersona();

      const { definition, notebook, roleAudiences } = await setupNotesdPublicAudienceNotebook(dwn, alice, {
        admin  : bobAdmin,
        editor : carolEditor,
        viewer : daveViewer,
      });

      const pagePlaintext = Encoder.objectToBytes({ title: 'Architecture Notes' });
      const page = await helpers.admitPage(alice, {
        author          : alice,
        definition,
        modulePath      : 'notebook/page',
        parentContextId : notebook.contextId,
        plaintext       : pagePlaintext,
        roleAudiences,
      });

      await helpers.admitMember(alice, {
        author     : carolEditor,
        definition,
        modulePath : 'notebook/page/delta',
        moduleRole : 'notebook/editor',
        parentPage : page.message,
        plaintext  : Encoder.stringToBytes('crdt-delta-1'),
        roleAudiences,
      });

      const attachmentPlaintext = Encoder.stringToBytes('png-binary-bytes');
      const attachment = await helpers.admitMember(alice, {
        author     : carolEditor,
        definition,
        modulePath : 'notebook/page/attachment',
        moduleRole : 'notebook/editor',
        parentPage : page.message,
        plaintext  : attachmentPlaintext,
        roleAudiences,
      });

      await Time.minimalSleep();
      const squashPlaintext = Encoder.stringToBytes('crdt-squashed-snapshot');
      const deltaSquash = await helpers.admitMember(alice, {
        author     : bobAdmin,
        definition,
        modulePath : 'notebook/page/delta',
        moduleRole : 'notebook/admin',
        parentPage : page.message,
        plaintext  : squashPlaintext,
        roleAudiences,
        squash     : true,
      });

      const publishedPage = await helpers.publishPage(alice, page.message);
      const audienceKey = Records.getDisclosedAudienceKeyBytes(publishedPage)!;
      expect(audienceKey).toBeInstanceOf(Uint8Array);
      expect(audienceKey.byteLength).toBe(32);

      const decryptedPage = await DataStream.toBytes(
        await Records.decryptPublic(publishedPage, DataStream.fromBytes(page.ciphertext))
      );
      const decryptedSquash = await DataStream.toBytes(
        await Records.decryptWithPublicAudience(deltaSquash.message, DataStream.fromBytes(deltaSquash.ciphertext), audienceKey)
      );
      const decryptedAttachment = await DataStream.toBytes(
        await Records.decryptWithPublicAudience(attachment.message, DataStream.fromBytes(attachment.ciphertext), audienceKey)
      );
      expect(ArrayUtility.byteArraysEqual(decryptedPage, pagePlaintext)).toBe(true);
      expect(ArrayUtility.byteArraysEqual(decryptedSquash, squashPlaintext)).toBe(true);
      expect(ArrayUtility.byteArraysEqual(decryptedAttachment, attachmentPlaintext)).toBe(true);

      // Verify decryptWithPublicAudience failure modes: wrong key length, wrong key, tampered ciphertext, plaintext message.
      await expect(Records.decryptWithPublicAudience(
        attachment.message, DataStream.fromBytes(attachment.ciphertext), new Uint8Array(16)
      )).rejects.toThrow(DwnErrorCode.RecordsWriteValidateIntegrityEncryptionDisclosedAudienceKeyInvalid);
      await expect(Records.decryptWithPublicAudience(
        attachment.message, DataStream.fromBytes(attachment.ciphertext), TestDataGenerator.randomBytes(32)
      )).rejects.toThrow(DwnErrorCode.RecordsDecryptNoMatchingKeyEncryptedFound);
      await expect(Records.decryptWithPublicAudience(
        attachment.message, DataStream.fromBytes(TestDataGenerator.randomBytes(attachment.ciphertext.length)), audienceKey
      )).rejects.toThrow(DwnErrorCode.RecordsWriteDataCidMismatch);
      await expect(Records.decryptWithPublicAudience(notebook, DataStream.fromBytes(new Uint8Array(4)), audienceKey))
        .rejects.toThrow(DwnErrorCode.RecordsDecryptNoMatchingKeyEncryptedFound);

      await helpers.withdrawPage(alice, publishedPage);
    });

    it('should allow tenant authorDelegatedGrant (respecting publication condition) and reject non-owner root writes', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const delegate = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();

      const { definition, notebook, roleAudiences } = await setupNotesdPublicAudienceNotebook(dwn, alice);
      const pageBase = { definition, modulePath: 'notebook/page', parentContextId: notebook.contextId, roleAudiences };

      // 1. Authorized tenant authorDelegatedGrant (publication allowed).
      const allowedGrant = await TestDataGenerator.generateGrantCreate({
        author    : alice,
        delegated : true,
        grantedTo : delegate,
        scope     : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: definition.module },
      });
      const delegatedPage = await buildPublicAudienceRootWrite({
        ...pageBase, author: alice, delegatedGrant: allowedGrant.dataEncodedMessage, signer: delegate,
      });
      expect((await dwn.processMessage(alice.did, delegatedPage.message, { dataStream: delegatedPage.dataStream })).status.code).toBe(202);

      const delegatedPublish = await buildPublishRootUpdate({
        delegatedGrant: allowedGrant.dataEncodedMessage, signer: delegate, sourceMessage: delegatedPage.message, tenant: alice,
      });
      expect((await dwn.processMessage(alice.did, delegatedPublish.recordsWrite.message)).status.code).toBe(202);

      // 2. Tenant authorDelegatedGrant with publication Prohibited: private create allowed, publish rejected (401).
      const prohibitedGrant = await TestDataGenerator.generateGrantCreate({
        author     : alice,
        conditions : { publication: PermissionConditionPublication.Prohibited },
        delegated  : true,
        grantedTo  : delegate,
        scope      : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: definition.module },
      });
      const privatePage = await buildPublicAudienceRootWrite({
        ...pageBase, author: alice, delegatedGrant: prohibitedGrant.dataEncodedMessage, signer: delegate,
      });
      expect((await dwn.processMessage(alice.did, privatePage.message, { dataStream: privatePage.dataStream })).status.code).toBe(202);

      const prohibitedPublish = await buildPublishRootUpdate({
        delegatedGrant: prohibitedGrant.dataEncodedMessage, signer: delegate, sourceMessage: privatePage.message, tenant: alice,
      });
      const prohibitedReply = await dwn.processMessage(alice.did, prohibitedPublish.recordsWrite.message);
      expect(prohibitedReply.status.code).toBe(401);
      expect(prohibitedReply.status.detail).toContain(DwnErrorCode.RecordsGrantAuthorizationConditionPublicationProhibited);

      // 3-6. Non-owner root writes (direct, direct permissionGrantId, ownerSignature, ownerDelegatedGrant) -> 401.
      const bobGrant = await TestDataGenerator.generateGrantCreate({
        author    : alice,
        grantedTo : bob,
        scope     : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: definition.module },
      });
      expect((await dwn.processMessage(alice.did, bobGrant.message, { dataStream: bobGrant.dataStream })).status.code).toBe(202);

      const bobWithOwnerSig = await buildPublicAudienceRootWrite({ ...pageBase, author: bob });
      await bobWithOwnerSig.recordsWrite.signAsOwner(Jws.createSigner(alice));

      const bobWithOwnerDelegate = await buildPublicAudienceRootWrite({ ...pageBase, author: bob });
      await bobWithOwnerDelegate.recordsWrite.signAsOwnerDelegate(Jws.createSigner(delegate), allowedGrant.dataEncodedMessage);

      const nonOwnerAttempts = [
        await buildPublicAudienceRootWrite({ ...pageBase, author: bob }),
        await buildPublicAudienceRootWrite({ ...pageBase, author: bob, permissionGrantId: bobGrant.message.recordId }),
        bobWithOwnerSig,
        bobWithOwnerDelegate,
      ];
      for (const attempt of nonOwnerAttempts) {
        const reply = await dwn.processMessage(alice.did, attempt.recordsWrite.message, { dataStream: attempt.dataStream });
        expect(reply.status.code).toBe(401);
        expect(reply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationPublishableRootAuthorNotTenant);
      }
    });

    it('should reject invalid root, member, and non-member publicAudience admission payloads', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const { definition, notebook, roleAudiences } = await setupNotesdPublicAudienceNotebook(dwn, alice);

      const wrongPub = await X25519.getPublicKey({ key: await X25519.generateKey() as PrivateKeyJwk }) as PublicKeyJwk;
      const wrongKeyId = await Encryption.getKeyId(wrongPub);

      const validPage = await buildPublicAudienceRootWrite({
        author: alice, definition, modulePath: 'notebook/page', parentContextId: notebook.contextId, roleAudiences,
      });
      const makeTamperedRoot = async (encryption: DwnEncryption): Promise<RecordsWrite> => RecordsWrite.create({
        data            : validPage.ciphertext,
        dataFormat      : 'application/json',
        encryption,
        module          : definition.module,
        modulePath      : 'notebook/page',
        parentContextId : notebook.contextId,
        schema          : 'https://notesd.example/schemas/page',
        signer          : Jws.createSigner(alice),
      });

      const baseEnc = validPage.message.encryption!;
      const withoutSelfWrap = baseEnc.keyEncryption.filter((e): boolean => e.derivationScheme !== PUBLIC_AUDIENCE_DERIVATION_SCHEME);
      const invalidRootEncryptions: DwnEncryption[] = [
        // 1. Missing encryption.publicAudience
        { algorithm: baseEnc.algorithm, initializationVector: baseEnc.initializationVector, keyEncryption: withoutSelfWrap },
        // 2. Wrong sealedPrivateKey.keyId
        {
          ...baseEnc,
          publicAudience: {
            ...validPage.publicAudience,
            sealedPrivateKey: { ...validPage.publicAudience.sealedPrivateKey, keyId: wrongKeyId },
          },
        },
        // 3. Missing self-wrap
        { ...baseEnc, keyEncryption: withoutSelfWrap },
      ];
      for (const encryption of invalidRootEncryptions) {
        const tampered = await makeTamperedRoot(encryption);
        const reply = await dwn.processMessage(alice.did, tampered.message, { dataStream: DataStream.fromBytes(validPage.ciphertext) });
        expect(reply.status.code).toBe(400);
        expect(reply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationEncryptionPublicAudienceInvalid);
      }

      // Admit valid page1 & page2 for member checks.
      expect((await dwn.processMessage(alice.did, validPage.message, { dataStream: validPage.dataStream })).status.code).toBe(202);
      const page2 = await helpers.admitPage(alice, {
        author: alice, definition, modulePath: 'notebook/page', parentContextId: notebook.contextId, roleAudiences,
      });

      const page1Wrap = createPublicAudienceWrapInput({
        keyId         : validPage.publicAudience.keyId,
        module        : definition.module,
        publicKey     : validPage.publicAudience.publicKeyJwk,
        rootContextId : validPage.message.contextId,
        rootPath      : 'notebook/page',
      });
      const page2Wrap = createPublicAudienceWrapInput({
        keyId         : page2.publicAudience.keyId,
        module        : definition.module,
        publicKey     : page2.publicAudience.publicKeyJwk,
        rootContextId : page2.message.contextId,
        rootPath      : 'notebook/page',
      });
      const invalidMemberCases: Array<[Promise<{ dataStream: ReadableStream<Uint8Array>; message: RecordsWrite['message'] }>, DwnErrorCode]> = [
        // 4. Member missing publicAudience wrap
        [buildPublicAudienceMemberWrite({ author: alice, definition, modulePath: 'notebook/page/delta', parentPage: validPage.message, publicAudienceOverride: [], roleAudiences }), DwnErrorCode.ModuleAuthorizationEncryptionPublicAudienceInvalid],
        // 5. Member with wrong-page rootContextId
        [buildPublicAudienceMemberWrite({ author: alice, definition, modulePath: 'notebook/page/delta', parentPage: validPage.message, publicAudienceOverride: [{ ...page1Wrap, rootContextId: page2.message.contextId }], roleAudiences }), DwnErrorCode.ModuleAuthorizationEncryptionPublicAudienceInvalid],
        // 6. Member with duplicate publicAudience wraps (different roots)
        [buildPublicAudienceMemberWrite({ author: alice, definition, modulePath: 'notebook/page/delta', parentPage: validPage.message, publicAudienceOverride: [page1Wrap, page2Wrap], roleAudiences }), DwnErrorCode.ModuleAuthorizationEncryptionPublicAudienceInvalid],
        // 7. Member key substitution (valid rootContextId, wrong keyId)
        [buildPublicAudienceMemberWrite({ author: alice, definition, modulePath: 'notebook/page/delta', parentPage: validPage.message, publicAudienceOverride: [{ ...page1Wrap, keyId: wrongKeyId, publicKey: wrongPub }], roleAudiences }), DwnErrorCode.ModuleAuthorizationEncryptionPublicAudienceParentKeyMismatch],
        // 8. Member with published: true (even with valid publicAudience + disclosedAudienceKey)
        [buildPublicAudienceRootWrite({ author: alice, definition, modulePath: 'notebook/page/delta', parentContextId: validPage.message.contextId, published: true, roleAudiences }), DwnErrorCode.ModuleAuthorizationEncryptedPublishNotAllowed],
        // 9. Member carrying encryption.publicAudience
        [buildPublicAudienceRootWrite({ author: alice, definition, modulePath: 'notebook/page/delta', parentContextId: validPage.message.contextId, roleAudiences }), DwnErrorCode.ModuleAuthorizationEncryptionPublicAudienceInvalid],
        // 10. Unlisted encrypted sibling (privateNote) with publicAudience bundle or wrap
        [buildPublicAudienceRootWrite({ author: alice, definition, modulePath: 'notebook/page/privateNote', parentContextId: validPage.message.contextId }), DwnErrorCode.ModuleAuthorizationEncryptionPublicAudienceInvalid],
        [buildPublicAudienceMemberWrite({ author: alice, definition, modulePath: 'notebook/page/privateNote', parentPage: validPage.message }), DwnErrorCode.ModuleAuthorizationEncryptionPublicAudienceInvalid],
      ];

      for (const [fixturePromise, expectedCode] of invalidMemberCases) {
        const fixture = await fixturePromise;
        const reply = await dwn.processMessage(alice.did, fixture.message, { dataStream: fixture.dataStream });
        expect(reply.status.code).toBe(400);
        expect(reply.status.detail).toContain(expectedCode);
      }
    });

    it('should enforce immutable publicAudience and strict metadata-only update invariants', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const { definition } = await setupNotesdPublicAudienceNotebook(dwn, alice);
      const rootPathPublicKey = getRuleSetAtPath('standaloneDoc', definition.structure)!.$keyAgreement!.publicKeyJwk;
      const rootPathKeyId = await Encryption.getKeyId(rootPathPublicKey);

      const doc = await helpers.admitPage(alice, { author: alice, definition, modulePath: 'standaloneDoc' });

      // 1. Replacement update re-sealing publicAudience (same keypair, fresh ephemeral key) -> 400 ImmutablePropertyChanged.
      const resealed = await Encryption.wrapSeal({
        privateKeyBytes : doc.audiencePrivateKeyBytes,
        keyInput        : {
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          audienceKeyId    : doc.publicAudience.keyId,
          derivationScheme : PUBLIC_AUDIENCE_SEAL_DERIVATION_SCHEME,
          keyId            : rootPathKeyId,
          module           : definition.module,
          publicKey        : rootPathPublicKey,
          rootContextId    : doc.message.contextId,
          rootPath         : 'standaloneDoc',
        },
      });
      const changedBundle = await buildPublicAudienceRootReplacement({
        definition,
        plaintext      : TestDataGenerator.randomBytes(24),
        publicAudience : { ...doc.publicAudience, sealedPrivateKey: resealed },
        signer         : alice,
        sourceMessage  : doc.message,
      });
      const changedBundleReply = await dwn.processMessage(alice.did, changedBundle.message, { dataStream: changedBundle.dataStream });
      expect(changedBundleReply.status.code).toBe(400);
      expect(changedBundleReply.status.detail).toContain(DwnErrorCode.RecordsWriteImmutablePropertyChanged);

      // 2. Dataless metadata-only update mutating initializationVector -> 400.
      await Time.minimalSleep();
      const ivTamperDataless = await RecordsWrite.createFrom({
        encryption          : { ...doc.message.encryption!, initializationVector: Encoder.bytesToBase64Url(TestDataGenerator.randomBytes(16)) },
        recordsWriteMessage : doc.message,
        signer              : Jws.createSigner(alice),
      });
      const ivTamperReply = await dwn.processMessage(alice.did, ivTamperDataless.message);
      expect(ivTamperReply.status.code).toBe(400);
      expect(ivTamperReply.status.detail).toContain(DwnErrorCode.RecordsWriteEncryptionMetadataMutationNotAllowed);

      // 3. Body-bearing same-dataCid update mutating IV -> 400.
      await Time.minimalSleep();
      const ivTamperBody = await RecordsWrite.createFrom({
        data                : doc.ciphertext,
        encryption          : { ...doc.message.encryption!, initializationVector: Encoder.bytesToBase64Url(TestDataGenerator.randomBytes(16)) },
        recordsWriteMessage : doc.message,
        signer              : Jws.createSigner(alice),
      });
      const ivTamperBodyReply = await dwn.processMessage(alice.did, ivTamperBody.message, { dataStream: DataStream.fromBytes(doc.ciphertext) });
      expect(ivTamperBodyReply.status.code).toBe(400);
      expect(ivTamperBodyReply.status.detail).toContain(DwnErrorCode.RecordsWriteEncryptionMetadataMutationNotAllowed);

      // 4. Published metadata-only update flipping an unclamped X25519 scalar bit -> 400.
      const publishedMessage = await helpers.publishPage(alice, doc.message);

      const flippedBytes = new Uint8Array(doc.audiencePrivateKeyBytes);
      flippedBytes[0] ^= 0x01; // X25519 clamps low 3 bits of byte 0, so same public key but different string.
      await Time.minimalSleep();
      const flippedUpdate = await RecordsWrite.createFrom({
        encryption          : { ...publishedMessage.encryption!, disclosedAudienceKey: Encoder.bytesToBase64Url(flippedBytes) },
        published           : true,
        recordsWriteMessage : publishedMessage,
        signer              : Jws.createSigner(alice),
      });
      const flippedReply = await dwn.processMessage(alice.did, flippedUpdate.message);
      expect(flippedReply.status.code).toBe(400);
      expect(flippedReply.status.detail).toContain(DwnErrorCode.RecordsWriteEncryptionMetadataMutationNotAllowed);

      // 5. Zero-byte replacement update with new IV/CEK (same empty dataCid) is allowed.
      const emptyDoc = await helpers.admitPage(alice, {
        author: alice, definition, modulePath: 'standaloneDoc', plaintext: new Uint8Array(0),
      });

      const emptyReplacement = await buildPublicAudienceRootReplacement({
        definition, plaintext: new Uint8Array(0), signer: alice, sourceMessage: emptyDoc.message,
      });
      expect((await dwn.processMessage(alice.did, emptyReplacement.message, { dataStream: emptyReplacement.dataStream })).status.code).toBe(202);

      // 6. External-data (>30 KB) dataless metadata tamper rejects before DataStore.associate (no leaked owner ref).
      const largeDoc = await helpers.admitPage(alice, {
        author     : alice,
        definition,
        modulePath : 'standaloneDoc',
        plaintext  : TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 1024),
      });
      const associateSpy = typeof dataStore.associate === 'function' ? sinon.spy(dataStore, 'associate') : undefined;
      await Time.minimalSleep();
      const largeTamper = await RecordsWrite.createFrom({
        encryption          : { ...largeDoc.message.encryption!, initializationVector: Encoder.bytesToBase64Url(TestDataGenerator.randomBytes(16)) },
        recordsWriteMessage : largeDoc.message,
        signer              : Jws.createSigner(alice),
      });
      const largeTamperReply = await dwn.processMessage(alice.did, largeTamper.message);
      expect(largeTamperReply.status.code).toBe(400);
      expect(largeTamperReply.status.detail).toContain(DwnErrorCode.RecordsWriteEncryptionMetadataMutationNotAllowed);
      if (associateSpy !== undefined) {
        expect(associateSpy.callCount).toBe(0);
      }

      await Time.minimalSleep();
      const deleteLarge = await RecordsDelete.create({ recordId: largeDoc.message.recordId, signer: Jws.createSigner(alice) });
      expect((await dwn.processMessage(alice.did, deleteLarge.message)).status.code).toBe(202);
      expect(await dataStore.get(alice.did, largeDoc.message.recordId, largeDoc.message.descriptor.dataCid)).toBeUndefined();
    });

    it('should support dataless initial page, soft-deleted parent replay, replication classifications, and parentless validateStoredInitialWrite', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();
      const { definition, notebook, roleAudiences } = await setupNotesdPublicAudienceNotebook(dwn, alice);
      const pageBase = { definition, modulePath: 'notebook/page', parentContextId: notebook.contextId, roleAudiences };

      // 1. Dataless initial page (204) still allows member write referencing its publicAudience.keyId.
      const datalessPage = await buildPublicAudienceRootWrite({ ...pageBase, author: alice });
      expect((await dwn.processMessage(alice.did, datalessPage.message)).status.code).toBe(204);

      await helpers.admitMember(alice, {
        author: alice, definition, modulePath: 'notebook/page/delta', parentPage: datalessPage.message, roleAudiences,
      });

      // 2. Soft-deleted parent still allows replaying a valid member referencing its retained initial write.
      const softDeletePage = await helpers.admitPage(alice, { ...pageBase, author: alice });

      await Time.minimalSleep();
      const softDelete = await RecordsDelete.create({ recordId: softDeletePage.message.recordId, signer: Jws.createSigner(alice) });
      expect((await dwn.processMessage(alice.did, softDelete.message)).status.code).toBe(202);

      await helpers.admitMember(alice, {
        author: alice, definition, modulePath: 'notebook/page/delta', parentPage: softDeletePage.message, roleAudiences,
      });

      // 3. Missing parent preserves ModuleAuthorizationParentRecordNotFound & replication Incomplete classification.
      const missingParentPage = await buildPublicAudienceRootWrite({ ...pageBase, author: alice });
      const orphanDelta = await buildPublicAudienceMemberWrite({
        author: alice, definition, modulePath: 'notebook/page/delta', parentPage: missingParentPage.message, roleAudiences,
      });
      const missingReply = await dwn.processMessage(alice.did, orphanDelta.message, { dataStream: orphanDelta.dataStream });
      expect(missingReply.status.code).toBe(400);
      expect(missingReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationParentRecordNotFound);
      expect(replicationApplyResultFromReply(orphanDelta.message, missingReply)).toEqual({
        kind    : 'Incomplete',
        missing : [{ type: 'Parent', module: definition.module, recordId: missingParentPage.message.recordId }],
      });

      // 4. Pruned parent also preserves ModuleAuthorizationParentRecordNotFound (never ParentKeyMismatch).
      const prunedPage = await helpers.admitPage(alice, { ...pageBase, author: alice });
      await Time.minimalSleep();
      const pruneDelete = await RecordsDelete.create({ prune: true, recordId: prunedPage.message.recordId, signer: Jws.createSigner(alice) });
      expect((await dwn.processMessage(alice.did, pruneDelete.message)).status.code).toBe(202);

      const deltaOnPruned = await buildPublicAudienceMemberWrite({
        author: alice, definition, modulePath: 'notebook/page/delta', parentPage: prunedPage.message, roleAudiences,
      });
      const prunedReply = await dwn.processMessage(alice.did, deltaOnPruned.message, { dataStream: deltaOnPruned.dataStream });
      expect(prunedReply.status.code).toBe(400);
      expect(prunedReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationParentRecordNotFound);

      // 5. validateStoredInitialWrite succeeds for orphanDelta with absent parent (never causes destructive purge!).
      const reader = new StoreValidationStateReader({ dataStore, messageStore });
      await expect(ModuleAuthorization.validateStoredInitialWrite(alice.did, orphanDelta.recordsWrite, reader)).resolves.toBeUndefined();

      // 6. validateStoredInitialWrite rejects a non-tenant-authored $publishable root as config-invalid.
      const bobRoot = await buildPublicAudienceRootWrite({ ...pageBase, author: bob });
      await expect(ModuleAuthorization.validateStoredInitialWrite(alice.did, bobRoot.recordsWrite, reader))
        .rejects.toThrow(DwnErrorCode.ModuleAuthorizationPublishableRootAuthorNotTenant);
    });
  });
}
