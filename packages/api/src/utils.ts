import type { RecordModel } from './record-types.js';
import type { RecordsWriteMessage } from '@enbox/dwn-sdk-js';

import { Message } from '@enbox/dwn-sdk-js';
import { Convert, removeUndefinedProperties, universalTypeOf } from '@enbox/common';

/**
 * Converts various data types to a `Blob` object, automatically detecting the data type or using
 * the specified `dataFormat` to set the Blob's MIME type.
 *
 * This function supports plain text, JSON objects, binary data (Uint8Array, ArrayBuffer), and Blob/File
 * inputs and will attempt to automatically detect the type of the data if `dataFormat` is not
 * explicitly provided.
 *
 * @beta
 *
 * @example
 * ```ts
 * // Convert a JSON object to a Blob
 * const { dataBlob, dataFormat } = dataToBlob({ key: 'value' }, 'application/json');
 *
 * // Convert a plain text string to a Blob without specifying dataFormat
 * const { dataBlob: textBlob } = dataToBlob('Hello, world!');
 *
 * // Convert binary data to a Blob
 * const binaryData = new Uint8Array([0, 1, 2, 3]);
 * const { dataBlob: binaryBlob } = dataToBlob(binaryData);
 * ```
 *
 * @param data - The data to be converted into a `Blob`. This can be a string, an object, binary
 *               data (Uint8Array or ArrayBuffer), or a Blob/File.
 * @param dataFormat - An optional MIME type string that specifies the format of the data. Common
 *                     types include 'text/plain' for string data, 'application/json' for JSON
 *                     objects, and 'application/octet-stream' for binary data. If not provided, the
 *                     function will attempt to detect the format based on the data type or default
 *                     to 'application/octet-stream'.
 * @returns An object containing the `dataBlob`, a Blob representation of the input data, and
 *          `dataFormat`, the MIME type of the data as determined by the function or specified by the caller.
 * @throws An error if the data type is not supported or cannot be converted to a Blob.
 */
export function dataToBlob(data: any, dataFormat?: string): {
  /** A Blob representation of the input data. */
  dataBlob: Blob;
  /** The MIME type of the data. */
  dataFormat: string;
} {
  let dataBlob: Blob;

  // Track the detected MIME type separately from the Blob's type property because Bun's Blob
  // constructor appends `;charset=utf-8` to text-based types (e.g. `text/plain` becomes
  // `text/plain;charset=utf-8`). The DWN module authorization performs exact string matching
  // on `dataFormat`, so we must use the canonical MIME type without parameters.
  let detectedMimeType: string | undefined;

  // Already encoded Blob/File and byte values always win over format-based
  // conversion. This prevents an explicit JSON format from serializing their
  // container object instead of preserving their bytes.
  const detectedType = universalTypeOf(data);
  if (detectedType === 'Blob' || detectedType === 'File') {
    // Normalize foreign instances once so native consumers share this realm's Blob brand.
    dataBlob = data instanceof Blob ? data : new Blob([data], { type: data.type });
  } else if (detectedType === 'Uint8Array' || detectedType === 'ArrayBuffer') {
    detectedMimeType = 'application/octet-stream';
    dataBlob = new Blob([data], { type: detectedMimeType });
  } else if (dataFormat === 'text/plain' || detectedType === 'String') {
    detectedMimeType = 'text/plain';
    dataBlob = new Blob([data], { type: detectedMimeType });
  } else if (dataFormat === 'application/json' || detectedType === 'Object') {
    detectedMimeType = 'application/json';
    const dataBytes = Convert.object(data).toUint8Array();
    dataBlob = new Blob([dataBytes as BlobPart], { type: detectedMimeType });
  } else {
    throw new Error('data type not supported.');
  }

  dataFormat = dataFormat || detectedMimeType || dataBlob.type || 'application/octet-stream';

  return { dataBlob, dataFormat };
}

/** @internal Normalize an unknown thrown or rejected value into an `Error`, preserving `cause`. */
export function toError(cause: unknown, fallbackMessage = 'An unexpected error occurred.'): Error {
  if (cause instanceof Error) {
    return cause;
  }
  try {
    return new Error(String(cause), { cause });
  } catch {
    return new Error(fallbackMessage, { cause });
  }
}

/** @internal Returns a shallow copy of a `RecordsWriteMessage` without query-entry envelope fields. */
export function stripRecordsWriteExtras(message: RecordsWriteMessage): RecordsWriteMessage {
  const { encodedData: _encodedData, initialWrite: _initialWrite, ...rest } = message as RecordsWriteMessage & {
    encodedData?: unknown;
    initialWrite?: unknown;
  };
  return rest;
}

/** @internal Serializes a `Record` or `ReadOnlyRecord` into its JSON model shape. */
export function recordToJSON(
  record: RecordModel & { id: string },
  includeModuleRole: boolean,
): RecordModel {
  return {
    attestation   : record.attestation,
    author        : record.author,
    authorization : record.authorization,
    contextId     : record.contextId,
    dataCid       : record.dataCid,
    dataFormat    : record.dataFormat,
    dataSize      : record.dataSize,
    dateCreated   : record.dateCreated,
    datePublished : record.datePublished,
    encryption    : record.encryption,
    parentId      : record.parentId,
    module        : record.module,
    modulePath    : record.modulePath,
    ...(includeModuleRole ? { moduleRole: record.moduleRole } : {}),
    published     : record.published,
    recipient     : record.recipient,
    recordId      : record.id,
    schema        : record.schema,
    squash        : record.squash,
    tags          : record.tags,
    timestamp     : record.timestamp,
  };
}

/** @internal Formats a human-readable string representation shared by `Record` and `ReadOnlyRecord`. */
export function formatRecordString(
  label: string,
  record: Pick<
    RecordModel,
    'contextId' | 'module' | 'schema' | 'dataCid' | 'dataFormat' | 'dataSize' | 'dateCreated' | 'timestamp'
  > & {
    id: string;
    deleted?: boolean;
  },
): string {
  let str = `${label}: {\n`;
  str += `  ID: ${record.id}\n`;
  str += record.contextId ? `  Context ID: ${record.contextId}\n` : '';
  str += record.module ? `  Module: ${record.module}\n` : '';
  str += record.schema ? `  Schema: ${record.schema}\n` : '';

  if (record.deleted !== true) {
    str += `  Data CID: ${record.dataCid}\n`;
    str += `  Data Format: ${record.dataFormat}\n`;
    str += `  Data Size: ${record.dataSize}\n`;
  }

  if (record.deleted !== undefined) {
    str += `  Deleted: ${record.deleted}\n`;
  }
  str += `  Created: ${record.dateCreated}\n`;
  str += `  Timestamp: ${record.timestamp}\n`;
  str += '}';
  return str;
}

/** @internal Returns `true` when `incoming` is strictly newer than `current` per DWN ordering. */
export async function isNewerRecordsWrite(
  incoming: RecordsWriteMessage,
  current: RecordsWriteMessage,
): Promise<boolean> {
  if (incoming.descriptor.messageTimestamp !== current.descriptor.messageTimestamp) {
    return incoming.descriptor.messageTimestamp > current.descriptor.messageTimestamp;
  }
  if (incoming === current) {
    return false;
  }
  const normalize = (message: RecordsWriteMessage): RecordsWriteMessage => {
    const copy = structuredClone(stripRecordsWriteExtras(message));
    removeUndefinedProperties(copy);
    return copy;
  };
  return await Message.compareCid(normalize(incoming), normalize(current)) > 0;
}
