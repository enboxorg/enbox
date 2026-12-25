import type { DidResolver } from '@enbox/dids';
import type { GeneralJws } from '../types/jws-types.js';
import type { AuthorizationModel, DelegatedGrantRecordsWriteMessage } from '../types/message-types.js';

import { Cid } from '../utils/cid.js';
import { GeneralJwsVerifier } from '../jose/jws/general/verifier.js';
import { parsePermissionGrantWithBytes } from '../modules/permission-grant-parser.js';
import { RecordsWrite } from '../interfaces/records-write.js';
import { DwnError, DwnErrorCode } from './dwn-error.js';

/**
 * Verifies an embedded delegated permission grant: validates its grant envelope
 * and payload bounds, verifies RecordsWrite structure and initial-write identity,
 * binds the exact decoded `encodedData` bytes to `descriptor.dataCid`, and
 * cryptographically verifies the grantor's signature.
 */
async function verifyDelegatedGrant(
  grantMessage: DelegatedGrantRecordsWriteMessage,
  didResolver: DidResolver,
): Promise<void> {
  const { dataBytes } = parsePermissionGrantWithBytes(grantMessage);
  const parsedGrant = await RecordsWrite.parse(grantMessage);

  if (!await RecordsWrite.isInitialWrite(parsedGrant.message)) {
    throw new DwnError(
      DwnErrorCode.AuthenticateDelegatedGrantNotInitialWrite,
      'delegated grant must be an initial RecordsWrite'
    );
  }

  const actualDataCid = await Cid.computeDagPbCidFromBytes(dataBytes);
  if (actualDataCid !== parsedGrant.message.descriptor.dataCid) {
    throw new DwnError(
      DwnErrorCode.AuthenticateDelegatedGrantDataCidMismatch,
      `delegated grant data CID ${actualDataCid} does not match descriptor.dataCid ${parsedGrant.message.descriptor.dataCid}`
    );
  }

  await GeneralJwsVerifier.verifySignatures(parsedGrant.message.authorization.signature, didResolver);
}

/**
 * Verifies all the signature(s) within the authorization property.
 * If an attestation JWS is provided, its signatures are also cryptographically verified.
 *
 * @throws {Error} if fails authentication
 */
export async function authenticate(
  authorizationModel: AuthorizationModel | undefined,
  didResolver: DidResolver,
  attestation?: GeneralJws
): Promise<void> {

  if (authorizationModel === undefined) {
    throw new DwnError(DwnErrorCode.AuthenticateJwsMissing, 'Missing JWS.');
  }

  await GeneralJwsVerifier.verifySignatures(authorizationModel.signature, didResolver);

  if (authorizationModel.ownerSignature !== undefined) {
    await GeneralJwsVerifier.verifySignatures(authorizationModel.ownerSignature, didResolver);
  }

  if (authorizationModel.authorDelegatedGrant !== undefined) {
    await verifyDelegatedGrant(authorizationModel.authorDelegatedGrant, didResolver);
  }

  if (authorizationModel.ownerDelegatedGrant !== undefined) {
    await verifyDelegatedGrant(authorizationModel.ownerDelegatedGrant, didResolver);
  }

  // cryptographically verify attestation signature(s) if present
  if (attestation !== undefined) {
    await GeneralJwsVerifier.verifySignatures(attestation, didResolver);
  }
}