import type { Dwn } from '@enbox/dwn-sdk-js';
import type { WritePolicyContext, WritePolicyDecision } from '../src/extension-hooks.js';

import { createConnection } from 'node:net';
import { TestDataGenerator } from '@enbox/dwn-sdk-js';
import { WebSocket } from 'ws';

import { config } from '../src/config.js';
import { DwnServer } from '../src/dwn-server.js';
import { getTestDwn } from './test-dwn.js';
import { afterEach, describe, expect, it } from 'bun:test';
import { createHttpDwnRpcRequestBody, DwnRpcError, HTTP_DWN_RPC_MEDIA_TYPE, HttpDwnRpcClient } from '@enbox/dwn-clients';

async function sendWsJsonRpc(port: number, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise<Record<string, unknown>>((resolve, reject): void => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/`);
    const timer = setTimeout((): void => {
      socket.close();
      reject(new Error('WebSocket RPC timed out'));
    }, 3000);
    socket.on('error', (err): void => {
      clearTimeout(timer);
      reject(err);
    });
    socket.on('open', (): void => {
      socket.send(JSON.stringify(payload));
    });
    socket.on('message', (data): void => {
      clearTimeout(timer);
      socket.close();
      resolve(JSON.parse(data.toString()) as Record<string, unknown>);
    });
  });
}

async function postDwnRpc(
  baseUrl: string,
  params: {
    id: string;
    method: string;
    target: string;
    message: unknown;
    ancestryOnly?: boolean;
    dataStream?: ReadableStream<Uint8Array>;
    extraHeaders?: Record<string, string>;
  },
): Promise<Response> {
  const rpcParams: Record<string, unknown> = { target: params.target, message: params.message };
  if (params.ancestryOnly !== undefined) {
    rpcParams.ancestryOnly = params.ancestryOnly;
  }
  return fetch(`${baseUrl}/`, {
    method  : 'POST',
    headers : { 'content-type': HTTP_DWN_RPC_MEDIA_TYPE, ...params.extraHeaders },
    body    : createHttpDwnRpcRequestBody({
      jsonrpc : '2.0',
      id      : params.id,
      method  : params.method,
      params  : rpcParams,
    }, params.dataStream) as BodyInit,
  });
}

/**
 * Sends ONLY the framed JSON-RPC envelope chunk over HTTP/1.1 chunked transfer
 * encoding and intentionally withholds the record payload and final chunk so we
 * can prove the server responds before any payload bytes arrive.
 */
async function sendFramedEnvelopeWithoutPayload(
  port: number,
  rpcRequest: { jsonrpc: '2.0'; id: string; method: string; params: Record<string, unknown> },
): Promise<{ status: number; body: Record<string, unknown> }> {
  const stalledPayload = new ReadableStream<Uint8Array>({
    start(): void {
      // Intentionally never enqueue bytes or close.
    },
  });
  const framedStream = createHttpDwnRpcRequestBody(rpcRequest, stalledPayload) as ReadableStream<Uint8Array>;
  const reader = framedStream.getReader();
  const { value: envelopeChunk } = await reader.read();
  if (!envelopeChunk) {
    throw new Error('Expected framed envelope chunk');
  }
  await reader.cancel();

  return new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject): void => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const chunks: Buffer[] = [];
    let settled = false;
    const timer = setTimeout((): void => {
      if (!settled) {
        settled = true;
        socket.destroy();
        reject(new Error('Timed out waiting for pre-payload HTTP rejection'));
      }
    }, 3000);

    const tryParseResponse = (): void => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const headerEnd = raw.indexOf('\r\n\r\n');
      if (headerEnd === -1) {
        return;
      }
      const headerBlock = raw.slice(0, headerEnd);
      const rest = raw.slice(headerEnd + 4);
      const statusMatch = /^HTTP\/1\.\d\s+(\d+)/.exec(headerBlock);
      const lengthMatch = /content-length:\s*(\d+)/i.exec(headerBlock);
      if (!statusMatch || !lengthMatch) {
        return;
      }
      const expectedLength = Number(lengthMatch[1]);
      if (Buffer.byteLength(rest, 'utf8') < expectedLength) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve({
        status : Number(statusMatch[1]),
        body   : JSON.parse(rest.slice(0, expectedLength)) as Record<string, unknown>,
      });
    };

    socket.on('connect', (): void => {
      const headers = [
        'POST / HTTP/1.1',
        `Host: 127.0.0.1:${port}`,
        `Content-Type: ${HTTP_DWN_RPC_MEDIA_TYPE}`,
        'Transfer-Encoding: chunked',
        'Connection: close',
        '',
        '',
      ].join('\r\n');
      const chunkHex = envelopeChunk.byteLength.toString(16);
      socket.write(Buffer.concat([
        Buffer.from(`${headers}${chunkHex}\r\n`, 'utf8'),
        Buffer.from(envelopeChunk),
        Buffer.from('\r\n', 'utf8'),
      ]));
    });

    socket.on('data', (chunk: Buffer): void => {
      chunks.push(chunk);
      if (!settled) {
        tryParseResponse();
      }
    });

    socket.on('end', (): void => {
      if (!settled) {
        tryParseResponse();
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error('Socket closed before a complete HTTP response was received'));
        }
      }
    });

    socket.on('error', (err): void => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
  });
}

describe('DwnServer extension hooks', () => {
  const baseConfig = {
    ...config,
    port       : 0,
    adminToken : undefined,
  };

  let activeServer: DwnServer | undefined;

  afterEach(async (): Promise<void> => {
    if (activeServer !== undefined) {
      await activeServer.stop();
      activeServer = undefined;
    }
  });

  async function startServer(
    options: ConstructorParameters<typeof DwnServer>[0] = {},
  ): Promise<{ dwn: Dwn; baseUrl: string; port: number }> {
    const { dwn } = await getTestDwn();
    const server = new DwnServer({
      dwn,
      config: baseConfig,
      ...options,
    });
    await server.start();
    activeServer = server;
    const port = server.httpServer.port!;
    return { dwn, baseUrl: `http://127.0.0.1:${port}`, port };
  }

  async function startServerWithBuiltInAdminAndRegistration(
    options: Omit<NonNullable<ConstructorParameters<typeof DwnServer>[0]>, 'config'>,
  ): Promise<{ baseUrl: string }> {
    const server = new DwnServer({
      config: {
        ...baseConfig,
        adminToken                     : 'admin-secret-token',
        registrationStoreUrl           : 'sqlite://',
        ttlCacheUrl                    : 'sqlite://',
        registrationProofOfWorkEnabled : true,
        registrationProofOfWorkSeed    : undefined,
        termsOfServiceFilePath         : undefined,
      },
      ...options,
    });
    await server.start();
    activeServer = server;
    return { baseUrl: `http://127.0.0.1:${server.httpServer.port}` };
  }

  describe('writePolicyGate', () => {
    it('should reject disallowed RecordsWrite while permitting RecordsQuery', async () => {
      const seenContexts: WritePolicyContext[] = [];
      const { dwn, baseUrl } = await startServer({
        writePolicyGate: (ctx): WritePolicyDecision => {
          seenContexts.push(ctx);
          if (ctx.declaredDataSize > 16) {
            return {
              allowed : false,
              status  : 403,
              code    : 'StorageQuotaExceeded',
              detail  : 'Tenant storage lease exceeded',
            };
          }
          return { allowed: true };
        },
      });

      const alice = await TestDataGenerator.generateDidKeyPersona();
      await TestDataGenerator.installDefaultTestModule(dwn, alice);

      // RecordsQuery bypasses writePolicyGate completely.
      const { message: queryMsg } = await TestDataGenerator.generateRecordsQuery({ author: alice });
      const queryRes = await postDwnRpc(baseUrl, {
        id      : 'query-1',
        method  : 'dwn.processMessage',
        target  : alice.did,
        message : queryMsg,
      });
      expect(queryRes.status).toBe(200);
      expect(seenContexts).toHaveLength(0);

      // Over-quota RecordsWrite (64 bytes > 16) is rejected with HTTP 403 and code.
      const { message: writeMsg, dataStream } = await TestDataGenerator.generateRecordsWrite({
        author : alice,
        data   : TestDataGenerator.randomBytes(64),
      });
      const writeRes = await postDwnRpc(baseUrl, {
        id      : 'write-1',
        method  : 'dwn.processMessage',
        target  : alice.did,
        message : writeMsg,
        dataStream,
      });

      expect(writeRes.status).toBe(403);
      const writeBody = await writeRes.json() as { error?: { message?: string; data?: Record<string, unknown> } };
      expect(writeBody.error?.message).toBe('Tenant storage lease exceeded');
      expect(writeBody.error?.data).toEqual({ code: 'StorageQuotaExceeded' });
      expect(seenContexts).toHaveLength(1);
      expect(seenContexts[0]).toMatchObject({
        tenant           : alice.did,
        declaredDataSize : 64,
        transport        : 'http',
      });
    });

    it('should return HTTP 403 before record payload bytes arrive on a stalled upload', async () => {
      const seenContexts: WritePolicyContext[] = [];
      const { dwn, port } = await startServer({
        writePolicyGate: (ctx): WritePolicyDecision => {
          seenContexts.push(ctx);
          return {
            allowed : false,
            status  : 403,
            code    : 'StorageQuotaExceeded',
            detail  : 'Rejected before body transfer',
          };
        },
      });

      const alice = await TestDataGenerator.generateDidKeyPersona();
      await TestDataGenerator.installDefaultTestModule(dwn, alice);

      const { message: writeMsg } = await TestDataGenerator.generateRecordsWrite({
        author : alice,
        data   : TestDataGenerator.randomBytes(4096),
      });

      // Only the framed envelope is transmitted; the record body never arrives.
      const response = await sendFramedEnvelopeWithoutPayload(port, {
        jsonrpc : '2.0',
        id      : 'stalled-write-1',
        method  : 'dwn.processMessage',
        params  : { target: alice.did, message: writeMsg },
      });

      expect(response.status).toBe(403);
      const error = response.body.error as { message?: string; data?: Record<string, unknown> } | undefined;
      expect(error?.message).toBe('Rejected before body transfer');
      expect(error?.data).toEqual({ code: 'StorageQuotaExceeded' });
      expect(seenContexts).toHaveLength(1);
      expect(seenContexts[0].declaredDataSize).toBe(4096);
    });

    it('should skip writePolicyGate for duplicate applyReplicatedMessage and report declaredDataSize 0 for ancestryOnly writes', async () => {
      let allowWrites = true;
      const seenContexts: WritePolicyContext[] = [];
      const { dwn, baseUrl } = await startServer({
        writePolicyGate: (ctx): WritePolicyDecision => {
          seenContexts.push(ctx);
          if (!allowWrites) {
            return { allowed: false, code: 'TenantMessageQuotaExceeded', detail: 'Lease expired' };
          }
          return { allowed: true };
        },
      });

      const alice = await TestDataGenerator.generateDidKeyPersona();
      await TestDataGenerator.installDefaultTestModule(dwn, alice);

      // Seed one committed record.
      const { message: storedWrite, dataStream: storedStream } = await TestDataGenerator.generateRecordsWrite({
        author : alice,
        data   : TestDataGenerator.randomBytes(64),
      });
      const seedRes = await postDwnRpc(baseUrl, {
        id         : 'seed-1',
        method     : 'dwn.processMessage',
        target     : alice.did,
        message    : storedWrite,
        dataStream : storedStream,
      });
      expect(seedRes.status).toBe(200);
      seenContexts.length = 0;

      // Duplicate applyReplicatedMessage bypasses writePolicyGate even when the gate rejects.
      allowWrites = false;
      const dupRes = await postDwnRpc(baseUrl, {
        id      : 'dup-1',
        method  : 'dwn.applyReplicatedMessage',
        target  : alice.did,
        message : storedWrite,
      });
      expect(dupRes.status).toBe(200);
      const dupBody = await dupRes.json() as { result?: { result?: { kind?: string } } };
      expect(dupBody.result?.result?.kind).toBe('Duplicate');
      expect(seenContexts).toHaveLength(0);

      // New ancestryOnly replicated write reports declaredDataSize: 0 despite a non-zero descriptor.dataSize.
      allowWrites = true;
      const { message: ancestryWrite } = await TestDataGenerator.generateRecordsWrite({
        author : alice,
        data   : TestDataGenerator.randomBytes(128),
      });
      const ancestryRes = await postDwnRpc(baseUrl, {
        id           : 'ancestry-1',
        method       : 'dwn.applyReplicatedMessage',
        target       : alice.did,
        message      : ancestryWrite,
        ancestryOnly : true,
      });
      expect(ancestryRes.status).toBe(200);
      expect(seenContexts).toHaveLength(1);
      expect(seenContexts[0].declaredDataSize).toBe(0);
    });

    it('should enforce writePolicyGate over WebSockets without leaking httpStatus, default status to 403, and fail closed on throw', async () => {
      let gateMode: 'allow' | 'reject-default-status' | 'throw' = 'allow';
      const seenContexts: WritePolicyContext[] = [];
      const { dwn, baseUrl, port } = await startServer({
        httpIdleTimeoutSeconds : 0,
        writePolicyGate        : (ctx): WritePolicyDecision => {
          seenContexts.push(ctx);
          if (gateMode === 'throw') {
            throw new Error('policy store unavailable');
          }
          if (gateMode === 'reject-default-status') {
            return {
              allowed : false,
              code    : 'TenantMessageQuotaExceeded',
              detail  : 'Tenant write lease expired',
            };
          }
          return { allowed: true };
        },
      });

      const alice = await TestDataGenerator.generateDidKeyPersona();
      await TestDataGenerator.installDefaultTestModule(dwn, alice);
      const { message: storedWrite, dataStream: storedStream } = await TestDataGenerator.generateRecordsWrite({
        author : alice,
        data   : TestDataGenerator.randomBytes(32),
      });
      expect((await postDwnRpc(baseUrl, {
        id         : 'seed-ws',
        method     : 'dwn.processMessage',
        target     : alice.did,
        message    : storedWrite,
        dataStream : storedStream,
      })).status).toBe(200);
      seenContexts.length = 0;

      // WebSocket RecordsDelete is gated with transport: 'ws' and clean error.data.
      gateMode = 'reject-default-status';
      const { message: deleteMsg } = await TestDataGenerator.generateRecordsDelete({
        author   : alice,
        recordId : storedWrite.recordId,
      });
      const wsReply = await sendWsJsonRpc(port, {
        jsonrpc : '2.0',
        id      : 'ws-del-1',
        method  : 'dwn.processMessage',
        params  : { target: alice.did, message: deleteMsg },
      }) as { error?: { message?: string; data?: Record<string, unknown> } };
      expect(wsReply.error?.message).toBe('Tenant write lease expired');
      expect(wsReply.error?.data).toEqual({ code: 'TenantMessageQuotaExceeded' });
      expect(seenContexts).toHaveLength(1);
      expect(seenContexts[0].transport).toBe('ws');

      // Omitting status defaults to HTTP 403.
      const { message: newWrite, dataStream: newStream } = await TestDataGenerator.generateRecordsWrite({
        author : alice,
        data   : TestDataGenerator.randomBytes(8),
      });
      const default403Res = await postDwnRpc(baseUrl, {
        id           : 'default-403',
        method       : 'dwn.applyReplicatedMessage',
        target       : alice.did,
        message      : newWrite,
        dataStream   : newStream,
        extraHeaders : { connection: 'close' },
      });
      expect(default403Res.status).toBe(403);
      await default403Res.text();

      // Throwing inside writePolicyGate fails closed with HTTP 500.
      gateMode = 'throw';
      const { message: failWrite, dataStream: failStream } = await TestDataGenerator.generateRecordsWrite({
        author : alice,
        data   : TestDataGenerator.randomBytes(8),
      });
      const failClosedRes = await postDwnRpc(baseUrl, {
        id           : 'fail-closed-1',
        method       : 'dwn.processMessage',
        target       : alice.did,
        message      : failWrite,
        dataStream   : failStream,
        extraHeaders : { connection: 'close' },
      });
      expect(failClosedRes.status).toBe(500);
      await failClosedRes.text();
    });

    it('should propagate write-policy retryability through HttpDwnRpcClient.applyReplicatedMessage()', async () => {
      let policyDecision: WritePolicyDecision = {
        allowed : false,
        status  : 503,
        code    : 'LeaseServiceUnavailable',
        detail  : 'Lease backend temporarily unavailable',
      };
      const { baseUrl } = await startServer({
        writePolicyGate: (): WritePolicyDecision => policyDecision,
      });

      const rpcClient = new HttpDwnRpcClient(undefined, { maxRetries: 0 });
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const { message: repWrite } = await TestDataGenerator.generateRecordsWrite({
        author : alice,
        data   : TestDataGenerator.randomBytes(16),
      });

      const captureRpcError = async (): Promise<DwnRpcError> => {
        try {
          await rpcClient.applyReplicatedMessage({
            dwnUrl       : baseUrl,
            targetDid    : alice.did,
            message      : repWrite,
            ancestryOnly : true,
          });
        } catch (error) {
          expect(error).toBeInstanceOf(DwnRpcError);
          return error as DwnRpcError;
        }
        throw new Error('Expected applyReplicatedMessage to reject');
      };

      // HTTP 503 transient denial -> non-terminal.
      expect((await captureRpcError()).terminal).toBe(false);

      // HTTP 403 with retryable: true (renewable custom lease) -> non-terminal.
      policyDecision = {
        allowed   : false,
        status    : 403,
        code      : 'LeaseExpired',
        detail    : 'Renew tenant storage lease to resume writes',
        retryable : true,
      };
      expect((await captureRpcError()).terminal).toBe(false);

      // HTTP 403 permanent denial -> terminal.
      policyDecision = {
        allowed : false,
        status  : 403,
        code    : 'AccountBanned',
        detail  : 'Tenant permanently suspended',
      };
      expect((await captureRpcError()).terminal).toBe(true);
    });
  });

  describe('HTTP extension hooks', () => {
    it('should augment GET /info via serverInfoAugmenter and guard GET /metrics via metricsAuthHandler', async () => {
      const { baseUrl } = await startServer({
        serverInfoAugmenter: (info): void => {
          info.registrationRequirements = ['blind-token-v1'];
          (info as Record<string, unknown>).blindToken = {
            audience   : 'dwn-east',
            issuerUrls : ['https://mint.enbox.id'],
          };
        },
        metricsAuthHandler: (req): Response | null => {
          if (req.headers.get('authorization') !== 'Bearer metrics-secret') {
            return Response.json({ error: 'Unauthorized' }, { status: 401 });
          }
          return null;
        },
      });

      const infoRes = await fetch(`${baseUrl}/info`);
      expect(infoRes.status).toBe(200);
      const info = await infoRes.json() as Record<string, unknown>;
      expect(info.registrationRequirements).toEqual(['blind-token-v1']);
      expect(info.blindToken).toEqual({
        audience   : 'dwn-east',
        issuerUrls : ['https://mint.enbox.id'],
      });

      expect((await fetch(`${baseUrl}/metrics`)).status).toBe(401);
      expect((await fetch(`${baseUrl}/metrics`, {
        headers: { authorization: 'Bearer metrics-secret' },
      })).status).toBe(200);
    });

    it('should handle custom /registration routes and preserve request body on null fallback to built-in registration', async () => {
      let inspectedScheme: unknown;
      const { baseUrl } = await startServerWithBuiltInAdminAndRegistration({
        registrationHandler: async (req, url): Promise<Response | null> => {
          if (req.method === 'GET' && url.pathname === '/registration/quota') {
            return Response.json({ bytesLimit: 52_428_800, bytesUsed: 0 }, { status: 200 });
          }
          if (req.method === 'POST' && url.pathname === '/registration') {
            const parsed = await req.json() as { scheme?: unknown };
            inspectedScheme = parsed.scheme;
            if (parsed.scheme === 'blind-token-v1') {
              return Response.json({ registered: true, scheme: 'blind-token-v1' }, { status: 200 });
            }
          }
          return null;
        },
      });

      const customRegRes = await fetch(`${baseUrl}/registration`, {
        method  : 'POST',
        headers : { 'content-type': 'application/json' },
        body    : JSON.stringify({ scheme: 'blind-token-v1', registrationData: { did: 'did:example:1' } }),
      });
      expect(customRegRes.status).toBe(200);
      expect(await customRegRes.json()).toEqual({ registered: true, scheme: 'blind-token-v1' });

      const quotaRes = await fetch(`${baseUrl}/registration/quota`);
      expect(quotaRes.status).toBe(200);
      expect(await quotaRes.json()).toEqual({ bytesLimit: 52_428_800, bytesUsed: 0 });

      // Inspecting req.json() and returning null leaves the body readable for built-in POST /registration (400, not 500).
      const fallbackRes = await fetch(`${baseUrl}/registration`, {
        method  : 'POST',
        headers : { 'content-type': 'application/json' },
        body    : JSON.stringify({ scheme: 'pow', registrationData: { did: 'did:example:alice' } }),
      });
      expect(inspectedScheme).toBe('pow');
      expect(fallbackRes.status).toBe(400);

      expect((await fetch(`${baseUrl}/registration/unhandled-subpath`)).status).toBe(404);
    });

    it('should support custom preflight/CORS routes and gate custom /admin/api/* paths behind built-in admin auth', async () => {
      let customAdminCalls = 0;
      const { baseUrl } = await startServerWithBuiltInAdminAndRegistration({
        customRouteHandler: async (req, url): Promise<Response | null> => {
          if (url.pathname === '/admin/api/custom-ping') {
            customAdminCalls += 1;
            if (req.method === 'GET') {
              return Response.json({ pong: true }, { status: 200 });
            }
          }
          if ((req.method === 'PUT' || req.method === 'OPTIONS') && url.pathname === '/custom/cors-check') {
            return new Response(req.method === 'OPTIONS' ? null : JSON.stringify({ ok: true }), {
              status  : req.method === 'OPTIONS' ? 204 : 200,
              headers : {
                ...(req.method === 'OPTIONS' ? {} : { 'content-type': 'application/json' }),
                'access-control-allow-methods': 'GET, POST, PUT, OPTIONS',
              },
            });
          }
          return null;
        },
      });

      // Custom non-admin preflight and PUT preserve custom CORS headers.
      const preflightRes = await fetch(`${baseUrl}/custom/cors-check`, { method: 'OPTIONS' });
      expect(preflightRes.status).toBe(204);
      expect(preflightRes.headers.get('access-control-allow-methods')).toBe('GET, POST, PUT, OPTIONS');

      const putRes = await fetch(`${baseUrl}/custom/cors-check`, { method: 'PUT' });
      expect(putRes.status).toBe(200);
      expect(putRes.headers.get('access-control-allow-methods')).toBe('GET, POST, PUT, OPTIONS');

      expect((await fetch(`${baseUrl}/unknown-route`)).status).toBe(404);

      // Unauthenticated OPTIONS and GET on /admin/api/* must never reach customRouteHandler.
      const adminPreflight = await fetch(`${baseUrl}/admin/api/custom-ping`, { method: 'OPTIONS' });
      expect(adminPreflight.status).toBe(204);
      expect(customAdminCalls).toBe(0);

      const unauthAdmin = await fetch(`${baseUrl}/admin/api/custom-ping`);
      expect(unauthAdmin.status).toBe(401);
      expect(customAdminCalls).toBe(0);

      // Authenticated custom admin path reaches customRouteHandler without wildcard CORS.
      const authAdmin = await fetch(`${baseUrl}/admin/api/custom-ping`, {
        headers: { authorization: 'Bearer admin-secret-token' },
      });
      expect(authAdmin.status).toBe(200);
      expect(authAdmin.headers.get('access-control-allow-origin')).toBeNull();
      expect(await authAdmin.json()).toEqual({ pong: true });
      expect(customAdminCalls).toBe(1);

      expect((await fetch(`${baseUrl}/admin/api/nonexistent`, {
        headers: { authorization: 'Bearer admin-secret-token' },
      })).status).toBe(404);
    });
  });
});
