import type { DataEncodedRecordsWriteMessage } from '../../src/types/records-types.js';
import type { RecordsPermissionScope } from '../../src/types/permission-types.js';

import sinon from 'sinon';
import { afterEach, describe, expect, it } from 'bun:test';
import { DidDht, DidKey, UniversalResolver } from '@enbox/dids';

import { authenticate } from '../../src/core/auth.js';
import { DwnErrorCode } from '../../src/core/dwn-error.js';
import { Encoder } from '../../src/utils/encoder.js';
import { Jws } from '../../src/utils/jws.js';
import { PermissionsModule } from '../../src/modules/permissions.js';
import { RecordsWrite } from '../../src/interfaces/records-write.js';
import { TestDataGenerator } from '../utils/test-data-generator.js';
import { Time } from '../../src/utils/time.js';
import { DwnInterfaceName, DwnMethodName } from '../../src/enums/dwn-interface-method.js';

describe('Auth', () => {
  const didResolver = new UniversalResolver({ didResolvers: [DidKey, DidDht] });

  afterEach(() => {
    sinon.restore();
  });

  describe('authenticate()', () => {
    it('should throw if given JWS is `undefined`', async () => {
      const jws = undefined;
      await expect(authenticate(jws, didResolver)).rejects.toThrow(DwnErrorCode.AuthenticateJwsMissing);
    });

    it('should authenticate an exact 10,000-byte / 13,334-char embedded delegated grant', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();
      const dateExpires = Time.createOffsetTimestamp({ seconds: 60 });
      const scope: RecordsPermissionScope = {
        interface : DwnInterfaceName.Records,
        method    : DwnMethodName.Write,
        module    : 'https://example.com/module/app',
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
        description : 'x'.repeat(10000 - baseBytes.byteLength),
        scope,
      });

      expect(exactGrant.permissionGrantBytes.byteLength).toBe(10000);
      expect(exactGrant.dataEncodedMessage.encodedData.length).toBe(13334);

      const write = await RecordsWrite.create({
        signer         : Jws.createSigner(bob),
        delegatedGrant : exactGrant.dataEncodedMessage,
        module         : 'https://example.com/module/app',
        modulePath     : 'note',
        dataFormat     : 'text/plain',
        data           : Encoder.stringToBytes('hello'),
      });

      await expect(authenticate(write.message.authorization, didResolver)).resolves.toBeUndefined();
    });

    it('should authenticate a formatted multibyte JSON grant with a trailing newline using exact original bytes', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();

      const formattedJson = `${JSON.stringify({
        dateExpires : Time.createOffsetTimestamp({ seconds: 60 }),
        delegated   : true,
        description : 'héllo 🌍 café',
        scope       : {
          interface : DwnInterfaceName.Records,
          method    : DwnMethodName.Write,
          module    : 'https://example.com/module/app',
        },
      }, null, 2)}\n`;
      const formattedBytes = Encoder.stringToBytes(formattedJson);

      const grantWrite = await RecordsWrite.create({
        signer     : Jws.createSigner(alice),
        recipient  : bob.did,
        module     : PermissionsModule.uri,
        modulePath : PermissionsModule.grantPath,
        dataFormat : 'application/json',
        data       : formattedBytes,
        tags       : { module: 'https://example.com/module/app' },
      });
      const formattedGrant: DataEncodedRecordsWriteMessage = {
        ...grantWrite.message,
        encodedData: Encoder.bytesToBase64Url(formattedBytes),
      };

      const write = await RecordsWrite.create({
        signer         : Jws.createSigner(bob),
        delegatedGrant : formattedGrant,
        module         : 'https://example.com/module/app',
        modulePath     : 'note',
        dataFormat     : 'text/plain',
        data           : Encoder.stringToBytes('payload'),
      });

      await expect(authenticate(write.message.authorization, didResolver)).resolves.toBeUndefined();
    });

    it('should reject oversized encodedData with a small claimed dataSize before decoding', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();

      const grant = await PermissionsModule.createGrant({
        signer      : Jws.createSigner(alice),
        grantedTo   : bob.did,
        dateExpires : Time.createOffsetTimestamp({ seconds: 60 }),
        delegated   : true,
        scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: 'https://example.com/module/app' },
      });

      const write = await RecordsWrite.create({
        signer         : Jws.createSigner(bob),
        delegatedGrant : grant.dataEncodedMessage,
        module         : 'https://example.com/module/app',
        modulePath     : 'note',
        dataFormat     : 'text/plain',
        data           : Encoder.stringToBytes('hello'),
      });

      const oversizedEncodedData = 'A'.repeat(13335);
      const authorization = structuredClone(write.message.authorization);
      authorization.authorDelegatedGrant!.descriptor.dataSize = 10;
      authorization.authorDelegatedGrant!.encodedData = oversizedEncodedData;

      const decodeSpy = sinon.spy(Encoder, 'base64UrlToBytes');
      await expect(authenticate(authorization, didResolver)).rejects.toThrow(
        DwnErrorCode.PermissionGrantParseEncodedDataTooLarge
      );
      expect(decodeSpy.calledWith(oversizedEncodedData)).toBe(false);
    });

    it('should reject same-length tampered encodedData in authorDelegatedGrant and ownerDelegatedGrant', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();
      const carol = await TestDataGenerator.generateDidKeyPersona();

      const grant = await PermissionsModule.createGrant({
        signer      : Jws.createSigner(alice),
        grantedTo   : bob.did,
        dateExpires : Time.createOffsetTimestamp({ seconds: 60 }),
        delegated   : true,
        scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: 'https://example.com/module/app-a' },
      });

      const tamperedBytes = Encoder.objectToBytes({
        ...grant.permissionGrantData,
        scope: { ...grant.permissionGrantData.scope, module: 'https://example.com/module/app-b' },
      });
      expect(tamperedBytes.byteLength).toBe(grant.permissionGrantBytes.byteLength);
      const tamperedEncodedData = Encoder.bytesToBase64Url(tamperedBytes);

      const authorWrite = await RecordsWrite.create({
        signer         : Jws.createSigner(bob),
        delegatedGrant : grant.dataEncodedMessage,
        module         : 'https://example.com/module/app-b',
        modulePath     : 'note',
        dataFormat     : 'text/plain',
        data           : Encoder.stringToBytes('hello'),
      });
      const tamperedAuthorAuth = structuredClone(authorWrite.message.authorization);
      tamperedAuthorAuth.authorDelegatedGrant!.encodedData = tamperedEncodedData;

      await expect(authenticate(tamperedAuthorAuth, didResolver)).rejects.toThrow(
        DwnErrorCode.AuthenticateDelegatedGrantDataCidMismatch
      );

      const ownerWrite = await RecordsWrite.create({
        signer     : Jws.createSigner(carol),
        module     : 'https://example.com/module/app-b',
        modulePath : 'note',
        dataFormat : 'text/plain',
        data       : Encoder.stringToBytes('hello'),
      });
      await ownerWrite.signAsOwnerDelegate(Jws.createSigner(bob), grant.dataEncodedMessage);
      const tamperedOwnerAuth = structuredClone(ownerWrite.message.authorization);
      tamperedOwnerAuth.ownerDelegatedGrant!.encodedData = tamperedEncodedData;

      await expect(authenticate(tamperedOwnerAuth, didResolver)).rejects.toThrow(
        DwnErrorCode.AuthenticateDelegatedGrantDataCidMismatch
      );
    });

    it('should reject an embedded delegated grant with dataSize mismatch', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();

      const grant = await PermissionsModule.createGrant({
        signer      : Jws.createSigner(alice),
        grantedTo   : bob.did,
        dateExpires : Time.createOffsetTimestamp({ seconds: 60 }),
        delegated   : true,
        scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: 'https://example.com/module/app' },
      });

      const write = await RecordsWrite.create({
        signer         : Jws.createSigner(bob),
        delegatedGrant : grant.dataEncodedMessage,
        module         : 'https://example.com/module/app',
        modulePath     : 'note',
        dataFormat     : 'text/plain',
        data           : Encoder.stringToBytes('hello'),
      });

      const differentSizeBytes = Encoder.objectToBytes({
        ...grant.permissionGrantData,
        description: 'longer description changes length',
      });
      const authWithSizeMismatch = structuredClone(write.message.authorization);
      authWithSizeMismatch.authorDelegatedGrant!.encodedData = Encoder.bytesToBase64Url(differentSizeBytes);

      await expect(authenticate(authWithSizeMismatch, didResolver)).rejects.toThrow(
        DwnErrorCode.PermissionGrantParseDataSizeMismatch
      );
    });

    it('should reject embedded delegated grants with wrong module, wrong modulePath, or non-initial write', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();

      const grantData = {
        dateExpires : Time.createOffsetTimestamp({ seconds: 60 }),
        delegated   : true,
        scope       : {
          interface : DwnInterfaceName.Records,
          method    : DwnMethodName.Write,
          module    : 'https://example.com/module/app',
        },
      };
      const grantBytes = Encoder.objectToBytes(grantData);

      // Valid RecordsWrite signed by Alice with intact bytes, but wrong `module`.
      const wrongModuleWrite = await RecordsWrite.create({
        signer     : Jws.createSigner(alice),
        recipient  : bob.did,
        module     : 'https://example.com/not-permissions',
        modulePath : PermissionsModule.grantPath,
        dataFormat : 'application/json',
        data       : grantBytes,
      });
      const wrongModuleGrant: DataEncodedRecordsWriteMessage = {
        ...wrongModuleWrite.message,
        encodedData: Encoder.bytesToBase64Url(grantBytes),
      };

      // Valid RecordsWrite signed by Alice under PermissionsModule, but wrong `modulePath`.
      const wrongPathWrite = await RecordsWrite.create({
        signer     : Jws.createSigner(alice),
        recipient  : bob.did,
        module     : PermissionsModule.uri,
        modulePath : PermissionsModule.requestPath,
        dataFormat : 'application/json',
        data       : grantBytes,
      });
      const wrongPathGrant: DataEncodedRecordsWriteMessage = {
        ...wrongPathWrite.message,
        encodedData: Encoder.bytesToBase64Url(grantBytes),
      };

      // Non-initial RecordsWrite update under PermissionsModule `grant` with intact bytes & valid signature.
      const initialGrant = await PermissionsModule.createGrant({
        signer      : Jws.createSigner(alice),
        grantedTo   : bob.did,
        dateExpires : Time.createOffsetTimestamp({ seconds: 60 }),
        delegated   : true,
        scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: 'https://example.com/module/app' },
      });
      const updatedGrantWrite = await RecordsWrite.createFrom({
        recordsWriteMessage : initialGrant.recordsWrite.message,
        data                : grantBytes,
        signer              : Jws.createSigner(alice),
      });
      const nonInitialGrant: DataEncodedRecordsWriteMessage = {
        ...updatedGrantWrite.message,
        encodedData: Encoder.bytesToBase64Url(grantBytes),
      };

      const outerWrite = await RecordsWrite.create({
        signer         : Jws.createSigner(bob),
        delegatedGrant : initialGrant.dataEncodedMessage,
        module         : 'https://example.com/module/app',
        modulePath     : 'note',
        dataFormat     : 'text/plain',
        data           : Encoder.stringToBytes('hello'),
      });

      const authWrongModule = structuredClone(outerWrite.message.authorization);
      authWrongModule.authorDelegatedGrant = wrongModuleGrant;
      await expect(authenticate(authWrongModule, didResolver)).rejects.toThrow(
        DwnErrorCode.PermissionGrantParseInvalidModule
      );

      const authWrongPath = structuredClone(outerWrite.message.authorization);
      authWrongPath.authorDelegatedGrant = wrongPathGrant;
      await expect(authenticate(authWrongPath, didResolver)).rejects.toThrow(
        DwnErrorCode.PermissionGrantParseInvalidModulePath
      );

      const authNonInitial = structuredClone(outerWrite.message.authorization);
      authNonInitial.authorDelegatedGrant = nonInitialGrant;
      await expect(authenticate(authNonInitial, didResolver)).rejects.toThrow(
        DwnErrorCode.AuthenticateDelegatedGrantNotInitialWrite
      );
    });

    it('should reject a nested authorDelegatedGrant and allow owner-retained grants', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();
      const carol = await TestDataGenerator.generateDidKeyPersona();

      const aliceToBob = await PermissionsModule.createGrant({
        signer      : Jws.createSigner(alice),
        grantedTo   : bob.did,
        dateExpires : Time.createOffsetTimestamp({ seconds: 60 }),
        delegated   : true,
        scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: 'https://example.com/module/app' },
      });

      const bobToCarolWrite = await RecordsWrite.create({
        signer         : Jws.createSigner(bob),
        delegatedGrant : aliceToBob.dataEncodedMessage,
        recipient      : carol.did,
        module         : PermissionsModule.uri,
        modulePath     : PermissionsModule.grantPath,
        dataFormat     : 'application/json',
        data           : aliceToBob.permissionGrantBytes,
        tags           : { module: 'https://example.com/module/app' },
      });
      const nestedGrant: DataEncodedRecordsWriteMessage = {
        ...bobToCarolWrite.message,
        encodedData: Encoder.bytesToBase64Url(aliceToBob.permissionGrantBytes),
      };

      const outerWrite = await RecordsWrite.create({
        signer         : Jws.createSigner(bob),
        delegatedGrant : aliceToBob.dataEncodedMessage,
        module         : 'https://example.com/module/app',
        modulePath     : 'note',
        dataFormat     : 'text/plain',
        data           : Encoder.stringToBytes('hello'),
      });
      const authWithNested = structuredClone(outerWrite.message.authorization);
      authWithNested.authorDelegatedGrant = nestedGrant;

      await expect(authenticate(authWithNested, didResolver)).rejects.toThrow(
        DwnErrorCode.PermissionGrantParseNestedAuthorDelegatedGrant
      );

      // Owner retention metadata (`ownerSignature` + `ownerDelegatedGrant`) on a delegated grant must remain valid.
      const retainedGrantWrite = await RecordsWrite.parse(aliceToBob.recordsWrite.message);
      await retainedGrantWrite.signAsOwner(Jws.createSigner(carol));
      const retainedGrant: DataEncodedRecordsWriteMessage = {
        ...retainedGrantWrite.message,
        encodedData: aliceToBob.dataEncodedMessage.encodedData,
      };
      const writeWithRetainedGrant = await RecordsWrite.create({
        signer         : Jws.createSigner(bob),
        delegatedGrant : retainedGrant,
        module         : 'https://example.com/module/app',
        modulePath     : 'note',
        dataFormat     : 'text/plain',
        data           : Encoder.stringToBytes('hello'),
      });
      await expect(authenticate(writeWithRetainedGrant.message.authorization, didResolver)).resolves.toBeUndefined();
    });

    it('should validate simultaneous outer authorDelegatedGrant and ownerDelegatedGrant and reject mixed valid/invalid pairs', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();
      const authorDevice = await TestDataGenerator.generateDidKeyPersona();
      const ownerDevice = await TestDataGenerator.generateDidKeyPersona();

      const authorGrant = await PermissionsModule.createGrant({
        signer      : Jws.createSigner(bob),
        grantedTo   : authorDevice.did,
        dateExpires : Time.createOffsetTimestamp({ seconds: 60 }),
        delegated   : true,
        scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: 'https://example.com/module/app-a' },
      });

      const ownerGrant = await PermissionsModule.createGrant({
        signer      : Jws.createSigner(alice),
        grantedTo   : ownerDevice.did,
        dateExpires : Time.createOffsetTimestamp({ seconds: 60 }),
        delegated   : true,
        scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: 'https://example.com/module/app-a' },
      });

      const dualGrantWrite = await RecordsWrite.create({
        signer         : Jws.createSigner(authorDevice),
        delegatedGrant : authorGrant.dataEncodedMessage,
        module         : 'https://example.com/module/app-a',
        modulePath     : 'note',
        dataFormat     : 'text/plain',
        data           : Encoder.stringToBytes('hello'),
      });
      await dualGrantWrite.signAsOwnerDelegate(Jws.createSigner(ownerDevice), ownerGrant.dataEncodedMessage);

      // Both valid -> passes.
      await expect(authenticate(dualGrantWrite.message.authorization, didResolver)).resolves.toBeUndefined();

      // Valid authorDelegatedGrant + tampered ownerDelegatedGrant -> rejected.
      const tamperedOwnerBytes = Encoder.objectToBytes({
        ...ownerGrant.permissionGrantData,
        scope: { ...ownerGrant.permissionGrantData.scope, module: 'https://example.com/module/app-b' },
      });
      expect(tamperedOwnerBytes.byteLength).toBe(ownerGrant.permissionGrantBytes.byteLength);
      const mixedInvalidOwner = structuredClone(dualGrantWrite.message.authorization);
      mixedInvalidOwner.ownerDelegatedGrant!.encodedData = Encoder.bytesToBase64Url(tamperedOwnerBytes);
      await expect(authenticate(mixedInvalidOwner, didResolver)).rejects.toThrow(
        DwnErrorCode.AuthenticateDelegatedGrantDataCidMismatch
      );

      // Tampered authorDelegatedGrant + valid ownerDelegatedGrant -> rejected.
      const tamperedAuthorBytes = Encoder.objectToBytes({
        ...authorGrant.permissionGrantData,
        scope: { ...authorGrant.permissionGrantData.scope, module: 'https://example.com/module/app-b' },
      });
      expect(tamperedAuthorBytes.byteLength).toBe(authorGrant.permissionGrantBytes.byteLength);
      const mixedInvalidAuthor = structuredClone(dualGrantWrite.message.authorization);
      mixedInvalidAuthor.authorDelegatedGrant!.encodedData = Encoder.bytesToBase64Url(tamperedAuthorBytes);
      await expect(authenticate(mixedInvalidAuthor, didResolver)).rejects.toThrow(
        DwnErrorCode.AuthenticateDelegatedGrantDataCidMismatch
      );
    });
  });
});
