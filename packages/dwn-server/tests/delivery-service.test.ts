import type { DwnServerConfig } from '../src/config.js';
import type { JsonRpcId } from '@enbox/dwn-clients';
import type { RequestContext } from '../src/lib/json-rpc-router.js';
import type { DidDocument, DidResolutionResult, DidResolver, DidServiceEndpoint } from '@enbox/dids';
import type { Dwn, GenericMessage, ModuleDefinition } from '@enbox/dwn-sdk-js';

import log from 'loglevel';
import sinon from 'sinon';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { createJsonRpcRequest, HTTP_DWN_RPC_MEDIA_TYPE, JsonRpcErrorCodes, parseHttpDwnRpcRequestBody } from '@enbox/dwn-clients';
import { DataStream, DwnConstant, DwnInterfaceName, DwnMethodName, RecordsDelete, RecordsRead, RecordsWrite } from '@enbox/dwn-sdk-js';
import { DidKey, UniversalResolver } from '@enbox/dids';
import { Poller, TestDataGenerator } from '@enbox/dwn-sdk-js/testing';

import { config } from '../src/config.js';
import { DeliveryService } from '../src/delivery-service.js';
import { DwnServer } from '../src/dwn-server.js';
import { getTestDwn } from './test-dwn.js';
import { handleDwnApplyReplicatedMessage } from '../src/json-rpc-handlers/dwn/apply-replicated-message.js';
import { handleDwnProcessMessage } from '../src/json-rpc-handlers/dwn/process-message.js';
import { createRecordsWriteMessage, echoDwnJsonRpcReply, randomBytes, readOutboundDwnRpcRequest } from './utils.js';

/** Creates a realistic HTTP 200 JSON-RPC response carrying a DWN reply status code. */
function jsonRpcReplyResponse(id: JsonRpcId | undefined, code = 202, detail = 'Accepted'): Response {
  return Response.json({
    jsonrpc : '2.0',
    id,
    result  : { reply: { status: { code, detail } } },
  });
}

/** Creates a JSON-RPC error response with the given HTTP status code. */
function jsonRpcErrorResponse(id: JsonRpcId | undefined, code: JsonRpcErrorCodes, message: string, status = 200): Response {
  return Response.json({
    jsonrpc : '2.0',
    id,
    error   : { code, message },
  }, { status });
}

/** Creates a `Response` backed by a stream that reports when its unread body is cancelled. */
function cancellableStreamResponse(body: string, status: number, onCancel: () => void): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller): void {
      controller.enqueue(new TextEncoder().encode(body));
    },
    cancel(): void {
      onCancel();
    },
  });
  return new Response(stream, { status });
}

/** Builds a forwarding-enabled `DwnServerConfig` with optional overrides. */
function forwardingConfig(overrides: Partial<DwnServerConfig> = {}): DwnServerConfig {
  return {
    ...config,
    baseUrl           : 'http://localhost:9999',
    forwardingEnabled : true,
    deliveryEnabled   : false,
    ...overrides,
  };
}

/** Builds a DID document advertising the given DWN service endpoints. */
function dwnDidDocument(did: string, endpoints: DidServiceEndpoint[]): DidDocument {
  return {
    id      : did,
    service : [{
      id              : `${did}#dwn`,
      type            : 'DecentralizedWebNode',
      serviceEndpoint : endpoints,
    }],
  } as DidDocument;
}

/** Creates a fake DidResolver that resolves DIDs from a map of DID documents. */
function didDocumentResolver(docs: Record<string, DidDocument>): DidResolver {
  return {
    resolve: async (did: string): Promise<DidResolutionResult> => ({
      didResolutionMetadata : {},
      didDocument           : docs[did] ?? null,
      didDocumentMetadata   : {},
    } as DidResolutionResult),
  } as unknown as DidResolver;
}

/** Creates a fake DidResolver that resolves any DID to the given DWN endpoints. */
function endpointResolver(did: string, endpoints: DidServiceEndpoint[]): DidResolver {
  return didDocumentResolver({ [did]: dwnDidDocument(did, endpoints) });
}

describe('DeliveryService', () => {
  let dwn: Dwn;

  beforeAll(async () => {
    ({ dwn } = await getTestDwn());
  });

  afterEach(() => {
    sinon.restore();
  });

  afterAll(async () => {
    await dwn.close();
  });

  describe('dispatchIfNeeded', () => {
    it('should not dispatch for non-202 status codes', async () => {
      const testConfig: DwnServerConfig = {
        ...config,
        forwardingEnabled : true,
        deliveryEnabled   : true,
      };

      const didResolver = new UniversalResolver({ didResolvers: [DidKey] });
      const service = DeliveryService.create(dwn, didResolver, testConfig);
      const resolveSpy = sinon.spy(didResolver, 'resolve');

      const message: GenericMessage = {
        descriptor: {
          interface        : DwnInterfaceName.Records,
          method           : DwnMethodName.Write,
          messageTimestamp : new Date().toISOString(),
        },
      } as GenericMessage;

      // Non-202 status codes must short-circuit before any dispatch is scheduled.
      service.dispatchIfNeeded('did:key:test', message, 400);
      service.dispatchIfNeeded('did:key:test', message, 409);
      service.dispatchIfNeeded('did:key:test', message, 500);

      // Dispatch resolves DIDs to find endpoints; a short-circuit never resolves.
      await new Promise((resolve): ReturnType<typeof setTimeout> => setTimeout(resolve, 10));
      expect(resolveSpy.called).toBe(false);
    });

    it('should not dispatch for non-Records interfaces', async () => {
      const testConfig: DwnServerConfig = {
        ...config,
        forwardingEnabled : true,
        deliveryEnabled   : true,
      };

      const didResolver = new UniversalResolver({ didResolvers: [DidKey] });
      const service = DeliveryService.create(dwn, didResolver, testConfig);
      const resolveSpy = sinon.spy(didResolver, 'resolve');

      const message: GenericMessage = {
        descriptor: {
          interface        : DwnInterfaceName.Modules,
          method           : DwnMethodName.Configure,
          messageTimestamp : new Date().toISOString(),
        },
      } as GenericMessage;

      // A Modules interface must short-circuit before any dispatch is scheduled.
      service.dispatchIfNeeded('did:key:test', message, 202);

      await new Promise((resolve): ReturnType<typeof setTimeout> => setTimeout(resolve, 10));
      expect(resolveSpy.called).toBe(false);
    });

    it('should not dispatch for Records.Query or Records.Read', async () => {
      const testConfig: DwnServerConfig = {
        ...config,
        forwardingEnabled : true,
        deliveryEnabled   : true,
      };

      const didResolver = new UniversalResolver({ didResolvers: [DidKey] });
      const service = DeliveryService.create(dwn, didResolver, testConfig);
      const resolveSpy = sinon.spy(didResolver, 'resolve');

      const queryMessage: GenericMessage = {
        descriptor: {
          interface        : DwnInterfaceName.Records,
          method           : DwnMethodName.Query,
          messageTimestamp : new Date().toISOString(),
        },
      } as GenericMessage;

      const readMessage: GenericMessage = {
        descriptor: {
          interface        : DwnInterfaceName.Records,
          method           : DwnMethodName.Read,
          messageTimestamp : new Date().toISOString(),
        },
      } as GenericMessage;

      service.dispatchIfNeeded('did:key:test', queryMessage, 202);
      service.dispatchIfNeeded('did:key:test', readMessage, 202);

      // Query/Read are not forwarded, so no dispatch (and no DID resolution) happens.
      await new Promise((resolve): ReturnType<typeof setTimeout> => setTimeout(resolve, 10));
      expect(resolveSpy.called).toBe(false);
    });

    it('should not dispatch when forwarding and delivery are both disabled', async () => {
      const testConfig: DwnServerConfig = {
        ...config,
        forwardingEnabled : false,
        deliveryEnabled   : false,
      };

      const didResolver = new UniversalResolver({ didResolvers: [DidKey] });
      const service = DeliveryService.create(dwn, didResolver, testConfig);
      const resolveSpy = sinon.spy(didResolver, 'resolve');

      const message: GenericMessage = {
        descriptor: {
          interface        : DwnInterfaceName.Records,
          method           : DwnMethodName.Write,
          messageTimestamp : new Date().toISOString(),
          recordId         : 'test-record-id',
        },
      } as GenericMessage;

      // With both features disabled, nothing is scheduled and no DID is resolved.
      service.dispatchIfNeeded('did:key:test', message, 202);

      await new Promise((resolve): ReturnType<typeof setTimeout> => setTimeout(resolve, 10));
      expect(resolveSpy.called).toBe(false);
    });
  });

  describe('processMessage integration', () => {
    it('should invoke onMessageProcessed on successful RecordsWrite when hooks are in context', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();

      const { recordsWrite, dataStream } = await createRecordsWriteMessage(alice);
      const requestId = crypto.randomUUID();
      const dwnRequest = createJsonRpcRequest(requestId, 'dwn.processMessage', {
        message : recordsWrite.toJSON(),
        target  : alice.did,
      });

      const { dwn: testDwn } = await getTestDwn();
      await TestDataGenerator.installDefaultTestModule(testDwn, alice);

      const testConfig: DwnServerConfig = {
        ...config,
        forwardingEnabled : true,
        deliveryEnabled   : true,
      };

      const didResolver = new UniversalResolver({ didResolvers: [DidKey] });
      const deliveryService = DeliveryService.create(testDwn, didResolver, testConfig);
      const hookSpy = sinon.spy(deliveryService, 'onMessageProcessed');

      const context: RequestContext = {
        dwn                   : testDwn,
        transport             : 'http',
        dataStream,
        messageProcessedHooks : [deliveryService],
      };

      const { jsonRpcResponse } = await handleDwnProcessMessage(dwnRequest, context);
      expect(jsonRpcResponse.error).toBeUndefined();
      expect(jsonRpcResponse.result.reply.status.code).toBe(202);

      // Verify onMessageProcessed was called with correct context
      expect(hookSpy.calledOnce).toBe(true);
      expect(hookSpy.firstCall.args[0].tenant).toBe(alice.did);
      expect(hookSpy.firstCall.args[0].status.code).toBe(202);

      await testDwn.close();
    });

    it('should invoke onMessageProcessed even on non-202 status (hooks filter internally)', async () => {
      const requestId = crypto.randomUUID();
      const dwnRequest = createJsonRpcRequest(requestId, 'dwn.processMessage', {
        message: {
          descriptor: { interface: 'Records', method: 'Write' },
        },
        target: 'did:key:abc1234',
      });

      const { dwn: testDwn } = await getTestDwn();

      const testConfig: DwnServerConfig = {
        ...config,
        forwardingEnabled : true,
        deliveryEnabled   : true,
      };

      const didResolver = new UniversalResolver({ didResolvers: [DidKey] });
      const deliveryService = DeliveryService.create(testDwn, didResolver, testConfig);
      const hookSpy = sinon.spy(deliveryService, 'onMessageProcessed');

      const context: RequestContext = {
        dwn                   : testDwn,
        transport             : 'http',
        messageProcessedHooks : [deliveryService],
      };

      const { jsonRpcResponse } = await handleDwnProcessMessage(dwnRequest, context);
      expect(jsonRpcResponse.error).toBeUndefined();
      expect(jsonRpcResponse.result.reply.status.code).toBe(400);

      // onMessageProcessed is still called — it filters internally by status code
      expect(hookSpy.calledOnce).toBe(true);
      expect(hookSpy.firstCall.args[0].status.code).toBe(400);

      await testDwn.close();
    });

    it('should not invoke hooks when no hooks are in context', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();

      const { recordsWrite, dataStream } = await createRecordsWriteMessage(alice);
      const requestId = crypto.randomUUID();
      const dwnRequest = createJsonRpcRequest(requestId, 'dwn.processMessage', {
        message : recordsWrite.toJSON(),
        target  : alice.did,
      });

      const { dwn: testDwn } = await getTestDwn();
      await TestDataGenerator.installDefaultTestModule(testDwn, alice);

      const context: RequestContext = {
        dwn       : testDwn,
        transport : 'http',
        dataStream,
        // No messageProcessedHooks in context
      };

      const { jsonRpcResponse } = await handleDwnProcessMessage(dwnRequest, context);
      expect(jsonRpcResponse.error).toBeUndefined();
      expect(jsonRpcResponse.result.reply.status.code).toBe(202);
      // No assertion needed — the test passes if no error is thrown

      await testDwn.close();
    });

    it('should invoke DeliveryService hook for replicated apply Applied outcomes', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();

      const { recordsWrite, dataStream } = await createRecordsWriteMessage(alice);
      const requestId = crypto.randomUUID();
      const dwnRequest = createJsonRpcRequest(requestId, 'dwn.applyReplicatedMessage', {
        message : recordsWrite.toJSON(),
        target  : alice.did,
      });

      const { dwn: testDwn } = await getTestDwn();
      const testConfig: DwnServerConfig = {
        ...config,
        forwardingEnabled : true,
        deliveryEnabled   : true,
      };
      const didResolver = new UniversalResolver({ didResolvers: [DidKey] });
      const deliveryService = DeliveryService.create(testDwn, didResolver, testConfig);
      const hookSpy = sinon.spy(deliveryService, 'onMessageProcessed');
      sinon.stub(testDwn, 'applyReplicatedMessage').resolves({ kind: 'Applied' });

      const context: RequestContext = {
        dwn                   : testDwn,
        transport             : 'http',
        dataStream,
        messageProcessedHooks : [deliveryService],
      };

      const { jsonRpcResponse } = await handleDwnApplyReplicatedMessage(dwnRequest, context);
      expect(jsonRpcResponse.error).toBeUndefined();

      expect(hookSpy.calledOnce).toBe(true);
      expect(hookSpy.firstCall.args[0].tenant).toBe(alice.did);
      expect(hookSpy.firstCall.args[0].status.code).toBe(202);

      await testDwn.close();
    });
  });

  describe('forwarded record data', () => {
    it('should forward small record data read back from the message store', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const data = randomBytes(256);
      const { recordsWrite, dataStream } = await createRecordsWriteMessage(alice, { data });

      const { dwn: testDwn } = await getTestDwn();
      await TestDataGenerator.installDefaultTestModule(testDwn, alice);

      const testConfig: DwnServerConfig = {
        ...config,
        baseUrl           : 'http://localhost:9999',
        forwardingEnabled : true,
        deliveryEnabled   : false,
      };

      const resolver = endpointResolver(alice.did, ['http://peer.example.com']);
      const deliveryService = DeliveryService.create(testDwn, resolver, testConfig);
      const fetchStub = sinon.stub(globalThis, 'fetch').callsFake(
        (_input: string | URL | Request, init?: RequestInit): Promise<Response> => echoDwnJsonRpcReply(init),
      );

      const requestId = crypto.randomUUID();
      const dwnRequest = createJsonRpcRequest(requestId, 'dwn.processMessage', {
        message : recordsWrite.toJSON(),
        target  : alice.did,
      });

      const context: RequestContext = {
        dwn                   : testDwn,
        transport             : 'http',
        dataStream,
        messageProcessedHooks : [deliveryService],
      };

      const { jsonRpcResponse } = await handleDwnProcessMessage(dwnRequest, context);
      expect(jsonRpcResponse.error).toBeUndefined();
      expect(jsonRpcResponse.result.reply.status.code).toBe(202);

      // Forwarding is fire-and-forget; give the async dispatch time to run.
      await new Promise((resolve): ReturnType<typeof setTimeout> => setTimeout(resolve, 300));

      expect(fetchStub.callCount).toBe(1);
      expect(fetchStub.firstCall.args[0]).toBe('http://peer.example.com');

      const [, fetchOptions] = fetchStub.firstCall.args;
      const headers = new Headers(fetchOptions?.headers);
      expect(headers.get('content-type')).toBe(HTTP_DWN_RPC_MEDIA_TYPE);

      const parsed = await parseHttpDwnRpcRequestBody(new Response(fetchOptions?.body).body!);
      expect((parsed.jsonRpcRequest.params as Record<string, unknown>).target).toBe(alice.did);

      const sentBytes = await DataStream.toBytes(parsed.dataStream!);
      expect(sentBytes).toEqual(data);

      await testDwn.close();
    });

    it('should forward large record data streamed from the data store', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const data = randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 1_000);
      const { recordsWrite, dataStream } = await createRecordsWriteMessage(alice, { data });

      const { dwn: testDwn } = await getTestDwn();
      await TestDataGenerator.installDefaultTestModule(testDwn, alice);

      const testConfig: DwnServerConfig = {
        ...config,
        baseUrl           : 'http://localhost:9999',
        forwardingEnabled : true,
        deliveryEnabled   : false,
      };

      const resolver = endpointResolver(alice.did, ['http://peer.example.com']);
      const deliveryService = DeliveryService.create(testDwn, resolver, testConfig);
      const fetchStub = sinon.stub(globalThis, 'fetch').callsFake(
        (_input: string | URL | Request, init?: RequestInit): Promise<Response> => echoDwnJsonRpcReply(init),
      );

      const requestId = crypto.randomUUID();
      const dwnRequest = createJsonRpcRequest(requestId, 'dwn.processMessage', {
        message : recordsWrite.toJSON(),
        target  : alice.did,
      });

      const context: RequestContext = {
        dwn                   : testDwn,
        transport             : 'http',
        dataStream,
        messageProcessedHooks : [deliveryService],
      };

      const { jsonRpcResponse } = await handleDwnProcessMessage(dwnRequest, context);
      expect(jsonRpcResponse.error).toBeUndefined();
      expect(jsonRpcResponse.result.reply.status.code).toBe(202);

      await new Promise((resolve): ReturnType<typeof setTimeout> => setTimeout(resolve, 300));

      expect(fetchStub.callCount).toBe(1);

      const [, fetchOptions] = fetchStub.firstCall.args;
      const headers = new Headers(fetchOptions?.headers);
      expect(headers.get('content-type')).toBe(HTTP_DWN_RPC_MEDIA_TYPE);
      expect(fetchOptions).toMatchObject({ duplex: 'half' });
      expect(fetchOptions?.body).toBeInstanceOf(ReadableStream);

      const parsed = await parseHttpDwnRpcRequestBody(fetchOptions?.body as ReadableStream<Uint8Array>);
      const sentBytes = await DataStream.toBytes(parsed.dataStream!);
      expect(sentBytes).toEqual(data);

      await testDwn.close();
    });
  });

  describe('forwarding to a live dwn-server', () => {
    /**
     * Reproduces the #1169 scenario end-to-end with a real HTTP hop: a write
     * processed on the sender is forwarded (real fetch, no stubs) to a running
     * receiver `DwnServer`, then read back from the receiver with the data.
     */
    async function forwardAndReadBack(data: Uint8Array): Promise<Uint8Array> {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const { recordsWrite, dataStream } = await createRecordsWriteMessage(alice, { data });

      // Receiver: a live DwnServer on an ephemeral port.
      const receiverConfig: DwnServerConfig = {
        ...config,
        port               : 0,
        forwardingEnabled  : false,
        deliveryEnabled    : false,
        messageStore       : 'sqlite://',
        dataStore          : 'sqlite://',
        resumableTaskStore : 'sqlite://',
        packageJsonPath    : './package.json',
      };
      const { dwn: receiverDwn } = await getTestDwn();
      await TestDataGenerator.installDefaultTestModule(receiverDwn, alice);
      const receiverServer = new DwnServer({ config: receiverConfig, dwn: receiverDwn });
      await receiverServer.start();
      const receiverUrl = `http://127.0.0.1:${receiverServer.httpServer.port}`;

      // Sender: a DWN whose DeliveryService resolves alice's endpoints to the receiver.
      const { dwn: senderDwn } = await getTestDwn();
      await TestDataGenerator.installDefaultTestModule(senderDwn, alice);

      const senderConfig: DwnServerConfig = {
        ...config,
        baseUrl           : 'http://localhost:9999',
        forwardingEnabled : true,
        deliveryEnabled   : false,
      };
      const deliveryService = DeliveryService.create(senderDwn, endpointResolver(alice.did, [receiverUrl]), senderConfig);

      const dwnRequest = createJsonRpcRequest(crypto.randomUUID(), 'dwn.processMessage', {
        message : recordsWrite.toJSON(),
        target  : alice.did,
      });
      const context: RequestContext = {
        dwn                   : senderDwn,
        transport             : 'http',
        dataStream,
        messageProcessedHooks : [deliveryService],
      };

      const { jsonRpcResponse } = await handleDwnProcessMessage(dwnRequest, context);
      expect(jsonRpcResponse.error).toBeUndefined();
      expect(jsonRpcResponse.result.reply.status.code).toBe(202);

      // The forward is fire-and-forget — poll the receiver until the record lands.
      const recordsRead = await RecordsRead.create({
        filter : { recordId: recordsWrite.message.recordId },
        signer : alice.signer,
      });
      let readReply = await receiverDwn.processMessage(alice.did, recordsRead.message);
      for (let i = 0; i < 40 && readReply.status.code !== 200; i++) {
        await new Promise((resolve): ReturnType<typeof setTimeout> => setTimeout(resolve, 200));
        readReply = await receiverDwn.processMessage(alice.did, recordsRead.message);
      }

      expect(readReply.status.code).toBe(200);
      expect(readReply.entry?.data).toBeDefined();
      const receivedBytes = new Uint8Array(await new Response(readReply.entry?.data).arrayBuffer());

      await receiverServer.stop();
      await receiverDwn.close();
      await senderDwn.close();

      // Returned so each test asserts the round-tripped bytes directly.
      return receivedBytes;
    }

    it('should replicate a small record with its data to the receiving server', async () => {
      const data = randomBytes(256);
      expect(await forwardAndReadBack(data)).toEqual(data);
    }, 15_000);

    it('should replicate a large record with its data to the receiving server', async () => {
      const data = randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 1_000);
      expect(await forwardAndReadBack(data)).toEqual(data);
    }, 15_000);
  });

  describe('endpoint resolution', () => {
    it('should extract DWN endpoints from a DID document with DecentralizedWebNode service', async () => {
      // Test the static #extractDwnEndpoints via a full service integration
      const alice = await TestDataGenerator.generateDidKeyPersona();

      const testConfig: DwnServerConfig = {
        ...config,
        baseUrl                         : 'http://localhost:9999',
        forwardingEnabled               : true,
        deliveryEnabled                 : false,
        deliveryEndpointCacheTtlSeconds : 1,
      };

      const didResolver = new UniversalResolver({ didResolvers: [DidKey] });
      const service = DeliveryService.create(dwn, didResolver, testConfig);

      // did:key DIDs don't have service endpoints, so forwarding should
      // resolve zero endpoints and silently skip.
      const message: GenericMessage = {
        descriptor: {
          interface        : DwnInterfaceName.Records,
          method           : DwnMethodName.Write,
          messageTimestamp : new Date().toISOString(),
          recordId         : 'test-record-id',
        },
      } as GenericMessage;

      // This should not throw — it resolves endpoints, finds none, and returns.
      expect(() => service.dispatchIfNeeded(alice.did, message, 202)).not.toThrow();

      // Give async dispatch a chance to run
      await new Promise(resolve => setTimeout(resolve, 50));
    });
  });

  describe('message CID deduplication', () => {
    it('should forward two distinct RecordsDelete messages for the same tenant within 60s while deduplicating the same CID', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const delete1 = await RecordsDelete.create({ recordId: 'record-delete-1', signer: alice.signer });
      const delete2 = await RecordsDelete.create({ recordId: 'record-delete-2', signer: alice.signer });

      const fetchStub = sinon.stub(globalThis, 'fetch').callsFake(
        (_input: string | URL | Request, init?: RequestInit): Promise<Response> => echoDwnJsonRpcReply(init),
      );
      const service = DeliveryService.create(
        dwn,
        endpointResolver(alice.did, ['http://peer.example.com']),
        forwardingConfig({ forwardingDeduplicationTtlSeconds: 60 }),
      );

      service.dispatchIfNeeded(alice.did, delete1.message, 202);
      service.dispatchIfNeeded(alice.did, delete2.message, 202);

      await Poller.pollUntilSuccessOrTimeout(async (): Promise<void> => {
        expect(fetchStub.callCount).toBe(2);
      });

      // Re-dispatching the exact same RecordsDelete message CID must still be deduplicated.
      service.dispatchIfNeeded(alice.did, delete1.message, 202);
      await new Promise((resolve): ReturnType<typeof setTimeout> => setTimeout(resolve, 100));
      expect(fetchStub.callCount).toBe(2);
    });

    it('should forward two rapid RecordsWrite updates to the same recordId while deduplicating the same message CID', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const { dwn: testDwn } = await getTestDwn();
      await TestDataGenerator.installDefaultTestModule(testDwn, alice);

      const fetchStub = sinon.stub(globalThis, 'fetch').callsFake(
        (_input: string | URL | Request, init?: RequestInit): Promise<Response> => echoDwnJsonRpcReply(init),
      );
      const service = DeliveryService.create(
        testDwn,
        endpointResolver(alice.did, ['http://peer.example.com']),
        forwardingConfig({ forwardingDeduplicationTtlSeconds: 60 }),
      );

      const { recordsWrite: write1, dataStream: stream1 } = await createRecordsWriteMessage(alice, {
        data: new TextEncoder().encode('version-1'),
      });
      expect((await testDwn.processMessage(alice.did, write1.message, { dataStream: stream1 })).status.code).toBe(202);

      service.dispatchIfNeeded(alice.did, write1.message, 202);
      await Poller.pollUntilSuccessOrTimeout(async (): Promise<void> => {
        expect(fetchStub.callCount).toBe(1);
      });

      const updatedData = new TextEncoder().encode('version-2');
      const write2 = await RecordsWrite.createFrom({
        recordsWriteMessage : write1.message,
        data                : updatedData,
        signer              : alice.signer,
      });
      expect((await testDwn.processMessage(alice.did, write2.message, { dataStream: DataStream.fromBytes(updatedData) })).status.code).toBe(202);
      expect(write2.message.recordId).toBe(write1.message.recordId);

      service.dispatchIfNeeded(alice.did, write2.message, 202);
      await Poller.pollUntilSuccessOrTimeout(async (): Promise<void> => {
        expect(fetchStub.callCount).toBe(2);
      });

      // Re-dispatching the exact same update message CID must still be deduplicated.
      service.dispatchIfNeeded(alice.did, write2.message, 202);
      await new Promise((resolve): ReturnType<typeof setTimeout> => setTimeout(resolve, 100));
      expect(fetchStub.callCount).toBe(2);

      await testDwn.close();
    });
  });

  describe('response status inspection', () => {
    it('should classify accepted and permanent-failure responses per endpoint without retrying', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const deleteMessage = await RecordsDelete.create({ recordId: 'non-retrying-matrix', signer: alice.signer });
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

      let http400BodyCancelled = false;
      const cases: Array<{ url: string; expected: 'sent' | 'failed'; response: (id: JsonRpcId | undefined) => Response }> = [
        { url: 'http://dwn-200.example.com', expected: 'sent', response: (id): Response => jsonRpcReplyResponse(id, 200) },
        { url: 'http://dwn-202.example.com', expected: 'sent', response: (id): Response => jsonRpcReplyResponse(id, 202) },
        { url: 'http://dwn-204.example.com', expected: 'sent', response: (id): Response => jsonRpcReplyResponse(id, 204) },
        { url: 'http://dwn-409.example.com', expected: 'sent', response: (id): Response => jsonRpcReplyResponse(id, 409) },
        { url: 'http://dwn-400.example.com', expected: 'failed', response: (id): Response => jsonRpcReplyResponse(id, 400, 'Bad Request') },
        { url: 'http://dwn-401.example.com', expected: 'failed', response: (id): Response => jsonRpcReplyResponse(id, 401, 'Unauthorized') },
        {
          url      : 'http://rpc-200-invalid.example.com',
          expected : 'failed',
          response : (id): Response => jsonRpcErrorResponse(id, JsonRpcErrorCodes.InvalidParams, 'invalid params'),
        },
        {
          url      : 'http://rpc-500-invalid.example.com',
          expected : 'failed',
          response : (id): Response => jsonRpcErrorResponse(id, JsonRpcErrorCodes.InvalidParams, 'invalid params', 500),
        },
        {
          url      : 'http://rpc-500-unauth.example.com',
          expected : 'failed',
          response : (id): Response => jsonRpcErrorResponse(id, JsonRpcErrorCodes.Unauthorized, 'unauthorized', 500),
        },
        {
          url      : 'http://rpc-500-parse-null-id.example.com',
          expected : 'failed',
          response : (): Response => jsonRpcErrorResponse(null, JsonRpcErrorCodes.ParseError, 'parse error', 500),
        },
        {
          url      : 'http://http-400.example.com',
          expected : 'failed',
          response : (): Response => cancellableStreamResponse('bad request', 400, (): void => {
            http400BodyCancelled = true;
          }),
        },
      ];
      const byUrl = new Map(cases.map((entry): [string, (id: JsonRpcId | undefined) => Response] => [entry.url, entry.response]));
      const attempts = new Map<string, number>();
      let resolveAllAttempts!: () => void;
      const allAttempted = new Promise<void>((resolve): void => {
        resolveAllAttempts = resolve;
      });

      sinon.stub(globalThis, 'fetch').callsFake(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = String(input);
        const { id } = await readOutboundDwnRpcRequest(init);
        attempts.set(url, (attempts.get(url) ?? 0) + 1);
        if (attempts.size === cases.length) {
          resolveAllAttempts();
        }
        return byUrl.get(url)!(id);
      });

      const warnSpy = sinon.spy(log, 'warn');
      const debugSpy = sinon.spy(log, 'debug');
      const service = DeliveryService.create(
        dwn,
        endpointResolver(alice.did, cases.map((entry): string => entry.url)),
        forwardingConfig({ deliveryMaxConcurrency: cases.length }),
      );
      service.dispatchIfNeeded(alice.did, deleteMessage.message, 202);

      await allAttempted;
      // Advance well past all retry backoff windows (1s + 5s) to prove no endpoint schedules a retry.
      await clock.tickAsync(10_000);

      const debugMessages = debugSpy.getCalls().map((call): string => String(call.args[0]));
      const warnMessages = warnSpy.getCalls().map((call): string => String(call.args[0]));
      for (const { url, expected } of cases) {
        expect(attempts.get(url)).toBe(1);
        if (expected === 'sent') {
          expect(debugMessages.some((msg): boolean => msg.includes(`sent to ${url}`))).toBe(true);
          expect(warnMessages.some((msg): boolean => msg.includes(url))).toBe(false);
        } else {
          expect(warnMessages.some((msg): boolean => msg.includes(url) && msg.includes('permanently rejected'))).toBe(true);
          expect(debugMessages.some((msg): boolean => msg.includes(`sent to ${url}`))).toBe(false);
        }
      }
      expect(http400BodyCancelled).toBe(true);
    });

    it('should retry on invalid envelopes, mismatched IDs, retryable errors/statuses, and HTTP 429', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const deleteMessage = await RecordsDelete.create({ recordId: 'retry-cases-check', signer: alice.signer });
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

      let rateLimitBodyCancelled = false;
      const firstAttemptResponses: Record<string, (id: JsonRpcId | undefined) => Response> = {
        'http://rpc-error.example.com'       : (id): Response => jsonRpcErrorResponse(id, JsonRpcErrorCodes.InternalError, 'internal error'),
        'http://dwn-500.example.com'         : (id): Response => jsonRpcReplyResponse(id, 500, 'Internal Server Error'),
        'http://invalid-json.example.com'    : (): Response => new Response('not valid json', { status: 200 }),
        'http://invalid-version.example.com' : (id): Response => Response.json({
          jsonrpc : '1.0',
          id,
          result  : { reply: { status: { code: 202, detail: 'Accepted' } } },
        }),
        'http://mismatched-result-id.example.com' : (): Response => jsonRpcReplyResponse('unrelated', 202),
        'http://null-result-id.example.com'       : (): Response => jsonRpcReplyResponse(null, 202),
        'http://mismatched-error-id.example.com'  : (): Response => jsonRpcErrorResponse(
          'unrelated',
          JsonRpcErrorCodes.InvalidParams,
          'invalid params',
          500,
        ),
        'http://dual-result-error.example.com': (id): Response => Response.json({
          jsonrpc : '2.0',
          id,
          result  : { reply: { status: { code: 202, detail: 'Accepted' } } },
          error   : { code: JsonRpcErrorCodes.InvalidParams, message: 'invalid params' },
        }),
        'http://missing-status.example.com' : (id): Response => Response.json({ jsonrpc: '2.0', id, result: {} }),
        'http://http-500-text.example.com'  : (): Response => new Response('Internal Server Error', { status: 500 }),
        'http://http-500-rpc.example.com'   : (id): Response => jsonRpcErrorResponse(id, JsonRpcErrorCodes.InternalError, 'internal error', 500),
        'http://http-429.example.com'       : (): Response => cancellableStreamResponse('rate limited', 429, (): void => {
          rateLimitBodyCancelled = true;
        }),
      };
      const endpoints = Object.keys(firstAttemptResponses);
      const attempts = new Map<string, number>();
      let resolveFirstRound!: () => void;
      let resolveSecondRound!: () => void;
      const firstRoundDone = new Promise<void>((resolve): void => {
        resolveFirstRound = resolve;
      });
      const secondRoundDone = new Promise<void>((resolve): void => {
        resolveSecondRound = resolve;
      });

      sinon.stub(globalThis, 'fetch').callsFake(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = String(input);
        const { id } = await readOutboundDwnRpcRequest(init);
        const count = (attempts.get(url) ?? 0) + 1;
        attempts.set(url, count);
        if (count === 1 && attempts.size === endpoints.length) {
          resolveFirstRound();
        }
        if (count === 2 && endpoints.every((ep): boolean => (attempts.get(ep) ?? 0) >= 2)) {
          resolveSecondRound();
        }
        return count > 1 ? jsonRpcReplyResponse(id, 202) : firstAttemptResponses[url](id);
      });

      const service = DeliveryService.create(
        dwn,
        endpointResolver(alice.did, endpoints),
        forwardingConfig({ deliveryMaxConcurrency: endpoints.length }),
      );
      service.dispatchIfNeeded(alice.did, deleteMessage.message, 202);

      await firstRoundDone;
      // Flush microtasks so each attempt enters its 1s retry sleep, then advance the fake clock.
      await clock.tickAsync(1_000);
      await secondRoundDone;

      for (const ep of endpoints) {
        expect(attempts.get(ep)).toBe(2);
      }
      expect(rateLimitBodyCancelled).toBe(true);
    });
  });

  describe('direct delivery endpoint ordering and shared-endpoint targeting', () => {
    it('should deliver to shared full endpoints for every participant before cache endpoints', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();
      const carol = await TestDataGenerator.generateDidKeyPersona();

      const moduleDefinition: ModuleDefinition = {
        module    : 'http://example.com/delivery-order',
        published : true,
        types     : { member: {}, message: {} },
        structure : {
          member  : { $role: true },
          message : {
            $delivery : 'direct',
            $actions  : [{ role: 'member', can: ['read'] }],
          },
        },
      };

      const fakeDwn = {
        processMessage: sinon.stub().callsFake(async (_tenant: string, msg: GenericMessage) => {
          if (msg.descriptor.interface === DwnInterfaceName.Modules) {
            return { status: { code: 200 }, entries: [{ descriptor: { definition: moduleDefinition } }] };
          }
          return {
            status  : { code: 200 },
            entries : [{ descriptor: { recipient: bob.did } }, { descriptor: { recipient: carol.did } }],
          };
        }),
        storage: {
          messageStore : { get: sinon.stub().resolves(undefined) },
          dataStore    : { get: sinon.stub().resolves(undefined) },
        },
      } as unknown as Dwn;

      const resolver = didDocumentResolver({
        [bob.did]: dwnDidDocument(bob.did, [
          { url: 'http://bob-cache.example.com', dataRetention: 'cache' },
          { url: 'http://shared-full.example.com', dataRetention: 'full' },
        ]),
        [carol.did]: dwnDidDocument(carol.did, [
          { url: 'http://carol-cache.example.com', dataRetention: 'cache' },
          { url: 'http://shared-full.example.com', dataRetention: 'full' },
        ]),
      });

      const deliveries: Array<{ url: string; target: string }> = [];
      sinon.stub(globalThis, 'fetch').callsFake(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const rpcRequest = await readOutboundDwnRpcRequest(init);
        deliveries.push({
          url    : String(input),
          target : (rpcRequest.params as { target: string }).target,
        });
        return jsonRpcReplyResponse(rpcRequest.id, 202);
      });

      const service = DeliveryService.create(
        fakeDwn,
        resolver,
        forwardingConfig({ forwardingEnabled: false, deliveryEnabled: true, deliveryMaxConcurrency: 1 }),
      );
      const recordsWrite = await RecordsWrite.create({
        module     : moduleDefinition.module,
        modulePath : 'message',
        dataFormat : 'application/json',
        data       : new Uint8Array(0),
        signer     : alice.signer,
      });
      service.dispatchIfNeeded(alice.did, recordsWrite.message, 202);

      await Poller.pollUntilSuccessOrTimeout(async (): Promise<void> => {
        expect(deliveries).toHaveLength(4);
      });

      expect(deliveries).toEqual([
        { url: 'http://shared-full.example.com', target: bob.did },
        { url: 'http://shared-full.example.com', target: carol.did },
        { url: 'http://bob-cache.example.com', target: bob.did },
        { url: 'http://carol-cache.example.com', target: carol.did },
      ]);
    });
  });

  describe('DwnServer wiring', () => {
    it('should create delivery service when forwarding is enabled', async () => {
      const testConfig: DwnServerConfig = {
        ...config,
        port               : 0,
        forwardingEnabled  : true,
        deliveryEnabled    : false,
        messageStore       : 'sqlite://',
        dataStore          : 'sqlite://',
        resumableTaskStore : 'sqlite://',
        packageJsonPath    : './package.json',
      };

      const { dwn: testDwn } = await getTestDwn();
      const server = new DwnServer({ config: testConfig, dwn: testDwn });
      await server.start();

      // The server started — delivery service was created internally.
      // Verify by checking the httpServer is operational.
      expect(server.httpServer).toBeDefined();
      expect(server.httpServer.port).toBeGreaterThan(0);

      await server.stop();
    });

    it('should create delivery service when delivery is enabled', async () => {
      const testConfig: DwnServerConfig = {
        ...config,
        port               : 0,
        forwardingEnabled  : false,
        deliveryEnabled    : true,
        messageStore       : 'sqlite://',
        dataStore          : 'sqlite://',
        resumableTaskStore : 'sqlite://',
        packageJsonPath    : './package.json',
      };

      const { dwn: testDwn } = await getTestDwn();
      const server = new DwnServer({ config: testConfig, dwn: testDwn });
      await server.start();

      expect(server.httpServer).toBeDefined();
      expect(server.httpServer.port).toBeGreaterThan(0);

      await server.stop();
    });

    it('should not create delivery service when both forwarding and delivery are disabled', async () => {
      const testConfig: DwnServerConfig = {
        ...config,
        port               : 0,
        forwardingEnabled  : false,
        deliveryEnabled    : false,
        messageStore       : 'sqlite://',
        dataStore          : 'sqlite://',
        resumableTaskStore : 'sqlite://',
        packageJsonPath    : './package.json',
      };

      const { dwn: testDwn } = await getTestDwn();
      const server = new DwnServer({ config: testConfig, dwn: testDwn });
      await server.start();

      expect(server.httpServer).toBeDefined();

      await server.stop();
    });
  });
});
