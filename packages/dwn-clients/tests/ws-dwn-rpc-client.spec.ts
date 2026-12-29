import type { Persona } from '@enbox/dwn-sdk-js/testing';
import type { ServerInfo } from '../src/server-info-types.js';
import type { DwnSubscriptionHandler, DwnSubscriptionMessage, ResubscribeFactory } from '../src/dwn-rpc-types.js';
import type { GenericMessage, ModuleDefinition, ProgressToken, RecordsWriteMessage } from '@enbox/dwn-sdk-js';

import sinon from 'sinon';

import { HttpDwnRpcClient } from '../src/http-dwn-rpc-client.js';
import { JsonRpcSocket } from '../src/json-rpc-socket.js';
import { RateLimitError } from '../src/rate-limit-error.js';
import { TestDataGenerator } from '@enbox/dwn-sdk-js/testing';
import { WebSocketDwnRpcClient } from '../src/web-socket-clients.js';
import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { createJsonRpcErrorResponse, createJsonRpcRequest, createJsonRpcSubscriptionRequest, JsonRpcErrorCodes } from '../src/json-rpc.js';
import {
  DataStream, DwnConstant, DwnErrorCode, DwnInterfaceName, DwnMethodName, Encoder, Jws, Message, MessagesRead, ModulesConfigure, RecordsRead,
} from '@enbox/dwn-sdk-js';
import { DwnRpcError, SocketUnavailableError, SubscriptionHandlerTerminalError } from '../src/dwn-rpc-error.js';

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

function testServerInfo(maxFileSize = 100 * 1024 * 1024): ServerInfo {
  return {
    maxFileSize,
    registrationRequirements : [],
    server                   : '@enbox/dwn-server',
    sdkVersion               : '0.0.0-test',
    url                      : testDwnUrl,
    version                  : '0.0.0-test',
    webSocketSupport         : true,
  };
}

function connectionKeyForDwnUrl(dwnUrl: string): string {
  const normalized = new URL(dwnUrl).toString();
  return normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
}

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

/**
 * Polls `predicate` until it returns true or the timeout elapses. Use this instead of a
 * fixed sleep when waiting for asynchronous WebSocket subscription events: a fixed sleep
 * races the event-arrival window and flakes under CI load, whereas this waits exactly as
 * long as needed (up to `timeoutMs`) and fails with a clear message if the events never
 * arrive.
 */
async function waitForCondition(
  predicate: () => boolean,
  { timeoutMs = 5000, intervalMs = 10 }: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`waitForCondition: timed out after ${timeoutMs}ms waiting for the expected events`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

describe('WebSocketDwnRpcClient', () => {
  const client = new WebSocketDwnRpcClient();
  const httpClient = new HttpDwnRpcClient();
  let alice: Persona;
  let socketDwnUrl: string;


  beforeEach(async () => {
    sinon.restore();

    // we set the client to a websocket url
    const dwnUrl = new URL(testDwnUrl);
    dwnUrl.protocol = dwnUrl.protocol === 'http:' ? 'ws:' : 'wss:';
    socketDwnUrl = dwnUrl.toString();

    // clear cached connections so each test gets a fresh socket
    (WebSocketDwnRpcClient as any)['connections'].clear();
    (WebSocketDwnRpcClient as any)['pendingConnections'].clear();

    mock.restore();
    alice = await TestDataGenerator.generateDidKeyPersona();
    sinon.stub(client, 'getServerInfo').resolves(testServerInfo());
  });

  afterEach(() => {
    sinon.restore();
  });

  afterAll(() => {
    sinon.restore();
    mock.restore();
  });

  describe('sendDwnRequest', () => {
    it('rejects with SocketUnavailableError when the connection cannot be established', async () => {
      const { message } = await TestDataGenerator.generateRecordsQuery({
        author : alice,
        filter : { schema: 'foo/bar' },
      });

      // Nothing listens on this port: establishment fails before any request
      // is transmitted. The typed rejection preserves that retry-safe boundary
      // while the connection detail remains redacted.
      const rejection = await client.sendDwnRequest({
        dwnUrl    : 'ws://127.0.0.1:59987',
        targetDid : alice.did,
        message,
      }).catch((error: unknown) => error);

      expect(rejection).toBeInstanceOf(SocketUnavailableError);
    });

    it('sends request', async () => {
      // create a generic records query
      const { message } = await TestDataGenerator.generateRecordsQuery({
        author : alice,
        filter : {
          schema: 'foo/bar'
        }
      });

      const response = await client.sendDwnRequest({
        dwnUrl    : socketDwnUrl,
        targetDid : alice.did,
        message,
      });

      // should return success but without any records as none exist yet
      expect(response.status.code).toBe(200);
      expect(response.entries).toBeDefined();
      expect(response.entries).toHaveLength(0);
    });

    it('only supports WebSocket and Secure WebSocket modules', async () => {
      // deliberately set 'http' as the module
      const dwnUrl = new URL(testDwnUrl);
      dwnUrl.protocol = 'http:';
      const httpDwnUrl = dwnUrl.toString();

      // create a generic records query
      const { message } = await TestDataGenerator.generateRecordsQuery({
        author : alice,
        filter : {
          schema: 'foo/bar'
        }
      });

      try {
        await client.sendDwnRequest({
          dwnUrl    : httpDwnUrl,
          targetDid : alice.did,
          message,
        });
        throw new Error('Expected an error to be thrown');
      } catch (error: any) {
        expect(error.message).toBe('Invalid websocket protocol http:');
      }
    });

    it('rejects invalid connection', async () => {
      const invalidDwnUrl = 'ws://127.0.0.1:10';

      // create a generic records query
      const { message } = await TestDataGenerator.generateRecordsQuery({
        author : alice,
        filter : {
          schema: 'foo/bar'
        }
      });

      // avoid print default error logging
      spyOn(console, 'error').mockImplementation(() => {});

      try {
        await client.sendDwnRequest({
          dwnUrl    : invalidDwnUrl, // invalid host
          targetDid : alice.did,
          message,
        }, { connectTimeout: 5 }); // set a short connect timeout
        throw new Error('Expected an error to be thrown');
      } catch (error: any) {
        expect(error.message).toContain(`Error connecting to ${connectionKeyForDwnUrl(invalidDwnUrl)}`);
      }
    });

    it('redacts the local-node token from connection errors', async () => {
      const localNodeToken = 'local-node-token-that-must-not-leak';
      const authClient = new WebSocketDwnRpcClient(
        { getServerInfo: async (): Promise<ServerInfo> => testServerInfo() },
        { getBearerToken: (): string => localNodeToken },
      );
      const createConnectionStub = sinon.stub(WebSocketDwnRpcClient as any, 'createConnection').callsFake(async (url: URL): Promise<never> => {
        throw new Error(`connection refused for ${url.toString()}`);
      });
      const { message } = await TestDataGenerator.generateRecordsQuery({
        author : alice,
        filter : { schema: 'foo/bar' },
      });

      let connectionError: Error | undefined;
      try {
        await authClient.sendDwnRequest({
          dwnUrl    : 'ws://native-user:native-password@127.0.0.1:10',
          targetDid : alice.did,
          message,
        });
      } catch (error: unknown) {
        connectionError = error as Error;
      }

      expect(createConnectionStub.calledOnce).toBe(true);
      expect(connectionError?.message).toContain('Error connecting to ws://127.0.0.1:10/');
      expect(connectionError?.message).not.toContain('localNodeToken');
      expect(connectionError?.message).not.toContain(localNodeToken);
      expect(connectionError?.message).not.toContain('native-user');
      expect(connectionError?.message).not.toContain('native-password');
    });

    it('surfaces machine-readable errorCode on a rejected message', async () => {
      // install the default test module and write a module record for alice via http
      // (RecordsWrite is http-only by design; the socket transport carries the rejection reply)
      await installDefaultTestModuleViaHttp(httpClient, testDwnUrl, alice);
      const { message: writeMessage, dataBytes } = await TestDataGenerator.generateRecordsWrite({
        author     : alice,
        module     : defaultTestModuleDefinition.module,
        modulePath : 'testRecord',
      });
      const writeResponse = await httpClient.sendDwnRequest({
        dwnUrl    : testDwnUrl,
        targetDid : alice.did,
        message   : writeMessage,
        data      : dataBytes,
      });
      expect(writeResponse.status.code).toBe(202);

      // bob attempts to read alice's message — the engine rejects with a DwnError over the socket
      const bob = await TestDataGenerator.generateDidKeyPersona();
      const { message: readMessage } = await MessagesRead.create({
        messageCid : await Message.getCid(writeMessage),
        signer     : Jws.createSigner(bob),
      });

      const rejectedReply = await client.sendDwnRequest({
        dwnUrl    : socketDwnUrl,
        targetDid : alice.did,
        message   : readMessage,
      });

      expect(rejectedReply.status.code).toBe(401);
      expect(rejectedReply.status.detail).toContain(DwnErrorCode.MessagesReadAuthorizationFailed);
      expect(rejectedReply.status.errorCode).toBe(DwnErrorCode.MessagesReadAuthorizationFailed);
    });

    it('responds to RecordsRead messages with inline hydration for <= 30 KB and 0-byte records and omits data for > 30 KB', async () => {
      // install the default test module so the DWN accepts the records
      await installDefaultTestModuleViaHttp(httpClient, testDwnUrl, alice);

      const writeViaHttp = async (data: Uint8Array): Promise<string> => {
        const { message: writeMessage } = await TestDataGenerator.generateRecordsWrite({
          author : alice,
          schema : 'foo/bar',
          data,
        });
        const writeResponse = await httpClient.sendDwnRequest({
          dwnUrl    : testDwnUrl,
          targetDid : alice.did,
          message   : writeMessage,
          data,
        });
        expect(writeResponse.status.code).toBe(202);
        return writeMessage.recordId;
      };

      const smallData = new TextEncoder().encode('direct ws inline payload');
      const emptyData = new Uint8Array(0);
      const largeData = new Uint8Array(DwnConstant.maxDataSizeAllowedToBeEncoded + 1024);
      for (let i = 0; i < largeData.length; i++) {
        largeData[i] = i % 251;
      }

      const smallRecordId = await writeViaHttp(smallData);
      const emptyRecordId = await writeViaHttp(emptyData);
      const largeRecordId = await writeViaHttp(largeData);

      // Small (<= 30 KB) record hydrates inline encodedData into a ReadableStream.
      const { message: smallRead } = await RecordsRead.create({
        signer : alice.signer,
        filter : { recordId: smallRecordId },
      });
      const smallResponse = await client.sendDwnRequest({
        dwnUrl    : socketDwnUrl,
        targetDid : alice.did,
        message   : smallRead,
      });
      expect(smallResponse.status.code).toBe(200);
      expect(smallResponse.entry?.recordsWrite?.recordId).toBe(smallRecordId);
      expect(smallResponse.entry?.encodedData).toBeUndefined();
      expect(smallResponse.entry?.data).toBeInstanceOf(ReadableStream);
      expect(await DataStream.toBytes(smallResponse.entry!.data!)).toEqual(smallData);

      // 0-byte record hydrates empty string encodedData into an empty ReadableStream.
      const { message: emptyRead } = await RecordsRead.create({
        signer : alice.signer,
        filter : { recordId: emptyRecordId },
      });
      const emptyResponse = await client.sendDwnRequest({
        dwnUrl    : socketDwnUrl,
        targetDid : alice.did,
        message   : emptyRead,
      });
      expect(emptyResponse.status.code).toBe(200);
      expect(emptyResponse.entry?.recordsWrite?.recordId).toBe(emptyRecordId);
      expect(emptyResponse.entry?.encodedData).toBeUndefined();
      expect(emptyResponse.entry?.data).toBeInstanceOf(ReadableStream);
      expect(await DataStream.toBytes(emptyResponse.entry!.data!)).toEqual(emptyData);

      // > 30 KB record returns 200 metadata without encodedData or data over direct ws://.
      const { message: largeRead } = await RecordsRead.create({
        signer : alice.signer,
        filter : { recordId: largeRecordId },
      });
      const largeResponse = await client.sendDwnRequest({
        dwnUrl    : socketDwnUrl,
        targetDid : alice.did,
        message   : largeRead,
      });
      expect(largeResponse.status.code).toBe(200);
      expect(largeResponse.entry?.recordsWrite?.recordId).toBe(largeRecordId);
      expect(largeResponse.entry?.encodedData).toBeUndefined();
      expect(largeResponse.entry?.data).toBeUndefined();
    });

    it('subscribes to updates to a record', async () => {
      // install the default test module so the DWN accepts the record
      await installDefaultTestModuleViaHttp(httpClient, testDwnUrl, alice);

      // create an initial record, we will subscribe to updates of this record
      const { message: writeMessage, dataBytes, recordsWrite } = await TestDataGenerator.generateRecordsWrite({
        author : alice,
        schema : 'foo/bar'
      });

      // write the message using the http client as we currently do not support `RecordsWrite` via sockets.
      const writeResponse = await httpClient.sendDwnRequest({
        dwnUrl    : testDwnUrl,
        targetDid : alice.did,
        message   : writeMessage,
        data      : dataBytes,
      });
      expect(writeResponse.status.code).toBe(202);

      // create a subscription
      const { message: subscribeMessage } = await TestDataGenerator.generateRecordsSubscribe({
        author : alice,
        filter : {
          recordId: writeMessage.recordId,
        }
      });

      const dataCids:string[] = [];
      const subscriptionHandler: DwnSubscriptionHandler = (msg) => {
        if (msg.type !== 'event') { return; }
        const { message, initialWrite } = msg.event;
        expect(initialWrite!.recordId).toBe(writeMessage.recordId);
        expect(initialWrite!.descriptor.dataCid).toBe(writeMessage.descriptor.dataCid);
        if (message.descriptor.interface + message.descriptor.method === DwnInterfaceName.Records + DwnMethodName.Write) {
          dataCids.push((message as RecordsWriteMessage).descriptor.dataCid);
        }
      };

      const subscribeResponse = await client.sendDwnRequest({
        dwnUrl       : socketDwnUrl,
        targetDid    : alice.did,
        message      : subscribeMessage,
        subscription : { handler: subscriptionHandler },
      });
      expect(subscribeResponse.status.code).toBe(200);
      expect(subscribeResponse.subscription).toBeDefined();

      // update the record
      const { message: update1, recordsWrite: updateWrite, dataBytes: update1Data } = await TestDataGenerator.generateFromRecordsWrite({
        existingWrite : recordsWrite,
        author        : alice,
      });

      let updateReply = await httpClient.sendDwnRequest({
        dwnUrl    : testDwnUrl,
        targetDid : alice.did,
        message   : update1,
        data      : update1Data,
      });
      expect(updateReply.status.code).toBe(202);

      // The durable feed retains current state: the next write can prune this
      // version before a delayed feed read sees it. Observe each update before replacing it.
      await waitForCondition(() => dataCids.includes(update1.descriptor.dataCid));

      // make another update
      const { message: update2, dataBytes: update2Data } = await TestDataGenerator.generateFromRecordsWrite({
        existingWrite : updateWrite,
        author        : alice,
      });
      updateReply = await httpClient.sendDwnRequest({
        dwnUrl    : testDwnUrl,
        targetDid : alice.did,
        message   : update2,
        data      : update2Data,
      });
      expect(updateReply.status.code).toBe(202);

      // Wait deterministically for both update events to arrive rather than a fixed
      // sleep that races event delivery and flakes under CI load (see `waitForCondition`).
      await waitForCondition(() =>
        dataCids.includes(update1.descriptor.dataCid) &&
        dataCids.includes(update2.descriptor.dataCid)
      );
      await subscribeResponse.subscription!.close();

      expect(dataCids).toEqual(expect.arrayContaining([
        update1.descriptor.dataCid,
        update2.descriptor.dataCid
      ]));
    });

    describe('processMessage', () => {
      it('preserves typed JSON-RPC errors exactly as the HTTP path does', async () => {
        const { message } = await TestDataGenerator.generateRecordsQuery({
          author : alice,
          filter : {
            schema: 'foo/bar'
          }
        });

        const socket = await JsonRpcSocket.connect(socketDwnUrl);
        const connection = {
          subscriptions: new Map(),
          socket,
        };

        const requestSpy = spyOn(socket, 'request').mockResolvedValue({
          jsonrpc : '2.0',
          id      : 'id',
          error   : { message: 'some error', code: JsonRpcErrorCodes.BadRequest, data: { code: 'SomeTypedFailure' } }
        });

        try {
          await WebSocketDwnRpcClient['processMessage'](connection, alice.did, message);
          throw new Error('Expected an error to be thrown');
        } catch (error: any) {
          expect(error).toBeInstanceOf(DwnRpcError);
          expect(error.code).toBe(JsonRpcErrorCodes.BadRequest);
          expect(error.data).toEqual({ code: 'SomeTypedFailure' });
          expect(error.terminal).toBe(true);
        }

        requestSpy.mockResolvedValue({
          jsonrpc : '2.0',
          id      : 'id',
          error   : { message: 'slow down', code: JsonRpcErrorCodes.TooManyRequests, data: { retryAfterSec: 9 } }
        });

        try {
          await WebSocketDwnRpcClient['processMessage'](connection, alice.did, message);
          throw new Error('Expected an error to be thrown');
        } catch (error: any) {
          expect(error).toBeInstanceOf(RateLimitError);
          expect(error.retryAfterSec).toBe(9);
        }
      });

      it('aborts direct ws:// sendDwnRequest while getConnection is pending without disrupting concurrent callers', async () => {
        const realCreateConnection = (WebSocketDwnRpcClient as any)['createConnection'].bind(WebSocketDwnRpcClient);
        let releaseConnect!: () => void;
        const gate = new Promise<void>((resolve) => { releaseConnect = resolve; });
        const createStub = sinon.stub(WebSocketDwnRpcClient as any, 'createConnection').callsFake(async (url: URL) => {
          await gate;
          return realCreateConnection(url);
        });

        const { message } = await TestDataGenerator.generateRecordsQuery({
          author : alice,
          filter : { schema: 'foo/bar' },
        });

        const controllerA = new AbortController();
        const abortReason = new Error('caller A cancelled during connect');
        try {
          const callerA = client.sendDwnRequest({
            dwnUrl    : socketDwnUrl,
            targetDid : alice.did,
            message,
            signal    : controllerA.signal,
          }).catch((error: unknown) => error);
          const callerB = client.sendDwnRequest({
            dwnUrl    : socketDwnUrl,
            targetDid : alice.did,
            message,
          });

          expect(createStub.calledOnce).toBe(true);
          controllerA.abort(abortReason);
          expect(await callerA).toBe(abortReason);

          releaseConnect();
          const replyB = await callerB;
          expect(replyB.status.code).toBe(200);
        } finally {
          await WebSocketDwnRpcClient.closeAllConnections();
        }
      });

      it('deducts getConnection time from timeoutMs and rejects expired budgets on direct ws:// sendDwnRequest', async () => {
        const { message } = await TestDataGenerator.generateRecordsQuery({
          author : alice,
          filter : { schema: 'foo/bar' },
        });

        // Pre-send validation rejects 0 and invalid timeoutMs without connecting.
        const createSpy = sinon.stub(WebSocketDwnRpcClient as any, 'createConnection');
        const zeroErr = await client.sendDwnRequest({
          dwnUrl    : socketDwnUrl,
          targetDid : alice.did,
          message,
          timeoutMs : 0,
        }).catch((error: unknown) => error);
        expect(zeroErr).toBeInstanceOf(DOMException);
        expect((zeroErr as DOMException).name).toBe('TimeoutError');
        const negErr = await client.sendDwnRequest({
          dwnUrl    : socketDwnUrl,
          targetDid : alice.did,
          message,
          timeoutMs : -1,
        }).catch((error: unknown) => error);
        expect(negErr).toBeInstanceOf(TypeError);
        expect(createSpy.called).toBe(false);

        const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
        try {
          // Connect takes 150ms out of 500ms budget -> socket.request receives 350ms.
          const socketRequest = sinon.stub().resolves({
            jsonrpc : '2.0',
            id      : 'id',
            result  : { reply: { status: { code: 200, detail: 'OK' }, entries: [] } },
          });
          createSpy.callsFake(async () => {
            await new Promise<void>((resolve) => setTimeout(resolve, 150));
            return {
              socket        : { isConnected: true, request: socketRequest, close: (): void => {} },
              subscriptions : new Map(),
              url           : socketDwnUrl,
            };
          });

          const okPending = client.sendDwnRequest({
            dwnUrl    : socketDwnUrl,
            targetDid : alice.did,
            message,
            timeoutMs : 500,
          });
          await clock.tickAsync(150);
          const okReply = await okPending;
          expect(okReply.status.code).toBe(200);
          expect(socketRequest.firstCall.args[1]).toEqual({ signal: undefined, timeoutMs: 350 });

          // Clear pool and test connect taking longer than timeoutMs -> TimeoutError without sending.
          (WebSocketDwnRpcClient as any)['connections'].clear();
          createSpy.callsFake(async () => {
            await new Promise<void>((resolve) => setTimeout(resolve, 500));
            return {
              socket        : { isConnected: true, request: socketRequest, close: (): void => {} },
              subscriptions : new Map(),
              url           : socketDwnUrl,
            };
          });

          const expiredPending = client.sendDwnRequest({
            dwnUrl    : socketDwnUrl,
            targetDid : alice.did,
            message,
            timeoutMs : 200,
          }).catch((error: unknown) => error);
          await clock.tickAsync(200);
          const expiredErr = await expiredPending;
          expect(expiredErr).toBeInstanceOf(DOMException);
          expect((expiredErr as DOMException).name).toBe('TimeoutError');
          expect(socketRequest.callCount).toBe(1);
          // Drain the background createConnection timer cleanly before restoring fake timers.
          await clock.tickAsync(300);
        } finally {
          clock.restore();
        }
      });

      it('honors signal abort and timeoutMs across direct ws:// applyReplicatedMessage pre-send awaits', async () => {
        const { message: writeMessage } = await TestDataGenerator.generateRecordsWrite({ author: alice });

        // 1. Abort while maxPayloadBytesForReplicatedApply (getServerInfo) is pending.
        let releaseInfo!: (info: ServerInfo) => void;
        (client.getServerInfo as sinon.SinonStub).callsFake(() => new Promise<ServerInfo>((resolve) => {
          releaseInfo = resolve;
        }));
        const infoAbort = new AbortController();
        const infoReason = new Error('aborted during server info');
        const infoPending = client.applyReplicatedMessage({
          dwnUrl    : socketDwnUrl,
          targetDid : alice.did,
          message   : writeMessage,
          data      : new Uint8Array([1, 2, 3]),
          signal    : infoAbort.signal,
        }).catch((error: unknown) => error);
        infoAbort.abort(infoReason);
        expect(await infoPending).toBe(infoReason);
        releaseInfo(testServerInfo());

        // 2. Abort while dataToBase64Url is awaiting a stalled ReadableStream -> cancels and unlocks stream.
        (client.getServerInfo as sinon.SinonStub).resolves(testServerInfo());
        const socketRequest = sinon.stub().resolves({
          jsonrpc : '2.0',
          id      : 'id',
          result  : { result: { kind: 'Applied' } },
        });
        sinon.stub(WebSocketDwnRpcClient as any, 'createConnection').resolves({
          socket        : { isConnected: true, request: socketRequest, close: (): void => {} },
          subscriptions : new Map(),
          url           : socketDwnUrl,
        });
        let abortCancelCalled = false;
        let abortCancelReason: unknown;
        const stalledAbortStream = new ReadableStream<Uint8Array>({
          start(): void {
            // intentionally never enqueues or closes
          },
          cancel(reason: unknown): void {
            abortCancelCalled = true;
            abortCancelReason = reason;
          },
        });
        const streamAbort = new AbortController();
        const streamPending = client.applyReplicatedMessage({
          dwnUrl    : socketDwnUrl,
          targetDid : alice.did,
          message   : writeMessage,
          data      : stalledAbortStream,
          signal    : streamAbort.signal,
        }).catch((error: unknown) => error);
        await waitForCondition(() => stalledAbortStream.locked);
        streamAbort.abort();
        const streamAbortErr = await streamPending;
        expect(streamAbortErr).toBeInstanceOf(DOMException);
        expect((streamAbortErr as DOMException).name).toBe('AbortError');
        expect(abortCancelCalled).toBe(true);
        expect(abortCancelReason).toBe(streamAbortErr);
        expect(stalledAbortStream.locked).toBe(false);
        expect(socketRequest.called).toBe(false);

        // 3. Timeout expiring while dataToBase64Url is awaiting a stalled ReadableStream -> cancels and unlocks stream.
        const streamClock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
        try {
          let timeoutCancelCalled = false;
          let timeoutCancelReason: unknown;
          const stalledTimeoutStream = new ReadableStream<Uint8Array>({
            start(): void {
              // intentionally never enqueues or closes
            },
            cancel(reason: unknown): void {
              timeoutCancelCalled = true;
              timeoutCancelReason = reason;
            },
          });
          const streamTimeoutPending = client.applyReplicatedMessage({
            dwnUrl    : socketDwnUrl,
            targetDid : alice.did,
            message   : writeMessage,
            data      : stalledTimeoutStream,
            timeoutMs : 100,
          }).catch((error: unknown) => error);
          await streamClock.tickAsync(1);
          expect(stalledTimeoutStream.locked).toBe(true);
          await streamClock.tickAsync(99);
          const streamTimeoutErr = await streamTimeoutPending;
          expect(streamTimeoutErr).toBeInstanceOf(DOMException);
          expect((streamTimeoutErr as DOMException).name).toBe('TimeoutError');
          expect((streamTimeoutErr as DOMException).message).toBe('request timed out');
          expect(timeoutCancelCalled).toBe(true);
          expect(timeoutCancelReason).toBe(streamTimeoutErr);
          expect(stalledTimeoutStream.locked).toBe(false);
          expect(socketRequest.called).toBe(false);
        } finally {
          streamClock.restore();
        }

        // 4. Elapsed time in getServerInfo is deducted from timeoutMs passed to socket.request.
        const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
        try {
          (client.getServerInfo as sinon.SinonStub).callsFake(async () => {
            await new Promise<void>((resolve) => setTimeout(resolve, 200));
            return testServerInfo();
          });
          const timedPending = client.applyReplicatedMessage({
            dwnUrl    : socketDwnUrl,
            targetDid : alice.did,
            message   : writeMessage,
            data      : new Uint8Array([9, 8, 7]),
            timeoutMs : 600,
          });
          await clock.tickAsync(200);
          expect(await timedPending).toEqual({ kind: 'Applied' });
          expect(socketRequest.firstCall.args[1]).toEqual({ signal: undefined, timeoutMs: 400 });

          // Timeout expiring during getServerInfo rejects with TimeoutError before sending.
          const expiredPending = client.applyReplicatedMessage({
            dwnUrl    : socketDwnUrl,
            targetDid : alice.did,
            message   : writeMessage,
            data      : new Uint8Array([9, 8, 7]),
            timeoutMs : 100,
          }).catch((error: unknown) => error);
          await clock.tickAsync(100);
          const expiredErr = await expiredPending;
          expect(expiredErr).toBeInstanceOf(DOMException);
          expect((expiredErr as DOMException).name).toBe('TimeoutError');
          expect(socketRequest.callCount).toBe(1);
          await clock.tickAsync(100);
        } finally {
          clock.restore();
        }
      });
    });

    describe('applyReplicatedMessage', () => {
      it('sends large replicated apply data as encoded JSON-RPC params', async () => {
        const payload = new Uint8Array(1_048_577);
        payload.fill(3);
        payload[0] = 42;
        payload[payload.length - 1] = 99;
        const dataStream = new ReadableStream<Uint8Array>({
          start(controller): void {
            controller.enqueue(payload);
            controller.close();
          },
        });

        const requests: any[] = [];
        const socket = {
          request: async (request: any): Promise<any> => {
            requests.push(request);
            return {
              jsonrpc : '2.0',
              id      : request.id,
              result  : { result: { kind: 'Applied' } },
            };
          },
        };
        const connectionKey = connectionKeyForDwnUrl(socketDwnUrl);
        (WebSocketDwnRpcClient as any)['connections'].set(connectionKey, {
          socket,
          subscriptions : new Map(),
          url           : socketDwnUrl,
        });
        const { message } = await TestDataGenerator.generateRecordsWrite({ author: alice });

        const result = await client.applyReplicatedMessage({
          dwnUrl    : socketDwnUrl,
          targetDid : alice.did,
          message,
          data      : dataStream,
        });

        expect(result).toEqual({ kind: 'Applied' });
        expect(requests).toHaveLength(1);
        expect(requests[0].method).toBe('dwn.applyReplicatedMessage');
        expect(requests[0].params.target).toBe(alice.did);
        expect(requests[0].params.message).toEqual(message);
        expect(requests[0].params.encodedData).toBe(Encoder.bytesToBase64Url(payload));
      });

      it('rejects data-bearing RecordsWrite replicated apply over WebSocket when data is missing', async () => {
        const { message } = await TestDataGenerator.generateRecordsWrite({ author: alice });
        (client.getServerInfo as sinon.SinonStub).resetHistory();

        try {
          await client.applyReplicatedMessage({
            dwnUrl    : socketDwnUrl,
            targetDid : alice.did,
            message,
          });
          throw new Error('expected terminal RPC error');
        } catch (error) {
          expect(error).toBeInstanceOf(DwnRpcError);
          expect((error as DwnRpcError).terminal).toBe(true);
          expect((error as DwnRpcError).code).toBe(JsonRpcErrorCodes.InvalidParams);
          expect((client.getServerInfo as sinon.SinonStub).called).toBe(false);
        }
      });

      it('rejects materialization confirmation over WebSocket without opening a connection', async () => {
        const { message } = await TestDataGenerator.generateRecordsWrite({ author: alice });

        await expect(client.applyReplicatedMessage({
          dwnUrl                             : socketDwnUrl,
          includeMaterializationConfirmation : true,
          targetDid                          : alice.did,
          message,
        })).rejects.toThrow('materialization confirmation requires HTTP transport');
        expect((client.getServerInfo as sinon.SinonStub).called).toBe(false);
      });

      it('sends an explicit ancestry-only apply without record data', async () => {
        const requests: any[] = [];
        const socket = {
          request: async (request: any): Promise<any> => {
            requests.push(request);
            return {
              jsonrpc : '2.0',
              id      : request.id,
              result  : { result: { kind: 'Applied', ancestryOnly: true } },
            };
          },
        };
        const connectionKey = connectionKeyForDwnUrl(socketDwnUrl);
        (WebSocketDwnRpcClient as any)['connections'].set(connectionKey, {
          socket,
          subscriptions : new Map(),
          url           : socketDwnUrl,
        });
        const { message } = await TestDataGenerator.generateRecordsWrite({ author: alice });
        (client.getServerInfo as sinon.SinonStub).resetHistory();

        const result = await client.applyReplicatedMessage({
          ancestryOnly : true,
          dwnUrl       : socketDwnUrl,
          targetDid    : alice.did,
          message,
        });

        expect(result).toEqual({ kind: 'Applied', ancestryOnly: true });
        expect(requests).toHaveLength(1);
        expect(requests[0].params.ancestryOnly).toBe(true);
        expect(requests[0].params.encodedData).toBeUndefined();
        expect((client.getServerInfo as sinon.SinonStub).called).toBe(false);
      });

      it('uses the server advertised raw record limit for replicated apply WebSocket framing', async () => {
        (client.getServerInfo as sinon.SinonStub).resolves(testServerInfo(2));
        const data = new Uint8Array([1, 2, 3, 4, 5]);
        const { message } = await TestDataGenerator.generateRecordsWrite({ author: alice, data });

        try {
          await client.applyReplicatedMessage({
            dwnUrl    : socketDwnUrl,
            targetDid : alice.did,
            message,
            data,
          });
          throw new Error('expected terminal RPC error');
        } catch (error) {
          expect(error).toBeInstanceOf(DwnRpcError);
          expect((error as DwnRpcError).terminal).toBe(true);
          expect((error as DwnRpcError).code).toBe(JsonRpcErrorCodes.InvalidParams);
          expect((client.getServerInfo as sinon.SinonStub).calledOnceWith(socketDwnUrl)).toBe(true);
          expect((WebSocketDwnRpcClient as any)['connections'].size).toBe(0);
        }
      });

      it('rejects replicated apply data above the WebSocket raw record budget', async () => {
        const { message } = await TestDataGenerator.generateRecordsWrite({ author: alice });
        const oversizedMessage = {
          ...message,
          descriptor: {
            ...message.descriptor,
            dataSize: 101 * 1024 * 1024,
          },
        };

        try {
          await client.applyReplicatedMessage({
            dwnUrl    : socketDwnUrl,
            targetDid : alice.did,
            message   : oversizedMessage,
            data      : new Uint8Array(),
          });
          throw new Error('expected terminal RPC error');
        } catch (error) {
          expect(error).toBeInstanceOf(DwnRpcError);
          expect((error as DwnRpcError).terminal).toBe(true);
          expect((error as DwnRpcError).code).toBe(JsonRpcErrorCodes.InvalidParams);
        }
      });

      it('measures replicated apply WebSocket frames by UTF-8 byte length', async () => {
        const encodedData = 'A'.repeat(16);
        const request = createJsonRpcRequest('utf8-size-test', 'dwn.applyReplicatedMessage', {
          encodedData,
          message: {
            descriptor: {
              dataSize  : 12,
              interface : 'Records',
              method    : 'Write',
              schema    : 'https://example.com/emoji/😀',
            },
          },
          target: 'did:example:álîçé',
        });
        const exactPayloadBytes = new TextEncoder().encode(JSON.stringify(request)).byteLength;

        expect(exactPayloadBytes).toBeGreaterThan(JSON.stringify(request).length);
        expect(() => (WebSocketDwnRpcClient as any)['assertPayloadFitsFrame'](
          request,
          encodedData,
          exactPayloadBytes,
        )).not.toThrow();
        expect(() => (WebSocketDwnRpcClient as any)['assertPayloadFitsFrame'](
          request,
          encodedData,
          exactPayloadBytes - 1,
        )).toThrow('replicated apply JSON-RPC payload is too large for WebSocket transport');
      });

      it('rejects malformed replicated apply results before returning to callers', async () => {
        const socket = {
          request: async (request: any): Promise<any> => ({
            jsonrpc : '2.0',
            id      : request.id,
            result  : { result: { kind: 'Incomplete', missing: [{ type: 'Parent', recordId: 'parent-without-module' }] } },
          }),
        };
        const connectionKey = connectionKeyForDwnUrl(socketDwnUrl);
        (WebSocketDwnRpcClient as any)['connections'].set(connectionKey, {
          socket,
          subscriptions : new Map(),
          url           : socketDwnUrl,
        });
        const { message } = await TestDataGenerator.generateRecordsWrite({ author: alice, data: undefined });

        await expect(client.applyReplicatedMessage({
          dwnUrl    : socketDwnUrl,
          targetDid : alice.did,
          message,
          data      : new Uint8Array(),
        })).rejects.toThrow('malformed dwn.applyReplicatedMessage result');
      });

      it('returns ReplicationApplyResult | undefined directly from applyReplicatedMessageIfConnected', async () => {
        const { message } = await TestDataGenerator.generateRecordsWrite({ author: alice, data: new Uint8Array([1, 2, 3]) });

        // Without a pooled socket, returns undefined.
        const disconnectedResult = await client.applyReplicatedMessageIfConnected({
          dwnUrl    : socketDwnUrl,
          targetDid : alice.did,
          message,
          data      : new Uint8Array([1, 2, 3]),
        });
        expect(disconnectedResult).toBeUndefined();

        // With a connected pooled socket, returns ReplicationApplyResult directly (unwrapped).
        const socket = {
          isConnected : true,
          request     : async (request: any): Promise<any> => ({
            jsonrpc : '2.0',
            id      : request.id,
            result  : { result: { kind: 'Applied' } },
          }),
        };
        const connectionKey = connectionKeyForDwnUrl(socketDwnUrl);
        (WebSocketDwnRpcClient as any)['connections'].set(connectionKey, {
          socket,
          subscriptions : new Map(),
          url           : socketDwnUrl,
        });

        const connectedResult = await client.applyReplicatedMessageIfConnected({
          dwnUrl    : socketDwnUrl,
          targetDid : alice.did,
          message,
          data      : new Uint8Array([1, 2, 3]),
        });
        expect(connectedResult).toEqual({ kind: 'Applied' });
        expect(connectedResult?.kind).toBe('Applied');
      });

      it('concatenates multi-chunk ReadableStreams and cancels mid-stream stalls on abort', async () => {
        const requests: any[] = [];
        const socket = {
          isConnected : true,
          request     : async (request: any): Promise<any> => {
            requests.push(request);
            return {
              jsonrpc : '2.0',
              id      : request.id,
              result  : { result: { kind: 'Applied' } },
            };
          },
        };
        const connectionKey = connectionKeyForDwnUrl(socketDwnUrl);
        (WebSocketDwnRpcClient as any)['connections'].set(connectionKey, {
          socket,
          subscriptions : new Map(),
          url           : socketDwnUrl,
        });
        const { message } = await TestDataGenerator.generateRecordsWrite({ author: alice });

        const multiChunkStream = new ReadableStream<Uint8Array>({
          start(controller): void {
            controller.enqueue(new Uint8Array([1, 2]));
            controller.enqueue(new Uint8Array(0));
            controller.enqueue(new Uint8Array([3, 4, 5]));
            controller.close();
          },
        });
        const result = await client.applyReplicatedMessage({
          dwnUrl    : socketDwnUrl,
          targetDid : alice.did,
          message,
          data      : multiChunkStream,
        });
        expect(result).toEqual({ kind: 'Applied' });
        expect(requests).toHaveLength(1);
        expect(requests[0].params.encodedData).toBe(Encoder.bytesToBase64Url(new Uint8Array([1, 2, 3, 4, 5])));
        expect(multiChunkStream.locked).toBe(false);

        // Stream that yields one chunk and then stalls cancels and unlocks when aborted.
        let pullCount = 0;
        let cancelCalled = false;
        const partialStallStream = new ReadableStream<Uint8Array>({
          pull(controller): void {
            pullCount += 1;
            if (pullCount === 1) {
              controller.enqueue(new Uint8Array([10, 20]));
            }
            // pullCount >= 2 intentionally stalls
          },
          cancel(): void {
            cancelCalled = true;
          },
        });
        const controller = new AbortController();
        const pending = client.applyReplicatedMessage({
          dwnUrl    : socketDwnUrl,
          targetDid : alice.did,
          message,
          data      : partialStallStream,
          signal    : controller.signal,
        }).catch((error: unknown) => error);
        await waitForCondition(() => pullCount >= 2 && partialStallStream.locked);
        controller.abort();
        const err = await pending;
        expect(err).toBeInstanceOf(DOMException);
        expect((err as DOMException).name).toBe('AbortError');
        expect(cancelCalled).toBe(true);
        expect(partialStallStream.locked).toBe(false);
        expect(requests).toHaveLength(1);
      });

      it('rejects and unlocks immediately on abort or short timeoutMs when stream cancel() stalls or a tee sibling remains open', async () => {
        const requests: any[] = [];
        const socket = {
          isConnected : true,
          request     : async (request: any): Promise<any> => {
            requests.push(request);
            return {
              jsonrpc : '2.0',
              id      : request.id,
              result  : { result: { kind: 'Applied' } },
            };
          },
        };
        const connectionKey = connectionKeyForDwnUrl(socketDwnUrl);
        (WebSocketDwnRpcClient as any)['connections'].set(connectionKey, {
          socket,
          subscriptions : new Map(),
          url           : socketDwnUrl,
        });
        const { message } = await TestDataGenerator.generateRecordsWrite({ author: alice });

        // 1. Delayed cancel() callback (unresolved promise) + explicit abort.
        {
          let cancelCalled = false;
          let cancelReason: unknown;
          let releaseCancel!: () => void;
          const delayedCancelStream = new ReadableStream<Uint8Array>({
            start(): void {
              // intentionally stalls
            },
            cancel(reason: unknown): Promise<void> {
              cancelCalled = true;
              cancelReason = reason;
              return new Promise<void>((resolve) => { releaseCancel = resolve; });
            },
          });
          const controller = new AbortController();
          const abortReason = new Error('abort with stalled cancel');
          try {
            const pending = client.applyReplicatedMessage({
              dwnUrl    : socketDwnUrl,
              targetDid : alice.did,
              message,
              data      : delayedCancelStream,
              signal    : controller.signal,
            }).catch((error: unknown) => error);
            await waitForCondition(() => delayedCancelStream.locked);
            controller.abort(abortReason);

            // Must reject and unlock immediately while cancel() remains unresolved.
            const err = await pending;
            expect(err).toBe(abortReason);
            expect(cancelCalled).toBe(true);
            expect(cancelReason).toBe(abortReason);
            expect(delayedCancelStream.locked).toBe(false);
            expect(requests).toHaveLength(0);
          } finally {
            releaseCancel?.();
          }
        }

        // 2. Delayed cancel() callback (unresolved promise) + short real timeoutMs (20ms).
        {
          let cancelCalled = false;
          let cancelReason: unknown;
          let releaseCancel!: () => void;
          const delayedCancelStream = new ReadableStream<Uint8Array>({
            start(): void {
              // intentionally stalls
            },
            cancel(reason: unknown): Promise<void> {
              cancelCalled = true;
              cancelReason = reason;
              return new Promise<void>((resolve) => { releaseCancel = resolve; });
            },
          });
          try {
            const err = await client.applyReplicatedMessage({
              dwnUrl    : socketDwnUrl,
              targetDid : alice.did,
              message,
              data      : delayedCancelStream,
              timeoutMs : 20,
            }).catch((error: unknown) => error);

            // Must time out and unlock immediately while cancel() remains unresolved.
            expect(err).toBeInstanceOf(DOMException);
            expect((err as DOMException).name).toBe('TimeoutError');
            expect((err as DOMException).message).toBe('request timed out');
            expect(cancelCalled).toBe(true);
            expect(cancelReason).toBe(err);
            expect(delayedCancelStream.locked).toBe(false);
            expect(requests).toHaveLength(0);
          } finally {
            releaseCancel?.();
          }
        }

        // 3. ReadableStream.tee() with an idle uncancelled sibling branch + explicit abort.
        {
          let sourceCancelCalled = false;
          const source = new ReadableStream<Uint8Array>({
            start(): void {
              // intentionally stalls
            },
            cancel(): void {
              sourceCancelCalled = true;
            },
          });
          const [uploadBranch, siblingBranch] = source.tee();
          const controller = new AbortController();
          const abortReason = new Error('abort tee branch');
          try {
            const pending = client.applyReplicatedMessage({
              dwnUrl    : socketDwnUrl,
              targetDid : alice.did,
              message,
              data      : uploadBranch,
              signal    : controller.signal,
            }).catch((error: unknown) => error);
            await waitForCondition(() => uploadBranch.locked);
            controller.abort(abortReason);

            // Must reject and unlock while the sibling branch stays open and uncancelled.
            const err = await pending;
            expect(err).toBe(abortReason);
            expect(uploadBranch.locked).toBe(false);
            expect(siblingBranch.locked).toBe(false);
            expect(sourceCancelCalled).toBe(false);
            expect(requests).toHaveLength(0);

            // Cancelling the sibling now completes underlying source cancellation,
            // proving the upload branch really initiated cancellation.
            await siblingBranch.cancel();
            expect(sourceCancelCalled).toBe(true);
          } finally {
            if (!sourceCancelCalled) {
              await siblingBranch.cancel().catch((): void => {});
            }
          }
        }

        // 4. ReadableStream.tee() with an idle uncancelled sibling branch + short real timeoutMs (20ms).
        {
          let sourceCancelCalled = false;
          const source = new ReadableStream<Uint8Array>({
            start(): void {
              // intentionally stalls
            },
            cancel(): void {
              sourceCancelCalled = true;
            },
          });
          const [uploadBranch, siblingBranch] = source.tee();
          try {
            const err = await client.applyReplicatedMessage({
              dwnUrl    : socketDwnUrl,
              targetDid : alice.did,
              message,
              data      : uploadBranch,
              timeoutMs : 20,
            }).catch((error: unknown) => error);

            // Must time out and unlock while the sibling branch stays open and uncancelled.
            expect(err).toBeInstanceOf(DOMException);
            expect((err as DOMException).name).toBe('TimeoutError');
            expect((err as DOMException).message).toBe('request timed out');
            expect(uploadBranch.locked).toBe(false);
            expect(siblingBranch.locked).toBe(false);
            expect(sourceCancelCalled).toBe(false);
            expect(requests).toHaveLength(0);

            await siblingBranch.cancel();
            expect(sourceCancelCalled).toBe(true);
          } finally {
            if (!sourceCancelCalled) {
              await siblingBranch.cancel().catch((): void => {});
            }
          }
        }

        // 5. Async rejection from cancel() does not mask the original abort error or cause unhandled rejection.
        {
          const rejectingCancelStream = new ReadableStream<Uint8Array>({
            start(): void {
              // intentionally stalls
            },
            cancel(): Promise<void> {
              return Promise.reject(new Error('cancel cleanup failed'));
            },
          });
          const controller = new AbortController();
          const abortReason = new Error('original abort error');
          const pending = client.applyReplicatedMessage({
            dwnUrl    : socketDwnUrl,
            targetDid : alice.did,
            message,
            data      : rejectingCancelStream,
            signal    : controller.signal,
          }).catch((error: unknown) => error);
          await waitForCondition(() => rejectingCancelStream.locked);
          controller.abort(abortReason);

          const err = await pending;
          expect(err).toBe(abortReason);
          expect(rejectingCancelStream.locked).toBe(false);
          expect(requests).toHaveLength(0);
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      });

      it('returns { reply } | undefined from sendDwnRequestIfConnected and invokes onAttempt before fallback', async () => {
        const { message: readMessage } = await RecordsRead.create({
          signer : alice.signer,
          filter : { recordId: 'rec-large-fallback' },
        });

        // Without a pooled socket, returns undefined without invoking onAttempt.
        let attempted = false;
        const disconnectedOutcome = await client.sendDwnRequestIfConnected({
          dwnUrl    : socketDwnUrl,
          targetDid : alice.did,
          message   : readMessage,
        }, (): void => { attempted = true; });
        expect(disconnectedOutcome).toBeUndefined();
        expect(attempted).toBe(false);

        // With a connected socket returning 200 without inline data, returns undefined after invoking onAttempt.
        const connectionKey = connectionKeyForDwnUrl(socketDwnUrl);
        (WebSocketDwnRpcClient as any)['connections'].set(connectionKey, {
          socket: {
            isConnected : true,
            request     : async (request: any): Promise<any> => ({
              jsonrpc : '2.0',
              id      : request.id,
              result  : {
                reply: {
                  status : { code: 200, detail: 'OK' },
                  entry  : { recordsWrite: { recordId: 'rec-large-fallback' } },
                },
              },
            }),
          },
          subscriptions : new Map(),
          url           : socketDwnUrl,
        });

        const fallbackOutcome = await client.sendDwnRequestIfConnected({
          dwnUrl    : socketDwnUrl,
          targetDid : alice.did,
          message   : readMessage,
        }, (): void => { attempted = true; });
        expect(fallbackOutcome).toBeUndefined();
        expect(attempted).toBe(true);
      });
    });

    it('deduplicates concurrent first-use WebSocket connections', async () => {
      const { message } = await TestDataGenerator.generateRecordsQuery({
        author : alice,
        filter : { schema: 'foo/bar' },
      });
      const socket = {
        request: async (request: any): Promise<any> => ({
          jsonrpc : '2.0',
          id      : request.id,
          result  : {
            reply: {
              status  : { code: 200, detail: 'OK' },
              entries : [],
            },
          },
        }),
      };
      const createConnectionStub = sinon.stub(WebSocketDwnRpcClient as any, 'createConnection').callsFake(async (url: URL): Promise<any> => {
        await new Promise(resolve => setTimeout(resolve, 5));
        return { socket, subscriptions: new Map(), url: url.toString() };
      });

      await Promise.all([
        client.sendDwnRequest({ dwnUrl: socketDwnUrl, targetDid: alice.did, message }),
        client.sendDwnRequest({ dwnUrl: socketDwnUrl, targetDid: alice.did, message }),
      ]);

      expect(createConnectionStub.calledOnce).toBe(true);
    });

    describe('subscriptionRequest', () => {
      it('throws when json rpc response errors are returned', async () => {
        const { message } = await TestDataGenerator.generateRecordsQuery({
          author : alice,
          filter : {
            schema: 'foo/bar'
          }
        });

        const socket = await JsonRpcSocket.connect(socketDwnUrl);
        const connection = {
          subscriptions: new Map(),
          socket,
        };

        spyOn(socket, 'subscribe').mockResolvedValue({
          response: {
            jsonrpc : '2.0',
            id      : 'id',
            error   : { message: 'some error',code: JsonRpcErrorCodes.BadRequest }
          }
        });

        try {
          await WebSocketDwnRpcClient['subscriptionRequest'](connection, alice.did, message, () => {});
          throw new Error('Expected an error to be thrown');
        } catch (error: any) {
          expect(error).toBeInstanceOf(DwnRpcError);
          expect(error.code).toBe(JsonRpcErrorCodes.BadRequest);
          expect(error.message).toContain('some error');
        }
      });

      it('translates a TooManyRequests subscribe error into a RateLimitError with retryAfterSec', async () => {
        const { message } = await TestDataGenerator.generateRecordsQuery({
          author : alice,
          filter : {
            schema: 'foo/bar'
          }
        });

        const socket = await JsonRpcSocket.connect(socketDwnUrl);
        const connection = {
          subscriptions: new Map(),
          socket,
        };

        spyOn(socket, 'subscribe').mockResolvedValue({
          response: {
            jsonrpc : '2.0',
            id      : 'id',
            error   : {
              message : 'RateLimitExceeded: tenant rate limit exceeded, retry after 7s',
              code    : JsonRpcErrorCodes.TooManyRequests,
              data    : { retryAfterSec: 7 }
            }
          }
        });

        try {
          await WebSocketDwnRpcClient['subscriptionRequest'](connection, alice.did, message, () => {});
          throw new Error('Expected an error to be thrown');
        } catch (error: any) {
          expect(error).toBeInstanceOf(RateLimitError);
          expect(error.retryAfterSec).toBe(7);
        }
      });

      it('defaults retryAfterSec to 1 when a TooManyRequests subscribe error omits it', async () => {
        const { message } = await TestDataGenerator.generateRecordsQuery({
          author : alice,
          filter : {
            schema: 'foo/bar'
          }
        });

        const socket = await JsonRpcSocket.connect(socketDwnUrl);
        const connection = {
          subscriptions: new Map(),
          socket,
        };

        spyOn(socket, 'subscribe').mockResolvedValue({
          response: {
            jsonrpc : '2.0',
            id      : 'id',
            error   : { message: 'too many requests', code: JsonRpcErrorCodes.TooManyRequests }
          }
        });

        try {
          await WebSocketDwnRpcClient['subscriptionRequest'](connection, alice.did, message, () => {});
          throw new Error('Expected an error to be thrown');
        } catch (error: any) {
          expect(error).toBeInstanceOf(RateLimitError);
          expect(error.retryAfterSec).toBe(1);
        }
      });

      it('close and clean up subscription when emitted an json rpc error response in the handler', async () => {
        const { message } = await TestDataGenerator.generateRecordsQuery({
          author : alice,
          filter : {
            schema: 'foo/bar'
          }
        });

        const socket = await JsonRpcSocket.connect(socketDwnUrl);
        const subscriptions = new Map();
        const connection = {
          subscriptions,
          socket,
        };

        const subscribeStub = spyOn(socket, 'subscribe').mockResolvedValue({
          response: {
            jsonrpc : '2.0',
            id      : 'id',
            result  : {
              reply: {
                status       : { code: 200, detail: 'Ok' },
                subscription : {
                  id    : 'sub-id',
                  close : (): void => {}
                }
              }
            }
          }
        });

        const processMessage = await WebSocketDwnRpcClient['subscriptionRequest'](connection, alice.did, message, () => {});
        expect(processMessage.status.code).toBe(200);
        const subscriptionCallArgs = [...subscribeStub.mock.calls][0];
        const subRequest = subscriptionCallArgs[0];
        const subHandler = subscriptionCallArgs[1];

        // get the subscription Id from the request, and add a mock tracked subscription to the subscriptions map
        const subscriptionId = subRequest.subscription!.id;
        const innerSubscription = {
          id    : subscriptionId,
          close : (): void => {}
        };
        // spy on the close function
        const closeSpy = spyOn(innerSubscription, 'close');

        const tracked = {
          subscription      : innerSubscription,
          target            : alice.did,
          message,
          handler           : (): void => {},
          // Current-establishment binding: the generation guard only closes a
          // tracked subscription whose current transport id is this one.
          currentId         : subscriptionId,
          currentConnection : connection,
          closed            : false,
        };
        // add to the subscriptions map
        subscriptions.set(subscriptionId, tracked);

        const jsonError = createJsonRpcErrorResponse('id', JsonRpcErrorCodes.BadRequest, 'some error');
        subHandler(jsonError);

        // confirm close was called and subscription was removed
        expect(closeSpy).toHaveBeenCalledTimes(1);
        expect(subscriptions.size).toBe(0);
      });

      it('cleans up the local subscription handler without sending rpc.subscribe.close when DWN rejects a subscribe reply', async () => {
        const bob = await TestDataGenerator.generateDidKeyPersona();
        const { message: unauthorizedSubscribe } = await TestDataGenerator.generateMessagesSubscribe({
          author: bob,
        });

        // Warm the pooled socket so we can observe subscriptionHandlers and outbound frames.
        const { message: queryMessage } = await TestDataGenerator.generateRecordsQuery({
          author : alice,
          filter : { schema: 'foo/bar' },
        });
        const queryReply = await client.sendDwnRequest({
          dwnUrl    : socketDwnUrl,
          targetDid : alice.did,
          message   : queryMessage,
        });
        expect(queryReply.status.code).toBe(200);

        const connectionKey = connectionKeyForDwnUrl(socketDwnUrl);
        const connection = (WebSocketDwnRpcClient as any)['connections'].get(connectionKey) as {
          socket: JsonRpcSocket;
          subscriptions: Map<string, unknown>;
        };
        const socket = connection.socket;
        const subscriptionHandlers = (socket as any)['subscriptionHandlers'] as Map<unknown, unknown>;
        const sendSpy = spyOn(socket, 'send');

        try {
          // 1. Live DWN 401 Unauthorized inside a JSON-RPC success envelope (no reply.subscription).
          const unauthorizedReply = await client.sendDwnRequest({
            dwnUrl       : socketDwnUrl,
            targetDid    : alice.did,
            message      : unauthorizedSubscribe,
            subscription : { handler: (): void => {} },
          });
          expect(unauthorizedReply.status.code).toBe(401);
          expect(unauthorizedReply.subscription).toBeUndefined();
          expect(connection.subscriptions.size).toBe(0);
          expect(subscriptionHandlers.size).toBe(0);
          expect(sendSpy.mock.calls.some(([req]) => req.method === 'rpc.subscribe.close')).toBe(false);

          // 2. Live DWN 410 ProgressGap (stale cursor) inside a JSON-RPC success envelope.
          const { message: gapSubscribe } = await TestDataGenerator.generateMessagesSubscribe({
            author : alice,
            cursor : {
              streamId   : 'stale-stream',
              epoch      : 'stale-epoch',
              position   : '1',
              messageCid : 'bafyreigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi',
            },
          });
          const gapReply = await client.sendDwnRequest({
            dwnUrl       : socketDwnUrl,
            targetDid    : alice.did,
            message      : gapSubscribe,
            subscription : { handler: (): void => {} },
          });
          expect(gapReply.status.code).toBe(410);
          expect(gapReply.subscription).toBeUndefined();
          expect(connection.subscriptions.size).toBe(0);
          expect(subscriptionHandlers.size).toBe(0);
          expect(sendSpy.mock.calls.some(([req]) => req.method === 'rpc.subscribe.close')).toBe(false);
        } finally {
          sendSpy.mockRestore();
          await WebSocketDwnRpcClient.closeAllConnections();
        }
      });
    });

    describe('subscription lifecycle events', () => {
      it('should send the flow-control ack only after an async handler resolves', async () => {
        const { message } = await TestDataGenerator.generateRecordsQuery({
          author : alice,
          filter : { schema: 'foo/bar' },
        });

        let subHandler: any;
        const sentMessages: any[] = [];
        const socket = {
          subscribe: async (_request: any, handler: any): Promise<any> => {
            subHandler = handler;
            return {
              response: {
                jsonrpc : '2.0',
                id      : 'id',
                result  : {
                  reply: {
                    status       : { code: 200, detail: 'OK' },
                    subscription : { id: 'sub-id', close: async (): Promise<void> => {} },
                  },
                },
              },
              close: async (): Promise<void> => {},
            };
          },
          send: (request: any): void => {
            sentMessages.push(request);
          },
        };
        const subscriptions = new Map();
        const connection = { socket, subscriptions, url: socketDwnUrl };

        // A promise-returning handler (the agent's decrypting wrapper shape):
        // each event's ack must wait for its completion, in arrival order.
        const releases: Array<() => void> = [];
        const gatedHandler = (): Promise<void> =>
          new Promise((resolve) => releases.push(resolve));

        await WebSocketDwnRpcClient['subscriptionRequest'](
          connection as any, alice.did, message, gatedHandler as any,
        );

        const tokenA = { streamId: 's1', epoch: 'e1', position: '10', messageCid: 'cid-10' };
        const tokenB = { streamId: 's1', epoch: 'e1', position: '20', messageCid: 'cid-20' };
        subHandler({
          jsonrpc : '2.0',
          id      : 'event-a',
          result  : { subscription: { type: 'event', cursor: tokenA, event: { message } } },
        });
        subHandler({
          jsonrpc : '2.0',
          id      : 'event-b',
          result  : { subscription: { type: 'event', cursor: tokenB, event: { message } } },
        });

        // Both handlers invoked, neither resolved: no acks may be sent.
        await waitForCondition(() => releases.length === 2);
        expect(sentMessages).toHaveLength(0);

        // Releasing the SECOND event alone must not ack ahead of the first.
        releases[1]();
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(sentMessages).toHaveLength(0);

        // Releasing the first flushes both acks, in arrival order.
        releases[0]();
        await waitForCondition(() => sentMessages.length === 2);
        const cursors = sentMessages.map((frame) =>
          JSON.parse(typeof frame === 'string' ? frame : JSON.stringify(frame)).params?.cursor ??
          (frame as { params?: { cursor?: unknown } }).params?.cursor,
        );
        expect(cursors).toEqual([tokenA, tokenB]);
      });

      it('should track lastCursor from subscription events', async () => {
        // install the default test module so the DWN accepts the record
        await installDefaultTestModuleViaHttp(httpClient, testDwnUrl, alice);

        // create a subscription
        const { message: subscribeMessage } = await TestDataGenerator.generateRecordsSubscribe({
          author : alice,
          filter : { schema: 'foo/bar' }
        });

        const receivedMessages: any[] = [];
        const handler: DwnSubscriptionHandler = (msg) => {
          receivedMessages.push(msg);
        };

        const subscribeResponse = await client.sendDwnRequest({
          dwnUrl       : socketDwnUrl,
          targetDid    : alice.did,
          message      : subscribeMessage,
          subscription : { handler },
        });
        expect(subscribeResponse.status.code).toBe(200);
        expect(subscribeResponse.subscription).toBeDefined();

        // write a record to trigger a subscription event
        const { message: writeMessage, dataBytes } = await TestDataGenerator.generateRecordsWrite({
          author : alice,
          schema : 'foo/bar'
        });

        await httpClient.sendDwnRequest({
          dwnUrl    : testDwnUrl,
          targetDid : alice.did,
          message   : writeMessage,
          data      : dataBytes,
        });

        // Wait for the subscription event to arrive rather than a fixed sleep.
        await waitForCondition(() => receivedMessages.length >= 1);

        // should have received at least one event
        expect(receivedMessages.length).toBeGreaterThanOrEqual(1);

        // check that the connection tracks the subscription with a cursor
        const connectionKey = connectionKeyForDwnUrl(socketDwnUrl);
        const connection = (WebSocketDwnRpcClient as any)['connections'].get(connectionKey);
        expect(connection).toBeDefined();

        // at least one tracked subscription should exist
        const trackedSubs = [...connection.subscriptions.values()];
        expect(trackedSubs.length).toBeGreaterThanOrEqual(1);

        // the lastCursor should be set from the received event
        const tracked = trackedSubs[0];
        expect(tracked.lastCursor).toBeDefined();
        expect(typeof tracked.lastCursor).toBe('object');
        expect(tracked.lastCursor.streamId).toBeDefined();
        expect(tracked.lastCursor.position).toBeDefined();

        await subscribeResponse.subscription!.close();
      });

      it('should not move lastCursor backward for out-of-order subscription events', async () => {
        const { message } = await TestDataGenerator.generateRecordsQuery({
          author : alice,
          filter : { schema: 'foo/bar' },
        });

        let subHandler: any;
        const sentMessages: any[] = [];
        const socket = {
          subscribe: async (_request: any, handler: any): Promise<any> => {
            subHandler = handler;
            return {
              response: {
                jsonrpc : '2.0',
                id      : 'id',
                result  : {
                  reply: {
                    status       : { code: 200, detail: 'OK' },
                    subscription : { id: 'sub-id', close: async (): Promise<void> => {} },
                  },
                },
              },
              close: async (): Promise<void> => {},
            };
          },
          send: (request: any): void => {
            sentMessages.push(request);
          },
        };
        const subscriptions = new Map();
        const connection = { socket, subscriptions, url: socketDwnUrl };

        await WebSocketDwnRpcClient['subscriptionRequest'](connection as any, alice.did, message, () => {});

        const highToken = { streamId: 's1', epoch: 'e1', position: '20', messageCid: 'cid-20' };
        const lowToken = { streamId: 's1', epoch: 'e1', position: '10', messageCid: 'cid-10' };

        subHandler({
          jsonrpc : '2.0',
          id      : 'event-20',
          result  : { subscription: { type: 'event', cursor: highToken, event: { message } } },
        });
        subHandler({
          jsonrpc : '2.0',
          id      : 'event-10',
          result  : { subscription: { type: 'event', cursor: lowToken, event: { message } } },
        });

        const tracked = [...subscriptions.values()][0];
        // Cursor tracking and acks both flush after handler completion
        // settles, in delivery order — an event the consumer never fully
        // processed must be replayed on resubscription, never skipped.
        await waitForCondition(() => sentMessages.length === 2);
        expect(sentMessages).toHaveLength(2);
        expect(tracked.lastCursor).toEqual(highToken);
      });

      it('should normalize synchronous handler throws into the ack flow', async () => {
        const { message } = await TestDataGenerator.generateRecordsQuery({
          author : alice,
          filter : { schema: 'foo/bar' },
        });

        let subHandler: any;
        const sentAcks: any[] = [];
        const socket = {
          subscribe: async (_request: any, handler: any): Promise<any> => {
            subHandler = handler;
            return {
              response: {
                jsonrpc : '2.0',
                id      : 'id',
                result  : {
                  reply: {
                    status       : { code: 200, detail: 'OK' },
                    subscription : { id: 'sync-throw-sub', close: async (): Promise<void> => {} },
                  },
                },
              },
              close: async (): Promise<void> => {},
            };
          },
          send: (request: any): void => {
            if (request.method === 'rpc.ack') {
              sentAcks.push(request);
            }
          },
        };
        const subscriptions = new Map();
        const connection = { socket, subscriptions, url: socketDwnUrl };

        const received: DwnSubscriptionMessage[] = [];
        const handler: DwnSubscriptionHandler = (msg) => {
          if ('cursor' in msg && (msg as any).cursor?.messageCid === 'cid-1') {
            throw new Error('synchronous consumer failure');
          }
          received.push(msg);
        };

        await WebSocketDwnRpcClient['subscriptionRequest'](connection as any, alice.did, message, handler);

        const tokenOne = { streamId: 's1', epoch: 'e1', position: '1', messageCid: 'cid-1' };
        const tokenTwo = { streamId: 's1', epoch: 'e1', position: '2', messageCid: 'cid-2' };
        subHandler({
          jsonrpc : '2.0',
          id      : 'event-1',
          result  : { subscription: { type: 'event', cursor: tokenOne, event: { message } } },
        });
        subHandler({
          jsonrpc : '2.0',
          id      : 'event-2',
          result  : { subscription: { type: 'event', cursor: tokenTwo, event: { message } } },
        });

        // A synchronous throw is an ordinary (non-terminal) handler failure:
        // swallowed, acked, delivery continues, subscription stays tracked.
        await waitForCondition(() => sentAcks.length === 2);
        expect(sentAcks[0].params.cursor).toEqual(tokenOne);
        expect(sentAcks[1].params.cursor).toEqual(tokenTwo);
        expect(received).toHaveLength(1);
        expect(subscriptions.size).toBe(1);
      });

      it('should treat an asynchronous non-terminal rejection like any handler failure', async () => {
        const { message } = await TestDataGenerator.generateRecordsQuery({
          author : alice,
          filter : { schema: 'foo/bar' },
        });

        let subHandler: any;
        const sentAcks: any[] = [];
        const socket = {
          subscribe: async (_request: any, handler: any): Promise<any> => {
            subHandler = handler;
            return {
              response: {
                jsonrpc : '2.0',
                id      : 'id',
                result  : {
                  reply: {
                    status       : { code: 200, detail: 'OK' },
                    subscription : { id: 'async-reject-sub', close: async (): Promise<void> => {} },
                  },
                },
              },
              close: async (): Promise<void> => {},
            };
          },
          send: (request: any): void => {
            if (request.method === 'rpc.ack') {
              sentAcks.push(request);
            }
          },
        };
        const subscriptions = new Map();
        const connection = { socket, subscriptions, url: socketDwnUrl };

        const received: DwnSubscriptionMessage[] = [];
        const handler: DwnSubscriptionHandler = async (msg) => {
          if ('cursor' in msg && (msg as any).cursor?.messageCid === 'cid-1') {
            throw new Error('asynchronous consumer failure');
          }
          received.push(msg);
        };

        await WebSocketDwnRpcClient['subscriptionRequest'](connection as any, alice.did, message, handler);

        const tokenOne = { streamId: 's1', epoch: 'e1', position: '1', messageCid: 'cid-1' };
        const tokenTwo = { streamId: 's1', epoch: 'e1', position: '2', messageCid: 'cid-2' };
        subHandler({
          jsonrpc : '2.0',
          id      : 'event-1',
          result  : { subscription: { type: 'event', cursor: tokenOne, event: { message } } },
        });
        subHandler({
          jsonrpc : '2.0',
          id      : 'event-2',
          result  : { subscription: { type: 'event', cursor: tokenTwo, event: { message } } },
        });

        await waitForCondition(() => sentAcks.length === 2);
        expect(sentAcks[0].params.cursor).toEqual(tokenOne);
        expect(sentAcks[1].params.cursor).toEqual(tokenTwo);
        expect(received).toHaveLength(1);
        expect(subscriptions.size).toBe(1);
      });

      it('should leave a terminally failed event and its successors unacknowledged', async () => {
        const { message } = await TestDataGenerator.generateRecordsQuery({
          author : alice,
          filter : { schema: 'foo/bar' },
        });

        let subHandler: any;
        const sentAcks: any[] = [];
        const close = sinon.stub().resolves();
        const socket = {
          subscribe: async (_request: any, handler: any): Promise<any> => {
            subHandler = handler;
            return {
              response: {
                jsonrpc : '2.0',
                id      : 'id',
                result  : {
                  reply: {
                    status       : { code: 200, detail: 'OK' },
                    subscription : { id: 'terminal-reject-sub', close: async (): Promise<void> => {} },
                  },
                },
              },
              close,
            };
          },
          send: (request: any): void => {
            if (request.method === 'rpc.ack') {
              sentAcks.push(request);
            }
          },
        };
        const subscriptions = new Map();
        const connection = { socket, subscriptions, url: socketDwnUrl };
        const handler: DwnSubscriptionHandler = async (msg) => {
          if ('cursor' in msg && (msg as any).cursor?.messageCid === 'cid-1') {
            throw new SubscriptionHandlerTerminalError('durable admission failed');
          }
        };

        await WebSocketDwnRpcClient['subscriptionRequest'](connection as any, alice.did, message, handler);

        const tokenOne = { streamId: 's1', epoch: 'e1', position: '1', messageCid: 'cid-1' };
        const tokenTwo = { streamId: 's1', epoch: 'e1', position: '2', messageCid: 'cid-2' };
        subHandler({
          jsonrpc : '2.0',
          id      : 'event-1',
          result  : { subscription: { type: 'event', cursor: tokenOne, event: { message } } },
        });
        subHandler({
          jsonrpc : '2.0',
          id      : 'event-2',
          result  : { subscription: { type: 'event', cursor: tokenTwo, event: { message } } },
        });

        await waitForCondition(() => subscriptions.size === 0);
        expect(sentAcks).toHaveLength(0);
        expect(close.calledOnce).toBe(true);
      });

      it('should send rpc.ack when cursor events arrive', async () => {
        // install the default test module so the DWN accepts the record
        await installDefaultTestModuleViaHttp(httpClient, testDwnUrl, alice);

        const { message: subscribeMessage } = await TestDataGenerator.generateRecordsSubscribe({
          author : alice,
          filter : { schema: 'foo/bar' }
        });

        const handler: DwnSubscriptionHandler = (): void => {};

        const subscribeResponse = await client.sendDwnRequest({
          dwnUrl       : socketDwnUrl,
          targetDid    : alice.did,
          message      : subscribeMessage,
          subscription : { handler },
        });
        expect(subscribeResponse.status.code).toBe(200);

        // Get the connection's socket and spy on send
        const connectionKey = connectionKeyForDwnUrl(socketDwnUrl);
        const connection = (WebSocketDwnRpcClient as any)['connections'].get(connectionKey);
        const sendSpy = spyOn(connection.socket, 'send');

        // write a record to trigger a subscription event with a cursor
        const { message: writeMessage, dataBytes } = await TestDataGenerator.generateRecordsWrite({
          author : alice,
          schema : 'foo/bar'
        });

        await httpClient.sendDwnRequest({
          dwnUrl    : testDwnUrl,
          targetDid : alice.did,
          message   : writeMessage,
          data      : dataBytes,
        });

        const isAckCall = (call: any[]): boolean => {
          const req = call[0];
          return req && typeof req === 'object' && req.method === 'rpc.ack';
        };

        // Wait for an rpc.ack to be sent rather than a fixed sleep.
        await waitForCondition(() => sendSpy.mock.calls.some(isAckCall));

        // Verify that socket.send was called with an rpc.ack message
        const ackCalls = sendSpy.mock.calls.filter(isAckCall);
        expect(ackCalls.length).toBeGreaterThanOrEqual(1);

        // Verify the ack has the correct structure
        const ackMsg = ackCalls[0][0];
        expect(ackMsg.params).toBeDefined();
        expect(ackMsg.params.cursor).toBeDefined();
        expect(ackMsg.subscription).toBeDefined();

        await subscribeResponse.subscription!.close();
      });
    });

    describe('connection reuse', () => {
      it('should reuse existing connection for the same endpoint URL', async () => {
        const { message: msg1 } = await TestDataGenerator.generateRecordsQuery({
          author : alice,
          filter : { schema: 'foo/bar' }
        });

        // First request — creates a connection
        await client.sendDwnRequest({
          dwnUrl    : socketDwnUrl,
          targetDid : alice.did,
          message   : msg1,
        });

        const connectionKey = connectionKeyForDwnUrl(socketDwnUrl);
        const connections = (WebSocketDwnRpcClient as any)['connections'];
        expect(connections.has(connectionKey)).toBe(true);
        const firstConnection = connections.get(connectionKey);

        // Second request to same endpoint — should reuse the same connection
        const { message: msg2 } = await TestDataGenerator.generateRecordsQuery({
          author : alice,
          filter : { schema: 'baz/qux' }
        });

        await client.sendDwnRequest({
          dwnUrl    : socketDwnUrl,
          targetDid : alice.did,
          message   : msg2,
        });

        const secondConnection = connections.get(connectionKey);
        expect(secondConnection).toBe(firstConnection);
      });

      it('should append local-node token query params to WebSocket connection URLs', async () => {
        const authClient = new WebSocketDwnRpcClient(
          { getServerInfo: async (): Promise<ServerInfo> => testServerInfo() },
          { getBearerToken: (): string => 'local-node-token' },
        );
        const { message } = await TestDataGenerator.generateRecordsQuery({
          author : alice,
          filter : { schema: 'foo/bar' },
        });
        const socket = {
          request: async (request: any): Promise<any> => ({
            jsonrpc : '2.0',
            id      : request.id,
            result  : {
              reply: {
                status  : { code: 200, detail: 'OK' },
                entries : [],
              },
            },
          }),
        };
        const createConnectionStub = sinon.stub(WebSocketDwnRpcClient as any, 'createConnection').callsFake(async (url: URL): Promise<any> => {
          return { socket, subscriptions: new Map(), url: url.toString() };
        });

        await authClient.sendDwnRequest({ dwnUrl: socketDwnUrl, targetDid: alice.did, message });

        expect(createConnectionStub.calledOnce).toBe(true);
        expect(createConnectionStub.firstCall.args[0].searchParams.get('localNodeToken')).toBe('local-node-token');
      });

      it('should not reuse a connection when the local-node token changes', async () => {
        let token = 'first-token';
        const authClient = new WebSocketDwnRpcClient(
          { getServerInfo: async (): Promise<ServerInfo> => testServerInfo() },
          { getBearerToken: (): string => token },
        );
        const { message } = await TestDataGenerator.generateRecordsQuery({
          author : alice,
          filter : { schema: 'foo/bar' },
        });
        const createConnectionStub = sinon.stub(WebSocketDwnRpcClient as any, 'createConnection').callsFake(async (url: URL): Promise<any> => {
          return {
            socket: {
              request: async (request: any): Promise<any> => ({
                jsonrpc : '2.0',
                id      : request.id,
                result  : {
                  reply: {
                    status  : { code: 200, detail: 'OK' },
                    entries : [],
                  },
                },
              }),
            },
            subscriptions : new Map(),
            url           : url.toString(),
          };
        });

        await authClient.sendDwnRequest({ dwnUrl: socketDwnUrl, targetDid: alice.did, message });
        token = 'second-token';
        await authClient.sendDwnRequest({ dwnUrl: socketDwnUrl, targetDid: alice.did, message });

        expect(createConnectionStub.callCount).toBe(2);
        expect(createConnectionStub.firstCall.args[0].searchParams.get('localNodeToken')).toBe('first-token');
        expect(createConnectionStub.secondCall.args[0].searchParams.get('localNodeToken')).toBe('second-token');
      });

      it('should not reuse a connection for a different path on the same host', async () => {
        const baseUrl = new URL(socketDwnUrl);
        baseUrl.pathname = '/tenant-a';
        const firstUrl = baseUrl.toString();

        const secondUrl = new URL(socketDwnUrl);
        secondUrl.pathname = '/tenant-b';

        const { message } = await TestDataGenerator.generateRecordsQuery({
          author : alice,
          filter : { schema: 'foo/bar' },
        });
        const socket = {
          request: async (request: any): Promise<any> => ({
            jsonrpc : '2.0',
            id      : request.id,
            result  : {
              reply: {
                status  : { code: 200, detail: 'OK' },
                entries : [],
              },
            },
          }),
        };
        const createConnectionStub = sinon.stub(WebSocketDwnRpcClient as any, 'createConnection').callsFake(async (url: URL): Promise<any> => {
          return { socket, subscriptions: new Map(), url: url.toString() };
        });

        await client.sendDwnRequest({ dwnUrl: firstUrl, targetDid: alice.did, message });
        await client.sendDwnRequest({ dwnUrl: secondUrl.toString(), targetDid: alice.did, message });

        expect(createConnectionStub.callCount).toBe(2);
        expect(createConnectionStub.firstCall.args[0].toString()).toBe(firstUrl);
        expect(createConnectionStub.secondCall.args[0].toString()).toBe(secondUrl.toString());

        const connections = (WebSocketDwnRpcClient as any)['connections'];
        expect(connections.has(connectionKeyForDwnUrl(firstUrl))).toBe(true);
        expect(connections.has(connectionKeyForDwnUrl(secondUrl.toString()))).toBe(true);
      });

      it('should reuse a connection for the same path with or without a trailing slash', async () => {
        const firstUrl = new URL(socketDwnUrl);
        firstUrl.pathname = '/tenant-a';

        const secondUrl = new URL(socketDwnUrl);
        secondUrl.pathname = '/tenant-a/';

        const { message } = await TestDataGenerator.generateRecordsQuery({
          author : alice,
          filter : { schema: 'foo/bar' },
        });
        const socket = {
          request: async (request: any): Promise<any> => ({
            jsonrpc : '2.0',
            id      : request.id,
            result  : {
              reply: {
                status  : { code: 200, detail: 'OK' },
                entries : [],
              },
            },
          }),
        };
        const createConnectionStub = sinon.stub(WebSocketDwnRpcClient as any, 'createConnection').callsFake(async (url: URL): Promise<any> => {
          return { socket, subscriptions: new Map(), url: url.toString() };
        });

        await client.sendDwnRequest({ dwnUrl: firstUrl.toString(), targetDid: alice.did, message });
        await client.sendDwnRequest({ dwnUrl: secondUrl.toString(), targetDid: alice.did, message });

        expect(createConnectionStub.callCount).toBe(1);

        const connections = (WebSocketDwnRpcClient as any)['connections'];
        expect(connections.has(connectionKeyForDwnUrl(firstUrl.toString()))).toBe(true);
        expect(connections.has(connectionKeyForDwnUrl(secondUrl.toString()))).toBe(true);
      });

      it('should not deduplicate pending first-use connections for different paths on the same host', async () => {
        const firstUrl = new URL(socketDwnUrl);
        firstUrl.pathname = '/tenant-a';

        const secondUrl = new URL(socketDwnUrl);
        secondUrl.pathname = '/tenant-b';

        const { message } = await TestDataGenerator.generateRecordsQuery({
          author : alice,
          filter : { schema: 'foo/bar' },
        });
        const createConnectionStub = sinon.stub(WebSocketDwnRpcClient as any, 'createConnection').callsFake(async (url: URL): Promise<any> => {
          await new Promise(resolve => setTimeout(resolve, 5));
          return {
            socket: {
              request: async (request: any): Promise<any> => ({
                jsonrpc : '2.0',
                id      : request.id,
                result  : {
                  reply: {
                    status  : { code: 200, detail: 'OK' },
                    entries : [],
                  },
                },
              }),
            },
            subscriptions : new Map(),
            url           : url.toString(),
          };
        });

        await Promise.all([
          client.sendDwnRequest({ dwnUrl: firstUrl.toString(), targetDid: alice.did, message }),
          client.sendDwnRequest({ dwnUrl: secondUrl.toString(), targetDid: alice.did, message }),
        ]);

        expect(createConnectionStub.callCount).toBe(2);

        const connections = (WebSocketDwnRpcClient as any)['connections'];
        expect(connections.has(connectionKeyForDwnUrl(firstUrl.toString()))).toBe(true);
        expect(connections.has(connectionKeyForDwnUrl(secondUrl.toString()))).toBe(true);
      });
    });

    describe('createConnection lifecycle callbacks', () => {
      it('should call onclose handler and delete connection from map on close', async () => {
        const { message } = await TestDataGenerator.generateRecordsQuery({
          author : alice,
          filter : { schema: 'foo/bar' }
        });

        // Make a request to establish a connection
        await client.sendDwnRequest({
          dwnUrl    : socketDwnUrl,
          targetDid : alice.did,
          message,
        });

        const connectionKey = connectionKeyForDwnUrl(socketDwnUrl);
        const connections = (WebSocketDwnRpcClient as any)['connections'];
        expect(connections.has(connectionKey)).toBe(true);

        const connection = connections.get(connectionKey);

        // Close the underlying socket — this triggers the onclose handler
        connection.socket.close();
        // Wait for the onclose handler to remove the connection rather than a fixed sleep.
        await waitForCondition(() => !connections.has(connectionKey));

        // Connection should be removed from the map
        expect(connections.has(connectionKey)).toBe(false);
      });

      it('should notify subscription handlers of disconnection on close', async () => {
        // install the default test module
        await installDefaultTestModuleViaHttp(httpClient, testDwnUrl, alice);

        const { message: subscribeMessage } = await TestDataGenerator.generateRecordsSubscribe({
          author : alice,
          filter : { schema: 'foo/bar' }
        });

        const receivedMessages: DwnSubscriptionMessage[] = [];
        const handler = (msg: DwnSubscriptionMessage): void => {
          receivedMessages.push(msg);
        };

        const subscribeResponse = await client.sendDwnRequest({
          dwnUrl       : socketDwnUrl,
          targetDid    : alice.did,
          message      : subscribeMessage,
          subscription : { handler },
        });
        expect(subscribeResponse.status.code).toBe(200);

        // Close the underlying socket to trigger disconnection
        const connectionKey = connectionKeyForDwnUrl(socketDwnUrl);
        const connection = (WebSocketDwnRpcClient as any)['connections'].get(connectionKey);
        connection.socket.close();
        // Wait for the disconnect notification rather than a fixed sleep.
        await waitForCondition(() => receivedMessages.some((m) => m.type === 'disconnected'));

        // Handler should have received a 'disconnected' message
        const disconnectMsgs = receivedMessages.filter((m) => m.type === 'disconnected');
        expect(disconnectMsgs.length).toBeGreaterThanOrEqual(1);
      });
    });

    describe('createConnection lifecycle callbacks via stub', () => {
      it('should wire onclose, onreconnecting, and onreconnected callbacks', async () => {
        // Stub JsonRpcSocket.connect to capture the options with lifecycle callbacks.
        let capturedOptions: any;
        const mockSocket = {
          request        : sinon.stub().resolves({ result: { reply: { status: { code: 200 } } } }),
          subscribe      : sinon.stub(),
          send           : sinon.stub(),
          close          : sinon.stub(),
          isClosedByUser : false,
        };

        const connectStub = sinon.stub(JsonRpcSocket, 'connect').callsFake(
          async (_url: string, options?: any): Promise<any> => {
            capturedOptions = options;
            return mockSocket;
          }
        );

        // Clear any existing connection for this endpoint.
        const connectionKey = connectionKeyForDwnUrl(socketDwnUrl);
        const connections = (WebSocketDwnRpcClient as any)['connections'] as Map<string, any>;
        connections.delete(connectionKey);

        // Trigger createConnection via sendDwnRequest.
        const { message } = await TestDataGenerator.generateRecordsQuery({
          author : alice,
          filter : { schema: 'foo/bar' },
        });

        await client.sendDwnRequest({
          dwnUrl    : socketDwnUrl,
          targetDid : alice.did,
          message,
        });

        expect(capturedOptions).toBeDefined();
        expect(typeof capturedOptions.onclose).toBe('function');
        expect(typeof capturedOptions.onreconnecting).toBe('function');
        expect(typeof capturedOptions.onreconnected).toBe('function');

        // Verify the connection is in the map.
        expect(connections.has(connectionKey)).toBe(true);

        // Test onclose: should delete from connections map and register the
        // socket as reconnecting so wake health checks can still reach it.
        const reconnectingSockets = (WebSocketDwnRpcClient as any)['reconnectingSockets'] as Set<any>;
        capturedOptions.onclose();
        expect(connections.has(connectionKey)).toBe(false);
        expect(reconnectingSockets.has(mockSocket)).toBe(true);

        // Test onreconnected: should re-register in the map and leave the registry.
        capturedOptions.onreconnected();
        expect(connections.has(connectionKey)).toBe(true);
        expect(reconnectingSockets.has(mockSocket)).toBe(false);

        connectStub.restore();
        connections.delete(connectionKey);
      });

      it('should notify subscription handlers during onclose and onreconnecting', async () => {
        const receivedMessages: DwnSubscriptionMessage[] = [];
        const handler = (msg: DwnSubscriptionMessage): void => {
          receivedMessages.push(msg);
        };

        let capturedOptions: any;
        const mockSocket = {
          request        : sinon.stub().resolves({ result: { reply: { status: { code: 200 } } } }),
          subscribe      : sinon.stub(),
          send           : sinon.stub(),
          close          : sinon.stub(),
          isClosedByUser : false,
        };

        const connectStub = sinon.stub(JsonRpcSocket, 'connect').callsFake(
          async (_url: string, options?: any): Promise<any> => {
            capturedOptions = options;
            return mockSocket;
          }
        );

        const connectionKey = connectionKeyForDwnUrl(socketDwnUrl);
        const connections = (WebSocketDwnRpcClient as any)['connections'] as Map<string, any>;
        connections.delete(connectionKey);

        const { message } = await TestDataGenerator.generateRecordsQuery({
          author : alice,
          filter : { schema: 'foo/bar' },
        });

        await client.sendDwnRequest({
          dwnUrl    : socketDwnUrl,
          targetDid : alice.did,
          message,
        });

        // Manually inject a tracked subscription into the connection's subscriptions map.
        const conn = connections.get(connectionKey);
        conn.subscriptions.set('test-sub-1', {
          subscription : { id: 'test-sub-1', close: async (): Promise<void> => {} },
          target       : alice.did,
          message,
          handler,
        });

        // Trigger onclose — the handler receives 'disconnected'. Lifecycle
        // notifications deliver through the normalized promise chain, so the
        // assertion awaits a microtask turn.
        capturedOptions.onclose();
        await Promise.resolve();
        const disconnectMsgs = receivedMessages.filter((m) => m.type === 'disconnected');
        expect(disconnectMsgs).toHaveLength(1);

        // Trigger onreconnecting — handler should receive 'reconnecting' with attempt.
        capturedOptions.onreconnecting(1);
        await Promise.resolve();
        const reconnectingMsgs = receivedMessages.filter(
          (m) => m.type === 'reconnecting'
        );
        expect(reconnectingMsgs).toHaveLength(1);
        expect((reconnectingMsgs[0] as any).attempt).toBe(1);

        connectStub.restore();
        connections.delete(connectionKey);
        // The unexpected close registered the mock as reconnecting; this test
        // never reconnects it, so drop it to keep the process-wide registry clean.
        ((WebSocketDwnRpcClient as any)['reconnectingSockets'] as Set<any>).delete(mockSocket);
      });

      it('should contain lifecycle handler failures so every subscription is still notified', async () => {
        const received: DwnSubscriptionMessage[] = [];
        const throwingHandler: DwnSubscriptionHandler = () => {
          throw new Error('synchronous lifecycle failure');
        };
        const rejectingHandler: DwnSubscriptionHandler = async () => {
          throw new Error('asynchronous lifecycle failure');
        };
        const recordingHandler: DwnSubscriptionHandler = (msg) => {
          received.push(msg);
        };

        let capturedOptions: any;
        const mockSocket = {
          request        : sinon.stub().resolves({ result: { reply: { status: { code: 200 } } } }),
          subscribe      : sinon.stub(),
          send           : sinon.stub(),
          close          : sinon.stub(),
          isClosedByUser : false,
        };
        const connectStub = sinon.stub(JsonRpcSocket, 'connect').callsFake(
          async (_url: string, options?: any): Promise<any> => {
            capturedOptions = options;
            return mockSocket;
          }
        );

        const connectionKey = connectionKeyForDwnUrl(socketDwnUrl);
        const connections = (WebSocketDwnRpcClient as any)['connections'] as Map<string, any>;
        connections.delete(connectionKey);

        const { message } = await TestDataGenerator.generateRecordsQuery({
          author : alice,
          filter : { schema: 'foo/bar' },
        });
        await client.sendDwnRequest({
          dwnUrl    : socketDwnUrl,
          targetDid : alice.did,
          message,
        });

        const conn = connections.get(connectionKey);
        const trackedOf = (handler: DwnSubscriptionHandler, id: string): unknown => ({
          subscription : { id, close: async (): Promise<void> => {} },
          target       : alice.did,
          message,
          handler,
        });
        conn.subscriptions.set('throwing-sub', trackedOf(throwingHandler, 'throwing-sub'));
        conn.subscriptions.set('rejecting-sub', trackedOf(rejectingHandler, 'rejecting-sub'));
        conn.subscriptions.set('recording-sub', trackedOf(recordingHandler, 'recording-sub'));

        // Neither the synchronous throw nor the asynchronous rejection may
        // escape or prevent the remaining subscriptions from being notified.
        capturedOptions.onclose();
        capturedOptions.onreconnecting(2);
        await new Promise((resolve) => setTimeout(resolve, 10));

        expect(received.filter((m) => m.type === 'disconnected')).toHaveLength(1);
        const reconnecting = received.filter((m) => m.type === 'reconnecting');
        expect(reconnecting).toHaveLength(1);
        expect((reconnecting[0] as any).attempt).toBe(2);

        connectStub.restore();
        connections.delete(connectionKey);
        // The unexpected close registered the mock as reconnecting; this test
        // never reconnects it, so drop it from the process-wide registry.
        ((WebSocketDwnRpcClient as any)['reconnectingSockets'] as Set<any>).delete(mockSocket);
      });
    });

    describe('resubscribeAll', () => {
      it('should resubscribe all tracked subscriptions after reconnection using resubscribeFactory', async () => {
        // Use a mocked socket/connection to test resubscribeAll in isolation
        const socket = await JsonRpcSocket.connect(socketDwnUrl);
        const subscriptions = new Map();
        const connection = { socket, subscriptions, url: socketDwnUrl };

        const receivedMessages: DwnSubscriptionMessage[] = [];
        const handler = (msg: DwnSubscriptionMessage): void => {
          receivedMessages.push(msg);
        };

        const mockMessage = { descriptor: { interface: 'Records', method: 'Subscribe' } } as any;
        const factoryMessage = { descriptor: { interface: 'Records', method: 'Subscribe', cursor: 'c1' } } as any;

        const resubscribeFactory: ResubscribeFactory = async (cursor?: ProgressToken): Promise<GenericMessage> => {
          return { ...factoryMessage, cursor } as any;
        };
        const factorySpy = sinon.spy(resubscribeFactory as any);

        const lastToken = { streamId: 's1', epoch: 'e1', position: '123', messageCid: 'cid-123' };

        // Set up a tracked subscription
        subscriptions.set('sub-1', {
          subscription       : { id: 'sub-1', close: async (): Promise<void> => {} },
          target             : alice.did,
          message            : mockMessage,
          handler,
          resubscribeFactory : factorySpy,
          lastCursor         : lastToken,
        });

        // Mock subscriptionRequest to succeed
        const subscriptionRequestStub = sinon.stub(WebSocketDwnRpcClient as any, 'subscriptionRequest').resolves({
          status       : { code: 200, detail: 'OK' },
          subscription : { id: 'new-sub', close: async (): Promise<void> => {} },
        });

        await (WebSocketDwnRpcClient as any).resubscribeAll(connection);

        // Factory should have been called with the lastCursor
        expect(factorySpy.callCount).toBe(1);
        expect(factorySpy.firstCall.args[0]).toEqual(lastToken);

        // subscriptionRequest should have been called with the factory's returned message
        expect(subscriptionRequestStub.callCount).toBe(1);

        // Handler should have received a 'reconnected' message
        const reconnectedMsgs = receivedMessages.filter((m) => m.type === 'reconnected');
        expect(reconnectedMsgs).toHaveLength(1);

        subscriptionRequestStub.restore();
        socket.close();
      });

      it('should use original message as fallback when no resubscribeFactory is provided', async () => {
        const socket = await JsonRpcSocket.connect(socketDwnUrl);
        const subscriptions = new Map();
        const connection = { socket, subscriptions, url: socketDwnUrl };

        const receivedMessages: DwnSubscriptionMessage[] = [];
        const handler = (msg: DwnSubscriptionMessage): void => {
          receivedMessages.push(msg);
        };

        const originalMessage = { descriptor: { interface: 'Records', method: 'Subscribe' } } as any;

        subscriptions.set('sub-fallback', {
          subscription : { id: 'sub-fallback', close: async (): Promise<void> => {} },
          target       : alice.did,
          message      : originalMessage,
          handler,
          // no resubscribeFactory
        });

        const subscriptionRequestStub = sinon.stub(WebSocketDwnRpcClient as any, 'subscriptionRequest').resolves({
          status       : { code: 200, detail: 'OK' },
          subscription : { id: 'new-sub', close: async (): Promise<void> => {} },
        });

        await (WebSocketDwnRpcClient as any).resubscribeAll(connection);

        // subscriptionRequest should have been called with the original message
        expect(subscriptionRequestStub.callCount).toBe(1);
        const callArgs = subscriptionRequestStub.firstCall.args;
        expect(callArgs[2]).toBe(originalMessage);

        // Handler should have received 'reconnected' message
        const reconnectedMsgs = receivedMessages.filter((m) => m.type === 'reconnected');
        expect(reconnectedMsgs).toHaveLength(1);

        subscriptionRequestStub.restore();
        socket.close();
      });

      it('should continue with remaining subscriptions when one fails during resubscription', async () => {
        const socket = await JsonRpcSocket.connect(socketDwnUrl);
        const subscriptions = new Map();
        const connection = { socket, subscriptions, url: socketDwnUrl };

        const messagesA: DwnSubscriptionMessage[] = [];
        const handlerA = (msg: DwnSubscriptionMessage): void => { messagesA.push(msg); };

        const messagesB: DwnSubscriptionMessage[] = [];
        const handlerB = (msg: DwnSubscriptionMessage): void => { messagesB.push(msg); };

        const msgA = { descriptor: { interface: 'Records', method: 'Subscribe' } } as any;
        const msgB = { descriptor: { interface: 'Records', method: 'Subscribe' } } as any;

        subscriptions.set('sub-fail', {
          subscription : { id: 'sub-fail', close: async (): Promise<void> => {} },
          target       : alice.did,
          message      : msgA,
          handler      : handlerA,
        });

        subscriptions.set('sub-succeed', {
          subscription : { id: 'sub-succeed', close: async (): Promise<void> => {} },
          target       : alice.did,
          message      : msgB,
          handler      : handlerB,
        });

        let callCount = 0;
        const subscriptionRequestStub = sinon.stub(WebSocketDwnRpcClient as any, 'subscriptionRequest')
          .callsFake(async (): Promise<any> => {
            callCount++;
            if (callCount === 1) {
              throw new Error('resubscription failed');
            }
            return {
              status       : { code: 200, detail: 'OK' },
              subscription : { id: 'new-sub', close: async (): Promise<void> => {} },
            };
          });

        await (WebSocketDwnRpcClient as any).resubscribeAll(connection);

        // Both subscriptions should have been attempted
        expect(subscriptionRequestStub.callCount).toBe(2);

        // First handler should NOT have received 'reconnected' (it failed)
        const reconnectedA = messagesA.filter((m) => m.type === 'reconnected');
        expect(reconnectedA).toHaveLength(0);

        // Second handler SHOULD have received 'reconnected'
        const reconnectedB = messagesB.filter((m) => m.type === 'reconnected');
        expect(reconnectedB).toHaveLength(1);

        subscriptionRequestStub.restore();
        socket.close();
      });

      it('should clean up superseded physical subscription handlers across repeated reconnects without disturbing direct listeners', async () => {
        await installDefaultTestModuleViaHttp(httpClient, testDwnUrl, alice);

        const received: DwnSubscriptionMessage[] = [];
        const factoryCursors: Array<ProgressToken | undefined> = [];
        const resubscribeFactory: ResubscribeFactory = async (cursor?: ProgressToken): Promise<GenericMessage> => {
          factoryCursors.push(cursor);
          const { message } = await TestDataGenerator.generateRecordsSubscribe({
            author : alice,
            filter : { schema: 'foo/bar' },
            cursor,
          });
          return message;
        };

        const { message: subscribeMessage } = await TestDataGenerator.generateRecordsSubscribe({
          author : alice,
          filter : { schema: 'foo/bar' },
        });

        const subscribeReply = await client.sendDwnRequest({
          dwnUrl       : socketDwnUrl,
          targetDid    : alice.did,
          message      : subscribeMessage,
          subscription : {
            handler: (msg: DwnSubscriptionMessage): void => {
              received.push(msg);
            },
            resubscribeFactory,
          },
        });
        expect(subscribeReply.status.code).toBe(200);
        expect(subscribeReply.subscription).toBeDefined();

        // Trigger a real record event so the logical subscription records a live cursor.
        const { message: writeMessage, dataBytes } = await TestDataGenerator.generateRecordsWrite({
          author     : alice,
          schema     : 'foo/bar',
          dataFormat : 'text/plain',
        });
        const writeReply = await httpClient.sendDwnRequest({
          dwnUrl    : testDwnUrl,
          targetDid : alice.did,
          message   : writeMessage,
          data      : dataBytes,
        });
        expect(writeReply.status.code).toBe(202);

        const connectionKey = connectionKeyForDwnUrl(socketDwnUrl);
        const connection = (WebSocketDwnRpcClient as any)['connections'].get(connectionKey) as {
          socket: JsonRpcSocket;
          subscriptions: Map<string, { lastCursor?: ProgressToken }>;
        };
        await waitForCondition(() => [...connection.subscriptions.values()][0]?.lastCursor !== undefined);
        const expectedCursor = [...connection.subscriptions.values()][0].lastCursor;
        expect(expectedCursor).toBeDefined();

        const socket = connection.socket;
        const subscriptionHandlers = (socket as any)['subscriptionHandlers'] as Map<unknown, unknown>;
        expect(subscriptionHandlers.size).toBe(1);

        const socketOptions = (socket as any)['options'];
        socketOptions.baseReconnectDelay = 10;
        socketOptions.maxReconnectDelay = 10;

        const directSubId = `direct-${crypto.randomUUID()}`;
        try {
          // Reconnect 4 times: superseded physical bindings are removed so size stays 1 (not 5).
          for (let reconnect = 1; reconnect <= 4; reconnect++) {
            (socket as any)['socket'].close();
            await waitForCondition(() => received.filter((m) => m.type === 'reconnected').length === reconnect);
            await waitForCondition(() => connection.subscriptions.size === 1);
            expect(subscriptionHandlers.size).toBe(1);
            const activeId = [...connection.subscriptions.keys()][0];
            expect(subscriptionHandlers.has(activeId)).toBe(true);
          }

          expect(factoryCursors).toHaveLength(4);
          for (const cursor of factoryCursors) {
            expect(cursor).toEqual(expectedCursor);
          }
          expect([...connection.subscriptions.values()][0].lastCursor).toEqual(expectedCursor);

          // Register an unrelated direct low-level JsonRpcSocket subscription on the same socket.
          const { message: directMessage } = await TestDataGenerator.generateRecordsSubscribe({
            author : alice,
            filter : { schema: 'foo/direct' },
          });
          const directSub = await socket.subscribe(
            createJsonRpcSubscriptionRequest(
              crypto.randomUUID(),
              'rpc.subscribe.dwn.processMessage',
              { target: alice.did, message: directMessage },
              directSubId,
            ),
            (): void => {},
          );
          expect(directSub.response.error).toBeUndefined();
          expect(subscriptionHandlers.size).toBe(2);
          expect(subscriptionHandlers.has(directSubId)).toBe(true);

          // One more reconnect removes the superseded logical binding without touching the direct listener.
          (socket as any)['socket'].close();
          await waitForCondition(() => received.filter((m) => m.type === 'reconnected').length === 5);
          await waitForCondition(() => connection.subscriptions.size === 1);
          expect(subscriptionHandlers.size).toBe(2);
          expect(subscriptionHandlers.has(directSubId)).toBe(true);

          // Closing the logical subscription via its original handle cleans up only its own handler.
          await subscribeReply.subscription!.close();
          expect(connection.subscriptions.size).toBe(0);
          expect(subscriptionHandlers.size).toBe(1);
          expect(subscriptionHandlers.has(directSubId)).toBe(true);

          // Removing the direct listener leaves the handler map completely empty.
          socket.removeSubscriptionListener(directSubId);
          expect(subscriptionHandlers.size).toBe(0);
        } finally {
          socket.removeSubscriptionListener(directSubId);
          await WebSocketDwnRpcClient.closeAllConnections();
        }
      }, 10_000);

      it('should remove superseded subscription listeners from the losing socket during adoptSubscriptions even if recovery fails', async () => {
        const losingSocket = await JsonRpcSocket.connect(socketDwnUrl, { autoReconnect: false, heartbeatInterval: 0 });
        const winningSocket = await JsonRpcSocket.connect(socketDwnUrl, { autoReconnect: false, heartbeatInterval: 0 });
        const losingHandlers = (losingSocket as any)['subscriptionHandlers'] as Map<unknown, unknown>;
        const directSubId = 'direct-losing-sub';
        const adoptedSubId = 'adopted-losing-sub';
        losingHandlers.set(directSubId, (): void => {});
        losingHandlers.set(adoptedSubId, (): void => {});

        const received: DwnSubscriptionMessage[] = [];
        const losingConn = { socket: losingSocket, subscriptions: new Map(), url: socketDwnUrl };
        const winningConn = { socket: winningSocket, subscriptions: new Map(), url: socketDwnUrl };
        const tracked = {
          subscription       : { id: adoptedSubId, close: async (): Promise<void> => {} },
          target             : alice.did,
          message            : { descriptor: { interface: 'Records', method: 'Subscribe' } } as any,
          handler            : (msg: DwnSubscriptionMessage): void => { received.push(msg); },
          resubscribeFactory : async (): Promise<GenericMessage> => { throw new Error('recovery failed'); },
          currentId          : adoptedSubId,
          currentConnection  : losingConn,
          currentClose       : async (): Promise<void> => {},
          closed             : false,
        };
        losingConn.subscriptions.set(adoptedSubId, tracked);

        try {
          (WebSocketDwnRpcClient as any).adoptSubscriptions(losingConn.subscriptions, winningConn);
          await waitForCondition(() => received.some((m) => m.type === 'error'));

          expect(losingHandlers.has(adoptedSubId)).toBe(false);
          expect(losingHandlers.has(directSubId)).toBe(true);
          expect(losingHandlers.size).toBe(1);
        } finally {
          losingSocket.close();
          winningSocket.close();
        }
      });

      it('does not send a spurious rpc.subscribe.close after a 410 resubscription rejection and owner-handoff close()', async () => {
        const { message: initialSubscribe } = await TestDataGenerator.generateMessagesSubscribe({
          author: alice,
        });

        let factoryCalls = 0;
        let ownerFactoryStarted = false;
        let releaseOwnerFactory!: () => void;
        const ownerFactoryGate = new Promise<void>((resolve) => {
          releaseOwnerFactory = resolve;
        });

        const resubscribeFactory: ResubscribeFactory = async (): Promise<GenericMessage> => {
          factoryCalls += 1;
          if (factoryCalls === 1) {
            // Stale cursor triggers a real 410 ProgressGap (no reply.subscription) from the DWN server.
            const { message } = await TestDataGenerator.generateMessagesSubscribe({
              author : alice,
              cursor : {
                streamId   : 'stale-stream',
                epoch      : 'stale-epoch',
                position   : '1',
                messageCid : 'bafyreigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi',
              },
            });
            return message;
          }

          ownerFactoryStarted = true;
          await ownerFactoryGate;
          const { message } = await TestDataGenerator.generateMessagesSubscribe({ author: alice });
          return message;
        };

        const initialReply = await client.sendDwnRequest({
          dwnUrl       : socketDwnUrl,
          targetDid    : alice.did,
          message      : initialSubscribe,
          subscription : {
            handler: (): void => {},
            resubscribeFactory,
          },
        });
        expect(initialReply.status.code).toBe(200);
        expect(initialReply.subscription).toBeDefined();

        const connectionKey = connectionKeyForDwnUrl(socketDwnUrl);
        const connections = (WebSocketDwnRpcClient as any)['connections'] as Map<string, any>;
        const oldConnection = connections.get(connectionKey) as {
          socket: JsonRpcSocket;
          subscriptions: Map<string, unknown>;
          url: string;
        };

        const ownerSocket = await JsonRpcSocket.connect(socketDwnUrl, {
          autoReconnect     : false,
          heartbeatInterval : 0,
        });
        const ownerConnection = {
          socket        : ownerSocket,
          subscriptions : new Map(),
          url           : socketDwnUrl,
        };
        connections.set(connectionKey, ownerConnection);

        const oldSendSpy = spyOn(oldConnection.socket, 'send');
        const ownerSendSpy = spyOn(ownerSocket, 'send');

        try {
          const resubscribePromise = (WebSocketDwnRpcClient as any).resubscribeAll(oldConnection);
          await waitForCondition(() => ownerFactoryStarted);

          // Caller closes the logical subscription while the owner handoff is awaiting resubscribeFactory.
          // The rejected 410 attempt on oldConnection must NOT leave a dangling currentClose.
          await initialReply.subscription!.close();
          releaseOwnerFactory();
          await resubscribePromise;

          expect(oldSendSpy.mock.calls.filter(([req]) => req.method === 'rpc.subscribe.dwn.processMessage')).toHaveLength(1);
          expect(oldSendSpy.mock.calls.some(([req]) => req.method === 'rpc.subscribe.close')).toBe(false);
          expect(((oldConnection.socket as any)['subscriptionHandlers'] as Map<unknown, unknown>).size).toBe(0);
          expect(ownerSendSpy).not.toHaveBeenCalled();
          expect(ownerConnection.subscriptions.size).toBe(0);
        } finally {
          releaseOwnerFactory();
          oldSendSpy.mockRestore();
          ownerSendSpy.mockRestore();
          oldConnection.socket.close();
          ownerSocket.close();
          await WebSocketDwnRpcClient.closeAllConnections();
        }
      });

      it('resets tracked.currentClose on JSON-RPC error or subscribe rejection so owner-handoff close() does not invoke stale close', async () => {
        const { message } = await TestDataGenerator.generateRecordsSubscribe({
          author : alice,
          filter : { schema: 'foo/bar' },
        });

        for (const failureMode of ['json-rpc-error', 'subscribe-rejection'] as const) {
          let factoryCalls = 0;
          let ownerFactoryStarted = false;
          let releaseOwnerFactory!: () => void;
          const ownerFactoryGate = new Promise<void>((resolve) => {
            releaseOwnerFactory = resolve;
          });

          const resubscribeFactory: ResubscribeFactory = async (): Promise<GenericMessage> => {
            factoryCalls += 1;
            if (factoryCalls === 1) {
              return message;
            }
            ownerFactoryStarted = true;
            await ownerFactoryGate;
            return message;
          };

          const initialClose = mock(async (): Promise<void> => {});
          const failedAttemptClose = mock(async (): Promise<void> => {});
          let subscribeCalls = 0;
          const oldSocket = {
            subscribe: async (
              _request: any,
              _listener: any,
              onCloseReady?: (close: () => Promise<void>) => void,
            ): Promise<any> => {
              subscribeCalls += 1;
              if (subscribeCalls === 1) {
                return {
                  response: {
                    jsonrpc : '2.0',
                    id      : 'init',
                    result  : {
                      reply: {
                        status       : { code: 200, detail: 'OK' },
                        subscription : { id: 'sub-initial', close: initialClose },
                      },
                    },
                  },
                  close: initialClose,
                };
              }

              // Simulate JsonRpcSocket.subscribe() publishing close readiness upon frame transmission.
              onCloseReady?.(failedAttemptClose);
              if (failureMode === 'json-rpc-error') {
                return {
                  response: {
                    jsonrpc : '2.0',
                    id      : 'resub-err',
                    error   : { code: JsonRpcErrorCodes.BadRequest, message: 'subscribe rejected' },
                  },
                };
              }
              throw new Error('subscribe open timed out');
            },
            removeSubscriptionListener : mock((): void => {}),
            send                       : mock((): void => {}),
          };

          const oldConnection = {
            socket        : oldSocket,
            subscriptions : new Map(),
            url           : socketDwnUrl,
          };

          const ownerSubscribe = mock(async (): Promise<any> => ({
            response: {
              jsonrpc : '2.0',
              id      : 'owner-open',
              result  : {
                reply: {
                  status       : { code: 200, detail: 'OK' },
                  subscription : { id: 'sub-owner', close: async (): Promise<void> => {} },
                },
              },
            },
            close: async (): Promise<void> => {},
          }));
          const ownerConnection = {
            socket: {
              subscribe                  : ownerSubscribe,
              removeSubscriptionListener : mock((): void => {}),
              send                       : mock((): void => {}),
            },
            subscriptions : new Map(),
            url           : socketDwnUrl,
          };

          // Establish the logical subscription via subscriptionRequest() to exercise the real stableClose facade.
          const initialReply = await WebSocketDwnRpcClient['subscriptionRequest'](
            oldConnection as any,
            alice.did,
            message,
            (): void => {},
            resubscribeFactory,
          );
          expect(initialReply.status.code).toBe(200);
          expect(initialReply.subscription).toBeDefined();

          const connectionKey = connectionKeyForDwnUrl(socketDwnUrl);
          const connections = (WebSocketDwnRpcClient as any)['connections'] as Map<string, any>;
          connections.set(connectionKey, ownerConnection);

          try {
            const resubscribePromise = (WebSocketDwnRpcClient as any).resubscribeAll(oldConnection);
            await waitForCondition(() => ownerFactoryStarted);

            await initialReply.subscription!.close();
            releaseOwnerFactory();
            await resubscribePromise;

            expect(failedAttemptClose).not.toHaveBeenCalled();
            expect(initialClose).not.toHaveBeenCalled();
            expect(ownerSubscribe).not.toHaveBeenCalled();
            expect(oldConnection.subscriptions.size).toBe(0);
            expect(ownerConnection.subscriptions.size).toBe(0);
          } finally {
            releaseOwnerFactory();
            connections.delete(connectionKey);
          }
        }
      });
    });
  });
});
