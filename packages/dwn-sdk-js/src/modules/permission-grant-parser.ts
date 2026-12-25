import type { DataEncodedRecordsWriteMessage } from '../types/records-types.js';
import type { PermissionGrantData } from '../types/permission-types.js';

import { Encoder } from '../utils/encoder.js';
import { Message } from '../core/message.js';
import { validateJsonSchema } from '../schema-validator.js';
import { DwnError, DwnErrorCode } from '../core/dwn-error.js';
import { PERMISSIONS_GRANT_MAX_DATA_SIZE, PERMISSIONS_GRANT_PATH, PERMISSIONS_MODULE_URI } from '../core/constants.js';

/**
 * Unpadded base64url character-length ceiling for `PERMISSIONS_GRANT_MAX_DATA_SIZE`.
 */
const PERMISSIONS_GRANT_MAX_ENCODED_DATA_LENGTH = Math.ceil(PERMISSIONS_GRANT_MAX_DATA_SIZE * 4 / 3);

export type ParsedPermissionGrantPayload = {
  grantor: string;
  data: PermissionGrantData;
  dataBytes: Uint8Array;
};

/**
 * Validates the structural envelope and size bounds of a permission grant message
 * before decoding `encodedData`, returning the extracted grantor DID.
 */
function validateGrantEnvelope(message: DataEncodedRecordsWriteMessage): string {
  if (typeof message.encodedData !== 'string') {
    throw new DwnError(
      DwnErrorCode.PermissionGrantParseMissingEncodedData,
      'permission grant message is missing encodedData'
    );
  }

  const grantor = Message.getSigner(message);
  if (grantor === undefined) {
    throw new DwnError(
      DwnErrorCode.PermissionGrantParseMissingAuthorization,
      'permission grant message is missing authorization (unable to extract grantor)'
    );
  }

  if (message.authorization.authorDelegatedGrant !== undefined) {
    throw new DwnError(
      DwnErrorCode.PermissionGrantParseNestedAuthorDelegatedGrant,
      'permission grant message must not contain an authorDelegatedGrant'
    );
  }

  if (message.descriptor.recipient === undefined) {
    throw new DwnError(
      DwnErrorCode.PermissionGrantParseMissingRecipient,
      'permission grant message is missing descriptor.recipient (grantee)'
    );
  }

  if (message.descriptor.module !== PERMISSIONS_MODULE_URI) {
    throw new DwnError(
      DwnErrorCode.PermissionGrantParseInvalidModule,
      `permission grant descriptor.module must be ${PERMISSIONS_MODULE_URI}`
    );
  }

  if (message.descriptor.modulePath !== PERMISSIONS_GRANT_PATH) {
    throw new DwnError(
      DwnErrorCode.PermissionGrantParseInvalidModulePath,
      `permission grant descriptor.modulePath must be ${PERMISSIONS_GRANT_PATH}`
    );
  }

  if (message.descriptor.dataFormat !== 'application/json') {
    throw new DwnError(
      DwnErrorCode.PermissionGrantParseInvalidDataFormat,
      'permission grant descriptor.dataFormat must be application/json'
    );
  }

  if (message.descriptor.parentId !== undefined) {
    throw new DwnError(
      DwnErrorCode.PermissionGrantParseParentIdNotAllowed,
      'permission grant message must be a root record (descriptor.parentId must be undefined)'
    );
  }

  const { dataSize } = message.descriptor;
  if (!Number.isInteger(dataSize) || dataSize < 0 || dataSize > PERMISSIONS_GRANT_MAX_DATA_SIZE) {
    throw new DwnError(
      DwnErrorCode.PermissionGrantParseInvalidDataSize,
      `permission grant descriptor.dataSize must be an integer between 0 and ${PERMISSIONS_GRANT_MAX_DATA_SIZE}`
    );
  }

  if (message.encodedData.length > PERMISSIONS_GRANT_MAX_ENCODED_DATA_LENGTH) {
    throw new DwnError(
      DwnErrorCode.PermissionGrantParseEncodedDataTooLarge,
      `permission grant encodedData length ${message.encodedData.length} exceeds maximum allowed length ${PERMISSIONS_GRANT_MAX_ENCODED_DATA_LENGTH}`
    );
  }

  return grantor;
}

/**
 * Decodes `encodedData` once, verifies its byte length matches `expectedDataSize`,
 * and validates the JSON payload against the `PermissionGrantData` schema.
 */
function decodeAndValidateGrantData(
  encodedData: string,
  expectedDataSize: number,
): { data: PermissionGrantData; dataBytes: Uint8Array } {
  let dataBytes: Uint8Array;
  try {
    dataBytes = Encoder.base64UrlToBytes(encodedData);
  } catch {
    throw new DwnError(
      DwnErrorCode.PermissionGrantParseInvalidData,
      'permission grant encodedData is not valid base64url'
    );
  }

  if (dataBytes.byteLength !== expectedDataSize) {
    throw new DwnError(
      DwnErrorCode.PermissionGrantParseDataSizeMismatch,
      `permission grant encodedData byte length ${dataBytes.byteLength} does not match descriptor.dataSize ${expectedDataSize}`
    );
  }

  let decodedObject: unknown;
  try {
    decodedObject = Encoder.bytesToObject(dataBytes);
  } catch {
    throw new DwnError(
      DwnErrorCode.PermissionGrantParseInvalidData,
      'permission grant encodedData is not valid JSON'
    );
  }

  if (decodedObject === null || typeof decodedObject !== 'object' || Array.isArray(decodedObject)) {
    throw new DwnError(
      DwnErrorCode.PermissionGrantParseInvalidData,
      'permission grant data must be a JSON object'
    );
  }

  const grantData = decodedObject as Partial<PermissionGrantData>;

  if (grantData.scope === undefined) {
    throw new DwnError(
      DwnErrorCode.PermissionGrantParseMissingScope,
      'permission grant data is missing required property `scope`'
    );
  }

  if (grantData.dateExpires === undefined) {
    throw new DwnError(
      DwnErrorCode.PermissionGrantParseMissingDateExpires,
      'permission grant data is missing required property `dateExpires`'
    );
  }

  validateJsonSchema('PermissionGrantData', grantData);

  return {
    data: grantData as PermissionGrantData,
    dataBytes,
  };
}

/**
 * Validates the structural envelope and payload of a permission grant message,
 * decoding `encodedData` once and returning both the schema-validated grant data
 * and the exact original decoded bytes.
 *
 * Internal helper shared by `PermissionGrant.parse()` and `authenticate()`.
 */
export function parsePermissionGrantWithBytes(
  message: DataEncodedRecordsWriteMessage,
): ParsedPermissionGrantPayload {
  const grantor = validateGrantEnvelope(message);
  const { data, dataBytes } = decodeAndValidateGrantData(message.encodedData, message.descriptor.dataSize);
  return { grantor, data, dataBytes };
}
