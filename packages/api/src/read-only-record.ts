/// <reference types="@enbox/dwn-sdk-js" />

import type { RecordData } from './record-data.js';
import type { AnonymousDwnApi, VerifiedPublicAudienceContext } from '@enbox/agent';
import type { RecordsWriteDescriptor, RecordsWriteMessage, RecordsWriteTags } from '@enbox/dwn-sdk-js';

import { createRecordData } from './record-data.js';
import { isNewerRecordsWrite } from './utils.js';
import { Convert, Stream } from '@enbox/common';
import { decryptPublicAudienceRecordData, decryptPublicRecordData, getRecordAuthor } from '@enbox/agent';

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
  /**
   * Optional accessor returning the active verified public-audience context for
   * `$publicAudience` member records. When provided, lazy data re-fetches use
   * scoped `publicAudience: true` `RecordsRead` and decryption uses
   * `decryptPublicAudienceRecordData` with the view's live key.
   */
  publicAudienceAccessor?: () => VerifiedPublicAudienceContext;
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
  private readonly _publicAudienceAccessor?: () => VerifiedPublicAudienceContext;
  private readonly _remoteOrigin: string;
  private _rawMessage: RecordsWriteMessage;
  private _author: string;
  private readonly _creator: string;
  private _descriptor: RecordsWriteDescriptor;
  private readonly _recordId: string;
  private readonly _contextId?: string;
  private readonly _initialWrite?: RecordsWriteMessage;
  private readonly _encodedData?: Blob;
  private _readableStream?: ReadableStream;
  private _authorization: RecordsWriteMessage['authorization'];
  private _attestation?: RecordsWriteMessage['attestation'];
  private _encryption?: RecordsWriteMessage['encryption'];

  constructor(options: ReadOnlyRecordOptions) {
    const {
      rawMessage,
      initialWrite,
      encodedData,
      data,
      remoteOrigin,
      anonymousDwn,
      publicAudienceAccessor,
    } = options;

    this._anonymousDwn = anonymousDwn;
    this._publicAudienceAccessor = publicAudienceAccessor;
    this._remoteOrigin = remoteOrigin;
    this._rawMessage = rawMessage;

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
    this._descriptor = rawMessage.descriptor;
    this._recordId = rawMessage.recordId;
    this._contextId = rawMessage.contextId;
    this._initialWrite = initialWrite;
    this._authorization = rawMessage.authorization;
    this._attestation = rawMessage.attestation;
    this._encryption = rawMessage.encryption;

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
  get id(): string { return this._recordId; }

  /** Record's context ID. */
  get contextId(): string | undefined { return this._contextId; }

  /** Record's creation date. */
  get dateCreated(): string { return this._descriptor.dateCreated; }

  /** Record's parent ID. */
  get parentId(): string | undefined { return this._descriptor.parentId; }

  /** Record's module URI. */
  get module(): string | undefined { return this._descriptor.module; }

  /** Record's module path. */
  get modulePath(): string | undefined { return this._descriptor.modulePath; }

  /** Record's recipient. */
  get recipient(): string | undefined { return this._descriptor.recipient; }

  /** Record's schema. */
  get schema(): string | undefined { return this._descriptor.schema; }

  /** Whether the initial write carried the module squash directive. */
  get squash(): boolean {
    return (this._initialWrite?.descriptor ?? this._descriptor).squash === true;
  }

  // ---------------------------------------------------------------------------
  // Mutable descriptor properties
  // ---------------------------------------------------------------------------

  /** Record's data format / MIME type. */
  get dataFormat(): string { return this._descriptor.dataFormat; }

  /** Record's data CID. */
  get dataCid(): string { return this._descriptor.dataCid; }

  /** Record's data size in bytes. */
  get dataSize(): number { return this._descriptor.dataSize; }

  /** Record's published date. */
  get datePublished(): string | undefined { return this._descriptor.datePublished; }

  /** Whether the record is published. */
  get published(): boolean | undefined { return this._descriptor.published; }

  /** Tags associated with the record. */
  get tags(): RecordsWriteTags | undefined { return this._descriptor.tags; }

  // ---------------------------------------------------------------------------
  // State-dependent properties
  // ---------------------------------------------------------------------------

  /** DID that is the logical author of the record. */
  get author(): string { return this._author; }

  /** DID that originally created the record. */
  get creator(): string { return this._creator; }

  /** Record's message timestamp (time of most recent create/update). */
  get timestamp(): string { return this._descriptor.messageTimestamp; }

  /** Record's encryption metadata, if encrypted. */
  get encryption(): RecordsWriteMessage['encryption'] { return this._encryption; }

  /** Record's authorization. */
  get authorization(): RecordsWriteMessage['authorization'] { return this._authorization; }

  /** Record's attestation signatures. */
  get attestation(): RecordsWriteMessage['attestation'] { return this._attestation; }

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

  /**
   * Decrypts a published encrypted record stream using `encryption.disclosedCek`,
   * or a `$publicAudience` member stream using the bound view's verified audience key;
   * plaintext records pass through unchanged.
   */
  private async maybeDecryptData(stream: ReadableStream<Uint8Array>): Promise<ReadableStream<Uint8Array>> {
    if (this._publicAudienceAccessor !== undefined) {
      let context: VerifiedPublicAudienceContext;
      try {
        context = this._publicAudienceAccessor();
      } catch (error) {
        void stream.cancel().catch((): void => {});
        throw error;
      }
      return decryptPublicAudienceRecordData(this._rawMessage, stream, context.audiencePrivateKeyBytes);
    }
    if (this._rawMessage.encryption === undefined) {
      return stream;
    }
    return decryptPublicRecordData(this._rawMessage, stream);
  }

  /**
   * Fetches the record's data from the remote DWN using an anonymous `RecordsRead`.
   */
  private async readRecordData(): Promise<ReadableStream<Uint8Array>> {
    try {
      const publicAudienceContext = this._publicAudienceAccessor?.();
      const reply = publicAudienceContext === undefined
        ? await this._anonymousDwn.recordsRead(this._remoteOrigin, {
          filter: { recordId: this._recordId, dataCid: this.dataCid },
        })
        : await this._anonymousDwn.recordsRead(this._remoteOrigin, {
          filter: {
            dataCid    : this.dataCid,
            module     : publicAudienceContext.module,
            modulePath : this._descriptor.modulePath,
            parentId   : publicAudienceContext.rootRecordId,
            recordId   : this._recordId,
          },
          publicAudience: true,
          publicAudienceContext,
        });

      if (reply.status.code !== 200 || !reply.entry?.recordsWrite || !reply.entry.data) {
        throw new Error(`${reply.status.code}: ${reply.status.detail}`);
      }

      const { recordsWrite, data } = reply.entry;
      if (recordsWrite.recordId !== this._recordId) {
        void data.cancel().catch((): void => {});
        throw new Error(
          `the DWN returned record '${recordsWrite.recordId}' while reading '${this._recordId}'`
        );
      }
      if (recordsWrite.descriptor.dataCid !== this.dataCid) {
        void data.cancel().catch((): void => {});
        throw new Error(
          `the DWN returned data CID '${recordsWrite.descriptor.dataCid}' for source CID '${this.dataCid}'`
        );
      }

      if (await isNewerRecordsWrite(recordsWrite, this._rawMessage)) {
        this._rawMessage = recordsWrite;
        this._descriptor = recordsWrite.descriptor;
        this._encryption = recordsWrite.encryption;
        this._authorization = recordsWrite.authorization;
        this._attestation = recordsWrite.attestation;
        this._author = getRecordAuthor(recordsWrite) ?? this._author;
      }

      return data as ReadableStream<Uint8Array>;
    } catch (error: unknown) {
      const message = (error instanceof Error) ? error.message : 'Unknown error';
      throw new Error(`ReadOnlyRecord: Error reading data for record '${this._recordId}': ${message}`, { cause: error });
    }
  }
}
