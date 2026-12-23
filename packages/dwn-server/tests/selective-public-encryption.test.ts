import type { Dialect } from '@enbox/dwn-sql-store';
import type { JsonRpcResponse } from '@enbox/dwn-clients';
import type {
  Dwn,
  MessageEvent,
  ModuleDefinition,
  Persona,
  PublicKeyJwk,
  RecordsQueryReply,
  RecordsReadReply,
  RecordsWriteMessage,
} from '@enbox/dwn-sdk-js';

import { Convert } from '@enbox/common';
import sinon from 'sinon';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  ContentEncryptionAlgorithm,
  DataStream,
  DwnErrorCode,
  Encoder,
  Encryption,
  KeyAgreementAlgorithm,
  KeyDerivationScheme,
  Modules,
  ModulesConfigure,
  Records,
  RecordsQuery,
  RecordsRead,
  RecordsSubscribe,
  RecordsWrite,
  TestDataGenerator,
  Time,
} from '@enbox/dwn-sdk-js';
import {
  createJsonRpcRequest,
  createJsonRpcSubscriptionRequest,
  JsonRpcSocket,
} from '@enbox/dwn-clients';

import { config } from '../src/config.js';
import { getTestDwn } from './test-dwn.js';
import { HttpApi } from '../src/http-api.js';
import { WsApi } from '../src/ws-api.js';
import { dwnRpcRequestInit, waitUntil } from './utils.js';

const MODULE_URI = 'https://example.com/modules/selective-publish-http';
const BASE64URL_MODULE_URI = Convert.string(MODULE_URI).toBase64Url();
const NODE_DEFAULT_MAX_HEADER_BYTES = 16_384;

function publishableModuleDefinition(): ModuleDefinition {
  return {
    module    : MODULE_URI,
    published : true,
    types     : {
      page: {
        dataFormats        : ['text/markdown', 'text/plain', 'application/octet-stream'],
        encryptionRequired : true,
      },
    },
    structure: {
      page: {
        $publishable: true,
      },
    },
  };
}

describe('selective public encryption (disclosedCek)', () => {
  let dwn: Dwn;
  let dialect: Dialect;
  let httpApi: HttpApi;
  let wsApi: WsApi;
  let httpUrl: string;
  let wsUrl: string;
  let alice: Persona;
  let pagePublicKey: PublicKeyJwk;

  async function postDwnRpc(
    target: string,
    message: Record<string, unknown>,
    data?: BodyInit,
  ): Promise<Response> {
    const request = createJsonRpcRequest(crypto.randomUUID(), 'dwn.processMessage', {
      message,
      target,
    });
    return fetch(httpUrl, dwnRpcRequestInit(request, data));
  }

  async function createEncryptedPageWrite(options: {
    plaintext: Uint8Array;
    dataFormat: string;
    published?: boolean;
  }): Promise<{
    cek: Uint8Array;
    ciphertext: Uint8Array;
    disclosedCek: string;
    recordsWrite: RecordsWrite;
  }> {
    const cek = TestDataGenerator.randomBytes(32);
    const iv = TestDataGenerator.randomBytes(16);
    const ciphertext = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, cek, iv, options.plaintext);
    const keyId = await Encryption.getKeyId(pagePublicKey);
    const encryption = await Encryption.buildEncryptionProperty({
      algorithm            : ContentEncryptionAlgorithm.A256CTR,
      initializationVector : iv,
      key                  : cek,
      keyEncryptionInputs  : [{
        algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
        derivationScheme : KeyDerivationScheme.ModulePath,
        keyId,
        publicKey        : pagePublicKey,
      }],
    });
    const disclosedCek = Encoder.bytesToBase64Url(cek);
    if (options.published === true) {
      encryption.disclosedCek = disclosedCek;
    }

    const recordsWrite = await RecordsWrite.create({
      data       : ciphertext,
      dataFormat : options.dataFormat,
      encryption,
      module     : MODULE_URI,
      modulePath : 'page',
      published  : options.published,
      signer     : alice.signer,
    });

    return { cek, ciphertext, disclosedCek, recordsWrite };
  }

  async function writeEncryptedPage(options: {
    plaintext: Uint8Array;
    dataFormat: string;
    published?: boolean;
  }): Promise<{
    cek: Uint8Array;
    ciphertext: Uint8Array;
    disclosedCek: string;
    recordsWrite: RecordsWrite;
  }> {
    const created = await createEncryptedPageWrite(options);
    const response = await postDwnRpc(
      alice.did,
      created.recordsWrite.toJSON(),
      new Blob([created.ciphertext]),
    );
    expect(response.status).toBe(200);
    const body = await response.json() as JsonRpcResponse;
    expect(body.error).toBeUndefined();
    expect(body.result.reply.status.code).toBe(202);
    return created;
  }

  beforeEach(async () => {
    sinon.restore();
    ({ dwn, dialect } = await getTestDwn({ withEvents: true }));
    httpApi = await HttpApi.create(config, dwn, undefined, undefined, undefined, { ttlCacheDialect: dialect });
    await httpApi.start(0);
    const port = httpApi.server.port;
    httpUrl = `http://127.0.0.1:${port}`;
    wsUrl = `ws://127.0.0.1:${port}`;
    wsApi = new WsApi(httpApi, dwn);
    wsApi.start();

    alice = await TestDataGenerator.generateDidKeyPersona();
    const definition = await Modules.deriveAndInjectPublicEncryptionKeys(
      publishableModuleDefinition(),
      TestDataGenerator.createModulePathKeyDeriver(alice.keyId, alice.encryptionKeyPair.privateJwk),
    );
    pagePublicKey = definition.structure.page.$keyAgreement!.publicKeyJwk;

    const moduleConfigure = await ModulesConfigure.create({
      definition,
      signer: alice.signer,
    });
    const configResponse = await postDwnRpc(alice.did, moduleConfigure.toJSON());
    expect(configResponse.status).toBe(200);
    const configBody = await configResponse.json() as JsonRpcResponse;
    expect(configBody.result.reply.status.code).toBe(202);
  });

  afterEach(async () => {
    sinon.restore();
    await wsApi.close();
    await httpApi.close();
    await dwn.close();
  });

  it('streams decrypted plaintext on GET /:did/records/:id and GET /:did/read/records/:id with no-store and exact headers', async () => {
    // Exceed the 64 KiB AES-CTR stream slice to verify multi-chunk streaming decryption.
    const plaintext = new Uint8Array(131_195);
    for (let i = 0; i < plaintext.byteLength; i++) {
      plaintext[i] = (i * 31 + 7) & 0xff;
    }

    const { ciphertext, recordsWrite } = await writeEncryptedPage({
      plaintext,
      dataFormat : 'application/octet-stream',
      published  : true,
    });
    const recordId = recordsWrite.message.recordId;

    for (const path of [`/${alice.did}/records/${recordId}`, `/${alice.did}/read/records/${recordId}`]) {
      // Verify the Response produced by HttpApi carries exact Content-Length before
      // Bun's HTTP/1.1 serializer switches multi-chunk ReadableStreams to chunked framing.
      const directResponse = await httpApi.server.fetch(new Request(`${httpUrl}${path}`));
      expect(directResponse.status).toBe(200);
      expect(directResponse.headers.get('content-type')).toBe('application/octet-stream');
      expect(directResponse.headers.get('content-length')).toBe(String(plaintext.byteLength));
      expect(directResponse.headers.get('cache-control')).toBe('no-store');
      expect(directResponse.headers.get('dwn-response')).toBeNull();
      expect(new Uint8Array(await directResponse.arrayBuffer())).toEqual(plaintext);

      // Verify full TCP HTTP round-trip returns decrypted plaintext with no-store.
      const response = await fetch(`${httpUrl}${path}`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('application/octet-stream');
      const wireContentLength = response.headers.get('content-length');
      if (wireContentLength !== null) {
        expect(wireContentLength).toBe(String(plaintext.byteLength));
      }
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('dwn-response')).toBeNull();

      const body = new Uint8Array(await response.arrayBuffer());
      expect(body).toEqual(plaintext);
      expect(body).not.toEqual(ciphertext);
    }
  });

  it('serves the latest published encrypted record as decrypted plaintext on GET /:did/read/modules/:module/*', async () => {
    await writeEncryptedPage({
      plaintext  : Encoder.stringToBytes('# First public draft'),
      dataFormat : 'text/markdown',
      published  : true,
    });
    await Time.minimalSleep();

    const latestPlaintext = '# Latest published encrypted note';
    const expectedLength = String(Encoder.stringToBytes(latestPlaintext).byteLength);
    await writeEncryptedPage({
      plaintext  : Encoder.stringToBytes(latestPlaintext),
      dataFormat : 'text/markdown',
      published  : true,
    });

    const moduleRecordUrl = `${httpUrl}/${alice.did}/read/modules/${BASE64URL_MODULE_URI}/page`;
    const directResponse = await httpApi.server.fetch(new Request(moduleRecordUrl));
    expect(directResponse.status).toBe(200);
    expect(directResponse.headers.get('content-type')).toBe('text/markdown');
    expect(directResponse.headers.get('content-length')).toBe(expectedLength);
    expect(directResponse.headers.get('cache-control')).toBe('no-store');
    expect(directResponse.headers.get('dwn-response')).toBeNull();
    expect(await directResponse.text()).toBe(latestPlaintext);

    const response = await fetch(moduleRecordUrl);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/markdown');
    const wireContentLength = response.headers.get('content-length');
    if (wireContentLength !== null) {
      expect(wireContentLength).toBe(expectedLength);
    }
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('dwn-response')).toBeNull();
    expect(await response.text()).toBe(latestPlaintext);
  });

  it('handles zero-byte published encrypted payloads cleanly', async () => {
    const { recordsWrite } = await writeEncryptedPage({
      plaintext  : new Uint8Array(0),
      dataFormat : 'text/plain',
      published  : true,
    });

    const response = await fetch(`${httpUrl}/${alice.did}/records/${recordsWrite.message.recordId}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/plain');
    expect(response.headers.get('content-length')).toBe('0');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('dwn-response')).toBeNull();
    expect(new Uint8Array(await response.arrayBuffer()).byteLength).toBe(0);
  });

  it('returns 404 immediately after withdrawing a published encrypted record', async () => {
    const plaintext = 'Selective publish lifecycle payload';
    const { disclosedCek, recordsWrite: privateWrite } = await writeEncryptedPage({
      plaintext  : Encoder.stringToBytes(plaintext),
      dataFormat : 'text/plain',
      published  : false,
    });
    const recordId = privateWrite.message.recordId;

    // Private before publishing.
    expect((await fetch(`${httpUrl}/${alice.did}/records/${recordId}`)).status).toBe(404);

    // Metadata-only publish update attaches disclosedCek without re-uploading ciphertext.
    await Time.minimalSleep();
    const publishedWrite = await RecordsWrite.createFrom({
      recordsWriteMessage : privateWrite.message,
      published           : true,
      encryption          : {
        ...privateWrite.message.encryption!,
        disclosedCek,
      },
      signer: alice.signer,
    });
    const publishResponse = await postDwnRpc(alice.did, publishedWrite.toJSON());
    expect((await publishResponse.json() as JsonRpcResponse).result.reply.status.code).toBe(202);

    const getPublished = await fetch(`${httpUrl}/${alice.did}/records/${recordId}`);
    expect(getPublished.status).toBe(200);
    expect(getPublished.headers.get('cache-control')).toBe('no-store');
    expect(await getPublished.text()).toBe(plaintext);

    // Metadata-only withdrawal strips disclosedCek.
    await Time.minimalSleep();
    const withdrawnWrite = await RecordsWrite.createFrom({
      recordsWriteMessage : publishedWrite.message,
      published           : false,
      signer              : alice.signer,
    });
    expect(withdrawnWrite.message.encryption?.disclosedCek).toBeUndefined();
    const withdrawResponse = await postDwnRpc(alice.did, withdrawnWrite.toJSON());
    expect((await withdrawResponse.json() as JsonRpcResponse).result.reply.status.code).toBe(202);

    expect((await fetch(`${httpUrl}/${alice.did}/records/${recordId}`)).status).toBe(404);
    expect((await fetch(`${httpUrl}/${alice.did}/read/records/${recordId}`)).status).toBe(404);
    expect((await fetch(`${httpUrl}/${alice.did}/read/modules/${BASE64URL_MODULE_URI}/page`)).status).toBe(404);
  });

  it('returns 404 and cancels the upstream stream when disclosedCek is missing or malformed', async () => {
    const plaintext = Encoder.stringToBytes('must never leak as ciphertext');
    const { ciphertext, recordsWrite } = await createEncryptedPageWrite({
      plaintext,
      dataFormat : 'text/plain',
      published  : true,
    });

    const missingDisclosedCekMessage: RecordsWriteMessage = structuredClone(recordsWrite.message);
    delete missingDisclosedCekMessage.encryption!.disclosedCek;

    const malformedDisclosedCekMessage: RecordsWriteMessage = structuredClone(recordsWrite.message);
    malformedDisclosedCekMessage.encryption!.disclosedCek = 'not-a-valid-32-byte-cek';

    for (const forgedMessage of [missingDisclosedCekMessage, malformedDisclosedCekMessage]) {
      let cancelled = false;
      const trackedStream = new ReadableStream<Uint8Array>({
        start(controller): void {
          controller.enqueue(ciphertext);
          controller.close();
        },
        cancel(): void {
          cancelled = true;
        },
      });

      const stub = sinon.stub(dwn, 'processMessage').resolves({
        status : { code: 200, detail: 'OK' },
        entry  : {
          recordsWrite : forgedMessage,
          data         : trackedStream,
        },
      } as RecordsReadReply);

      try {
        const response = await fetch(`${httpUrl}/${alice.did}/records/${recordsWrite.message.recordId}`);
        expect(response.status).toBe(404);
        expect(new Uint8Array(await response.arrayBuffer()).byteLength).toBe(0);
        expect(cancelled).toBe(true);
      } finally {
        stub.restore();
      }
    }
  });

  it('aborts the HTTP response stream when upstream ciphertext is truncated', async () => {
    const plaintext = TestDataGenerator.randomBytes(16_384);
    const { ciphertext, recordsWrite } = await createEncryptedPageWrite({
      plaintext,
      dataFormat : 'application/octet-stream',
      published  : true,
    });

    const truncatedStream = new ReadableStream<Uint8Array>({
      start(controller): void {
        controller.enqueue(ciphertext.subarray(0, 4_096));
        controller.close();
      },
    });

    sinon.stub(dwn, 'processMessage').resolves({
      status : { code: 200, detail: 'OK' },
      entry  : {
        recordsWrite : recordsWrite.message,
        data         : truncatedStream,
      },
    } as RecordsReadReply);

    const response = await httpApi.server.fetch(
      new Request(`${httpUrl}/${alice.did}/records/${recordsWrite.message.recordId}`),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe(String(plaintext.byteLength));
    await expect(response.arrayBuffer()).rejects.toThrow(DwnErrorCode.RecordsWriteDataSizeMismatch);
  });

  it('propagates HTTP client cancellation to the upstream ciphertext stream', async () => {
    const plaintext = TestDataGenerator.randomBytes(256 * 1024);
    const { ciphertext, recordsWrite } = await createEncryptedPageWrite({
      plaintext,
      dataFormat : 'application/octet-stream',
      published  : true,
    });

    let chunksSent = 0;
    let upstreamCancelled = false;
    const chunkSize = 16_384;
    const slowStream = new ReadableStream<Uint8Array>({
      async pull(controller): Promise<void> {
        const start = chunksSent * chunkSize;
        if (chunksSent === 0) {
          chunksSent += 1;
          controller.enqueue(ciphertext.subarray(start, start + chunkSize));
          return;
        }
        // Hold subsequent chunks until client cancels the response stream.
        await new Promise<void>(() => {});
      },
      cancel(): void {
        upstreamCancelled = true;
      },
    });

    sinon.stub(dwn, 'processMessage').resolves({
      status : { code: 200, detail: 'OK' },
      entry  : {
        recordsWrite : recordsWrite.message,
        data         : slowStream,
      },
    } as RecordsReadReply);

    const abortController = new AbortController();
    const response = await fetch(`${httpUrl}/${alice.did}/records/${recordsWrite.message.recordId}`, {
      signal: abortController.signal,
    });
    expect(response.status).toBe(200);

    const reader = response.body!.getReader();
    const firstRead = await reader.read();
    expect(firstRead.done).toBe(false);
    expect(firstRead.value!.byteLength).toBeGreaterThan(0);

    abortController.abort();
    await reader.cancel().catch((): void => {});
    await waitUntil(() => upstreamCancelled, 2_000);
    expect(upstreamCancelled).toBe(true);
  });

  it('preserves JSON-RPC POST and WebSocket parity (raw ciphertext + disclosedCek, dwn-response under 16 KiB)', async () => {
    const plaintext = Encoder.stringToBytes('Verifying JSON-RPC and WebSocket consumer payload');
    const { ciphertext, disclosedCek, recordsWrite } = await writeEncryptedPage({
      plaintext,
      dataFormat : 'text/plain',
      published  : true,
    });
    const recordId = recordsWrite.message.recordId;

    // 1. JSON-RPC POST / anonymous RecordsRead returns raw ciphertext + dwn-response carrying disclosedCek.
    const anonymousRead = await RecordsRead.create({ filter: { recordId } });
    const rpcReadResponse = await postDwnRpc(alice.did, anonymousRead.toJSON());
    expect(rpcReadResponse.status).toBe(200);

    const dwnResponseHeader = rpcReadResponse.headers.get('dwn-response');
    expect(dwnResponseHeader).not.toBeNull();
    expect(Encoder.stringToBytes(dwnResponseHeader!).byteLength).toBeLessThan(NODE_DEFAULT_MAX_HEADER_BYTES);

    const rpcReadJson = JSON.parse(dwnResponseHeader!) as JsonRpcResponse;
    const readReply = rpcReadJson.result.reply as RecordsReadReply;
    expect(readReply.status.code).toBe(200);
    expect(readReply.entry?.recordsWrite?.encryption?.disclosedCek).toBe(disclosedCek);

    const rawCiphertextBody = new Uint8Array(await rpcReadResponse.arrayBuffer());
    expect(rawCiphertextBody).toEqual(ciphertext);
    expect(rawCiphertextBody).not.toEqual(plaintext);

    const decryptedStream = await Records.decryptPublic(
      readReply.entry!.recordsWrite!,
      DataStream.fromBytes(rawCiphertextBody),
    );
    expect(await DataStream.toBytes(decryptedStream)).toEqual(plaintext);

    // 2. JSON-RPC POST / anonymous RecordsQuery returns disclosedCek.
    const anonymousQuery = await RecordsQuery.create({
      filter: { module: MODULE_URI, modulePath: 'page' },
    });
    const rpcQueryResponse = await postDwnRpc(alice.did, anonymousQuery.toJSON());
    expect(rpcQueryResponse.status).toBe(200);
    const rpcQueryJson = await rpcQueryResponse.json() as JsonRpcResponse;
    const queryReply = rpcQueryJson.result.reply as RecordsQueryReply;
    expect(queryReply.status.code).toBe(200);
    expect(queryReply.entries).toHaveLength(1);
    expect(queryReply.entries![0].encryption?.disclosedCek).toBe(disclosedCek);

    // 3. WebSocket anonymous RecordsRead, RecordsQuery, and RecordsSubscribe carry disclosedCek.
    const socket = await JsonRpcSocket.connect(wsUrl);
    try {
      const wsReadResponse = await socket.request(createJsonRpcRequest(
        crypto.randomUUID(),
        'dwn.processMessage',
        { message: anonymousRead.toJSON(), target: alice.did },
      ));
      expect(wsReadResponse.error).toBeUndefined();
      const wsReadReply = wsReadResponse.result.reply as RecordsReadReply;
      expect(wsReadReply.status.code).toBe(200);
      expect(wsReadReply.entry?.recordsWrite?.encryption?.disclosedCek).toBe(disclosedCek);

      const wsQueryResponse = await socket.request(createJsonRpcRequest(
        crypto.randomUUID(),
        'dwn.processMessage',
        { message: anonymousQuery.toJSON(), target: alice.did },
      ));
      expect(wsQueryResponse.error).toBeUndefined();
      const wsQueryReply = wsQueryResponse.result.reply as RecordsQueryReply;
      expect(wsQueryReply.status.code).toBe(200);
      expect(wsQueryReply.entries![0].encryption?.disclosedCek).toBe(disclosedCek);

      const anonymousSubscribe = await RecordsSubscribe.create({
        filter: { module: MODULE_URI, modulePath: 'page' },
      });
      const events: MessageEvent[] = [];
      const { response: subResponse, close } = await socket.subscribe(
        createJsonRpcSubscriptionRequest(
          crypto.randomUUID(),
          'rpc.subscribe.dwn.processMessage',
          { message: anonymousSubscribe.toJSON(), target: alice.did },
        ),
        (msg): void => {
          const subscriptionMsg = msg.result?.subscription;
          if (subscriptionMsg?.type === 'event') {
            events.push(subscriptionMsg.event);
          }
        },
      );
      expect(subResponse.error).toBeUndefined();
      expect(subResponse.result.reply.status.code).toBe(200);

      try {
        const livePlaintext = Encoder.stringToBytes('Live published encrypted event');
        const liveCreated = await writeEncryptedPage({
          plaintext  : livePlaintext,
          dataFormat : 'text/plain',
          published  : true,
        });

        await waitUntil(() => events.length >= 1, 2_000);
        const liveMessage = events[0].message as RecordsWriteMessage;
        expect(liveMessage.recordId).toBe(liveCreated.recordsWrite.message.recordId);
        expect(liveMessage.encryption?.disclosedCek).toBe(liveCreated.disclosedCek);

        const decryptedLive = await Records.decryptPublic(
          liveMessage,
          DataStream.fromBytes(liveCreated.ciphertext),
        );
        expect(await DataStream.toBytes(decryptedLive)).toEqual(livePlaintext);
      } finally {
        await close?.();
      }
    } finally {
      socket.close();
    }
  });
});
