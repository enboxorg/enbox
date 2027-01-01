import type { ModuleDefinition } from '@enbox/dwn-sdk-js';
import type { Persona } from '@enbox/dwn-sdk-js/testing';
import type { ServerInfo } from '../src/server-info-types.js';

import { DwnRpcError } from '../src/dwn-rpc-error.js';
import { DwnServerInfoCacheMemory } from '../src/dwn-server-info-cache-memory.js';
import { HttpDwnRpcClient } from '../src/http-dwn-rpc-client.js';
import { JsonRpcErrorCodes } from '../src/json-rpc.js';
import { normalizeReadableStream } from '../src/readable-stream.js';
import sinon from 'sinon';

import { TestDataGenerator } from '@enbox/dwn-sdk-js/testing';
import { afterAll, beforeEach, describe, expect, it } from 'bun:test';
import { DataStream, DwnErrorCode, Jws, ModulesConfigure, RecordsRead, Time } from '@enbox/dwn-sdk-js';
import {
  HTTP_DWN_RPC_MEDIA_TYPE,
  parseHttpDwnRpcRequestBody,
} from '../src/http-dwn-rpc-framing.js';

/**
 * Matches the defaults used by `TestDataGenerator.generateRecordsWrite()`.
 */
const defaultTestModuleDefinition: ModuleDefinition = {
  module    : 'http://test-module.xyz',
  published : false,
  types     : {
    testRecord: {}
  },
  structure: {
    testRecord: {}
  }
};

const testDwnUrl = process.env.TEST_DWN_URL || 'http://localhost:3000';

/** Installs the default test module on the remote DWN for the given persona. */
async function installDefaultTestModuleViaHttp(httpClient: HttpDwnRpcClient, dwnUrl: string, persona: Persona): Promise<void> {
  const modulesConfigure = await ModulesConfigure.create({
    definition : defaultTestModuleDefinition,
    signer     : Jws.createSigner(persona),
  });
  const reply = await httpClient.sendDwnRequest({
    dwnUrl,
    targetDid : persona.did,
    message   : modulesConfigure.message,
  });
  if (reply.status.code !== 202) {
    throw new Error(`Failed to install default test module: ${reply.status.code} ${reply.status.detail}`);
  }
}

describe('HttpDwnRpcClient', () => {
  const client = new HttpDwnRpcClient();
  let alice: Persona;

  beforeEach(async () => {
    sinon.restore();
    alice = await TestDataGenerator.generateDidKeyPersona();
  });

  afterAll(() => {
    sinon.restore();
  });

  describe('sendDwnRequest', () => {
    it('sends request', async () => {
      // create a generic records query
      const { message } = await TestDataGenerator.generateRecordsQuery({
        author : alice,
        filter : {
          schema: 'foo/bar'
        }
      });

      const response = await client.sendDwnRequest({
        dwnUrl    : testDwnUrl,
        targetDid : alice.did,
        message,
      });

      // should return success but without any records as none exist yet
      expect(response.status.code).toBe(200);
      expect(response.entries).toBeDefined();
      expect(response.entries).toHaveLength(0);
    });

    it('send RecordsWrite message', async () => {
      // install the default test module so the DWN accepts the record
      await installDefaultTestModuleViaHttp(client, testDwnUrl, alice);

      // create a generic record with schema `foo/bar`
      const { message: writeMessage, dataBytes } = await TestDataGenerator.generateRecordsWrite({
        author : alice,
        schema : 'foo/bar'
      });

      const writeResponse = await client.sendDwnRequest({
        dwnUrl    : testDwnUrl,
        targetDid : alice.did,
        message   : writeMessage,
        data      : dataBytes,
      });
      expect(writeResponse.status.code).toBe(202);

      // query for records matching the schema of the record we inserted
      const { message: readMessage } = await RecordsRead.create({
        signer : alice.signer,
        filter : {
          recordId: writeMessage.recordId,
        }
      });

      const readResponse = await client.sendDwnRequest({
        dwnUrl    : testDwnUrl,
        targetDid : alice.did,
        message   : readMessage,
      });

      // should return success, and the record we inserted
      expect(readResponse.status.code).toBe(200);
      expect(readResponse.entry).toBeDefined();
      expect(readResponse.entry?.recordsWrite?.recordId).toBe(writeMessage.recordId);
    });

    it('surfaces machine-readable errorCode and info on a rejected RecordsWrite', async () => {
      // install a module with a $squash-enabled root path
      const squashModuleDefinition: ModuleDefinition = {
        module    : 'http://squash-structured-errors.xyz',
        published : true,
        types     : { note: {} },
        structure : {
          note: {
            $squash  : true,
            $actions : [{ who: 'anyone', can: ['create', 'read'] }],
          }
        }
      };
      const modulesConfigure = await ModulesConfigure.create({
        definition : squashModuleDefinition,
        signer     : Jws.createSigner(alice),
      });
      const configureReply = await client.sendDwnRequest({
        dwnUrl    : testDwnUrl,
        targetDid : alice.did,
        message   : modulesConfigure.message,
      });
      expect(configureReply.status.code).toBe(202);

      // write a squash record to establish the temporal floor
      const squashTimestamp = Time.createOffsetTimestamp({ seconds: 10 });
      const { message: squashMessage, dataBytes: squashDataBytes } = await TestDataGenerator.generateRecordsWrite({
        author           : alice,
        module           : squashModuleDefinition.module,
        modulePath       : 'note',
        messageTimestamp : squashTimestamp,
        dateCreated      : squashTimestamp,
        squash           : true,
      });
      const squashReply = await client.sendDwnRequest({
        dwnUrl    : testDwnUrl,
        targetDid : alice.did,
        message   : squashMessage,
        data      : squashDataBytes,
      });
      expect(squashReply.status.code).toBe(202);

      // attempt a write older than the squash floor — the rejection carries structured error data
      const olderTimestamp = Time.createOffsetTimestamp({ seconds: 5 });
      const { message: olderMessage, dataBytes: olderDataBytes } = await TestDataGenerator.generateRecordsWrite({
        author           : alice,
        module           : squashModuleDefinition.module,
        modulePath       : 'note',
        messageTimestamp : olderTimestamp,
        dateCreated      : olderTimestamp,
      });
      const rejectedReply = await client.sendDwnRequest({
        dwnUrl    : testDwnUrl,
        targetDid : alice.did,
        message   : olderMessage,
        data      : olderDataBytes,
      });

      expect(rejectedReply.status.code).toBe(409);
      expect(rejectedReply.status.errorCode).toBe(DwnErrorCode.ModuleAuthorizationSquashBackstop);

      // the squash floor is readable as data — no parsing of the `detail` prose required
      expect(rejectedReply.status.info?.squashFloorTimestamp).toBe(squashTimestamp);
    });

    it('should stream ReadableStream request bodies with duplex half', async () => {
      const streamBytes = new TextEncoder().encode('streamed-payload');
      const dataStream = new ReadableStream<Uint8Array>({
        start(controller): void {
          controller.enqueue(streamBytes);
          controller.close();
        },
      });

      const jsonRpcResponse = {
        id      : 'test',
        jsonrpc : '2.0',
        result  : { reply: { status: { code: 202, detail: 'Accepted' } } },
      };

      const fetchStub = sinon.stub(globalThis, 'fetch').resolves({
        status  : 200,
        headers : new Headers(),
        text    : async (): Promise<string> => JSON.stringify(jsonRpcResponse),
      } as any);

      const { message: writeMessage } = await TestDataGenerator.generateRecordsWrite({
        author : alice,
        schema : 'foo/bar',
      });

      await client.sendDwnRequest({
        dwnUrl    : testDwnUrl,
        targetDid : alice.did,
        message   : writeMessage,
        data      : dataStream,
      });

      expect(fetchStub.calledOnce).toBe(true);

      const fetchCallArgs = fetchStub.firstCall.args;
      const fetchOpts = fetchCallArgs[1] as Record<string, unknown>;

      expect(fetchOpts.body).toBeInstanceOf(ReadableStream);
      expect(fetchOpts.duplex).toBe('half');

      const parsed = await parseHttpDwnRpcRequestBody(fetchOpts.body as ReadableStream<Uint8Array>);
      const sentBytes = await DataStream.toBytes(parsed.dataStream!);
      expect(sentBytes).toEqual(streamBytes);
    });

    it('should not set duplex half on replayable request bodies', async () => {
      const streamBytes = new TextEncoder().encode('blob-payload');
      const dataBlob = new Blob([streamBytes as BlobPart]);
      const jsonRpcResponse = {
        id      : 'test',
        jsonrpc : '2.0',
        result  : { reply: { status: { code: 202, detail: 'Accepted' } } },
      };

      const fetchStub = sinon.stub(globalThis, 'fetch').resolves({
        status  : 200,
        headers : new Headers(),
        text    : async (): Promise<string> => JSON.stringify(jsonRpcResponse),
      } as any);

      const { message: writeMessage } = await TestDataGenerator.generateRecordsWrite({
        author : alice,
        schema : 'foo/bar',
      });

      await client.sendDwnRequest({
        dwnUrl    : testDwnUrl,
        targetDid : alice.did,
        message   : writeMessage,
        data      : dataBlob,
      });

      expect(fetchStub.calledOnce).toBe(true);

      const fetchCallArgs = fetchStub.firstCall.args;
      const fetchOpts = fetchCallArgs[1] as Record<string, unknown>;

      expect(fetchOpts.body).toBeInstanceOf(Blob);
      expect(fetchOpts.duplex).toBeUndefined();

      const parsed = await parseHttpDwnRpcRequestBody(requestBodyStream(fetchOpts.body as BodyInit));
      expect(await DataStream.toBytes(parsed.dataStream!)).toEqual(streamBytes);
    });

    it('adds endpoint bearer tokens to DWN HTTP requests', async () => {
      const authClient = new HttpDwnRpcClient(undefined, { maxRetries: 0 }, {
        getBearerToken: (dwnUrl: string): string | undefined => {
          return dwnUrl === testDwnUrl ? 'local-node-token' : undefined;
        },
      });
      const jsonRpcResponse = {
        id      : 'test',
        jsonrpc : '2.0',
        result  : { reply: { status: { code: 200, detail: 'OK' }, entries: [] } },
      };
      const fetchStub = sinon.stub(globalThis, 'fetch').resolves({
        status  : 200,
        headers : new Headers(),
        text    : async (): Promise<string> => JSON.stringify(jsonRpcResponse),
      } as any);
      const { message } = await TestDataGenerator.generateRecordsQuery({
        author : alice,
        filter : { schema: 'foo/bar' },
      });

      await authClient.sendDwnRequest({
        dwnUrl    : testDwnUrl,
        targetDid : alice.did,
        message,
      });

      const fetchOpts = fetchStub.firstCall.args[1] as RequestInit;
      const headers = fetchOpts.headers as Record<string, string>;
      expect(headers.authorization).toBe('Bearer local-node-token');
    });

    it('sends replicated apply requests to the replication JSON-RPC method', async () => {
      const position = { streamId: 's1', epoch: 'e1', position: '42' };
      const jsonRpcResponse = {
        id      : 'test',
        jsonrpc : '2.0',
        result  : { result: { kind: 'Applied', ancestryOnly: true, position } },
      };
      const fetchStub = sinon.stub(globalThis, 'fetch').resolves({
        status  : 200,
        headers : new Headers(),
        text    : async (): Promise<string> => JSON.stringify(jsonRpcResponse),
      } as any);
      const { message } = await TestDataGenerator.generateRecordsWrite({ author: alice });

      const result = await client.applyReplicatedMessage({
        ancestryOnly                       : true,
        dwnUrl                             : testDwnUrl,
        includeMaterializationConfirmation : true,
        targetDid                          : alice.did,
        message,
      });

      expect(result).toEqual({ kind: 'Applied', ancestryOnly: true, position });
      expect(fetchStub.calledOnce).toBe(true);

      const fetchOpts = fetchStub.firstCall.args[1] as RequestInit;
      const headers = fetchOpts.headers as Record<string, string>;
      expect(headers['content-type']).toBe(HTTP_DWN_RPC_MEDIA_TYPE);
      const { jsonRpcRequest: dwnRequest } = await parseHttpDwnRpcRequestBody(requestBodyStream(fetchOpts.body!));
      expect(dwnRequest.method).toBe('dwn.applyReplicatedMessage');
      expect((dwnRequest.params as Record<string, unknown>).ancestryOnly).toBe(true);
      expect((dwnRequest.params as Record<string, unknown>).includeMaterializationConfirmation).toBe(true);
      expect((dwnRequest.params as Record<string, unknown>).target).toBe(alice.did);
      expect((dwnRequest.params as Record<string, unknown>).message).toEqual(message);
    });

    it('adds endpoint bearer tokens to replicated apply HTTP requests', async () => {
      const authClient = new HttpDwnRpcClient(undefined, { maxRetries: 0 }, {
        getBearerToken: (dwnUrl: string): string | undefined => {
          return dwnUrl === testDwnUrl ? 'local-node-token' : undefined;
        },
      });
      const jsonRpcResponse = {
        id      : 'test',
        jsonrpc : '2.0',
        result  : { result: { kind: 'Applied' } },
      };
      const fetchStub = sinon.stub(globalThis, 'fetch').resolves({
        status  : 200,
        headers : new Headers(),
        text    : async (): Promise<string> => JSON.stringify(jsonRpcResponse),
      } as any);
      const { message } = await TestDataGenerator.generateRecordsWrite({ author: alice });

      await authClient.applyReplicatedMessage({
        dwnUrl    : testDwnUrl,
        targetDid : alice.did,
        message,
      });

      const fetchOpts = fetchStub.firstCall.args[1] as RequestInit;
      const headers = fetchOpts.headers as Record<string, string>;
      expect(headers.authorization).toBe('Bearer local-node-token');
    });

    it('sends large replicated apply data in the HTTP request body', async () => {
      const payload = new Uint8Array(1_048_577);
      payload.fill(7);
      payload[0] = 1;
      payload[payload.length - 1] = 255;
      const dataStream = new ReadableStream<Uint8Array>({
        start(controller): void {
          controller.enqueue(payload);
          controller.close();
        },
      });

      const jsonRpcResponse = {
        id      : 'test',
        jsonrpc : '2.0',
        result  : { result: { kind: 'Applied' } },
      };
      const fetchStub = sinon.stub(globalThis, 'fetch').resolves({
        status  : 200,
        headers : new Headers(),
        text    : async (): Promise<string> => JSON.stringify(jsonRpcResponse),
      } as any);
      const { message } = await TestDataGenerator.generateRecordsWrite({ author: alice });

      const result = await client.applyReplicatedMessage({
        dwnUrl    : testDwnUrl,
        targetDid : alice.did,
        message,
        data      : dataStream,
      });

      expect(result).toEqual({ kind: 'Applied' });
      expect(fetchStub.calledOnce).toBe(true);

      const fetchOpts = fetchStub.firstCall.args[1] as RequestInit;
      const headers = fetchOpts.headers as Record<string, string>;
      expect(headers['content-type']).toBe(HTTP_DWN_RPC_MEDIA_TYPE);
      expect(fetchOpts.body).toBeInstanceOf(ReadableStream);
      expect((fetchOpts as Record<string, unknown>).duplex).toBe('half');

      const parsed = await parseHttpDwnRpcRequestBody(fetchOpts.body as ReadableStream<Uint8Array>);
      const sentBytes = await DataStream.toBytes(parsed.dataStream!);
      expect(sentBytes).toEqual(payload);
    });

    it('uses a longer default timeout for large replicated apply data', async () => {
      const payload = new Uint8Array(1_048_577);
      const dataStream = new ReadableStream<Uint8Array>({
        start(controller): void {
          controller.enqueue(payload);
          controller.close();
        },
      });
      const jsonRpcResponse = {
        id      : 'test',
        jsonrpc : '2.0',
        result  : { result: { kind: 'Applied' } },
      };
      sinon.stub(globalThis, 'fetch').resolves({
        status  : 200,
        headers : new Headers(),
        text    : async (): Promise<string> => JSON.stringify(jsonRpcResponse),
      } as any);
      const timeoutStub = sinon.stub(AbortSignal, 'timeout').callsFake((_ms: number): AbortSignal => new AbortController().signal);
      const { message } = await TestDataGenerator.generateRecordsWrite({ author: alice, data: payload });

      await client.applyReplicatedMessage({
        dwnUrl    : testDwnUrl,
        targetDid : alice.did,
        message,
        data      : dataStream,
      });

      expect(timeoutStub.calledWith(300_000)).toBe(true);
    });

    it('throws a typed terminal RPC error for permanent JSON-RPC rejections', async () => {
      const jsonRpcResponse = {
        id      : 'test',
        jsonrpc : '2.0',
        error   : {
          code    : JsonRpcErrorCodes.InvalidParams,
          message : 'RecordsWrite is not supported via ws',
        },
      };
      sinon.stub(globalThis, 'fetch').resolves({
        status  : 200,
        headers : new Headers(),
        text    : async (): Promise<string> => JSON.stringify(jsonRpcResponse),
      } as any);
      const { message } = await TestDataGenerator.generateRecordsWrite({ author: alice });

      try {
        await client.applyReplicatedMessage({
          dwnUrl    : testDwnUrl,
          targetDid : alice.did,
          message,
        });
        throw new Error('expected terminal RPC error');
      } catch (error) {
        expect(error).toBeInstanceOf(DwnRpcError);
        expect((error as DwnRpcError).terminal).toBe(true);
      }
    });

    it('rejects malformed replicated apply results before returning to callers', async () => {
      const jsonRpcResponse = {
        id      : 'test',
        jsonrpc : '2.0',
        result  : { result: { kind: 'Deferred', reason: 'not-a-valid-reason' } },
      };
      sinon.stub(globalThis, 'fetch').resolves({
        status  : 200,
        headers : new Headers(),
        text    : async (): Promise<string> => JSON.stringify(jsonRpcResponse),
      } as any);
      const { message } = await TestDataGenerator.generateRecordsWrite({ author: alice });

      await expect(client.applyReplicatedMessage({
        dwnUrl    : testDwnUrl,
        targetDid : alice.did,
        message,
      })).rejects.toThrow('malformed dwn.applyReplicatedMessage result');
    });

    it('sends RecordsRead and populates reply.entry.data when dwn-response header is present', async () => {
      // Simulate a server response where the JSON-RPC envelope is in the
      // dwn-response header and the body is raw data (reply.entry branch).
      const entryReply = {
        jsonrpc : '2.0',
        id      : 'test-id',
        result  : {
          reply: {
            status : { code: 200, detail: 'OK' },
            entry  : {
              recordsWrite: { recordId: 'rec-1', descriptor: { dataCid: 'cid-1' } },
            },
          },
        },
      };

      const bodyBytes = new TextEncoder().encode('hello entry data');
      const headers = new Headers({
        'dwn-response': JSON.stringify(entryReply),
      });

      let bodyOffset = 0;
      const responseStream = {
        getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }> } {
          return {
            async read(): Promise<{ done: boolean; value?: Uint8Array }> {
              if (bodyOffset >= bodyBytes.byteLength) {
                return { done: true };
              }

              const value = bodyBytes.subarray(bodyOffset, bodyBytes.byteLength);
              bodyOffset = bodyBytes.byteLength;
              return { done: false, value };
            },
          };
        },
      } as unknown as ReadableStream<Uint8Array>;
      sinon.stub(globalThis, 'fetch').resolves({
        body: responseStream,
        headers,
      } as any);

      const { message } = await TestDataGenerator.generateRecordsQuery({
        author : alice,
        filter : { schema: 'foo/bar' }
      });

      const response = await client.sendDwnRequest({
        dwnUrl    : testDwnUrl,
        targetDid : alice.did,
        message,
      });

      // The entry.data should be populated with a DataStream
      expect(response.status.code).toBe(200);
      expect(response.entry).toBeDefined();
      expect(response.entry!.data).toBeDefined();
      expect(response.entry!.data).not.toBe(responseStream);
      expect(await DataStream.toBytes(response.entry!.data as ReadableStream<Uint8Array>)).toEqual(bodyBytes);
    });

    it('cancels and releases the source reader when a normalized stream read rejects', async () => {
      const readError = new Error('network stream failed');
      const cancelSpy = sinon.spy(async (): Promise<void> => {});
      const releaseLockSpy = sinon.spy();
      const sourceReader = {
        cancel      : cancelSpy,
        read        : async (): Promise<{ done: boolean; value?: Uint8Array }> => { throw readError; },
        releaseLock : releaseLockSpy,
      };
      const sourceStream = {
        getReader(): typeof sourceReader {
          return sourceReader;
        },
      } as unknown as ReadableStream<Uint8Array>;

      await expect(DataStream.toBytes(normalizeReadableStream(sourceStream))).rejects.toThrow('network stream failed');
      expect(cancelSpy.calledOnceWith(readError)).toBe(true);
      expect(releaseLockSpy.calledOnce).toBe(true);
    });

    it('throws error if response body is not valid JSON', async () => {
      sinon.stub(globalThis, 'fetch').resolves({
        headers : new Headers(),
        status  : 200,
        text    : async (): Promise<string> => 'not json',
      } as any);

      const { message } = await TestDataGenerator.generateRecordsQuery({
        author : alice,
        filter : { schema: 'foo/bar' }
      });

      await expect(client.sendDwnRequest({
        dwnUrl    : testDwnUrl,
        targetDid : alice.did,
        message,
      })).rejects.toThrow('failed to parse json rpc response.');
    });

    it('throws error if response body is empty', async () => {
      sinon.stub(globalThis, 'fetch').resolves({
        headers : new Headers(),
        status  : 502,
        text    : async (): Promise<string> => '',
      } as any);

      const { message } = await TestDataGenerator.generateRecordsQuery({
        author : alice,
        filter : { schema: 'foo/bar' }
      });

      await expect(client.sendDwnRequest({
        dwnUrl    : testDwnUrl,
        targetDid : alice.did,
        message,
      })).rejects.toThrow('failed to parse json rpc response.');
    });

    it('throws error if invalid response exists in the header', async () => {
      const headers = sinon.createStubInstance(Headers, { has: true });
      sinon.stub(globalThis, 'fetch').resolves({ headers } as any);

      // create a generic record with schema `foo/bar`
      const { message: writeMessage, dataBytes } = await TestDataGenerator.generateRecordsWrite({
        author : alice,
        schema : 'foo/bar'
      });


      try {
        await client.sendDwnRequest({
          dwnUrl    : testDwnUrl,
          targetDid : alice.did,
          message   : writeMessage,
          data      : dataBytes,
        });
        throw new Error('Expected an error to be thrown');
      } catch (error:any) {
        expect(error.message).toContain('failed to parse json rpc response.');
      }
    });

    it('throws error if rpc responds with an error', async () => {
      const headers = sinon.createStubInstance(Headers, {
        has : true,
        get : '{ "error": { "message": "message", "code":"code" } }'
      });
      sinon.stub(globalThis, 'fetch').resolves({ headers } as any);

      // create a generic record with schema `foo/bar`
      const { message: writeMessage, dataBytes } = await TestDataGenerator.generateRecordsWrite({
        author : alice,
        schema : 'foo/bar'
      });
      try {
        await client.sendDwnRequest({
          dwnUrl    : testDwnUrl,
          targetDid : alice.did,
          message   : writeMessage,
          data      : dataBytes,
        });
        throw new Error('Expected an error to be thrown');
      } catch (error: any) {
        expect(error.message).toContain('(code) - message');
      }
    });
  });

  describe('HTTP request body framing', () => {
    it('should frame processMessage in the HTTP request body without probing /info', async () => {
      const bodyClient = new HttpDwnRpcClient(undefined, { maxRetries: 0 });
      const jsonRpcResponse = {
        id      : 'test',
        jsonrpc : '2.0',
        result  : { reply: { status: { code: 200, detail: 'OK' }, entries: [] } },
      };
      const fetchStub = sinon.stub(globalThis, 'fetch').resolves({
        status  : 200,
        headers : new Headers(),
        text    : async (): Promise<string> => JSON.stringify(jsonRpcResponse),
      } as any);
      const { message } = await TestDataGenerator.generateRecordsQuery({
        author : alice,
        filter : { schema: 'foo/bar' },
      });

      await bodyClient.sendDwnRequest({
        dwnUrl    : testDwnUrl,
        targetDid : alice.did,
        message,
      });

      expect(fetchStub.calledOnce).toBe(true);
      expect(fetchStub.firstCall.args[0]).toBe(testDwnUrl);
      const fetchOpts = fetchStub.firstCall.args[1] as RequestInit;
      const headers = fetchOpts.headers as Record<string, string>;
      expect(headers['content-type']).toBe(HTTP_DWN_RPC_MEDIA_TYPE);
      expect(headers['dwn-request']).toBeUndefined();
      expect(fetchOpts.body).toBeInstanceOf(Blob);
      expect((fetchOpts as RequestInit & { duplex?: string }).duplex).toBeUndefined();

      const parsed = await parseHttpDwnRpcRequestBody(requestBodyStream(fetchOpts.body!));
      expect(parsed.jsonRpcRequest.method).toBe('dwn.processMessage');
      expect(parsed.jsonRpcRequest.params).toEqual({ target: alice.did, message });
      expect(parsed.dataStream).toBeUndefined();
    });

    it('should stream record data in the framed HTTP request body for replicated apply', async () => {
      const bodyClient = new HttpDwnRpcClient(undefined, { maxRetries: 0 });
      const jsonRpcResponse = {
        id      : 'test',
        jsonrpc : '2.0',
        result  : { result: { kind: 'Applied' } },
      };
      const fetchStub = sinon.stub(globalThis, 'fetch').resolves({
        status  : 200,
        headers : new Headers(),
        text    : async (): Promise<string> => JSON.stringify(jsonRpcResponse),
      } as any);
      const payload = new Uint8Array([1, 3, 5, 7]);
      const data = new ReadableStream<Uint8Array>({
        start(controller): void {
          controller.enqueue(payload);
          controller.close();
        },
      });
      const { message } = await TestDataGenerator.generateRecordsWrite({ author: alice, data: payload });

      await bodyClient.applyReplicatedMessage({
        data,
        dwnUrl    : testDwnUrl,
        message,
        targetDid : alice.did,
      });

      expect(fetchStub.calledOnce).toBe(true);
      const fetchOpts = fetchStub.firstCall.args[1] as RequestInit & { duplex?: string };
      const headers = fetchOpts.headers as Record<string, string>;
      expect(headers['content-type']).toBe(HTTP_DWN_RPC_MEDIA_TYPE);
      expect(fetchOpts.body).toBeInstanceOf(ReadableStream);
      expect(fetchOpts.duplex).toBe('half');
      const parsed = await parseHttpDwnRpcRequestBody(fetchOpts.body as ReadableStream<Uint8Array>);
      expect(parsed.jsonRpcRequest.method).toBe('dwn.applyReplicatedMessage');
      expect(await DataStream.toBytes(parsed.dataStream!)).toEqual(payload);
    });

    it('should deduplicate concurrent getServerInfo lookups', async () => {
      const infoUrl = 'https://info.example/dwn';
      const cache = new DwnServerInfoCacheMemory();
      const client = new HttpDwnRpcClient(cache, { maxRetries: 0 });
      let resolveInfo!: (response: Response) => void;
      const infoResponse = new Promise<Response>(resolve => {
        resolveInfo = resolve;
      });
      const fetchStub = sinon.stub(globalThis, 'fetch').returns(infoResponse);

      const requests = [1, 2].map(async (): Promise<ServerInfo> => client.getServerInfo(infoUrl));
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      resolveInfo({
        ok     : true,
        status : 200,
        json   : async (): Promise<ServerInfo> => ({
          ...testServerInfo(),
          url: infoUrl,
        }),
      } as Response);
      const [first, second] = await Promise.all(requests);

      expect(fetchStub.callCount).toBe(1);
      expect(first).toEqual(second);
    });

    it('should preserve custom extension metadata from GET /info', async () => {
      const infoUrl = 'https://blind-token.example/dwn';
      const cache = new DwnServerInfoCacheMemory();
      const client = new HttpDwnRpcClient(cache, { maxRetries: 0 });
      const blindTokenMeta = {
        audience        : 'dwn-east',
        issuerUrls      : ['https://mint.enbox.id'],
        registrationUrl : `${infoUrl}/registration`,
      };
      sinon.stub(globalThis, 'fetch').resolves({
        ok     : true,
        status : 200,
        json   : async (): Promise<ServerInfo> => ({
          ...testServerInfo(),
          url                      : infoUrl,
          registrationRequirements : ['blind-token-v1'],
          blindToken               : blindTokenMeta,
        }),
      } as Response);

      const serverInfo = await client.getServerInfo(infoUrl);
      expect(serverInfo.registrationRequirements).toEqual(['blind-token-v1']);
      expect(serverInfo.blindToken).toEqual(blindTokenMeta);
    });

    it('should reject malformed non-object GET /info responses without caching them and strip dangerous prototype keys', async () => {
      const cache = new DwnServerInfoCacheMemory();
      const client = new HttpDwnRpcClient(cache, { maxRetries: 0 });
      const fetchStub = sinon.stub(globalThis, 'fetch');

      fetchStub.onFirstCall().resolves({
        ok     : true,
        status : 200,
        json   : async (): Promise<unknown> => JSON.parse(
          '{"url":"https://proto.example","registrationRequirements":[],"version":"1","server":"test","sdkVersion":"1","maxFileSize":10,"webSocketSupport":true,"__proto__":{"polluted":true},"constructor":{"polluted":true},"prototype":{"polluted":true},"customFlag":true}'
        ),
      } as Response);
      const protoInfo = await client.getServerInfo('https://proto.example');
      expect(protoInfo.customFlag).toBe(true);
      expect(Object.prototype.hasOwnProperty.call(protoInfo, '__proto__')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(protoInfo, 'constructor')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(protoInfo, 'prototype')).toBe(false);
      expect(({} as { polluted?: boolean }).polluted).toBeUndefined();

      // Array top-level response must reject rather than caching `{}`.
      fetchStub.onSecondCall().resolves({
        ok     : true,
        status : 200,
        json   : async (): Promise<unknown> => ['unexpected', 'array'],
      } as Response);
      await expect(client.getServerInfo('https://array.example')).rejects.toThrow('Invalid server info response');
      expect(await cache.get('https://array.example')).toBeUndefined();

      // `null` top-level response must reject without caching so a subsequent valid response succeeds.
      fetchStub.onThirdCall().resolves({
        ok     : true,
        status : 200,
        json   : async (): Promise<unknown> => null,
      } as Response);
      fetchStub.onCall(3).resolves({
        ok     : true,
        status : 200,
        json   : async (): Promise<ServerInfo> => ({
          ...testServerInfo(),
          url: 'https://null-then-valid.example',
        }),
      } as Response);
      await expect(client.getServerInfo('https://null-then-valid.example')).rejects.toThrow('Invalid server info response');
      expect(await cache.get('https://null-then-valid.example')).toBeUndefined();

      const recovered = await client.getServerInfo('https://null-then-valid.example');
      expect(recovered.url).toBe('https://null-then-valid.example');
      expect(fetchStub.callCount).toBe(4);
    });

    it('should reject immediately without calling fetch for an already-aborted caller', async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch');
      const bodyClient = new HttpDwnRpcClient(undefined, { maxRetries: 0 });
      const controller = new AbortController();
      controller.abort(new DOMException('already stopped', 'AbortError'));
      const { message } = await TestDataGenerator.generateRecordsQuery({
        author : alice,
        filter : { schema: 'foo/bar' },
      });

      await expect(bodyClient.sendDwnRequest({
        dwnUrl    : 'https://aborted.example/dwn',
        message,
        signal    : controller.signal,
        targetDid : alice.did,
      })).rejects.toThrow('already stopped');
      expect(fetchStub.called).toBe(false);
    });
  });

  describe('retry with exponential backoff', () => {
    it('does not retry a terminal JSON-RPC error returned as HTTP 500', async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch').resolves(Response.json({
        error   : { code: JsonRpcErrorCodes.Forbidden, message: 'local confirmation is unavailable' },
        id      : 'test',
        jsonrpc : '2.0',
      }, { status: 500 }));
      const retryClient = new HttpDwnRpcClient(undefined, { maxRetries: 3 });
      const { message } = await TestDataGenerator.generateRecordsWrite({ author: alice });

      await expect(retryClient.applyReplicatedMessage({
        dwnUrl                             : testDwnUrl,
        targetDid                          : alice.did,
        message,
        includeMaterializationConfirmation : true,
      })).rejects.toMatchObject({ code: JsonRpcErrorCodes.Forbidden });
      expect(fetchStub.calledOnce).toBe(true);
    });

    it('still retries a transient JSON-RPC error returned as HTTP 500', async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch');
      fetchStub.onFirstCall().resolves(Response.json({
        error   : { code: JsonRpcErrorCodes.InternalError, message: 'temporary failure' },
        id      : 'test',
        jsonrpc : '2.0',
      }, { status: 500 }));
      fetchStub.onSecondCall().resolves(Response.json({
        id      : 'test',
        jsonrpc : '2.0',
        result  : { result: { kind: 'Duplicate' } },
      }));
      const retryClient = new HttpDwnRpcClient(undefined, { maxRetries: 2, baseDelayMs: 10 });
      const { message } = await TestDataGenerator.generateRecordsWrite({ author: alice });

      expect(await retryClient.applyReplicatedMessage({
        dwnUrl    : testDwnUrl,
        targetDid : alice.did,
        message,
      })).toEqual({ kind: 'Duplicate' });
      expect(fetchStub.calledTwice).toBe(true);
    });

    it('should retry on 503 and succeed on subsequent attempt', async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch');

      // First call: 503 Service Unavailable
      fetchStub.onFirstCall().resolves({
        status  : 503,
        headers : new Headers(),
        text    : async (): Promise<string> => '',
      } as any);

      // Second call: success
      const jsonRpcResponse = {
        id      : 'test',
        jsonrpc : '2.0',
        result  : { reply: { status: { code: 200, detail: 'OK' }, entries: [] } },
      };
      fetchStub.onSecondCall().resolves({
        status  : 200,
        headers : new Headers(),
        text    : async (): Promise<string> => JSON.stringify(jsonRpcResponse),
      } as any);

      const retryClient = new HttpDwnRpcClient(undefined, { maxRetries: 2, baseDelayMs: 10, maxDelayMs: 50 });
      const { message } = await TestDataGenerator.generateRecordsQuery({
        author : alice,
        filter : { schema: 'foo/bar' }
      });

      const response = await retryClient.sendDwnRequest({
        dwnUrl    : testDwnUrl,
        targetDid : alice.did,
        message,
      });

      expect(response.status.code).toBe(200);
      expect(fetchStub.callCount).toBe(2);
    });

    it('should not retry when the request body is a one-shot ReadableStream', async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch');
      const jsonRpcResponse = {
        id      : 'test',
        jsonrpc : '2.0',
        result  : { reply: { status: { code: 503, detail: 'Service Unavailable' }, entries: [] } },
      };
      fetchStub.resolves({
        status  : 503,
        headers : new Headers(),
        text    : async (): Promise<string> => JSON.stringify(jsonRpcResponse),
      } as any);

      const retryClient = new HttpDwnRpcClient(undefined, { maxRetries: 2, baseDelayMs: 10, maxDelayMs: 50 });
      const { message } = await TestDataGenerator.generateRecordsWrite({ author: alice });
      const dataStream = DataStream.fromBytes(new TextEncoder().encode('one-shot-body'));

      const response = await retryClient.sendDwnRequest({
        dwnUrl    : testDwnUrl,
        targetDid : alice.did,
        message,
        data      : dataStream,
      });

      expect(response.status.code).toBe(503);
      expect(fetchStub.callCount).toBe(1);
    });

    it('should retry on network TypeError and succeed', async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch');

      // First call: network error
      fetchStub.onFirstCall().rejects(new TypeError('Failed to fetch'));

      // Second call: success
      const jsonRpcResponse = {
        id      : 'test',
        jsonrpc : '2.0',
        result  : { reply: { status: { code: 200, detail: 'OK' }, entries: [] } },
      };
      fetchStub.onSecondCall().resolves({
        status  : 200,
        headers : new Headers(),
        text    : async (): Promise<string> => JSON.stringify(jsonRpcResponse),
      } as any);

      const retryClient = new HttpDwnRpcClient(undefined, { maxRetries: 2, baseDelayMs: 10, maxDelayMs: 50 });
      const { message } = await TestDataGenerator.generateRecordsQuery({
        author : alice,
        filter : { schema: 'foo/bar' }
      });

      const response = await retryClient.sendDwnRequest({
        dwnUrl    : testDwnUrl,
        targetDid : alice.did,
        message,
      });

      expect(response.status.code).toBe(200);
      expect(fetchStub.callCount).toBe(2);
    });

    it('should exhaust retries and throw on persistent network error', async () => {
      sinon.stub(globalThis, 'fetch').rejects(new TypeError('Failed to fetch'));

      const retryClient = new HttpDwnRpcClient(undefined, { maxRetries: 2, baseDelayMs: 10, maxDelayMs: 50 });
      const { message } = await TestDataGenerator.generateRecordsQuery({
        author : alice,
        filter : { schema: 'foo/bar' }
      });

      await expect(retryClient.sendDwnRequest({
        dwnUrl    : testDwnUrl,
        targetDid : alice.did,
        message,
      })).rejects.toThrow('Failed to fetch');
    });

    it('should fail fast without retrying on network TypeError when navigator.onLine is false', async () => {
      const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { onLine: false } });

      try {
        const fetchStub = sinon.stub(globalThis, 'fetch').rejects(new TypeError('Failed to fetch'));
        const retryClient = new HttpDwnRpcClient(undefined, { maxRetries: 3, baseDelayMs: 2_000, maxDelayMs: 10_000 });
        const { message } = await TestDataGenerator.generateRecordsQuery({
          author : alice,
          filter : { schema: 'foo/bar' }
        });

        const startedAt = Date.now();
        await expect(retryClient.sendDwnRequest({
          dwnUrl    : testDwnUrl,
          targetDid : alice.did,
          message,
        })).rejects.toThrow('Failed to fetch');

        expect(fetchStub.callCount).toBe(1);
        expect(Date.now() - startedAt).toBeLessThan(500);
      } finally {
        if (originalNavigator === undefined) {
          Reflect.deleteProperty(globalThis, 'navigator');
        } else {
          Object.defineProperty(globalThis, 'navigator', originalNavigator);
        }
      }
    });

    it.each([
      { label: 'navigator.onLine is true', navigatorValue: { onLine: true } },
      { label: 'navigator is absent', navigatorValue: undefined },
    ])('should still retry network TypeError when $label', async ({ navigatorValue }) => {
      const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: navigatorValue });

      try {
        const fetchStub = sinon.stub(globalThis, 'fetch');
        fetchStub.onFirstCall().rejects(new TypeError('Failed to fetch'));
        const jsonRpcResponse = {
          id      : 'test',
          jsonrpc : '2.0',
          result  : { reply: { status: { code: 200, detail: 'OK' }, entries: [] } },
        };
        fetchStub.onSecondCall().resolves({
          status  : 200,
          headers : new Headers(),
          text    : async (): Promise<string> => JSON.stringify(jsonRpcResponse),
        } as any);

        const retryClient = new HttpDwnRpcClient(undefined, { maxRetries: 2, baseDelayMs: 10, maxDelayMs: 50 });
        const { message } = await TestDataGenerator.generateRecordsQuery({
          author : alice,
          filter : { schema: 'foo/bar' }
        });

        const response = await retryClient.sendDwnRequest({
          dwnUrl    : testDwnUrl,
          targetDid : alice.did,
          message,
        });

        expect(response.status.code).toBe(200);
        expect(fetchStub.callCount).toBe(2);
      } finally {
        if (originalNavigator === undefined) {
          Reflect.deleteProperty(globalThis, 'navigator');
        } else {
          Object.defineProperty(globalThis, 'navigator', originalNavigator);
        }
      }
    });

    it('should not retry on non-retryable status codes', async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch');

      // 400 Bad Request is not retryable
      const jsonRpcResponse = {
        id      : 'test',
        jsonrpc : '2.0',
        result  : { reply: { status: { code: 200, detail: 'OK' }, entries: [] } },
      };
      fetchStub.resolves({
        status  : 200,
        headers : new Headers(),
        text    : async (): Promise<string> => JSON.stringify(jsonRpcResponse),
      } as any);

      const retryClient = new HttpDwnRpcClient(undefined, { maxRetries: 2, baseDelayMs: 10, maxDelayMs: 50 });
      const { message } = await TestDataGenerator.generateRecordsQuery({
        author : alice,
        filter : { schema: 'foo/bar' }
      });

      await retryClient.sendDwnRequest({
        dwnUrl    : testDwnUrl,
        targetDid : alice.did,
        message,
      });

      // Should only be called once — no retry needed.
      expect(fetchStub.callCount).toBe(1);
    });

    it('should respect retry-after header on 429', async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch');

      // First call: 429 with retry-after: 0 (minimal delay for testing)
      fetchStub.onFirstCall().resolves({
        status  : 429,
        headers : new Headers({ 'retry-after': '0' }),
        text    : async (): Promise<string> => '',
      } as any);

      // Second call: success
      const jsonRpcResponse = {
        id      : 'test',
        jsonrpc : '2.0',
        result  : { reply: { status: { code: 200, detail: 'OK' }, entries: [] } },
      };
      fetchStub.onSecondCall().resolves({
        status  : 200,
        headers : new Headers(),
        text    : async (): Promise<string> => JSON.stringify(jsonRpcResponse),
      } as any);

      const retryClient = new HttpDwnRpcClient(undefined, { maxRetries: 2, baseDelayMs: 10, maxDelayMs: 50 });
      const { message } = await TestDataGenerator.generateRecordsQuery({
        author : alice,
        filter : { schema: 'foo/bar' }
      });

      const response = await retryClient.sendDwnRequest({
        dwnUrl    : testDwnUrl,
        targetDid : alice.did,
        message,
      });

      expect(response.status.code).toBe(200);
      expect(fetchStub.callCount).toBe(2);
    });

    it('should cap retry-after at the configured maximum delay', async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch');
      fetchStub.onFirstCall().resolves({
        status  : 503,
        headers : new Headers({ 'retry-after': '2' }),
        text    : async (): Promise<string> => '',
      } as Response);
      fetchStub.onSecondCall().resolves({
        status  : 200,
        headers : new Headers(),
        text    : async (): Promise<string> => JSON.stringify({
          id      : 'test',
          jsonrpc : '2.0',
          result  : { reply: { status: { code: 200, detail: 'OK' }, entries: [] } },
        }),
      } as Response);
      const retryClient = new HttpDwnRpcClient(
        undefined,
        { maxRetries: 1, baseDelayMs: 10, maxDelayMs: 25 },
      );
      const { message } = await TestDataGenerator.generateRecordsQuery({
        author : alice,
        filter : { schema: 'foo/bar' },
      });

      const startedAt = Date.now();
      await retryClient.sendDwnRequest({ dwnUrl: testDwnUrl, targetDid: alice.did, message });

      expect(Date.now() - startedAt).toBeLessThan(1_000);
      expect(fetchStub.callCount).toBe(2);
    });

    it('should not reuse retry-after after a later network failure', async () => {
      const { message } = await TestDataGenerator.generateRecordsQuery({
        author : alice,
        filter : { schema: 'foo/bar' },
      });
      const clock = sinon.useFakeTimers();
      const fetchStub = sinon.stub(globalThis, 'fetch');
      fetchStub.onFirstCall().resolves({
        status  : 503,
        headers : new Headers({ 'retry-after': '2' }),
        text    : async (): Promise<string> => '',
      } as Response);
      fetchStub.onSecondCall().rejects(new TypeError('connection reset'));
      fetchStub.onThirdCall().resolves({
        status  : 200,
        headers : new Headers(),
        text    : async (): Promise<string> => JSON.stringify({
          id      : 'test',
          jsonrpc : '2.0',
          result  : { reply: { status: { code: 200, detail: 'OK' }, entries: [] } },
        }),
      } as Response);
      const retryClient = new HttpDwnRpcClient(
        undefined,
        { maxRetries: 2, baseDelayMs: 10, maxDelayMs: 2_000 },
      );

      const request = retryClient.sendDwnRequest({ dwnUrl: testDwnUrl, targetDid: alice.did, message });
      await clock.tickAsync(2_000);
      expect(fetchStub.callCount).toBe(2);
      await clock.tickAsync(50);

      expect(fetchStub.callCount).toBe(3);
      await request;
      clock.restore();
    });

    it('should not retry when maxRetries is 0', async () => {
      sinon.stub(globalThis, 'fetch').rejects(new TypeError('Failed to fetch'));

      const retryClient = new HttpDwnRpcClient(undefined, { maxRetries: 0 });
      const { message } = await TestDataGenerator.generateRecordsQuery({
        author : alice,
        filter : { schema: 'foo/bar' }
      });

      await expect(retryClient.sendDwnRequest({
        dwnUrl    : testDwnUrl,
        targetDid : alice.did,
        message,
      })).rejects.toThrow('Failed to fetch');
    });

    it('should exhaust retries and return last response on persistent retryable status', async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch');

      // All calls return 503.
      const body = JSON.stringify({
        id      : 'test',
        jsonrpc : '2.0',
        result  : { reply: { status: { code: 503, detail: 'Service Unavailable' }, entries: [] } },
      });
      fetchStub.resolves({
        status  : 503,
        headers : new Headers(),
        text    : async (): Promise<string> => body,
      } as any);

      const retryClient = new HttpDwnRpcClient(undefined, { maxRetries: 2, baseDelayMs: 10, maxDelayMs: 50 });
      const { message } = await TestDataGenerator.generateRecordsQuery({
        author : alice,
        filter : { schema: 'foo/bar' }
      });

      // After exhausting retries the last response is returned (not thrown).
      const response = await retryClient.sendDwnRequest({
        dwnUrl    : testDwnUrl,
        targetDid : alice.did,
        message,
      });

      expect(response.status.code).toBe(503);
      // 1 initial + 2 retries = 3 total calls.
      expect(fetchStub.callCount).toBe(3);
    });

    it('should apply per-attempt timeout via AbortSignal', async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch');

      // Verify that every fetch call receives a signal.
      const jsonRpcResponse = {
        id      : 'test',
        jsonrpc : '2.0',
        result  : { reply: { status: { code: 200, detail: 'OK' }, entries: [] } },
      };
      fetchStub.callsFake(async (_url: string, init?: RequestInit): Promise<Response> => {
        // The fetchWithRetry method should always attach a signal.
        expect(init?.signal).toBeDefined();
        expect(init!.signal!.aborted).toBe(false);
        return {
          status  : 200,
          headers : new Headers(),
          text    : async (): Promise<string> => JSON.stringify(jsonRpcResponse),
        } as any;
      });

      const retryClient = new HttpDwnRpcClient(undefined, { maxRetries: 1, baseDelayMs: 10, maxDelayMs: 50 });
      const { message } = await TestDataGenerator.generateRecordsQuery({
        author : alice,
        filter : { schema: 'foo/bar' }
      });

      const response = await retryClient.sendDwnRequest({
        dwnUrl    : testDwnUrl,
        targetDid : alice.did,
        message,
      });

      expect(response.status.code).toBe(200);
      expect(fetchStub.callCount).toBe(1);
    });

    it('should not retry on non-retryable errors (e.g. RangeError)', async () => {
      sinon.stub(globalThis, 'fetch').rejects(new RangeError('Invalid argument'));

      const retryClient = new HttpDwnRpcClient(undefined, { maxRetries: 3, baseDelayMs: 10, maxDelayMs: 50 });
      const { message } = await TestDataGenerator.generateRecordsQuery({
        author : alice,
        filter : { schema: 'foo/bar' }
      });

      await expect(retryClient.sendDwnRequest({
        dwnUrl    : testDwnUrl,
        targetDid : alice.did,
        message,
      })).rejects.toThrow('Invalid argument');
    });
  });

  describe('caller-provided AbortSignal', () => {
    it('should pass the caller signal through to fetch so an abort cancels the in-flight request', async () => {
      // Capture whatever signal `fetch` ultimately receives so we can prove
      // it propagates from the DwnRpcRequest down through fetchWithRetry.
      let capturedSignal: AbortSignal | undefined;
      sinon.stub(globalThis, 'fetch').callsFake((async (_url: any, init?: any) => {
        capturedSignal = init?.signal as AbortSignal | undefined;
        // Hang forever unless the signal aborts.
        return await new Promise<Response>((_resolve, reject) => {
          const sig = init?.signal as AbortSignal | undefined;
          if (sig) {
            const onAbort = (): void => reject(new DOMException('aborted', 'AbortError'));
            if (sig.aborted) {
              onAbort();
            } else {
              sig.addEventListener('abort', onAbort, { once: true });
            }
          }
        });
      }) as any);

      const client = new HttpDwnRpcClient(undefined, { maxRetries: 3, baseDelayMs: 10, maxDelayMs: 50 });
      const { message } = await TestDataGenerator.generateRecordsQuery({
        author : alice,
        filter : { schema: 'foo/bar' }
      });

      const controller = new AbortController();
      const sendPromise = client.sendDwnRequest({
        dwnUrl    : testDwnUrl,
        targetDid : alice.did,
        message,
        signal    : controller.signal,
      });

      // Give the stubbed fetch a tick to capture the signal, then abort.
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
      controller.abort();

      await expect(sendPromise).rejects.toThrow();
      expect(capturedSignal).toBeInstanceOf(AbortSignal);
    });

    it('should short-circuit the retry loop when the caller signal aborts (AbortError is non-retryable)', async () => {
      // If the caller-supplied signal aborts, the retry loop must NOT keep
      // trying — that would defeat the entire latency-budget mechanism. We
      // assert exactly one fetch attempt despite a retry budget of 3.
      const fetchStub = sinon.stub(globalThis, 'fetch');
      fetchStub.callsFake((async (_url: any, init?: any) => {
        return await new Promise<Response>((_resolve, reject) => {
          const sig = init?.signal as AbortSignal | undefined;
          if (sig) {
            const onAbort = (): void => reject(new DOMException('aborted', 'AbortError'));
            if (sig.aborted) {
              onAbort();
            } else {
              sig.addEventListener('abort', onAbort, { once: true });
            }
          }
        });
      }) as any);

      const client = new HttpDwnRpcClient(undefined, { maxRetries: 3, baseDelayMs: 10, maxDelayMs: 50 });
      const { message } = await TestDataGenerator.generateRecordsQuery({
        author : alice,
        filter : { schema: 'foo/bar' }
      });

      const sendPromise = client.sendDwnRequest({
        dwnUrl    : testDwnUrl,
        targetDid : alice.did,
        message,
        signal    : AbortSignal.timeout(20),
      });

      await expect(sendPromise).rejects.toThrow();
      // One attempt only — AbortError must NOT be treated as retryable.
      expect(fetchStub.callCount).toBe(1);
    });

    it('should abort while waiting for retry backoff', async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch').resolves({
        status  : 503,
        headers : new Headers({ 'retry-after': '60' }),
        text    : async (): Promise<string> => '',
      } as Response);
      const client = new HttpDwnRpcClient(
        undefined,
        { maxRetries: 3, baseDelayMs: 10, maxDelayMs: 60_000 },
      );
      const { message } = await TestDataGenerator.generateRecordsQuery({
        author : alice,
        filter : { schema: 'foo/bar' },
      });

      const startedAt = Date.now();
      await expect(client.sendDwnRequest({
        dwnUrl    : testDwnUrl,
        targetDid : alice.did,
        message,
        signal    : AbortSignal.timeout(20),
      })).rejects.toThrow();

      expect(Date.now() - startedAt).toBeLessThan(2_000);
      expect(fetchStub.callCount).toBe(1);
    });
  });

  describe('getServerInfo', () => {
    it('fetches server info from a DWN server', async () => {
      const serverInfo = await client.getServerInfo(testDwnUrl);
      expect(serverInfo.maxFileSize).toBeDefined();
      expect(typeof serverInfo.webSocketSupport).toBe('boolean');
      expect(Array.isArray(serverInfo.registrationRequirements)).toBe(true);
    });

    it('returns cached server info on subsequent calls', async () => {
      const serverInfo1 = await client.getServerInfo(testDwnUrl);
      const serverInfo2 = await client.getServerInfo(testDwnUrl);
      expect(serverInfo1).toEqual(serverInfo2);
    });

    it('throws when server returns a non-ok response', async () => {
      sinon.stub(globalThis, 'fetch').resolves({
        ok         : false,
        status     : 404,
        statusText : 'Not Found',
      } as Response);

      try {
        await client.getServerInfo('http://localhost:9999');
        throw new Error('Expected an error to be thrown');
      } catch (error: any) {
        expect(error.message).toContain('HTTP (404)');
      }
    });

    it('throws when fetch fails', async () => {
      sinon.stub(globalThis, 'fetch').rejects(new Error('network error'));

      try {
        await client.getServerInfo('http://localhost:9999');
        throw new Error('Expected an error to be thrown');
      } catch (error: any) {
        expect(error.message).toContain('Error encountered while processing response');
        expect(error.message).toContain('network error');
      }
    });

    it('retries on transient failure then succeeds for getServerInfo', async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch');

      // First call: 503
      fetchStub.onFirstCall().resolves({
        status  : 503,
        headers : new Headers(),
      } as any);

      // Second call: success
      fetchStub.onSecondCall().resolves({
        ok     : true,
        status : 200,
        json   : async (): Promise<any> => ({
          maxFileSize              : 1_000_000,
          registrationRequirements : [],
          server                   : 'test-server',
          sdkVersion               : '1.0.0',
          url                      : 'http://localhost:9999',
          version                  : '1.0.0',
          webSocketSupport         : true,
        }),
      } as any);

      const retryClient = new HttpDwnRpcClient(undefined, { maxRetries: 2, baseDelayMs: 10, maxDelayMs: 50 });
      const serverInfo = await retryClient.getServerInfo('http://localhost:9999');

      expect(serverInfo.maxFileSize).toBe(1_000_000);
      expect(fetchStub.callCount).toBe(2);
    });

    it('accepts a custom server info cache', async () => {
      const customCache = new DwnServerInfoCacheMemory({ ttl: '1h' });
      const customClient = new HttpDwnRpcClient(customCache);
      const serverInfo = await customClient.getServerInfo(testDwnUrl);
      expect(serverInfo.maxFileSize).toBeDefined();

      // verify it was cached in the custom cache
      const cached = await customCache.get(testDwnUrl);
      expect(cached).toEqual(serverInfo);
    });
  });
});

function requestBodyStream(body: BodyInit): ReadableStream<Uint8Array> {
  return new Response(body).body!;
}

function testServerInfo(): ServerInfo {
  return {
    maxFileSize              : 100 * 1024 * 1024,
    registrationRequirements : [],
    server                   : '@enbox/dwn-server',
    sdkVersion               : 'test',
    url                      : testDwnUrl,
    version                  : 'test',
    webSocketSupport         : true,
  };
}
