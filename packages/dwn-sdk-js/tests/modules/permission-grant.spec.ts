import type { DataEncodedRecordsWriteMessage } from '../../src/types/records-types.js';
import type { ConnectSessionMetadata, RecordsPermissionScope } from '../../src/types/permission-types.js';

import sinon from 'sinon';
import { afterEach, describe, expect, it } from 'bun:test';

import { DwnErrorCode } from '../../src/core/dwn-error.js';
import { Jws } from '../../src/utils/jws.js';
import { Time } from '../../src/utils/time.js';
import { DwnInterfaceName, DwnMethodName, Encoder, PermissionGrant, PermissionsModule, RecordsWrite, TestDataGenerator } from '../../src/index.js';

describe('PermissionGrant', () => {
  afterEach(() => {
    sinon.restore();
  });

  it('should parse a permission grant message into a PermissionGrant', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const bob = await TestDataGenerator.generateDidKeyPersona();
    const scope: RecordsPermissionScope = {
      interface : DwnInterfaceName.Records,
      method    : DwnMethodName.Write,
      module    : 'https://example.com/module/test'
    };

    const permissionGrant = await PermissionsModule.createGrant({
      signer      : Jws.createSigner(alice),
      grantedTo   : bob.did,
      dateExpires : Time.createOffsetTimestamp({ seconds: 60 }),
      scope
    });

    const parsed = PermissionGrant.parse(permissionGrant.dataEncodedMessage);
    expect(parsed.id).toBe(permissionGrant.dataEncodedMessage.recordId);
    expect(parsed.grantor).toBe(alice.did);
    expect(parsed.grantee).toBe(bob.did);
    expect(parsed.scope).toEqual(scope);
    expect(parsed.dateExpires).toBeDefined();
  });

  it('should accept and parse staged connect session metadata from a permission grant', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const bob = await TestDataGenerator.generateDidKeyPersona();
    const createdAt = Time.getCurrentTimestamp();
    const connectSession: ConnectSessionMetadata = {
      id            : 'session-123',
      // Reader compatibility lands before official grant producers emit this field.
      applicationId : 'https://example.com',
      appName       : 'Sample App',
      appIcon       : 'https://example.com/icon.png',
      origin        : 'https://example.com',
      userAgent     : 'ExampleBrowser/1.0',
      platform      : 'MacIntel',
      language      : 'en-US',
      languages     : ['en-US', 'en'],
      timezone      : 'America/New_York',
      transport     : 'postMessage',
      createdAt,
      expiresAt     : Time.createOffsetTimestamp({ seconds: 86_400 }, createdAt),
    };

    const permissionGrant = await PermissionsModule.createGrant({
      signer      : Jws.createSigner(alice),
      grantedTo   : bob.did,
      dateExpires : connectSession.expiresAt,
      scope       : {
        interface : DwnInterfaceName.Records,
        method    : DwnMethodName.Read,
        module    : 'https://example.com/module/test',
      },
      connectSession,
    });

    PermissionsModule.validateSchema(permissionGrant.recordsWrite.message, permissionGrant.permissionGrantBytes);
    const parsed = PermissionGrant.parse(permissionGrant.dataEncodedMessage);
    expect(parsed.connectSession).toEqual(connectSession);
    expect(parsed.dateExpires).toBe(connectSession.expiresAt);
  });

  it('should reject oversized connect session metadata', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const bob = await TestDataGenerator.generateDidKeyPersona();
    const createdAt = Time.getCurrentTimestamp();
    const permissionGrant = await PermissionsModule.createGrant({
      signer      : Jws.createSigner(alice),
      grantedTo   : bob.did,
      dateExpires : Time.createOffsetTimestamp({ seconds: 86_400 }, createdAt),
      scope       : {
        interface : DwnInterfaceName.Records,
        method    : DwnMethodName.Read,
        module    : 'https://example.com/module/test',
      },
      connectSession: {
        id        : 'x'.repeat(129),
        createdAt,
        expiresAt : Time.createOffsetTimestamp({ seconds: 86_400 }, createdAt),
      },
    });

    expect(() => PermissionsModule.validateSchema(
      permissionGrant.recordsWrite.message,
      permissionGrant.permissionGrantBytes,
    )).toThrow('must NOT have more than 128 characters');
  });

  describe('parse() validation', () => {
    it('should throw if encodedData is missing', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();

      const permissionGrant = await PermissionsModule.createGrant({
        signer      : Jws.createSigner(alice),
        grantedTo   : bob.did,
        dateExpires : Time.createOffsetTimestamp({ seconds: 60 }),
        scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: 'https://example.com/module/test' }
      });

      const message = { ...permissionGrant.dataEncodedMessage };
      (message as any).encodedData = undefined;

      expect(() => PermissionGrant.parse(message)).toThrow(DwnErrorCode.PermissionGrantParseMissingEncodedData);
    });

    it('should throw if authorization is missing (unable to extract grantor)', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();

      const permissionGrant = await PermissionsModule.createGrant({
        signer      : Jws.createSigner(alice),
        grantedTo   : bob.did,
        dateExpires : Time.createOffsetTimestamp({ seconds: 60 }),
        scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: 'https://example.com/module/test' }
      });

      const message = { ...permissionGrant.dataEncodedMessage };
      delete (message as any).authorization;

      expect(() => PermissionGrant.parse(message)).toThrow(DwnErrorCode.PermissionGrantParseMissingAuthorization);
    });

    it('should throw if descriptor.recipient (grantee) is missing', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();

      const permissionGrant = await PermissionsModule.createGrant({
        signer      : Jws.createSigner(alice),
        grantedTo   : bob.did,
        dateExpires : Time.createOffsetTimestamp({ seconds: 60 }),
        scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: 'https://example.com/module/test' }
      });

      const message = {
        ...permissionGrant.dataEncodedMessage,
        descriptor: { ...permissionGrant.dataEncodedMessage.descriptor, recipient: undefined }
      };

      expect(() => PermissionGrant.parse(message as any)).toThrow(DwnErrorCode.PermissionGrantParseMissingRecipient);
    });

    it('should throw if scope is missing from the grant data', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();

      const permissionGrant = await PermissionsModule.createGrant({
        signer      : Jws.createSigner(alice),
        grantedTo   : bob.did,
        dateExpires : Time.createOffsetTimestamp({ seconds: 60 }),
        scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: 'https://example.com/module/test' }
      });

      // Re-encode data without `scope`
      const grantDataWithoutScope = { dateExpires: Time.createOffsetTimestamp({ seconds: 60 }) };
      const encodedBytes = Encoder.objectToBytes(grantDataWithoutScope);
      const message = {
        ...permissionGrant.dataEncodedMessage,
        descriptor  : { ...permissionGrant.dataEncodedMessage.descriptor, dataSize: encodedBytes.byteLength },
        encodedData : Encoder.bytesToBase64Url(encodedBytes),
      };

      expect(() => PermissionGrant.parse(message)).toThrow(DwnErrorCode.PermissionGrantParseMissingScope);
    });

    it('should throw if dateExpires is missing from the grant data', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();

      const permissionGrant = await PermissionsModule.createGrant({
        signer      : Jws.createSigner(alice),
        grantedTo   : bob.did,
        dateExpires : Time.createOffsetTimestamp({ seconds: 60 }),
        scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: 'https://example.com/module/test' }
      });

      // Re-encode data without `dateExpires`
      const grantDataWithoutExpiry = {
        scope: { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: 'https://example.com/module/test' }
      };
      const encodedBytes = Encoder.objectToBytes(grantDataWithoutExpiry);
      const message = {
        ...permissionGrant.dataEncodedMessage,
        descriptor  : { ...permissionGrant.dataEncodedMessage.descriptor, dataSize: encodedBytes.byteLength },
        encodedData : Encoder.bytesToBase64Url(encodedBytes),
      };

      expect(() => PermissionGrant.parse(message)).toThrow(DwnErrorCode.PermissionGrantParseMissingDateExpires);
    });

    it('should throw if decoded encodedData byte length does not match descriptor.dataSize', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();

      const permissionGrant = await PermissionsModule.createGrant({
        signer      : Jws.createSigner(alice),
        grantedTo   : bob.did,
        dateExpires : Time.createOffsetTimestamp({ seconds: 60 }),
        scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: 'https://example.com/module/test' }
      });

      const message = {
        ...permissionGrant.dataEncodedMessage,
        descriptor: {
          ...permissionGrant.dataEncodedMessage.descriptor,
          dataSize: permissionGrant.permissionGrantBytes.byteLength + 1,
        },
      };

      expect(() => PermissionGrant.parse(message)).toThrow(DwnErrorCode.PermissionGrantParseDataSizeMismatch);
    });

    it('should reject oversized encodedData with a small claimed dataSize before decoding', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();

      const permissionGrant = await PermissionsModule.createGrant({
        signer      : Jws.createSigner(alice),
        grantedTo   : bob.did,
        dateExpires : Time.createOffsetTimestamp({ seconds: 60 }),
        scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: 'https://example.com/module/test' }
      });

      const decodeSpy = sinon.spy(Encoder, 'base64UrlToBytes');
      const message = {
        ...permissionGrant.dataEncodedMessage,
        descriptor  : { ...permissionGrant.dataEncodedMessage.descriptor, dataSize: 10 },
        encodedData : 'A'.repeat(13335),
      };

      expect(() => PermissionGrant.parse(message)).toThrow(DwnErrorCode.PermissionGrantParseEncodedDataTooLarge);
      expect(decodeSpy.called).toBe(false);
    });

    it('should parse an exact 10,000-byte / 13,334-char grant with a single base64url decode', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();
      const dateExpires = Time.createOffsetTimestamp({ seconds: 60 });
      const scope: RecordsPermissionScope = {
        interface : DwnInterfaceName.Records,
        method    : DwnMethodName.Write,
        module    : 'https://example.com/module/test',
      };

      const baseBytes = Encoder.objectToBytes({
        dateExpires,
        description : '',
        delegated   : true,
        scope,
      });
      const exactGrant = await PermissionsModule.createGrant({
        signer      : Jws.createSigner(alice),
        grantedTo   : bob.did,
        dateExpires,
        delegated   : true,
        description : 'a'.repeat(10000 - baseBytes.byteLength),
        scope,
      });

      expect(exactGrant.permissionGrantBytes.byteLength).toBe(10000);
      expect(exactGrant.dataEncodedMessage.encodedData.length).toBe(13334);

      const decodeSpy = sinon.spy(Encoder, 'base64UrlToBytes');
      const parsed = PermissionGrant.parse(exactGrant.dataEncodedMessage);
      expect(parsed.id).toBe(exactGrant.dataEncodedMessage.recordId);
      expect(decodeSpy.callCount).toBe(1);
    });

    it('should reject a grant with non-integer, negative, or over-limit descriptor.dataSize before decoding', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();

      const permissionGrant = await PermissionsModule.createGrant({
        signer      : Jws.createSigner(alice),
        grantedTo   : bob.did,
        dateExpires : Time.createOffsetTimestamp({ seconds: 60 }),
        scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: 'https://example.com/module/test' }
      });

      const decodeSpy = sinon.spy(Encoder, 'base64UrlToBytes');
      for (const badSize of [-1, 1.5, 10001, Number.NaN]) {
        const message = {
          ...permissionGrant.dataEncodedMessage,
          descriptor: { ...permissionGrant.dataEncodedMessage.descriptor, dataSize: badSize },
        };
        expect(() => PermissionGrant.parse(message)).toThrow(DwnErrorCode.PermissionGrantParseInvalidDataSize);
      }
      expect(decodeSpy.called).toBe(false);
    });

    it('should reject grants with wrong module, wrong modulePath, or non-root parentId', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();

      const permissionGrant = await PermissionsModule.createGrant({
        signer      : Jws.createSigner(alice),
        grantedTo   : bob.did,
        dateExpires : Time.createOffsetTimestamp({ seconds: 60 }),
        scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: 'https://example.com/module/test' }
      });

      const wrongModuleMessage = {
        ...permissionGrant.dataEncodedMessage,
        descriptor: { ...permissionGrant.dataEncodedMessage.descriptor, module: 'https://example.com/other' },
      };
      expect(() => PermissionGrant.parse(wrongModuleMessage)).toThrow(DwnErrorCode.PermissionGrantParseInvalidModule);

      const wrongPathMessage = {
        ...permissionGrant.dataEncodedMessage,
        descriptor: { ...permissionGrant.dataEncodedMessage.descriptor, modulePath: PermissionsModule.requestPath },
      };
      expect(() => PermissionGrant.parse(wrongPathMessage)).toThrow(DwnErrorCode.PermissionGrantParseInvalidModulePath);

      const childGrantMessage = {
        ...permissionGrant.dataEncodedMessage,
        descriptor: { ...permissionGrant.dataEncodedMessage.descriptor, parentId: 'parent-record-id' },
      };
      expect(() => PermissionGrant.parse(childGrantMessage)).toThrow(DwnErrorCode.PermissionGrantParseParentIdNotAllowed);
    });

    it('should reject a grant carrying a nested authorDelegatedGrant while preserving owner retention metadata', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();
      const carol = await TestDataGenerator.generateDidKeyPersona();

      const outerGrant = await PermissionsModule.createGrant({
        signer      : Jws.createSigner(alice),
        grantedTo   : bob.did,
        dateExpires : Time.createOffsetTimestamp({ seconds: 60 }),
        delegated   : true,
        scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: 'https://example.com/module/test' },
      });

      const nestedGrantWrite = await RecordsWrite.create({
        signer         : Jws.createSigner(bob),
        delegatedGrant : outerGrant.dataEncodedMessage,
        recipient      : carol.did,
        module         : PermissionsModule.uri,
        modulePath     : PermissionsModule.grantPath,
        dataFormat     : 'application/json',
        data           : outerGrant.permissionGrantBytes,
        tags           : { module: 'https://example.com/module/test' },
      });
      const nestedGrantMessage: DataEncodedRecordsWriteMessage = {
        ...nestedGrantWrite.message,
        encodedData: Encoder.bytesToBase64Url(outerGrant.permissionGrantBytes),
      };

      expect(() => PermissionGrant.parse(nestedGrantMessage)).toThrow(
        DwnErrorCode.PermissionGrantParseNestedAuthorDelegatedGrant
      );

      // Owner retention metadata (`ownerSignature` / `ownerDelegatedGrant`) must remain allowed.
      const retainedGrantWrite = await RecordsWrite.parse(outerGrant.recordsWrite.message);
      await retainedGrantWrite.signAsOwner(Jws.createSigner(carol));
      const retainedGrantMessage: DataEncodedRecordsWriteMessage = {
        ...retainedGrantWrite.message,
        encodedData: outerGrant.dataEncodedMessage.encodedData,
      };
      const parsedRetained = PermissionGrant.parse(retainedGrantMessage);
      expect(parsedRetained.grantor).toBe(alice.did);
      expect(parsedRetained.grantee).toBe(bob.did);
    });

    it('should reject invalid base64url, invalid JSON, and non-object JSON payloads', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();

      const permissionGrant = await PermissionsModule.createGrant({
        signer      : Jws.createSigner(alice),
        grantedTo   : bob.did,
        dateExpires : Time.createOffsetTimestamp({ seconds: 60 }),
        scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: 'https://example.com/module/test' },
      });

      const invalidBase64Message = {
        ...permissionGrant.dataEncodedMessage,
        descriptor  : { ...permissionGrant.dataEncodedMessage.descriptor, dataSize: 4 },
        encodedData : '!!!not-base64url!!!',
      };
      expect(() => PermissionGrant.parse(invalidBase64Message)).toThrow(DwnErrorCode.PermissionGrantParseInvalidData);

      for (const badPayload of ['{invalid', 'null', '[]']) {
        const badBytes = Encoder.stringToBytes(badPayload);
        const badMessage = {
          ...permissionGrant.dataEncodedMessage,
          descriptor  : { ...permissionGrant.dataEncodedMessage.descriptor, dataSize: badBytes.byteLength },
          encodedData : Encoder.bytesToBase64Url(badBytes),
        };
        expect(() => PermissionGrant.parse(badMessage)).toThrow(DwnErrorCode.PermissionGrantParseInvalidData);
      }
    });
  });
});
