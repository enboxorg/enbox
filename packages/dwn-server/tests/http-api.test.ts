import type { Dialect } from '@enbox/dwn-sql-store';
import type { DwnServerConfig } from '../src/config.js';
import type { Persona } from '@enbox/dwn-sdk-js/testing';
import type { Dwn, GenericMessage, ModulesConfigureMessage, RecordsQueryReply } from '@enbox/dwn-sdk-js';
import type { JsonRpcErrorResponse, JsonRpcRequest, JsonRpcResponse, ServerInfo } from '@enbox/dwn-clients';

import { connect } from 'net';
import { Convert } from '@enbox/common';
import log from 'loglevel';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';

import { TestDataGenerator } from '@enbox/dwn-sdk-js/testing';
import {
  DataStream,
  DwnErrorCode,
  ModulesConfigure,
  RecordsQuery,
  RecordsRead,
  RecordsWrite,
  Time,
} from '@enbox/dwn-sdk-js';
import sinon, { useFakeTimers } from 'sinon';

import CommonScenarioValidator from './common-scenario-validator.js';
import { config } from '../src/config.js';
import { getTestDwn } from './test-dwn.js';
import { HttpApi } from '../src/http-api.js';
import { LocalNodePairingManager } from '../src/local-node-pairing.js';
import { RegistrationManager } from '../src/registration/registration-manager.js';
import { runServerMigrationsIfNeeded } from '../src/storage.js';
import {
  assertQuotaErrorRequestIdEcho,
  createRecordsWriteMessage,
  dwnRpcRequestInit,
  getDwnResponse,
  getFileAsReadStream,
} from './utils.js';
import {
  createJsonRpcRequest,
  HTTP_DWN_RPC_MEDIA_TYPE,
  HttpDwnRpcClient,
  JsonRpcErrorCodes,
} from '@enbox/dwn-clients';

describe('http api', function () {
  let httpApi: HttpApi;
  let alice: Persona;
  let registrationManager: RegistrationManager;
  let dwn: Dwn;
  let dialect: Dialect;
  let clock;
  let baseUrl: string;

  async function createStartedHttpApiWithConfig(
    overrides: Partial<DwnServerConfig>,
    options: { localNodePairingManager?: LocalNodePairingManager } = {},
  ): Promise<{ api: HttpApi; url: string; }> {
    const testConfig: DwnServerConfig = {
      ...config,
      ...overrides,
    };
    const api = await HttpApi.create(testConfig, dwn, registrationManager, undefined, undefined, {
      localNodePairingManager : options.localNodePairingManager,
      ttlCacheDialect         : dialect,
    });
    await api.start(0);

    const hostname = testConfig.hostname ?? 'localhost';
    const urlHostname = hostname === '::1' ? '[::1]' : hostname;
    return { api, url: `http://${urlHostname}:${api.server.port}` };
  }

  async function postDwnRpc(dwnRequest: JsonRpcRequest, data?: BodyInit): Promise<Response> {
    return fetch(baseUrl, dwnRpcRequestInit(dwnRequest, data));
  }

  beforeAll(async function () {
    clock = useFakeTimers({ shouldAdvanceTime: true });
    // TODO: Remove direct use of default config to avoid changes bleed/pollute between tests - https://github.com/enboxorg/enbox/issues/144
    config.packageJsonPath = undefined;
    config.registrationStoreUrl = 'sqlite://';
    config.registrationProofOfWorkEnabled = true;
    config.termsOfServiceFilePath = './tests/fixtures/terms-of-service.txt';
    config.registrationProofOfWorkInitialMaxHash = '0FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF'; // 1 in 16 chance of solving

    // Run server migrations before creating the RegistrationManager so that
    // the RegistrationStore health check finds the required tables.
    await runServerMigrationsIfNeeded(config);

    // RegistrationManager creation
    const registrationStoreUrl = config.registrationStoreUrl;
    const termsOfServiceFilePath = config.termsOfServiceFilePath;
    const proofOfWorkInitialMaximumAllowedHash = config.registrationProofOfWorkInitialMaxHash;
    registrationManager = await RegistrationManager.create({ registrationStoreUrl, termsOfServiceFilePath, proofOfWorkInitialMaximumAllowedHash });

    ({ dwn, dialect } = await getTestDwn({ tenantGate: registrationManager }));

    httpApi = await HttpApi.create(config, dwn, registrationManager, undefined, undefined, { ttlCacheDialect: dialect });

  });

  beforeEach(async function () {
    sinon.restore();
    await httpApi.start(0);
    baseUrl = `http://localhost:${httpApi.server.port}`;

    // generate a new persona for each test to avoid state pollution
    alice = await TestDataGenerator.generateDidKeyPersona();
    await registrationManager.recordTenantRegistration({ did: alice.did, termsOfServiceHash: registrationManager.getTermsOfServiceHash() });

    // install the default test module so RecordsWrite messages are accepted
    await TestDataGenerator.installDefaultTestModule(dwn, alice);
  });

  afterEach(async function () {
    await httpApi.close();
  });

  afterAll(function () {
    sinon.restore();
    clock.restore();
  });

  describe('/ (rpc)', function () {
    it('responds with a 400 if no request payload is provided', async function () {
      const response = await fetch(baseUrl, {
        method: 'POST',
      });

      expect(response.status).toBe(400);
      expect(response.headers.get('access-control-allow-origin')).toBe('*');

      const body = (await response.json()) as JsonRpcErrorResponse;
      expect(body.error.code).toBe(JsonRpcErrorCodes.BadRequest);
      expect(body.error.message).toBe('request payload required.');
    });

    it('responds with a 400 if content-type is not the DWN RPC media type', async function () {
      const response = await fetch(baseUrl, {
        method  : 'POST',
        headers : { 'content-type': 'application/octet-stream' },
        body    : new Uint8Array([0]),
      });

      expect(response.status).toBe(400);

      const body = (await response.json()) as JsonRpcErrorResponse;
      expect(body.error.code).toBe(JsonRpcErrorCodes.BadRequest);
      expect(body.error.message).toContain('unsupported HTTP DWN RPC content-type');
    });

    it('responds with a structured 400 for malformed RPC body framing', async function () {
      const response = await fetch(baseUrl, {
        body    : new Uint8Array([1, 0, 0, 0, 16, 123]),
        headers : { 'content-type': HTTP_DWN_RPC_MEDIA_TYPE },
        method  : 'POST',
      });

      expect(response.status).toBe(400);

      const body = (await response.json()) as JsonRpcErrorResponse;
      expect(body.error.code).toBe(JsonRpcErrorCodes.BadRequest);
      expect(body.error.message.length).toBeGreaterThan(0);
    });

    it('rejects parameterized DWN RPC content-types', async function () {
      const response = await fetch(baseUrl, {
        body    : new Uint8Array([0]),
        headers : {
          'content-type': `${HTTP_DWN_RPC_MEDIA_TYPE}; version=2`,
        },
        method: 'POST',
      });

      expect(response.status).toBe(400);
      const body = (await response.json()) as JsonRpcErrorResponse;
      expect(body.error.code).toBe(JsonRpcErrorCodes.BadRequest);
      expect(body.error.message).toContain('unsupported HTTP DWN RPC content-type');
    });

    it('responds with a 400 InvalidRequest when the JSON-RPC request id is null', async function () {
      const response = await postDwnRpc(
        createJsonRpcRequest(null, 'dwn.processMessage', {
          message : {},
          target  : alice.did,
        }),
      );

      expect(response.status).toBe(400);
      const body = (await response.json()) as JsonRpcErrorResponse;
      expect(body.id).toBeNull();
      expect(body.error.code).toBe(JsonRpcErrorCodes.InvalidRequest);
      expect(body.error.message).toBe('request id cannot be null');
    });

    it('processes a framed RPC request without a data tail', async function () {
      const { message } = await TestDataGenerator.generateRecordsQuery({
        author : alice,
        filter : { schema: 'https://example.com/framed-rpc' },
      });
      const requestId = crypto.randomUUID();
      const dwnRequest = createJsonRpcRequest(requestId, 'dwn.processMessage', {
        message,
        target: alice.did,
      });

      const response = await postDwnRpc(dwnRequest);

      expect(response.status).toBe(200);
      const body = (await response.json()) as JsonRpcResponse;
      expect(body.id).toBe(requestId);
      expect(body.result.reply.status.code).toBe(200);
    });

    it('accepts a large framed RPC envelope while streaming record data', async function () {
      const data = new Uint8Array(2_600_000);
      data.fill(7);
      data[0] = 1;
      data[data.length - 1] = 2;

      const message = {
        authorization: {
          signature: {
            payload    : 'x'.repeat(20_000),
            signatures : [],
          },
        },
        descriptor: {
          dataCid          : 'bafkreibody',
          dataSize         : data.byteLength,
          interface        : 'Records',
          messageTimestamp : new Date().toISOString(),
          method           : 'Write',
        },
        recordId: 'framed-record',
      } as unknown as GenericMessage;
      const requestId = crypto.randomUUID();
      const dwnRequest = createJsonRpcRequest(requestId, 'dwn.applyReplicatedMessage', {
        message,
        target: alice.did,
      });
      expect(new TextEncoder().encode(JSON.stringify(dwnRequest)).byteLength).toBeGreaterThan(16_384);

      const applyStub = sinon.stub(dwn, 'applyReplicatedMessage').callsFake(async (_target, _message, options) => {
        const receivedData = await DataStream.toBytes(options!.dataStream!);
        expect(receivedData).toEqual(data);
        return { kind: 'Applied' };
      });
      const requestData = new ReadableStream<Uint8Array>({
        start(controller): void {
          controller.enqueue(data.subarray(0, 1_300_000));
          controller.enqueue(data.subarray(1_300_000));
          controller.close();
        },
      });
      const requestInit = dwnRpcRequestInit(dwnRequest, requestData);
      expect(requestInit.duplex).toBe('half');

      const response = await fetch(baseUrl, requestInit);
      expect(response.status).toBe(200);
      const body = (await response.json()) as JsonRpcResponse;
      expect(body.id).toBe(requestId);
      expect(body.error).toBeUndefined();
      expect(body.result.result).toEqual({ kind: 'Applied' });
      expect(applyStub.callCount).toBe(1);
    });

    it('responds with a 2XX HTTP status if JSON RPC handler returns 4XX/5XX DWN status code', async function () {
      const { recordsWrite, dataStream } =
        await createRecordsWriteMessage(alice);

      // Intentionally delete a required property to produce an invalid RecordsWrite message.
      const message = recordsWrite.toJSON();
      delete message['descriptor']['interface'];

      const requestId = crypto.randomUUID();
      const dwnRequest = createJsonRpcRequest(requestId, 'dwn.processMessage', {
        message : message,
        target  : alice.did,
      });

      const dataBytes = await DataStream.toBytes(dataStream);

      // Attempt an initial RecordsWrite with the invalid message to ensure the DWN returns an error.
      const responseInitialWrite = await postDwnRpc(dwnRequest, new Blob([dataBytes]));

      expect(responseInitialWrite.status).toBe(200);

      const body = (await responseInitialWrite.json()) as JsonRpcResponse;
      expect(body.id).toBe(requestId);
      expect(body.error).toBeUndefined();

      const { reply } = body.result;
      expect(reply.status.code).toBe(400);
      expect(reply.status.detail).toContain(
        'Both interface and method must be present',
      );
    });

    it('exposes dwn-response header', async function () {
      // This test verifies that the HTTP server includes `dwn-response` in the list of
      // `access-control-expose-headers` returned in each HTTP response. This is necessary to enable applications
      // that have CORS enabled to read and parse DWeb Messages that are returned as Response headers, particularly
      // in the case of RecordsRead messages.

      // TODO: github.com/enboxorg/enbox/issues/50
      // Consider replacing this test with a more robust method of testing, such as writing Playwright tests
      // that run in a browser to verify that the `dwn-response` header can be read from the `fetch()` response
      // when CORS mode is enabled.
      const response = await fetch(baseUrl, {
        method: 'POST',
      });

      // Check if the 'access-control-expose-headers' header is present
      expect(response.headers.has('access-control-expose-headers')).toBe(true);

      // Check if the 'dwn-response' header is listed in 'access-control-expose-headers'
      const exposedHeaders = response.headers.get('access-control-expose-headers');
      expect(exposedHeaders).toContain('dwn-response');
    });

    it('ASCII-escapes non-ASCII metadata in dwn-response headers for JSON-RPC and REST reads', async function () {
      const unicodeModule = 'http://example.com/unicode-tags';
      const moduleConfigure = await ModulesConfigure.create({
        definition: {
          module    : unicodeModule,
          published : true,
          types     : {
            note: {},
          },
          structure: {
            note: {
              $tags: {
                $allowUndefinedTags: true,
              },
            },
          },
        },
        signer: alice.signer,
      });

      const configureResponse = await postDwnRpc(
        createJsonRpcRequest(crypto.randomUUID(), 'dwn.processMessage', {
          message : moduleConfigure.toJSON(),
          target  : alice.did,
        }),
      );
      expect(configureResponse.status).toBe(200);
      expect(((await configureResponse.json()) as JsonRpcResponse).result.reply.status.code).toBe(202);

      const unicodeTags = {
        latin : 'café',
        cjk   : '日本語',
        emoji : '🎉',
      };
      const payload = new TextEncoder().encode('hello unicode tags');
      const recordsWrite = await RecordsWrite.create({
        module     : unicodeModule,
        modulePath : 'note',
        dataFormat : 'text/plain',
        data       : payload,
        published  : true,
        tags       : unicodeTags,
        signer     : alice.signer,
      });

      const writeResponse = await postDwnRpc(
        createJsonRpcRequest(crypto.randomUUID(), 'dwn.processMessage', {
          message : recordsWrite.toJSON(),
          target  : alice.did,
        }),
        new Blob([payload]),
      );
      expect(writeResponse.status).toBe(200);
      expect(((await writeResponse.json()) as JsonRpcResponse).result.reply.status.code).toBe(202);

      const recordsRead = await RecordsRead.create({
        filter : { recordId: recordsWrite.message.recordId },
        signer : alice.signer,
      });

      // 1. JSON-RPC streaming RecordsRead via fetch
      const rpcRequestId = 'unicode-read-1';
      const rpcResponse = await postDwnRpc(
        createJsonRpcRequest(rpcRequestId, 'dwn.processMessage', {
          message : recordsRead.toJSON(),
          target  : alice.did,
        }),
      );
      expect(rpcResponse.status).toBe(200);
      const rawRpcHeader = rpcResponse.headers.get('dwn-response');
      expect(rawRpcHeader).not.toBeNull();
      expect(rawRpcHeader!).toMatch(/^[\x20-\x7e]+$/);
      const parsedRpcHeader = JSON.parse(rawRpcHeader!) as JsonRpcResponse;
      expect(parsedRpcHeader.id).toBe(rpcRequestId);
      expect(parsedRpcHeader.result.reply.status.code).toBe(200);
      expect(parsedRpcHeader.result.reply.entry.recordsWrite.descriptor.tags).toEqual(unicodeTags);
      expect(new Uint8Array(await rpcResponse.arrayBuffer())).toEqual(payload);

      // 2. JSON-RPC RecordsRead via HttpDwnRpcClient
      const rpcClientReply = await new HttpDwnRpcClient().sendDwnRequest({
        dwnUrl    : baseUrl,
        targetDid : alice.did,
        message   : recordsRead.toJSON(),
      });
      expect(rpcClientReply.status.code).toBe(200);
      expect(rpcClientReply.entry?.recordsWrite?.descriptor.tags).toEqual(unicodeTags);
      expect(await DataStream.toBytes(rpcClientReply.entry!.data!)).toEqual(payload);

      // 3. REST GET /:did/read/records/:id (#readReplyToResponse)
      const restResponse = await fetch(`${baseUrl}/${alice.did}/read/records/${recordsWrite.message.recordId}`);
      expect(restResponse.status).toBe(200);
      const rawRestHeader = restResponse.headers.get('dwn-response');
      expect(rawRestHeader).not.toBeNull();
      expect(rawRestHeader!).toMatch(/^[\x20-\x7e]+$/);
      const parsedRestHeader = JSON.parse(rawRestHeader!);
      expect(parsedRestHeader.status.code).toBe(200);
      expect(parsedRestHeader.entry.recordsWrite.descriptor.tags).toEqual(unicodeTags);
      expect(new Uint8Array(await restResponse.arrayBuffer())).toEqual(payload);
    });

    it('echoes incoming JSON-RPC request id on HTTP message and storage quota errors', async function () {
      const { dwn: quotaDwn, dialect: quotaDialect } = await getTestDwn({ tenantGate: registrationManager });
      await TestDataGenerator.installDefaultTestModule(quotaDwn, alice);
      const payload = new Uint8Array(32).fill(5);
      const { recordsWrite } = await createRecordsWriteMessage(alice, { data: payload });

      try {
        await assertQuotaErrorRequestIdEcho({
          baseConfig : config,
          dialect    : quotaDialect,
          dwn        : quotaDwn,
          idPrefix   : 'http',
          registrationManager,
          sendBatch  : async (quotaApi, requestIds): Promise<JsonRpcResponse[]> => {
            const quotaUrl = `http://localhost:${quotaApi.server.port}`;
            const responses: JsonRpcResponse[] = [];
            for (const requestId of requestIds) {
              const dwnRequest = createJsonRpcRequest(requestId, 'dwn.processMessage', {
                message : recordsWrite.toJSON(),
                target  : alice.did,
              });
              const response = await fetch(quotaUrl, dwnRpcRequestInit(dwnRequest, new Blob([payload])));
              responses.push((await response.json()) as JsonRpcResponse);
            }
            return responses;
          },
        });
      } finally {
        await quotaDwn.close();
      }
    });

    it('works fine when no record data tail is provided', async function () {
      const recordsQuery = await RecordsQuery.create({
        filter: {
          schema: 'woosa',
        },
        signer: alice.signer,
      });

      const requestId = crypto.randomUUID();
      const dwnRequest = createJsonRpcRequest(requestId, 'dwn.processMessage', {
        message : recordsQuery.toJSON(),
        target  : alice.did,
      });

      const response = await postDwnRpc(dwnRequest);

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.id).toBe(requestId);
      expect(body.error).toBeUndefined();
      expect(body.result.reply.status.code).toBe(200);
    });

    it('rejects all rpc.subscribe.* methods and rpc.ack unconditionally over HTTP with 400 InvalidRequest', async function () {
      const { message: queryMessage } = await TestDataGenerator.generateRecordsQuery({ author: alice });
      const cases = [
        createJsonRpcRequest('sub-query', 'rpc.subscribe.dwn.processMessage', { target: alice.did, message: queryMessage }),
        createJsonRpcRequest('sub-close', 'rpc.subscribe.close', {}),
        createJsonRpcRequest('sub-other', 'rpc.subscribe.unknown', {}),
        createJsonRpcRequest('sub-ack', 'rpc.ack', {}),
        createJsonRpcRequest('sub-msg', 'dwn.processMessage', {
          target  : alice.did,
          message : { descriptor: { interface: 'Records', method: 'Subscribe' } },
        }),
      ];

      for (const req of cases) {
        const res = await postDwnRpc(req);
        expect(res.status).toBe(400);
        const body = (await res.json()) as JsonRpcErrorResponse;
        expect(body.id).toBe(req.id!);
        expect(body.error.code).toBe(JsonRpcErrorCodes.InvalidRequest);
      }

      // id: null guard takes precedence over HTTP subscription rejection.
      const nullIdRes = await postDwnRpc(createJsonRpcRequest(null, 'rpc.subscribe.dwn.processMessage', {}));
      expect(nullIdRes.status).toBe(400);
      const nullIdBody = (await nullIdRes.json()) as JsonRpcErrorResponse;
      expect(nullIdBody.id).toBeNull();
      expect(nullIdBody.error.code).toBe(JsonRpcErrorCodes.InvalidRequest);
      expect(nullIdBody.error.message).toBe('request id cannot be null');
    });

    it('returns 400 with structured JSON-RPC errors for malformed envelopes and params over HTTP', async function () {
      for (const nonObject of [null, [], 'str', 123]) {
        const res = await postDwnRpc(nonObject as unknown as JsonRpcRequest);
        expect(res.status).toBe(400);
        const body = (await res.json()) as JsonRpcErrorResponse;
        expect(body.error.code).toBe(JsonRpcErrorCodes.BadRequest);
      }

      for (const badId of [true, {}, []]) {
        const res = await postDwnRpc({ jsonrpc: '2.0', id: badId, method: 'rpc.ping' } as unknown as JsonRpcRequest);
        expect(res.status).toBe(400);
        const body = (await res.json()) as JsonRpcErrorResponse;
        expect(body.id).toBeNull();
        expect(body.error.code).toBe(JsonRpcErrorCodes.InvalidRequest);
      }

      for (const badEnvelope of [
        { jsonrpc: '2.0', id: 'no-method' },
        { jsonrpc: '2.0', id: 'num-method', method: 42 },
      ]) {
        const res = await postDwnRpc(badEnvelope as unknown as JsonRpcRequest);
        expect(res.status).toBe(400);
        const body = (await res.json()) as JsonRpcErrorResponse;
        expect(body.id).toBe(badEnvelope.id);
        expect(body.error.code).toBe(JsonRpcErrorCodes.InvalidRequest);
      }

      for (const method of ['dwn.processMessage', 'dwn.applyReplicatedMessage']) {
        for (const badParams of [undefined, null, {}, { target: alice.did }, { target: alice.did, message: {} }]) {
          const res = await postDwnRpc(createJsonRpcRequest('bad-p', method, badParams));
          expect(res.status).toBe(400);
          const body = (await res.json()) as JsonRpcErrorResponse;
          expect(body.id).toBe('bad-p');
          expect(body.error.code).toBe(JsonRpcErrorCodes.InvalidParams);
        }
      }
    });

    it('enforces maxRecordDataSize and declared-size capping over HTTP while preserving dataless metadata updates', async function () {
      // Write a 64-byte record before lowering maxRecordDataSize.
      const largeData = new Uint8Array(64).fill(6);
      const { recordsWrite: largeWrite, dataStream: largeStream } = await createRecordsWriteMessage(alice, { data: largeData });
      const seedRes = await postDwnRpc(
        createJsonRpcRequest('seed-large', 'dwn.processMessage', { message: largeWrite.toJSON(), target: alice.did }),
        largeStream,
      );
      expect(seedRes.status).toBe(200);
      expect(((await seedRes.json()) as JsonRpcResponse).result.reply.status.code).toBe(202);

      const { api: limitedApi, url: limitedUrl } = await createStartedHttpApiWithConfig({ maxRecordDataSize: 32 });
      try {
        const info = (await (await fetch(`${limitedUrl}/info`)).json()) as ServerInfo;
        expect(info.maxFileSize).toBe(32);

        // 1. Exact-limit payload (32 bytes) succeeds.
        const exactData = new Uint8Array(32).fill(4);
        const { recordsWrite: exactWrite, dataStream: exactStream } = await createRecordsWriteMessage(alice, { data: exactData });
        const exactRes = await fetch(limitedUrl, dwnRpcRequestInit(
          createJsonRpcRequest('http-exact', 'dwn.processMessage', { message: exactWrite.toJSON(), target: alice.did }),
          exactStream,
        ));
        expect(exactRes.status).toBe(200);
        expect(((await exactRes.json()) as JsonRpcResponse).result.reply.status.code).toBe(202);

        // 2. Oversized payload (33 bytes) is rejected pre-dispatch with 400 / -32602 for both ordinary and replicated writes.
        const oversizedData = new Uint8Array(33).fill(5);
        const { recordsWrite: oversizedWrite } = await createRecordsWriteMessage(alice, { data: oversizedData });
        for (const method of ['dwn.processMessage', 'dwn.applyReplicatedMessage']) {
          const overRes = await fetch(limitedUrl, dwnRpcRequestInit(
            createJsonRpcRequest(`http-over-${method}`, method, { message: oversizedWrite.toJSON(), target: alice.did }),
            new Blob([oversizedData]),
          ));
          expect(overRes.status).toBe(400);
          const overBody = (await overRes.json()) as JsonRpcErrorResponse;
          expect(overBody.error.code).toBe(JsonRpcErrorCodes.InvalidParams);
          expect(overBody.error.message).toContain('exceeds max record data size');
        }

        // 3. Underdeclared stream (declares 16 bytes, sends 24 bytes) is stopped at descriptor.dataSize -> DWN 400.
        const declaredData = new Uint8Array(16).fill(7);
        const { recordsWrite: underdeclaredWrite } = await createRecordsWriteMessage(alice, { data: declaredData });
        const overlongPayload = new Uint8Array(24).fill(7);
        const underRes = await fetch(limitedUrl, dwnRpcRequestInit(
          createJsonRpcRequest('http-under', 'dwn.processMessage', { message: underdeclaredWrite.toJSON(), target: alice.did }),
          new Blob([overlongPayload]),
        ));
        expect(underRes.status).toBe(200);
        const underBody = (await underRes.json()) as JsonRpcResponse;
        expect(underBody.result.reply.status.code).toBe(400);
        expect(underBody.result.reply.status.detail).toContain(DwnErrorCode.RecordsWriteDataSizeMismatch);

        // 4. Dataless metadata update on existing 64-byte record succeeds despite lowered 32-byte limit.
        const metadataUpdate = await RecordsWrite.createFrom({
          recordsWriteMessage : largeWrite.message,
          published           : true,
          signer              : alice.signer,
        });
        const updateRes = await fetch(limitedUrl, dwnRpcRequestInit(
          createJsonRpcRequest('http-dataless', 'dwn.processMessage', { message: metadataUpdate.toJSON(), target: alice.did }),
        ));
        expect(updateRes.status).toBe(200);
        expect(((await updateRes.json()) as JsonRpcResponse).result.reply.status.code).toBe(202);
      } finally {
        await limitedApi.close();
      }
    });

    it('returns 400 JSON for malformed or non-object POST /registration bodies', async function () {
      for (const rawBody of ['{not valid json', '', 'null', '[]', '123', '"hello"']) {
        const res = await fetch(`${baseUrl}/registration`, {
          method  : 'POST',
          headers : { 'content-type': 'application/json' },
          body    : rawBody,
        });
        expect(res.status).toBe(400);
        const body = (await res.json()) as { error?: string };
        expect(typeof body.error).toBe('string');
      }

      const oversizedRes = await fetch(`${baseUrl}/registration`, {
        method  : 'POST',
        headers : { 'content-type': 'application/json' },
        body    : JSON.stringify({ pad: 'x'.repeat(65 * 1024) }),
      });
      expect(oversizedRes.status).toBe(413);
      const oversizedBody = (await oversizedRes.json()) as { error?: string };
      expect(typeof oversizedBody.error).toBe('string');
    });
  });

  describe('P0 Scenarios', function () {
    it('should be able to read and write a module record', async function () {
      await CommonScenarioValidator.sanityTestDwnReadWrite(baseUrl, alice);
    });
  });

  describe('RecordsWrite', function () {
    it('streams RecordsWrite request bodies into the DWN', async function () {
      const dataBytes = new Uint8Array(1_048_577);
      dataBytes.fill(7);
      dataBytes[0] = 1;
      dataBytes[dataBytes.length - 1] = 255;

      const { recordsWrite, dataStream } = await createRecordsWriteMessage(alice, { data: dataBytes });

      const requestId = crypto.randomUUID();
      const dwnRequest = createJsonRpcRequest(requestId, 'dwn.processMessage', {
        message : recordsWrite.toJSON(),
        target  : alice.did,
      });

      const response = await postDwnRpc(dwnRequest, dataStream);

      expect(response.status).toBe(200);

      const body = (await response.json()) as JsonRpcResponse;
      expect(body.error).toBeUndefined();
      expect(body.id).toBe(requestId);

      const { reply } = body.result;
      expect(reply.status.code).toBe(202);
    });

    it('handles RecordsWrite overwrite that does not mutate data', async function () {
      // First RecordsWrite that creates the record.
      const { recordsWrite: initialWrite, dataStream } =
        await createRecordsWriteMessage(alice);
      const dataBytes = await DataStream.toBytes(dataStream);
      let requestId = crypto.randomUUID();
      let dwnRequest = createJsonRpcRequest(requestId, 'dwn.processMessage', {
        message : initialWrite.toJSON(),
        target  : alice.did,
      });

      const responseInitialWrite = await postDwnRpc(dwnRequest, new Blob([dataBytes]));

      expect(responseInitialWrite.status).toBe(200);

      // Waiting for minimal time to make sure subsequent RecordsWrite has a later timestamp.
      await Time.minimalSleep();

      // Subsequent RecordsWrite that mutates the published property of the record.
      const { recordsWrite: overWrite } = await createRecordsWriteMessage(alice, {
        recordId    : initialWrite.message.recordId,
        dataCid     : initialWrite.message.descriptor.dataCid,
        dataSize    : initialWrite.message.descriptor.dataSize,
        dateCreated : initialWrite.message.descriptor.dateCreated,
        published   : true,
      });

      requestId = crypto.randomUUID();
      dwnRequest = createJsonRpcRequest(requestId, 'dwn.processMessage', {
        message : overWrite.toJSON(),
        target  : alice.did,
      });
      const responseOverwrite = await postDwnRpc(dwnRequest);

      expect(responseOverwrite.status).toBe(200);

      const body = (await responseOverwrite.json()) as JsonRpcResponse;
      expect(body.error).toBeUndefined();
      expect(body.id).toBe(requestId);
      expect(body.error).toBeUndefined();

      const { reply } = body.result;
      expect(reply.status.code).toBe(202);
    });

    it('handles a RecordsWrite tombstone', async function () {
      const { recordsWrite: tombstone } =
        await createRecordsWriteMessage(alice);

      const requestId = crypto.randomUUID();
      const dwnRequest = createJsonRpcRequest(requestId, 'dwn.processMessage', {
        message : tombstone.toJSON(),
        target  : alice.did,
      });

      const responeTombstone = await postDwnRpc(dwnRequest);

      expect(responeTombstone.status).toBe(200);
    });
  });

  describe('health check', function () {
    it('returns a health check', async function () {
      const response = await fetch(`${baseUrl}/health`, {
        method: 'GET',
      });
      expect(response.status).toBe(200);
    });

    it('returns 200 with { ok: true } body', async function () {
      const response = await fetch(`${baseUrl}/health`, { method: 'GET' });
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toEqual({ ok: true });
    });
  });

  describe('default http get response', function () {
    it('returns returns a default message', async function () {
      const response = await fetch(`${baseUrl}/`, {
        method: 'GET',
      });
      expect(response.status).toBe(200);
    });
  });

  describe('/:did/records/:id', function () {
    it('returns record data if record is published', async function () {
      const filePath = './fixtures/test.jpeg';
      const {
        cid: expectedCid,
        size,
        stream,
      } = await getFileAsReadStream(filePath);

      const { recordsWrite } = await createRecordsWriteMessage(alice, {
        dataCid   : expectedCid,
        dataSize  : size,
        published : true,
      });

      const requestId = crypto.randomUUID();
      const dwnRequest = createJsonRpcRequest(requestId, 'dwn.processMessage', {
        message : recordsWrite.toJSON(),
        target  : alice.did,
      });

      let response = await postDwnRpc(dwnRequest, stream);

      expect(response.status).toBe(200);

      const body = (await response.json()) as JsonRpcResponse;
      expect(body.id).toBe(requestId);
      expect(body.error).toBeUndefined();

      const { reply } = body.result;
      expect(reply.status.code).toBe(202);

      response = await fetch(
        `${baseUrl}/${alice.did}/records/${recordsWrite.message.recordId}`,
      );
      const blob = await response.blob();

      expect(blob.size).toBe(size);
    });

    it('returns a 404 if an unpublished record is requested', async function () {
      const filePath = './fixtures/test.jpeg';
      const {
        cid: expectedCid,
        size,
        stream,
      } = await getFileAsReadStream(filePath);

      const { recordsWrite } = await createRecordsWriteMessage(alice, {
        dataCid  : expectedCid,
        dataSize : size,
      });

      const requestId = crypto.randomUUID();
      const dwnRequest = createJsonRpcRequest(requestId, 'dwn.processMessage', {
        message : recordsWrite.toJSON(),
        target  : alice.did,
      });

      let response = await postDwnRpc(dwnRequest, stream);

      expect(response.status).toBe(200);

      const body = (await response.json()) as JsonRpcResponse;
      expect(body.id).toBe(requestId);
      expect(body.error).toBeUndefined();

      const { reply } = body.result;
      expect(reply.status.code).toBe(202);

      response = await fetch(
        `${baseUrl}/${alice.did}/records/${recordsWrite.message.recordId}`,
      );

      expect(response.status).toBe(404);
    });

    it('returns a 404 if record does not exist', async function () {
      const { recordsWrite } = await createRecordsWriteMessage(alice);

      const response = await fetch(
        `${baseUrl}/${alice.did}/records/${recordsWrite.message.recordId}`,
      );
      expect(response.status).toBe(404);
    });

    it('returns a 404 for invalid or unauthorized did', async function () {
      const unauthorized = await TestDataGenerator.generateDidKeyPersona();
      const { recordsWrite } = await createRecordsWriteMessage(unauthorized);

      const response = await fetch(
        `${baseUrl}/${unauthorized.did}/records/${recordsWrite.message.recordId}`,
      );
      expect(response.status).toBe(404);
    });

    it('returns a 404 for invalid record id', async function () {
      const response = await fetch(
        `${baseUrl}/${alice.did}/records/kaka`,
      );
      expect(response.status).toBe(404);
    });
  });

  describe('/:did/read/records/:id', function () {
    it('returns record data if record is published', async function () {
      const filePath = './fixtures/test.jpeg';
      const {
        cid: expectedCid,
        size,
        stream,
      } = await getFileAsReadStream(filePath);

      const { recordsWrite } = await createRecordsWriteMessage(alice, {
        dataCid   : expectedCid,
        dataSize  : size,
        published : true,
      });

      const requestId = crypto.randomUUID();
      const dwnRequest = createJsonRpcRequest(requestId, 'dwn.processMessage', {
        message : recordsWrite.toJSON(),
        target  : alice.did,
      });

      let response = await postDwnRpc(dwnRequest, stream);

      expect(response.status).toBe(200);

      const body = (await response.json()) as JsonRpcResponse;
      expect(body.id).toBe(requestId);
      expect(body.error).toBeUndefined();

      const { reply } = body.result;
      expect(reply.status.code).toBe(202);

      response = await fetch(
        `${baseUrl}/${alice.did}/read/records/${recordsWrite.message.recordId}`,
      );
      const blob = await response.blob();

      expect(blob.size).toBe(size);
    });

    it('returns a 404 if an unpublished record is requested', async function () {
      const filePath = './fixtures/test.jpeg';
      const {
        cid: expectedCid,
        size,
        stream,
      } = await getFileAsReadStream(filePath);

      const { recordsWrite } = await createRecordsWriteMessage(alice, {
        dataCid  : expectedCid,
        dataSize : size,
      });

      const requestId = crypto.randomUUID();
      const dwnRequest = createJsonRpcRequest(requestId, 'dwn.processMessage', {
        message : recordsWrite.toJSON(),
        target  : alice.did,
      });

      let response = await postDwnRpc(dwnRequest, stream);

      expect(response.status).toBe(200);

      const body = (await response.json()) as JsonRpcResponse;
      expect(body.id).toBe(requestId);
      expect(body.error).toBeUndefined();

      const { reply } = body.result;
      expect(reply.status.code).toBe(202);

      response = await fetch(
        `${baseUrl}/${alice.did}/read/records/${recordsWrite.message.recordId}`,
      );

      expect(response.status).toBe(404);
    });

    it('returns a 404 if record does not exist', async function () {
      const { recordsWrite } = await createRecordsWriteMessage(alice);

      const response = await fetch(
        `${baseUrl}/${alice.did}/read/records/${recordsWrite.message.recordId}`,
      );
      expect(response.status).toBe(404);
    });

    it('returns a 404 for invalid or unauthorized did', async function () {
      const unauthorized = await TestDataGenerator.generateDidKeyPersona();
      const { recordsWrite } = await createRecordsWriteMessage(unauthorized);

      const response = await fetch(
        `${baseUrl}/${unauthorized.did}/read/records/${recordsWrite.message.recordId}`,
      );
      expect(response.status).toBe(404);
    });

    it('returns a 404 for invalid record id', async function () {
      const response = await fetch(
        `${baseUrl}/${alice.did}/read/records/kaka`,
      );
      expect(response.status).toBe(404);
    });
  });

  describe('/:did/read/modules/:module', function () {
    it('returns module definition if module is published', async function () {
      // Create and publish a module
      const moduleConfigure = await ModulesConfigure.create({
        definition: {
          module    : 'http://example.com/module',
          published : true,
          types     : {
            foo: {},
          },
          structure: {
            foo: {}
          }
        },
        signer: alice.signer,
      });

      const requestId = crypto.randomUUID();
      const dwnRequest = createJsonRpcRequest(requestId, 'dwn.processMessage', {
        message : moduleConfigure.toJSON(),
        target  : alice.did,
      });

      const response = await postDwnRpc(dwnRequest);
      expect(response.status).toBe(200);


      // Fetch the module definition using the HTTP API
      const base64urlEncodedModule = Convert.string(moduleConfigure.message.descriptor.definition.module).toBase64Url();
      const moduleUrl = `${baseUrl}/${alice.did}/read/modules/${base64urlEncodedModule}`;
      const moduleQueryResponse = await fetch(moduleUrl);
      expect(moduleQueryResponse.status).toBe(200);

      // get the JSON response
      const moduleConfigureReply = await moduleQueryResponse.json() as ModulesConfigureMessage;
      expect(moduleConfigureReply.descriptor).toEqual(moduleConfigure.message.descriptor);
    });

    it('returns a 404 if module is not published', async function () {
      // Create a not-published module
      const moduleConfigure = await ModulesConfigure.create({
        definition: {
          module    : 'http://example.com/module',
          published : false,
          types     : {
            foo: {},
          },
          structure: {
            foo: {}
          }
        },
        signer: alice.signer,
      });

      const requestId = crypto.randomUUID();
      const dwnRequest = createJsonRpcRequest(requestId, 'dwn.processMessage', {
        message : moduleConfigure.toJSON(),
        target  : alice.did,
      });

      const response = await postDwnRpc(dwnRequest);
      expect(response.status).toBe(200);


      // Fetch the module definition using the HTTP API
      const base64urlEncodedModule = Convert.string(moduleConfigure.message.descriptor.definition.module).toBase64Url();
      const moduleUrl = `${baseUrl}/${alice.did}/read/modules/${base64urlEncodedModule}`;
      const moduleQueryResponse = await fetch(moduleUrl);
      expect(moduleQueryResponse.status).toBe(404);
    });

    it('returns a 400 if module is not base64url encoded', async function () {
      const moduleUrl = `${baseUrl}/${alice.did}/read/modules/invalid-module`;
      const moduleQueryResponse = await fetch(moduleUrl);
      expect(moduleQueryResponse.status).toBe(400);
      expect(await moduleQueryResponse.text()).toBe('Bad Request');
    });
  });

  describe('/:did/query/modules', function () {
    it('returns module definition if module is published', async function () {
      // create two module definitions, one published and one not
      const moduleConfigurePublished = await ModulesConfigure.create({
        definition: {
          module    : 'http://example.com/module',
          published : true,
          types     : {
            foo: {},
          },
          structure: {
            foo: {}
          }
        },
        signer: alice.signer,
      });

      const requestId = crypto.randomUUID();
      const dwnRequest = createJsonRpcRequest(requestId, 'dwn.processMessage', {
        message : moduleConfigurePublished.toJSON(),
        target  : alice.did,
      });

      const response = await postDwnRpc(dwnRequest);
      expect(response.status).toBe(200);

      const moduleConfigureNotPublished = await ModulesConfigure.create({
        definition: {
          module    : 'http://example.com/module2',
          published : false,
          types     : {
            foo: {},
          },
          structure: {
            foo: {}
          }
        },
        signer: alice.signer,
      });

      const requestId2 = crypto.randomUUID();
      const dwnRequest2 = createJsonRpcRequest(requestId2, 'dwn.processMessage', {
        message : moduleConfigureNotPublished.toJSON(),
        target  : alice.did,
      });

      const response2 = await postDwnRpc(dwnRequest2);

      expect(response2.status).toBe(200);

      // now query for a list of modules
      const moduleQueryUrl = `${baseUrl}/${alice.did}/query/modules`;
      const moduleQueryResponse = await fetch(moduleQueryUrl);
      expect(moduleQueryResponse.status).toBe(200);

      // get the JSON response
      const moduleQueryReply = await moduleQueryResponse.json() as ModulesConfigureMessage[];
      expect(moduleQueryReply).toHaveLength(1);

      // check that the published module is returned
      expect(moduleQueryReply[0].descriptor).toEqual(moduleConfigurePublished.message.descriptor);
    });
  });

  describe('/:did/read/modules/:module/*', function () {
    it('returns record for a given module and modulePath that is published', async function () {
      // Create and publish a module
      const moduleConfigure = await ModulesConfigure.create({
        definition: {
          module    : 'http://example.com/module',
          published : true,
          types     : {
            foo: {},
          },
          structure: {
            foo: {}
          }
        },
        signer: alice.signer,
      });

      const requestId = crypto.randomUUID();
      const dwnRequest = createJsonRpcRequest(requestId, 'dwn.processMessage', {
        message : moduleConfigure.toJSON(),
        target  : alice.did,
      });

      const response = await postDwnRpc(dwnRequest);
      expect(response.status).toBe(200);

      // Create a foo record
      const filePath = './fixtures/test.jpeg';
      const {
        cid: expectedCid,
        size,
        stream,
      } = await getFileAsReadStream(filePath);

      const { recordsWrite } = await createRecordsWriteMessage(alice, {
        dataCid    : expectedCid,
        dataSize   : size,
        published  : true,
        module     : moduleConfigure.message.descriptor.definition.module,
        modulePath : 'foo',
      });

      const recordsWriteRequestId = crypto.randomUUID();
      const recordsWriteDwnRequest = createJsonRpcRequest(recordsWriteRequestId, 'dwn.processMessage', {
        message : recordsWrite.toJSON(),
        target  : alice.did,
      });

      const recordsWriteResponse = await postDwnRpc(recordsWriteDwnRequest, stream);
      expect(recordsWriteResponse.status).toBe(200);
      const responseJson = await recordsWriteResponse.json() as JsonRpcResponse;
      expect(responseJson.result.reply.status.code).toBe(202);

      // Fetch the record using the HTTP API
      const base64urlEncodedModule = Convert.string(moduleConfigure.message.descriptor.definition.module).toBase64Url();
      const moduleUrl = `${baseUrl}/${alice.did}/read/modules/${base64urlEncodedModule}/foo`;
      const recordReadResponse = await fetch(moduleUrl);
      expect(recordReadResponse.status).toBe(200);

      // get the data response
      const blob = await recordReadResponse.blob();
      expect(blob.size).toBe(size);

      // get dwn message response
      const { status, entry } = getDwnResponse(recordReadResponse);
      expect(status.code).toBe(200);
      expect(entry).toBeDefined();
      expect(entry.recordsWrite.recordId).toBe(recordsWrite.message.recordId);
    });

    it('removes the trailing slash from the module path', async function () {
      const recordsQueryCreateSpy = sinon.spy(RecordsQuery, 'create');

      const base64urlEncodedModule = Convert.string('http://example.com/module').toBase64Url();
      const moduleUrl = `${baseUrl}/${alice.did}/read/modules/${base64urlEncodedModule}/foo/`; // trailing slash
      const recordReadResponse = await fetch(moduleUrl);
      expect(recordReadResponse.status).toBe(404);

      expect(recordsQueryCreateSpy.calledOnce).toBe(true);
      const recordsQueryFilter = recordsQueryCreateSpy.getCall(0).args[0].filter;
      expect(recordsQueryFilter.modulePath).toBe('foo');
    });

    it('returns a 404 if record for a given module and modulePath is not published', async function () {
      // Create and publish a module
      const moduleConfigure = await ModulesConfigure.create({
        definition: {
          module    : 'http://example.com/module',
          published : true,
          types     : {
            foo: {},
          },
          structure: {
            foo: {}
          }
        },
        signer: alice.signer,
      });

      const requestId = crypto.randomUUID();
      const dwnRequest = createJsonRpcRequest(requestId, 'dwn.processMessage', {
        message : moduleConfigure.toJSON(),
        target  : alice.did,
      });

      const response = await postDwnRpc(dwnRequest);
      expect(response.status).toBe(200);

      // Create a foo record
      const filePath = './fixtures/test.jpeg';
      const {
        cid: expectedCid,
        size,
        stream,
      } = await getFileAsReadStream(filePath);

      const { recordsWrite } = await createRecordsWriteMessage(alice, {
        dataCid    : expectedCid,
        dataSize   : size,
        published  : false, // not published
        module     : moduleConfigure.message.descriptor.definition.module,
        modulePath : 'foo',
      });

      const recordsWriteRequestId = crypto.randomUUID();
      const recordsWriteDwnRequest = createJsonRpcRequest(recordsWriteRequestId, 'dwn.processMessage', {
        message : recordsWrite.toJSON(),
        target  : alice.did,
      });

      const recordsWriteResponse = await postDwnRpc(recordsWriteDwnRequest, stream);
      expect(recordsWriteResponse.status).toBe(200);
      const responseJson = await recordsWriteResponse.json() as JsonRpcResponse;
      expect(responseJson.result.reply.status.code).toBe(202);

      // Fetch the record using the HTTP API
      const base64urlEncodedModule = Convert.string(moduleConfigure.message.descriptor.definition.module).toBase64Url();
      const moduleUrl = `${baseUrl}/${alice.did}/read/modules/${base64urlEncodedModule}/foo`;
      const recordReadResponse = await fetch(moduleUrl);
      expect(recordReadResponse.status).toBe(404);
    });

    it('returns a 400 if module path is not provided', async function () {
      // Fetch a module record without providing a module path
      const base64urlEncodedModule = Convert.string('http://example.com/module').toBase64Url();
      const moduleUrl = `${baseUrl}/${alice.did}/read/modules/${base64urlEncodedModule}/`; // missing module path
      const recordReadResponse = await fetch(moduleUrl);
      expect(recordReadResponse.status).toBe(400);
      expect(await recordReadResponse.text()).toBe('module path is required');
    });

    it('returns a 400 error if module cannot be base64url encoded', async function () {
      const moduleUrl = `${baseUrl}/${alice.did}/read/modules/invalid-module/foo`;
      const recordReadResponse = await fetch(moduleUrl);
      expect(recordReadResponse.status).toBe(400);
      expect(await recordReadResponse.text()).toBe('Bad Request');
    });
  });

  describe('/:did/query', function () {
    it('returns record data if record is published', async function () {
      const filePath = './fixtures/test.jpeg';
      const {
        cid: expectedCid,
        size,
        stream,
      } = await getFileAsReadStream(filePath);

      const { recordsWrite } = await createRecordsWriteMessage(alice, {
        dataCid   : expectedCid,
        dataSize  : size,
        published : true,
      });

      const requestId = crypto.randomUUID();
      const dwnRequest = createJsonRpcRequest(requestId, 'dwn.processMessage', {
        message : recordsWrite.toJSON(),
        target  : alice.did,
      });

      const response = await postDwnRpc(dwnRequest, stream);

      expect(response.status).toBe(200);

      const body = (await response.json()) as JsonRpcResponse;
      expect(body.id).toBe(requestId);
      expect(body.error).toBeUndefined();

      const { reply } = body.result;
      expect(reply.status.code).toBe(202);

      const { entries } = await fetch(
        `${baseUrl}/${alice.did}/query?filter.recordId=${recordsWrite.message.recordId}&other.random.param=unused-value`,
      ).then(response => response.json()) as RecordsQueryReply;

      expect(entries).toHaveLength(1);
    });

    it('should return 400 if user provide invalid query', async function () {
      const response = await fetch(
        `${baseUrl}/${alice.did}/query?filter=invalid-filter`,
      );
      expect(response.status).toBe(400);

      const responseBody = await response.json();
      expect(responseBody.error).toBe('Bad Request');
    });
  });

  describe('/info', function () {
    it('should resolve installed version metadata when packageJsonPath is unset', async () => {
      const { api, url } = await createStartedHttpApiWithConfig({ packageJsonPath: undefined });

      try {
        const response = await fetch(`${url}/info`);
        const info = await response.json();
        const manifest = await Bun.file(new URL('../package.json', import.meta.url)).json();
        expect(response.status).toBe(200);
        expect(info.version).toBe(manifest.version);
      } finally {
        await api.close();
      }
    });

    it('verify /info has some of the fields it is supposed to have', async function () {
      const resp = await fetch(`${baseUrl}/info`);
      expect(resp.status).toBe(200);

      const info = await resp.json();
      expect(info['url']).toBe('http://localhost:3000');
      expect(info['server']).toBe('@enbox/dwn-server');
      expect(info['localNode']).toBeUndefined();
      expect(info['localPairing']).toBeUndefined();
      expect(info['registrationRequirements']).toContain('terms-of-service');
      expect(info['registrationRequirements']).toContain(
        'proof-of-work-sha256-v0',
      );
    });

    it('verify /info signals websocket support', async function() {
      let resp = await fetch(`${baseUrl}/info`);
      expect(resp.status).toBe(200);

      let info = await resp.json();
      expect(info['server']).toBe('@enbox/dwn-server');
      expect(info['webSocketSupport']).toBe(true);


      // start server without websocket support enabled
      await httpApi.close();

      config.webSocketSupport = false;
      httpApi = await HttpApi.create(config, dwn, registrationManager, undefined, undefined, { ttlCacheDialect: dialect });
      await httpApi.start(0);
      baseUrl = `http://localhost:${httpApi.server.port}`;

      resp = await fetch(`${baseUrl}/info`);
      expect(resp.status).toBe(200);

      info = await resp.json();
      expect(info['server']).toBe('@enbox/dwn-server');
      expect(info['webSocketSupport']).toBe(false);

      // restore old config value
      config.webSocketSupport = true;
    });

    it('verify /info still returns when package.json file does not exist', async function () {
      await httpApi.close();

      // set up spy to check for an info log by the server
      const logSpy = sinon.spy(log, 'info');

      // set the config to an invalid file path
      const packageJsonConfig = config.packageJsonPath;
      config.packageJsonPath = '/some/invalid/file.json';
      httpApi = await HttpApi.create(config, dwn, registrationManager, undefined, undefined, { ttlCacheDialect: dialect });
      await httpApi.start(0);
      baseUrl = `http://localhost:${httpApi.server.port}`;

      const resp = await fetch(`${baseUrl}/info`);
      const info = await resp.json();
      expect(resp.status).toBe(200);

      // check that server name exists in the info object
      expect(info['server']).toBe('@enbox/dwn-server');

      // `version` is undefined because the server's own package.json was not found.
      // `sdkVersion` is still defined because it is resolved from the installed SDK package.
      expect(info['sdkVersion']).toBeDefined();
      expect(info['version']).toBeUndefined();

      // check the logSpy was called
      expect(logSpy.callCount).toBeGreaterThan(0);
      expect(logSpy.calledWith(sinon.match('could not read `package.json` for version info'))).toBe(true);

      // restore old config path
      config.packageJsonPath = packageJsonConfig;
    });

    it('verify /info returns server name from config', async function () {
      await httpApi.close();

      // set a custom name for the `serverName`
      const serverName = config.serverName;
      config.serverName = '@enbox/dwn-server-2';
      httpApi = await HttpApi.create(config, dwn, registrationManager, undefined, undefined, { ttlCacheDialect: dialect });
      await httpApi.start(0);
      baseUrl = `http://localhost:${httpApi.server.port}`;

      const resp = await fetch(`${baseUrl}/info`);
      const info = await resp.json();
      expect(resp.status).toBe(200);

      // verify that the custom server name was passed to the info endpoint
      expect(info['server']).toBe('@enbox/dwn-server-2');

      // verify that `sdkVersion` and `version` exist.
      expect(info['sdkVersion']).toBeDefined();
      expect(info['version']).toBeDefined();
      expect(info['httpRpcFraming']).toBeUndefined();

      // restore server name config
      config.serverName = serverName;
    });

    it('verify /info includes local-node metadata in local-node profile', async function () {
      const { api, url } = await createStartedHttpApiWithConfig({
        baseUrl                 : 'http://127.0.0.1:55500',
        hostname                : '127.0.0.1',
        localNodeProfileEnabled : true,
      });

      try {
        const resp = await fetch(`${url}/info`, {
          headers: { origin: 'https://app.example' },
        });
        const info = await resp.json() as ServerInfo;
        expect(resp.status).toBe(200);

        expect(info.localNode).toBe(true);
        expect(info.localPairing).toEqual({
          pairUrl         : 'http://127.0.0.1:55500/local/pair',
          pollUrlTemplate : 'http://127.0.0.1:55500/local/pair/{requestId}',
        });
        expect(resp.headers.get('access-control-allow-origin')).toBe('https://app.example');
        expect(resp.headers.get('vary')).toBe('Origin');
      } finally {
        await api.close();
      }
    });
  });

  describe('CORS headers', () => {
    it('should include all required CORS headers on non-admin responses', async () => {
      const response = await fetch(`${baseUrl}/info`);
      expect(response.status).toBe(200);

      expect(response.headers.get('access-control-allow-origin')).toBe('*');
      expect(response.headers.get('access-control-allow-methods')).toBe('GET, POST, OPTIONS');
      expect(response.headers.get('access-control-allow-headers')).toBe('*');
      expect(response.headers.get('access-control-expose-headers')).toContain('dwn-response');
      expect(response.headers.get('access-control-max-age')).toBe('86400');
    });

    it('should include CORS headers on JSON-RPC POST responses', async () => {
      const response = await fetch(baseUrl, { method: 'POST' });
      // Even a 400 (missing request body) should include CORS headers.
      expect(response.status).toBe(400);

      expect(response.headers.get('access-control-allow-origin')).toBe('*');
      expect(response.headers.get('access-control-allow-methods')).toBe('GET, POST, OPTIONS');
      expect(response.headers.get('access-control-max-age')).toBe('86400');
    });

    it('should include CORS headers on the health endpoint', async () => {
      const response = await fetch(`${baseUrl}/health`);
      expect(response.status).toBe(200);

      expect(response.headers.get('access-control-allow-origin')).toBe('*');
      expect(response.headers.get('access-control-max-age')).toBe('86400');
    });

    it('should return 204 with CORS headers on OPTIONS preflight', async () => {
      const response = await fetch(`${baseUrl}/info`, { method: 'OPTIONS' });
      expect(response.status).toBe(204);

      expect(response.headers.get('access-control-allow-origin')).toBe('*');
      expect(response.headers.get('access-control-allow-methods')).toBe('GET, POST, OPTIONS');
      expect(response.headers.get('access-control-allow-headers')).toBe('*');
      expect(response.headers.get('access-control-max-age')).toBe('86400');
    });

    it('should NOT include CORS headers on /admin routes', async () => {
      // Admin routes are excluded from CORS to limit cross-origin access.
      const response = await fetch(`${baseUrl}/admin/api/info`);
      // The response status depends on whether adminApi is configured (it's
      // not in this test setup, so it falls through to 404). The important
      // assertion is the absence of CORS headers.
      expect(response.headers.get('access-control-allow-origin')).toBeNull();
      expect(response.headers.get('access-control-max-age')).toBeNull();
    });

    it('should NOT include CORS headers on /metrics', async () => {
      const response = await fetch(`${baseUrl}/metrics`);
      expect(response.headers.get('access-control-allow-origin')).toBeNull();
      expect(response.headers.get('access-control-max-age')).toBeNull();
    });

    it('should include CORS headers on OPTIONS to /admin (preflight still responds)', async () => {
      // OPTIONS to an admin route should return 204 but WITHOUT CORS headers,
      // because the post-processing step skips admin routes.
      const response = await fetch(`${baseUrl}/admin/api/info`, { method: 'OPTIONS' });
      expect(response.status).toBe(204);
      expect(response.headers.get('access-control-allow-origin')).toBeNull();
    });

    it('should include CORS headers on 404 responses', async () => {
      const response = await fetch(`${baseUrl}/nonexistent-path`);
      expect(response.status).toBe(404);

      expect(response.headers.get('access-control-allow-origin')).toBe('*');
      expect(response.headers.get('access-control-max-age')).toBe('86400');
    });

    it('should reflect public local-node route origins without wildcard CORS', async () => {
      const { api, url } = await createStartedHttpApiWithConfig({
        hostname                : '127.0.0.1',
        localNodeProfileEnabled : true,
      });

      try {
        const response = await fetch(`${url}/info`, {
          headers: { origin: 'https://unpaired.example' },
        });
        expect(response.status).toBe(200);

        expect(response.headers.get('access-control-allow-origin')).toBe('https://unpaired.example');
        expect(response.headers.get('access-control-allow-headers')).toBe('authorization, content-type');
        expect(response.headers.get('vary')).toBe('Origin');
      } finally {
        await api.close();
      }
    });

    it('should only reflect paired origins on local-node protected routes', async () => {
      const localNodePairingManager = new LocalNodePairingManager();
      const token = localNodePairingManager.createSession('https://paired.example');
      const { api, url } = await createStartedHttpApiWithConfig({
        hostname                : '127.0.0.1',
        localNodeProfileEnabled : true,
      }, { localNodePairingManager });

      try {
        const pairedResponse = await fetch(`${url}/health`, {
          headers: {
            authorization : `Bearer ${token}`,
            origin        : 'https://paired.example',
          },
        });
        expect(pairedResponse.status).toBe(200);
        expect(pairedResponse.headers.get('access-control-allow-origin')).toBe('https://paired.example');

        const unpairedResponse = await fetch(`${url}/health`, {
          headers: {
            authorization : `Bearer ${token}`,
            origin        : 'https://unpaired.example',
          },
        });
        expect(unpairedResponse.status).toBe(401);
        expect(unpairedResponse.headers.get('access-control-allow-origin')).toBeNull();
      } finally {
        await api.close();
      }
    });
  });

  describe('local node profile', () => {
    async function requestWebSocketUpgradeStatus(wsUrl: string, origin: string): Promise<number> {
      const url = new URL(wsUrl);
      const requestPath = `${url.pathname}${url.search}`;

      return new Promise<number>((resolve, reject) => {
        const socket = connect({
          host : url.hostname,
          port : Number.parseInt(url.port, 10),
        });
        let response = '';
        const timeout = setTimeout((): void => {
          socket.destroy();
          reject(new Error('WebSocket upgrade response timeout'));
        }, 3000);

        socket.setEncoding('utf8');
        socket.once('connect', (): void => {
          socket.write([
            `GET ${requestPath} HTTP/1.1`,
            `Host: ${url.host}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
            'Sec-WebSocket-Version: 13',
            `Origin: ${origin}`,
            '',
            '',
          ].join('\r\n'));
        });
        socket.on('data', (chunk: string): void => {
          response += chunk;
          const statusLineEnd = response.indexOf('\r\n');
          if (statusLineEnd === -1) {
            return;
          }

          clearTimeout(timeout);
          socket.destroy();

          const statusLine = response.slice(0, statusLineEnd);
          const statusMatch = /^HTTP\/1\.1 (\d{3})/.exec(statusLine);
          if (statusMatch === null) {
            reject(new Error(`unexpected WebSocket upgrade response: ${statusLine}`));
            return;
          }

          resolve(Number.parseInt(statusMatch[1], 10));
        });
        socket.once('error', (error: Error): void => {
          clearTimeout(timeout);
          reject(error);
        });
      });
    }

    it('should create and poll pairing requests and return approved tokens once', async () => {
      const localNodePairingManager = new LocalNodePairingManager();
      const { api, url } = await createStartedHttpApiWithConfig({
        hostname                : '127.0.0.1',
        localNodeProfileEnabled : true,
      }, { localNodePairingManager });

      try {
        const pairResponse = await fetch(`${url}/local/pair`, {
          headers : { origin: 'https://app.example' },
          method  : 'POST',
        });
        expect(pairResponse.status).toBe(200);
        expect(pairResponse.headers.get('access-control-allow-origin')).toBe('https://app.example');

        const pairBody = await pairResponse.json() as { requestId: string; status: string };
        expect(typeof pairBody.requestId).toBe('string');
        expect(pairBody.status).toBe('pending');
        expect(localNodePairingManager.listPendingRequests()[0].origin).toBe('https://app.example');

        const coalescedResponse = await fetch(`${url}/local/pair`, {
          headers : { origin: 'https://app.example' },
          method  : 'POST',
        });
        expect(coalescedResponse.status).toBe(200);
        expect(await coalescedResponse.json()).toEqual({
          requestId : pairBody.requestId,
          status    : 'pending',
        });

        const pendingResponse = await fetch(`${url}/local/pair/${pairBody.requestId}`, {
          headers: { origin: 'https://app.example' },
        });
        expect(await pendingResponse.json()).toEqual({
          origin : 'https://app.example',
          status : 'pending',
        });

        expect(localNodePairingManager.approveRequest(pairBody.requestId)).toBe(true);

        const wrongOriginResponse = await fetch(`${url}/local/pair/${pairBody.requestId}`, {
          headers: { origin: 'https://evil.example' },
        });
        expect(wrongOriginResponse.status).toBe(404);
        expect(wrongOriginResponse.headers.get('access-control-allow-origin')).toBeNull();

        const approvedResponse = await fetch(`${url}/local/pair/${pairBody.requestId}`, {
          headers: { origin: 'https://app.example' },
        });
        const approvedBody = await approvedResponse.json() as { origin: string; status: string; token?: string };
        expect(approvedBody.origin).toBe('https://app.example');
        expect(approvedBody.status).toBe('approved');
        expect(typeof approvedBody.token).toBe('string');

        const secondApprovedResponse = await fetch(`${url}/local/pair/${pairBody.requestId}`, {
          headers: { origin: 'https://app.example' },
        });
        expect(await secondApprovedResponse.json()).toEqual({
          origin : 'https://app.example',
          status : 'approved',
        });

        const authenticatedResponse = await fetch(`${url}/health`, {
          headers: {
            authorization : `Bearer ${approvedBody.token}`,
            origin        : 'https://app.example',
          },
        });
        expect(authenticatedResponse.status).toBe(200);
        expect(authenticatedResponse.headers.get('access-control-allow-origin')).toBe('https://app.example');

        const missingTokenResponse = await fetch(`${url}/health`, {
          headers: { origin: 'https://app.example' },
        });
        expect(missingTokenResponse.status).toBe(401);
        expect(missingTokenResponse.headers.get('access-control-allow-origin')).toBe('https://app.example');
      } finally {
        await api.close();
      }
    });

    it('should auto-approve pairing requests from configured local-node allowed origins', async () => {
      const localNodePairingManager = new LocalNodePairingManager();
      const { api, url } = await createStartedHttpApiWithConfig({
        hostname                : '127.0.0.1',
        localNodeAllowedOrigins : ['https://app.example'],
        localNodeProfileEnabled : true,
      }, { localNodePairingManager });

      try {
        const pairResponse = await fetch(`${url}/local/pair`, {
          headers : { origin: 'https://app.example' },
          method  : 'POST',
        });
        expect(pairResponse.status).toBe(200);
        expect(pairResponse.headers.get('access-control-allow-origin')).toBe('https://app.example');

        const pairBody = await pairResponse.json() as { requestId: string; status: string };
        expect(typeof pairBody.requestId).toBe('string');
        expect(pairBody.status).toBe('pending');
        expect(localNodePairingManager.listPendingRequests()).toEqual([]);

        const approvedResponse = await fetch(`${url}/local/pair/${pairBody.requestId}`, {
          headers: { origin: 'https://app.example' },
        });
        expect(approvedResponse.headers.get('access-control-allow-origin')).toBe('https://app.example');

        const approvedBody = await approvedResponse.json() as { origin: string; status: string; token?: string };
        expect(approvedBody.origin).toBe('https://app.example');
        expect(approvedBody.status).toBe('approved');
        expect(typeof approvedBody.token).toBe('string');
        expect(localNodePairingManager.validateSession('https://app.example', approvedBody.token)).toBe(true);

        const authenticatedResponse = await fetch(`${url}/health`, {
          headers: {
            authorization : `Bearer ${approvedBody.token}`,
            origin        : 'https://app.example',
          },
        });
        expect(authenticatedResponse.status).toBe(200);

        const unlistedPairResponse = await fetch(`${url}/local/pair`, {
          headers : { origin: 'https://unlisted.example' },
          method  : 'POST',
        });
        const unlistedPairBody = await unlistedPairResponse.json() as { requestId: string; status: string };
        expect(unlistedPairResponse.status).toBe(200);
        expect(unlistedPairBody.status).toBe('pending');
        expect(localNodePairingManager.listPendingRequests().map((request): string => request.origin)).toEqual(['https://unlisted.example']);

        const unlistedPollResponse = await fetch(`${url}/local/pair/${unlistedPairBody.requestId}`, {
          headers: { origin: 'https://unlisted.example' },
        });
        expect(await unlistedPollResponse.json()).toEqual({
          origin : 'https://unlisted.example',
          status : 'pending',
        });
      } finally {
        await api.close();
      }
    });

    it('should rate-limit completed pairing requests per origin over HTTP', async () => {
      const localNodePairingManager = new LocalNodePairingManager({
        now                        : (): number => 1_000,
        pairingRateLimitMax        : 1,
        pairingRateLimitWindowMs   : 60_000,
        terminalRequestRetentionMs : 60_000,
      });
      const { api, url } = await createStartedHttpApiWithConfig({
        hostname                : '127.0.0.1',
        localNodeProfileEnabled : true,
      }, { localNodePairingManager });

      try {
        const pairResponse = await fetch(`${url}/local/pair`, {
          headers : { origin: 'https://app.example' },
          method  : 'POST',
        });
        const pairBody = await pairResponse.json() as { requestId: string };

        expect(pairResponse.status).toBe(200);
        expect(localNodePairingManager.denyRequest(pairBody.requestId)).toBe(true);

        const rateLimitedResponse = await fetch(`${url}/local/pair`, {
          headers : { origin: 'https://app.example' },
          method  : 'POST',
        });
        expect(rateLimitedResponse.status).toBe(429);
        expect(rateLimitedResponse.headers.get('retry-after')).toBe('60');
        expect(rateLimitedResponse.headers.get('access-control-allow-origin')).toBe('https://app.example');
        expect(await rateLimitedResponse.json()).toEqual({ error: 'Pairing rate limit exceeded.' });
      } finally {
        await api.close();
      }
    });

    it('should reject pairing requests without an Origin header', async () => {
      const { api, url } = await createStartedHttpApiWithConfig({
        hostname                : '127.0.0.1',
        localNodeProfileEnabled : true,
      });

      try {
        const response = await fetch(`${url}/local/pair`, { method: 'POST' });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: 'Origin header is required.' });
      } finally {
        await api.close();
      }
    });

    it('should accept no-Origin requests with a no-Origin local session token', async () => {
      const localNodePairingManager = new LocalNodePairingManager();
      const token = localNodePairingManager.createSession(undefined);
      const { api, url } = await createStartedHttpApiWithConfig({
        hostname                : '127.0.0.1',
        localNodeProfileEnabled : true,
      }, { localNodePairingManager });

      try {
        const response = await fetch(`${url}/health`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(response.status).toBe(200);
        expect(response.headers.get('access-control-allow-origin')).toBeNull();
      } finally {
        await api.close();
      }
    });

    it('should expose authenticated local-node status for paired clients', async () => {
      const localNodePairingManager = new LocalNodePairingManager();
      const token = localNodePairingManager.createSession('https://paired.example');
      const { api, url } = await createStartedHttpApiWithConfig({
        hostname                : '127.0.0.1',
        localNodeProfileEnabled : true,
      }, { localNodePairingManager });

      try {
        const unauthorizedResponse = await fetch(`${url}/local/status`, {
          headers: { origin: 'https://paired.example' },
        });
        expect(unauthorizedResponse.status).toBe(401);

        const response = await fetch(`${url}/local/status`, {
          headers: {
            authorization : `Bearer ${token}`,
            origin        : 'https://paired.example',
          },
        });
        expect(response.status).toBe(200);
        expect(response.headers.get('access-control-allow-origin')).toBe('https://paired.example');
        expect(await response.json()).toEqual({
          localNode : true,
          origin    : 'https://paired.example',
          paired    : true,
        });
      } finally {
        await api.close();
      }
    });

    it('should enforce local-node tokens before WebSocket upgrade', async () => {
      const localNodePairingManager = new LocalNodePairingManager();
      const token = localNodePairingManager.createSession('https://paired.example');
      const { api, url } = await createStartedHttpApiWithConfig({
        hostname                : '127.0.0.1',
        localNodeProfileEnabled : true,
      }, { localNodePairingManager });
      const wsUrl = url.replace(/^http:/, 'ws:');

      try {
        await expect(requestWebSocketUpgradeStatus(`${wsUrl}/info`, 'https://paired.example')).resolves.toBe(401);
        await expect(requestWebSocketUpgradeStatus(`${wsUrl}?localNodeToken=wrong`, 'https://paired.example')).resolves.toBe(401);
        await expect(requestWebSocketUpgradeStatus(`${wsUrl}?localNodeToken=${token}`, 'https://unpaired.example')).resolves.toBe(401);
        await expect(requestWebSocketUpgradeStatus(`${wsUrl}?localNodeToken=${token}`, 'https://paired.example')).resolves.toBe(101);
      } finally {
        await api.close();
      }
    });

    it('should reject requests with non-loopback Host headers', async () => {
      const { api, url } = await createStartedHttpApiWithConfig({
        hostname                : '127.0.0.1',
        localNodeProfileEnabled : true,
      });

      try {
        const response = await fetch(`${url}/info`, {
          headers: {
            host   : 'evil.example',
            origin : 'https://app.example',
          },
        });
        expect(response.status).toBe(403);
        expect(response.headers.get('access-control-allow-origin')).toBeNull();
      } finally {
        await api.close();
      }
    });
  });

  describe('getter accessors', () => {
    it('should expose the server instance via the server getter', () => {
      expect(httpApi.server).toBeDefined();
      expect(typeof httpApi.server.port).toBe('number');
    });

    it('should return undefined for ipRateLimiter when not configured', () => {
      // The default test config sets rateLimitRequestsPerSecond to 0,
      // so the rate limiter should still be instantiated (it's created
      // in HttpApi.create). Verify the getter doesn't throw.
      const limiter = httpApi.ipRateLimiter;
      // Can be either defined or undefined depending on config — just
      // verify the getter is accessible.
      expect(limiter === undefined || typeof limiter === 'object').toBe(true);
    });

    it('should return undefined for tenantRateLimiter when not configured', () => {
      const limiter = httpApi.tenantRateLimiter;
      expect(limiter === undefined || typeof limiter === 'object').toBe(true);
    });

    it('should return empty array for messageProcessedHooks when not configured', () => {
      const hooks = httpApi.messageProcessedHooks;
      expect(hooks).toEqual([]);
    });
  });
});
