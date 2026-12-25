import type { DataEncodedRecordsWriteMessage } from '../../src/types/records-types.js';
import type { Persona } from '../utils/test-data-generator.js';

import { describe, expect, it } from 'bun:test';
import { DidDht, DidKey, UniversalResolver } from '@enbox/dids';

import { authenticate } from '../../src/core/auth.js';
import { DwnErrorCode } from '../../src/core/dwn-error.js';
import { Encoder } from '../../src/utils/encoder.js';
import { Jws } from '../../src/utils/jws.js';
import { PermissionGrant } from '../../src/modules/permission-grant.js';
import { PermissionsModule } from '../../src/modules/permissions.js';
import { RecordsWrite } from '../../src/interfaces/records-write.js';
import { TestDataGenerator } from '../utils/test-data-generator.js';
import { Time } from '../../src/utils/time.js';
import { DwnInterfaceName, DwnMethodName } from '../../src/enums/dwn-interface-method.js';

describe('Auth', () => {
  const didResolver = new UniversalResolver({ didResolvers: [DidKey, DidDht] });
  const moduleA = 'https://example.com/module/app-a';
  const moduleB = 'https://example.com/module/app-b';

  const createDelegatedGrant = (
    grantor: Persona,
    grantee: Persona,
    module = moduleA,
  ): ReturnType<typeof PermissionsModule.createGrant> => PermissionsModule.createGrant({
    signer      : Jws.createSigner(grantor),
    grantedTo   : grantee.did,
    dateExpires : Time.createOffsetTimestamp({ seconds: 60 }),
    delegated   : true,
    scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module },
  });

  const createDelegatedWrite = (
    signer: Persona,
    delegatedGrant: DataEncodedRecordsWriteMessage,
    module = moduleA,
  ): Promise<RecordsWrite> => RecordsWrite.create({
    signer     : Jws.createSigner(signer),
    delegatedGrant,
    module,
    modulePath : 'note',
    dataFormat : 'text/plain',
    data       : Encoder.stringToBytes('hello'),
  });

  const tamperSameLength = (
    grant: Awaited<ReturnType<typeof PermissionsModule.createGrant>>,
    replacementModule = moduleB,
  ): string => {
    const tamperedBytes = Encoder.objectToBytes({
      ...grant.permissionGrantData,
      scope: { ...grant.permissionGrantData.scope, module: replacementModule },
    });
    expect(tamperedBytes.byteLength).toBe(grant.permissionGrantBytes.byteLength);
    return Encoder.bytesToBase64Url(tamperedBytes);
  };

  describe('authenticate()', () => {
    it('should throw if given JWS is `undefined`', async () => {
      await expect(authenticate(undefined, didResolver)).rejects.toThrow(DwnErrorCode.AuthenticateJwsMissing);
    });

    it('should authenticate formatted multibyte JSON with a trailing newline and exact 10,000-byte grants', async () => {
      const [alice, bob] = await Promise.all([TestDataGenerator.generateDidKeyPersona(), TestDataGenerator.generateDidKeyPersona()]);
      const dateExpires = Time.createOffsetTimestamp({ seconds: 60 });
      const scope = { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: moduleA } as const;

      const formattedBytes = Encoder.stringToBytes(`${JSON.stringify({
        dateExpires,
        delegated   : true,
        description : 'héllo 🌍 café',
        scope,
      }, null, 2)}\n`);
      const formattedWrite = await RecordsWrite.create({
        signer     : Jws.createSigner(alice),
        recipient  : bob.did,
        module     : PermissionsModule.uri,
        modulePath : PermissionsModule.grantPath,
        dataFormat : 'application/json',
        data       : formattedBytes,
        tags       : { module: moduleA },
      });
      const formattedGrant: DataEncodedRecordsWriteMessage = {
        ...formattedWrite.message,
        encodedData: Encoder.bytesToBase64Url(formattedBytes),
      };
      const writeFormatted = await createDelegatedWrite(bob, formattedGrant);
      await expect(authenticate(writeFormatted.message.authorization, didResolver)).resolves.toBeUndefined();

      const baseBytes = Encoder.objectToBytes({ dateExpires, description: '', delegated: true, scope });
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
      const writeExact = await createDelegatedWrite(bob, exactGrant.dataEncodedMessage);
      await expect(authenticate(writeExact.message.authorization, didResolver)).resolves.toBeUndefined();
    });

    it('should reject same-length tampered encodedData and non-initial embedded grants', async () => {
      const [alice, bob] = await Promise.all([TestDataGenerator.generateDidKeyPersona(), TestDataGenerator.generateDidKeyPersona()]);
      const grant = await createDelegatedGrant(alice, bob);
      const outerWrite = await createDelegatedWrite(bob, grant.dataEncodedMessage);

      const tamperedAuth = structuredClone(outerWrite.message.authorization);
      tamperedAuth.authorDelegatedGrant!.encodedData = tamperSameLength(grant);
      await expect(authenticate(tamperedAuth, didResolver)).rejects.toThrow(DwnErrorCode.RecordsWriteDataCidMismatch);

      const grantUpdate = await RecordsWrite.createFrom({
        recordsWriteMessage : grant.recordsWrite.message,
        data                : grant.permissionGrantBytes,
        signer              : Jws.createSigner(alice),
      });
      const nonInitialAuth = structuredClone(outerWrite.message.authorization);
      nonInitialAuth.authorDelegatedGrant = { ...grantUpdate.message, encodedData: grant.dataEncodedMessage.encodedData };
      await expect(authenticate(nonInitialAuth, didResolver)).rejects.toThrow(DwnErrorCode.AuthenticateDelegatedGrantNotInitialWrite);
    });

    it('should authenticate an embedded grant carrying ownerDelegatedGrant retention metadata', async () => {
      const [alice, bob, carol, ownerDevice] = await Promise.all([
        TestDataGenerator.generateDidKeyPersona(),
        TestDataGenerator.generateDidKeyPersona(),
        TestDataGenerator.generateDidKeyPersona(),
        TestDataGenerator.generateDidKeyPersona(),
      ]);

      const aliceToBob = await createDelegatedGrant(alice, bob);
      const carolRetentionGrant = await createDelegatedGrant(carol, ownerDevice, PermissionsModule.uri);

      const retainedGrantWrite = await RecordsWrite.parse(aliceToBob.recordsWrite.message);
      await retainedGrantWrite.signAsOwnerDelegate(Jws.createSigner(ownerDevice), carolRetentionGrant.dataEncodedMessage);
      const retainedGrant: DataEncodedRecordsWriteMessage = {
        ...retainedGrantWrite.message,
        encodedData: aliceToBob.dataEncodedMessage.encodedData,
      };

      expect(retainedGrant.authorization.ownerSignature).toBeDefined();
      expect(retainedGrant.authorization.ownerDelegatedGrant).toEqual(carolRetentionGrant.dataEncodedMessage);
      expect(PermissionGrant.parse(retainedGrant).grantor).toBe(alice.did);

      const write = await createDelegatedWrite(bob, retainedGrant);
      await expect(authenticate(write.message.authorization, didResolver)).resolves.toBeUndefined();
    });

    it('should validate simultaneous outer author and owner grants and reject mixed valid/invalid pairs', async () => {
      const [alice, bob, authorDevice, ownerDevice] = await Promise.all([
        TestDataGenerator.generateDidKeyPersona(),
        TestDataGenerator.generateDidKeyPersona(),
        TestDataGenerator.generateDidKeyPersona(),
        TestDataGenerator.generateDidKeyPersona(),
      ]);

      const authorGrant = await createDelegatedGrant(bob, authorDevice);
      const ownerGrant = await createDelegatedGrant(alice, ownerDevice);
      const dualGrantWrite = await createDelegatedWrite(authorDevice, authorGrant.dataEncodedMessage);
      await dualGrantWrite.signAsOwnerDelegate(Jws.createSigner(ownerDevice), ownerGrant.dataEncodedMessage);

      await expect(authenticate(dualGrantWrite.message.authorization, didResolver)).resolves.toBeUndefined();

      const invalidOwnerAuth = structuredClone(dualGrantWrite.message.authorization);
      invalidOwnerAuth.ownerDelegatedGrant!.encodedData = tamperSameLength(ownerGrant);
      await expect(authenticate(invalidOwnerAuth, didResolver)).rejects.toThrow(DwnErrorCode.RecordsWriteDataCidMismatch);

      const invalidAuthorAuth = structuredClone(dualGrantWrite.message.authorization);
      invalidAuthorAuth.authorDelegatedGrant!.encodedData = tamperSameLength(authorGrant);
      await expect(authenticate(invalidAuthorAuth, didResolver)).rejects.toThrow(DwnErrorCode.RecordsWriteDataCidMismatch);
    });
  });
});
