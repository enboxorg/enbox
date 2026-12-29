import { TestDataGenerator } from '@enbox/dwn-sdk-js/testing';
import { DataStream, DwnConstant, DwnErrorCode, Encoder, Jws, Message, MessagesRead, RecordsRead } from '@enbox/dwn-sdk-js';
import { describe, expect, it, mock, spyOn } from 'bun:test';

import type { AdminStore } from '../src/admin/admin-store.js';
import type { RegistrationStore } from '../src/registration/registration-store.js';
import type { RequestContext } from '../src/lib/json-rpc-router.js';

import { capDataStreamAtDescriptorSize } from '../src/json-rpc-handlers/dwn/inbound-message.js';
import { DwnServerErrorCode } from '../src/dwn-error.js';
import { getTestDwn } from './test-dwn.js';
import { handleDwnProcessMessage } from '../src/json-rpc-handlers/dwn/process-message.js';
import { JsonRpcRouter } from '../src/lib/json-rpc-router.js';
import { RateLimiter } from '../src/rate-limiter.js';
import { createJsonRpcRequest, JsonRpcErrorCodes } from '@enbox/dwn-clients';
import { createRecordsWriteMessage, createSpyByteStream } from './utils.js';

describe('handleDwnProcessMessage', () => {
  it('returns a JSON RPC Success Response when DWN returns a 2XX status code', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();

    // Construct a well-formed DWN Request that will be successfully processed.
    const { recordsWrite, dataStream } = await createRecordsWriteMessage(alice);
    const requestId = crypto.randomUUID();
    const dwnRequest = createJsonRpcRequest(requestId, 'dwn.processMessage', {
      message : recordsWrite.toJSON(),
      target  : alice.did,
    });

    const { dwn } = await getTestDwn();
    await TestDataGenerator.installDefaultTestModule(dwn, alice);
    const context: RequestContext = { dwn, transport: 'http', dataStream };

    const { jsonRpcResponse } = await handleDwnProcessMessage(
      dwnRequest,
      context,
    );

    expect(jsonRpcResponse.error).toBeUndefined();
    const { reply } = jsonRpcResponse.result;
    expect(reply.status.code).toBe(202);
    expect(reply.status.detail).toBe('Accepted');
    await dwn.close();
  });

  it('returns a JSON RPC Success Response when DWN returns a 4XX/5XX status code', async () => {
    // Construct a DWN Request that is missing the descriptor `method` property to ensure
    // that `dwn.processMessage()` will return an error status.
    const requestId = crypto.randomUUID();
    const dwnRequest = createJsonRpcRequest(requestId, 'dwn.processMessage', {
      message: {
        descriptor: { interface: 'Records' },
      },
      target: 'did:key:abc1234',
    });

    const { dwn } = await getTestDwn();
    const context: RequestContext = { dwn, transport: 'http' };

    const { jsonRpcResponse } = await handleDwnProcessMessage(
      dwnRequest,
      context,
    );

    expect(jsonRpcResponse.error).toBeUndefined();
    const { reply } = jsonRpcResponse.result;
    expect(reply.status.code).toBe(400);
    expect(reply.status.detail).toBeDefined();
    expect(reply.data).toBeUndefined();
    expect(reply.entries).toBeUndefined();
    await dwn.close();
  });

  it('should extract data stream from DWN response and return it as a separate property in the JSON RPC response for RecordsRead', async () => {
    // scenario: Write a record with some data, and then read the record to get the data back
    const alice = await TestDataGenerator.generateDidKeyPersona();

    // Write a record to later read
    const { recordsWrite, dataStream, dataBytes } = await TestDataGenerator.generateRecordsWrite({ author: alice });
    const requestId = crypto.randomUUID();
    const dwnRequest = createJsonRpcRequest(requestId, 'dwn.processMessage', {
      message : recordsWrite.toJSON(),
      target  : alice.did,
    });

    const { dwn } = await getTestDwn();
    await TestDataGenerator.installDefaultTestModule(dwn, alice);
    const context: RequestContext = { dwn, transport: 'http', dataStream };

    const { jsonRpcResponse } = await handleDwnProcessMessage(
      dwnRequest,
      context,
    );

    expect(jsonRpcResponse.error).toBeUndefined();
    const { reply } = jsonRpcResponse.result;
    expect(reply.status.code).toBe(202);


    // Read the record to get the data back
    const readRequestId = crypto.randomUUID();
    const recordsRead = await RecordsRead.create({
      signer : Jws.createSigner(alice),
      filter : { recordId: recordsWrite.message.recordId },
    });

    const readRequest = createJsonRpcRequest(readRequestId, 'dwn.processMessage', {
      message : recordsRead.toJSON(),
      target  : alice.did,
    });

    const { jsonRpcResponse: recordsReadResponse, dataStream: responseDataStream } = await handleDwnProcessMessage(readRequest, { dwn, transport: 'http' });
    expect(recordsReadResponse.error).toBeUndefined();
    const { reply: readReply } = recordsReadResponse.result;
    expect(readReply.status.code).toBe(200);
    expect(responseDataStream).toBeDefined();

    // Compare the data stream bytes to ensure they are the same
    const responseDataBytes = await DataStream.toBytes(responseDataStream!);
    expect(responseDataBytes).toEqual(dataBytes);

    const cancel = mock(() => {});
    const websocketData = new ReadableStream<Uint8Array>({ cancel });
    spyOn(dwn, 'processMessage').mockResolvedValue({
      entry: {
        data         : websocketData,
        recordsWrite : recordsWrite.message,
      },
      status: { code: 200, detail: 'OK' },
    });
    const websocketResponse = await handleDwnProcessMessage(readRequest, { dwn, transport: 'ws' });
    expect(websocketResponse.jsonRpcResponse.result.reply.status.code).toBe(200);
    expect(websocketResponse.dataStream).toBeUndefined();
    expect(cancel).toHaveBeenCalledTimes(1);
    await dwn.close();
  });

  it('should return inline encodedData over ws for <= 30 KB RecordsRead, omit data for > 30 KB, and keep HTTP streaming', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const { dwn } = await getTestDwn();
    await TestDataGenerator.installDefaultTestModule(dwn, alice);

    try {
      const smallBytes = TestDataGenerator.randomBytes(256);
      const smallWrite = await TestDataGenerator.generateRecordsWrite({ author: alice, data: smallBytes });
      const smallWriteRes = await handleDwnProcessMessage(
        createJsonRpcRequest(crypto.randomUUID(), 'dwn.processMessage', {
          message : smallWrite.recordsWrite.toJSON(),
          target  : alice.did,
        }),
        { dwn, transport: 'http', dataStream: smallWrite.dataStream },
      );
      expect(smallWriteRes.jsonRpcResponse.result.reply.status.code).toBe(202);

      const emptyWrite = await TestDataGenerator.generateRecordsWrite({ author: alice, data: new Uint8Array(0) });
      const emptyWriteRes = await handleDwnProcessMessage(
        createJsonRpcRequest(crypto.randomUUID(), 'dwn.processMessage', {
          message : emptyWrite.recordsWrite.toJSON(),
          target  : alice.did,
        }),
        { dwn, transport: 'http', dataStream: emptyWrite.dataStream },
      );
      expect(emptyWriteRes.jsonRpcResponse.result.reply.status.code).toBe(202);

      const largeBytes = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 1);
      const largeWrite = await TestDataGenerator.generateRecordsWrite({ author: alice, data: largeBytes });
      const largeWriteRes = await handleDwnProcessMessage(
        createJsonRpcRequest(crypto.randomUUID(), 'dwn.processMessage', {
          message : largeWrite.recordsWrite.toJSON(),
          target  : alice.did,
        }),
        { dwn, transport: 'http', dataStream: largeWrite.dataStream },
      );
      expect(largeWriteRes.jsonRpcResponse.result.reply.status.code).toBe(202);

      const dataStoreGetSpy = spyOn(dwn.storage.dataStore, 'get');

      const smallRead = await RecordsRead.create({
        signer : Jws.createSigner(alice),
        filter : { recordId: smallWrite.message.recordId },
      });
      const smallReadRequest = createJsonRpcRequest(crypto.randomUUID(), 'dwn.processMessage', {
        message : smallRead.toJSON(),
        target  : alice.did,
      });

      const wsSmallRes = await handleDwnProcessMessage(smallReadRequest, { dwn, transport: 'ws' });
      expect(wsSmallRes.jsonRpcResponse.error).toBeUndefined();
      expect(wsSmallRes.dataStream).toBeUndefined();
      expect(wsSmallRes.jsonRpcResponse.result.reply.status.code).toBe(200);
      expect(wsSmallRes.jsonRpcResponse.result.reply.entry.recordsWrite).toEqual(smallWrite.message);
      expect(wsSmallRes.jsonRpcResponse.result.reply.entry.encodedData).toBe(Encoder.bytesToBase64Url(smallBytes));
      expect(wsSmallRes.jsonRpcResponse.result.reply.entry.data).toBeUndefined();
      expect(dataStoreGetSpy).toHaveBeenCalledTimes(0);

      const emptyRead = await RecordsRead.create({
        signer : Jws.createSigner(alice),
        filter : { recordId: emptyWrite.message.recordId },
      });
      const wsEmptyRes = await handleDwnProcessMessage(
        createJsonRpcRequest(crypto.randomUUID(), 'dwn.processMessage', {
          message : emptyRead.toJSON(),
          target  : alice.did,
        }),
        { dwn, transport: 'ws' },
      );
      expect(wsEmptyRes.jsonRpcResponse.error).toBeUndefined();
      expect(wsEmptyRes.dataStream).toBeUndefined();
      expect(wsEmptyRes.jsonRpcResponse.result.reply.status.code).toBe(200);
      expect(wsEmptyRes.jsonRpcResponse.result.reply.entry.encodedData).toBe('');
      expect(wsEmptyRes.jsonRpcResponse.result.reply.entry.data).toBeUndefined();
      expect(dataStoreGetSpy).toHaveBeenCalledTimes(0);

      const largeRead = await RecordsRead.create({
        signer : Jws.createSigner(alice),
        filter : { recordId: largeWrite.message.recordId },
      });
      const largeReadRequest = createJsonRpcRequest(crypto.randomUUID(), 'dwn.processMessage', {
        message : largeRead.toJSON(),
        target  : alice.did,
      });

      const wsLargeRes = await handleDwnProcessMessage(largeReadRequest, { dwn, transport: 'ws' });
      expect(wsLargeRes.jsonRpcResponse.error).toBeUndefined();
      expect(wsLargeRes.dataStream).toBeUndefined();
      expect(wsLargeRes.jsonRpcResponse.result.reply.status.code).toBe(200);
      expect(wsLargeRes.jsonRpcResponse.result.reply.entry.recordsWrite).toEqual(largeWrite.message);
      expect(wsLargeRes.jsonRpcResponse.result.reply.entry.encodedData).toBeUndefined();
      expect(wsLargeRes.jsonRpcResponse.result.reply.entry.data).toBeUndefined();
      expect(dataStoreGetSpy).toHaveBeenCalledTimes(0);

      // HTTP transport continues to stream record data via response.dataStream for both small and large records.
      const httpSmallRes = await handleDwnProcessMessage(smallReadRequest, { dwn, transport: 'http' });
      expect(httpSmallRes.jsonRpcResponse.error).toBeUndefined();
      expect(httpSmallRes.jsonRpcResponse.result.reply.status.code).toBe(200);
      expect(httpSmallRes.jsonRpcResponse.result.reply.entry.encodedData).toBeUndefined();
      expect(httpSmallRes.jsonRpcResponse.result.reply.entry.data).toBeUndefined();
      expect(httpSmallRes.dataStream).toBeDefined();
      expect(await DataStream.toBytes(httpSmallRes.dataStream!)).toEqual(smallBytes);

      const httpLargeRes = await handleDwnProcessMessage(largeReadRequest, { dwn, transport: 'http' });
      expect(httpLargeRes.jsonRpcResponse.error).toBeUndefined();
      expect(httpLargeRes.jsonRpcResponse.result.reply.status.code).toBe(200);
      expect(httpLargeRes.jsonRpcResponse.result.reply.entry.encodedData).toBeUndefined();
      expect(httpLargeRes.jsonRpcResponse.result.reply.entry.data).toBeUndefined();
      expect(httpLargeRes.dataStream).toBeDefined();
      expect(await DataStream.toBytes(httpLargeRes.dataStream!)).toEqual(largeBytes);
      expect(dataStoreGetSpy).toHaveBeenCalledTimes(1);
    } finally {
      await dwn.close();
    }
  });

  it('should extract data stream from DWN response and return it as a separate property in the JSON RPC response for MessagesRead', async () => {
    // scenario: Write a record with some data, and then read the message to get the data back

    const alice = await TestDataGenerator.generateDidKeyPersona();

    // Create a record to read
    const { recordsWrite, dataStream, dataBytes } = await TestDataGenerator.generateRecordsWrite({ author: alice });
    const requestId = crypto.randomUUID();
    const dwnRequest = createJsonRpcRequest(requestId, 'dwn.processMessage', {
      message : recordsWrite.toJSON(),
      target  : alice.did,
    });

    const { dwn } = await getTestDwn();
    await TestDataGenerator.installDefaultTestModule(dwn, alice);
    const context: RequestContext = { dwn, transport: 'http', dataStream };

    const { jsonRpcResponse } = await handleDwnProcessMessage(
      dwnRequest,
      context,
    );

    expect(jsonRpcResponse.error).toBeUndefined();
    const { reply } = jsonRpcResponse.result;
    expect(reply.status.code).toBe(202);

    const messageCid = await Message.getCid(recordsWrite.message);

    // read the message
    const readRequestId = crypto.randomUUID();
    const messageRead = await MessagesRead.create({
      signer: Jws.createSigner(alice),
      messageCid,
    });

    const readRequest = createJsonRpcRequest(readRequestId, 'dwn.processMessage', {
      message : messageRead.toJSON(),
      target  : alice.did,
    });

    const { jsonRpcResponse: recordsReadResponse, dataStream: responseDataStream } = await handleDwnProcessMessage(readRequest, { dwn, transport: 'http' });
    expect(recordsReadResponse.error).toBeUndefined();
    const { reply: readReply } = recordsReadResponse.result;
    expect(readReply.status.code).toBe(200);
    expect(responseDataStream).toBeDefined();

    // Compare the data stream bytes to ensure they are the same
    const responseDataBytes = await DataStream.toBytes(responseDataStream!);
    expect(responseDataBytes).toEqual(dataBytes);
    await dwn.close();
  });

  it('should fail if no subscriptionRequest context exists for a `Subscribe` message', async () => {
    const requestId = crypto.randomUUID();
    const dwnRequest = createJsonRpcRequest(requestId, 'dwn.processMessage', {
      message: {
        descriptor: { interface: 'Records', method: 'Subscribe' },
      },
      target: 'did:key:abc1234',
    });

    const { dwn } = await getTestDwn();
    const context: RequestContext = { dwn, transport: 'ws' };

    const { jsonRpcResponse } = await handleDwnProcessMessage(
      dwnRequest,
      context,
    );

    expect(jsonRpcResponse.error).toBeDefined();
    expect(jsonRpcResponse.error.code).toBe(JsonRpcErrorCodes.InvalidRequest);
    expect(jsonRpcResponse.error.message).toBe('subscribe methods must contain a subscriptionRequest context');
    await dwn.close();
  });

  it('should fail on http requests for a `Subscribe` message', async () => {
    const requestId = crypto.randomUUID();
    const dwnRequest = createJsonRpcRequest(requestId, 'dwn.processMessage', {
      message: {
        descriptor: { interface: 'Records', method: 'Subscribe' },
      },
      target: 'did:key:abc1234',
    });

    const { dwn } = await getTestDwn();
    const context: RequestContext = { dwn, transport: 'http', subscriptionRequest: { id: 'test' } };

    const { jsonRpcResponse } = await handleDwnProcessMessage(
      dwnRequest,
      context,
    );

    expect(jsonRpcResponse.error).toBeDefined();
    expect(jsonRpcResponse.error.code).toBe(JsonRpcErrorCodes.InvalidParams);
    expect(jsonRpcResponse.error.message).toBe('subscriptions are not supported via http');
    await dwn.close();
  });

  it('should return a JsonRpc Internal Error for an unexpected thrown error within the handler', async () => {
    const requestId = crypto.randomUUID();
    const dwnRequest = createJsonRpcRequest(requestId, 'dwn.processMessage', {
      message: {
        descriptor: { interface: 'Records' },
      },
      target: 'did:key:abc1234',
    });

    const { dwn } = await getTestDwn();
    spyOn(dwn, 'processMessage').mockImplementation(() => {
      throw new Error('unexpected error');
    });
    const context: RequestContext = { dwn, transport: 'http' };

    const { jsonRpcResponse } = await handleDwnProcessMessage(
      dwnRequest,
      context,
    );

    expect(jsonRpcResponse.error).toBeDefined();
    expect(jsonRpcResponse.error.code).toBe(JsonRpcErrorCodes.InternalError);
    // The handler returns a generic message instead of the raw error to avoid leaking internals.
    expect(jsonRpcResponse.error.message).toBe('an unexpected error occurred while processing the message');
    await dwn.close();
  });

  it('should reject when per-tenant rate limit is exceeded', async () => {
    const rateLimiter = new RateLimiter({ refillRate: 10, maxTokens: 1 });
    try {
      const { dwn } = await getTestDwn();
      const context: RequestContext = {
        dwn,
        transport         : 'http',
        tenantRateLimiter : rateLimiter,
      };

      // First request consumes the one available token.
      const dwnRequest1 = createJsonRpcRequest(crypto.randomUUID(), 'dwn.processMessage', {
        message : { descriptor: { interface: 'Records', method: 'Query', messageTimestamp: new Date().toISOString(), filter: {} } },
        target  : 'did:key:rate-limited',
      });
      await handleDwnProcessMessage(dwnRequest1, context);

      // Second request should be rate-limited.
      const dwnRequest2 = createJsonRpcRequest(crypto.randomUUID(), 'dwn.processMessage', {
        message : { descriptor: { interface: 'Records', method: 'Query', messageTimestamp: new Date().toISOString(), filter: {} } },
        target  : 'did:key:rate-limited',
      });
      const { jsonRpcResponse } = await handleDwnProcessMessage(dwnRequest2, context);

      expect(jsonRpcResponse.error).toBeDefined();
      expect(jsonRpcResponse.error.code).toBe(JsonRpcErrorCodes.TooManyRequests);
      expect(jsonRpcResponse.error.message).toContain(DwnServerErrorCode.RateLimitExceeded);
      expect(jsonRpcResponse.error.message).toContain('retry after');
      expect(jsonRpcResponse.error.data).toHaveProperty('retryAfterSec');
      expect(jsonRpcResponse.error.data.retryAfterSec).toBeGreaterThan(0);
      await dwn.close();
    } finally {
      rateLimiter.destroy();
    }
  });

  it('should reject RecordsWrite when message quota is exceeded', async () => {
    const { dwn } = await getTestDwn();

    // Create a mock admin store that reports the tenant already has messages.
    const mockAdminStore = {
      getTenantMessageCount : async (): Promise<number> => 10,
      getTenantStorageSize  : async (): Promise<number> => 0,
    } as unknown as AdminStore;

    const context: RequestContext = {
      dwn,
      transport  : 'http',
      adminStore : mockAdminStore,
      config     : { quotaMaxMessages: 5, quotaMaxStorageBytes: 0 } as any,
    };

    const dwnRequest = createJsonRpcRequest(crypto.randomUUID(), 'dwn.processMessage', {
      message: {
        descriptor: {
          interface        : 'Records',
          method           : 'Write',
          messageTimestamp : new Date().toISOString(),
          dataSize         : 100,
          dataCid          : 'cid-test',
          dataFormat       : 'application/octet-stream',
        },
      },
      target: 'did:key:quota-test',
    });

    const { jsonRpcResponse } = await handleDwnProcessMessage(dwnRequest, context);

    expect(jsonRpcResponse.id).toBe(dwnRequest.id);
    expect(jsonRpcResponse.error).toBeDefined();
    expect(jsonRpcResponse.error.message).toContain(DwnServerErrorCode.TenantMessageQuotaExceeded);
    expect(jsonRpcResponse.error.data).toEqual({ code: DwnServerErrorCode.TenantMessageQuotaExceeded });
    await dwn.close();
  });

  it('should reject RecordsWrite when storage quota is exceeded', async () => {
    const { dwn } = await getTestDwn();

    const mockAdminStore = {
      getTenantMessageCount : async (): Promise<number> => 0,
      getTenantStorageSize  : async (): Promise<number> => 900,
    } as unknown as AdminStore;

    const context: RequestContext = {
      dwn,
      transport  : 'http',
      adminStore : mockAdminStore,
      config     : { quotaMaxMessages: 0, quotaMaxStorageBytes: 1000 } as any,
    };

    const dwnRequest = createJsonRpcRequest(crypto.randomUUID(), 'dwn.processMessage', {
      message: {
        descriptor: {
          interface        : 'Records',
          method           : 'Write',
          messageTimestamp : new Date().toISOString(),
          dataSize         : 200,
          dataCid          : 'cid-storage',
          dataFormat       : 'application/octet-stream',
        },
      },
      target: 'did:key:storage-quota',
    });

    const { jsonRpcResponse } = await handleDwnProcessMessage(dwnRequest, context);

    expect(jsonRpcResponse.id).toBe(dwnRequest.id);
    expect(jsonRpcResponse.error).toBeDefined();
    expect(jsonRpcResponse.error.message).toContain(DwnServerErrorCode.TenantStorageQuotaExceeded);
    expect(jsonRpcResponse.error.data).toEqual({ code: DwnServerErrorCode.TenantStorageQuotaExceeded });
    await dwn.close();
  });

  it('should use per-tenant quota override when available', async () => {
    const { dwn } = await getTestDwn();

    const mockAdminStore = {
      getTenantMessageCount : async (): Promise<number> => 3,
      getTenantStorageSize  : async (): Promise<number> => 0,
    } as unknown as AdminStore;

    const mockRegistrationStore = {
      getQuota: async (): Promise<{ did: string; maxMessages: number; maxStorageBytes: number }> => ({
        did             : 'did:key:override',
        maxMessages     : 2,
        maxStorageBytes : 0,
      }),
    } as unknown as RegistrationStore;

    const context: RequestContext = {
      dwn,
      transport         : 'http',
      adminStore        : mockAdminStore,
      registrationStore : mockRegistrationStore,
      config            : { quotaMaxMessages: 100, quotaMaxStorageBytes: 0 } as any,
    };

    const dwnRequest = createJsonRpcRequest(crypto.randomUUID(), 'dwn.processMessage', {
      message: {
        descriptor: {
          interface        : 'Records',
          method           : 'Write',
          messageTimestamp : new Date().toISOString(),
          dataSize         : 10,
          dataCid          : 'cid-override',
          dataFormat       : 'application/octet-stream',
        },
      },
      target: 'did:key:override',
    });

    const { jsonRpcResponse } = await handleDwnProcessMessage(dwnRequest, context);

    // Per-tenant quota is 2, tenant has 3 messages -> should be rejected.
    expect(jsonRpcResponse.id).toBe(dwnRequest.id);
    expect(jsonRpcResponse.error).toBeDefined();
    expect(jsonRpcResponse.error.message).toContain(DwnServerErrorCode.TenantMessageQuotaExceeded);
    await dwn.close();
  });

  it('should skip quota enforcement when both quotas are 0 (unlimited)', async () => {
    const { dwn } = await getTestDwn();

    const mockAdminStore = {
      getTenantMessageCount : async (): Promise<number> => 999,
      getTenantStorageSize  : async (): Promise<number> => 999999,
    } as unknown as AdminStore;

    const context: RequestContext = {
      dwn,
      transport  : 'http',
      adminStore : mockAdminStore,
      config     : { quotaMaxMessages: 0, quotaMaxStorageBytes: 0 } as any,
    };

    // Even though the tenant has 999 messages and 999999 bytes, the quota is
    // unlimited (0/0), so the request should NOT be rejected by the quota check.
    const dwnRequest = createJsonRpcRequest(crypto.randomUUID(), 'dwn.processMessage', {
      message: {
        descriptor: {
          interface        : 'Records',
          method           : 'Write',
          messageTimestamp : new Date().toISOString(),
          dataSize         : 100,
          dataCid          : 'cid-unlimited',
          dataFormat       : 'application/octet-stream',
        },
      },
      target: 'did:key:unlimited-quota',
    });

    const { jsonRpcResponse } = await handleDwnProcessMessage(dwnRequest, context);

    // Should NOT contain any quota error. DWN will return its own validation error (400).
    if (jsonRpcResponse.error) {
      expect(jsonRpcResponse.error.message).not.toContain('Quota');
      expect(jsonRpcResponse.error.message).not.toContain(DwnServerErrorCode.TenantMessageQuotaExceeded);
      expect(jsonRpcResponse.error.message).not.toContain(DwnServerErrorCode.TenantStorageQuotaExceeded);
    }
    await dwn.close();
  });

  it('should allow RecordsWrite when quota is not exceeded', async () => {
    const { dwn } = await getTestDwn();

    const mockAdminStore = {
      getTenantMessageCount : async (): Promise<number> => 1,
      getTenantStorageSize  : async (): Promise<number> => 100,
    } as unknown as AdminStore;

    const context: RequestContext = {
      dwn,
      transport  : 'http',
      adminStore : mockAdminStore,
      config     : { quotaMaxMessages: 100, quotaMaxStorageBytes: 10000 } as any,
    };

    // This request has invalid message format, so DWN will reject it with 400,
    // but importantly the quota check should NOT reject it (quota allows it).
    const dwnRequest = createJsonRpcRequest(crypto.randomUUID(), 'dwn.processMessage', {
      message: {
        descriptor: {
          interface        : 'Records',
          method           : 'Write',
          messageTimestamp : new Date().toISOString(),
          dataSize         : 10,
          dataCid          : 'cid-ok',
          dataFormat       : 'application/octet-stream',
        },
      },
      target: 'did:key:quota-ok',
    });

    const { jsonRpcResponse } = await handleDwnProcessMessage(dwnRequest, context);

    // Should NOT contain quota error — DWN will return its own error (400 for bad message).
    if (jsonRpcResponse.error) {
      expect(jsonRpcResponse.error.message).not.toContain('Quota');
    }
    await dwn.close();
  });

  it('rejects RecordsWrite declaring dataSize above maxRecordDataSize pre-dispatch and cancels the stream', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const { recordsWrite } = await createRecordsWriteMessage(alice, { data: new Uint8Array(16).fill(1) });
    const { dwn } = await getTestDwn();
    const processSpy = spyOn(dwn, 'processMessage');
    const spy = createSpyByteStream([new Uint8Array(16).fill(1)]);

    const request = createJsonRpcRequest('oversized-1', 'dwn.processMessage', {
      message : recordsWrite.toJSON(),
      target  : alice.did,
    });
    const { jsonRpcResponse, httpStatus } = await handleDwnProcessMessage(request, {
      dwn,
      transport  : 'http',
      dataStream : spy.stream,
      config     : { maxRecordDataSize: 8 } as any,
    });

    expect(httpStatus).toBe(400);
    expect(jsonRpcResponse.error?.code).toBe(JsonRpcErrorCodes.InvalidParams);
    expect(jsonRpcResponse.error?.message).toContain('exceeds max record data size');
    expect(processSpy).toHaveBeenCalledTimes(0);
    expect(spy.getPulls()).toBe(0);
    expect(spy.isCancelled()).toBe(true);
    await dwn.close();
  });

  it('caps inbound RecordsWrite stream at descriptor.dataSize and cancels upstream on overrun', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const declared = new Uint8Array([1, 2, 3, 4]);
    const { recordsWrite } = await createRecordsWriteMessage(alice, { data: declared });
    const { dwn } = await getTestDwn();
    await TestDataGenerator.installDefaultTestModule(dwn, alice);

    const spy = createSpyByteStream([declared, new Uint8Array([9]), new Uint8Array([10])]);
    const { jsonRpcResponse } = await handleDwnProcessMessage(
      createJsonRpcRequest('overrun-1', 'dwn.processMessage', {
        message : recordsWrite.toJSON(),
        target  : alice.did,
      }),
      {
        dwn,
        transport  : 'http',
        dataStream : spy.stream,
        config     : { maxRecordDataSize: 100 } as any,
      },
    );

    expect(jsonRpcResponse.error).toBeUndefined();
    expect(jsonRpcResponse.result.reply.status.code).toBe(400);
    expect(jsonRpcResponse.result.reply.status.detail).toContain(DwnErrorCode.RecordsWriteDataSizeMismatch);
    expect(spy.isCancelled()).toBe(true);
    expect(spy.getPulls()).toBe(2);

    // Falls back to maxRecordDataSize when a stream is attached without a valid numeric descriptor.dataSize.
    const fallback = createSpyByteStream([new Uint8Array(6)]);
    const cappedFallback = capDataStreamAtDescriptorSize(
      { descriptor: { interface: 'Records', method: 'Query' } } as any,
      fallback.stream,
      4,
    )!;
    await expect(DataStream.toBytes(cappedFallback)).rejects.toThrow(DwnErrorCode.RecordsWriteDataSizeMismatch);
    expect(fallback.isCancelled()).toBe(true);
    await dwn.close();
  });

  it('rejects malformed params shapes with InvalidParams and guards JsonRpcRouter against non-object envelopes', async () => {
    const { dwn } = await getTestDwn();
    const context: RequestContext = { dwn, transport: 'http' };

    for (const badParams of [undefined, null, [], 'bad', {}, { target: 123, message: { descriptor: {} } }, { target: 'did:key:a' }, { target: 'did:key:a', message: null }, { target: 'did:key:a', message: {} }]) {
      const { jsonRpcResponse, httpStatus } = await handleDwnProcessMessage(
        createJsonRpcRequest('bad-params', 'dwn.processMessage', badParams),
        context,
      );
      expect(httpStatus).toBe(400);
      expect(jsonRpcResponse.id).toBe('bad-params');
      expect(jsonRpcResponse.error?.code).toBe(JsonRpcErrorCodes.InvalidParams);
    }

    const router = new JsonRpcRouter();
    for (const nonObject of [null, [], 'str', 42]) {
      const { jsonRpcResponse, httpStatus } = await router.handle(nonObject as any, context);
      expect(httpStatus).toBe(400);
      expect(jsonRpcResponse.error?.code).toBe(JsonRpcErrorCodes.BadRequest);
    }

    const { jsonRpcResponse: badMethodRes, httpStatus: badMethodStatus } = await router.handle(
      { jsonrpc: '2.0', id: 'bad-method', method: 123 } as any,
      context,
    );
    expect(badMethodStatus).toBe(400);
    expect(badMethodRes.id).toBe('bad-method');
    expect(badMethodRes.error?.code).toBe(JsonRpcErrorCodes.InvalidRequest);

    for (const invalidId of [true, {}, [], Number.NaN, Number.POSITIVE_INFINITY]) {
      const res = await router.handle({ jsonrpc: '2.0', id: invalidId, method: 'rpc.ping' } as any, context);
      expect(res.httpStatus).toBe(400);
      expect(res.jsonRpcResponse.id).toBeNull();
      expect(res.jsonRpcResponse.error?.code).toBe(JsonRpcErrorCodes.InvalidRequest);
    }

    // Omitted id falls back to a generated UUID rather than failing validation.
    const omittedIdRes = await router.handle({ jsonrpc: '2.0', method: 'unknown.method' } as any, context);
    expect(omittedIdRes.httpStatus).toBe(400);
    expect(typeof omittedIdRes.jsonRpcResponse.id).toBe('string');
    expect(omittedIdRes.jsonRpcResponse.error?.code).toBe(JsonRpcErrorCodes.MethodNotFound);
    await dwn.close();
  });

  it('cancels the capped inbound data stream when dwn.processMessage throws mid-read', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const { recordsWrite } = await createRecordsWriteMessage(alice, { data: new Uint8Array([1, 2, 3, 4]) });
    const { dwn } = await getTestDwn();
    const spy = createSpyByteStream([new Uint8Array([1, 2]), new Uint8Array([3, 4])]);

    spyOn(dwn, 'processMessage').mockImplementation(async (_target, _message, options) => {
      const reader = options!.dataStream!.getReader();
      await reader.read();
      reader.releaseLock();
      throw new Error('simulated mid-read failure');
    });

    const { jsonRpcResponse } = await handleDwnProcessMessage(
      createJsonRpcRequest('mid-read-err', 'dwn.processMessage', {
        message : recordsWrite.toJSON(),
        target  : alice.did,
      }),
      { dwn, transport: 'http', dataStream: spy.stream, config: { maxRecordDataSize: 100 } as any },
    );

    expect(jsonRpcResponse.error?.code).toBe(JsonRpcErrorCodes.InternalError);
    expect(spy.getPulls()).toBe(1);
    expect(spy.isCancelled()).toBe(true);
    await dwn.close();
  });
});
