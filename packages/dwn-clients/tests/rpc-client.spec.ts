import type { EnboxRpc } from '../src/rpc-client.js';
import type { Persona } from '@enbox/dwn-sdk-js/testing';

import sinon from 'sinon';

import { EnboxRpcClient } from '../src/rpc-client.js';
import { normalizeHttpEndpoint } from '@enbox/common';
import { TestDataGenerator } from '@enbox/dwn-sdk-js/testing';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  createJsonRpcRequest, DwnRpcError, DwnServerInfoCacheMemory, HttpDwnRpcClient, JsonRpcErrorCodes,
  JsonRpcSocket, RateLimitError, SocketUnavailableError, WebSocketDwnRpcClient,
} from '../src/index.js';
import { DataStream, DwnConstant, Encoder, Jws, RecordsRead, RecordsWrite } from '@enbox/dwn-sdk-js';
import { utf8ByteLength, WS_JSON_RPC_ENVELOPE_BYTES } from '../src/ws-payload-size.js';

const testDwnUrl = process.env.TEST_DWN_URL || 'http://localhost:3000';

describe('RPC Clients', () => {
  describe('EnboxRpcClient socket-preferred routing', () => {
    const httpEndpoint = 'http://socket-route.example:3000/';
    const socketKey = 'ws://socket-route.example:3000';

    function poolOf(): Map<string, unknown> {
      return (WebSocketDwnRpcClient as unknown as {
        connections: Map<string, unknown>;
      }).connections;
    }

    function seedConnectedSocket(): sinon.SinonStub {
      const request = sinon.stub().callsFake(async (rpcRequest: { method: string }): Promise<unknown> => {
        if (rpcRequest.method === 'dwn.applyReplicatedMessage') {
          return { result: { result: { kind: 'Applied' } } };
        }
        return { result: { reply: { status: { code: 200, detail: 'OK' }, entries: [] } } };
      });
      poolOf().set(socketKey, {
        socket        : { isConnected: true, request, send: sinon.stub() },
        subscriptions : new Map(),
        url           : `${socketKey}/`,
      });
      return request;
    }

    function recordingHttpClient(): { applied: unknown[]; client: EnboxRpc; sent: unknown[] } {
      const applied: unknown[] = [];
      const sent: unknown[] = [];
      sinon.stub(HttpDwnRpcClient.prototype, 'sendDwnRequest').callsFake(async (request: unknown): Promise<unknown> => {
        sent.push(request);
        return { status: { code: 200, detail: 'OK' } };
      });
      sinon.stub(HttpDwnRpcClient.prototype, 'applyReplicatedMessage').callsFake(
        async (request: unknown): Promise<{ kind: 'Applied' }> => {
          applied.push(request);
          return { kind: 'Applied' };
        }
      );
      const client = {
        get transportProtocols(): string[] { return []; },
        close                  : async (): Promise<void> => {},
        sendDwnRequest         : async (): Promise<never> => { throw new Error('unused'); },
        applyReplicatedMessage : async (): Promise<never> => { throw new Error('unused'); },
        getServerInfo          : async (): Promise<never> => { throw new Error('unused'); },
      } as unknown as EnboxRpc;
      return { applied, client, sent };
    }

    function queryMessage(): Record<string, unknown> {
      return { descriptor: { interface: 'Messages', method: 'Query', filters: [] } };
    }

    function replicatedWriteMessage(dataSize: number): Record<string, unknown> {
      return {
        recordId   : 'bafyreireplicated',
        descriptor : { interface: 'Records', method: 'Write', dataSize },
      };
    }

    afterEach(() => {
      poolOf().delete(socketKey);
      sinon.restore();
    });

    it('routes a control-plane request over an already-connected pooled socket', async () => {
      const { client: httpStub, sent } = recordingHttpClient();
      const rpcClient = new EnboxRpcClient([httpStub]);
      const socketRequest = seedConnectedSocket();

      const reply = await rpcClient.sendDwnRequest({
        dwnUrl    : httpEndpoint,
        targetDid : 'did:example:alice',
        message   : queryMessage() as never,
      });

      expect(socketRequest.calledOnce).toBe(true);
      expect(socketRequest.firstCall.args[0].method).toBe('dwn.processMessage');
      expect(sent).toHaveLength(0);
      expect((reply as { status: { code: number } }).status.code).toBe(200);
    });

    it('falls back to HTTP when no pooled socket exists', async () => {
      const { client: httpStub, sent } = recordingHttpClient();
      const rpcClient = new EnboxRpcClient([httpStub]);
      const toJSON = sinon.stub().returns(queryMessage());

      await rpcClient.sendDwnRequest({
        dwnUrl    : httpEndpoint,
        targetDid : 'did:example:alice',
        message   : { ...queryMessage(), toJSON } as never,
      });

      expect(toJSON.called).toBe(false);
      expect(sent).toHaveLength(1);
    });

    it('falls back to HTTP when the pooled socket is not connected', async () => {
      const { client: httpStub, sent } = recordingHttpClient();
      const rpcClient = new EnboxRpcClient([httpStub]);
      poolOf().set(socketKey, {
        socket        : { isConnected: false, request: sinon.stub() },
        subscriptions : new Map(),
        url           : `${socketKey}/`,
      });

      await rpcClient.sendDwnRequest({
        dwnUrl    : httpEndpoint,
        targetDid : 'did:example:alice',
        message   : queryMessage() as never,
      });

      expect(sent).toHaveLength(1);
    });

    it('keeps data-bearing requests on HTTP despite a connected socket', async () => {
      const { client: httpStub, sent } = recordingHttpClient();
      const rpcClient = new EnboxRpcClient([httpStub]);
      const socketRequest = seedConnectedSocket();

      await rpcClient.sendDwnRequest({
        dwnUrl    : httpEndpoint,
        targetDid : 'did:example:alice',
        message   : { descriptor: { interface: 'Records', method: 'Write' } } as never,
        data      : new Blob(['raw record payload']) as never,
      });

      expect(socketRequest.called).toBe(false);
      expect(sent).toHaveLength(1);
    });

    it('keeps MessagesRead on HTTP despite a connected socket', async () => {
      const { client: httpStub, sent } = recordingHttpClient();
      const rpcClient = new EnboxRpcClient([httpStub]);
      const socketRequest = seedConnectedSocket();

      await rpcClient.sendDwnRequest({
        dwnUrl    : httpEndpoint,
        targetDid : 'did:example:alice',
        message   : { descriptor: { interface: 'Messages', method: 'Read' } } as never,
      });

      expect(socketRequest.called).toBe(false);
      expect(sent).toHaveLength(1);
    });

    describe('RecordsRead over WebSocket with inline hydration and HTTP fallback', () => {
      function recordsReadMessage(extraDescriptor: Record<string, unknown> = {}): Record<string, unknown> {
        return {
          descriptor: {
            interface : 'Records',
            method    : 'Read',
            filter    : { recordId: 'rec-1' },
            ...extraDescriptor,
          },
        };
      }

      it('hydrates inline encodedData (non-empty and 0-byte) over WS without HTTP fallback', async () => {
        const { client: httpStub, sent } = recordingHttpClient();
        const rpcClient = new EnboxRpcClient([httpStub]);
        const socketRequest = seedConnectedSocket();

        const payload = new TextEncoder().encode('small inline record');
        socketRequest.onFirstCall().resolves({
          result: {
            reply: {
              status : { code: 200, detail: 'OK' },
              entry  : {
                recordsWrite : { recordId: 'rec-1', descriptor: { interface: 'Records', method: 'Write' } },
                encodedData  : Encoder.bytesToBase64Url(payload),
              },
            },
          },
        });
        socketRequest.onSecondCall().resolves({
          result: {
            reply: {
              status : { code: 200, detail: 'OK' },
              entry  : {
                recordsWrite : { recordId: 'rec-empty', descriptor: { interface: 'Records', method: 'Write', dataSize: 0 } },
                encodedData  : '',
              },
            },
          },
        });

        const smallReply = await rpcClient.sendDwnRequest({
          dwnUrl    : httpEndpoint,
          targetDid : 'did:example:alice',
          message   : recordsReadMessage() as never,
        });
        expect(smallReply.status.code).toBe(200);
        expect(smallReply.entry?.data).toBeInstanceOf(ReadableStream);
        expect('encodedData' in (smallReply.entry as Record<string, unknown>)).toBe(false);
        expect(await DataStream.toBytes(smallReply.entry!.data!)).toEqual(payload);

        const emptyReply = await rpcClient.sendDwnRequest({
          dwnUrl    : httpEndpoint,
          targetDid : 'did:example:alice',
          message   : recordsReadMessage({ filter: { recordId: 'rec-empty' } }) as never,
        });
        expect(emptyReply.status.code).toBe(200);
        expect(emptyReply.entry?.data).toBeInstanceOf(ReadableStream);
        expect('encodedData' in (emptyReply.entry as Record<string, unknown>)).toBe(false);
        expect(await DataStream.toBytes(emptyReply.entry!.data!)).toEqual(new Uint8Array(0));

        expect(socketRequest.callCount).toBe(2);
        expect(sent).toHaveLength(0);
      });

      it('falls back to HTTP when 200 RecordsRead omits encodedData', async () => {
        const { client: httpStub, sent } = recordingHttpClient();
        const rpcClient = new EnboxRpcClient([httpStub]);
        const socketRequest = seedConnectedSocket();
        socketRequest.resolves({
          result: {
            reply: {
              status : { code: 200, detail: 'OK' },
              entry  : {
                recordsWrite: { recordId: 'rec-large', descriptor: { interface: 'Records', method: 'Write', dataSize: 64 * 1024 } },
              },
            },
          },
        });

        const reply = await rpcClient.sendDwnRequest({
          dwnUrl    : httpEndpoint,
          targetDid : 'did:example:alice',
          message   : recordsReadMessage({ filter: { recordId: 'rec-large' } }) as never,
          timeoutMs : 5_000,
        });

        expect(reply.status.code).toBe(200);
        expect(socketRequest.calledOnce).toBe(true);
        expect(socketRequest.firstCall.args[1]).toEqual({ signal: undefined, timeoutMs: 5_000 });
        expect(sent).toHaveLength(1);
        expect((sent[0] as { timeoutMs?: number }).timeoutMs).toBe(5_000);
      });

      it('falls back to HTTP when WebSocket drops mid-RecordsRead (TransportError) but not for non-RecordsRead', async () => {
        const { client: httpStub, sent } = recordingHttpClient();
        const rpcClient = new EnboxRpcClient([httpStub]);
        const socketRequest = seedConnectedSocket();
        socketRequest.resolves({
          error: {
            code    : JsonRpcErrorCodes.TransportError,
            message : 'WebSocket connection closed unexpectedly',
          },
        });

        // Plain RecordsRead message falls back to HTTP on TransportError.
        const plainReply = await rpcClient.sendDwnRequest({
          dwnUrl    : httpEndpoint,
          targetDid : 'did:example:alice',
          message   : recordsReadMessage() as never,
        });
        expect(plainReply.status.code).toBe(200);
        expect(sent).toHaveLength(1);

        // .toJSON() RecordsRead wrapper also falls back to HTTP on TransportError.
        const wrappedReply = await rpcClient.sendDwnRequest({
          dwnUrl    : httpEndpoint,
          targetDid : 'did:example:alice',
          message   : { toJSON: (): Record<string, unknown> => recordsReadMessage() } as never,
        });
        expect(wrappedReply.status.code).toBe(200);
        expect(sent).toHaveLength(2);

        // Non-RecordsRead (e.g. RecordsQuery) rejects on TransportError without HTTP retry.
        const queryError = await rpcClient.sendDwnRequest({
          dwnUrl    : httpEndpoint,
          targetDid : 'did:example:alice',
          message   : queryMessage() as never,
        }).catch((error: unknown) => error);
        expect(queryError).toBeInstanceOf(DwnRpcError);
        expect((queryError as DwnRpcError).code).toBe(JsonRpcErrorCodes.TransportError);
        expect(sent).toHaveLength(2);

        // Non-TransportError DwnRpcError on RecordsRead rejects without HTTP fallback.
        socketRequest.resolves({
          error: {
            code    : JsonRpcErrorCodes.InvalidParams,
            message : 'invalid read request',
          },
        });
        const paramError = await rpcClient.sendDwnRequest({
          dwnUrl    : httpEndpoint,
          targetDid : 'did:example:alice',
          message   : recordsReadMessage() as never,
        }).catch((error: unknown) => error);
        expect(paramError).toBeInstanceOf(DwnRpcError);
        expect((paramError as DwnRpcError).code).toBe(JsonRpcErrorCodes.InvalidParams);
        expect(sent).toHaveLength(2);
      });

      it('falls back to HTTP when a stalled WS RecordsRead hits TimeoutError unless aborted by caller signal', async () => {
        const { client: httpStub, sent } = recordingHttpClient();
        const rpcClient = new EnboxRpcClient([httpStub]);
        const socketRequest = seedConnectedSocket();
        socketRequest.rejects(new DOMException('request timed out', 'TimeoutError'));

        // Stalled socket timeout without signal falls back to HTTP.
        const reply = await rpcClient.sendDwnRequest({
          dwnUrl    : httpEndpoint,
          targetDid : 'did:example:alice',
          message   : recordsReadMessage() as never,
        });
        expect(reply.status.code).toBe(200);
        expect(sent).toHaveLength(1);

        // Stalled socket timeout with a non-aborted signal also falls back to HTTP.
        const liveController = new AbortController();
        const liveReply = await rpcClient.sendDwnRequest({
          dwnUrl    : httpEndpoint,
          targetDid : 'did:example:alice',
          message   : recordsReadMessage() as never,
          signal    : liveController.signal,
        });
        expect(liveReply.status.code).toBe(200);
        expect(sent).toHaveLength(2);

        // Caller signal aborting with TimeoutError (e.g. AbortSignal.timeout) must NOT fall back to HTTP.
        const timeoutController = new AbortController();
        const signalTimeout = new DOMException('The operation timed out.', 'TimeoutError');
        socketRequest.callsFake(async (): Promise<never> => {
          timeoutController.abort(signalTimeout);
          throw signalTimeout;
        });
        const signalError = await rpcClient.sendDwnRequest({
          dwnUrl    : httpEndpoint,
          targetDid : 'did:example:alice',
          message   : recordsReadMessage() as never,
          signal    : timeoutController.signal,
        }).catch((error: unknown) => error);
        expect(signalError).toBe(signalTimeout);
        expect(sent).toHaveLength(2);

        // Non-RecordsRead hitting socket TimeoutError must NOT fall back to HTTP.
        const socketTimeout = new DOMException('request timed out', 'TimeoutError');
        socketRequest.rejects(socketTimeout);
        const queryError = await rpcClient.sendDwnRequest({
          dwnUrl    : httpEndpoint,
          targetDid : 'did:example:alice',
          message   : queryMessage() as never,
        }).catch((error: unknown) => error);
        expect(queryError).toBe(socketTimeout);
        expect(sent).toHaveLength(2);
      });

      it('does not start an HTTP fallback when EnboxRpcClient.close() cancels an in-flight pooled RecordsRead and stays reusable', async () => {
        const rpcClient = new EnboxRpcClient();
        const alice = await TestDataGenerator.generateDidKeyPersona();

        try {
          // Establish a real pooled socket to the local test DWN server.
          const { message: subscribeMessage } = await TestDataGenerator.generateMessagesSubscribe({ author: alice });
          const subscribeReply = await rpcClient.sendDwnRequest({
            dwnUrl       : testDwnUrl,
            targetDid    : alice.did,
            message      : subscribeMessage,
            subscription : { handler: (): void => {} },
          });
          expect(subscribeReply.status.code).toBe(200);

          const wsUrl = new URL(testDwnUrl);
          wsUrl.protocol = wsUrl.protocol === 'http:' ? 'ws:' : 'wss:';
          const key = wsUrl.toString().replace(/\/$/, '');
          const pooledConnection = poolOf().get(key) as { socket: JsonRpcSocket };
          expect(pooledConnection).toBeDefined();

          // Hold the outgoing RecordsRead in flight on the real pooled socket.
          const originalSend = pooledConnection.socket.send.bind(pooledConnection.socket);
          let readTransmitted = false;
          sinon.stub(pooledConnection.socket, 'send').callsFake((req): void => {
            if (req.method === 'dwn.processMessage') {
              readTransmitted = true;
              return;
            }
            originalSend(req);
          });

          const httpSend = sinon.spy(HttpDwnRpcClient.prototype, 'sendDwnRequest');
          const { message: readMessage } = await RecordsRead.create({
            signer : Jws.createSigner(alice),
            filter : { recordId: 'rec-in-flight-close' },
          });

          const readPromise = rpcClient.sendDwnRequest({
            dwnUrl    : testDwnUrl,
            targetDid : alice.did,
            message   : readMessage,
          }).catch((error: unknown) => error);

          while (!readTransmitted) {
            await Bun.sleep(5);
          }

          // Explicit shutdown rejects the pending read without triggering any HTTP call.
          await rpcClient.close();
          const readError = await readPromise;
          await Bun.sleep(20);

          expect(readError).toBeInstanceOf(DwnRpcError);
          expect((readError as DwnRpcError).code).toBe(JsonRpcErrorCodes.TransportError);
          expect(httpSend.callCount).toBe(0);

          // EnboxRpcClient remains reusable after close().
          const afterCloseReply = await rpcClient.sendDwnRequest({
            dwnUrl    : testDwnUrl,
            targetDid : alice.did,
            message   : readMessage,
          });
          expect(afterCloseReply.status.code).toBe(404);
          expect(httpSend.callCount).toBe(1);
        } finally {
          await rpcClient.close();
        }
      });

      it('does not fall back to HTTP when a pooled RecordsRead times out while EnboxRpcClient.close() awaits a delayed subscription close ACK', async () => {
        const rpcClient = new EnboxRpcClient();
        const alice = await TestDataGenerator.generateDidKeyPersona();
        let pooledConnection: { socket: JsonRpcSocket } | undefined;
        let originalSend: JsonRpcSocket['send'] | undefined;
        let pendingCloseReq: Parameters<JsonRpcSocket['send']>[0] | undefined;
        let closePromise: Promise<void> | undefined;

        try {
          const { message: subscribeMessage } = await TestDataGenerator.generateMessagesSubscribe({ author: alice });
          const subscribeReply = await rpcClient.sendDwnRequest({
            dwnUrl       : testDwnUrl,
            targetDid    : alice.did,
            message      : subscribeMessage,
            subscription : { handler: (): void => {} },
          });
          expect(subscribeReply.status.code).toBe(200);

          const wsUrl = new URL(testDwnUrl);
          wsUrl.protocol = wsUrl.protocol === 'http:' ? 'ws:' : 'wss:';
          const key = wsUrl.toString().replace(/\/$/, '');
          pooledConnection = poolOf().get(key) as { socket: JsonRpcSocket };
          expect(pooledConnection).toBeDefined();

          originalSend = pooledConnection.socket.send.bind(pooledConnection.socket);
          let readTransmitted = false;
          sinon.stub(pooledConnection.socket, 'send').callsFake((req): void => {
            if (req.method === 'dwn.processMessage') {
              readTransmitted = true;
              return;
            }
            if (req.method === 'rpc.subscribe.close') {
              // Hold the subscription close ACK until after the 15ms read timeout settles.
              pendingCloseReq = req;
              return;
            }
            originalSend?.(req);
          });

          const httpSend = sinon.spy(HttpDwnRpcClient.prototype, 'sendDwnRequest');
          const { message: readMessage } = await RecordsRead.create({
            signer : Jws.createSigner(alice),
            filter : { recordId: 'rec-timeout-during-close-ack' },
          });

          const readPromise = rpcClient.sendDwnRequest({
            dwnUrl    : testDwnUrl,
            targetDid : alice.did,
            message   : readMessage,
            timeoutMs : 15,
          }).catch((error: unknown) => error);

          while (!readTransmitted) {
            await Bun.sleep(1);
          }

          closePromise = rpcClient.close();
          while (pendingCloseReq === undefined) {
            await Bun.sleep(1);
          }

          // The 15ms timeout fires while close() is still awaiting the delayed subscription close ACK.
          const readError = await readPromise;
          expect(pooledConnection.socket.isClosedByUser).toBe(false);
          expect(readError).toBeInstanceOf(DwnRpcError);
          expect((readError as DwnRpcError).code).toBe(JsonRpcErrorCodes.TransportError);
          expect(httpSend.callCount).toBe(0);

          // Now release the subscription close ACK so close() completes cleanly.
          const toSend = pendingCloseReq;
          pendingCloseReq = undefined;
          originalSend(toSend);
          await closePromise;
          closePromise = undefined;
          expect(pooledConnection.socket.isClosedByUser).toBe(true);
          expect(httpSend.callCount).toBe(0);

          // EnboxRpcClient remains reusable after close() completes.
          const afterCloseReply = await rpcClient.sendDwnRequest({
            dwnUrl    : testDwnUrl,
            targetDid : alice.did,
            message   : readMessage,
          });
          expect(afterCloseReply.status.code).toBe(404);
          expect(httpSend.callCount).toBe(1);
        } finally {
          if (pendingCloseReq !== undefined && pooledConnection?.socket.isConnected) {
            originalSend?.(pendingCloseReq);
          }
          await closePromise;
          await rpcClient.close();
        }
      });

      it('does not fall back to HTTP when EnboxRpcClient.close() starts right after a 200 RecordsRead without inline data is dispatched', async () => {
        const rpcClient = new EnboxRpcClient();
        const alice = await TestDataGenerator.generateDidKeyPersona();

        try {
          const { message: subscribeMessage } = await TestDataGenerator.generateMessagesSubscribe({ author: alice });
          const subscribeReply = await rpcClient.sendDwnRequest({
            dwnUrl       : testDwnUrl,
            targetDid    : alice.did,
            message      : subscribeMessage,
            subscription : { handler: (): void => {} },
          });
          expect(subscribeReply.status.code).toBe(200);

          const wsUrl = new URL(testDwnUrl);
          wsUrl.protocol = wsUrl.protocol === 'http:' ? 'ws:' : 'wss:';
          const key = wsUrl.toString().replace(/\/$/, '');
          const pooledConnection = poolOf().get(key) as { socket: JsonRpcSocket };
          expect(pooledConnection).toBeDefined();

          const originalSend = pooledConnection.socket.send.bind(pooledConnection.socket);
          let capturedWireId: string | undefined;
          sinon.stub(pooledConnection.socket, 'send').callsFake((req): void => {
            if (req.method === 'dwn.processMessage') {
              capturedWireId = String(req.id);
              return;
            }
            originalSend(req);
          });

          const httpSend = sinon.spy(HttpDwnRpcClient.prototype, 'sendDwnRequest');
          const { message: readMessage } = await RecordsRead.create({
            signer : Jws.createSigner(alice),
            filter : { recordId: 'rec-omitted-data-close-race' },
          });

          const readPromise = rpcClient.sendDwnRequest({
            dwnUrl    : testDwnUrl,
            targetDid : alice.did,
            message   : readMessage,
          }).catch((error: unknown) => error);

          while (capturedWireId === undefined) {
            await Bun.sleep(1);
          }

          // Deliver a 200 RecordsRead reply without inline data, then call close() synchronously
          // before the promise continuation runs.
          pooledConnection.socket['socket'].dispatchEvent(new MessageEvent('message', {
            data: JSON.stringify({
              jsonrpc : '2.0',
              id      : capturedWireId,
              result  : {
                reply: {
                  status : { code: 200, detail: 'OK' },
                  entry  : {
                    recordsWrite: {
                      recordId   : 'rec-omitted-data-close-race',
                      descriptor : { interface: 'Records', method: 'Write', dataSize: 64 * 1024 },
                    },
                  },
                },
              },
            }),
          }));
          const closePromise = rpcClient.close();

          const [readError] = await Promise.all([readPromise, closePromise]);
          await Bun.sleep(20);

          expect(readError).toBeInstanceOf(DwnRpcError);
          expect((readError as DwnRpcError).code).toBe(JsonRpcErrorCodes.TransportError);
          expect(httpSend.callCount).toBe(0);

          // EnboxRpcClient remains reusable after close() completes.
          const afterCloseReply = await rpcClient.sendDwnRequest({
            dwnUrl    : testDwnUrl,
            targetDid : alice.did,
            message   : readMessage,
          });
          expect(afterCloseReply.status.code).toBe(404);
          expect(httpSend.callCount).toBe(1);
        } finally {
          await rpcClient.close();
        }
      });

      it('does not retry an HTTP TransportError on RecordsRead or HTTP errors on applyReplicatedMessage', async () => {
        const httpTransportError = new DwnRpcError(JsonRpcErrorCodes.TransportError, 'simulated HTTP transport failure');
        const httpSendStub = sinon.stub(HttpDwnRpcClient.prototype, 'sendDwnRequest').rejects(httpTransportError);
        const httpApplyStub = sinon.stub(HttpDwnRpcClient.prototype, 'applyReplicatedMessage').rejects(
          new DwnRpcError(JsonRpcErrorCodes.InvalidParams, 'RecordsWrite is not supported via ws'),
        );
        const rpcClient = new EnboxRpcClient();

        // 1. Disconnected (no pooled socket): HTTP TransportError makes only 1 HTTP call.
        const disconnectedErr = await rpcClient.sendDwnRequest({
          dwnUrl    : httpEndpoint,
          targetDid : 'did:example:alice',
          message   : recordsReadMessage() as never,
        }).catch((error: unknown) => error);
        expect(disconnectedErr).toBe(httpTransportError);
        expect(httpSendStub.callCount).toBe(1);

        // 2. After WS RecordsRead returned 200 without inline data: HTTP TransportError makes only 1 HTTP call.
        const socketRequest = seedConnectedSocket();
        socketRequest.resolves({
          result: {
            reply: {
              status : { code: 200, detail: 'OK' },
              entry  : { recordsWrite: { recordId: 'rec-large' } },
            },
          },
        });
        const omittedErr = await rpcClient.sendDwnRequest({
          dwnUrl    : httpEndpoint,
          targetDid : 'did:example:alice',
          message   : recordsReadMessage() as never,
        }).catch((error: unknown) => error);
        expect(omittedErr).toBe(httpTransportError);
        expect(socketRequest.callCount).toBe(1);
        expect(httpSendStub.callCount).toBe(2);

        // 3. Disconnected ancestry-only replicated apply whose HTTP call rejects with the legacy WS error makes only 1 HTTP call.
        poolOf().delete(socketKey);
        const applyErr = await rpcClient.applyReplicatedMessage({
          ancestryOnly : true,
          dwnUrl       : httpEndpoint,
          targetDid    : 'did:example:alice',
          message      : replicatedWriteMessage(3) as never,
        }).catch((error: unknown) => error);
        expect(applyErr).toBeInstanceOf(DwnRpcError);
        expect(httpApplyStub.callCount).toBe(1);
      });

      it('does not fall back when includeReplicationSupport is true and 200 reply omits data', async () => {
        const { client: httpStub, sent } = recordingHttpClient();
        const rpcClient = new EnboxRpcClient([httpStub]);
        const socketRequest = seedConnectedSocket();
        socketRequest.resolves({
          result: {
            reply: {
              status  : { code: 200, detail: 'OK' },
              entry   : { recordsWrite: { recordId: 'rec-support' } },
              support : [],
            },
          },
        });

        const reply = await rpcClient.sendDwnRequest({
          dwnUrl    : httpEndpoint,
          targetDid : 'did:example:alice',
          message   : recordsReadMessage({ includeReplicationSupport: true }) as never,
        });

        expect(reply.status.code).toBe(200);
        expect(reply.entry?.recordsWrite?.recordId).toBe('rec-support');
        expect(reply.entry?.data).toBeUndefined();
        expect(socketRequest.calledOnce).toBe(true);
        expect(sent).toHaveLength(0);
      });

      it('does not fall back and ignores stray encodedData on 404 (including tombstones), 401, and 410', async () => {
        const { client: httpStub, sent } = recordingHttpClient();
        const rpcClient = new EnboxRpcClient([httpStub]);
        const socketRequest = seedConnectedSocket();

        socketRequest.onFirstCall().resolves({
          result: {
            reply: {
              status : { code: 404, detail: 'Not Found' },
              entry  : {
                recordsDelete : { descriptor: { interface: 'Records', method: 'Delete' } },
                encodedData   : Encoder.bytesToBase64Url(new Uint8Array([1, 2, 3])),
              },
            },
          },
        });
        socketRequest.onSecondCall().resolves({
          result: {
            reply: {
              status: { code: 404, detail: 'Not Found' },
            },
          },
        });
        socketRequest.onThirdCall().resolves({
          result: {
            reply: {
              status : { code: 401, detail: 'Unauthorized' },
              entry  : {
                recordsWrite : { recordId: 'rec-unauth' },
                encodedData  : Encoder.bytesToBase64Url(new Uint8Array([4, 5, 6])),
              },
            },
          },
        });
        socketRequest.onCall(3).resolves({
          result: {
            reply: {
              status : { code: 410, detail: 'Record data not available' },
              entry  : {
                recordsWrite : { recordId: 'rec-evicted' },
                encodedData  : Encoder.bytesToBase64Url(new Uint8Array([7, 8, 9])),
              },
            },
          },
        });

        const tombstoneReply = await rpcClient.sendDwnRequest({
          dwnUrl    : httpEndpoint,
          targetDid : 'did:example:alice',
          message   : recordsReadMessage() as never,
        });
        expect(tombstoneReply.status.code).toBe(404);
        expect(tombstoneReply.entry?.recordsDelete).toBeDefined();
        expect(tombstoneReply.entry?.data).toBeUndefined();

        const missingReply = await rpcClient.sendDwnRequest({
          dwnUrl    : httpEndpoint,
          targetDid : 'did:example:alice',
          message   : recordsReadMessage() as never,
        });
        expect(missingReply.status.code).toBe(404);

        const unauthReply = await rpcClient.sendDwnRequest({
          dwnUrl    : httpEndpoint,
          targetDid : 'did:example:alice',
          message   : recordsReadMessage() as never,
        });
        expect(unauthReply.status.code).toBe(401);
        expect(unauthReply.entry?.data).toBeUndefined();

        const goneReply = await rpcClient.sendDwnRequest({
          dwnUrl    : httpEndpoint,
          targetDid : 'did:example:alice',
          message   : recordsReadMessage({ filter: { recordId: 'rec-evicted' } }) as never,
        });
        expect(goneReply.status.code).toBe(410);
        expect(goneReply.entry?.recordsWrite?.recordId).toBe('rec-evicted');
        expect(goneReply.entry?.data).toBeUndefined();

        expect(socketRequest.callCount).toBe(4);
        expect(sent).toHaveLength(0);
      });
    });

    it('keeps oversized frames on HTTP despite a connected socket', async () => {
      const { client: httpStub, sent } = recordingHttpClient();
      const rpcClient = new EnboxRpcClient([httpStub]);
      const socketRequest = seedConnectedSocket();

      await rpcClient.sendDwnRequest({
        dwnUrl    : httpEndpoint,
        targetDid : 'did:example:alice',
        message   : {
          descriptor: { interface: 'Messages', method: 'Query', padding: 'x'.repeat(128 * 1024) },
        } as never,
      });

      expect(socketRequest.called).toBe(false);
      expect(sent).toHaveLength(1);
    });

    it('routes an http(s) subscription request to the socket transport', async () => {
      const { client: httpStub, sent } = recordingHttpClient();
      const rpcClient = new EnboxRpcClient([httpStub]);
      const subscribe = sinon.stub().resolves({
        response: {
          result: {
            reply: {
              status       : { code: 200, detail: 'OK' },
              subscription : { id: 'route-sub', close: async (): Promise<void> => {} },
            },
          },
        },
        close: async (): Promise<void> => {},
      });
      poolOf().set(socketKey, {
        socket        : { isConnected: true, subscribe, send: sinon.stub() },
        subscriptions : new Map(),
        url           : `${socketKey}/`,
      });

      const reply = await rpcClient.sendDwnRequest({
        dwnUrl       : httpEndpoint,
        targetDid    : 'did:example:alice',
        message      : { descriptor: { interface: 'Messages', method: 'Subscribe' } } as never,
        subscription : { handler: (): void => {} },
      });

      expect(subscribe.calledOnce).toBe(true);
      expect(sent).toHaveLength(0);
      expect((reply as { status: { code: number } }).status.code).toBe(200);
    });

    it('keeps ordinary and replicated HTTP requests native when a caller supplies a ws override', async () => {
      const { applied, client: httpStub, sent } = recordingHttpClient();
      const wsOverrideSent: unknown[] = [];
      const wsOverride = {
        get transportProtocols(): string[] { return ['ws:', 'wss:']; },
        close          : async (): Promise<void> => {},
        sendDwnRequest : async (request: unknown): Promise<unknown> => {
          wsOverrideSent.push(request);
          return { status: { code: 200, detail: 'OK' } };
        },
        applyReplicatedMessage : async (): Promise<never> => { throw new Error('unused'); },
        getServerInfo          : async (): Promise<never> => { throw new Error('unused'); },
      } as unknown as EnboxRpc;
      const rpcClient = new EnboxRpcClient([httpStub, wsOverride]);
      const socketRequest = seedConnectedSocket();

      await rpcClient.sendDwnRequest({
        dwnUrl    : httpEndpoint,
        targetDid : 'did:example:alice',
        message   : queryMessage() as never,
      });
      await rpcClient.applyReplicatedMessage({
        dwnUrl    : httpEndpoint,
        targetDid : 'did:example:alice',
        message   : replicatedWriteMessage(0) as never,
      });

      expect(socketRequest.called).toBe(false);
      expect(wsOverrideSent).toHaveLength(0);
      expect(sent).toHaveLength(1);
      expect(applied).toHaveLength(1);
    });

    it('keeps ordinary and replicated HTTP requests on a caller-supplied HTTP transport', async () => {
      const customHttp = {
        get transportProtocols(): string[] { return ['http:', 'https:']; },
        close                  : async (): Promise<void> => {},
        sendDwnRequest         : sinon.stub().resolves({ status: { code: 200, detail: 'OK' } }),
        applyReplicatedMessage : sinon.stub().resolves({ kind: 'Applied' }),
        getServerInfo          : async (): Promise<never> => { throw new Error('unused'); },
      } as unknown as EnboxRpc;
      const rpcClient = new EnboxRpcClient([customHttp]);
      const socketRequest = seedConnectedSocket();

      await rpcClient.sendDwnRequest({
        dwnUrl    : httpEndpoint,
        targetDid : 'did:example:alice',
        message   : queryMessage() as never,
      });
      await rpcClient.applyReplicatedMessage({
        dwnUrl    : httpEndpoint,
        targetDid : 'did:example:alice',
        message   : replicatedWriteMessage(0) as never,
      });

      expect(socketRequest.called).toBe(false);
      expect((customHttp.sendDwnRequest as sinon.SinonStub).calledOnce).toBe(true);
      expect((customHttp.applyReplicatedMessage as sinon.SinonStub).calledOnce).toBe(true);
    });

    it('routes an http(s) subscription to a caller-supplied ws override', async () => {
      const { client: httpStub, sent } = recordingHttpClient();
      const wsOverrideSent: Array<{ dwnUrl: string }> = [];
      const wsOverride = {
        get transportProtocols(): string[] { return ['ws:', 'wss:']; },
        close          : async (): Promise<void> => {},
        sendDwnRequest : async (request: { dwnUrl: string }): Promise<unknown> => {
          wsOverrideSent.push(request);
          return { status: { code: 200, detail: 'OK' }, subscription: { id: 'sub' } };
        },
        applyReplicatedMessage : async (): Promise<never> => { throw new Error('unused'); },
        getServerInfo          : async (): Promise<never> => { throw new Error('unused'); },
      } as unknown as EnboxRpc;
      const rpcClient = new EnboxRpcClient([httpStub, wsOverride]);

      await rpcClient.sendDwnRequest({
        dwnUrl       : httpEndpoint,
        targetDid    : 'did:example:alice',
        message      : { descriptor: { interface: 'Messages', method: 'Subscribe' } } as never,
        subscription : { handler: (): void => {} },
      });

      // A subscription needs the socket transport regardless of who owns the
      // converted scheme — the override serves it, HTTP never sees it.
      expect(wsOverrideSent).toHaveLength(1);
      expect(wsOverrideSent[0].dwnUrl.startsWith('ws:')).toBe(true);
      expect(sent).toHaveLength(0);
    });

    it('keeps every RecordsWrite on HTTP, including data-less and inline-data writes', async () => {
      const { client: httpStub, sent } = recordingHttpClient();
      const rpcClient = new EnboxRpcClient([httpStub]);
      const socketRequest = seedConnectedSocket();

      // A metadata-only update: no request data, but dataSize > 0 — the
      // server refuses it over non-HTTP transports.
      await rpcClient.sendDwnRequest({
        dwnUrl    : httpEndpoint,
        targetDid : 'did:example:alice',
        message   : { descriptor: { interface: 'Records', method: 'Write', dataCid: 'bafyfoo', dataSize: 4 } } as never,
      });

      // An inline-data write carries encodedData beside the message.
      await rpcClient.sendDwnRequest({
        dwnUrl    : httpEndpoint,
        targetDid : 'did:example:alice',
        message   : { descriptor: { interface: 'Records', method: 'Write', dataSize: 0 }, encodedData: 'aGk' } as never,
      });

      expect(socketRequest.called).toBe(false);
      expect(sent).toHaveLength(2);
    });

    it('routes RecordsQuery and RecordsRead carrying signal or timeoutMs over the connected socket', async () => {
      const { client: httpStub, sent } = recordingHttpClient();
      const rpcClient = new EnboxRpcClient([httpStub]);
      const socketRequest = seedConnectedSocket();

      const querySignal = AbortSignal.timeout(10_000);
      await rpcClient.sendDwnRequest({
        dwnUrl    : httpEndpoint,
        targetDid : 'did:example:alice',
        message   : { descriptor: { interface: 'Records', method: 'Query', filter: {} } } as never,
        signal    : querySignal,
      });
      await rpcClient.sendDwnRequest({
        dwnUrl    : httpEndpoint,
        targetDid : 'did:example:alice',
        message   : { descriptor: { interface: 'Records', method: 'Query', filter: {} } } as never,
        timeoutMs : 5_000,
      });

      const readSignal = AbortSignal.timeout(8_000);
      socketRequest.onThirdCall().resolves({
        result: {
          reply: {
            status : { code: 200, detail: 'OK' },
            entry  : {
              recordsWrite : { recordId: 'rec-signal' },
              encodedData  : Encoder.bytesToBase64Url(new Uint8Array([7, 8])),
            },
          },
        },
      });
      const readReply = await rpcClient.sendDwnRequest({
        dwnUrl    : httpEndpoint,
        targetDid : 'did:example:alice',
        message   : { descriptor: { interface: 'Records', method: 'Read', filter: { recordId: 'rec-signal' } } } as never,
        signal    : readSignal,
        timeoutMs : 3_000,
      });

      expect(socketRequest.callCount).toBe(3);
      expect(socketRequest.firstCall.args[1]).toEqual({ signal: querySignal, timeoutMs: undefined });
      expect(socketRequest.secondCall.args[1]).toEqual({ signal: undefined, timeoutMs: 5_000 });
      expect(socketRequest.thirdCall.args[1]).toEqual({ signal: readSignal, timeoutMs: 3_000 });
      expect(await DataStream.toBytes(readReply.entry!.data!)).toEqual(new Uint8Array([7, 8]));
      expect(sent).toHaveLength(0);
    });

    it('rejects pre-aborted requests without calling socket or falling back to HTTP', async () => {
      const { client: httpStub, sent } = recordingHttpClient();
      const rpcClient = new EnboxRpcClient([httpStub]);
      const socketRequest = seedConnectedSocket();
      const controller = new AbortController();
      const reason = new Error('aborted before dispatch');
      controller.abort(reason);

      const caught = await rpcClient.sendDwnRequest({
        dwnUrl    : httpEndpoint,
        targetDid : 'did:example:alice',
        message   : queryMessage() as never,
        signal    : controller.signal,
      }).catch((error: unknown) => error);

      expect(caught).toBe(reason);
      expect(socketRequest.called).toBe(false);
      expect(sent).toHaveLength(0);
    });

    it('falls back to HTTP on SocketUnavailableError with per-attempt timeoutMs and does not fall back on mid-flight abort', async () => {
      const { client: httpStub, sent } = recordingHttpClient();
      const rpcClient = new EnboxRpcClient([httpStub]);
      const socketRequest = seedConnectedSocket();
      socketRequest.rejects(new SocketUnavailableError('socket dropped before send'));

      await rpcClient.sendDwnRequest({
        dwnUrl    : httpEndpoint,
        targetDid : 'did:example:alice',
        message   : queryMessage() as never,
        timeoutMs : 2_000,
      });
      expect(sent).toHaveLength(1);
      expect((sent[0] as { timeoutMs?: number }).timeoutMs).toBe(2_000);

      const abortError = new DOMException('The operation was aborted.', 'AbortError');
      socketRequest.rejects(abortError);
      const caught = await rpcClient.sendDwnRequest({
        dwnUrl    : httpEndpoint,
        targetDid : 'did:example:alice',
        message   : queryMessage() as never,
        signal    : new AbortController().signal,
      }).catch((error: unknown) => error);
      expect(caught).toBe(abortError);
      expect(sent).toHaveLength(1);
    });

    it('classifies serializable message instances by their wire representation', async () => {
      const { client: httpStub, sent } = recordingHttpClient();
      const rpcClient = new EnboxRpcClient([httpStub]);
      const socketRequest = seedConnectedSocket();

      const readInstance = {
        toJSON: (): Record<string, unknown> => ({ descriptor: { interface: 'Messages', method: 'Read' } }),
      };
      await rpcClient.sendDwnRequest({
        dwnUrl    : httpEndpoint,
        targetDid : 'did:example:alice',
        message   : readInstance as never,
      });
      expect(socketRequest.called).toBe(false);
      expect(sent).toHaveLength(1);

      const queryInstance = {
        toJSON: (): Record<string, unknown> => queryMessage(),
      };
      await rpcClient.sendDwnRequest({
        dwnUrl    : httpEndpoint,
        targetDid : 'did:example:alice',
        message   : queryInstance as never,
      });

      expect(socketRequest.calledOnce).toBe(true);
      expect(socketRequest.firstCall.args[0].params.message).toEqual(queryMessage());
      expect(sent).toHaveLength(1);
    });

    it('measures the complete request against the socket frame budget', async () => {
      const { client: httpStub, sent } = recordingHttpClient();
      const rpcClient = new EnboxRpcClient([httpStub]);
      const socketRequest = seedConnectedSocket();
      const targetDid = 'did:example:alice';

      const frameSize = (padding: string): number => utf8ByteLength(JSON.stringify(createJsonRpcRequest(
        '00000000-0000-0000-0000-000000000000',
        'dwn.processMessage',
        { target: targetDid, message: { descriptor: { interface: 'Messages', method: 'Query', padding } } },
      )));
      const exactPadding = 'x'.repeat(WS_JSON_RPC_ENVELOPE_BYTES - frameSize(''));
      expect(frameSize(exactPadding)).toBe(WS_JSON_RPC_ENVELOPE_BYTES);

      await rpcClient.sendDwnRequest({
        dwnUrl  : httpEndpoint,
        targetDid,
        message : { descriptor: { interface: 'Messages', method: 'Query', padding: exactPadding } } as never,
      });
      expect(socketRequest.calledOnce).toBe(true);

      await rpcClient.sendDwnRequest({
        dwnUrl  : httpEndpoint,
        targetDid,
        message : { descriptor: { interface: 'Messages', method: 'Query', padding: `${exactPadding}x` } } as never,
      });
      expect(socketRequest.calledOnce).toBe(true);
      expect(sent).toHaveLength(1);
    });

    it('falls back to HTTP only when the socket proves the request was not sent', async () => {
      const { client: httpStub, sent } = recordingHttpClient();
      const rpcClient = new EnboxRpcClient([httpStub]);
      const request = seedConnectedSocket();
      request.rejects(new SocketUnavailableError('socket closed before send'));

      await rpcClient.sendDwnRequest({
        dwnUrl    : httpEndpoint,
        targetDid : 'did:example:alice',
        message   : queryMessage() as never,
      });
      expect(sent).toHaveLength(1);

      const uncertain = new Error('request timed out');
      request.rejects(uncertain);
      const error = await rpcClient.sendDwnRequest({
        dwnUrl    : httpEndpoint,
        targetDid : 'did:example:alice',
        message   : queryMessage() as never,
      }).catch((caught: unknown) => caught);

      expect(error).toBe(uncertain);
      expect(sent).toHaveLength(1);
    });

    it('applies a replayable message over the existing pooled socket', async () => {
      const { applied, client: httpStub } = recordingHttpClient();
      const rpcClient = new EnboxRpcClient([httpStub]);
      const socketRequest = seedConnectedSocket();
      const data = new Blob([new Uint8Array([1, 2, 3])]);

      const result = await rpcClient.applyReplicatedMessage({
        dwnUrl    : httpEndpoint,
        targetDid : 'did:example:alice',
        message   : replicatedWriteMessage(data.size) as never,
        data,
      });

      expect(result).toEqual({ kind: 'Applied' });
      expect(socketRequest.calledOnce).toBe(true);
      expect(socketRequest.firstCall.args[0].method).toBe('dwn.applyReplicatedMessage');
      expect(socketRequest.firstCall.args[0].params.encodedData).toBe('AQID');
      expect(applied).toHaveLength(0);
    });

    it('does not normalize a replication message when no socket is available', async () => {
      const { applied, client: httpStub } = recordingHttpClient();
      const rpcClient = new EnboxRpcClient([httpStub]);
      const toJSON = sinon.stub().returns(replicatedWriteMessage(0));

      await rpcClient.applyReplicatedMessage({
        dwnUrl    : httpEndpoint,
        targetDid : 'did:example:alice',
        message   : { toJSON } as never,
      });

      expect(toJSON.called).toBe(false);
      expect(applied).toHaveLength(1);
    });

    it('keeps a serializable data-bearing apply without data on HTTP', async () => {
      const { applied, client: httpStub } = recordingHttpClient();
      const rpcClient = new EnboxRpcClient([httpStub]);
      const socketRequest = seedConnectedSocket();
      const message = { toJSON: (): Record<string, unknown> => replicatedWriteMessage(3) };

      await rpcClient.applyReplicatedMessage({
        dwnUrl    : httpEndpoint,
        targetDid : 'did:example:alice',
        message   : message as never,
      });

      expect(socketRequest.called).toBe(false);
      expect(applied).toHaveLength(1);
    });

    it('keeps materialization confirmation on HTTP even with a pooled socket', async () => {
      const { applied, client: httpStub } = recordingHttpClient();
      const rpcClient = new EnboxRpcClient([httpStub]);
      const socketRequest = seedConnectedSocket();

      const result = await rpcClient.applyReplicatedMessage({
        dwnUrl                             : httpEndpoint,
        includeMaterializationConfirmation : true,
        targetDid                          : 'did:example:alice',
        message                            : replicatedWriteMessage(3) as never,
      });

      expect(result).toEqual({ kind: 'Applied' });
      expect(socketRequest.called).toBe(false);
      expect(applied).toEqual([expect.objectContaining({ includeMaterializationConfirmation: true })]);
    });

    it('routes an explicit ancestry-only apply over the pooled socket', async () => {
      const { applied, client: httpStub } = recordingHttpClient();
      const rpcClient = new EnboxRpcClient([httpStub]);
      const socketRequest = seedConnectedSocket();

      await rpcClient.applyReplicatedMessage({
        ancestryOnly : true,
        dwnUrl       : httpEndpoint,
        targetDid    : 'did:example:alice',
        message      : replicatedWriteMessage(3) as never,
      });

      expect(socketRequest.calledOnce).toBe(true);
      expect(socketRequest.firstCall.args[0].params.ancestryOnly).toBe(true);
      expect(socketRequest.firstCall.args[0].params.encodedData).toBeUndefined();
      expect(applied).toHaveLength(0);
    });

    it('falls back to HTTP when an older server rejects ancestry-only socket transport', async () => {
      const { applied, client: httpStub } = recordingHttpClient();
      const rpcClient = new EnboxRpcClient([httpStub]);
      const socketRequest = seedConnectedSocket();
      socketRequest.resolves({
        error: {
          code    : JsonRpcErrorCodes.InvalidParams,
          message : 'RecordsWrite is not supported via ws',
        },
      });

      const result = await rpcClient.applyReplicatedMessage({
        ancestryOnly : true,
        dwnUrl       : httpEndpoint,
        targetDid    : 'did:example:alice',
        message      : replicatedWriteMessage(3) as never,
      });

      expect(result).toEqual({ kind: 'Applied' });
      expect(socketRequest.calledOnce).toBe(true);
      expect(applied).toEqual([expect.objectContaining({ ancestryOnly: true })]);
    });

    it('does not fall back after another ancestry-only socket rejection', async () => {
      const { applied, client: httpStub } = recordingHttpClient();
      const rpcClient = new EnboxRpcClient([httpStub]);
      const socketRequest = seedConnectedSocket();
      socketRequest.resolves({
        error: {
          code    : JsonRpcErrorCodes.InvalidParams,
          message : 'ancestryOnly requires a data-less initial RecordsWrite with a payload descriptor',
        },
      });

      await expect(rpcClient.applyReplicatedMessage({
        ancestryOnly : true,
        dwnUrl       : httpEndpoint,
        targetDid    : 'did:example:alice',
        message      : replicatedWriteMessage(3) as never,
      })).rejects.toThrow('ancestryOnly requires a data-less initial RecordsWrite');

      expect(socketRequest.calledOnce).toBe(true);
      expect(applied).toHaveLength(0);
    });

    it('preserves ancestryOnly when no pooled socket is available', async () => {
      const { applied, client: httpStub } = recordingHttpClient();
      const rpcClient = new EnboxRpcClient([httpStub]);

      await rpcClient.applyReplicatedMessage({
        ancestryOnly : true,
        dwnUrl       : httpEndpoint,
        targetDid    : 'did:example:alice',
        message      : replicatedWriteMessage(3) as never,
      });

      expect(applied).toEqual([expect.objectContaining({ ancestryOnly: true })]);
    });

    it('keeps replicated apply on HTTP without a connected socket', async () => {
      const { applied, client: httpStub } = recordingHttpClient();
      const rpcClient = new EnboxRpcClient([httpStub]);

      await rpcClient.applyReplicatedMessage({
        dwnUrl    : httpEndpoint,
        targetDid : 'did:example:alice',
        message   : replicatedWriteMessage(0) as never,
      });
      expect(applied).toHaveLength(1);

      poolOf().set(socketKey, {
        socket        : { isConnected: false, request: sinon.stub() },
        subscriptions : new Map(),
        url           : `${socketKey}/`,
      });
      await rpcClient.applyReplicatedMessage({
        dwnUrl    : httpEndpoint,
        targetDid : 'did:example:alice',
        message   : replicatedWriteMessage(0) as never,
      });
      expect(applied).toHaveLength(2);
    });

    it('keeps one-shot streams and oversized replicated applies on HTTP', async () => {
      const { applied, client: httpStub } = recordingHttpClient();
      const rpcClient = new EnboxRpcClient([httpStub]);
      const socketRequest = seedConnectedSocket();
      const stream = new ReadableStream<Uint8Array>({
        start(controller): void {
          controller.enqueue(new Uint8Array([1, 2, 3]));
          controller.close();
        },
      });

      await rpcClient.applyReplicatedMessage({
        dwnUrl    : httpEndpoint,
        targetDid : 'did:example:alice',
        message   : replicatedWriteMessage(3) as never,
        data      : stream,
      });
      expect(stream.locked).toBe(false);

      const oversized = new Blob([new Uint8Array(WS_JSON_RPC_ENVELOPE_BYTES)]);
      await rpcClient.applyReplicatedMessage({
        dwnUrl    : httpEndpoint,
        targetDid : 'did:example:alice',
        message   : replicatedWriteMessage(oversized.size) as never,
        data      : oversized,
      });

      await rpcClient.applyReplicatedMessage({
        dwnUrl    : httpEndpoint,
        targetDid : 'did:example:alice',
        message   : {
          descriptor : { interface: 'Modules', method: 'Configure' },
          padding    : 'x'.repeat(WS_JSON_RPC_ENVELOPE_BYTES),
        } as never,
      });

      expect(socketRequest.called).toBe(false);
      expect(applied).toHaveLength(3);
    });

    it('routes replicated applies carrying signal or timeoutMs over the connected socket', async () => {
      const { applied, client: httpStub } = recordingHttpClient();
      const rpcClient = new EnboxRpcClient([httpStub]);
      const socketRequest = seedConnectedSocket();

      const signal = AbortSignal.timeout(10_000);
      await rpcClient.applyReplicatedMessage({
        dwnUrl    : httpEndpoint,
        targetDid : 'did:example:alice',
        message   : replicatedWriteMessage(0) as never,
        signal,
      });
      await rpcClient.applyReplicatedMessage({
        dwnUrl    : httpEndpoint,
        targetDid : 'did:example:alice',
        message   : replicatedWriteMessage(0) as never,
        timeoutMs : 5_000,
      });

      expect(socketRequest.callCount).toBe(2);
      expect(socketRequest.firstCall.args[1]).toEqual({ signal, timeoutMs: undefined });
      expect(socketRequest.secondCall.args[1]).toEqual({ signal: undefined, timeoutMs: 5_000 });
      expect(applied).toHaveLength(0);
    });

    it('rejects pre-aborted replicated applies without calling socket or falling back to HTTP', async () => {
      const { applied, client: httpStub } = recordingHttpClient();
      const rpcClient = new EnboxRpcClient([httpStub]);
      const socketRequest = seedConnectedSocket();
      const controller = new AbortController();
      const reason = new Error('aborted replicated apply');
      controller.abort(reason);

      const caught = await rpcClient.applyReplicatedMessage({
        dwnUrl    : httpEndpoint,
        targetDid : 'did:example:alice',
        message   : replicatedWriteMessage(0) as never,
        signal    : controller.signal,
      }).catch((error: unknown) => error);

      expect(caught).toBe(reason);
      expect(socketRequest.called).toBe(false);
      expect(applied).toHaveLength(0);
    });

    it('does not fall back replicated apply after uncertain socket delivery', async () => {
      const { applied, client: httpStub } = recordingHttpClient();
      const rpcClient = new EnboxRpcClient([httpStub]);
      const request = seedConnectedSocket();
      request.rejects(new SocketUnavailableError('socket closed before send'));

      const params = {
        dwnUrl    : httpEndpoint,
        targetDid : 'did:example:alice',
        message   : replicatedWriteMessage(0) as never,
      };
      await rpcClient.applyReplicatedMessage(params);
      expect(applied).toHaveLength(1);

      const uncertain = new Error('request timed out');
      request.rejects(uncertain);
      const error = await rpcClient.applyReplicatedMessage(params).catch((caught: unknown) => caught);
      expect(error).toBe(uncertain);
      expect(applied).toHaveLength(1);
    });

    it('does not fall back replicated apply to HTTP when EnboxRpcClient.close() starts before fallback dispatch', async () => {
      const { applied, client: httpStub } = recordingHttpClient();
      const rpcClient = new EnboxRpcClient([httpStub]);
      let rejectSocketRequest!: (error: unknown) => void;
      const socketRequest = seedConnectedSocket();
      socketRequest.callsFake((): Promise<unknown> => new Promise((_resolve, reject) => {
        rejectSocketRequest = reject;
      }));

      const params = {
        dwnUrl    : httpEndpoint,
        targetDid : 'did:example:alice',
        message   : replicatedWriteMessage(0) as never,
      };
      const applyPromise = rpcClient.applyReplicatedMessage(params).catch((caught: unknown) => caught);

      const closePromise = rpcClient.close();
      rejectSocketRequest(new SocketUnavailableError('socket closed before send'));

      const [applyError] = await Promise.all([applyPromise, closePromise]);
      expect(applyError).toBeInstanceOf(DwnRpcError);
      expect((applyError as DwnRpcError).code).toBe(JsonRpcErrorCodes.TransportError);
      expect(applied).toHaveLength(0);

      // EnboxRpcClient remains reusable after close().
      const afterCloseResult = await rpcClient.applyReplicatedMessage(params);
      expect(afterCloseResult).toEqual({ kind: 'Applied' });
      expect(applied).toHaveLength(1);
    });

    it('preserves replicated-apply rate limits over the socket', async () => {
      const { applied, client: httpStub } = recordingHttpClient();
      const rpcClient = new EnboxRpcClient([httpStub]);
      const request = seedConnectedSocket();
      request.resolves({
        error: { code: JsonRpcErrorCodes.TooManyRequests, message: 'slow down', data: { retryAfterSec: 7 } },
      });

      const error = await rpcClient.applyReplicatedMessage({
        dwnUrl    : httpEndpoint,
        targetDid : 'did:example:alice',
        message   : replicatedWriteMessage(0) as never,
      }).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(RateLimitError);
      expect((error as RateLimitError).retryAfterSec).toBe(7);
      expect(applied).toHaveLength(0);
    });

    it('routes a request with an explicit ws URL to the socket transport', async () => {
      const { client: httpStub, sent } = recordingHttpClient();
      const wsSent: unknown[] = [];
      const wsOverride = {
        get transportProtocols(): string[] { return ['ws:', 'wss:']; },
        close          : async (): Promise<void> => {},
        sendDwnRequest : async (request: unknown): Promise<unknown> => {
          wsSent.push(request);
          return { status: { code: 200, detail: 'OK' } };
        },
        applyReplicatedMessage : async (): Promise<never> => { throw new Error('unused'); },
        getServerInfo          : async (): Promise<never> => { throw new Error('unused'); },
      } as unknown as EnboxRpc;
      const rpcClient = new EnboxRpcClient([httpStub, wsOverride]);

      const reply = await rpcClient.sendDwnRequest({
        dwnUrl    : 'ws://socket-route.example:3000/',
        targetDid : 'did:example:alice',
        message   : queryMessage() as never,
      });

      expect(wsSent).toHaveLength(1);
      expect(sent).toHaveLength(0);
      expect(reply.status.code).toBe(200);
    });

    it('does not fall back to HTTP when an explicit ws request fails', async () => {
      const { client: httpStub, sent } = recordingHttpClient();
      const expectedError = new Error('socket failed');
      const wsOverride = {
        get transportProtocols(): string[] { return ['ws:', 'wss:']; },
        close                  : async (): Promise<void> => {},
        sendDwnRequest         : async (): Promise<never> => { throw expectedError; },
        applyReplicatedMessage : async (): Promise<never> => { throw new Error('unused'); },
        getServerInfo          : async (): Promise<never> => { throw new Error('unused'); },
      } as unknown as EnboxRpc;
      const rpcClient = new EnboxRpcClient([httpStub, wsOverride]);

      const error = await rpcClient.sendDwnRequest({
        dwnUrl    : 'ws://socket-route.example:3000/',
        targetDid : 'did:example:alice',
        message   : queryMessage() as never,
      }).catch((caught: unknown) => caught);

      expect(error).toBe(expectedError);
      expect(sent).toHaveLength(0);
    });

    it('uses one pooled socket for live, control, and replayable replication traffic', async () => {
      const rpcClient = new EnboxRpcClient();
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const socketSend = sinon.spy(WebSocketDwnRpcClient.prototype, 'sendDwnRequest');
      const socketRequest = sinon.spy(JsonRpcSocket.prototype, 'request');

      try {
        // 1. A subscription over the http URL establishes the pooled socket.
        const { message: subscribeMessage } = await TestDataGenerator.generateMessagesSubscribe({ author: alice });
        const subscribeReply = await rpcClient.sendDwnRequest({
          dwnUrl       : testDwnUrl,
          targetDid    : alice.did,
          message      : subscribeMessage,
          subscription : { handler: (): void => {} },
        });
        expect(subscribeReply.status.code).toBe(200);
        expect(socketSend.callCount).toBe(1);
        socketRequest.resetHistory();

        // 2. Bounded control traffic reuses the connected pooled socket.
        const moduleDefinition = {
          module    : 'http://socket-routing-test.example/module',
          published : true,
          types     : { note: { dataFormats: ['application/octet-stream'] } },
          structure : { note: {} },
        };
        const { message: configureMessage } = await TestDataGenerator.generateModulesConfigure({
          author: alice,
          moduleDefinition,
        });
        const configureReply = await rpcClient.sendDwnRequest({
          dwnUrl    : testDwnUrl,
          targetDid : alice.did,
          message   : configureMessage,
        });
        expect(configureReply.status.code).toBe(202);
        expect(socketSend.callCount).toBe(1);

        const { message: queryMsg } = await TestDataGenerator.generateMessagesQuery({ author: alice });
        const queryReply = await rpcClient.sendDwnRequest({
          dwnUrl    : testDwnUrl,
          targetDid : alice.did,
          message   : queryMsg,
        });
        expect(queryReply.status.code).toBe(200);
        expect(socketSend.callCount).toBe(1);

        // 3. A RecordsWrite also succeeds over HTTP.
        const dataBytes = new TextEncoder().encode('socket routing integration');
        const recordsWrite = await RecordsWrite.create({
          signer     : Jws.createSigner(alice),
          module     : moduleDefinition.module,
          modulePath : 'note',
          dataFormat : 'application/octet-stream',
          data       : dataBytes,
        });
        const writeReply = await rpcClient.sendDwnRequest({
          dwnUrl    : testDwnUrl,
          targetDid : alice.did,
          message   : recordsWrite,
          data      : new Blob([dataBytes]) as never,
        });
        expect(writeReply.status.code).toBe(202);
        expect(socketSend.callCount).toBe(1);

        // 4. Replication of a replayable record also reuses the socket.
        const replicatedData = new TextEncoder().encode('socket replicated apply');
        const replicatedWrite = await RecordsWrite.create({
          signer     : Jws.createSigner(alice),
          module     : moduleDefinition.module,
          modulePath : 'note',
          dataFormat : 'application/octet-stream',
          data       : replicatedData,
        });
        const applyResult = await rpcClient.applyReplicatedMessage({
          dwnUrl    : testDwnUrl,
          targetDid : alice.did,
          message   : replicatedWrite,
          data      : new Blob([replicatedData]),
        });
        expect(applyResult.kind).toBe('Applied');
        expect(socketRequest.getCalls().map((call) => call.args[0].method)).toEqual([
          'dwn.processMessage',
          'dwn.processMessage',
          'dwn.applyReplicatedMessage',
        ]);

        await subscribeReply.subscription?.close();
      } finally {
        await rpcClient.close();
      }
    });

    it('reads small and 0-byte records over WebSocket and falls back to HTTP for >30 KB records', async () => {
      const rpcClient = new EnboxRpcClient();
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const httpSend = sinon.spy(HttpDwnRpcClient.prototype, 'sendDwnRequest');
      const socketRequest = sinon.spy(JsonRpcSocket.prototype, 'request');

      try {
        // Establish a pooled WebSocket connection via subscription.
        const { message: subscribeMessage } = await TestDataGenerator.generateMessagesSubscribe({ author: alice });
        const subscribeReply = await rpcClient.sendDwnRequest({
          dwnUrl       : testDwnUrl,
          targetDid    : alice.did,
          message      : subscribeMessage,
          subscription : { handler: (): void => {} },
        });
        expect(subscribeReply.status.code).toBe(200);

        const moduleDefinition = {
          module    : 'http://ws-records-read-e2e.example/module',
          published : true,
          types     : { blob: { dataFormats: ['application/octet-stream'] } },
          structure : { blob: {} },
        };
        const { message: configureMessage } = await TestDataGenerator.generateModulesConfigure({
          author: alice,
          moduleDefinition,
        });
        const configureReply = await rpcClient.sendDwnRequest({
          dwnUrl    : testDwnUrl,
          targetDid : alice.did,
          message   : configureMessage,
        });
        expect(configureReply.status.code).toBe(202);

        const smallData = new TextEncoder().encode('inline websocket read payload');
        const emptyData = new Uint8Array(0);
        const largeData = new Uint8Array(DwnConstant.maxDataSizeAllowedToBeEncoded + 1024);
        for (let i = 0; i < largeData.length; i++) {
          largeData[i] = i % 251;
        }

        const writeRecord = async (data: Uint8Array): Promise<string> => {
          const write = await RecordsWrite.create({
            signer     : Jws.createSigner(alice),
            module     : moduleDefinition.module,
            modulePath : 'blob',
            dataFormat : 'application/octet-stream',
            data,
          });
          const reply = await rpcClient.sendDwnRequest({
            dwnUrl    : testDwnUrl,
            targetDid : alice.did,
            message   : write,
            data      : new Blob([data]) as never,
          });
          expect(reply.status.code).toBe(202);
          return write.message.recordId;
        };

        const smallRecordId = await writeRecord(smallData);
        const emptyRecordId = await writeRecord(emptyData);
        const largeRecordId = await writeRecord(largeData);

        httpSend.resetHistory();
        socketRequest.resetHistory();

        // (a) Small (<= 30 KB) RecordsRead resolves inline over WebSocket without HTTP fallback.
        const smallRead = await RecordsRead.create({
          signer : Jws.createSigner(alice),
          filter : { recordId: smallRecordId },
        });
        const smallReply = await rpcClient.sendDwnRequest({
          dwnUrl    : testDwnUrl,
          targetDid : alice.did,
          message   : smallRead.message,
        });
        expect(smallReply.status.code).toBe(200);
        expect(smallReply.entry?.data).toBeInstanceOf(ReadableStream);
        expect(smallReply.entry?.encodedData).toBeUndefined();
        expect(await DataStream.toBytes(smallReply.entry!.data!)).toEqual(smallData);
        expect(socketRequest.callCount).toBe(1);
        expect(httpSend.callCount).toBe(0);

        // (a) 0-byte RecordsRead also resolves inline over WebSocket without HTTP fallback.
        const emptyRead = await RecordsRead.create({
          signer : Jws.createSigner(alice),
          filter : { recordId: emptyRecordId },
        });
        const emptyReply = await rpcClient.sendDwnRequest({
          dwnUrl    : testDwnUrl,
          targetDid : alice.did,
          message   : emptyRead.message,
        });
        expect(emptyReply.status.code).toBe(200);
        expect(emptyReply.entry?.data).toBeInstanceOf(ReadableStream);
        expect(emptyReply.entry?.encodedData).toBeUndefined();
        expect(await DataStream.toBytes(emptyReply.entry!.data!)).toEqual(emptyData);
        expect(socketRequest.callCount).toBe(2);
        expect(httpSend.callCount).toBe(0);

        // (b) > 30 KB RecordsRead transparently falls back to HTTP and streams the full payload.
        const largeRead = await RecordsRead.create({
          signer : Jws.createSigner(alice),
          filter : { recordId: largeRecordId },
        });
        const largeReply = await rpcClient.sendDwnRequest({
          dwnUrl    : testDwnUrl,
          targetDid : alice.did,
          message   : largeRead.message,
        });
        expect(largeReply.status.code).toBe(200);
        expect(largeReply.entry?.data).toBeInstanceOf(ReadableStream);
        expect(await DataStream.toBytes(largeReply.entry!.data!)).toEqual(largeData);
        expect(socketRequest.callCount).toBe(3);
        expect(httpSend.callCount).toBe(1);

        await subscribeReply.subscription?.close();
      } finally {
        await rpcClient.close();
      }
    });
  });


  describe('HttpDwnRpcClient', () => {
    let client: HttpDwnRpcClient;

    beforeEach(async () => {
      sinon.restore();
      client = new HttpDwnRpcClient();
    });

    afterAll(() => {
      sinon.restore();
    });

    it('should retrieve subsequent result from cache', async () => {
      // we spy on fetch to see how many times it is called
      const fetchSpy = sinon.spy(globalThis, 'fetch');

      // fetch info first, currently not in cache should call fetch
      const serverInfo = await client.getServerInfo(testDwnUrl);
      expect(fetchSpy.callCount).toBe(1);

      // confirm it exists in cache
      const cachedResult = await client['serverInfoCache'].get(testDwnUrl);
      expect(cachedResult).toBe(serverInfo);

      // make another call and confirm that fetch ahs not been called again
      const serverInfo2 = await client.getServerInfo(testDwnUrl);
      expect(fetchSpy.callCount).toBe(1); // should still equal only 1
      expect(cachedResult).toBe(serverInfo2);

      // delete the cache entry to force a fetch call
      await client['serverInfoCache'].delete(testDwnUrl);
      const noResult = await client['serverInfoCache'].get(testDwnUrl);
      expect(noResult).toBeUndefined();

      // make a third call and confirm that a new fetch request was made and data is in the cache
      const serverInfo3 = await client.getServerInfo(testDwnUrl);
      expect(fetchSpy.callCount).toBe(2); // another fetch call was made
      const cachedResult2 = await client['serverInfoCache'].get(testDwnUrl);
      expect(cachedResult2).toBe(serverInfo3);
    });

    it('should accept an override server info cache', async () => {
      const serverInfoCacheStub = sinon.createStubInstance(DwnServerInfoCacheMemory);
      const client = new HttpDwnRpcClient(serverInfoCacheStub);
      await client.getServerInfo(testDwnUrl);

      expect(serverInfoCacheStub.get.callCount).toBe(1);
    });
  });

  describe('EnboxRpcClient', () => {
    let alice: Persona;

    beforeEach(async () => {
      sinon.restore();

      alice = await TestDataGenerator.generateDidKeyPersona();
    });

    afterAll(() => {
      sinon.restore();
    });

    it('returns available transports', async () => {
      const httpOnlyClient = new EnboxRpcClient();

      expect(httpOnlyClient.transportProtocols).toEqual(expect.arrayContaining([
        'http:',
        'https:',
        'ws:',
        'wss:'
      ]));
    });

    describe('endpoint bearer tokens', () => {
      it('should attach and clear a dynamically registered token only for the normalized endpoint', async () => {
        const client = new EnboxRpcClient();
        const localEndpoint = 'http://127.0.0.1:55500';
        const authorizationHeaders: Array<string | null> = [];
        client.setDwnEndpointBearerToken(`${localEndpoint}/`, 'native-local-node-token');

        sinon.stub(globalThis, 'fetch').callsFake(async (url, init): Promise<Response> => {
          if (new URL(String(url)).pathname.endsWith('/info')) {
            return Response.json({
              maxFileSize              : 100_000_000,
              registrationRequirements : [],
              server                   : '@enbox/dwn-server',
              sdkVersion               : 'test',
              url                      : String(url),
              version                  : 'test',
              webSocketSupport         : true,
            });
          }
          authorizationHeaders.push(new Headers(init?.headers).get('authorization'));
          return new Response(JSON.stringify({
            id      : 'test',
            jsonrpc : '2.0',
            result  : { reply: { status: { code: 202, detail: 'Accepted' } } },
          }));
        });

        await client.sendDwnRequest({
          dwnUrl    : `${localEndpoint}?transport=http`,
          message   : { descriptor: {} } as any,
          targetDid : 'did:dht:alice',
        });
        await client.sendDwnRequest({
          dwnUrl    : 'http://127.0.0.1:55501',
          message   : { descriptor: {} } as any,
          targetDid : 'did:dht:alice',
        });
        client.clearDwnEndpointBearerToken(`ws://127.0.0.1:55500/?ignored=true`);
        await client.sendDwnRequest({
          dwnUrl    : localEndpoint,
          message   : { descriptor: {} } as any,
          targetDid : 'did:dht:alice',
        });

        expect(authorizationHeaders).toEqual(['Bearer native-local-node-token', null, null]);
      });

      it('should normalize WebSocket schemes without retaining credentials in the URL', () => {
        const normalized = normalizeHttpEndpoint(
          'ws://native-user:native-password@127.0.0.1:55500/?localNodeToken=must-not-leak#fragment',
          { normalizeWebSocketScheme: true },
        );

        expect(normalized).toBe('http://127.0.0.1:55500');
        expect(normalized).not.toContain('native-user');
        expect(normalized).not.toContain('native-password');
        expect(normalized).not.toContain('must-not-leak');
      });

      it('should reject an empty endpoint bearer token', () => {
        const client = new EnboxRpcClient();

        expect(() => client.setDwnEndpointBearerToken('http://127.0.0.1:55500', '')).toThrow(
          'EnboxRpcClient: Endpoint bearer token must not be empty.',
        );
      });
    });

    describe('sendDwnRequest', () => {
      it('should send to the client depending on transport', async () => {
        const stubHttpClient = sinon.createStubInstance(HttpDwnRpcClient);
        const httpOnlyClient = new EnboxRpcClient([ stubHttpClient ]);
        const { message } = await TestDataGenerator.generateRecordsQuery({
          author : alice,
          filter : {
            schema: 'foo/bar'
          }
        });

        // request with http
        await httpOnlyClient.sendDwnRequest({
          dwnUrl    : 'http://127.0.0.1',
          targetDid : alice.did,
          message,
        });

        // confirm http transport was called
        expect(stubHttpClient.sendDwnRequest.callCount).toBe(1);
      });

      it('should throw if transport client is not found', async () => {
        const client = new EnboxRpcClient();
        const { message } = await TestDataGenerator.generateRecordsQuery({
          author : alice,
          filter : {
            schema: 'foo/bar'
          }
        });

        try {
          // request with foo transport
          await client.sendDwnRequest({
            dwnUrl    : 'foo://127.0.0.1',
            targetDid : alice.did,
            message,
          });
          throw new Error('Expected error to be thrown');
        } catch (error: any) {
          expect(error.message).toBe('no foo: transport client available');
        }
      });

      it('should throw for a completely invalid URL in sendDwnRequest', async () => {
        const client = new EnboxRpcClient();
        const { message } = await TestDataGenerator.generateRecordsQuery({
          author : alice,
          filter : { schema: 'foo/bar' }
        });

        try {
          await client.sendDwnRequest({
            dwnUrl    : 'not a valid url',
            targetDid : alice.did,
            message,
          });
          throw new Error('Expected error to be thrown');
        } catch (error: any) {
          expect(error).toBeInstanceOf(TypeError);
        }
      });
    });

    describe('applyReplicatedMessage', () => {
      it('should send to the client depending on transport', async () => {
        const stubHttpClient = sinon.createStubInstance(HttpDwnRpcClient);
        stubHttpClient.applyReplicatedMessage.resolves({ kind: 'Applied' });
        const httpOnlyClient = new EnboxRpcClient([ stubHttpClient ]);
        const { message } = await TestDataGenerator.generateRecordsWrite({ author: alice });

        const result = await httpOnlyClient.applyReplicatedMessage({
          dwnUrl    : 'http://127.0.0.1',
          targetDid : alice.did,
          message,
        });

        expect(result).toEqual({ kind: 'Applied' });
        expect(stubHttpClient.applyReplicatedMessage.callCount).toBe(1);
      });

      it('should throw if transport client is not found', async () => {
        const client = new EnboxRpcClient();
        const { message } = await TestDataGenerator.generateRecordsWrite({ author: alice });

        try {
          await client.applyReplicatedMessage({
            dwnUrl    : 'foo://127.0.0.1',
            targetDid : alice.did,
            message,
          });
          throw new Error('Expected error to be thrown');
        } catch (error: any) {
          expect(error.message).toBe('no foo: transport client available');
        }
      });
    });

    describe('custom client overrides', () => {
      it('should allow custom client to override default module transport', async () => {
        const customResponse = {
          status  : { code: 200, detail: 'OK' },
          entries : [{ mock: true }],
        };

        // Create a custom client that handles http: and returns a custom response
        const customClient: EnboxRpc = {
          get transportProtocols(): string[] { return ['http:', 'https:']; },
          applyReplicatedMessage : sinon.stub().resolves({ kind: 'Applied' }),
          close                  : sinon.stub().resolves(),
          sendDwnRequest         : sinon.stub().resolves(customResponse),
          getServerInfo          : sinon.stub().resolves({ maxFileSize: 999 } as any),
        };

        // Custom clients override the defaults since they're appended after defaults
        const rpcClient = new EnboxRpcClient([customClient as any]);

        const { message } = await TestDataGenerator.generateRecordsQuery({
          author : alice,
          filter : { schema: 'foo/bar' }
        });

        const response = await rpcClient.sendDwnRequest({
          dwnUrl    : 'http://127.0.0.1',
          targetDid : alice.did,
          message,
        });

        expect(response).toEqual(customResponse);
        expect((customClient.sendDwnRequest as sinon.SinonStub).callCount).toBe(1);
      });

      it('should preserve custom transports for endpoints without a registered token', async () => {
        const localEndpoint = 'http://127.0.0.1:55500';
        const fallbackRequests: string[] = [];
        const customClient = {
          get transportProtocols(): string[] { return ['http:', 'https:']; },
          applyReplicatedMessage : sinon.stub().resolves({ kind: 'Applied' }),
          close                  : sinon.stub().resolves(),
          getServerInfo          : sinon.stub().resolves({ maxFileSize: 999 }),
          sendDwnRequest         : sinon.stub().callsFake(async (request): Promise<any> => {
            fallbackRequests.push(request.dwnUrl);
            return { status: { code: 200, detail: 'Custom transport' } };
          }),
        } as unknown as EnboxRpc;
        const rpcClient = new EnboxRpcClient([customClient]);
        let localAuthorization: string | null = null;
        rpcClient.setDwnEndpointBearerToken(localEndpoint, 'native-local-node-token');

        sinon.stub(globalThis, 'fetch').callsFake(async (_url, init): Promise<Response> => {
          localAuthorization = new Headers(init?.headers).get('authorization');
          return new Response(JSON.stringify({
            id      : 'test',
            jsonrpc : '2.0',
            result  : { reply: { status: { code: 202, detail: 'Accepted' } } },
          }));
        });

        await rpcClient.sendDwnRequest({
          dwnUrl    : localEndpoint,
          message   : { descriptor: {} } as any,
          targetDid : 'did:dht:alice',
        });
        const customReply = await rpcClient.sendDwnRequest({
          dwnUrl    : 'http://remote.example',
          message   : { descriptor: {} } as any,
          targetDid : 'did:dht:alice',
        });
        rpcClient.clearDwnEndpointBearerToken(localEndpoint);
        const restoredCustomReply = await rpcClient.sendDwnRequest({
          dwnUrl    : localEndpoint,
          message   : { descriptor: {} } as any,
          targetDid : 'did:dht:alice',
        });

        expect(localAuthorization).toBe('Bearer native-local-node-token');
        expect(customReply.status.detail).toBe('Custom transport');
        expect(restoredCustomReply.status.detail).toBe('Custom transport');
        expect(fallbackRequests).toEqual(['http://remote.example', localEndpoint]);
      });

      it('should route both sendDwnRequest and getServerInfo to the built-in client for a paired endpoint while preserving custom fallback for unpaired endpoints', async () => {
        const localEndpoint = 'http://127.0.0.1:55500';
        const remoteEndpoint = 'http://remote.example';
        const fallbackInfoUrls: string[] = [];
        const fallbackMessageUrls: string[] = [];
        const fallbackServerInfo = {
          maxFileSize              : 999,
          registrationRequirements : [],
          server                   : 'custom-fallback',
          sdkVersion               : 'test',
          url                      : remoteEndpoint,
          version                  : 'test',
          webSocketSupport         : false,
        };
        const customClient = {
          get transportProtocols(): string[] { return ['http:', 'https:']; },
          applyReplicatedMessage : sinon.stub().resolves({ kind: 'Applied' }),
          close                  : sinon.stub().resolves(),
          getServerInfo          : sinon.stub().callsFake(async (dwnUrl: string): Promise<any> => {
            fallbackInfoUrls.push(dwnUrl);
            return fallbackServerInfo;
          }),
          sendDwnRequest: sinon.stub().callsFake(async (request): Promise<any> => {
            fallbackMessageUrls.push(request.dwnUrl);
            return { status: { code: 200, detail: 'Custom transport' } };
          }),
        } as unknown as EnboxRpc;
        const rpcClient = new EnboxRpcClient([customClient]);
        rpcClient.setDwnEndpointBearerToken(localEndpoint, 'native-local-node-token');

        const builtInFetchUrls: string[] = [];
        let localAuthorization: string | null = null;
        sinon.stub(globalThis, 'fetch').callsFake(async (url, init): Promise<Response> => {
          const urlString = String(url);
          builtInFetchUrls.push(urlString);
          if (new URL(urlString).pathname.endsWith('/info')) {
            return Response.json({
              localNode                : true,
              maxFileSize              : 100_000_000,
              registrationRequirements : [],
              server                   : '@enbox/dwn-server',
              sdkVersion               : 'test',
              url                      : localEndpoint,
              version                  : 'test',
              webSocketSupport         : true,
            });
          }
          localAuthorization = new Headers(init?.headers).get('authorization');
          return new Response(JSON.stringify({
            id      : 'test',
            jsonrpc : '2.0',
            result  : { reply: { status: { code: 202, detail: 'Accepted' } } },
          }));
        });

        const pairedInfo = await rpcClient.getServerInfo(localEndpoint);
        await rpcClient.sendDwnRequest({
          dwnUrl    : localEndpoint,
          message   : { descriptor: {} } as any,
          targetDid : 'did:dht:alice',
        });

        const unpairedInfo = await rpcClient.getServerInfo(remoteEndpoint);
        const unpairedReply = await rpcClient.sendDwnRequest({
          dwnUrl    : remoteEndpoint,
          message   : { descriptor: {} } as any,
          targetDid : 'did:dht:alice',
        });

        expect(pairedInfo.server).toBe('@enbox/dwn-server');
        expect(localAuthorization).toBe('Bearer native-local-node-token');
        expect(builtInFetchUrls).toEqual([`${localEndpoint}/info`, localEndpoint]);
        expect(unpairedInfo).toBe(fallbackServerInfo);
        expect(unpairedReply.status.detail).toBe('Custom transport');
        expect(fallbackInfoUrls).toEqual([remoteEndpoint]);
        expect(fallbackMessageUrls).toEqual([remoteEndpoint]);
      });
    });

    describe('getServerInfo',() => {
      let client: EnboxRpcClient;

      afterAll(() => {
        sinon.restore();
      });

      beforeEach(async () => {
        sinon.restore();
        client = new EnboxRpcClient();
      });

      it('is able to get server info', async () => {
        const serverInfo = await client.getServerInfo(testDwnUrl);
        expect(serverInfo.registrationRequirements).toBeDefined();
        expect(serverInfo.maxFileSize).toBeDefined();
        expect(serverInfo.webSocketSupport).toBeDefined();
      });

      it('throws for an invalid response', async () => {
        const mockResponse = new Response(JSON.stringify({}), { status: 500 });
        sinon.stub(globalThis, 'fetch').resolves(mockResponse);

        try {
          await client.getServerInfo(testDwnUrl);
          throw new Error('Expected an error to be thrown');
        } catch (error: any) {
          expect(error.message).toContain('HTTP (500)');
        }
      });

      it('should append url with info path accounting for trailing slash', async () => {
        const fetchStub = sinon.stub(globalThis, 'fetch').resolves(new Response(JSON.stringify({
          registrationRequirements : [],
          maxFileSize              : 123,
          webSocketSupport         : false,
        })));

        await client.getServerInfo('http://some-domain.com/dwn'); // without trailing slash
        let fetchUrl = fetchStub.args[0][0];
        expect(fetchUrl).toBe('http://some-domain.com/dwn/info');

        // we reset the fetch stub and initiate a new response
        // this wa the response body stream won't be attempt to be read twice and fail on the 2nd attempt.
        fetchStub.reset();
        fetchStub.resolves(new Response(JSON.stringify({
          registrationRequirements : [],
          maxFileSize              : 123,
          webSocketSupport         : false,
        })));

        await client.getServerInfo('http://some-other-domain.com/dwn/'); // with trailing slash
        fetchUrl = fetchStub.args[0][0];
        expect(fetchUrl).toBe('http://some-other-domain.com/dwn/info');
      });

      it('should throw if transport client is not found', async () => {
        const client = new EnboxRpcClient();

        // request with foo transport
        try {
          await client.getServerInfo('foo://127.0.0.1');
          throw new Error('Expected error to be thrown');
        } catch (error: any) {
          expect(error.message).toBe('no foo: transport client available');
        }
      });

      it('should resolve socket server info through the matching HTTP info endpoint', async () => {
        const serverInfo = {
          maxFileSize              : 123,
          registrationRequirements : [],
          server                   : '@enbox/dwn-server',
          sdkVersion               : '0.0.0-test',
          url                      : 'http://127.0.0.1/dwn',
          version                  : '0.0.0-test',
          webSocketSupport         : true,
        };
        const serverInfoStub = sinon.stub(HttpDwnRpcClient.prototype, 'getServerInfo').resolves(serverInfo);
        const client = new EnboxRpcClient();

        expect(await client.getServerInfo('ws://127.0.0.1/dwn')).toBe(serverInfo);
        expect(await client.getServerInfo('wss://127.0.0.1/dwn')).toBe(serverInfo);

        expect(serverInfoStub.firstCall.args[0]).toBe('http://127.0.0.1/dwn');
        expect(serverInfoStub.secondCall.args[0]).toBe('https://127.0.0.1/dwn');
      });
    });
  });

  describe('HttpDwnRpcClient', () => {
    let alice: Persona;
    let client: HttpDwnRpcClient;

    afterAll(() => {
      sinon.restore();
    });

    beforeEach(async () => {
      sinon.restore();

      client = new HttpDwnRpcClient();
      alice = await TestDataGenerator.generateDidKeyPersona();
    });

    describe('sendDwnRequest', () => {
      it('supports sending dwn requests', async () => {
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
    });

    describe('close', () => {
      it('resolves cleanly as a no-op', async () => {
        await expect(client.close()).resolves.toBeUndefined();
      });
    });
  });

  describe('WebSocketDwnRpcClient', () => {
    let alice: Persona;
    const client = new WebSocketDwnRpcClient();
    // we set the client to a websocket url
    const dwnUrl = new URL(testDwnUrl);
    dwnUrl.protocol = dwnUrl.protocol === 'http:' ? 'ws:' : 'wss:';
    const socketDwnUrl = dwnUrl.toString();

    afterAll(() => {
      sinon.restore();
    });

    beforeEach(async () => {
      sinon.restore();

      alice = await TestDataGenerator.generateDidKeyPersona();
    });

    describe('sendDwnRequest', () => {
      it('supports sending dwn requests', async () => {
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
    });

    describe('getServerInfo', () => {
      it('resolves server info through the matching HTTP info endpoint', async () => {
        const serverInfo = {
          maxFileSize              : 123,
          registrationRequirements : [],
          server                   : '@enbox/dwn-server',
          sdkVersion               : '0.0.0-test',
          url                      : testDwnUrl,
          version                  : '0.0.0-test',
          webSocketSupport         : true,
        };
        const serverInfoStub = sinon.stub(HttpDwnRpcClient.prototype, 'getServerInfo').resolves(serverInfo);

        expect(await client.getServerInfo(socketDwnUrl)).toBe(serverInfo);
        expect(serverInfoStub.calledOnce).toBe(true);
        expect(serverInfoStub.firstCall.args[0]).toBe(normalizeHttpEndpoint(testDwnUrl));
      });

      it('preserves explicit routing query params while stripping private tokens and trailing slashes', async () => {
        const serverInfo = {
          maxFileSize              : 123,
          registrationRequirements : [],
          server                   : '@enbox/dwn-server',
          sdkVersion               : '0.0.0-test',
          url                      : 'https://example.com/tenant',
          version                  : '0.0.0-test',
          webSocketSupport         : true,
        };
        const serverInfoStub = sinon.stub(HttpDwnRpcClient.prototype, 'getServerInfo').resolves(serverInfo);

        expect(await client.getServerInfo('wss://example.com/tenant?profile=a&token=secret')).toBe(serverInfo);
        expect(await client.getServerInfo('wss://user:pass@example.com/tenant/?profile=a&localNodeToken=secret#frag')).toBe(serverInfo);

        expect(serverInfoStub.firstCall.args[0]).toBe('https://example.com/tenant?profile=a');
        expect(serverInfoStub.secondCall.args[0]).toBe('https://example.com/tenant?profile=a');
      });
    });
  });
});
