/// <reference types="@enbox/dwn-sdk-js" />

import type { RecordData } from './record-data.js';
import type { AnonymousDwnApi, VerifiedPublicAudienceContext } from '@enbox/agent';
import type { RecordsWriteMessage, RecordsWriteTags } from '@enbox/dwn-sdk-js';

import { getRecordAuthor } from '@enbox/agent';
import { isNewerRecordsWrite } from './utils.js';
import { Records } from '@enbox/dwn-sdk-js';
import { Convert, Stream } from '@enbox/common';
import { createRecordData, extractVerifiedReadData } from './record-data.js';

const publicAudienceContexts = new WeakMap<ReadOnlyRecord, () => VerifiedPublicAudienceContext>();

/**
 * Creates a {@link ReadOnlyRecord} bound to an open {@link PublicAudienceView}'s active context getter.
 * Package-internal — intentionally not re-exported from `@enbox/api`.
 */
export function createPublicAudienceRecord(
  options: ReadOnlyRecordOptions,
  getActiveContext: () => VerifiedPublicAudienceContext,
): ReadOnlyRecord {
  const record = new ReadOnlyRecord(options);
  publicAudienceContexts.set(record, getActiveContext);
  return record;
}

/**
 * Construction options for a {@link ReadOnlyRecord}.
 *
 * @beta
 */
export type ReadOnlyRecordOptions = {
  /** The raw `RecordsWriteMessage` returned from a query or read reply. */
  rawMessage: RecordsWriteMessage;
  /** The initial write message, if the record has been updated. */
  initialWrite?: RecordsWriteMessage;
  /** Encoded data (Base64URL string) if the data was small enough to be inlined in the query reply. */
  encodedData?: string;
  /** A readable data stream, present when the record comes from a `RecordsRead` reply. */
  data?: ReadableStream;
  /** The DID of the remote DWN this record was fetched from. Used for data re-fetch. */
  remoteOrigin: string;
  /** The {@link AnonymousDwnApi} instance used to re-fetch data when needed. */
  anonymousDwn: AnonymousDwnApi;
};

/**
 * An immutable, read-only view of a DWN record.
 *
 * `ReadOnlyRecord` is returned by {@link DwnReaderApi} methods and provides
 * access to the record's metadata and data without any mutation capabilities.
 * There are no `update()` or `delete()` methods — the compiler prevents accidental writes.
 *
 * Data access works identically to the full {@link Record} class:
 * - If the data was inlined (small payloads from query replies), it is
 *   available immediately.
 * - If the data was not inlined, `data.stream()` / `data.text()` / etc.
 *   automatically perform an anonymous `RecordsRead` to fetch it.
 *
 * @beta
 */
export class ReadOnlyRecord {
  // Private backing fields.
  private readonly _anonymousDwn: AnonymousDwnApi;
  private readonly _remoteOrigin: string;
  private _rawMessage: RecordsWriteMessage;
  private _author: string;
  private readonly _creator: string;
  private readonly _initialWrite?: RecordsWriteMessage;
  private readonly _encodedData?: Blob;
  private _readableStream?: ReadableStream;

  constructor(options: ReadOnlyRecordOptions) {
    const { rawMessage, initialWrite, encodedData, data, remoteOrigin, anonymousDwn } = options;

    this._anonymousDwn = anonymousDwn;
    this._remoteOrigin = remoteOrigin;
    const { encodedData: _encodedData, initialWrite: _initialWrite, ...cleanRawMessage } = rawMessage as RecordsWriteMessage & {
      encodedData?: unknown;
      initialWrite?: unknown;
    };
    this._rawMessage = cleanRawMessage;

    // Extract the author DID from the authorization signature. The author is
    // the DID that signed the most recent RecordsWrite message. For records
    // returned from anonymous queries, the authorization will be present (the
    // remote DWN always returns the full message), but we guard against
    // malformed messages gracefully.
    try {
      this._author = getRecordAuthor(rawMessage) ?? 'unknown';
    } catch {
      this._author = 'unknown';
    }
    try {
      this._creator = initialWrite ? (getRecordAuthor(initialWrite) ?? this._author) : this._author;
    } catch {
      this._creator = this._author;
    }
    this._initialWrite = initialWrite;

    if (encodedData) {
      this._encodedData = new Blob(
        [Convert.base64Url(encodedData).toUint8Array() as BlobPart],
        { type: this.dataFormat },
      );
    }

    if (data) {
      this._readableStream = data;
    }
  }

  // ---------------------------------------------------------------------------
  // Immutable record properties
  // ---------------------------------------------------------------------------

  /** Record's unique identifier. */
  get id(): string { return this._rawMessage.recordId; }

  /** Record's context ID. */
  get contextId(): string | undefined { return this._rawMessage.contextId; }

  /** Record's creation date. */
  get dateCreated(): string { return this._rawMessage.descriptor.dateCreated; }

  /** Record's parent ID. */
  get parentId(): string | undefined { return this._rawMessage.descriptor.parentId; }

  /** Record's module URI. */
  get module(): string | undefined { return this._rawMessage.descriptor.module; }

  /** Record's module path. */
  get modulePath(): string | undefined { return this._rawMessage.descriptor.modulePath; }

  /** Record's recipient. */
  get recipient(): string | undefined { return this._rawMessage.descriptor.recipient; }

  /** Record's schema. */
  get schema(): string | undefined { return this._rawMessage.descriptor.schema; }

  /** Whether the initial write carried the module squash directive. */
  get squash(): boolean {
    return (this._initialWrite?.descriptor ?? this._rawMessage.descriptor).squash === true;
  }

  // ---------------------------------------------------------------------------
  // Mutable descriptor properties
  // ---------------------------------------------------------------------------

  /** Record's data format / MIME type. */
  get dataFormat(): string { return this._rawMessage.descriptor.dataFormat; }

  /** Record's data CID. */
  get dataCid(): string { return this._rawMessage.descriptor.dataCid; }

  /** Record's data size in bytes. */
  get dataSize(): number { return this._rawMessage.descriptor.dataSize; }

  /** Record's published date. */
  get datePublished(): string | undefined { return this._rawMessage.descriptor.datePublished; }

  /** Whether the record is published. */
  get published(): boolean | undefined { return this._rawMessage.descriptor.published; }

  /** Tags associated with the record. */
  get tags(): RecordsWriteTags | undefined { return this._rawMessage.descriptor.tags; }

  // ---------------------------------------------------------------------------
  // State-dependent properties
  // ---------------------------------------------------------------------------

  /** DID that is the logical author of the record. */
  get author(): string { return this._author; }

  /** DID that originally created the record. */
  get creator(): string { return this._creator; }

  /** Record's message timestamp (time of most recent create/update). */
  get timestamp(): string { return this._rawMessage.descriptor.messageTimestamp; }

  /** Record's encryption metadata, if encrypted. */
  get encryption(): RecordsWriteMessage['encryption'] { return this._rawMessage.encryption; }

  /** Record's authorization. */
  get authorization(): RecordsWriteMessage['authorization'] { return this._rawMessage.authorization; }

  /** Record's attestation signatures. */
  get attestation(): RecordsWriteMessage['attestation'] { return this._rawMessage.attestation; }

  /** The initial write message, if the record has been updated. */
  get initialWrite(): RecordsWriteMessage | undefined { return this._initialWrite; }

  /** The DID of the remote DWN this record was fetched from. */
  get remoteOrigin(): string { return this._remoteOrigin; }

  // ---------------------------------------------------------------------------
  // Data access
  // ---------------------------------------------------------------------------

  /**
   * Returns the data of the current record.
   * If the data is not available in-memory, it is fetched from the remote DWN
   * using an anonymous `RecordsRead`.
   *
   * @returns A data accessor with `blob()`, `bytes()`, `json()`, `text()`, and `stream()` methods.
   *
   * @beta
   */
  get data(): RecordData {
    return createRecordData(async (): Promise<ReadableStream<Uint8Array>> => {
      if (this._encodedData) {
        return this.maybeDecryptData(Stream.fromBlob(this._encodedData) as ReadableStream<Uint8Array>);
      }
      if (this._readableStream) {
        const currentStream = this._readableStream as ReadableStream<Uint8Array>;
        this._readableStream = undefined;
        return this.maybeDecryptData(currentStream);
      }

      // Re-fetch the data from the remote DWN using an anonymous RecordsRead.
      const rawStream = await this.readRecordData();
      return this.maybeDecryptData(rawStream);
    }, this.dataFormat);
  }

  // ---------------------------------------------------------------------------
  // Serialization
  // ---------------------------------------------------------------------------

  /**
   * Returns a JSON representation of the record.
   * Called by `JSON.stringify(...)` automatically.
   */
  toJSON(): Record<string, unknown> {
    return {
      attestation   : this.attestation,
      author        : this.author,
      authorization : this.authorization,
      contextId     : this.contextId,
      dataCid       : this.dataCid,
      dataFormat    : this.dataFormat,
      dataSize      : this.dataSize,
      dateCreated   : this.dateCreated,
      datePublished : this.datePublished,
      encryption    : this.encryption,
      parentId      : this.parentId,
      module        : this.module,
      modulePath    : this.modulePath,
      published     : this.published,
      recipient     : this.recipient,
      recordId      : this.id,
      schema        : this.schema,
      squash        : this.squash,
      tags          : this.tags,
      timestamp     : this.timestamp,
    };
  }

  /**
   * Convenience string representation.
   */
  toString(): string {
    let str = 'ReadOnlyRecord: {\n';
    str += `  ID: ${this.id}\n`;
    str += this.contextId ? `  Context ID: ${this.contextId}\n` : '';
    str += this.module ? `  Module: ${this.module}\n` : '';
    str += this.schema ? `  Schema: ${this.schema}\n` : '';
    str += `  Data CID: ${this.dataCid}\n`;
    str += `  Data Format: ${this.dataFormat}\n`;
    str += `  Data Size: ${this.dataSize}\n`;
    str += `  Created: ${this.dateCreated}\n`;
    str += `  Timestamp: ${this.timestamp}\n`;
    str += '}';
    return str;
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  /** Decrypts a published or `$publicAudience`-bound encrypted record stream; plaintext passes through. */
  private async maybeDecryptData(stream: ReadableStream<Uint8Array>): Promise<ReadableStream<Uint8Array>> {
    if (this._rawMessage.encryption === undefined) {
      return stream;
    }
    const getContext = publicAudienceContexts.get(this);
    if (getContext !== undefined) {
      let audiencePrivateKeyBytes: Uint8Array;
      try {
        audiencePrivateKeyBytes = getContext().audiencePrivateKeyBytes;
      } catch (error) {
        void stream.cancel().catch((): void => {});
        throw error;
      }
      return Records.decryptWithPublicAudience(this._rawMessage, stream, audiencePrivateKeyBytes);
    }
    return Records.decryptPublic(this._rawMessage, stream);
  }

  /**
   * Fetches the record's data from the remote DWN using an anonymous `RecordsRead`.
   */
  private async readRecordData(): Promise<ReadableStream<Uint8Array>> {
    const publicAudienceContext = publicAudienceContexts.get(this)?.();
    try {
      const filter = publicAudienceContext === undefined
        ? { recordId: this.id, dataCid: this.dataCid }
        : {
          dataCid    : this.dataCid,
          module     : publicAudienceContext.module,
          modulePath : this.modulePath,
          parentId   : publicAudienceContext.rootRecordId,
          recordId   : this.id,
        };
      const reply = await this._anonymousDwn.recordsRead(
        publicAudienceContext?.tenantDid ?? this._remoteOrigin,
        { filter, ...(publicAudienceContext === undefined ? {} : { publicAudienceContext }) },
      );
      const { recordsWrite, data } = extractVerifiedReadData(reply, this.id, this.dataCid);

      if (await isNewerRecordsWrite(recordsWrite, this._rawMessage)) {
        this._rawMessage = recordsWrite;
        this._author = getRecordAuthor(recordsWrite) ?? this._author;
      }

      return data;
    } catch (error: unknown) {
      const message = (error instanceof Error) ? error.message : 'Unknown error';
      throw new Error(`ReadOnlyRecord: Error reading data for record '${this.id}': ${message}`, { cause: error });
    }
  }
}
