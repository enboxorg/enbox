import type { ContextKeyBundle, DisclosedContextKey, DwnEncryption, MessageSigner, PermissionScope, PrivateKeyJwk, PublicKeyJwk } from '../../src/index.js';
import type { EncryptionInput, RecordsWriteOptions } from '../../src/interfaces/records-write.js';

import sinon from 'sinon';
import { beforeEach, describe, expect, it } from 'bun:test';

import { DataStream } from '../../src/utils/data-stream.js';
import { DwnErrorCode } from '../../src/core/dwn-error.js';
import { Encryption } from '../../src/utils/encryption.js';
import { MessageStoreLevel } from '../../src/store/level.js';
import { Records } from '../../src/utils/records.js';
import { RecordsWrite } from '../../src/interfaces/records-write.js';
import { RecordsWriteHandler } from '../../src/handlers/records-write.js';
import { TestDataGenerator } from '../utils/test-data-generator.js';
import { Time } from '../../src/utils/time.js';
import { X25519 } from '@enbox/crypto';

import {
  ContentEncryptionAlgorithm,
  CONTEXT_DERIVATION_SCHEME,
  CONTEXT_SEAL_DERIVATION_SCHEME,
  DwnInterfaceName,
  DwnMethodName,
  Encoder,
  Jws,
  KeyAgreementAlgorithm,
  KeyDerivationScheme,
  Message,
  PermissionsModule,
  ROLE_AUDIENCE_DERIVATION_SCHEME,
} from '../../src/index.js';

import { createTestValidationStateReader } from '../utils/test-validation-state-reader.js';


describe('RecordsWrite', () => {
  beforeEach(() => {
    sinon.restore();
  });

  describe('create()', () => {
    it('should be able to create and authorize a valid RecordsWrite message', async () => {
      // testing `create()` first
      const alice = await TestDataGenerator.generatePersona();

      const options: RecordsWriteOptions = {
        data        : TestDataGenerator.randomBytes(10),
        dataFormat  : 'application/json',
        dateCreated : '2022-10-14T10:20:30.405060Z',
        recordId    : await TestDataGenerator.randomCborSha256Cid(),
        module      : 'http://test-module.xyz',
        modulePath  : 'testRecord',
        signer      : Jws.createSigner(alice)
      };
      const recordsWrite = await RecordsWrite.create(options);

      const message = recordsWrite.message;

      expect(message.authorization).toBeDefined();
      expect(message.descriptor.dataFormat).toBe(options.dataFormat);
      expect(message.descriptor.dateCreated).toBe(options.dateCreated);
      expect(message.recordId).toBe(options.recordId);

      const messageStoreStub = sinon.createStubInstance(MessageStoreLevel);

      // authorizeRecordsWrite is a private instance method; invoke via bracket notation on an instance
      const handler = new RecordsWriteHandler({
        didResolver           : {} as any,
        messageStore          : messageStoreStub,
        validationStateReader : createTestValidationStateReader({ messageStore: messageStoreStub }),
        dataStore             : {} as any,
      });
      await (handler as any).authorizeRecordsWrite(alice.did, recordsWrite);
    });

    it('should include permissionGrantId in the descriptor when provided', async () => {
      const alice = await TestDataGenerator.generatePersona();
      const grantId = await TestDataGenerator.randomCborSha256Cid();

      const recordsWrite = await RecordsWrite.create({
        data              : TestDataGenerator.randomBytes(10),
        dataFormat        : 'application/json',
        recordId          : await TestDataGenerator.randomCborSha256Cid(),
        module            : 'http://test-module.xyz',
        modulePath        : 'testRecord',
        signer            : Jws.createSigner(alice),
        permissionGrantId : grantId,
      });

      expect(recordsWrite.message.descriptor.permissionGrantId).toBe(grantId);
    });

    it('should include permissionGrantId in indexes when provided', async () => {
      const alice = await TestDataGenerator.generatePersona();
      const grantId = await TestDataGenerator.randomCborSha256Cid();

      const recordsWrite = await RecordsWrite.create({
        data              : TestDataGenerator.randomBytes(10),
        dataFormat        : 'application/json',
        recordId          : await TestDataGenerator.randomCborSha256Cid(),
        module            : 'http://test-module.xyz',
        modulePath        : 'testRecord',
        signer            : Jws.createSigner(alice),
        permissionGrantId : grantId,
      });

      const indexes = await recordsWrite.constructIndexes(true);
      expect(indexes.permissionGrantId).toBe(grantId);
    });

    it('should not include permissionGrantId in the descriptor when not provided', async () => {
      const alice = await TestDataGenerator.generatePersona();

      const recordsWrite = await RecordsWrite.create({
        data       : TestDataGenerator.randomBytes(10),
        dataFormat : 'application/json',
        recordId   : await TestDataGenerator.randomCborSha256Cid(),
        module     : 'http://test-module.xyz',
        modulePath : 'testRecord',
        signer     : Jws.createSigner(alice),
      });

      expect(recordsWrite.message.descriptor.permissionGrantId).toBeUndefined();
    });

    it('should parse owner-signed writes that invoke a direct permission grant', async () => {
      const alice = await TestDataGenerator.generatePersona();
      const bob = await TestDataGenerator.generatePersona();
      const grantId = await TestDataGenerator.randomCborSha256Cid();

      const recordsWrite = await RecordsWrite.create({
        data              : TestDataGenerator.randomBytes(10),
        dataFormat        : 'application/json',
        recordId          : await TestDataGenerator.randomCborSha256Cid(),
        module            : 'http://test-module.xyz',
        modulePath        : 'testRecord',
        signer            : Jws.createSigner(alice),
        permissionGrantId : grantId,
      });

      await recordsWrite.signAsOwner(Jws.createSigner(bob));

      const parsed = await RecordsWrite.parse(recordsWrite.message);
      expect(parsed.message.descriptor.permissionGrantId).toBe(grantId);
      expect(parsed.message.authorization.ownerSignature).toBeDefined();
    });

    it('should be able to auto-fill `datePublished` when `published` set to `true` but `datePublished` not given', async () => {
      const alice = await TestDataGenerator.generatePersona();

      const options: RecordsWriteOptions = {
        data       : TestDataGenerator.randomBytes(10),
        dataFormat : 'application/json',
        recordId   : await TestDataGenerator.randomCborSha256Cid(),
        module     : 'http://test-module.xyz',
        modulePath : 'testRecord',
        published  : true,
        signer     : Jws.createSigner(alice)
      };
      const recordsWrite = await RecordsWrite.create(options);

      const message = recordsWrite.message;

      expect(message.descriptor.datePublished).toBeDefined();
    });

    it('should not allow `data` and `dataCid` to be both defined or undefined', async () => {
      const alice = await TestDataGenerator.generatePersona();

      // testing `data` and `dataCid` both defined
      const options1 = {
        recipient  : alice.did,
        data       : TestDataGenerator.randomBytes(10),
        dataCid    : await TestDataGenerator.randomCborSha256Cid(),
        dataFormat : 'application/json',
        recordId   : await TestDataGenerator.randomCborSha256Cid(),
        module     : 'http://test-module.xyz',
        modulePath : 'testRecord',
        published  : true,
        signer     : Jws.createSigner(alice)
      };
      const createPromise1 = RecordsWrite.create(options1);

      await expect(createPromise1).rejects.toThrow(DwnErrorCode.RecordsWriteCreateDataAndDataCidMutuallyExclusive);

      // testing `data` and `dataCid` both undefined
      const options2 = {
        recipient  : alice.did,
        // intentionally showing both `data` and `dataCid` are undefined
        // data                        : TestDataGenerator.randomBytes(10),
        // dataCid                     : await TestDataGenerator.randomCborSha256Cid(),
        dataFormat : 'application/json',
        recordId   : await TestDataGenerator.randomCborSha256Cid(),
        module     : 'http://test-module.xyz',
        modulePath : 'testRecord',
        published  : true,
        signer     : Jws.createSigner(alice)
      };
      const createPromise2 = RecordsWrite.create(options2);

      await expect(createPromise2).rejects.toThrow(DwnErrorCode.RecordsWriteCreateDataAndDataCidMutuallyExclusive);
    });

    it('should required `dataCid` and `dataSize` to be both defined or undefined at the same time', async () => {
      const alice = await TestDataGenerator.generatePersona();

      const options1 = {
        recipient  : alice.did,
        dataCid    : await TestDataGenerator.randomCborSha256Cid(),
        // dataSize                  : 123, // intentionally missing
        dataFormat : 'application/json',
        recordId   : await TestDataGenerator.randomCborSha256Cid(),
        module     : 'http://test-module.xyz',
        modulePath : 'testRecord',
        published  : true,
        signer     : Jws.createSigner(alice)
      };
      const createPromise1 = RecordsWrite.create(options1);

      await expect(createPromise1).rejects.toThrow('`dataCid` and `dataSize` must both be defined or undefined at the same time');

      const options2 = {
        recipient  : alice.did,
        data       : TestDataGenerator.randomBytes(10),
        // dataCid                   : await TestDataGenerator.randomCborSha256Cid(), // intentionally missing
        dataSize   : 123,
        dataFormat : 'application/json',
        recordId   : await TestDataGenerator.randomCborSha256Cid(),
        module     : 'http://test-module.xyz',
        modulePath : 'testRecord',
        published  : true,
        signer     : Jws.createSigner(alice)
      };
      const createPromise2 = RecordsWrite.create(options2);

      await expect(createPromise2).rejects.toThrow('`dataCid` and `dataSize` must both be defined or undefined at the same time');
    });

    it('should auto-normalize module URL', async () => {
      const alice = await TestDataGenerator.generatePersona();

      const options: RecordsWriteOptions = {
        recipient  : alice.did,
        data       : TestDataGenerator.randomBytes(10),
        dataFormat : 'application/json',
        signer     : Jws.createSigner(alice),
        module     : 'example.com/',
        modulePath : 'example',
        schema     : 'http://foo.bar/schema'
      };
      const recordsWrite = await RecordsWrite.create(options);

      const message = recordsWrite.message;

      expect(message.descriptor.module).toBe('http://example.com');
    });

    it('should require `module` and `modulePath`', async () => {
      const alice = await TestDataGenerator.generatePersona();

      const baseOptions = {
        recipient  : alice.did,
        dataCid    : await TestDataGenerator.randomCborSha256Cid(),
        dataSize   : 123,
        dataFormat : 'application/json',
        recordId   : await TestDataGenerator.randomCborSha256Cid(),
        signer     : Jws.createSigner(alice)
      };

      // missing module
      const missingModule = RecordsWrite.create({
        ...baseOptions,
        modulePath: 'foo/bar',
      } as RecordsWriteOptions);
      await expect(missingModule).rejects.toThrow('`module` and `modulePath` are required');

      // missing modulePath
      const missingModulePath = RecordsWrite.create({
        ...baseOptions,
        module: 'http://example.com',
      } as RecordsWriteOptions);
      await expect(missingModulePath).rejects.toThrow('`module` and `modulePath` are required');
    });

    it('should be able to create a RecordsWrite successfully using a custom signer', async () => {
      // create a custom signer
      const hardCodedSignature = Encoder.stringToBytes('some_hard_coded_signature');
      class CustomSigner implements MessageSigner {
        public keyId = 'did:example:alice#key1';
        public algorithm = 'unused';
        public async sign (_content: Uint8Array): Promise<Uint8Array> {
          return hardCodedSignature;
        }
      }

      const signer = new CustomSigner();

      const options: RecordsWriteOptions = {
        schema     : 'http://any-schema.com',
        module     : 'http://example.com',
        modulePath : 'foo/bar',
        dataCid    : await TestDataGenerator.randomCborSha256Cid(),
        dataSize   : 123,
        dataFormat : 'application/json',
        recordId   : await TestDataGenerator.randomCborSha256Cid(),
        signer
      };

      const recordsWrite = await RecordsWrite.create(options);

      expect(recordsWrite.message.authorization!.signature.signatures[0].signature).toBe(Encoder.bytesToBase64Url(hardCodedSignature));
    });

    it('should throw if delegated grant is given but signer is not given', async () => {
      const alice = await TestDataGenerator.generatePersona();
      const bob = await TestDataGenerator.generatePersona();

      const scope: PermissionScope = {
        interface : DwnInterfaceName.Records,
        method    : DwnMethodName.Write,
        module    : 'chat'
      };
      const grantToBob = await PermissionsModule.createGrant({
        signer      : Jws.createSigner(alice),
        delegated   : true, // this is a delegated grant
        dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
        description : 'Allow Bob to write as me in chat module',
        grantedTo   : bob.did,
        scope
      });

      const createPromise = RecordsWrite.create({
        delegatedGrant : grantToBob.dataEncodedMessage,
        module         : 'http://test-module.xyz',
        modulePath     : 'testRecord',
        dataFormat     : 'application/octet-stream',
        data           : TestDataGenerator.randomBytes(10),
      });

      await expect(createPromise).rejects.toThrow(DwnErrorCode.RecordsWriteCreateMissingSigner);
    });

    it('should reject if both encryption and encryptionInput are given', async () => {
      const alice = await TestDataGenerator.generatePersona();
      const dataEncryptionKey = TestDataGenerator.randomBytes(32);
      const dataEncryptionInitializationVector = TestDataGenerator.randomBytes(16);
      const publicKey = alice.encryptionKeyPair.publicJwk;
      const encryptionInput: EncryptionInput = {
        initializationVector : dataEncryptionInitializationVector,
        key                  : dataEncryptionKey,
        keyEncryptionInputs  : [{
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          derivationScheme : KeyDerivationScheme.ModulePath,
          keyId            : await Encryption.getKeyId(publicKey),
          publicKey,
        }],
      };
      const encryptedWrite = await RecordsWrite.create({
        data       : TestDataGenerator.randomBytes(32),
        dataFormat : 'application/octet-stream',
        encryptionInput,
        module     : 'https://example.com/module',
        modulePath : 'message',
        signer     : Jws.createSigner(alice),
      });

      const createPromise = RecordsWrite.create({
        data       : TestDataGenerator.randomBytes(32),
        dataFormat : 'application/octet-stream',
        encryption : encryptedWrite.message.encryption,
        encryptionInput,
        module     : 'https://example.com/module',
        modulePath : 'message',
        signer     : Jws.createSigner(alice),
      });

      await expect(createPromise).rejects.toThrow(DwnErrorCode.RecordsWriteCreateEncryptionAndEncryptionInputMutuallyExclusive);
    });

    it('should reject encrypted messages whose initializationVector has the wrong decoded length', async () => {
      const alice = await TestDataGenerator.generatePersona();
      const publicKey = alice.encryptionKeyPair.publicJwk;
      const recordsWrite = await RecordsWrite.create({
        data            : TestDataGenerator.randomBytes(32),
        dataFormat      : 'application/octet-stream',
        encryptionInput : {
          initializationVector : TestDataGenerator.randomBytes(16),
          key                  : TestDataGenerator.randomBytes(32),
          keyEncryptionInputs  : [{
            algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
            derivationScheme : KeyDerivationScheme.ModulePath,
            keyId            : await Encryption.getKeyId(publicKey),
            publicKey,
          }],
        },
        module     : 'https://example.com/module',
        modulePath : 'message',
        signer     : Jws.createSigner(alice),
      });

      const message = structuredClone(recordsWrite.message);
      message.encryption!.initializationVector = Encoder.bytesToBase64Url(TestDataGenerator.randomBytes(15));

      await expect(RecordsWrite.parse(message)).rejects.toThrow(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionInitializationVectorInvalid
      );
    });

    it('should create and parse encrypted messages with roleAudience key encryption entries', async () => {
      const alice = await TestDataGenerator.generatePersona();
      const publicKey = alice.encryptionKeyPair.publicJwk;
      const recordsWrite = await RecordsWrite.create({
        data            : TestDataGenerator.randomBytes(32),
        dataFormat      : 'application/octet-stream',
        encryptionInput : {
          initializationVector : TestDataGenerator.randomBytes(16),
          key                  : TestDataGenerator.randomBytes(32),
          keyEncryptionInputs  : [{
            algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
            derivationScheme : ROLE_AUDIENCE_DERIVATION_SCHEME,
            keyId            : await Encryption.getKeyId(publicKey),
            module           : 'https://example.com/module',
            publicKey,
            rolePath         : 'thread/member',
          }],
        },
        module     : 'https://example.com/module',
        modulePath : 'message',
        signer     : Jws.createSigner(alice),
      });

      await RecordsWrite.parse(recordsWrite.message);

      const keyEncryption = recordsWrite.message.encryption!.keyEncryption[0];
      expect(keyEncryption.derivationScheme).toBe(ROLE_AUDIENCE_DERIVATION_SCHEME);
      expect('module' in keyEncryption && keyEncryption.module).toBe('https://example.com/module');
      expect('rolePath' in keyEncryption && keyEncryption.rolePath).toBe('thread/member');
      expect('epoch' in keyEncryption).toBe(false);
      expect('role' in keyEncryption).toBe(false);
    });
  });

  describe('createFrom()', () => {
    it('should create a RecordsWrite with `published` set to `true` with just `publishedDate` given', async () => {
      const { author, recordsWrite } = await TestDataGenerator.generateRecordsWrite({
        published: false
      });

      const write = await RecordsWrite.createFrom({
        recordsWriteMessage : recordsWrite.message,
        datePublished       : Time.getCurrentTimestamp(),
        signer              : Jws.createSigner(author)
      });

      expect(write.message.descriptor.published).toBe(true);
    });

    it('replace tags with updated tags, if tags do not exist in createFrom remove them', async () => {

      // create a record with tags
      const { author, message, recordsWrite } = await TestDataGenerator.generateRecordsWrite({
        tags: {
          tag1: [ 'value1', 'value2' ]
        }
      });
      expect(message.descriptor.tags).toBeDefined();
      expect(message.descriptor.tags!.tag1).toBeDefined();
      expect(message.descriptor.tags!.tag1).toEqual(expect.arrayContaining([ 'value1', 'value2' ]));

      // update the record's tags
      const write = await RecordsWrite.createFrom({
        recordsWriteMessage : recordsWrite.message,
        signer              : Jws.createSigner(author),
        tags                : {
          tag2: [ 'value1', 'value2', 'value3' ]
        }
      });
      expect(write.message.descriptor.tags).toBeDefined();
      expect(write.message.descriptor.tags!.tag1).toBeUndefined();
      expect(write.message.descriptor.tags!.tag2).toBeDefined();
      expect(write.message.descriptor.tags!.tag2).toEqual(expect.arrayContaining([ 'value1', 'value2', 'value3' ]));

      // update without tags
      const write2 = await RecordsWrite.createFrom({
        recordsWriteMessage : write.message,
        signer              : Jws.createSigner(author),
      });
      expect(write2.message.descriptor.tags).toBeUndefined();
    });

    it('should attach encryption metadata when encryptionInput is given', async () => {
      const { author, recordsWrite } = await TestDataGenerator.generateRecordsWrite();
      const plaintext = TestDataGenerator.randomBytes(32);
      const dataEncryptionKey = TestDataGenerator.randomBytes(32);
      const dataEncryptionInitializationVector = TestDataGenerator.randomBytes(16);
      const encryptedData = await Encryption.encrypt(
        ContentEncryptionAlgorithm.A256CTR, dataEncryptionKey, dataEncryptionInitializationVector, plaintext
      );
      const publicKey = author.encryptionKeyPair.publicJwk;
      const keyId = await Encryption.getKeyId(publicKey);

      const encryptionInput: EncryptionInput = {
        initializationVector : dataEncryptionInitializationVector,
        key                  : dataEncryptionKey,
        keyEncryptionInputs  : [{
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          derivationScheme : KeyDerivationScheme.ModulePath,
          keyId,
          publicKey,
        }],
      };

      const write = await RecordsWrite.createFrom({
        recordsWriteMessage : recordsWrite.message,
        data                : encryptedData,
        encryptionInput,
        signer              : Jws.createSigner(author),
      });

      expect(write.message.encryption).toBeDefined();
      expect(write.message.encryption!.keyEncryption).toHaveLength(1);
      expect(write.message.encryption!.keyEncryption[0].keyId).toBe(keyId);
      expect(write.signaturePayload!.encryptionCid).toBeDefined();
    });

    it('should preserve encryption metadata when updating without new data', async () => {
      const alice = await TestDataGenerator.generatePersona();
      const plaintext = TestDataGenerator.randomBytes(32);
      const dataEncryptionKey = TestDataGenerator.randomBytes(32);
      const dataEncryptionInitializationVector = TestDataGenerator.randomBytes(16);
      const encryptedData = await Encryption.encrypt(
        ContentEncryptionAlgorithm.A256CTR, dataEncryptionKey, dataEncryptionInitializationVector, plaintext
      );
      const module = 'https://example.com/module';
      const modulePath = 'message';
      const rootKey = {
        derivedPrivateKey : alice.encryptionKeyPair.privateJwk,
        derivationScheme  : KeyDerivationScheme.ModulePath,
        rootKeyId         : 'unused',
      };
      const leafKey = await TestDataGenerator.deriveDescendantPrivateKey(rootKey, [KeyDerivationScheme.ModulePath, module, modulePath]);
      const publicKey = await X25519.getPublicKey({ key: leafKey.derivedPrivateKey }) as PublicKeyJwk;
      const encryptionInput: EncryptionInput = {
        initializationVector : dataEncryptionInitializationVector,
        key                  : dataEncryptionKey,
        keyEncryptionInputs  : [{
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          derivationScheme : KeyDerivationScheme.ModulePath,
          keyId            : await Encryption.getKeyId(publicKey),
          publicKey,
        }],
      };
      const initialWrite = await RecordsWrite.create({
        data       : encryptedData,
        dataFormat : 'application/octet-stream',
        encryptionInput,
        module,
        modulePath,
        signer     : Jws.createSigner(alice),
      });

      const updateWrite = await RecordsWrite.createFrom({
        recordsWriteMessage : initialWrite.message,
        signer              : Jws.createSigner(alice),
        tags                : { edited: true },
      });

      expect(updateWrite.message.encryption).toEqual(initialWrite.message.encryption);
      expect(updateWrite.signaturePayload!.encryptionCid).toBe(initialWrite.signaturePayload!.encryptionCid);

      const decryptedStream = await Records.decrypt(
        updateWrite.message,
        TestDataGenerator.createKeyDecrypter(rootKey),
        DataStream.fromBytes(encryptedData)
      );
      expect(await DataStream.toBytes(decryptedStream)).toEqual(plaintext);
    });

    it('should override encryption on metadata-only publish and withdraw updates via createFrom({ encryption })', async () => {
      const alice = await TestDataGenerator.generatePersona();
      const module = 'https://example.com/notebook';
      const modulePath = 'page';
      const plaintext = Encoder.stringToBytes('private page turned public and withdrawn');
      const cek = TestDataGenerator.randomBytes(32);
      const iv = TestDataGenerator.randomBytes(16);
      const ciphertext = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, cek, iv, plaintext);

      const contextGenerated = await X25519.generateKey();
      const contextPublicKeyJwk: PublicKeyJwk = { kty: 'OKP', crv: 'X25519', x: contextGenerated.x! };
      const contextPrivateKeyJwk: PrivateKeyJwk = {
        kty : 'OKP',
        crv : 'X25519',
        x   : contextGenerated.x!,
        d   : contextGenerated.d!,
      };
      const contextKeyId = await Encryption.getKeyId(contextPublicKeyJwk);
      const contextPrivateKeyBytes = await X25519.privateKeyToBytes({ privateKey: contextPrivateKeyJwk });

      const sealingPublicKey = alice.encryptionKeyPair.publicJwk;
      const sealingKeyId = await Encryption.getKeyId(sealingPublicKey);

      const dateCreated = Time.getCurrentTimestamp();
      const unsignedDescriptor = await RecordsWrite.createDescriptor({
        data             : ciphertext,
        dataFormat       : 'text/plain',
        dateCreated,
        messageTimestamp : dateCreated,
        module,
        modulePath,
      });
      const recordId = await RecordsWrite.getEntryId(alice.did, unsignedDescriptor);
      const contextId = recordId;

      const sealedPrivateKey = await Encryption.wrapContextSeal({
        privateKeyBytes : contextPrivateKeyBytes,
        keyInput        : {
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          contextId,
          contextKeyId,
          contextPath      : modulePath,
          derivationScheme : CONTEXT_SEAL_DERIVATION_SCHEME,
          keyId            : sealingKeyId,
          module,
          publicKey        : sealingPublicKey,
        },
      });

      const contextKey: ContextKeyBundle = {
        keyId        : contextKeyId,
        publicKeyJwk : contextPublicKeyJwk,
        sealedPrivateKey,
      };
      const disclosedKey: DisclosedContextKey = {
        keyId         : contextKeyId,
        privateKeyJwk : contextPrivateKeyJwk,
      };

      const initialWrite = await RecordsWrite.create({
        data            : ciphertext,
        dataFormat      : 'text/plain',
        dateCreated,
        encryptionInput : {
          contextKey,
          initializationVector : iv,
          key                  : cek,
          keyEncryptionInputs  : [
            {
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              derivationScheme : KeyDerivationScheme.ModulePath,
              keyId            : sealingKeyId,
              publicKey        : sealingPublicKey,
            },
            {
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              contextId,
              contextPath      : modulePath,
              derivationScheme : CONTEXT_DERIVATION_SCHEME,
              keyId            : contextKeyId,
              module,
              publicKey        : contextPublicKeyJwk,
            },
          ],
        },
        messageTimestamp : dateCreated,
        module,
        modulePath,
        signer           : Jws.createSigner(alice),
      });

      await RecordsWrite.parse(initialWrite.message);
      expect(initialWrite.message.encryption?.publicKeys).toBeUndefined();

      // Metadata-only publish update: attach publicKeys via `encryption` override.
      const publishedEncryption: DwnEncryption = {
        ...initialWrite.message.encryption!,
        publicKeys: [disclosedKey],
      };
      const publishWrite = await RecordsWrite.createFrom({
        encryption          : publishedEncryption,
        published           : true,
        recordsWriteMessage : initialWrite.message,
        signer              : Jws.createSigner(alice),
      });

      await RecordsWrite.parse(publishWrite.message);
      expect(publishWrite.message.descriptor.published).toBe(true);
      expect(publishWrite.message.descriptor.dataCid).toBe(initialWrite.message.descriptor.dataCid);
      expect(publishWrite.message.descriptor.dataSize).toBe(initialWrite.message.descriptor.dataSize);
      expect(publishWrite.message.encryption?.publicKeys).toEqual([disclosedKey]);
      expect(publishWrite.signaturePayload!.encryptionCid).not.toBe(initialWrite.signaturePayload!.encryptionCid);

      const decryptedStream = await Records.decryptPublic(publishWrite.message, DataStream.fromBytes(ciphertext));
      expect(await DataStream.toBytes(decryptedStream)).toEqual(plaintext);

      // Metadata-only withdraw update: strip publicKeys via `encryption` override.
      const { publicKeys: _stripped, ...withdrawnEncryption } = publishWrite.message.encryption!;
      const withdrawWrite = await RecordsWrite.createFrom({
        encryption          : withdrawnEncryption,
        published           : false,
        recordsWriteMessage : publishWrite.message,
        signer              : Jws.createSigner(alice),
      });

      await RecordsWrite.parse(withdrawWrite.message);
      expect(withdrawWrite.message.descriptor.published).toBe(false);
      expect(withdrawWrite.message.descriptor.datePublished).toBeUndefined();
      expect(withdrawWrite.message.encryption?.contextKey).toEqual(contextKey);
      expect(withdrawWrite.message.encryption?.publicKeys).toBeUndefined();
      expect(withdrawWrite.signaturePayload!.encryptionCid).toBe(initialWrite.signaturePayload!.encryptionCid);
    });

    it('should reject createFrom() when both encryption and encryptionInput are provided', async () => {
      const { author, recordsWrite } = await TestDataGenerator.generateRecordsWrite();
      const publicKey = author.encryptionKeyPair.publicJwk;
      const keyId = await Encryption.getKeyId(publicKey);
      const encryptionInput: EncryptionInput = {
        initializationVector : TestDataGenerator.randomBytes(16),
        key                  : TestDataGenerator.randomBytes(32),
        keyEncryptionInputs  : [{
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          derivationScheme : KeyDerivationScheme.ModulePath,
          keyId,
          publicKey,
        }],
      };
      const builtEncryption = await Encryption.buildEncryptionProperty(encryptionInput);

      await expect(RecordsWrite.createFrom({
        encryption          : builtEncryption,
        encryptionInput,
        recordsWriteMessage : recordsWrite.message,
        signer              : Jws.createSigner(author),
      })).rejects.toThrow(DwnErrorCode.RecordsWriteCreateEncryptionAndEncryptionInputMutuallyExclusive);
    });
  });

  describe('parse()', () => {
    it('should reject signed RecordsWrite messages failing async encryption integrity checks', async () => {
      const alice = await TestDataGenerator.generatePersona();
      const module = 'https://example.com/notebook';
      const modulePath = 'page';
      const sealingPublicKey = alice.encryptionKeyPair.publicJwk;
      const sealingKeyId = await Encryption.getKeyId(sealingPublicKey);

      const contextGenerated = await X25519.generateKey();
      const contextPublicKeyJwk: PublicKeyJwk = { kty: 'OKP', crv: 'X25519', x: contextGenerated.x! };
      const contextKeyId = await Encryption.getKeyId(contextPublicKeyJwk);
      const contextPrivateKeyBytes = await X25519.privateKeyToBytes({ privateKey: contextGenerated });

      const sealedPrivateKey = await Encryption.wrapContextSeal({
        privateKeyBytes : contextPrivateKeyBytes,
        keyInput        : {
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          contextId        : 'ctx1',
          contextKeyId,
          contextPath      : modulePath,
          derivationScheme : CONTEXT_SEAL_DERIVATION_SCHEME,
          keyId            : sealingKeyId,
          module,
          publicKey        : sealingPublicKey,
        },
      });

      const baseEncryption = await Encryption.buildEncryptionProperty({
        contextKey: {
          keyId        : contextKeyId,
          publicKeyJwk : contextPublicKeyJwk,
          sealedPrivateKey,
        },
        initializationVector : TestDataGenerator.randomBytes(16),
        key                  : TestDataGenerator.randomBytes(32),
        keyEncryptionInputs  : [{
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          contextId        : 'ctx1',
          contextPath      : modulePath,
          derivationScheme : CONTEXT_DERIVATION_SCHEME,
          keyId            : contextKeyId,
          module,
          publicKey        : contextPublicKeyJwk,
        }],
      });

      // 1. Forged `d` with valid `x` matching contextKey.publicKeyJwk.x
      const otherKey = await X25519.generateKey();
      const forgedWrite = await RecordsWrite.create({
        data       : TestDataGenerator.randomBytes(32),
        dataFormat : 'application/octet-stream',
        encryption : {
          ...structuredClone(baseEncryption),
          publicKeys: [{
            keyId         : contextKeyId,
            privateKeyJwk : { kty: 'OKP', crv: 'X25519', x: contextPublicKeyJwk.x!, d: otherKey.d! },
          }],
        },
        module,
        modulePath,
        published : true,
        signer    : Jws.createSigner(alice),
      });
      await expect(RecordsWrite.parse(forgedWrite.message)).rejects.toThrow(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionPublicKeyInvalid
      );

      // 2. Low-order X25519 point in contextKey.publicKeyJwk
      const zeroPub: PublicKeyJwk = { kty: 'OKP', crv: 'X25519', x: Encoder.bytesToBase64Url(new Uint8Array(32)) };
      const zeroKeyId = await Encryption.getKeyId(zeroPub);
      const lowOrderWrite = await RecordsWrite.create({
        data       : TestDataGenerator.randomBytes(32),
        dataFormat : 'application/octet-stream',
        encryption : {
          ...structuredClone(baseEncryption),
          contextKey: {
            keyId        : zeroKeyId,
            publicKeyJwk : zeroPub,
            sealedPrivateKey,
          },
        },
        module,
        modulePath,
        signer: Jws.createSigner(alice),
      });
      await expect(RecordsWrite.parse(lowOrderWrite.message)).rejects.toThrow(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionContextKeyInvalid
      );

      // 3. Duplicate context keyEncryption tuple
      const duplicateEncryption = structuredClone(baseEncryption);
      duplicateEncryption.keyEncryption.push(structuredClone(duplicateEncryption.keyEncryption[0]));
      const duplicateWrite = await RecordsWrite.create({
        data       : TestDataGenerator.randomBytes(32),
        dataFormat : 'application/octet-stream',
        encryption : duplicateEncryption,
        module,
        modulePath,
        signer     : Jws.createSigner(alice),
      });
      await expect(RecordsWrite.parse(duplicateWrite.message)).rejects.toThrow(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionContextEntryDuplicate
      );

      // 4. publicKeys without contextKey
      const noContextKeyEncryption = structuredClone(baseEncryption);
      delete noContextKeyEncryption.contextKey;
      noContextKeyEncryption.publicKeys = [{
        keyId         : contextKeyId,
        privateKeyJwk : { kty: 'OKP', crv: 'X25519', x: contextGenerated.x!, d: contextGenerated.d! },
      }];
      const missingContextKeyWrite = await RecordsWrite.create({
        data       : TestDataGenerator.randomBytes(32),
        dataFormat : 'application/octet-stream',
        encryption : noContextKeyEncryption,
        module,
        modulePath,
        published  : true,
        signer     : Jws.createSigner(alice),
      });
      await expect(RecordsWrite.parse(missingContextKeyWrite.message)).rejects.toThrow(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionPublicKeyInvalid
      );
    });
    it('should invoke JSON schema validation when parsing a RecordsWrite', async () => {
      const alice = await TestDataGenerator.generatePersona();

      const recordsWrite = await RecordsWrite.create({
        signer     : Jws.createSigner(alice),
        module     : 'http://test-module.xyz',
        modulePath : 'testRecord',
        dataFormat : 'application/octet-stream',
        data       : TestDataGenerator.randomBytes(10),
      });

      const validateJsonSchemaSpy = sinon.spy(Message, 'validateJsonSchema');

      await RecordsWrite.parse(recordsWrite.message);

      expect(validateJsonSchemaSpy.called).toBe(true);
    });
  });

  describe('isSignedByAuthorDelegate()', () => {
    it('should return false if the given RecordsWrite is not signed at all', async () => {
      const data = new TextEncoder().encode('any data');
      const recordsWrite = await RecordsWrite.create({
        module     : 'unused',
        modulePath : 'unused',
        schema     : 'unused',
        dataFormat : 'unused',
        data
      });

      const isSignedByAuthorDelegate = recordsWrite.isSignedByAuthorDelegate;
      expect(isSignedByAuthorDelegate).toBe(false);
    });
  });

  describe('isSignedByOwnerDelegate()', () => {
    it('should return false if the given RecordsWrite is not signed at all', async () => {
      const data = new TextEncoder().encode('any data');
      const recordsWrite = await RecordsWrite.create({
        module     : 'unused',
        modulePath : 'unused',
        schema     : 'unused',
        dataFormat : 'unused',
        data
      });

      const isSignedByOwnerDelegate = recordsWrite.isSignedByOwnerDelegate;
      expect(isSignedByOwnerDelegate).toBe(false);
    });
  });

  describe('isInitialWrite()', () => {
    it('should return false if given message is not a RecordsWrite', async () => {
      const { message }= await TestDataGenerator.generateRecordsQuery();
      const isInitialWrite = await RecordsWrite.isInitialWrite(message);
      expect(isInitialWrite).toBe(false);
    });
  });

  describe('getEntryId()', () => {
    it('should throw if the given author is undefined', async () => {
      const { message }= await TestDataGenerator.generateRecordsWrite();
      const author = undefined;
      await expect(RecordsWrite.getEntryId(author, message.descriptor)).rejects.toThrow(DwnErrorCode.RecordsWriteGetEntryIdUndefinedAuthor);
    });

    it('should compute the signed record id from an unsigned descriptor', async () => {
      const alice = await TestDataGenerator.generatePersona();
      const bob = await TestDataGenerator.generatePersona();
      const scope: PermissionScope = {
        interface : DwnInterfaceName.Records,
        method    : DwnMethodName.Write,
        module    : 'chat'
      };
      const grantToBob = await PermissionsModule.createGrant({
        signer      : Jws.createSigner(alice),
        delegated   : true,
        dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
        description : 'Allow Bob to write as me in chat module',
        grantedTo   : bob.did,
        scope
      });
      const options: RecordsWriteOptions = {
        delegatedGrant   : grantToBob.dataEncodedMessage,
        data             : TestDataGenerator.randomBytes(10),
        dataFormat       : 'application/octet-stream',
        dateCreated      : '2024-03-01T00:00:00.000000Z',
        messageTimestamp : '2024-03-01T00:00:00.000000Z',
        module           : 'http://test-module.xyz',
        modulePath       : 'testRecord',
        signer           : Jws.createSigner(bob),
      };

      const descriptor = await RecordsWrite.createDescriptor({
        ...options,
        signer: undefined,
      });
      const signedWrite = await RecordsWrite.create(options);
      const descriptorEntryId = await RecordsWrite.getEntryId(alice.did, descriptor);

      expect(descriptorEntryId).toBe(signedWrite.message.recordId);
    });
  });

  describe('signAsOwner()', () => {
    it('should throw if the RecordsWrite is not signed by an author yet', async () => {
      const options = {
        data        : TestDataGenerator.randomBytes(10),
        dataFormat  : 'application/json',
        dateCreated : '2023-07-27T10:20:30.405060Z',
        recordId    : await TestDataGenerator.randomCborSha256Cid(),
        module      : 'http://test-module.xyz',
        modulePath  : 'testRecord',
      };
      const recordsWrite = await RecordsWrite.create(options);

      expect(recordsWrite.author).toBeUndefined();
      expect(recordsWrite.signaturePayload).toBeUndefined();

      const alice = await TestDataGenerator.generateDidKeyPersona();
      await expect(recordsWrite.signAsOwner(Jws.createSigner(alice))).rejects.toThrow(DwnErrorCode.RecordsWriteSignAsOwnerUnknownAuthor);

      expect(recordsWrite.owner).toBeUndefined();
      expect(recordsWrite.ownerSignaturePayload).toBeUndefined();
    });
  });

  describe('signAsOwnerDelegate()', () => {
    it('should throw if the RecordsWrite is not signed by an author yet', async () => {
      const options = {
        data        : TestDataGenerator.randomBytes(10),
        dataFormat  : 'application/json',
        dateCreated : '2023-07-27T10:20:30.405060Z',
        recordId    : await TestDataGenerator.randomCborSha256Cid(),
        module      : 'http://test-module.xyz',
        modulePath  : 'testRecord',
      };
      const recordsWrite = await RecordsWrite.create(options);

      expect(recordsWrite.author).toBeUndefined();
      expect(recordsWrite.signaturePayload).toBeUndefined();

      // create a delegated grant
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();
      const scope: PermissionScope = {
        interface : DwnInterfaceName.Records,
        method    : DwnMethodName.Write,
        module    : 'chat'
      };
      const ownerDelegatedGrant = await PermissionsModule.createGrant({
        signer      : Jws.createSigner(alice),
        delegated   : true, // this is a delegated grant
        dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
        grantedTo   : bob.did,
        scope
      });

      await expect(recordsWrite.signAsOwnerDelegate(Jws.createSigner(bob), ownerDelegatedGrant.dataEncodedMessage))
        .rejects.toThrow(DwnErrorCode.RecordsWriteSignAsOwnerDelegateUnknownAuthor);

      expect(recordsWrite.owner).toBeUndefined();
      expect(recordsWrite.ownerSignaturePayload).toBeUndefined();
    });
  });

  describe('ownerSignatureSigner()', () => {
    it('should return `undefined` if owner signature is not present in the message', async () => {
      const options = {
        data        : TestDataGenerator.randomBytes(10),
        dataFormat  : 'application/json',
        dateCreated : '2023-07-27T10:20:30.405060Z',
        recordId    : await TestDataGenerator.randomCborSha256Cid(),
        module      : 'http://test-module.xyz',
        modulePath  : 'testRecord',
      };
      const recordsWrite = await RecordsWrite.create(options);

      expect(recordsWrite.ownerSignatureSigner).toBeUndefined();
    });
  });

  describe('message', () => {
    it('should throw if attempting to access the message of a RecordsWrite that is not given authorization signature input', async () => {
      const options = {
        data        : TestDataGenerator.randomBytes(10),
        dataFormat  : 'application/json',
        dateCreated : '2023-07-27T10:20:30.405060Z',
        recordId    : await TestDataGenerator.randomCborSha256Cid(),
        module      : 'http://test-module.xyz',
        modulePath  : 'testRecord',
      };
      const recordsWrite = await RecordsWrite.create(options);

      expect(recordsWrite.author).toBeUndefined();
      expect(recordsWrite.signaturePayload).toBeUndefined();

      expect(() => recordsWrite.message).toThrow(DwnErrorCode.RecordsWriteMissingSigner);
    });
  });

});
