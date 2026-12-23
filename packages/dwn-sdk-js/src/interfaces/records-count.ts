import type { MessageSigner } from '../types/signer.js';
import type { ValidationStateReader } from '../types/validation-state-reader.js';
import type { DataEncodedRecordsWriteMessage, RecordsCountDescriptor, RecordsCountMessage, RecordsFilter } from '../types/records-types.js';

import { AbstractMessage } from '../core/abstract-message.js';
import { Message } from '../core/message.js';
import { PermissionGrant } from '../modules/permission-grant.js';
import { Records } from '../utils/records.js';
import { RecordsGrantAuthorization } from '../core/records-grant-authorization.js';
import { removeUndefinedProperties } from '@enbox/common';
import { Time } from '../utils/time.js';
import { validatePublicAudienceRequest } from '../core/public-audience.js';
import { DwnError, DwnErrorCode } from '../core/dwn-error.js';
import { DwnInterfaceName, DwnMethodName } from '../enums/dwn-interface-method.js';
import { validateModuleUrlNormalized, validateSchemaUrlNormalized } from '../utils/url.js';

export type RecordsCountOptions = {
  messageTimestamp?: string;
  filter: RecordsFilter;
  signer?: MessageSigner;
  permissionGrantId?: string;
  moduleRole?: string;

  /**
   * The delegated grant to sign on behalf of the logical author, which is the grantor (`grantedBy`) of the delegated grant.
   */
  delegatedGrant?: DataEncodedRecordsWriteMessage;

  /**
   * When `true`, requests anonymous member access scoped to a single live, directly published
   * `$publicAudience` root page identified by `filter.parentId`.
   */
  publicAudience?: true;
};

/**
 * A class representing a RecordsCount DWN message.
 */
export class RecordsCount extends AbstractMessage<RecordsCountMessage> {

  public static async parse(message: RecordsCountMessage): Promise<RecordsCount> {
    if (message.descriptor.publicAudience === true) {
      validatePublicAudienceRequest(message);
    }

    let signaturePayload;
    if (message.authorization !== undefined) {
      signaturePayload = await Message.validateSignatureStructure(message.authorization.signature, message.descriptor);
    }

    await Records.validateDelegatedGrantReferentialIntegrity(message, signaturePayload);
    Records.validateNestedModulePathScope(
      message.descriptor.filter,
      DwnErrorCode.RecordsCountNestedModulePathContextIdInvalid,
      'RecordsCount'
    );

    if (signaturePayload?.moduleRole !== undefined) {
      if (message.descriptor.filter.modulePath === undefined) {
        throw new DwnError(
          DwnErrorCode.RecordsCountFilterMissingRequiredProperties,
          'Role-authorized counts must include `modulePath` in the filter'
        );
      }
    }

    if (message.descriptor.filter.module !== undefined) {
      validateModuleUrlNormalized(message.descriptor.filter.module);
    }
    if (message.descriptor.filter.schema !== undefined) {
      validateSchemaUrlNormalized(message.descriptor.filter.schema);
    }

    Time.validateTimestamp(message.descriptor.messageTimestamp);

    return new RecordsCount(message);
  }

  public static async create(options: RecordsCountOptions): Promise<RecordsCount> {
    const permissionGrantInvocation = Message.normalizePermissionGrantInvocation({
      permissionGrantId: options.permissionGrantId,
    });

    const descriptor: RecordsCountDescriptor = {
      interface        : DwnInterfaceName.Records,
      method           : DwnMethodName.Count,
      messageTimestamp : options.messageTimestamp ?? Time.getCurrentTimestamp(),
      filter           : Records.normalizeFilter(options.filter),
      ...permissionGrantInvocation,
      publicAudience   : options.publicAudience,
    };

    // delete all descriptor properties that are `undefined` else the code will encounter the following IPLD issue when attempting to generate CID:
    // Error: `undefined` is not supported by the IPLD Data Model and cannot be encoded
    removeUndefinedProperties(descriptor);

    // only generate the `authorization` property if signature input is given
    const signer = options.signer;
    let authorization;
    if (signer) {
      authorization = await Message.createAuthorization({
        descriptor,
        signer,
        ...permissionGrantInvocation,
        moduleRole     : options.moduleRole,
        delegatedGrant : options.delegatedGrant
      });
    }
    const message = { descriptor, authorization };

    Message.validateJsonSchema(message);

    return new RecordsCount(message);
  }

  /**
   * Authorizes the delegate who signed the message.
   * @param validationStateReader Used to check if the grant has been revoked.
   */
  public async authorizeDelegate(validationStateReader: ValidationStateReader): Promise<void> {
    const delegatedGrant = PermissionGrant.parse(this.message.authorization!.authorDelegatedGrant!);
    await RecordsGrantAuthorization.authorizeQueryOrSubscribe({
      incomingMessage : this.message,
      expectedGrantor : this.author!,
      expectedGrantee : this.signer!,
      permissionGrant : delegatedGrant,
      validationStateReader
    });
  }
}
