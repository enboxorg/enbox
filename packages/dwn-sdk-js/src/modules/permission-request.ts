import type { DataEncodedRecordsWriteMessage } from '../types/records-types.js';
import type { PermissionConditions, PermissionRequestData, PermissionScope } from '../types/permission-types.js';

import { Encoder } from '../utils/encoder.js';
import { Message } from '../core/message.js';
import { validateJsonSchema } from '../schema-validator.js';
import { DwnError, DwnErrorCode } from '../core/dwn-error.js';


/**
 * A class representing a Permission Request for a more convenient abstraction.
 */
export class PermissionRequest {

  /**
   * The ID of the permission request, which is the record ID DWN message.
   */
  public readonly id: string;

  /**
   * The requester for of the permission.
   */
  public readonly requester: string;

  /**
   * Optional string that communicates what the requested grant would be used for.
   */
  public readonly description?: string;

  /**
   * Whether the requested grant is delegated or not.
   * If `true`, the `requestor` will be able to act as the grantor of the permission within the scope of the requested grant.
   */
  public readonly delegated?: boolean;

  /**
   * The scope of the allowed access.
   */
  public readonly scope: PermissionScope;

  /**
   * Optional conditions that must be met when the requested grant is used.
   */
  public readonly conditions?: PermissionConditions;

  /**
   * Parses a `DataEncodedRecordsWriteMessage` into a `PermissionRequest`.
   * Validates that the message contains required structural fields:
   * `encodedData`, `authorization` (for requester extraction),
   * and that the decoded data contains `scope` and satisfies the permission request schema.
   * @throws {DwnError} if a required field is missing or the decoded request data is invalid.
   */
  public static parse(message: DataEncodedRecordsWriteMessage): PermissionRequest {
    const { requester, requestData } = PermissionRequest.validateMessage(message);
    return new PermissionRequest(message, requester, requestData);
  }

  /**
   * Validates that the message has the required structural fields for a permission request
   * and returns the extracted requester and decoded request payload.
   */
  private static validateMessage(
    message: DataEncodedRecordsWriteMessage
  ): { requester: string; requestData: PermissionRequestData } {
    if (message.encodedData === undefined || message.encodedData === null) {
      throw new DwnError(
        DwnErrorCode.PermissionRequestParseMissingEncodedData,
        'permission request message is missing encodedData'
      );
    }

    const requester = Message.getSigner(message);
    if (requester === undefined) {
      throw new DwnError(
        DwnErrorCode.PermissionRequestParseMissingAuthorization,
        'permission request message is missing authorization (unable to extract requester)'
      );
    }

    const requestData = Encoder.base64UrlToObject(message.encodedData) as Partial<PermissionRequestData>;

    if (requestData.scope === undefined) {
      throw new DwnError(
        DwnErrorCode.PermissionRequestParseMissingScope,
        'permission request data is missing required property `scope`'
      );
    }

    validateJsonSchema('PermissionRequestData', requestData);

    return { requester, requestData: requestData as PermissionRequestData };
  }

  private constructor(
    message: DataEncodedRecordsWriteMessage,
    requester: string,
    requestData: PermissionRequestData,
  ) {
    // properties derived from the generic DWN message properties
    this.id = message.recordId;
    this.requester = requester;

    // properties from the data payload itself.
    this.delegated = requestData.delegated;
    this.description = requestData.description;
    this.scope = requestData.scope;
    this.conditions = requestData.conditions;
  }
}

