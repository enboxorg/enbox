import type { DerivedPrivateJwk } from './hd-key.js';
import type { KeyDecrypter } from '../types/encryption-types.js';
import type { ModulesConfigureMessage } from '../types/modules-types.js';
import type { Filter, KeyValues, StartsWithFilter } from '../types/query-types.js';
import type { GenericMessage, GenericSignaturePayload, MessageSort } from '../types/message-types.js';
import type { MessagesQueryMessage, MessagesSubscribeMessage } from '../types/messages-types.js';
import type { PublicAudienceKeyEncryption, X25519KeyEncryption } from './encryption.js';
import type { RecordsCountMessage, RecordsDeleteMessage, RecordsFilter, RecordsQueryMessage, RecordsReadMessage, RecordsSubscribeMessage, RecordsWriteDescriptor, RecordsWriteMessage, RecordsWriteTags, RecordsWriteTagsFilter } from '../types/records-types.js';

import { Cid } from './cid.js';
import { DataStream } from './data-stream.js';
import { DateSort } from '../types/records-types.js';
import { DwnConstant } from '../core/dwn-constant.js';
import { Encoder } from './encoder.js';
import { FilterUtility } from './filter.js';
import { Jws } from './jws.js';
import { Message } from '../core/message.js';
import { PermissionGrant } from '../modules/permission-grant.js';
import { removeUndefinedProperties } from '@enbox/common';
import { SortDirection } from '../types/query-types.js';
import { DwnError, DwnErrorCode } from '../core/dwn-error.js';
import { DwnInterfaceName, DwnMethodName } from '../enums/dwn-interface-method.js';
import { Encryption, PUBLIC_AUDIENCE_DERIVATION_SCHEME, ROLE_AUDIENCE_DERIVATION_SCHEME } from './encryption.js';
import { ENCRYPTION_CONTROL_PATHS, isEncryptionControlPath } from '../core/constants.js';
import { HdKey, KeyDerivationScheme } from './hd-key.js';
import { isCanonicalBase64Url32, X25519 } from '@enbox/crypto';
import { normalizeModuleUrl, normalizeSchemaUrl } from './url.js';

type AuthorDelegableMessage =
  | MessagesQueryMessage
  | MessagesSubscribeMessage
  | ModulesConfigureMessage
  | RecordsCountMessage
  | RecordsDeleteMessage
  | RecordsQueryMessage
  | RecordsReadMessage
  | RecordsSubscribeMessage
  | RecordsWriteMessage;

/**
 * Class containing useful utilities related to the Records interface.
 */
export class Records {

  /**
   * Checks if the given message is a `RecordsWriteMessage`.
   */
  public static isRecordsWrite(message: GenericMessage): message is RecordsWriteMessage {
    const isRecordsWrite =
      message.descriptor.interface === DwnInterfaceName.Records &&
      message.descriptor.method === DwnMethodName.Write;

    return isRecordsWrite;
  }

  /**
   * Gets the newest `RecordsWrite` from the given message set.
   */
  public static async getNewestRecordsWrite(messages: GenericMessage[]): Promise<RecordsWriteMessage | undefined> {
    const recordsWriteMessages = messages.filter(Records.isRecordsWrite);
    const newestRecordsWrite = await Message.getNewestMessage(recordsWriteMessages);
    return newestRecordsWrite as RecordsWriteMessage | undefined;
  }

  /**
   * Gets the newest `RecordsDelete` from the given message set.
   */
  public static async getNewestRecordsDelete(messages: GenericMessage[]): Promise<RecordsDeleteMessage | undefined> {
    const recordsDeleteMessages = messages.filter((message): message is RecordsDeleteMessage =>
      message.descriptor.interface === DwnInterfaceName.Records && message.descriptor.method === DwnMethodName.Delete
    );
    const newestRecordsDelete = await Message.getNewestMessage(recordsDeleteMessages);
    return newestRecordsDelete as RecordsDeleteMessage | undefined;
  }

  /**
   * Returns `true` when the record is published and carries `encryption.publicAudience`
   * with a canonical 32-byte base64url `encryption.disclosedAudienceKey`.
   */
  public static hasDisclosedAudienceKey(recordsWrite: RecordsWriteMessage): boolean {
    return recordsWrite.descriptor.published === true &&
      recordsWrite.encryption?.publicAudience !== undefined &&
      isCanonicalBase64Url32(recordsWrite.encryption.disclosedAudienceKey);
  }

  /**
   * Returns the decoded 32-byte disclosed public-audience private key when the record is
   * published and carries `encryption.publicAudience` and `encryption.disclosedAudienceKey`.
   */
  public static getDisclosedAudienceKeyBytes(recordsWrite: RecordsWriteMessage): Uint8Array | undefined {
    if (
      recordsWrite.descriptor.published !== true ||
      recordsWrite.encryption?.publicAudience === undefined ||
      recordsWrite.encryption.disclosedAudienceKey === undefined
    ) {
      return undefined;
    }

    return Encryption.decodeDisclosedAudienceKey(recordsWrite.encryption.disclosedAudienceKey);
  }

  /**
   * Decrypts a published `$publishable: true` encrypted record using its `disclosedAudienceKey`.
   * Verifies `dataCid` and `dataSize` before releasing plaintext.
   */
  public static async decryptPublic(
    recordsWrite: RecordsWriteMessage,
    cipherStream: ReadableStream<Uint8Array>,
  ): Promise<ReadableStream<Uint8Array>> {
    const audiencePrivateKey = Records.getDisclosedAudienceKeyBytes(recordsWrite);
    if (audiencePrivateKey === undefined) {
      throw new DwnError(
        DwnErrorCode.RecordsDecryptDisclosedAudienceKeyMissing,
        'Published encrypted record does not have a disclosedAudienceKey.'
      );
    }

    return Records.decryptWithPublicAudience(recordsWrite, cipherStream, audiencePrivateKey);
  }

  /**
   * Decrypts an encrypted `$publishable` root or `$publicAudience` direct-child record using the
   * 32-byte audience private key. Verifies `dataCid` and `dataSize` before releasing plaintext.
   */
  public static async decryptWithPublicAudience(
    recordsWrite: RecordsWriteMessage,
    cipherStream: ReadableStream<Uint8Array>,
    audiencePrivateKeyBytes: Uint8Array,
  ): Promise<ReadableStream<Uint8Array>> {
    const { encryption } = recordsWrite;
    if (encryption === undefined) {
      throw new DwnError(
        DwnErrorCode.RecordsDecryptNoMatchingKeyEncryptedFound,
        'Message does not have an encryption property.'
      );
    }
    if (audiencePrivateKeyBytes.byteLength !== 32) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionDisclosedAudienceKeyInvalid,
        'Public audience private key must be 32 bytes.'
      );
    }

    const privateKeyJwk = await X25519.bytesToPrivateKey({ privateKeyBytes: audiencePrivateKeyBytes });
    const keyId = privateKeyJwk.kid!;
    const modulePath = recordsWrite.descriptor.modulePath;
    const lastSlash = modulePath.lastIndexOf('/');
    const parentModulePath = lastSlash === -1 ? undefined : modulePath.slice(0, lastSlash);
    const parentContextId = Records.getParentContextFromOfContextId(recordsWrite.contextId);

    const matchingEntry = encryption.keyEncryption.find((entry): entry is PublicAudienceKeyEncryption =>
      entry.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME &&
      entry.keyId === keyId &&
      entry.module === recordsWrite.descriptor.module && (
        (entry.rootPath === modulePath && entry.rootContextId === recordsWrite.contextId) ||
        (parentModulePath !== undefined && parentContextId !== undefined && parentContextId !== '' &&
          entry.rootPath === parentModulePath && entry.rootContextId === parentContextId)
      )
    );
    if (matchingEntry === undefined) {
      throw new DwnError(
        DwnErrorCode.RecordsDecryptNoMatchingKeyEncryptedFound,
        `Unable to find a matching publicAudience keyEncryption entry for keyId '${keyId}'.`
      );
    }

    const ciphertext = await Records.readAndVerifyEncryptedData(recordsWrite, cipherStream);
    const cek = await Encryption.unwrapKey(privateKeyJwk, matchingEntry);
    return Records.decryptWithCek(recordsWrite, cek, ciphertext);
  }

  /**
   * Decrypts the encrypted data in a message reply.
   * Accepts a KeyDecrypter that performs X25519-HKDF key agreement + AES Key Unwrap internally.
   */
  public static async decrypt(
    recordsWrite: RecordsWriteMessage,
    keyDecrypter: KeyDecrypter,
    cipherStream: ReadableStream<Uint8Array>,
  ): Promise<ReadableStream<Uint8Array>> {
    const { encryption } = recordsWrite;
    if (encryption === undefined) {
      throw new DwnError(
        DwnErrorCode.RecordsDecryptNoMatchingKeyEncryptedFound,
        'Message does not have an encryption property.'
      );
    }

    const ciphertext = await Records.readAndVerifyEncryptedData(recordsWrite, cipherStream);

    const { fullDerivationPath, matchingKeyEncryption } =
      await Records.findMatchingKeyEncryption(recordsWrite, keyDecrypter);

    if (matchingKeyEncryption === undefined) {
      throw new DwnError(
        DwnErrorCode.RecordsDecryptNoMatchingKeyEncryptedFound,
        `Unable to find a matching key encryption entry for '${keyDecrypter.rootKeyId}' and '${keyDecrypter.derivationScheme}'.`
      );
    }

    const cek = await keyDecrypter.decrypt(fullDerivationPath, {
      encryptedKey       : Encoder.base64UrlToBytes(matchingKeyEncryption.encryptedKey),
      ephemeralPublicKey : matchingKeyEncryption.ephemeralPublicKey,
      keyEncryption      : matchingKeyEncryption,
    });

    return Records.decryptWithCek(recordsWrite, cek, ciphertext);
  }

  private static async readAndVerifyEncryptedData(
    recordsWrite: RecordsWriteMessage,
    cipherStream: ReadableStream<Uint8Array>,
  ): Promise<Uint8Array> {
    const ciphertext = await DataStream.toBytes(cipherStream);
    const actualDataCid = await Cid.computeDagPbCidFromBytes(ciphertext);
    Records.validateEncryptedDataIntegrity(recordsWrite, actualDataCid, ciphertext.byteLength);
    return ciphertext;
  }

  private static async decryptWithCek(
    recordsWrite: RecordsWriteMessage,
    cek: Uint8Array,
    ciphertext: Uint8Array,
  ): Promise<ReadableStream<Uint8Array>> {
    const encryption = recordsWrite.encryption!;
    const iv = Encoder.base64UrlToBytes(encryption.initializationVector);
    const plaintext = await Encryption.decrypt(encryption.algorithm, cek, iv, ciphertext);
    return DataStream.fromBytes(plaintext);
  }

  private static async findMatchingKeyEncryption(
    recordsWrite: RecordsWriteMessage,
    keyDecrypter: KeyDecrypter,
  ): Promise<{ fullDerivationPath: string[]; matchingKeyEncryption?: X25519KeyEncryption }> {
    const { encryption } = recordsWrite;
    const fullDerivationPath = Records.constructKeyDerivationPath(keyDecrypter.derivationScheme, recordsWrite);

    const publicKey = await keyDecrypter.derivePublicKey(fullDerivationPath);
    const keyId = await Encryption.getKeyId(publicKey);

    return {
      fullDerivationPath,
      matchingKeyEncryption: encryption!.keyEncryption.find((entry): boolean =>
        entry.derivationScheme === keyDecrypter.derivationScheme && entry.keyId === keyId
      ),
    };
  }

  private static validateEncryptedDataIntegrity(
    recordsWrite: RecordsWriteMessage,
    actualDataCid: string,
    actualDataSize: number,
  ): void {
    const { dataCid, dataSize } = recordsWrite.descriptor;
    if (dataCid !== actualDataCid) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteDataCidMismatch,
        `actual data CID ${actualDataCid} does not match dataCid in descriptor: ${dataCid}`
      );
    }

    if (dataSize !== actualDataSize) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteDataSizeMismatch,
        `actual data size ${actualDataSize} bytes does not match dataSize in descriptor: ${dataSize}`
      );
    }
  }

  /**
   * Constructs full key derivation path using the specified scheme.
   */
  public static constructKeyDerivationPath(
    keyDerivationScheme: KeyDerivationScheme | typeof ROLE_AUDIENCE_DERIVATION_SCHEME,
    recordsWriteMessage: RecordsWriteMessage
  ): string[] {

    const descriptor = recordsWriteMessage.descriptor;
    if (keyDerivationScheme === KeyDerivationScheme.ModulePath) {
      return Records.constructKeyDerivationPathUsingModulePathScheme(descriptor);
    }

    if (keyDerivationScheme === ROLE_AUDIENCE_DERIVATION_SCHEME) {
      return [ROLE_AUDIENCE_DERIVATION_SCHEME];
    }

    throw new DwnError(
      DwnErrorCode.RecordsDecryptUnsupportedKeyDerivationScheme,
      `Unsupported key derivation scheme '${keyDerivationScheme as string}'.`
    );
  }

  /**
   * Constructs the full key derivation path using `modulePath` scheme.
   *
   * The path is `[scheme, module, ...modulePathSegments]`. Because each record's `module`
   * field always refers to the module it was written under, records in composed modules
   * naturally derive independent key hierarchies — a `$ref` parent (referenced module) and
   * its children (composing module) use different module URIs and thus different key trees.
   */
  public static constructKeyDerivationPathUsingModulePathScheme(descriptor: RecordsWriteDescriptor): string[] {
    const modulePathSegments = descriptor.modulePath.split('/');
    const fullDerivationPath = [
      KeyDerivationScheme.ModulePath,
      descriptor.module,
      ...modulePathSegments
    ];

    return fullDerivationPath;
  }

  /**
   * Derives a descendant private key given an ancestor private key and the full absolute derivation path.
   * Uses X25519 keys for encryption key derivation.
   */
  public static async derivePrivateKey(ancestorPrivateKey: DerivedPrivateJwk, fullDescendantDerivationPath: string[]): Promise<Uint8Array> {
    const crv = 'crv' in ancestorPrivateKey.derivedPrivateKey ? ancestorPrivateKey.derivedPrivateKey.crv : undefined;
    if (crv !== 'X25519') {
      throw new DwnError(
        DwnErrorCode.RecordsDerivePrivateKeyUnSupportedCurve,
        `Curve '${crv}' is not supported for encryption key derivation. Expected 'X25519'.`
      );
    }

    const ancestorPrivateKeyDerivationPath = ancestorPrivateKey.derivationPath ?? [];

    Records.validateAncestorKeyAndDescentKeyDerivationPathsMatch(ancestorPrivateKeyDerivationPath, fullDescendantDerivationPath);

    const subDerivationPath = fullDescendantDerivationPath.slice(ancestorPrivateKeyDerivationPath.length);
    const ancestorPrivateKeyBytes = await X25519.privateKeyToBytes({ privateKey: ancestorPrivateKey.derivedPrivateKey });
    const leafPrivateKey = await HdKey.derivePrivateKeyBytes(ancestorPrivateKeyBytes, subDerivationPath);

    return leafPrivateKey;
  }

  /**
   * Validates that ancestor derivation path matches the descendant derivation path completely.
   * @throws {DwnError} with `DwnErrorCode.RecordsInvalidAncestorKeyDerivationSegment` if fails validation.
   */
  public static validateAncestorKeyAndDescentKeyDerivationPathsMatch(
    ancestorKeyDerivationPath: string[],
    descendantKeyDerivationPath: string[]
  ): void {
    for (let i = 0; i < ancestorKeyDerivationPath.length; i++) {
      const ancestorSegment = ancestorKeyDerivationPath[i];
      const descendantSegment = descendantKeyDerivationPath[i];
      if (ancestorSegment !== descendantSegment) {
        throw new DwnError(
          DwnErrorCode.RecordsInvalidAncestorKeyDerivationSegment,
          `Ancestor key derivation segment '${ancestorSegment}' mismatches against the descendant key derivation segment '${descendantSegment}'.`);
      }
    }
  }

  /**
   * Extracts the parent context ID from the given context ID.
   */
  public static getParentContextFromOfContextId(contextId: string | undefined): string | undefined {
    if (contextId === undefined) {
      return undefined;
    }

    // NOTE: assumes the given contextId is a valid contextId in the form of `a/b/c/d`.
    // `/a/b/c/d` or `a/b/c/d/` is not supported.

    const lastIndex = contextId.lastIndexOf('/');

    // If '/' is not found, this means this is a root record, so return an empty string as the parent context ID.
    if (lastIndex === -1) {
      return '';
    } else {
      return contextId.substring(0, lastIndex);
    }
  }

  /**
   * Normalizes the module and schema URLs within a provided RecordsFilter and returns a copy of RecordsFilter with the modified values.
   *
   * @param filter incoming RecordsFilter to normalize.
   * @returns {RecordsFilter} a copy of the incoming RecordsFilter with the normalized properties.
   */
  public static normalizeFilter(filter: RecordsFilter): RecordsFilter {
    let module;
    if (filter.module === undefined) {
      module = undefined;
    } else {
      module = normalizeModuleUrl(filter.module);
    }

    let schema;
    if (filter.schema === undefined) {
      schema = undefined;
    } else {
      schema = normalizeSchemaUrl(filter.schema);
    }

    const filterCopy = {
      ...filter,
      module,
      schema,
    };

    removeUndefinedProperties(filterCopy);
    return filterCopy;
  }

  /**
   * Rejects a `published: false` filter combined with a `published…` sort, since unpublished
   * records have no `datePublished` to sort by.
   */
  public static validatePublishedSort(
    filter: RecordsFilter,
    dateSort: DateSort | undefined,
    errorCode: DwnErrorCode,
    operationName: string,
  ): void {
    const sortsByPublished = dateSort === DateSort.PublishedAscending || dateSort === DateSort.PublishedDescending;
    if (filter.published === false && sortsByPublished) {
      throw new DwnError(errorCode, `${operationName} must not filter for \`published:false\` and sort by ${dateSort}`);
    }
  }

  /**
   * Nested module-path collection requests must select one or more direct
   * parents, the target path itself, or one of its ancestor contexts. A
   * bounded path-wide subscription may omit that scope because its initial
   * page is explicitly capped; record-limited results still project each
   * direct-parent population independently.
   */
  public static validateNestedModulePathScope(
    filter: RecordsFilter,
    errorCode: DwnErrorCode,
    operationName: string,
    allowBoundedPathWideSelection = false,
  ): void {
    const { contextId, parentId, modulePath } = filter;
    if (contextId !== undefined && contextId.split('/').length > DwnConstant.maxRecordNestingDepth) {
      throw new DwnError(errorCode, `${operationName} contextId exceeds ${DwnConstant.maxRecordNestingDepth} physical levels`);
    }
    if (!modulePath?.includes('/')) {
      return;
    }

    if (isEncryptionControlPath(modulePath)) {
      return;
    }

    if (parentId !== undefined && contextId === undefined) {
      return;
    }

    if (contextId === undefined && allowBoundedPathWideSelection) {
      return;
    }

    const contextIdSegments = contextId?.split('/');
    if (
      contextIdSegments !== undefined &&
      contextIdSegments.length <= DwnConstant.maxRecordNestingDepth &&
      contextIdSegments.every(segment => segment.length > 0)
    ) {
      return;
    }

    throw new DwnError(
      errorCode,
      `${operationName} for nested module path '${modulePath}' must include parentId or a contextId selecting that path or one of its ancestors`
    );
  }


  public static isStartsWithFilter(filter: RecordsWriteTagsFilter): filter is StartsWithFilter {
    return typeof filter === 'object' && ('startsWith' in filter && typeof filter.startsWith === 'string');
  }

  /**
   * This will create individual keys for each of the tags that look like `tag.tag_property`
   */
  public static buildTagIndexes(tags: RecordsWriteTags): KeyValues {
    const tagValues:KeyValues = {};
    for (const property in tags) {
      const value = tags[property];
      tagValues[`tag.${property}`] = value;
    }
    return tagValues;
  }

  /**
   * This will create individual keys for each of the tag filters that look like `tag.tag_filter_property`
   */
  public static convertTagsFilter( tags: { [property: string]: RecordsWriteTagsFilter}): Filter {
    const tagValues:Filter = {};
    for (const property in tags) {
      const value = tags[property];
      tagValues[`tag.${property}`] = this.isStartsWithFilter(value) ? FilterUtility.constructPrefixFilterAsRangeFilter(value.startsWith) : value;
    }
    return tagValues;
  }

  /**
   *  Converts an incoming RecordsFilter into a Filter usable by MessageStore.
   *
   * @param filter A RecordsFilter
   * @returns {Filter} a generic Filter able to be used with MessageStore.
   */
  public static convertFilter(filter: RecordsFilter, dateSort?: DateSort): Filter {
    // we process tags separately from the remaining filters.
    // this is because we prepend each field within the `tags` object with a `tag.` to avoid name clashing with first-class index keys.
    // so `{ tags: { tag1: 'val1', tag2: [1,2] }}` would translate to `'tag.tag1':'val1'` and `'tag.tag2': [1,2]`
    const { tags, ...remainingFilter } = filter;
    let tagsFilter: Filter = {};
    if (tags !== undefined) {
      // this will namespace the tags so the properties are filtered as `tag.property_name`
      tagsFilter = { ...this.convertTagsFilter(tags) };
    }

    const filterCopy = { ...remainingFilter, ...tagsFilter } as Filter;

    // extract properties that needs conversion
    const { dateCreated, datePublished, dateUpdated, contextId } = filter;

    const dateCreatedFilter = dateCreated ? FilterUtility.convertRangeCriterion(dateCreated) : undefined;
    if (dateCreatedFilter) {
      filterCopy.dateCreated = dateCreatedFilter;
    }

    const datePublishedFilter = datePublished ? FilterUtility.convertRangeCriterion(datePublished): undefined;
    if (datePublishedFilter) {
      // only return published records when filtering with a datePublished range.
      filterCopy.published = true;
      filterCopy.datePublished = datePublishedFilter;
    }

    // if we sort by `PublishedAscending` or `PublishedDescending` we must filter for only published records.
    if (filterCopy.published !== true && (dateSort === DateSort.PublishedAscending || dateSort === DateSort.PublishedDescending)) {
      filterCopy.published = true;
    }

    const messageTimestampFilter = dateUpdated ? FilterUtility.convertRangeCriterion(dateUpdated) : undefined;
    if (messageTimestampFilter) {
      filterCopy.messageTimestamp = messageTimestampFilter;
      delete filterCopy.dateUpdated;
    }

    if (contextId !== undefined) {
      filterCopy.contextId = { subtree: contextId };
    }

    // if the author filter is an array and it's empty, we should remove it from the filter as it will always return no results.
    if (Array.isArray(filterCopy.author) && filterCopy.author.length === 0) {
      delete filterCopy.author;
    }

    // if the recipient filter is an array and it's empty, we should remove it from the filter as it will always return no results.
    if (Array.isArray(filterCopy.recipient) && filterCopy.recipient.length === 0) {
      delete filterCopy.recipient;
    }

    return filterCopy;
  }

  public static buildControlRecordsFilters(filters: Filter[]): Filter[] {
    const controlFilters: Filter[] = [];
    for (const filter of filters) {
      const modulePath = filter.modulePath;
      if (typeof modulePath === 'string') {
        if (isEncryptionControlPath(modulePath)) {
          controlFilters.push(filter);
        }
        continue;
      }

      for (const controlPath of ENCRYPTION_CONTROL_PATHS) {
        controlFilters.push({ ...filter, modulePath: controlPath });
      }
    }

    return controlFilters;
  }

  /**
   * Validates the referential integrity of both author-delegated grant and owner-delegated grant.
   * @param authorSignaturePayload Decoded payload of the author signature of the message. Pass `undefined` if message is not signed.
   *                               Passed purely as a performance optimization so we don't have to decode the signature payload again.
   * @param ownerSignaturePayload Decoded payload of the owner signature of the message. Pass `undefined` if no owner signature is present.
   *                              Passed purely as a performance optimization so we don't have to decode the owner signature payload again.
   */
  public static async validateDelegatedGrantReferentialIntegrity(
    message: AuthorDelegableMessage,
    authorSignaturePayload: GenericSignaturePayload | undefined,
    ownerSignaturePayload?: GenericSignaturePayload | undefined
  ): Promise<void> {
    await Records.validateAuthorDelegatedGrantReferentialIntegrity(message, authorSignaturePayload);

    // repeat the same checks for the owner signature below
    await Records.validateOwnerDelegatedGrantReferentialIntegrity(message, ownerSignaturePayload);
  }

  /**
   * Validates the referential integrity of the author-delegated grant, if any.
   * Extracted from `validateDelegatedGrantReferentialIntegrity()` to keep its cognitive complexity low.
   */
  private static async validateAuthorDelegatedGrantReferentialIntegrity(
    message: AuthorDelegableMessage,
    authorSignaturePayload: GenericSignaturePayload | undefined,
  ): Promise<void> {
    // `deletedGrantId` in the payload of the message signature and `authorDelegatedGrant` in `authorization` must both exist or be both undefined
    const authorDelegatedGrantIdDefined = authorSignaturePayload?.delegatedGrantId !== undefined;
    const authorDelegatedGrantDefined = message.authorization?.authorDelegatedGrant !== undefined;
    if (authorDelegatedGrantIdDefined !== authorDelegatedGrantDefined) {
      throw new DwnError(
        DwnErrorCode.RecordsAuthorDelegatedGrantAndIdExistenceMismatch,
        `delegatedGrantId in message (author) signature and authorDelegatedGrant must both exist or be undefined. \
         delegatedGrantId in message (author) signature defined: ${authorDelegatedGrantIdDefined}, \
         authorDelegatedGrant defined: ${authorDelegatedGrantDefined}`
      );
    }

    if (!authorDelegatedGrantDefined) {
      return;
    }

    const delegatedGrant = message.authorization!.authorDelegatedGrant!;

    const permissionGrant = PermissionGrant.parse(delegatedGrant);
    if (permissionGrant.delegated !== true) {
      throw new DwnError(
        DwnErrorCode.RecordsAuthorDelegatedGrantNotADelegatedGrant,
        `The owner delegated grant given is not a delegated grant.`
      );
    }

    const grantedTo = delegatedGrant.descriptor.recipient;
    const signer = Message.getSigner(message);
    if (grantedTo !== signer) {
      throw new DwnError(
        DwnErrorCode.RecordsAuthorDelegatedGrantGrantedToAndOwnerSignatureMismatch,
        `grantedTo ${grantedTo} in author delegated grant must be the same as the signer ${signer} of the message signature.`
      );
    }

    const delegateGrantCid = await Message.getCid(delegatedGrant);
    if (delegateGrantCid !== authorSignaturePayload!.delegatedGrantId) {
      throw new DwnError(
        DwnErrorCode.RecordsAuthorDelegatedGrantCidMismatch,
        `CID of the author delegated grant ${delegateGrantCid} must be the same as \
        the delegatedGrantId ${authorSignaturePayload!.delegatedGrantId} in the message signature.`
      );
    }
  }

  /**
   * Validates the referential integrity of the owner-delegated grant, if any.
   * Extracted from `validateDelegatedGrantReferentialIntegrity()` to keep its cognitive complexity low.
   */
  private static async validateOwnerDelegatedGrantReferentialIntegrity(
    message: AuthorDelegableMessage,
    ownerSignaturePayload: GenericSignaturePayload | undefined,
  ): Promise<void> {
    // `deletedGrantId` in the payload of the owner signature and `ownerDelegatedGrant` in `authorization` must both exist or be both undefined
    const ownerDelegatedGrantIdDefined = ownerSignaturePayload?.delegatedGrantId !== undefined;
    const ownerDelegatedGrantDefined = message.authorization?.ownerDelegatedGrant !== undefined;
    if (ownerDelegatedGrantIdDefined !== ownerDelegatedGrantDefined) {
      throw new DwnError(
        DwnErrorCode.RecordsOwnerDelegatedGrantAndIdExistenceMismatch,
        `delegatedGrantId in owner signature and ownerDelegatedGrant must both exist or be undefined. \
         delegatedGrantId in owner signature defined: ${ownerDelegatedGrantIdDefined}, \
         ownerDelegatedGrant defined: ${ownerDelegatedGrantDefined}`
      );
    }

    if (!ownerDelegatedGrantDefined) {
      return;
    }

    const delegatedGrant = message.authorization!.ownerDelegatedGrant!;
    const permissionGrant = PermissionGrant.parse(delegatedGrant);

    if (permissionGrant.delegated !== true) {
      throw new DwnError(
        DwnErrorCode.RecordsOwnerDelegatedGrantNotADelegatedGrant,
        `The owner delegated grant given is not a delegated grant.`
      );
    }

    const grantedTo = delegatedGrant.descriptor.recipient;
    const signer = Jws.getSignerDid(message.authorization!.ownerSignature!.signatures[0]);
    if (grantedTo !== signer) {
      throw new DwnError(
        DwnErrorCode.RecordsOwnerDelegatedGrantGrantedToAndOwnerSignatureMismatch,
        `grantedTo ${grantedTo} in owner delegated grant must be the same as the signer ${signer} of the owner signature.`
      );
    }

    const delegateGrantCid = await Message.getCid(delegatedGrant);
    if (delegateGrantCid !== ownerSignaturePayload!.delegatedGrantId) {
      throw new DwnError(
        DwnErrorCode.RecordsOwnerDelegatedGrantCidMismatch,
        `CID of the owner delegated grant ${delegateGrantCid} must be the same as \
        the delegatedGrantId ${ownerSignaturePayload!.delegatedGrantId} in the owner signature.`
      );
    }
  }

  /**
   * Convert a `DateSort` value to a `MessageSort` object accepted by the `MessageStore`.
   * Defaults to `messageTimestamp` descending (most recently updated first) when no sort is given.
   *
   * @param dateSort the optional `DateSort` value.
   * @returns a `MessageSort` for `MessageStore` sorting.
   */
  public static convertDateSort(dateSort?: DateSort): MessageSort {
    switch (dateSort) {
    case DateSort.CreatedAscending:
      return { dateCreated: SortDirection.Ascending };
    case DateSort.CreatedDescending:
      return { dateCreated: SortDirection.Descending };
    case DateSort.PublishedAscending:
      return { datePublished: SortDirection.Ascending };
    case DateSort.PublishedDescending:
      return { datePublished: SortDirection.Descending };
    case DateSort.UpdatedAscending:
      return { messageTimestamp: SortDirection.Ascending };
    case DateSort.UpdatedDescending:
      return { messageTimestamp: SortDirection.Descending };
    default:
      return { messageTimestamp: SortDirection.Descending };
    }
  }

  /**
   * Checks if the filter supports returning published records.
   */
  public static filterIncludesPublishedRecords(filter: RecordsFilter): boolean {
    // NOTE: published records should still be returned when `published` and `datePublished` range are both undefined.
    return filter.datePublished !== undefined || filter.published !== false;
  }

  /**
   * Checks if the filter supports returning unpublished records.
   */
  public static filterIncludesUnpublishedRecords(filter: RecordsFilter): boolean {
    // When `published` and `datePublished` range are both undefined, unpublished records can be returned.
    if (filter.datePublished === undefined && filter.published === undefined) {
      return true;
    }
    return filter.published === false;
  }

  /**
   * Checks whether the given `RecordsDelete` is beaten by an existing tombstone for the record,
   * per the tombstone lattice. A tombstone displaces any `RecordsWrite` regardless of timestamp
   * (delete-wins). Among competing tombstones one canonical winner stands on every replica:
   * a prune beats a plain delete regardless of timestamp — the cascade is a side effect, and a
   * plain-newer winner would leave replicas that ran the cascade diverged from those that never
   * would — and within the same class the newest tombstone wins, with `Message.isNewer`'s
   * (messageTimestamp, CID) total order picking the same winner everywhere. Admission and
   * resumable-task replay must share this predicate: state can advance between acceptance and
   * replay, and replay must never admit a delete that admission would now reject.
   */
  public static async isDeleteBeatenByExistingTombstone(
    deleteToBePerformed: RecordsDeleteMessage,
    newestExistingMessage: GenericMessage
  ): Promise<boolean> {
    if (newestExistingMessage.descriptor.method !== DwnMethodName.Delete) {
      return false;
    }

    const incomingIsPrune = deleteToBePerformed.descriptor.prune === true;
    const existingIsPrune = (newestExistingMessage as RecordsDeleteMessage).descriptor.prune === true;
    if (incomingIsPrune !== existingIsPrune) {
      return existingIsPrune;
    }

    const incomingDeleteIsNewest = await Message.isNewer(deleteToBePerformed, newestExistingMessage);
    return !incomingDeleteIsNewest;
  }

}
