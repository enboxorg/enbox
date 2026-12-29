import type { Dialect } from '@enbox/dwn-sql-store';
import type { DwnServerConfig } from '../src/config.js';
import type { Persona } from '@enbox/dwn-sdk-js/testing';
import type { RegistrationManager } from '../src/registration/registration-manager.js';
import type { Dwn, GenericMessage, ReplicationApplyResult, UnionMessageReply } from '@enbox/dwn-sdk-js';
import type { JsonRpcId, JsonRpcRequest, JsonRpcResponse } from '@enbox/dwn-clients';

import { expect } from 'bun:test';
import { fileURLToPath } from 'url';
import fs from 'node:fs';
import { Kysely } from 'kysely';
import path from 'path';
import { WebSocket } from 'ws';
import { Cid, DataStream, Jws, Message, ModulesConfigure, RecordsWrite, Replication } from '@enbox/dwn-sdk-js';
import { createBunSqliteDatabase, SqliteDialect } from '@enbox/dwn-sql-store';
import { createHttpDwnRpcRequestBody, createJsonRpcRequest, HTTP_DWN_RPC_MEDIA_TYPE, JsonRpcErrorCodes, parseHttpDwnRpcRequestBody } from '@enbox/dwn-clients';

import { AdminStore } from '../src/admin/admin-store.js';
import { DwnServerErrorCode } from '../src/dwn-error.js';
import { getDialectFromUrl } from '../src/storage.js';
import { HttpApi } from '../src/http-api.js';
import { ProofOfWork } from '../src/registration/proof-of-work.js';
import { runServerMigrations } from '../src/server-migration-runner.js';

// __filename and __dirname are not defined in ES module scope
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

type CreateRecordsWriteOverrides =
  | ({
      dataCid?: string;
      dataSize?: number;
      dateCreated?: string;
      published?: boolean;
      recordId?: string;
      module?: string;
      modulePath?: string;
    } & { data?: never })
  | ({
      dataCid?: never;
      dataSize?: never;
      dateCreated?: string;
      published?: boolean;
      recordId?: string;
      module?: string;
      modulePath?: string;
    } & { data?: Uint8Array });

type GenerateRecordsWriteOutput = {
  recordsWrite: RecordsWrite;
  dataStream: ReadableStream<Uint8Array> | undefined;
};

export async function createRecordsWriteMessage(
  signer: Persona,
  overrides: CreateRecordsWriteOverrides = {},
): Promise<GenerateRecordsWriteOutput> {
  if (!overrides.dataCid && !overrides.data) {
    overrides.data = randomBytes(32);
  }

  const recordsWrite = await RecordsWrite.create({
    module     : 'http://test-module.xyz',
    modulePath : 'testRecord',
    ...overrides,
    dataFormat : 'application/json',
    signer     : signer.signer,
  });

  let dataStream: ReadableStream<Uint8Array> | undefined;
  if (overrides.data) {
    dataStream = DataStream.fromBytes(overrides.data);
  }

  return {
    recordsWrite,
    dataStream,
  };
}

export async function expectAppliedResultWithPosition(
  result: ReplicationApplyResult,
  tenant: string,
  message: GenericMessage,
): Promise<void> {
  expect(result.kind).toBe('Applied');
  if (result.kind !== 'Applied') {
    throw new Error(`expected Applied replication result, received ${result.kind}`);
  }

  expect(result.position).toBeDefined();
  expect(result.position!.streamId).toBe(await Replication.deriveStreamId(tenant));
  expect(result.position!.position).toBe('2');
  expect(result.position!.messageCid).toBe(await Message.getCid(message));
  expect(typeof result.position!.epoch).toBe('string');
  expect(result.position!.epoch.length).toBeGreaterThan(0);
}

export function randomBytes(length: number): Uint8Array {
  const randomBytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    randomBytes[i] = Math.floor(Math.random() * 256);
  }

  return randomBytes;
}

export async function getFileAsReadStream(
  filePath: string,
): Promise<{ stream: Blob; cid: string; size: number }> {
  const absoluteFilePath = `${__dirname}/${filePath}`;

  const fileBytes = fs.readFileSync(absoluteFilePath);
  const cid = await Cid.computeDagPbCidFromBytes(fileBytes);
  const size = fileBytes.byteLength;

  return {
    stream: new Blob([fileBytes]),
    cid,
    size,
  };
}

export function getDwnResponse(response: Response): UnionMessageReply {
  return JSON.parse(response.headers.get('dwn-response') as string) as UnionMessageReply;
}

/** Builds the `fetch` init for a framed DWN RPC POST, adding `duplex` for streaming bodies. */
export function dwnRpcRequestInit(jsonRpcRequest: JsonRpcRequest, data?: BodyInit): RequestInit & { duplex?: 'half' } {
  const body = createHttpDwnRpcRequestBody(jsonRpcRequest, data);
  return {
    method  : 'POST',
    headers : { 'content-type': HTTP_DWN_RPC_MEDIA_TYPE },
    body,
    ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
  };
}

export async function generateRecordsWriteJsonRpcRequest(persona: Persona): Promise<{
  jsonRpcRequest: JsonRpcRequest;
  dataBytes: Uint8Array;
}> {
  const { recordsWrite, dataStream } = await createRecordsWriteMessage(persona);
  const requestId = crypto.randomUUID();
  const jsonRpcRequest = createJsonRpcRequest(requestId, 'dwn.processMessage', {
    message : recordsWrite.toJSON(),
    target  : persona.did,
  });
  const dataBytes = await DataStream.toBytes(dataStream);
  return { jsonRpcRequest, dataBytes };
}

export async function sendHttpMessage(options: {
  url: string,
  target: string,
  message: GenericMessage,
  data?: any,
}): Promise<UnionMessageReply> {
  const { url, target, message, data } = options;
  // First RecordsWrite that creates the record.
  const requestId = crypto.randomUUID();
  const jsonRpcRequest = createJsonRpcRequest(requestId, 'dwn.processMessage', {
    target,
    message,
  });

  const resp = await fetch(url, dwnRpcRequestInit(jsonRpcRequest, data));
  let dwnRpcResponse: JsonRpcResponse;

  // check to see if response is in header first. if it is, that means the response is a ReadableStream
  let dataStream;
  const { headers } = resp;
  if (headers.has('dwn-response')) {
    const jsonRpcResponse = JSON.parse(headers.get('dwn-response')) as JsonRpcResponse;

    if (jsonRpcResponse == null) {
      throw new Error(`failed to parse json rpc response. dwn url: ${url}`);
    }

    dataStream = resp.body;
    dwnRpcResponse = jsonRpcResponse;
  } else {
    const responseBody = await resp.text();
    dwnRpcResponse = JSON.parse(responseBody);
  }

  if (dwnRpcResponse.error) {
    const { code, message } = dwnRpcResponse.error;
    throw new Error(`(${code}) - ${message}`);
  }

  const { reply } = dwnRpcResponse.result;
  if (dataStream) {
    reply['record']['data'] = dataStream;
  }

  return reply as UnionMessageReply;
}

/**
 * Polls until the predicate returns true, or rejects after `timeoutMs`.
 * Use this instead of fixed `setTimeout` delays when waiting for async events
 * (e.g. WebSocket subscription messages) to avoid timing-dependent flakiness.
 */
export async function waitUntil(predicate: () => boolean, timeoutMs = 2000, intervalMs = 10): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
    }
    await Bun.sleep(intervalMs);
  }
}

export async function sendWsMessage(
  address: string,
  message: any,
): Promise<Buffer> {
  return new Promise((resolve) => {
    const socket = new WebSocket(address);

    socket.onopen = (_event): void => {
      socket.onmessage = (event): void => {
        socket.terminate();
        return resolve(event.data as Buffer);
      };

      socket.send(message);
    };
  });
}

/**
 * Creates an in-memory SQLite dialect with server migrations already applied.
 *
 * For in-memory SQLite, every call to `createBunSqliteDatabase(':memory:')`
 * creates a NEW, independent database. To ensure migrations and store instances
 * share the same database, this helper shares a single underlying database
 * instance via `async () => sharedDb`.
 *
 * @returns A Dialect that can be passed directly to store `.create()` methods.
 */
export async function createMigratedInMemoryDialect(): Promise<Dialect> {
  const sharedDb = createBunSqliteDatabase(':memory:');
  const dialect = new SqliteDialect({ database: async (): Promise<typeof sharedDb> => sharedDb });

  const db = new Kysely<Record<string, unknown>>({ dialect });
  await runServerMigrations(db, dialect);

  return dialect;
}

/**
 * Creates a file-based SQLite dialect with server migrations already applied.
 *
 * Unlike in-memory SQLite, file-based SQLite naturally shares state across
 * connections to the same file, so a plain `getDialectFromUrl` works fine.
 *
 * @param sqliteUrl - A `sqlite://<dir>/<file>.db` URL string.
 * @returns A Dialect that can be passed directly to store `.create()` methods.
 */
export async function createMigratedFileDialect(sqliteUrl: string): Promise<Dialect> {
  const dialect = getDialectFromUrl(new URL(sqliteUrl));
  const db = new Kysely<Record<string, unknown>>({ dialect });
  await runServerMigrations(db, dialect);

  return dialect;
}

/**
 * Finds a response nonce that satisfies the proof-of-work difficulty requirement
 * for the given challenge nonce and request data.
 */
export function findQualifiedResponseNonce(input: {
  maximumAllowedHashValue: string;
  challengeNonce: string;
  requestData: string;
}): string {
  const { maximumAllowedHashValue, challengeNonce, requestData } = input;
  const maximumAllowedHashValueAsBigInt = BigInt(`0x${maximumAllowedHashValue}`);

  let randomNonce: string;
  let qualifiedSolutionNonceFound: boolean;
  do {
    randomNonce = ProofOfWork.generateNonce();
    const computedHash = ProofOfWork.computeHash({
      challengeNonce,
      responseNonce: randomNonce,
      requestData,
    });
    const computedHashAsBigInt = BigInt(`0x${computedHash}`);

    qualifiedSolutionNonceFound = computedHashAsBigInt <= maximumAllowedHashValueAsBigInt;
  } while (!qualifiedSolutionNonceFound);

  return randomNonce;
}

/**
 * Installs the default test module (`http://test-module.xyz`) for the given persona
 * by sending a ModulesConfigure message via HTTP.
 */
export async function installDefaultTestModuleViaHttp(endpoint: string, persona: Persona): Promise<void> {
  const modulesConfigure = await ModulesConfigure.create({
    definition: {
      module    : 'http://test-module.xyz',
      published : false,
      types     : { testRecord: {} },
      structure : { testRecord: {} },
    },
    signer: Jws.createSigner(persona),
  });

  const requestId = crypto.randomUUID();
  const jsonRpcRequest = createJsonRpcRequest(requestId, 'dwn.processMessage', {
    message : modulesConfigure.toJSON(),
    target  : persona.did,
  });

  const response = await fetch(endpoint, dwnRpcRequestInit(jsonRpcRequest));
  const responseBody = await response.json() as JsonRpcResponse;
  const { code, detail } = responseBody.result.reply.status;
  if (code !== 202 && code !== 409) {
    throw new Error(`Failed to install default test module via HTTP: ${code} ${detail}`);
  }
}

/**
 * Runs both message-quota and storage-quota scenarios against an `HttpApi`
 * backed by `AdminStore`, verifying that string and numeric (including `0`)
 * JSON-RPC request IDs are echoed verbatim on quota errors.
 */
export async function assertQuotaErrorRequestIdEcho(params: {
  baseConfig: DwnServerConfig;
  dialect: Dialect;
  dwn: Dwn;
  idPrefix: string;
  registrationManager?: RegistrationManager;
  sendBatch: (quotaApi: HttpApi, requestIds: JsonRpcId[]) => Promise<JsonRpcResponse[]>;
}): Promise<void> {
  const adminStore = AdminStore.createFromDialect(params.dialect, 0);
  const cases: Array<{
    expectedCode: DwnServerErrorCode;
    quotas: { quotaMaxMessages: number; quotaMaxStorageBytes: number };
    requestIds: JsonRpcId[];
  }> = [
    // Message quota exceeded (tenant already has the default test module configured = 1 message).
    {
      expectedCode : DwnServerErrorCode.TenantMessageQuotaExceeded,
      quotas       : { quotaMaxMessages: 1, quotaMaxStorageBytes: 0 },
      requestIds   : [`${params.idPrefix}-msg-quota-id`, 42],
    },
    // Storage quota exceeded (payload is 32 bytes, limit is 16 bytes).
    {
      expectedCode : DwnServerErrorCode.TenantStorageQuotaExceeded,
      quotas       : { quotaMaxMessages: 0, quotaMaxStorageBytes: 16 },
      requestIds   : [`${params.idPrefix}-storage-quota-id`, 0],
    },
  ];

  try {
    for (const { expectedCode, quotas, requestIds } of cases) {
      const quotaApi = await HttpApi.create(
        { ...params.baseConfig, ...quotas },
        params.dwn,
        params.registrationManager,
        undefined,
        undefined,
        { adminStore, ttlCacheDialect: params.dialect },
      );
      await quotaApi.start(0);
      try {
        const responses = await params.sendBatch(quotaApi, requestIds);
        expect(responses).toHaveLength(requestIds.length);
        for (const [index, requestId] of requestIds.entries()) {
          const response = responses[index];
          expect(response.id).toBe(requestId);
          expect(response.error).toBeDefined();
          expect(response.error?.code).toBe(JsonRpcErrorCodes.InvalidRequest);
          expect(response.error?.data).toEqual({ code: expectedCode });
        }
      } finally {
        await quotaApi.close();
      }
    }
  } finally {
    await adminStore.close();
  }
}

/**
 * Parses the outbound framed JSON-RPC request from a stubbed `fetch` call.
 * When `init.body` is a one-shot `ReadableStream`, tees it first so later test
 * assertions inspecting `fetchStub.firstCall.args[1].body` still see an
 * unconsumed stream.
 */
export async function readOutboundDwnRpcRequest(init?: RequestInit): Promise<JsonRpcRequest> {
  let stream: ReadableStream<Uint8Array>;
  if (init?.body instanceof ReadableStream) {
    const [peek, untouched] = (init.body as ReadableStream<Uint8Array>).tee();
    init.body = untouched;
    stream = peek;
  } else {
    stream = new Response(init?.body).body!;
  }

  const parsed = await parseHttpDwnRpcRequestBody(stream);
  void parsed.dataStream?.cancel().catch((): void => {});
  return parsed.jsonRpcRequest;
}

/**
 * Creates a zero-prefetch (`highWaterMark: 0`) `ReadableStream` over the given
 * chunks, tracking pull count and cancellation for stream-capping tests.
 */
export function createSpyByteStream(chunks: Uint8Array[]): {
  stream: ReadableStream<Uint8Array>;
  getPulls: () => number;
  isCancelled: () => boolean;
} {
  let pulls = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller): void {
      const chunk = chunks[pulls++];
      if (chunk === undefined) {
        controller.close();
        return;
      }
      controller.enqueue(chunk);
    },
    cancel(): void {
      cancelled = true;
    },
  }, { highWaterMark: 0 });
  return {
    stream,
    getPulls    : (): number => pulls,
    isCancelled : (): boolean => cancelled,
  };
}

/**
 * Builds an HTTP 200 JSON-RPC 2.0 response carrying a DWN reply status code
 * that echoes the outbound request's `id`.
 */
export async function echoDwnJsonRpcReply(
  init?: RequestInit,
  code = 202,
  detail = 'Accepted',
): Promise<Response> {
  const { id } = await readOutboundDwnRpcRequest(init);
  return Response.json({
    jsonrpc : '2.0',
    id,
    result  : { reply: { status: { code, detail } } },
  });
}
