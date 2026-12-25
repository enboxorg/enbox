import type { GeneralJws } from '../types/jws-types.js';
import type { KeyValues } from '../types/query-types.js';
import type { MessageSigner } from '../types/signer.js';
import type { MessageStore } from '../types/message-store.js';
import type { ValidationStateReader } from '../types/validation-state-reader.js';
import type { AuthorizationModel, GenericMessage, GenericSignaturePayload } from '../types/message-types.js';
import type {
  DataEncodedRecordsWriteMessage,
  RecordsWriteAttestationPayload,
  RecordsWriteDescriptor,
  RecordsWriteMessage,
  RecordsWriteSignaturePayload,
  RecordsWriteTags
} from '../types/records-types.js';
import type { DwnEncryption, EncryptionInput } from '../utils/encryption.js';

import { AbstractMessage } from '../core/abstract-message.js';
import { Cid } from '../utils/cid.js';
import { Encoder } from '../utils/encoder.js';
import { Encryption } from '../utils/encryption.js';
import { GeneralJwsBuilder } from '../jose/jws/general/builder.js';
import { Jws } from '../utils/jws.js';
import { Message } from '../core/message.js';
import { PermissionGrant } from '../modules/permission-grant.js';
import { Records } from '../utils/records.js';
import { RecordsGrantAuthorization } from '../core/records-grant-authorization.js';
import { Time } from '../utils/time.js';
import { canonicalJsonStringify, removeUndefinedProperties } from '@enbox/common';
import { DwnError, DwnErrorCode } from '../core/dwn-error.js';
import { DwnInterfaceName, DwnMethodName } from '../enums/dwn-interface-method.js';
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
  signer: MessageSigner;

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
  signer: MessageSigner;

  /**
   * The delegated grant to sign on behalf of the logical author, which is the grantor (`grantedBy`) of the delegated grant.
   */
  delegatedGrant?: DataEncodedRecordsWriteMessage;

  attestationSigners?: MessageSigner[];
  encryption?: DwnEncryption;
  encryptionInput?: EncryptionInput;
  moduleRole?: string;
};

/**
 * A class representing a RecordsWrite DWN message.
 */
export class RecordsWrite extends AbstractMessage<RecordsWriteMessage, RecordsWriteSignaturePayload> {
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
   * If this message is signed by an owner-delegate.
   */
  public get isSignedByOwnerDelegate(): boolean {
    return Message.isSignedByOwnerDelegate(this.message);
  }

  /**
   * Gets the signer of owner signature; `undefined` if owner signature is not present in the message.
   * This is not to be confused with the logical owner {@link #owner} of the message,
   * this is because the signer of the owner signature may not be the actual DWN owner, but a delegate authorized by the owner.
   * In the case that the owner signature is signed by the actual DWN owner, this value will be the same as {@link #owner}.
   */
  public get ownerSignatureSigner(): string | undefined {
    if (this.message.authorization.ownerSignature === undefined) {
      return undefined;
    }

    const signer = Jws.getSignerDid(this.message.authorization.ownerSignature.signatures[0]);
    return signer;
  }

  public readonly attesters: string[];

  private constructor(message: RecordsWriteMessage) {
    super(message);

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

    this.attesters = RecordsWrite.getAttesters(message);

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
      await Encryption.validateEncryptionIntegrity(message.encryption);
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

    await RecordsWrite.validateAttestationIntegrity(message);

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
    if (options.signer === undefined) {
      throw new DwnError(DwnErrorCode.RecordsWriteCreateMissingSigner, '`signer` is required');
    }

    const descriptor = await RecordsWrite.createDescriptor(options);

    // `attestation` generation
    const descriptorCid = await Cid.computeCid(descriptor);
    const attestation = await RecordsWrite.createAttestation(descriptorCid, options.attestationSigners);

    // `encryption` generation
    const encryption = options.encryption ?? (
      options.encryptionInput === undefined ? undefined : await Encryption.buildEncryptionProperty(options.encryptionInput)
    );
    const permissionGrantInvocation = Message.normalizePermissionGrantInvocation({
      permissionGrantId: options.permissionGrantId,
    });

    // compute delegated grant ID and author if delegated grant is given
    let delegatedGrantId: string | undefined;
    let authorDid: string;
    if (options.delegatedGrant === undefined) {
      authorDid = Jws.extractDid(options.signer.keyId);
    } else {
      delegatedGrantId = await Message.getCid(options.delegatedGrant);
      authorDid = Jws.getSignerDid(options.delegatedGrant.authorization.signature.signatures[0]);
    }

    // compute `recordId` if not given at creation time
    const recordId = options.recordId ?? await RecordsWrite.getEntryId(authorDid, descriptor);

    // compute `contextId` — all records belong to a module
    const contextId = (options.parentContextId === undefined || options.parentContextId === '')
      ? recordId
      : `${options.parentContextId}/${recordId}`;

    // `signature` generation
    const signature = await RecordsWrite.createSignerSignature({
      recordId,
      contextId,
      descriptorCid,
      attestation,
      encryption,
      signer     : options.signer,
      delegatedGrantId,
      ...permissionGrantInvocation,
      moduleRole : options.moduleRole,
    });

    const authorization: AuthorizationModel = { signature };
    if (options.delegatedGrant !== undefined) {
      authorization.authorDelegatedGrant = options.delegatedGrant;
    }

    const message: RecordsWriteMessage = {
      recordId,
      descriptor,
      contextId,
      authorization,
    };

    // assign optional properties only if they exist
    if (attestation !== undefined) { message.attestation = attestation; }
    if (encryption !== undefined) { message.encryption = encryption; }

    return new RecordsWrite(message);
  }

  /**
   * Creates the descriptor that determines a RecordsWrite entry id without signing the message.
   */
  public static async createDescriptor(options: Omit<RecordsWriteOptions, 'signer'>): Promise<RecordsWriteDescriptor> {
    RecordsWrite.validateCreateOptions(options);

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

  private static validateCreateOptions(options: Omit<RecordsWriteOptions, 'signer'>): void {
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

    let inheritedEncryption: DwnEncryption | undefined;
    if (
      options.encryption === undefined &&
      options.encryptionInput === undefined &&
      options.data === undefined &&
      sourceMessage.encryption !== undefined
    ) {
      if (published === true || sourceMessage.encryption.disclosedAudienceKey === undefined) {
        inheritedEncryption = sourceMessage.encryption;
      } else {
        const { disclosedAudienceKey: _, ...withoutDisclosedAudienceKey } = sourceMessage.encryption;
        inheritedEncryption = withoutDisclosedAudienceKey;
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
      encryption         : options.encryption ?? inheritedEncryption,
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
   * Signs the `RecordsWrite` as the DWN owner.
   * This is used when the DWN owner wants to retain a copy of a message that the owner did not author.
   */
  public async signAsOwner(signer: MessageSigner): Promise<void> {
    const descriptor = this.message.descriptor;
    const ownerSignature = await Message.createSignature(descriptor, signer);

    this.message.authorization.ownerSignature = ownerSignature;

    this._ownerSignaturePayload = Jws.decodePlainObjectPayload(ownerSignature);
    this._owner = Jws.extractDid(signer.keyId);
  }

  /**
   * Signs the `RecordsWrite` as the DWN owner-delegate.
   * This is used when a DWN owner-delegate wants to retain a copy of a message that the owner did not author.
   */
  public async signAsOwnerDelegate(signer: MessageSigner, delegatedGrant: DataEncodedRecordsWriteMessage): Promise<void> {
    const delegatedGrantId = await Message.getCid(delegatedGrant);

    const descriptor = this.message.descriptor;
    const ownerSignature = await Message.createSignature(descriptor, signer, { delegatedGrantId });

    this.message.authorization.ownerSignature = ownerSignature;
    this.message.authorization.ownerDelegatedGrant = delegatedGrant;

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
   * Enforces the atomic encrypted publication invariant:
   * published encrypted records must disclose `disclosedAudienceKey`, and unpublished
   * encrypted records must not carry `disclosedAudienceKey`.
   */
  private validateEncryptedPublicationIntegrity(): void {
    const encryption = this.message.encryption;
    if (encryption === undefined) {
      return;
    }

    const isPublished = this.message.descriptor.published === true;
    const hasDisclosedAudienceKey = encryption.disclosedAudienceKey !== undefined;

    if (isPublished && !hasDisclosedAudienceKey) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionDisclosedAudienceKeyMissing,
        'published encrypted RecordsWrite must include encryption.disclosedAudienceKey.'
      );
    }

    if (!isPublished && hasDisclosedAudienceKey) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionDisclosedAudienceKeyNotAllowed,
        'unpublished encrypted RecordsWrite must not include encryption.disclosedAudienceKey.'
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

  /**
   * Creates the `attestation` property of a RecordsWrite message if given signature inputs; returns `undefined` otherwise.
   */
  public static async createAttestation(descriptorCid: string, signers?: MessageSigner[]): Promise<GeneralJws | undefined> {
    if (signers === undefined || signers.length === 0) {
      return undefined;
    }

    const attestationPayload: RecordsWriteAttestationPayload = { descriptorCid };
    const attestationPayloadBytes = Encoder.objectToBytes(attestationPayload);

    const builder = await GeneralJwsBuilder.create(attestationPayloadBytes, signers);
    return builder.getJws();
  }

  /**
   * Creates the `signature` property in the `authorization` of a `RecordsWrite` message.
   */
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
    const { recordId, contextId, descriptorCid, attestation, encryption, signer, delegatedGrantId, permissionGrantId, moduleRole } = input;

    const attestationCid = attestation ? await Cid.computeCid(attestation) : undefined;
    const encryptionCid = encryption ? await Cid.computeCid(encryption) : undefined;

    const signaturePayload: RecordsWriteSignaturePayload = {
      recordId,
      descriptorCid,
      contextId,
      attestationCid,
      encryptionCid,
      delegatedGrantId,
      permissionGrantId,
      moduleRole
    };
    removeUndefinedProperties(signaturePayload);

    const signaturePayloadBytes = Encoder.objectToBytes(signaturePayload);

    const builder = await GeneralJwsBuilder.create(signaturePayloadBytes, [signer]);
    const signature = builder.getJws();

    return signature;
  }

  /**
   * Validates the structural integrity of the `attestation` property.
   * NOTE: Cryptographic verification of attestation signatures is performed in `authenticate()`.
   */
  private static async validateAttestationIntegrity(message: RecordsWriteMessage): Promise<void> {
    if (message.attestation === undefined) {
      return;
    }

    // TODO: support multiple attesters (https://github.com/enboxorg/enbox/issues/223)
    if (message.attestation.signatures.length !== 1) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteAttestationIntegrityMoreThanOneSignature,
        `Currently implementation only supports 1 attester, but got ${message.attestation.signatures.length}`
      );
    }

    const payloadJson = Jws.decodePlainObjectPayload(message.attestation);
    const { descriptorCid } = payloadJson;

    // `descriptorCid` validation - ensure that the provided descriptorCid matches the CID of the actual message
    const expectedDescriptorCid = await Cid.computeCid(message.descriptor);
    if (descriptorCid !== expectedDescriptorCid) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteAttestationIntegrityDescriptorCidMismatch,
        `descriptorCid ${descriptorCid} does not match expected descriptorCid ${expectedDescriptorCid}`
      );
    }

    // check to ensure that no other unexpected properties exist in payload.
    const propertyCount = Object.keys(payloadJson).length;
    if (propertyCount > 1) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteAttestationIntegrityInvalidPayloadProperty,
        `Only 'descriptorCid' is allowed in attestation payload, but got ${propertyCount} properties.`
      );
    }
  }

  /**
   * Gets the initial write from the given list of messages.
   */
  public static async getInitialWrite(messages: GenericMessage[]): Promise<RecordsWriteMessage> {
    for (const message of messages) {
      if (await RecordsWrite.isInitialWrite(message)) {
        return message as RecordsWriteMessage;
      }
    }

    throw new DwnError(DwnErrorCode.RecordsWriteGetInitialWriteNotFound, `Initial write is not found.`);
  }

  /**
   * Verifies that immutable properties of the two given messages are identical.
   * @throws {DwnError} if immutable properties between two RecordsWrite messages differ.
   */
  public static verifyEqualityOfImmutableProperties(
    existingWriteMessage: RecordsWriteMessage, newMessage: RecordsWriteMessage
  ): boolean {
    const mutableDescriptorProperties = ['dataCid', 'dataSize', 'dataFormat', 'datePublished', 'published', 'messageTimestamp', 'tags'];

    // get distinct property names that exist in either the existing message given or new message
    let descriptorPropertyNames: string[] = [];
    descriptorPropertyNames.push(...Object.keys(existingWriteMessage.descriptor), ...Object.keys(newMessage.descriptor));
    descriptorPropertyNames = [...new Set(descriptorPropertyNames)]; // step to remove duplicates

    // ensure all immutable properties are not modified
    for (const descriptorPropertyName of descriptorPropertyNames) {
      // if property is supposed to be immutable
      if (!mutableDescriptorProperties.includes(descriptorPropertyName)) {
        const valueInExistingWrite = (existingWriteMessage.descriptor as Record<string, unknown>)[descriptorPropertyName];
        const valueInNewMessage = (newMessage.descriptor as Record<string, unknown>)[descriptorPropertyName];
        if (valueInNewMessage !== valueInExistingWrite) {
          throw new DwnError(
            DwnErrorCode.RecordsWriteImmutablePropertyChanged,
            `${descriptorPropertyName} is an immutable property: cannot change '${valueInExistingWrite}' to '${valueInNewMessage}'`
          );
        }
      }
    }

    const existingPublicAudience = existingWriteMessage.encryption?.publicAudience;
    const newPublicAudience = newMessage.encryption?.publicAudience;
    if (
      (existingPublicAudience !== undefined || newPublicAudience !== undefined) &&
      canonicalJsonStringify(existingPublicAudience) !== canonicalJsonStringify(newPublicAudience)
    ) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteImmutablePropertyChanged,
        'encryption.publicAudience is an immutable property and cannot be changed.'
      );
    }

    return true;
  }

  /**
   * Gets the DID of the attesters of the given message.
   */
  public static getAttesters(message: RecordsWriteMessage): string[] {
    const attestationSignatures = message.attestation?.signatures ?? [];
    const attesters = attestationSignatures.map((signature): string => Jws.getSignerDid(signature));
    return attesters;
  }

  /**
   * Fetches the newest RecordsWrite for a given recordId from the message store.
   * @throws {DwnError} if no write is found.
   */
  public static async fetchNewestRecordsWrite(
    messageStore: MessageStore,
    tenant: string,
    recordId: string,
  ): Promise<RecordsWriteMessage> {
    // get existing RecordsWrite messages matching the `recordId`
    const query = {
      interface : DwnInterfaceName.Records,
      method    : DwnMethodName.Write,
      recordId  : recordId
    };

    const { messages: existingMessages } = await messageStore.query(tenant, [ query ]);
    const newestWrite = await Message.getNewestMessage(existingMessages);
    if (newestWrite !== undefined) {
      return newestWrite as RecordsWriteMessage;
    }

    throw new DwnError(DwnErrorCode.RecordsWriteGetNewestWriteRecordNotFound, 'record not found');
  }

  /**
   * Fetches the initial RecordsWrite of a record.
   * @returns The initial RecordsWrite if found; `undefined` otherwise.
   */
  public static async fetchInitialRecordsWrite(
    messageStore: MessageStore,
    tenant: string,
    recordId: string
  ): Promise<RecordsWrite | undefined> {
    const initialRecordsWriteMessage = await RecordsWrite.fetchInitialRecordsWriteMessage(messageStore, tenant, recordId);
    if (initialRecordsWriteMessage === undefined) {
      return undefined;
    }

    const initialRecordsWrite = await RecordsWrite.parse(initialRecordsWriteMessage);
    return initialRecordsWrite;
  }

  /**
   * Fetches the initial RecordsWrite message of a record.
   * @returns The initial RecordsWriteMessage if found; `undefined` otherwise.
   */
  public static async fetchInitialRecordsWriteMessage(
    messageStore: MessageStore,
    tenant: string,
    recordId: string
  ): Promise<RecordsWriteMessage | undefined> {
    // `recordId` narrows the store scan via the concise `recordId` index, while
    // `entryId: recordId` uniquely identifies the initial write without matching an
    // update whose `entryId` happens to equal the queried ID. Do not also filter on
    // `isLatestBaseState: false`: that mutable index is updated after a newer write
    // is inserted, so it can still be `true` during the update transition.
    const query = { recordId, entryId: recordId };
    const { messages } = await messageStore.query(tenant, [query]);

    if (messages.length === 0) {
      return undefined;
    }

    return messages[0] as RecordsWriteMessage;
  }
}
