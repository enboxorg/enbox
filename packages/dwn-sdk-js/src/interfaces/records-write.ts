import type { GeneralJws } from '../types/jws-types.js';
import type { KeyValues } from '../types/query-types.js';
import type { MessageInterface } from '../types/message-interface.js';
import type { MessageSigner } from '../types/signer.js';
import type { MessageStore } from '../types/message-store.js';
import type { ValidationStateReader } from '../types/validation-state-reader.js';
import type {
  DataEncodedRecordsWriteMessage,
  InternalRecordsWriteMessage,
  RecordsWriteDescriptor,
  RecordsWriteMessage,
  RecordsWriteSignaturePayload,
  RecordsWriteTags
} from '../types/records-types.js';
import type { DwnEncryption, EncryptionInput } from '../utils/encryption.js';
import type { GenericMessage, GenericSignaturePayload } from '../types/message-types.js';

import { Cid } from '../utils/cid.js';
import { Encryption } from '../utils/encryption.js';
import { Jws } from '../utils/jws.js';
import { Message } from '../core/message.js';
import { PermissionGrant } from '../modules/permission-grant.js';
import { Records } from '../utils/records.js';
import { RecordsGrantAuthorization } from '../core/records-grant-authorization.js';
import { removeUndefinedProperties } from '@enbox/common';
import { Time } from '../utils/time.js';
import {
  createAttestation,
  createEncryptionProperty,
  createSignerSignature,
  validateAttestationIntegrity,
} from './records-write-signing.js';
import { DwnError, DwnErrorCode } from '../core/dwn-error.js';
import { DwnInterfaceName, DwnMethodName } from '../enums/dwn-interface-method.js';
import {
  fetchInitialRecordsWrite,
  fetchInitialRecordsWriteMessage,
  fetchNewestRecordsWrite,
  getAttesters,
  getInitialWrite,
  verifyEqualityOfImmutableProperties,
} from './records-write-query.js';
import { normalizeModuleUrl, normalizeSchemaUrl, validateModuleUrlNormalized, validateSchemaUrlNormalized } from '../utils/url.js';

export type RecordsWriteOptions = {
  recipient?: string;
  module: string;
  modulePath: string;
  moduleRole?: string;
  schema?: string;
  tags?: RecordsWriteTags;
  recordId?: string;

  /**
   * Must be given if this message is for a non-root module record.
   * If not given, it means this write is for a root module record.
   */
  parentContextId?: string;

  data?: Uint8Array;
  dataCid?: string;
  dataSize?: number;
  dateCreated?: string;
  messageTimestamp?: string;
  published?: boolean;
  datePublished?: string;
  dataFormat: string;

  /**
   * The signer of the message, which is commonly the author, but can also be a delegate.
   */
  signer?: MessageSigner;

  /**
   * The delegated grant invoked to sign on behalf of the logical author, which is the grantor of the delegated grant.
   */
  delegatedGrant?: DataEncodedRecordsWriteMessage;

  attestationSigners?: MessageSigner[];

  /**
   * Pre-built encryption envelope. Use `encryptionInput` when wrapping a CEK from plaintext/ciphertext inputs.
   */
  encryption?: DwnEncryption;
  encryptionInput?: EncryptionInput;
  permissionGrantId?: string;

  /**
   * When `true`, this record is a squash (snapshot) write that atomically creates a snapshot
   * and deletes all older sibling records at the same module path within the same parent context.
   * Only valid at module paths with `$squash: true`. Must be an initial write (new record).
   */
  squash?: true;

};

export type {
  EncryptionInput,
  ModulePathKeyEncryptionInput,
  PublicAudienceBundle,
  PublicAudienceKeyEncryptionInput,
  SourceRoleAudienceKeyEncryptionInput,
  X25519KeyEncryptionInput,
} from '../utils/encryption.js';

export type CreateFromOptions = {
  recordsWriteMessage: RecordsWriteMessage,
  data?: Uint8Array;

  /**
   * The data format of the new data. If not given, the data format from the existing message will be used.
   */
  dataFormat?: string;

  published?: boolean;
  tags?: RecordsWriteTags;
  messageTimestamp?: string;
  datePublished?: string;


  /**
   * The signer of the message, which is commonly the author, but can also be a delegate.
   */
  signer?: MessageSigner;

  /**
   * The delegated grant to sign on behalf of the logical author, which is the grantor (`grantedBy`) of the delegated grant.
   */
  delegatedGrant?: DataEncodedRecordsWriteMessage;

  attestationSigners?: MessageSigner[];
  /**
   * Pre-built encryption envelope (mutually exclusive with `encryptionInput`).
   * Useful for metadata-only publish/withdraw updates that attach or strip `disclosedCek`.
   */
  encryption?: DwnEncryption;
  encryptionInput?: EncryptionInput;
  moduleRole?: string;
};

/**
 * A class representing a RecordsWrite DWN message.
 * NOTE: Unable to extend `AbstractMessage` directly because the incompatible `_message` type, which is not just a generic `<M>` type.
 */
export class RecordsWrite implements MessageInterface<RecordsWriteMessage> {
  private readonly parentContextId: string | undefined;

  private readonly _message: InternalRecordsWriteMessage;
  /**
   * Valid JSON message representing this RecordsWrite.
   * @throws `DwnErrorCode.RecordsWriteMissingSigner` if the message is not signed yet.
   */
  public get message(): RecordsWriteMessage {
    if (this._message.authorization === undefined) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteMissingSigner,
        'This RecordsWrite is not yet signed, JSON message cannot be generated from an incomplete state.'
      );
    }

    return this._message as RecordsWriteMessage;
  }

  private _author: string | undefined;
  public get author(): string | undefined {
    return this._author;
  }

  private _signaturePayload: RecordsWriteSignaturePayload | undefined;
  public get signaturePayload(): RecordsWriteSignaturePayload | undefined {
    return this._signaturePayload;
  }

  private _owner: string | undefined;
  /**
   * The owner DID of the message if owner signature is present in the message; `undefined` otherwise.
   * This is the logical owner of the message, not to be confused with the actual signer of the owner signature,
   * this is because the signer of the owner signature may not be the actual DWN owner, but a delegate authorized by the owner.
   */
  public get owner(): string | undefined {
    return this._owner;
  }

  private _ownerSignaturePayload: GenericSignaturePayload | undefined;
  /**
   * Decoded owner signature payload.
   */
  public get ownerSignaturePayload(): GenericSignaturePayload | undefined {
    return this._ownerSignaturePayload;
  }

  /**
   * If this message is signed by an author-delegate.
   */
  public get isSignedByAuthorDelegate(): boolean {
    return Message.isSignedByAuthorDelegate(this._message);
  }

  /**
   * If this message is signed by an owner-delegate.
   */
  public get isSignedByOwnerDelegate(): boolean {
    return Message.isSignedByOwnerDelegate(this._message);
  }

  /**
   * Gets the signer of this message.
   * This is not to be confused with the logical author of the message.
   */
  public get signer(): string | undefined {
    return Message.getSigner(this._message);
  }

  /**
   * Gets the signer of owner signature; `undefined` if owner signature is not present in the message.
   * This is not to be confused with the logical owner {@link #owner} of the message,
   * this is because the signer of the owner signature may not be the actual DWN owner, but a delegate authorized by the owner.
   * In the case that the owner signature is signed by the actual DWN owner, this value will be the same as {@link #owner}.
   */
  public get ownerSignatureSigner(): string | undefined {
    if (this._message.authorization?.ownerSignature === undefined) {
      return undefined;
    }

    const signer = Jws.getSignerDid(this._message.authorization.ownerSignature.signatures[0]);
    return signer;
  }

  readonly attesters: string[];

  private constructor(message: InternalRecordsWriteMessage, parentContextId?: string) {
    this.parentContextId = parentContextId;
    this._message = message;

    if (message.authorization !== undefined) {
      this._author = Message.getAuthor(message);

      this._signaturePayload = Jws.decodePlainObjectPayload(message.authorization.signature);

      if (message.authorization.ownerSignature !== undefined) {
        // if the message authorization contains owner delegated grant, the owner would be the grantor of the grant
        // else the owner would be the signer of the owner signature
        if (message.authorization.ownerDelegatedGrant === undefined) {
          this._owner = Jws.getSignerDid(message.authorization.ownerSignature.signatures[0]);
        } else {
          this._owner = Message.getSigner(message.authorization.ownerDelegatedGrant);
        }

        this._ownerSignaturePayload = Jws.decodePlainObjectPayload(message.authorization.ownerSignature);
      }
    }

    this.attesters = getAttesters(message);

    // consider converting isInitialWrite() & getEntryId() into properties for performance and convenience
  }

  /**
   * Parses a RecordsWrite message and returns a {RecordsWrite} instance.
   */
  public static async parse(recordsWriteMessage: RecordsWriteMessage): Promise<RecordsWrite> {
    // Make a copy so that the stored copy is not subject to external, unexpected modification.
    const message = structuredClone(recordsWriteMessage);

    // Validate the message against the JSON schema.
    // We strip internal properties that the MessageStore may attach to stored messages
    // but are not part of the RecordsWrite JSON schema:
    //   - `encodedData`:  base64url-encoded payload for small records
    //   - `initialWrite`: the initial RecordsWrite when this message is an update
    const { encodedData: _, initialWrite: __, ...messageToValidate } = message as RecordsWriteMessage & Record<string, unknown>;
    Message.validateJsonSchema(messageToValidate);
    if (message.encryption !== undefined) {
      Encryption.validateEncryptionProperty(message.encryption);
    }

    // asynchronous checks that are required by the constructor to initialize members properly

    await Message.validateSignatureStructure(message.authorization.signature, message.descriptor, 'RecordsWriteSignaturePayload');

    if (message.authorization.ownerSignature !== undefined) {
      await Message.validateSignatureStructure(
        message.authorization.ownerSignature,
        message.descriptor,
        'GenericSignaturePayload',
        { validatePermissionGrantInvocation: false }
      );
    }

    await validateAttestationIntegrity(message);

    const recordsWrite = new RecordsWrite(message);

    await recordsWrite.validateIntegrity(); // RecordsWrite specific data integrity check

    return recordsWrite;
  }

  /**
   * Creates a RecordsWrite message.
   * @param options.recordId If `undefined`, will be auto-filled as the initial message as convenience for developer.
   * @param options.data Data used to compute the `dataCid`, must be the encrypted data bytes if `options.encryptionInput` is given.
   *                     Must specify `options.dataCid` if `undefined`.
   * @param options.dataCid CID of the data that is already stored in the DWN. Must specify `options.data` if `undefined`.
   * @param options.dataSize Size of data in number of bytes. Must be defined if `options.dataCid` is defined; must be `undefined` otherwise.
   * @param options.dateCreated If `undefined`, it will be auto-filled with current time.
   * @param options.messageTimestamp If `undefined`, it will be auto-filled with current time.
   * @param options.parentContextId Must be given if this message is for a non-root module record.
   *                                If not given, it means this write is for a root module record.
   */
  public static async create(options: RecordsWriteOptions): Promise<RecordsWrite> {
    RecordsWrite.validateCreateOptions(options, { requireSignerForDelegatedGrant: true });
    const descriptor = await RecordsWrite.createDescriptor(options);

    // `recordId` computation
    const recordId = options.recordId;

    // `attestation` generation
    const descriptorCid = await Cid.computeCid(descriptor);
    const attestation = await createAttestation(descriptorCid, options.attestationSigners);

    // `encryption` generation
    const encryption = options.encryption ?? await createEncryptionProperty(options.encryptionInput);
    const permissionGrantInvocation = Message.normalizePermissionGrantInvocation({
      permissionGrantId: options.permissionGrantId,
    });

    const message: InternalRecordsWriteMessage = {
      recordId,
      descriptor
    };

    // assign optional properties only if they exist
    if (attestation !== undefined) { message.attestation = attestation; }
    if (encryption !== undefined) { message.encryption = encryption; }

    const recordsWrite = new RecordsWrite(message, options.parentContextId);

    if (options.signer !== undefined) {
      await recordsWrite.sign({
        signer         : options.signer,
        delegatedGrant : options.delegatedGrant,
        ...permissionGrantInvocation,
        moduleRole     : options.moduleRole,
      });
    }

    return recordsWrite;
  }

  /**
   * Creates the descriptor that determines a RecordsWrite entry id without signing the message.
   */
  public static async createDescriptor(options: RecordsWriteOptions): Promise<RecordsWriteDescriptor> {
    RecordsWrite.validateCreateOptions(options, { requireSignerForDelegatedGrant: false });

    const dataCid = options.dataCid ?? await Cid.computeDagPbCidFromBytes(options.data!);
    const dataSize = options.dataSize ?? options.data!.length;
    const currentTime = Time.getCurrentTimestamp();
    const permissionGrantInvocation = Message.normalizePermissionGrantInvocation({
      permissionGrantId: options.permissionGrantId,
    });
    const descriptor: RecordsWriteDescriptor = {
      interface        : DwnInterfaceName.Records,
      method           : DwnMethodName.Write,
      module           : normalizeModuleUrl(options.module),
      modulePath       : options.modulePath,
      recipient        : options.recipient,
      schema           : options.schema === undefined ? undefined : normalizeSchemaUrl(options.schema),
      tags             : options.tags,
      parentId         : RecordsWrite.getRecordIdFromContextId(options.parentContextId),
      dataCid,
      dataSize,
      dateCreated      : options.dateCreated ?? currentTime,
      messageTimestamp : options.messageTimestamp ?? currentTime,
      published        : options.published,
      datePublished    : options.datePublished,
      dataFormat       : options.dataFormat,
      squash           : options.squash,
      ...permissionGrantInvocation,
    };

    if (options.published === true && options.datePublished === undefined) {
      descriptor.datePublished = currentTime;
    }

    removeUndefinedProperties(descriptor);
    return descriptor;
  }

  private static validateCreateOptions(options: RecordsWriteOptions, optionsOverrides: { requireSignerForDelegatedGrant: boolean }): void {
    if (options.module === undefined || options.modulePath === undefined) {
      throw new DwnError(DwnErrorCode.RecordsWriteCreateMissingModule, '`module` and `modulePath` are required');
    }

    if ((options.data === undefined && options.dataCid === undefined) ||
      (options.data !== undefined && options.dataCid !== undefined)) {
      throw new DwnError(DwnErrorCode.RecordsWriteCreateDataAndDataCidMutuallyExclusive, 'one and only one parameter between `data` and `dataCid` is required');
    }

    if ((options.dataCid === undefined && options.dataSize !== undefined) ||
      (options.dataCid !== undefined && options.dataSize === undefined)) {
      throw new DwnError(DwnErrorCode.RecordsWriteCreateDataCidAndDataSizeMutuallyInclusive, '`dataCid` and `dataSize` must both be defined or undefined at the same time');
    }

    if (optionsOverrides.requireSignerForDelegatedGrant && options.signer === undefined && options.delegatedGrant !== undefined) {
      throw new DwnError(DwnErrorCode.RecordsWriteCreateMissingSigner, '`signer` must be given when `delegatedGrant` is given');
    }

    if (options.encryption !== undefined && options.encryptionInput !== undefined) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteCreateEncryptionAndEncryptionInputMutuallyExclusive,
        '`encryption` and `encryptionInput` cannot both be defined'
      );
    }
  }

  private static getRecordIdFromContextId(contextId: string | undefined): string | undefined {
    return contextId?.split('/').filter(segment => segment !== '').pop();
  }

  /**
   * Convenience method that creates a message by:
   * 1. Copying over immutable properties from the given source message
   * 2. Copying over mutable properties that are not overwritten from the given source message
   * 3. Replace the mutable properties that are given new value
   * @param options.recordsWriteMessage Message that the new RecordsWrite will be based from.
   * @param options.messageTimestamp The new date the record is modified. If not given, current time will be used .
   * @param options.data The new data or the record. If not given, data from given message will be used.
   * @param options.published The new published state. If not given, then will be set to `true` if {options.messageTimestamp} is given;
   * else the state from given message will be used.
   * @param options.publishedDate The new date the record is modified. If not given, then:
   * - will not be set if the record will be unpublished as the result of this RecordsWrite; else
   * - will be set to the same published date as the given message if it wss already published; else
   * - will be set to current time (because this is a toggle from unpublished to published)
   */
  public static async createFrom(options: CreateFromOptions): Promise<RecordsWrite> {
    if (options.encryption !== undefined && options.encryptionInput !== undefined) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteCreateEncryptionAndEncryptionInputMutuallyExclusive,
        '`encryption` and `encryptionInput` cannot both be defined'
      );
    }

    const sourceMessage = options.recordsWriteMessage;
    const sourceRecordsWrite = await RecordsWrite.parse(sourceMessage);
    const currentTime = Time.getCurrentTimestamp();

    // inherit published value from parent if neither published nor datePublished is specified
    const published = options.published ?? (options.datePublished ? true : sourceMessage.descriptor.published);
    // use current time if published but no explicit time given
    let datePublished: string | undefined = undefined;
    // if given explicitly published dated
    if (options.datePublished) {
      datePublished = options.datePublished;
    } else if (published) {
      // if this RecordsWrite will publish the record
      // the parent was already published, inherit the same published date
      if (sourceMessage.descriptor.published) {
        datePublished = sourceMessage.descriptor.datePublished;
      } else {
        // this is a toggle from unpublished to published, use current time
        datePublished = currentTime;
      }
    }

    let encryption: DwnEncryption | undefined;
    if (options.encryption !== undefined) {
      encryption = options.encryption;
    } else if (options.encryptionInput === undefined && options.data === undefined && sourceMessage.encryption !== undefined) {
      if (published === true) {
        encryption = sourceMessage.encryption;
      } else {
        const {
          disclosedCek: _disclosedCek,
          disclosedAudienceKey: _disclosedAudienceKey,
          ...privateEncryption
        } = sourceMessage.encryption;
        encryption = privateEncryption;
      }
    }

    const createOptions: RecordsWriteOptions = {
      // immutable properties below, just copy from the source message
      recipient          : sourceMessage.descriptor.recipient,
      recordId           : sourceMessage.recordId,
      dateCreated        : sourceMessage.descriptor.dateCreated,
      module             : sourceMessage.descriptor.module,
      modulePath         : sourceMessage.descriptor.modulePath,
      schema             : sourceMessage.descriptor.schema,
      parentContextId    : Records.getParentContextFromOfContextId(sourceMessage.contextId),
      // mutable properties below
      messageTimestamp   : options.messageTimestamp ?? currentTime,
      published,
      datePublished,
      tags               : options.tags,
      data               : options.data,
      dataCid            : options.data ? undefined : sourceMessage.descriptor.dataCid, // if new `data` not given, use value from source message
      dataSize           : options.data ? undefined : sourceMessage.descriptor.dataSize, // if new `data` not given, use value from source message
      dataFormat         : options.dataFormat ?? sourceMessage.descriptor.dataFormat,
      moduleRole         : options.moduleRole ?? sourceRecordsWrite.signaturePayload!.moduleRole, // if not given, use value from source message
      delegatedGrant     : options.delegatedGrant,
      // finally still need signers
      signer             : options.signer,
      attestationSigners : options.attestationSigners,
      encryption,
      encryptionInput    : options.encryptionInput,
    };

    const recordsWrite = await RecordsWrite.create(createOptions);
    return recordsWrite;
  }

  /**
   * Validates the expected `dataCid` and `dataSize` in the descriptor against the actual data.
   *
   * @throws {DwnError} with `DwnErrorCode.RecordsWriteDataCidMismatch`
   *                    if the actual data CID does not match `dataCid` in the descriptor.
   * @throws {DwnError} with `DwnErrorCode.RecordsWriteDataSizeMismatch`
   *                    if the actual byte size does not match `dataSize` in the descriptor.
   */
  public static validateDataIntegrity(
    expectedDataCid: string,
    expectedDataSize: number,
    actualDataCid: string,
    actualDataSize: number
  ): void {
    if (expectedDataCid !== actualDataCid) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteDataCidMismatch,
        `actual data CID ${actualDataCid} does not match dataCid in descriptor: ${expectedDataCid}`
      );
    }

    if (expectedDataSize !== actualDataSize) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteDataSizeMismatch,
        `actual data size ${actualDataSize} bytes does not match dataSize in descriptor: ${expectedDataSize}`
      );
    }
  }

  /**
   * Called by `JSON.stringify(...)` automatically.
   */
  toJSON(): RecordsWriteMessage {
    return this.message;
  }

  /**
   * Signs the RecordsWrite, the signer is commonly the author, but can also be a delegate.
   */
  public async sign(options: {
    signer: MessageSigner,
    delegatedGrant?: DataEncodedRecordsWriteMessage,
    permissionGrantId?: string,
    moduleRole?: string,
  }): Promise<void> {
    const { signer, delegatedGrant, permissionGrantId, moduleRole } = options;

    // compute delegated grant ID and author if delegated grant is given
    let delegatedGrantId;
    let authorDid;
    if (delegatedGrant === undefined) {
      authorDid = Jws.extractDid(signer.keyId);
    } else {
      delegatedGrantId = await Message.getCid(delegatedGrant);
      authorDid = Jws.getSignerDid(delegatedGrant.authorization.signature.signatures[0]);
    }

    const descriptor = this._message.descriptor;
    const descriptorCid = await Cid.computeCid(descriptor);

    // compute `recordId` if not given at construction time
    this._message.recordId = this._message.recordId ?? await RecordsWrite.getEntryId(authorDid, descriptor);

    // compute `contextId` — all records belong to a module
    if (this.parentContextId === undefined || this.parentContextId === '') {
      // root module record
      this._message.contextId = this._message.recordId;
    } else {
      // non-root module record
      this._message.contextId = this.parentContextId + '/' + this._message.recordId;
    }

    // `signature` generation
    const signature = await createSignerSignature({
      recordId    : this._message.recordId,
      contextId   : this._message.contextId, // contextId is computed just above, always defined here
      descriptorCid,
      attestation : this._message.attestation,
      encryption  : this._message.encryption,
      signer,
      delegatedGrantId,
      permissionGrantId,
      moduleRole
    });

    this._message.authorization = { signature };

    if (delegatedGrant !== undefined) {
      this._message.authorization.authorDelegatedGrant = delegatedGrant;
    }

    // there is opportunity to optimize here as the payload is constructed within `createAuthorization(...)`
    this._signaturePayload = Jws.decodePlainObjectPayload(signature);
    this._author = authorDid;
  }

  /**
   * Signs the `RecordsWrite` as the DWN owner.
   * This is used when the DWN owner wants to retain a copy of a message that the owner did not author.
   * NOTE: requires the `RecordsWrite` to already have the author's signature.
   */
  public async signAsOwner(signer: MessageSigner): Promise<void> {
    if (this._author === undefined) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteSignAsOwnerUnknownAuthor,
        'Unable to sign as owner without message signature because owner needs to sign over `recordId` which depends on author DID.');
    }

    const descriptor = this._message.descriptor;
    const ownerSignature = await Message.createSignature(descriptor, signer);

    this._message.authorization!.ownerSignature = ownerSignature;

    this._ownerSignaturePayload = Jws.decodePlainObjectPayload(ownerSignature);
    this._owner = Jws.extractDid(signer.keyId);
  }

  /**
   * Signs the `RecordsWrite` as the DWN owner-delegate.
   * This is used when a DWN owner-delegate wants to retain a copy of a message that the owner did not author.
   * NOTE: requires the `RecordsWrite` to already have the author's signature.
   */
  public async signAsOwnerDelegate(signer: MessageSigner, delegatedGrant: DataEncodedRecordsWriteMessage): Promise<void> {
    if (this._author === undefined) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteSignAsOwnerDelegateUnknownAuthor,
        'Unable to sign as owner delegate without message signature because owner delegate needs to sign over `recordId` which depends on author DID.');
    }

    const delegatedGrantId = await Message.getCid(delegatedGrant);

    const descriptor = this._message.descriptor;
    const ownerSignature = await Message.createSignature(descriptor, signer, { delegatedGrantId });

    this._message.authorization!.ownerSignature = ownerSignature;
    this._message.authorization!.ownerDelegatedGrant = delegatedGrant;

    this._ownerSignaturePayload = Jws.decodePlainObjectPayload(ownerSignature);
    this._owner = Jws.getSignerDid(delegatedGrant.authorization.signature.signatures[0]);
  }

  /**
   * Validates the integrity of the RecordsWrite message assuming the message passed basic schema validation.
   * There is opportunity to integrate better with `validateSchema(...)`
   */
  private async validateIntegrity(): Promise<void> {
    // if the new message is the initial write
    const isInitialWrite = await this.isInitialWrite();
    await this.validateInitialWriteIntegrity(isInitialWrite);

    // NOTE: validateSignatureStructure() call earlier enforces the presence of `authorization` and thus `signature` in RecordsWrite
    const signaturePayload = this.signaturePayload!;

    // make sure the `recordId` in message is the same as the `recordId` in the payload of the message signature
    if (this.message.recordId !== signaturePayload.recordId) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityRecordIdUnauthorized,
        `recordId in message ${this.message.recordId} does not match recordId in authorization: ${signaturePayload.recordId}`
      );
    }

    // if `contextId` is given in message, make sure the same `contextId` is in the payload of the message signature
    if (this.message.contextId !== signaturePayload.contextId) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityContextIdNotInSignerSignaturePayload,
        `contextId in message ${this.message.contextId} does not match contextId in authorization: ${signaturePayload.contextId}`
      );
    }

    await Records.validateDelegatedGrantReferentialIntegrity(this.message, signaturePayload, this.ownerSignaturePayload);

    // if `attestation` is given in message, make sure the correct `attestationCid` is in the payload of the message signature
    if (signaturePayload.attestationCid !== undefined) {
      const expectedAttestationCid = await Cid.computeCid(this.message.attestation);
      const actualAttestationCid = signaturePayload.attestationCid;
      if (actualAttestationCid !== expectedAttestationCid) {
        throw new DwnError(
          DwnErrorCode.RecordsWriteValidateIntegrityAttestationMismatch,
          `CID ${expectedAttestationCid} of attestation property in message does not match attestationCid in authorization: ${actualAttestationCid}`
        );
      }
    }

    await this.validateEncryptionCidIntegrity(signaturePayload);
    this.validateEncryptedPublicationIntegrity();
    if (this.message.encryption !== undefined) {
      await Encryption.validateEncryptionIntegrity(this.message.encryption);
    }

    validateModuleUrlNormalized(this.message.descriptor.module);
    if (this.message.descriptor.schema !== undefined) {
      validateSchemaUrlNormalized(this.message.descriptor.schema);
    }

    Time.validateTimestamp(this.message.descriptor.messageTimestamp);
    Time.validateTimestamp(this.message.descriptor.dateCreated);
    if (this.message.descriptor.datePublished) {
      Time.validateTimestamp(this.message.descriptor.datePublished);
    }
  }

  /**
   * Validates the `messageTimestamp`/`dateCreated` equality and, for a module context root,
   * the deterministic `contextId` — both of which only apply to the initial write of a record.
   * No-op when `isInitialWrite` is `false`.
   */
  private async validateInitialWriteIntegrity(isInitialWrite: boolean): Promise<void> {
    if (!isInitialWrite) {
      return;
    }

    // `messageTimestamp` and `dateCreated` equality check
    const dateRecordCreated = this.message.descriptor.dateCreated;
    const messageTimestamp = this.message.descriptor.messageTimestamp;
    if (messageTimestamp !== dateRecordCreated) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityDateCreatedMismatch,
        `messageTimestamp ${messageTimestamp} must match dateCreated ${dateRecordCreated} for the initial write`
      );
    }

    // if the message is a module context root, the `contextId` must match the expected deterministic value
    if (this.message.descriptor.parentId === undefined) {
      const expectedContextId = await this.getEntryId();

      if (this.message.contextId !== expectedContextId) {
        throw new DwnError(
          DwnErrorCode.RecordsWriteValidateIntegrityContextIdMismatch,
          `contextId in message: ${this.message.contextId} does not match deterministic contextId: ${expectedContextId}`
        );
      }
    }
  }

  /**
   * Validates that `encryption` in the message and `encryptionCid` in the signature payload are
   * consistently present/absent, and that when both are present, `encryptionCid` matches the CID
   * computed from `encryption`.
   */
  private async validateEncryptionCidIntegrity(signaturePayload: RecordsWriteSignaturePayload): Promise<void> {
    // if `encryption` is given in message, make sure the correct `encryptionCid` is in the payload of the message signature
    if (this.message.encryption !== undefined && signaturePayload.encryptionCid === undefined) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionCidMissing,
        'encryptionCid must be present in the authorization payload when encryption is present in the message'
      );
    }

    if (this.message.encryption === undefined && signaturePayload.encryptionCid !== undefined) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionCidMissing,
        'encryption must be present in the message when encryptionCid is present in the authorization payload'
      );
    }

    if (this.message.encryption !== undefined) {
      const expectedEncryptionCid = await Cid.computeCid(this.message.encryption);
      const actualEncryptionCid = signaturePayload.encryptionCid!;
      if (actualEncryptionCid !== expectedEncryptionCid) {
        throw new DwnError(
          DwnErrorCode.RecordsWriteValidateIntegrityEncryptionCidMismatch,
          `CID ${expectedEncryptionCid} of encryption property in message does not match encryptionCid in authorization: ${actualEncryptionCid}`
        );
      }
    }
  }

  /**
   * Enforces the atomic publication invariant on encrypted records:
   * - `descriptor.published === true` if and only if `encryption.disclosedCek !== undefined`.
   * - When `encryption.publicAudience !== undefined`, `descriptor.published === true` if and only
   *   if BOTH `encryption.disclosedCek` and `encryption.disclosedAudienceKey` are present.
   * - When `encryption.publicAudience === undefined`, `encryption.disclosedAudienceKey` is never allowed.
   */
  private validateEncryptedPublicationIntegrity(): void {
    const encryption = this.message.encryption;
    if (encryption === undefined) {
      return;
    }

    const isPublished = this.message.descriptor.published === true;
    const hasDisclosedCek = encryption.disclosedCek !== undefined;
    const hasPublicAudience = encryption.publicAudience !== undefined;
    const hasDisclosedAudienceKey = encryption.disclosedAudienceKey !== undefined;

    if (isPublished && !hasDisclosedCek) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionDisclosedCekMissing,
        'encrypted published RecordsWrite must include encryption.disclosedCek.'
      );
    }

    if (!isPublished && hasDisclosedCek) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionDisclosedCekNotAllowed,
        'encryption.disclosedCek is only allowed when descriptor.published is true.'
      );
    }

    if (hasPublicAudience && isPublished && !hasDisclosedAudienceKey) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionDisclosedAudienceKeyMissing,
        'published RecordsWrite with encryption.publicAudience must include encryption.disclosedAudienceKey.'
      );
    }

    if (!isPublished && hasDisclosedAudienceKey) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionDisclosedAudienceKeyNotAllowed,
        'encryption.disclosedAudienceKey is only allowed when descriptor.published is true.'
      );
    }
  }

  /**
   * Computes the deterministic Entry ID of this message.
   */
  public async getEntryId(): Promise<string> {
    const entryId = await RecordsWrite.getEntryId(this.author, this.message.descriptor);
    return entryId;
  };

  /**
   * Computes the deterministic Entry ID of this message.
   */
  public static async getEntryId(author: string | undefined, descriptor: RecordsWriteDescriptor): Promise<string> {
    if (author === undefined) {
      throw new DwnError(DwnErrorCode.RecordsWriteGetEntryIdUndefinedAuthor, 'Property `author` is needed to compute entry ID.');
    }

    const entryIdInput: Record<string, unknown> = { ...descriptor, author };

    const cid = await Cid.computeCid(entryIdInput);
    return cid;
  };

  /**
   * Checks if the given message is the initial entry of a record.
   */
  public async isInitialWrite(): Promise<boolean> {
    const entryId = await this.getEntryId();
    return (entryId === this.message.recordId);
  }

  public async constructIndexes(
    isLatestBaseState: boolean
  ): Promise<KeyValues> {
    const message = this.message;
    // we want to process tags separately from the rest of descriptors as it is an object and not a primitive KeyValue type.
    const { tags, ...descriptor } = message.descriptor;
    delete descriptor.published; // handle `published` specifically further down
    delete descriptor.squash; // handle `squash` specifically further down

    let indexes: KeyValues = {
      ...descriptor,
      isLatestBaseState,
      published : !!message.descriptor.published,
      squash    : !!message.descriptor.squash,
      author    : this.author!, //author will not be undefined when indexes are constructed as it's been authorized
      recordId  : message.recordId,
      entryId   : await RecordsWrite.getEntryId(this.author, this.message.descriptor)
    };

    // in order to avoid name clashes with first-class index keys
    // we build the indexes with `tag.property_name` for each tag property.
    // we only index tags if the message is the latest base state, as that's the only time filtering for tags is relevant.
    if (tags !== undefined && isLatestBaseState === true) {
      const flattenedTags = Records.buildTagIndexes({ ...tags });
      indexes = { ...indexes, ...flattenedTags };
    }

    // add additional indexes to optional values if given
    // TODO: index multiple attesters (https://github.com/enboxorg/enbox/issues/223)
    if (this.attesters.length > 0) { indexes.attester = this.attesters[0]; }
    indexes.contextId = message.contextId;

    return indexes;
  }

  /**
   * Authorizes the author-delegate who signed this message.
   * @param validationStateReader Used to check if the grant has been revoked.
   */
  public async authorizeAuthorDelegate(validationStateReader: ValidationStateReader): Promise<void> {
    const delegatedGrant = PermissionGrant.parse(this.message.authorization.authorDelegatedGrant!);
    await RecordsGrantAuthorization.authorizeWrite({
      recordsWriteMessage : this.message,
      expectedGrantor     : this.author!,
      expectedGrantee     : this.signer!,
      permissionGrant     : delegatedGrant,
      validationStateReader
    });
  }

  /**
   * Authorizes the owner-delegate who signed this message.
   * @param validationStateReader Used to check if the grant has been revoked.
   */
  public async authorizeOwnerDelegate(validationStateReader: ValidationStateReader): Promise<void> {
    const delegatedGrant = PermissionGrant.parse(this.message.authorization.ownerDelegatedGrant!);
    await RecordsGrantAuthorization.authorizeWrite({
      recordsWriteMessage : this.message,
      expectedGrantor     : this.owner!,
      expectedGrantee     : this.ownerSignatureSigner!,
      permissionGrant     : delegatedGrant,
      validationStateReader
    });
  }

  /**
   * Checks if the given message is the initial entry of a record.
   */
  public static async isInitialWrite(message: GenericMessage): Promise<boolean> {
    // can't be the initial write if the message is not a Records Write
    if (message.descriptor.interface !== DwnInterfaceName.Records ||
      message.descriptor.method !== DwnMethodName.Write) {
      return false;
    }

    const recordsWriteMessage = message as RecordsWriteMessage;
    const author = Message.getAuthor(recordsWriteMessage);
    const entryId = await RecordsWrite.getEntryId(author, recordsWriteMessage.descriptor);
    return (entryId === recordsWriteMessage.recordId);
  }

  /** Delegate to `createAttestation` in `records-write-signing.ts`. */
  public static async createAttestation(descriptorCid: string, signers?: MessageSigner[]): Promise<GeneralJws | undefined> {
    return createAttestation(descriptorCid, signers);
  }

  /** Delegate to `createSignerSignature` in `records-write-signing.ts`. */
  public static async createSignerSignature(input: {
    recordId: string,
    contextId: string,
    descriptorCid: string,
    attestation: GeneralJws | undefined,
    encryption: DwnEncryption | undefined,
    signer: MessageSigner,
    delegatedGrantId?: string,
    permissionGrantId?: string,
    moduleRole?: string
  }): Promise<GeneralJws> {
    return createSignerSignature(input);
  }

  /** Delegate to `getInitialWrite` in `records-write-query.ts`. */
  public static async getInitialWrite(messages: GenericMessage[]): Promise<RecordsWriteMessage> {
    return getInitialWrite(messages);
  }

  /** Delegate to `verifyEqualityOfImmutableProperties` in `records-write-query.ts`. */
  public static verifyEqualityOfImmutableProperties(
    existingWriteMessage: RecordsWriteMessage, newMessage: RecordsWriteMessage
  ): boolean {
    return verifyEqualityOfImmutableProperties(existingWriteMessage, newMessage);
  }

  /** Delegate to `getAttesters` in `records-write-query.ts`. */
  public static getAttesters(message: InternalRecordsWriteMessage): string[] {
    return getAttesters(message);
  }

  /** Delegate to `fetchNewestRecordsWrite` in `records-write-query.ts`. */
  public static async fetchNewestRecordsWrite(
    messageStore: MessageStore, tenant: string, recordId: string,
  ): Promise<RecordsWriteMessage> {
    return fetchNewestRecordsWrite(messageStore, tenant, recordId);
  }

  /** Delegate to `fetchInitialRecordsWrite` in `records-write-query.ts`. */
  public static async fetchInitialRecordsWrite(
    messageStore: MessageStore, tenant: string, recordId: string
  ): Promise<RecordsWrite | undefined> {
    return fetchInitialRecordsWrite(messageStore, tenant, recordId);
  }

  /** Delegate to `fetchInitialRecordsWriteMessage` in `records-write-query.ts`. */
  public static async fetchInitialRecordsWriteMessage(
    messageStore: MessageStore, tenant: string, recordId: string
  ): Promise<RecordsWriteMessage | undefined> {
    return fetchInitialRecordsWriteMessage(messageStore, tenant, recordId);
  }
}
