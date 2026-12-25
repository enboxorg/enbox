import type { DataEncodedRecordsWriteMessage } from '../../src/types/records-types.js';
import type { ConnectSessionMetadata, RecordsPermissionScope } from '../../src/types/permission-types.js';

import sinon from 'sinon';
import { afterEach, beforeAll, describe, expect, it } from 'bun:test';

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
    let validGrant: Awaited<ReturnType<typeof PermissionsModule.createGrant>>;

    beforeAll(async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();
      validGrant = await PermissionsModule.createGrant({
        signer      : Jws.createSigner(alice),
        grantedTo   : bob.did,
        dateExpires : Time.createOffsetTimestamp({ seconds: 60 }),
        delegated   : true,
        scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: 'https://example.com/module/test' },
      });
    });

    const withReplacedPayload = (payload: Record<string, unknown>): DataEncodedRecordsWriteMessage => {
      const encodedBytes = Encoder.objectToBytes(payload);
      return {
        ...validGrant.dataEncodedMessage,
        descriptor  : { ...validGrant.dataEncodedMessage.descriptor, dataSize: encodedBytes.byteLength },
        encodedData : Encoder.bytesToBase64Url(encodedBytes),
      };
    };

    it('should reject missing or invalid envelope fields', async () => {
      const bob = await TestDataGenerator.generateDidKeyPersona();
      const carol = await TestDataGenerator.generateDidKeyPersona();
      const nestedWrite = await RecordsWrite.create({
        signer         : Jws.createSigner(bob),
        delegatedGrant : validGrant.dataEncodedMessage,
        recipient      : carol.did,
        module         : PermissionsModule.uri,
        modulePath     : PermissionsModule.grantPath,
        dataFormat     : 'application/json',
        data           : validGrant.permissionGrantBytes,
        tags           : { module: 'https://example.com/module/test' },
      });

      const cases: Array<[string, () => DataEncodedRecordsWriteMessage, DwnErrorCode]> = [
        ['missing encodedData', (): DataEncodedRecordsWriteMessage => ({ ...validGrant.dataEncodedMessage, encodedData: undefined as any }), DwnErrorCode.PermissionGrantParseMissingEncodedData],
        ['missing authorization', (): DataEncodedRecordsWriteMessage => {
          const message = structuredClone(validGrant.dataEncodedMessage);
          delete (message as any).authorization;
          return message;
        }, DwnErrorCode.PermissionGrantParseMissingAuthorization],
        ['missing recipient', (): DataEncodedRecordsWriteMessage => ({ ...validGrant.dataEncodedMessage, descriptor: { ...validGrant.dataEncodedMessage.descriptor, recipient: undefined } }), DwnErrorCode.PermissionGrantParseMissingRecipient],
        ['wrong module', (): DataEncodedRecordsWriteMessage => ({ ...validGrant.dataEncodedMessage, descriptor: { ...validGrant.dataEncodedMessage.descriptor, module: 'https://example.com/other' } }), DwnErrorCode.PermissionGrantParseInvalidModule],
        ['wrong modulePath', (): DataEncodedRecordsWriteMessage => ({ ...validGrant.dataEncodedMessage, descriptor: { ...validGrant.dataEncodedMessage.descriptor, modulePath: PermissionsModule.requestPath } }), DwnErrorCode.PermissionGrantParseInvalidModulePath],
        ['wrong dataFormat', (): DataEncodedRecordsWriteMessage => ({ ...validGrant.dataEncodedMessage, descriptor: { ...validGrant.dataEncodedMessage.descriptor, dataFormat: 'text/plain' } }), DwnErrorCode.PermissionGrantParseInvalidDataFormat],
        ['non-root parentId', (): DataEncodedRecordsWriteMessage => ({ ...validGrant.dataEncodedMessage, descriptor: { ...validGrant.dataEncodedMessage.descriptor, parentId: 'parent-record-id' } }), DwnErrorCode.PermissionGrantParseParentIdNotAllowed],
        ['nested authorDelegatedGrant', (): DataEncodedRecordsWriteMessage => ({ ...nestedWrite.message, encodedData: validGrant.dataEncodedMessage.encodedData }), DwnErrorCode.PermissionGrantParseNestedAuthorDelegatedGrant],
      ];

      for (const [, buildMessage, expectedCode] of cases) {
        expect(() => PermissionGrant.parse(buildMessage())).toThrow(expectedCode);
      }
    });

    it('should reject missing required grant payload properties and malformed payloads', () => {
      const missingScope = withReplacedPayload({ dateExpires: Time.createOffsetTimestamp({ seconds: 60 }) });
      expect(() => PermissionGrant.parse(missingScope)).toThrow(DwnErrorCode.PermissionGrantParseMissingScope);

      const missingExpiry = withReplacedPayload({
        scope: { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: 'https://example.com/module/test' },
      });
      expect(() => PermissionGrant.parse(missingExpiry)).toThrow(DwnErrorCode.PermissionGrantParseMissingDateExpires);

      const invalidBase64 = {
        ...validGrant.dataEncodedMessage,
        descriptor  : { ...validGrant.dataEncodedMessage.descriptor, dataSize: 4 },
        encodedData : '!!!not-base64url!!!',
      };
      expect(() => PermissionGrant.parse(invalidBase64)).toThrow(DwnErrorCode.PermissionGrantParseInvalidData);

      for (const badPayload of ['{invalid', 'null', '[]']) {
        const badBytes = Encoder.stringToBytes(badPayload);
        const badMessage = {
          ...validGrant.dataEncodedMessage,
          descriptor  : { ...validGrant.dataEncodedMessage.descriptor, dataSize: badBytes.byteLength },
          encodedData : Encoder.bytesToBase64Url(badBytes),
        };
        expect(() => PermissionGrant.parse(badMessage)).toThrow(DwnErrorCode.PermissionGrantParseInvalidData);
      }
    });

    it('should enforce size bounds before decoding and reject decoded dataSize mismatches', () => {
      const decodeSpy = sinon.spy(Encoder, 'base64UrlToBytes');

      const oversized = {
        ...validGrant.dataEncodedMessage,
        descriptor  : { ...validGrant.dataEncodedMessage.descriptor, dataSize: 10 },
        encodedData : 'A'.repeat(13335),
      };
      expect(() => PermissionGrant.parse(oversized)).toThrow(DwnErrorCode.PermissionGrantParseEncodedDataTooLarge);

      for (const badSize of [-1, 1.5, 10001, Number.NaN]) {
        const message = {
          ...validGrant.dataEncodedMessage,
          descriptor: { ...validGrant.dataEncodedMessage.descriptor, dataSize: badSize },
        };
        expect(() => PermissionGrant.parse(message)).toThrow(DwnErrorCode.PermissionGrantParseInvalidDataSize);
      }
      expect(decodeSpy.called).toBe(false);

      const mismatched = {
        ...validGrant.dataEncodedMessage,
        descriptor: { ...validGrant.dataEncodedMessage.descriptor, dataSize: validGrant.permissionGrantBytes.byteLength + 1 },
      };
      expect(() => PermissionGrant.parse(mismatched)).toThrow(DwnErrorCode.PermissionGrantParseDataSizeMismatch);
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

      const baseBytes = Encoder.objectToBytes({ dateExpires, description: '', delegated: true, scope });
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
  });
});
