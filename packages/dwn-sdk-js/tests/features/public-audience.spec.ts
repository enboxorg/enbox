import type { DidResolver } from '@enbox/dids';
import type { X25519KeyEncryptionInput } from '../../src/utils/encryption.js';
import type { DataStore, EventLog, MessageStore, ResumableTaskStore } from '../../src/index.js';
import type { PrivateKeyJwk, PublicKeyJwk } from '../../src/types/jose-types.js';

import { X25519 } from '@enbox/crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';

import { ArrayUtility } from '../../src/utils/array.js';
import { DataStream } from '../../src/utils/data-stream.js';
import { Encoder } from '../../src/utils/encoder.js';
import { Jws } from '../../src/utils/jws.js';
import { KeyDerivationScheme } from '../../src/utils/hd-key.js';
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
  buildPublicAudienceRootWrite,
  buildPublishRootUpdate,
  buildWithdrawRootUpdate,
  setupNotesdPublicAudienceNotebook,
} from '../utils/public-audience-test-helpers.js';
import {
  ContentEncryptionAlgorithm,
  Encryption,
  KeyAgreementAlgorithm,
  PUBLIC_AUDIENCE_DERIVATION_SCHEME,
  PUBLIC_AUDIENCE_SEAL_DERIVATION_SCHEME,
  ROLE_AUDIENCE_DERIVATION_SCHEME,
} from '../../src/utils/encryption.js';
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

export function testPublicAudience(): void {
  describe('Public Audience ($publishable + $publicAudience)', () => {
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

    it('should support standalone $publishable root private -> publish -> decryptPublic -> withdraw -> replacement update', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const { definition } = await setupNotesdPublicAudienceNotebook(dwn, alice);

      const initialPlaintext = Encoder.objectToBytes({ doc: 'v1-secret' });
      const doc = await buildPublicAudienceRootWrite({
        author     : alice,
        definition,
        modulePath : 'standaloneDoc',
        plaintext  : initialPlaintext,
      });
      expect((await dwn.processMessage(alice.did, doc.message, { dataStream: doc.dataStream })).status.code).toBe(202);
      expect(Records.getDisclosedAudienceKeyBytes(doc.message)).toBeUndefined();
      await expect(Records.decryptPublic(doc.message, DataStream.fromBytes(doc.ciphertext)))
        .rejects.toThrow(DwnErrorCode.RecordsDecryptDisclosedAudienceKeyMissing);

      // Publish in a single dataless write by unsealing the sealed public-audience private key.
      const published = await buildPublishRootUpdate({ sourceMessage: doc.message, tenant: alice });
      expect((await dwn.processMessage(alice.did, published.recordsWrite.message)).status.code).toBe(202);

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
      await Time.minimalSleep();
      const v2Plaintext = Encoder.objectToBytes({ doc: 'v2-public' });
      const v2Cek = TestDataGenerator.randomBytes(32);
      const v2Iv = TestDataGenerator.randomBytes(16);
      const v2Ciphertext = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, v2Cek, v2Iv, v2Plaintext);
      const rootRuleSet = getRuleSetAtPath('standaloneDoc', definition.structure)!;
      const v2Write = await RecordsWrite.createFrom({
        data            : v2Ciphertext,
        encryptionInput : {
          disclosedAudienceKey : published.disclosedAudienceKey,
          initializationVector : v2Iv,
          key                  : v2Cek,
          keyEncryptionInputs  : [
            {
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              derivationScheme : KeyDerivationScheme.ModulePath,
              keyId            : await Encryption.getKeyId(rootRuleSet.$keyAgreement!.publicKeyJwk),
              publicKey        : rootRuleSet.$keyAgreement!.publicKeyJwk,
            },
            {
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              derivationScheme : PUBLIC_AUDIENCE_DERIVATION_SCHEME,
              keyId            : doc.audienceKeyId,
              module           : definition.module,
              publicKey        : doc.audiencePublicKey,
              rootContextId    : doc.message.contextId,
              rootPath         : 'standaloneDoc',
            },
          ],
          publicAudience: doc.publicAudience,
        },
        published           : true,
        recordsWriteMessage : withdrawn.message,
        signer              : Jws.createSigner(alice),
      });
      expect((await dwn.processMessage(alice.did, v2Write.message, { dataStream: DataStream.fromBytes(v2Ciphertext) })).status.code).toBe(202);

      const decryptedV2 = await DataStream.toBytes(
        await Records.decryptPublic(v2Write.message, DataStream.fromBytes(v2Ciphertext))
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

      // Tenant creates private page under notebook.
      const pagePlaintext = Encoder.objectToBytes({ title: 'Architecture Notes' });
      const page = await buildPublicAudienceRootWrite({
        author          : alice,
        definition,
        modulePath      : 'notebook/page',
        parentContextId : notebook.contextId,
        plaintext       : pagePlaintext,
        roleAudiences,
      });
      expect((await dwn.processMessage(alice.did, page.message, { dataStream: page.dataStream })).status.code).toBe(202);

      // Editor writes immutable delta & attachment wrapped to page's publicAudience key.
      const delta1Plaintext = Encoder.stringToBytes('crdt-delta-1');
      const delta1 = await buildPublicAudienceMemberWrite({
        author     : carolEditor,
        definition,
        modulePath : 'notebook/page/delta',
        moduleRole : 'notebook/editor',
        parentPage : page.message,
        plaintext  : delta1Plaintext,
        roleAudiences,
      });
      expect((await dwn.processMessage(alice.did, delta1.message, { dataStream: delta1.dataStream })).status.code).toBe(202);

      const attachmentPlaintext = Encoder.stringToBytes('png-binary-bytes');
      const attachment = await buildPublicAudienceMemberWrite({
        author     : carolEditor,
        definition,
        modulePath : 'notebook/page/attachment',
        moduleRole : 'notebook/editor',
        parentPage : page.message,
        plaintext  : attachmentPlaintext,
        roleAudiences,
      });
      expect((await dwn.processMessage(alice.did, attachment.message, { dataStream: attachment.dataStream })).status.code).toBe(202);

      // Admin writes $squash: true delta snapshot.
      await Time.minimalSleep();
      const squashPlaintext = Encoder.stringToBytes('crdt-squashed-snapshot');
      const deltaSquash = await buildPublicAudienceMemberWrite({
        author     : bobAdmin,
        definition,
        modulePath : 'notebook/page/delta',
        moduleRole : 'notebook/admin',
        parentPage : page.message,
        plaintext  : squashPlaintext,
        roleAudiences,
        squash     : true,
      });
      expect((await dwn.processMessage(alice.did, deltaSquash.message, { dataStream: deltaSquash.dataStream })).status.code).toBe(202);

      // Tenant publishes page in a single dataless write; reader decrypts page + delta snapshot + attachment.
      const published = await buildPublishRootUpdate({ sourceMessage: page.message, tenant: alice });
      expect((await dwn.processMessage(alice.did, published.recordsWrite.message)).status.code).toBe(202);

      const audienceKey = Records.getDisclosedAudienceKeyBytes(published.recordsWrite.message)!;
      expect(audienceKey).toBeInstanceOf(Uint8Array);
      expect(audienceKey.byteLength).toBe(32);

      const decryptedPage = await DataStream.toBytes(
        await Records.decryptPublic(published.recordsWrite.message, DataStream.fromBytes(page.ciphertext))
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

      // Withdraw page.
      const withdrawn = await buildWithdrawRootUpdate({ sourceMessage: published.recordsWrite.message, tenant: alice });
      expect((await dwn.processMessage(alice.did, withdrawn.message)).status.code).toBe(202);
    });

    it('should allow tenant authorDelegatedGrant (respecting publication condition) and reject non-owner root writes', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const delegate = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();

      const { definition, notebook, roleAudiences } = await setupNotesdPublicAudienceNotebook(dwn, alice);

      // 1. Authorized tenant authorDelegatedGrant (publication allowed).
      const allowedGrant = await TestDataGenerator.generateGrantCreate({
        author    : alice,
        delegated : true,
        grantedTo : delegate,
        scope     : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: definition.module },
      });
      const delegatedPage = await buildPublicAudienceRootWrite({
        author          : alice,
        definition,
        delegatedGrant  : allowedGrant.dataEncodedMessage,
        modulePath      : 'notebook/page',
        parentContextId : notebook.contextId,
        roleAudiences,
        signer          : delegate,
      });
      expect((await dwn.processMessage(alice.did, delegatedPage.message, { dataStream: delegatedPage.dataStream })).status.code).toBe(202);

      const delegatedPublish = await buildPublishRootUpdate({
        delegatedGrant : allowedGrant.dataEncodedMessage,
        signer         : delegate,
        sourceMessage  : delegatedPage.message,
        tenant         : alice,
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
        author          : alice,
        definition,
        delegatedGrant  : prohibitedGrant.dataEncodedMessage,
        modulePath      : 'notebook/page',
        parentContextId : notebook.contextId,
        roleAudiences,
        signer          : delegate,
      });
      expect((await dwn.processMessage(alice.did, privatePage.message, { dataStream: privatePage.dataStream })).status.code).toBe(202);

      const prohibitedPublish = await buildPublishRootUpdate({
        delegatedGrant : prohibitedGrant.dataEncodedMessage,
        signer         : delegate,
        sourceMessage  : privatePage.message,
        tenant         : alice,
      });
      const prohibitedReply = await dwn.processMessage(alice.did, prohibitedPublish.recordsWrite.message);
      expect(prohibitedReply.status.code).toBe(401);
      expect(prohibitedReply.status.detail).toContain(DwnErrorCode.RecordsGrantAuthorizationConditionPublicationProhibited);

      // 3. Non-owner direct write -> 401 ModuleAuthorizationPublishableRootAuthorNotTenant.
      const bobDirect = await buildPublicAudienceRootWrite({
        author          : bob,
        definition,
        modulePath      : 'notebook/page',
        parentContextId : notebook.contextId,
        roleAudiences,
      });
      const bobDirectReply = await dwn.processMessage(alice.did, bobDirect.message, { dataStream: bobDirect.dataStream });
      expect(bobDirectReply.status.code).toBe(401);
      expect(bobDirectReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationPublishableRootAuthorNotTenant);

      // 4. Non-owner with direct permissionGrantId -> 401 ModuleAuthorizationPublishableRootAuthorNotTenant.
      const bobGrant = await TestDataGenerator.generateGrantCreate({
        author    : alice,
        grantedTo : bob,
        scope     : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: definition.module },
      });
      expect((await dwn.processMessage(alice.did, bobGrant.message, { dataStream: bobGrant.dataStream })).status.code).toBe(202);

      const bobWithGrant = await buildPublicAudienceRootWrite({
        author            : bob,
        definition,
        modulePath        : 'notebook/page',
        parentContextId   : notebook.contextId,
        permissionGrantId : bobGrant.message.recordId,
        roleAudiences,
      });
      const bobGrantReply = await dwn.processMessage(alice.did, bobWithGrant.message, { dataStream: bobWithGrant.dataStream });
      expect(bobGrantReply.status.code).toBe(401);
      expect(bobGrantReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationPublishableRootAuthorNotTenant);

      // 5. Non-owner with ownerSignature by tenant -> 401 ModuleAuthorizationPublishableRootAuthorNotTenant.
      const bobWithOwnerSig = await buildPublicAudienceRootWrite({
        author          : bob,
        definition,
        modulePath      : 'notebook/page',
        parentContextId : notebook.contextId,
        roleAudiences,
      });
      await bobWithOwnerSig.recordsWrite.signAsOwner(Jws.createSigner(alice));
      const ownerSigReply = await dwn.processMessage(alice.did, bobWithOwnerSig.recordsWrite.message, { dataStream: bobWithOwnerSig.dataStream });
      expect(ownerSigReply.status.code).toBe(401);
      expect(ownerSigReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationPublishableRootAuthorNotTenant);

      // 6. Non-owner with ownerDelegatedGrant by tenant -> 401 ModuleAuthorizationPublishableRootAuthorNotTenant.
      const bobWithOwnerDelegate = await buildPublicAudienceRootWrite({
        author          : bob,
        definition,
        modulePath      : 'notebook/page',
        parentContextId : notebook.contextId,
        roleAudiences,
      });
      await bobWithOwnerDelegate.recordsWrite.signAsOwnerDelegate(Jws.createSigner(delegate), allowedGrant.dataEncodedMessage);
      const ownerDelReply = await dwn.processMessage(
        alice.did, bobWithOwnerDelegate.recordsWrite.message, { dataStream: bobWithOwnerDelegate.dataStream }
      );
      expect(ownerDelReply.status.code).toBe(401);
      expect(ownerDelReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationPublishableRootAuthorNotTenant);
    });

    it('should reject invalid root, member, and non-member publicAudience admission payloads', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const { definition, notebook, roleAudiences } = await setupNotesdPublicAudienceNotebook(dwn, alice);

      const pageRuleSet = getRuleSetAtPath('notebook/page', definition.structure)!;
      const pagePathPublicKey = pageRuleSet.$keyAgreement!.publicKeyJwk;
      const pagePathKeyId = await Encryption.getKeyId(pagePathPublicKey);
      const roleInputs: X25519KeyEncryptionInput[] = roleAudiences.map((a): X25519KeyEncryptionInput => ({
        algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
        derivationScheme : ROLE_AUDIENCE_DERIVATION_SCHEME,
        keyId            : a.keyId,
        module           : a.module,
        publicKey        : a.publicKey,
        rolePath         : a.rolePath,
      }));

      // 1. Root missing encryption.publicAudience -> 400 ModuleAuthorizationEncryptionPublicAudienceInvalid.
      const rawData = TestDataGenerator.randomBytes(16);
      const missingBundle = await RecordsWrite.create({
        data            : rawData,
        dataFormat      : 'application/json',
        encryptionInput : {
          initializationVector : TestDataGenerator.randomBytes(16),
          key                  : TestDataGenerator.randomBytes(32),
          keyEncryptionInputs  : [
            {
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              derivationScheme : KeyDerivationScheme.ModulePath,
              keyId            : pagePathKeyId,
              publicKey        : pagePathPublicKey,
            },
            ...roleInputs,
          ],
        },
        module          : definition.module,
        modulePath      : 'notebook/page',
        parentContextId : notebook.contextId,
        schema          : 'https://notesd.example/schemas/page',
        signer          : Jws.createSigner(alice),
      });
      const missingBundleReply = await dwn.processMessage(alice.did, missingBundle.message, { dataStream: DataStream.fromBytes(rawData) });
      expect(missingBundleReply.status.code).toBe(400);
      expect(missingBundleReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationEncryptionPublicAudienceInvalid);

      // 2. Root with wrong sealedPrivateKey.keyId (sealed to wrong key) -> 400 ModuleAuthorizationEncryptionPublicAudienceInvalid.
      const wrongKey = await X25519.generateKey() as PrivateKeyJwk;
      const wrongPub = await X25519.getPublicKey({ key: wrongKey }) as PublicKeyJwk;
      const wrongKeyId = await Encryption.getKeyId(wrongPub);
      const validPage = await buildPublicAudienceRootWrite({
        author: alice, definition, modulePath: 'notebook/page', parentContextId: notebook.contextId, roleAudiences,
      });
      const wrongSealPage = await RecordsWrite.create({
        data       : validPage.ciphertext,
        dataFormat : 'application/json',
        encryption : {
          ...validPage.message.encryption!,
          publicAudience: {
            ...validPage.publicAudience,
            sealedPrivateKey: { ...validPage.publicAudience.sealedPrivateKey, keyId: wrongKeyId },
          },
        },
        module          : definition.module,
        modulePath      : 'notebook/page',
        parentContextId : notebook.contextId,
        schema          : 'https://notesd.example/schemas/page',
        signer          : Jws.createSigner(alice),
      });
      const wrongSealReply = await dwn.processMessage(alice.did, wrongSealPage.message, { dataStream: DataStream.fromBytes(validPage.ciphertext) });
      expect(wrongSealReply.status.code).toBe(400);
      expect(wrongSealReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationEncryptionPublicAudienceInvalid);

      // 3. Root missing self-wrap -> 400 ModuleAuthorizationEncryptionPublicAudienceInvalid.
      const noSelfWrapPage = await RecordsWrite.create({
        data       : validPage.ciphertext,
        dataFormat : 'application/json',
        encryption : {
          ...validPage.message.encryption!,
          keyEncryption: validPage.message.encryption!.keyEncryption.filter(
            (e): boolean => e.derivationScheme !== PUBLIC_AUDIENCE_DERIVATION_SCHEME
          ),
        },
        module          : definition.module,
        modulePath      : 'notebook/page',
        parentContextId : notebook.contextId,
        schema          : 'https://notesd.example/schemas/page',
        signer          : Jws.createSigner(alice),
      });
      const noSelfWrapReply = await dwn.processMessage(alice.did, noSelfWrapPage.message, { dataStream: DataStream.fromBytes(validPage.ciphertext) });
      expect(noSelfWrapReply.status.code).toBe(400);
      expect(noSelfWrapReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationEncryptionPublicAudienceInvalid);

      // Admit valid page1 & page2 for member checks.
      expect((await dwn.processMessage(alice.did, validPage.message, { dataStream: validPage.dataStream })).status.code).toBe(202);
      const page2 = await buildPublicAudienceRootWrite({
        author: alice, definition, modulePath: 'notebook/page', parentContextId: notebook.contextId, roleAudiences,
      });
      expect((await dwn.processMessage(alice.did, page2.message, { dataStream: page2.dataStream })).status.code).toBe(202);

      // 4. Member missing publicAudience wrap -> 400 ModuleAuthorizationEncryptionPublicAudienceInvalid.
      const memberMissingWrap = await buildPublicAudienceMemberWrite({
        author: alice, definition, modulePath: 'notebook/page/delta', parentPage: validPage.message, publicAudienceOverride: [], roleAudiences,
      });
      const missingWrapReply = await dwn.processMessage(alice.did, memberMissingWrap.message, { dataStream: memberMissingWrap.dataStream });
      expect(missingWrapReply.status.code).toBe(400);
      expect(missingWrapReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationEncryptionPublicAudienceInvalid);

      // 5. Member with wrong-page rootContextId -> 400 ModuleAuthorizationEncryptionPublicAudienceInvalid.
      const memberWrongContext = await buildPublicAudienceMemberWrite({
        author                 : alice,
        definition,
        modulePath             : 'notebook/page/delta',
        parentPage             : validPage.message,
        publicAudienceOverride : [{
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          derivationScheme : PUBLIC_AUDIENCE_DERIVATION_SCHEME,
          keyId            : validPage.audienceKeyId,
          module           : definition.module,
          publicKey        : validPage.audiencePublicKey,
          rootContextId    : page2.message.contextId,
          rootPath         : 'notebook/page',
        }],
        roleAudiences,
      });
      const wrongCtxReply = await dwn.processMessage(alice.did, memberWrongContext.message, { dataStream: memberWrongContext.dataStream });
      expect(wrongCtxReply.status.code).toBe(400);
      expect(wrongCtxReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationEncryptionPublicAudienceInvalid);

      // 6. Member with duplicate publicAudience wraps (different roots) -> 400 ModuleAuthorizationEncryptionPublicAudienceInvalid.
      const memberDupWraps = await buildPublicAudienceMemberWrite({
        author                 : alice,
        definition,
        modulePath             : 'notebook/page/delta',
        parentPage             : validPage.message,
        publicAudienceOverride : [
          {
            algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
            derivationScheme : PUBLIC_AUDIENCE_DERIVATION_SCHEME,
            keyId            : validPage.audienceKeyId,
            module           : definition.module,
            publicKey        : validPage.audiencePublicKey,
            rootContextId    : validPage.message.contextId,
            rootPath         : 'notebook/page',
          },
          {
            algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
            derivationScheme : PUBLIC_AUDIENCE_DERIVATION_SCHEME,
            keyId            : page2.audienceKeyId,
            module           : definition.module,
            publicKey        : page2.audiencePublicKey,
            rootContextId    : page2.message.contextId,
            rootPath         : 'notebook/page',
          },
        ],
        roleAudiences,
      });
      const dupWrapReply = await dwn.processMessage(alice.did, memberDupWraps.message, { dataStream: memberDupWraps.dataStream });
      expect(dupWrapReply.status.code).toBe(400);
      expect(dupWrapReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationEncryptionPublicAudienceInvalid);

      // 7. Member key substitution (valid rootContextId, wrong keyId) -> 400 ModuleAuthorizationEncryptionPublicAudienceParentKeyMismatch.
      const memberSubstitutedKey = await buildPublicAudienceMemberWrite({
        author                 : alice,
        definition,
        modulePath             : 'notebook/page/delta',
        parentPage             : validPage.message,
        publicAudienceOverride : [{
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          derivationScheme : PUBLIC_AUDIENCE_DERIVATION_SCHEME,
          keyId            : wrongKeyId,
          module           : definition.module,
          publicKey        : wrongPub,
          rootContextId    : validPage.message.contextId,
          rootPath         : 'notebook/page',
        }],
        roleAudiences,
      });
      const subKeyReply = await dwn.processMessage(alice.did, memberSubstitutedKey.message, { dataStream: memberSubstitutedKey.dataStream });
      expect(subKeyReply.status.code).toBe(400);
      expect(subKeyReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationEncryptionPublicAudienceParentKeyMismatch);

      // 8. Member with published: true (even with valid publicAudience + disclosedAudienceKey) -> 400 ModuleAuthorizationEncryptedPublishNotAllowed.
      const memberPublished = await buildPublicAudienceRootWrite({
        author          : alice,
        definition,
        modulePath      : 'notebook/page/delta',
        parentContextId : validPage.message.contextId,
        published       : true,
        roleAudiences,
      });
      const memberPubReply = await dwn.processMessage(alice.did, memberPublished.message, { dataStream: memberPublished.dataStream });
      expect(memberPubReply.status.code).toBe(400);
      expect(memberPubReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationEncryptedPublishNotAllowed);

      // 9. Member carrying encryption.publicAudience -> 400 ModuleAuthorizationEncryptionPublicAudienceInvalid.
      const memberWithBundle = await buildPublicAudienceRootWrite({
        author          : alice,
        definition,
        modulePath      : 'notebook/page/delta',
        parentContextId : validPage.message.contextId,
        roleAudiences,
      });
      const memberBundleReply = await dwn.processMessage(alice.did, memberWithBundle.message, { dataStream: memberWithBundle.dataStream });
      expect(memberBundleReply.status.code).toBe(400);
      expect(memberBundleReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationEncryptionPublicAudienceInvalid);

      // 10. Unlisted encrypted sibling (privateNote) with publicAudience bundle or wrap -> 400.
      const unlistedWithBundle = await buildPublicAudienceRootWrite({
        author          : alice,
        definition,
        modulePath      : 'notebook/page/privateNote',
        parentContextId : validPage.message.contextId,
      });
      const unlistedBundleReply = await dwn.processMessage(alice.did, unlistedWithBundle.message, { dataStream: unlistedWithBundle.dataStream });
      expect(unlistedBundleReply.status.code).toBe(400);
      expect(unlistedBundleReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationEncryptionPublicAudienceInvalid);

      const unlistedWithWrap = await buildPublicAudienceMemberWrite({
        author     : alice,
        definition,
        modulePath : 'notebook/page/privateNote',
        parentPage : validPage.message,
      });
      const unlistedWrapReply = await dwn.processMessage(alice.did, unlistedWithWrap.message, { dataStream: unlistedWithWrap.dataStream });
      expect(unlistedWrapReply.status.code).toBe(400);
      expect(unlistedWrapReply.status.detail).toContain(DwnErrorCode.ModuleAuthorizationEncryptionPublicAudienceInvalid);
    });

    it('should enforce immutable publicAudience and strict metadata-only update invariants', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const { definition } = await setupNotesdPublicAudienceNotebook(dwn, alice);
      const rootRuleSet = getRuleSetAtPath('standaloneDoc', definition.structure)!;
      const rootPathPublicKey = rootRuleSet.$keyAgreement!.publicKeyJwk;
      const rootPathKeyId = await Encryption.getKeyId(rootPathPublicKey);

      const doc = await buildPublicAudienceRootWrite({
        author     : alice,
        definition,
        modulePath : 'standaloneDoc',
      });
      expect((await dwn.processMessage(alice.did, doc.message, { dataStream: doc.dataStream })).status.code).toBe(202);

      // 1. Replacement update that re-seals publicAudience (same keypair, fresh ephemeral key) -> 400 RecordsWriteImmutablePropertyChanged.
      await Time.minimalSleep();
      const resealed = await Encryption.wrapPublicAudienceSeal({
        privateKeyBytes : doc.audiencePrivateKeyBytes,
        keyInput        : {
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          audienceKeyId    : doc.audienceKeyId,
          derivationScheme : PUBLIC_AUDIENCE_SEAL_DERIVATION_SCHEME,
          keyId            : rootPathKeyId,
          module           : definition.module,
          publicKey        : rootPathPublicKey,
          rootContextId    : doc.message.contextId,
          rootPath         : 'standaloneDoc',
        },
      });
      const newBytes = TestDataGenerator.randomBytes(24);
      const changedBundleUpdate = await RecordsWrite.createFrom({
        data            : newBytes,
        encryptionInput : {
          initializationVector : TestDataGenerator.randomBytes(16),
          key                  : TestDataGenerator.randomBytes(32),
          keyEncryptionInputs  : [
            {
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              derivationScheme : KeyDerivationScheme.ModulePath,
              keyId            : rootPathKeyId,
              publicKey        : rootPathPublicKey,
            },
            {
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              derivationScheme : PUBLIC_AUDIENCE_DERIVATION_SCHEME,
              keyId            : doc.audienceKeyId,
              module           : definition.module,
              publicKey        : doc.audiencePublicKey,
              rootContextId    : doc.message.contextId,
              rootPath         : 'standaloneDoc',
            },
          ],
          publicAudience: { ...doc.publicAudience, sealedPrivateKey: resealed },
        },
        recordsWriteMessage : doc.message,
        signer              : Jws.createSigner(alice),
      });
      const changedBundleReply = await dwn.processMessage(alice.did, changedBundleUpdate.message, { dataStream: DataStream.fromBytes(newBytes) });
      expect(changedBundleReply.status.code).toBe(400);
      expect(changedBundleReply.status.detail).toContain(DwnErrorCode.RecordsWriteImmutablePropertyChanged);

      // 2. Dataless metadata-only update mutating initializationVector -> 400 RecordsWriteEncryptionMetadataMutationNotAllowed.
      await Time.minimalSleep();
      const ivTamperDataless = await RecordsWrite.createFrom({
        encryption: {
          ...doc.message.encryption!,
          initializationVector: Encoder.bytesToBase64Url(TestDataGenerator.randomBytes(16)),
        },
        recordsWriteMessage : doc.message,
        signer              : Jws.createSigner(alice),
      });
      const ivTamperReply = await dwn.processMessage(alice.did, ivTamperDataless.message);
      expect(ivTamperReply.status.code).toBe(400);
      expect(ivTamperReply.status.detail).toContain(DwnErrorCode.RecordsWriteEncryptionMetadataMutationNotAllowed);

      // 3. Body-bearing same-dataCid update mutating IV -> 400 RecordsWriteEncryptionMetadataMutationNotAllowed.
      await Time.minimalSleep();
      const ivTamperBody = await RecordsWrite.createFrom({
        data       : doc.ciphertext,
        encryption : {
          ...doc.message.encryption!,
          initializationVector: Encoder.bytesToBase64Url(TestDataGenerator.randomBytes(16)),
        },
        recordsWriteMessage : doc.message,
        signer              : Jws.createSigner(alice),
      });
      const ivTamperBodyReply = await dwn.processMessage(alice.did, ivTamperBody.message, { dataStream: DataStream.fromBytes(doc.ciphertext) });
      expect(ivTamperBodyReply.status.code).toBe(400);
      expect(ivTamperBodyReply.status.detail).toContain(DwnErrorCode.RecordsWriteEncryptionMetadataMutationNotAllowed);

      // 4. Published metadata-only update flipping an unclamped X25519 scalar bit -> 400.
      const published = await buildPublishRootUpdate({ sourceMessage: doc.message, tenant: alice });
      expect((await dwn.processMessage(alice.did, published.recordsWrite.message)).status.code).toBe(202);

      const flippedBytes = new Uint8Array(doc.audiencePrivateKeyBytes);
      flippedBytes[0] ^= 0x01; // X25519 clamps low 3 bits of byte 0, so same public key but different string.
      await Time.minimalSleep();
      const flippedUpdate = await RecordsWrite.createFrom({
        encryption: {
          ...published.recordsWrite.message.encryption!,
          disclosedAudienceKey: Encoder.bytesToBase64Url(flippedBytes),
        },
        published           : true,
        recordsWriteMessage : published.recordsWrite.message,
        signer              : Jws.createSigner(alice),
      });
      const flippedReply = await dwn.processMessage(alice.did, flippedUpdate.message);
      expect(flippedReply.status.code).toBe(400);
      expect(flippedReply.status.detail).toContain(DwnErrorCode.RecordsWriteEncryptionMetadataMutationNotAllowed);

      // 5. Zero-byte replacement update with new IV/CEK (same empty dataCid) is allowed.
      const emptyDoc = await buildPublicAudienceRootWrite({
        author     : alice,
        definition,
        modulePath : 'standaloneDoc',
        plaintext  : new Uint8Array(0),
      });
      expect((await dwn.processMessage(alice.did, emptyDoc.message, { dataStream: emptyDoc.dataStream })).status.code).toBe(202);

      await Time.minimalSleep();
      const emptyReplacement = await RecordsWrite.createFrom({
        data            : new Uint8Array(0),
        encryptionInput : {
          initializationVector : TestDataGenerator.randomBytes(16),
          key                  : TestDataGenerator.randomBytes(32),
          keyEncryptionInputs  : [
            {
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              derivationScheme : KeyDerivationScheme.ModulePath,
              keyId            : rootPathKeyId,
              publicKey        : rootPathPublicKey,
            },
            {
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              derivationScheme : PUBLIC_AUDIENCE_DERIVATION_SCHEME,
              keyId            : emptyDoc.audienceKeyId,
              module           : definition.module,
              publicKey        : emptyDoc.audiencePublicKey,
              rootContextId    : emptyDoc.message.contextId,
              rootPath         : 'standaloneDoc',
            },
          ],
          publicAudience: emptyDoc.publicAudience,
        },
        recordsWriteMessage : emptyDoc.message,
        signer              : Jws.createSigner(alice),
      });
      const emptyReplacementReply = await dwn.processMessage(
        alice.did, emptyReplacement.message, { dataStream: DataStream.fromBytes(new Uint8Array(0)) }
      );
      expect(emptyReplacementReply.status.code).toBe(202);
    });

    it('should support dataless initial page, soft-deleted parent replay, replication classifications, and parentless validateStoredInitialWrite', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();
      const { definition, notebook, roleAudiences } = await setupNotesdPublicAudienceNotebook(dwn, alice);

      // 1. Dataless initial page (204) still allows member write referencing its publicAudience.keyId.
      const datalessPage = await buildPublicAudienceRootWrite({
        author: alice, definition, modulePath: 'notebook/page', parentContextId: notebook.contextId, roleAudiences,
      });
      expect((await dwn.processMessage(alice.did, datalessPage.message)).status.code).toBe(204);

      const deltaOnDataless = await buildPublicAudienceMemberWrite({
        author: alice, definition, modulePath: 'notebook/page/delta', parentPage: datalessPage.message, roleAudiences,
      });
      expect((await dwn.processMessage(alice.did, deltaOnDataless.message, { dataStream: deltaOnDataless.dataStream })).status.code).toBe(202);

      // 2. Soft-deleted parent still allows replaying a valid member referencing its retained initial write.
      const softDeletePage = await buildPublicAudienceRootWrite({
        author: alice, definition, modulePath: 'notebook/page', parentContextId: notebook.contextId, roleAudiences,
      });
      expect((await dwn.processMessage(alice.did, softDeletePage.message, { dataStream: softDeletePage.dataStream })).status.code).toBe(202);

      await Time.minimalSleep();
      const softDelete = await RecordsDelete.create({ recordId: softDeletePage.message.recordId, signer: Jws.createSigner(alice) });
      expect((await dwn.processMessage(alice.did, softDelete.message)).status.code).toBe(202);

      const deltaOnSoftDeleted = await buildPublicAudienceMemberWrite({
        author: alice, definition, modulePath: 'notebook/page/delta', parentPage: softDeletePage.message, roleAudiences,
      });
      expect((await dwn.processMessage(alice.did, deltaOnSoftDeleted.message, { dataStream: deltaOnSoftDeleted.dataStream })).status.code).toBe(202);

      // 3. Missing parent preserves ModuleAuthorizationParentRecordNotFound & replication Incomplete classification.
      const missingParentPage = await buildPublicAudienceRootWrite({
        author: alice, definition, modulePath: 'notebook/page', parentContextId: notebook.contextId, roleAudiences,
      });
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
      const prunedPage = await buildPublicAudienceRootWrite({
        author: alice, definition, modulePath: 'notebook/page', parentContextId: notebook.contextId, roleAudiences,
      });
      expect((await dwn.processMessage(alice.did, prunedPage.message, { dataStream: prunedPage.dataStream })).status.code).toBe(202);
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
      const bobRoot = await buildPublicAudienceRootWrite({
        author: bob, definition, modulePath: 'notebook/page', parentContextId: notebook.contextId, roleAudiences,
      });
      await expect(ModuleAuthorization.validateStoredInitialWrite(alice.did, bobRoot.recordsWrite, reader))
        .rejects.toThrow(DwnErrorCode.ModuleAuthorizationPublishableRootAuthorNotTenant);
    });
  });
}
