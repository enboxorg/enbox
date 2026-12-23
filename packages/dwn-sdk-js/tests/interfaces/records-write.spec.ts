import type { EncryptionInput, RecordsWriteOptions } from '../../src/interfaces/records-write.js';
import type { MessageSigner, PermissionScope, PublicKeyJwk } from '../../src/index.js';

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
  DwnInterfaceName,
  DwnMethodName,
  Encoder,
  Jws,
  KeyAgreementAlgorithm,
  KeyDerivationScheme,
  Message,
  PermissionsModule,
  PUBLIC_AUDIENCE_SEAL_DERIVATION_SCHEME,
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
      await (handler as any).authorizeRecordsWrite(alice.did, recordsWrite, {});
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

    it('should reject createFrom when both encryption and encryptionInput are given', async () => {
      const alice = await TestDataGenerator.generatePersona();
      const publicKey = alice.encryptionKeyPair.publicJwk;
      const encryptionInput: EncryptionInput = {
        initializationVector : TestDataGenerator.randomBytes(16),
        key                  : TestDataGenerator.randomBytes(32),
        keyEncryptionInputs  : [{
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          derivationScheme : KeyDerivationScheme.ModulePath,
          keyId            : await Encryption.getKeyId(publicKey),
          publicKey,
        }],
      };
      const initialWrite = await RecordsWrite.create({
        data       : TestDataGenerator.randomBytes(32),
        dataFormat : 'application/octet-stream',
        encryptionInput,
        module     : 'https://example.com/module',
        modulePath : 'message',
        signer     : Jws.createSigner(alice),
      });

      await expect(RecordsWrite.createFrom({
        recordsWriteMessage : initialWrite.message,
        encryption          : initialWrite.message.encryption,
        encryptionInput,
        signer              : Jws.createSigner(alice),
      })).rejects.toThrow(DwnErrorCode.RecordsWriteCreateEncryptionAndEncryptionInputMutuallyExclusive);
    });

    it('should attach and strip disclosedCek cleanly on metadata-only publish and withdraw updates', async () => {
      const alice = await TestDataGenerator.generatePersona();
      const cek = TestDataGenerator.randomBytes(32);
      const iv = TestDataGenerator.randomBytes(16);
      const publicKey = alice.encryptionKeyPair.publicJwk;
      const initialWrite = await RecordsWrite.create({
        data            : TestDataGenerator.randomBytes(32),
        dataFormat      : 'application/octet-stream',
        encryptionInput : {
          initializationVector : iv,
          key                  : cek,
          keyEncryptionInputs  : [{
            algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
            derivationScheme : KeyDerivationScheme.ModulePath,
            keyId            : await Encryption.getKeyId(publicKey),
            publicKey,
          }],
        },
        module     : 'https://example.com/module',
        modulePath : 'page',
        signer     : Jws.createSigner(alice),
      });

      const disclosedCek = Encoder.bytesToBase64Url(cek);
      const publishedWrite = await RecordsWrite.createFrom({
        recordsWriteMessage : initialWrite.message,
        published           : true,
        encryption          : { ...initialWrite.message.encryption!, disclosedCek },
        signer              : Jws.createSigner(alice),
      });
      await RecordsWrite.parse(publishedWrite.message);
      expect(publishedWrite.message.encryption!.disclosedCek).toBe(disclosedCek);

      // Metadata-only withdraw automatically strips disclosedCek when encryption is omitted.
      const withdrawnAuto = await RecordsWrite.createFrom({
        recordsWriteMessage : publishedWrite.message,
        published           : false,
        signer              : Jws.createSigner(alice),
      });
      await RecordsWrite.parse(withdrawnAuto.message);
      expect(withdrawnAuto.message.encryption!.disclosedCek).toBeUndefined();

      // Metadata-only withdraw with explicit stripped encryption also parses cleanly.
      const { disclosedCek: _, ...privateEncryption } = publishedWrite.message.encryption!;
      const withdrawnExplicit = await RecordsWrite.createFrom({
        recordsWriteMessage : publishedWrite.message,
        published           : false,
        encryption          : privateEncryption,
        signer              : Jws.createSigner(alice),
      });
      await RecordsWrite.parse(withdrawnExplicit.message);
      expect(withdrawnExplicit.message.encryption!.disclosedCek).toBeUndefined();
    });
  });

  describe('parse()', () => {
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

    it('should enforce atomic published <-> disclosedCek invariant on encrypted RecordsWrite messages', async () => {
      const alice = await TestDataGenerator.generatePersona();
      const cek = TestDataGenerator.randomBytes(32);
      const iv = TestDataGenerator.randomBytes(16);
      const publicKey = alice.encryptionKeyPair.publicJwk;
      const baseEncryption = await Encryption.buildEncryptionProperty({
        initializationVector : iv,
        key                  : cek,
        keyEncryptionInputs  : [{
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          derivationScheme : KeyDerivationScheme.ModulePath,
          keyId            : await Encryption.getKeyId(publicKey),
          publicKey,
        }],
      });
      const disclosedCek = Encoder.bytesToBase64Url(cek);

      // Published encrypted write without disclosedCek must be rejected.
      const publishedWithoutCek = await RecordsWrite.create({
        data       : TestDataGenerator.randomBytes(16),
        dataFormat : 'application/octet-stream',
        encryption : baseEncryption,
        module     : 'https://example.com/module',
        modulePath : 'page',
        published  : true,
        signer     : Jws.createSigner(alice),
      });
      await expect(RecordsWrite.parse(publishedWithoutCek.message)).rejects.toThrow(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionDisclosedCekMissing
      );

      // Unpublished encrypted write with disclosedCek must be rejected.
      const privateWithCek = await RecordsWrite.create({
        data       : TestDataGenerator.randomBytes(16),
        dataFormat : 'application/octet-stream',
        encryption : { ...baseEncryption, disclosedCek },
        module     : 'https://example.com/module',
        modulePath : 'page',
        published  : false,
        signer     : Jws.createSigner(alice),
      });
      await expect(RecordsWrite.parse(privateWithCek.message)).rejects.toThrow(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionDisclosedCekNotAllowed
      );

      // Schema rejects malformed disclosedCek length/padding.
      const badSchemaCek = await RecordsWrite.create({
        data       : TestDataGenerator.randomBytes(16),
        dataFormat : 'application/octet-stream',
        encryption : { ...baseEncryption, disclosedCek: `${disclosedCek}=` },
        module     : 'https://example.com/module',
        modulePath : 'page',
        published  : true,
        signer     : Jws.createSigner(alice),
      });
      await expect(RecordsWrite.parse(badSchemaCek.message)).rejects.toThrow(DwnErrorCode.SchemaValidatorFailure);

      // Non-canonical trailing bits in 43-char base64url are rejected by Encryption.validateEncryptionProperty.
      const nonCanonicalCek = await RecordsWrite.create({
        data       : TestDataGenerator.randomBytes(16),
        dataFormat : 'application/octet-stream',
        encryption : { ...baseEncryption, disclosedCek: `${'A'.repeat(42)}B` },
        module     : 'https://example.com/module',
        modulePath : 'page',
        published  : true,
        signer     : Jws.createSigner(alice),
      });
      await expect(RecordsWrite.parse(nonCanonicalCek.message)).rejects.toThrow(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionDisclosedCekInvalid
      );
    });

    it('should enforce atomic publicAudience <-> published <-> disclosedCek & disclosedAudienceKey invariant', async () => {
      const alice = await TestDataGenerator.generatePersona();
      const cek = TestDataGenerator.randomBytes(32);
      const iv = TestDataGenerator.randomBytes(16);
      const publicKey = alice.encryptionKeyPair.publicJwk;
      const sealingKeyId = await Encryption.getKeyId(publicKey);

      const audiencePrivateKey = await X25519.generateKey();
      const audiencePublicKey = await X25519.getPublicKey({ key: audiencePrivateKey }) as PublicKeyJwk;
      const audiencePrivateKeyBytes = await X25519.privateKeyToBytes({ privateKey: audiencePrivateKey });
      const audienceKeyId = await Encryption.getKeyId(audiencePublicKey);
      const sealedPrivateKey = await Encryption.wrapPublicAudienceSeal({
        privateKeyBytes : audiencePrivateKeyBytes,
        keyInput        : {
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          audienceKeyId,
          derivationScheme : PUBLIC_AUDIENCE_SEAL_DERIVATION_SCHEME,
          keyId            : sealingKeyId,
          module           : 'https://example.com/module',
          publicKey,
          rootContextId    : 'page1',
          rootPath         : 'page',
        },
      });
      const baseEncryption = await Encryption.buildEncryptionProperty({
        initializationVector : iv,
        key                  : cek,
        publicAudience       : { keyId: audienceKeyId, publicKeyJwk: audiencePublicKey, sealedPrivateKey },
        keyEncryptionInputs  : [{
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          derivationScheme : KeyDerivationScheme.ModulePath,
          keyId            : sealingKeyId,
          publicKey,
        }],
      });
      const disclosedCek = Encoder.bytesToBase64Url(cek);
      const disclosedAudienceKey = Encoder.bytesToBase64Url(audiencePrivateKeyBytes);

      // Private write with publicAudience and no disclosures parses cleanly.
      const privateWrite = await RecordsWrite.create({
        data       : TestDataGenerator.randomBytes(16),
        dataFormat : 'application/json',
        encryption : baseEncryption,
        module     : 'https://example.com/module',
        modulePath : 'page',
        signer     : Jws.createSigner(alice),
      });
      await RecordsWrite.parse(privateWrite.message);

      // Published with BOTH disclosures parses cleanly, and createFrom withdraw strips both.
      const publishedWrite = await RecordsWrite.createFrom({
        recordsWriteMessage : privateWrite.message,
        published           : true,
        encryption          : { ...baseEncryption, disclosedAudienceKey, disclosedCek },
        signer              : Jws.createSigner(alice),
      });
      await RecordsWrite.parse(publishedWrite.message);

      const withdrawnAuto = await RecordsWrite.createFrom({
        recordsWriteMessage : publishedWrite.message,
        published           : false,
        signer              : Jws.createSigner(alice),
      });
      await RecordsWrite.parse(withdrawnAuto.message);
      expect(withdrawnAuto.message.encryption!.disclosedCek).toBeUndefined();
      expect(withdrawnAuto.message.encryption!.disclosedAudienceKey).toBeUndefined();
      expect(withdrawnAuto.message.encryption!.publicAudience).toEqual(baseEncryption.publicAudience);

      // Published with disclosedCek but missing disclosedAudienceKey -> rejected.
      const missingAudienceKey = await RecordsWrite.create({
        data       : TestDataGenerator.randomBytes(16),
        dataFormat : 'application/json',
        encryption : { ...baseEncryption, disclosedCek },
        module     : 'https://example.com/module',
        modulePath : 'page',
        published  : true,
        signer     : Jws.createSigner(alice),
      });
      await expect(RecordsWrite.parse(missingAudienceKey.message)).rejects.toThrow(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionDisclosedAudienceKeyMissing
      );

      // Unpublished with disclosedAudienceKey -> rejected.
      const privateWithAudienceKey = await RecordsWrite.create({
        data       : TestDataGenerator.randomBytes(16),
        dataFormat : 'application/json',
        encryption : { ...baseEncryption, disclosedAudienceKey },
        module     : 'https://example.com/module',
        modulePath : 'page',
        published  : false,
        signer     : Jws.createSigner(alice),
      });
      await expect(RecordsWrite.parse(privateWithAudienceKey.message)).rejects.toThrow(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionDisclosedAudienceKeyNotAllowed
      );

      // Published with mismatched disclosedAudienceKey -> rejected.
      const wrongKeyBytes = await X25519.privateKeyToBytes({ privateKey: await X25519.generateKey() });
      const mismatchedAudienceKey = await RecordsWrite.create({
        data       : TestDataGenerator.randomBytes(16),
        dataFormat : 'application/json',
        encryption : { ...baseEncryption, disclosedAudienceKey: Encoder.bytesToBase64Url(wrongKeyBytes), disclosedCek },
        module     : 'https://example.com/module',
        modulePath : 'page',
        published  : true,
        signer     : Jws.createSigner(alice),
      });
      await expect(RecordsWrite.parse(mismatchedAudienceKey.message)).rejects.toThrow(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionDisclosedAudienceKeyMismatch
      );

      // disclosedAudienceKey without publicAudience -> rejected.
      const { publicAudience: _, ...noBundle } = baseEncryption;
      const orphanAudienceKey = await RecordsWrite.create({
        data       : TestDataGenerator.randomBytes(16),
        dataFormat : 'application/json',
        encryption : { ...noBundle, disclosedAudienceKey, disclosedCek },
        module     : 'https://example.com/module',
        modulePath : 'page',
        published  : true,
        signer     : Jws.createSigner(alice),
      });
      await expect(RecordsWrite.parse(orphanAudienceKey.message)).rejects.toThrow(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionDisclosedAudienceKeyNotAllowed
      );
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
