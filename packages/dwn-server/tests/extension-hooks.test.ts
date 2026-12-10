import type { Dwn } from '@enbox/dwn-sdk-js';
import type { WritePolicyContext, WritePolicyDecision } from '../src/extension-hooks.js';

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

  async function startServer(options: ConstructorParameters<typeof DwnServer>[0]): Promise<{ dwn: Dwn; baseUrl: string }> {
    const { dwn } = await getTestDwn();
    const server = new DwnServer({
      dwn,
      config: baseConfig,
      ...options,
    });
    await server.start();
    activeServer = server;
    return { dwn, baseUrl: `http://127.0.0.1:${server.httpServer.port}` };
  }

  it('should reject disallowed RecordsWrite via writePolicyGate before processing while permitting RecordsQuery', async () => {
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

    // RecordsQuery should bypass writePolicyGate completely and succeed.
    const { message: queryMsg } = await TestDataGenerator.generateRecordsQuery({ author: alice });
    const queryRes = await fetch(`${baseUrl}/`, {
      method  : 'POST',
      headers : { 'content-type': HTTP_DWN_RPC_MEDIA_TYPE },
      body    : createHttpDwnRpcRequestBody({
        jsonrpc : '2.0',
        id      : 'query-1',
        method  : 'dwn.processMessage',
        params  : { target: alice.did, message: queryMsg },
      }) as BodyInit,
    });
    expect(queryRes.status).toBe(200);
    expect(seenContexts).toHaveLength(0);

    // Over-quota RecordsWrite (64 bytes > 16) should be rejected with HTTP 403 and code.
    const payload = TestDataGenerator.randomBytes(64);
    const { message: writeMsg, dataStream } = await TestDataGenerator.generateRecordsWrite({
      author : alice,
      data   : payload,
    });
    const writeRes = await fetch(`${baseUrl}/`, {
      method  : 'POST',
      headers : { 'content-type': HTTP_DWN_RPC_MEDIA_TYPE },
      body    : createHttpDwnRpcRequestBody(
        {
          jsonrpc : '2.0',
          id      : 'write-1',
          method  : 'dwn.processMessage',
          params  : { target: alice.did, message: writeMsg },
        },
        dataStream,
      ) as BodyInit,
    });

    expect(writeRes.status).toBe(403);
    const writeBody = await writeRes.json() as { error?: { message?: string; data?: Record<string, unknown> } };
    expect(writeBody.error?.message).toBe('Tenant storage lease exceeded');
    expect(writeBody.error?.data).toEqual({ code: 'StorageQuotaExceeded' });
    expect(seenContexts).toHaveLength(1);
    expect(seenContexts[0].tenant).toBe(alice.did);
    expect(seenContexts[0].declaredDataSize).toBe(64);
    expect(seenContexts[0].transport).toBe('http');
  });

  it('should enforce writePolicyGate over WebSockets, fail closed on errors, and respect replay state on applyReplicatedMessage', async () => {
    let gateMode: 'allow' | 'reject-default-status' | 'throw' = 'allow';
    const seenContexts: WritePolicyContext[] = [];
    const { dwn, baseUrl } = await startServer({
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
    const port = activeServer!.httpServer.port!;
    const alice = await TestDataGenerator.generateDidKeyPersona();
    await TestDataGenerator.installDefaultTestModule(dwn, alice);

    // 1. Seed one committed record, then switch gate to reject (with default status 403).
    const payload = TestDataGenerator.randomBytes(64);
    const { message: storedWrite, dataStream: storedStream } = await TestDataGenerator.generateRecordsWrite({
      author : alice,
      data   : payload,
    });
    const seedRes = await fetch(`${baseUrl}/`, {
      method  : 'POST',
      headers : { 'content-type': HTTP_DWN_RPC_MEDIA_TYPE },
      body    : createHttpDwnRpcRequestBody({
        jsonrpc : '2.0',
        id      : 'seed-1',
        method  : 'dwn.processMessage',
        params  : { target: alice.did, message: storedWrite },
      }, storedStream) as BodyInit,
    });
    expect(seedRes.status).toBe(200);
    seenContexts.length = 0;

    // 2. Duplicate applyReplicatedMessage must skip writePolicyGate and return Duplicate even when gate rejects.
    gateMode = 'reject-default-status';
    const dupRes = await fetch(`${baseUrl}/`, {
      method  : 'POST',
      headers : { 'content-type': HTTP_DWN_RPC_MEDIA_TYPE },
      body    : createHttpDwnRpcRequestBody({
        jsonrpc : '2.0',
        id      : 'dup-1',
        method  : 'dwn.applyReplicatedMessage',
        params  : { target: alice.did, message: storedWrite },
      }) as BodyInit,
    });
    expect(dupRes.status).toBe(200);
    const dupBody = await dupRes.json() as { result?: { result?: { kind?: string } } };
    expect(dupBody.result?.result?.kind).toBe('Duplicate');
    expect(seenContexts).toHaveLength(0);

    // 3. New ancestryOnly replicated write passes declaredDataSize: 0 (no inbound blob bytes).
    gateMode = 'allow';
    const { message: ancestryWrite } = await TestDataGenerator.generateRecordsWrite({
      author : alice,
      data   : TestDataGenerator.randomBytes(128),
    });
    const ancestryRes = await fetch(`${baseUrl}/`, {
      method  : 'POST',
      headers : { 'content-type': HTTP_DWN_RPC_MEDIA_TYPE },
      body    : createHttpDwnRpcRequestBody({
        jsonrpc : '2.0',
        id      : 'ancestry-1',
        method  : 'dwn.applyReplicatedMessage',
        params  : { target: alice.did, message: ancestryWrite, ancestryOnly: true },
      }) as BodyInit,
    });
    expect(ancestryRes.status).toBe(200);
    expect(seenContexts).toHaveLength(1);
    expect(seenContexts[0].declaredDataSize).toBe(0);

    // 4. WebSocket RecordsDelete is gated with transport: 'ws' and clean error.data (no httpStatus leak).
    gateMode = 'reject-default-status';
    seenContexts.length = 0;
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

    // 5. Default status (403) when omitted & fail-closed (500) when writePolicyGate throws.
    const { message: newWrite, dataStream: newStream } = await TestDataGenerator.generateRecordsWrite({
      author : alice,
      data   : TestDataGenerator.randomBytes(8),
    });
    const default403Res = await fetch(`${baseUrl}/`, {
      method  : 'POST',
      headers : { 'content-type': HTTP_DWN_RPC_MEDIA_TYPE, connection: 'close' },
      body    : createHttpDwnRpcRequestBody({
        jsonrpc : '2.0',
        id      : 'default-403',
        method  : 'dwn.applyReplicatedMessage',
        params  : { target: alice.did, message: newWrite },
      }, newStream) as BodyInit,
    });
    expect(default403Res.status).toBe(403);
    await default403Res.text();

    gateMode = 'throw';
    const { message: failWrite, dataStream: failStream } = await TestDataGenerator.generateRecordsWrite({
      author : alice,
      data   : TestDataGenerator.randomBytes(8),
    });
    const failClosedRes = await fetch(`${baseUrl}/`, {
      method  : 'POST',
      headers : { 'content-type': HTTP_DWN_RPC_MEDIA_TYPE, connection: 'close' },
      body    : createHttpDwnRpcRequestBody({
        jsonrpc : '2.0',
        id      : 'fail-closed-1',
        method  : 'dwn.processMessage',
        params  : { target: alice.did, message: failWrite },
      }, failStream) as BodyInit,
    });
    expect(failClosedRes.status).toBe(500);
    await failClosedRes.text();
  });

  it('should support serverInfoAugmenter, registrationHandler, customRouteHandler, and metricsAuthHandler', async () => {
    const { baseUrl } = await startServer({
      serverInfoAugmenter: (info): void => {
        info.registrationRequirements = ['blind-token-v1'];
        (info as Record<string, unknown>).blindToken = {
          audience   : 'dwn-east',
          issuerUrls : ['https://mint.enbox.id'],
        };
      },
      registrationHandler: async (req, url): Promise<Response | null> => {
        if (req.method === 'POST' && url.pathname === '/registration') {
          return Response.json({ registered: true, scheme: 'blind-token-v1' }, { status: 200 });
        }
        if (req.method === 'GET' && url.pathname === '/registration/quota') {
          return Response.json({ bytesLimit: 52_428_800, bytesUsed: 0 }, { status: 200 });
        }
        return null;
      },
      customRouteHandler: async (req, url): Promise<Response | null> => {
        if (req.method === 'GET' && url.pathname === '/admin/api/custom-ping') {
          return Response.json({ pong: true }, { status: 200 });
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
      metricsAuthHandler: (req): Response | null => {
        if (req.headers.get('authorization') !== 'Bearer metrics-secret') {
          return Response.json({ error: 'Unauthorized' }, { status: 401 });
        }
        return null;
      },
    });

    // 1. serverInfoAugmenter on GET /info
    const infoRes = await fetch(`${baseUrl}/info`);
    expect(infoRes.status).toBe(200);
    const info = await infoRes.json() as Record<string, unknown>;
    expect(info.registrationRequirements).toEqual(['blind-token-v1']);
    expect(info.blindToken).toEqual({
      audience   : 'dwn-east',
      issuerUrls : ['https://mint.enbox.id'],
    });

    // 2. registrationHandler on POST /registration, GET /registration/quota, and null fallthrough
    const regRes = await fetch(`${baseUrl}/registration`, {
      method  : 'POST',
      headers : { 'content-type': 'application/json' },
      body    : JSON.stringify({ registrationData: { did: 'did:example:1' } }),
    });
    expect(regRes.status).toBe(200);
    expect(await regRes.json()).toEqual({ registered: true, scheme: 'blind-token-v1' });

    const quotaRes = await fetch(`${baseUrl}/registration/quota`);
    expect(quotaRes.status).toBe(200);
    expect(await quotaRes.json()).toEqual({ bytesLimit: 52_428_800, bytesUsed: 0 });

    const fallthroughRes = await fetch(`${baseUrl}/registration/unhandled-subpath`);
    expect(fallthroughRes.status).toBe(404);

    // 3. customRouteHandler on /admin/api/* (no wildcard CORS) and non-admin custom CORS preservation
    const customRes = await fetch(`${baseUrl}/admin/api/custom-ping`);
    expect(customRes.status).toBe(200);
    expect(customRes.headers.get('access-control-allow-origin')).toBeNull();
    expect(await customRes.json()).toEqual({ pong: true });

    const preflightRes = await fetch(`${baseUrl}/custom/cors-check`, { method: 'OPTIONS' });
    expect(preflightRes.status).toBe(204);
    expect(preflightRes.headers.get('access-control-allow-methods')).toBe('GET, POST, PUT, OPTIONS');

    const corsRes = await fetch(`${baseUrl}/custom/cors-check`, { method: 'PUT' });
    expect(corsRes.status).toBe(200);
    expect(corsRes.headers.get('access-control-allow-methods')).toBe('GET, POST, PUT, OPTIONS');

    const notFoundRes = await fetch(`${baseUrl}/unknown-route`);
    expect(notFoundRes.status).toBe(404);

    // 4. metricsAuthHandler gates GET /metrics even without config.adminToken
    const unauthMetrics = await fetch(`${baseUrl}/metrics`);
    expect(unauthMetrics.status).toBe(401);

    const authMetrics = await fetch(`${baseUrl}/metrics`, {
      headers: { authorization: 'Bearer metrics-secret' },
    });
    expect(authMetrics.status).toBe(200);
  });

  it('should encode transient/retryable write-policy denials as non-terminal for sync, preserve registration body on null fallback, and route authenticated custom admin paths', async () => {
    let policyDecision: WritePolicyDecision = {
      allowed : false,
      status  : 503,
      code    : 'LeaseServiceUnavailable',
      detail  : 'Lease backend temporarily unavailable',
    };
    let customAdminCalls = 0;
    let inspectedScheme: unknown;

    // Start a server WITH built-in RegistrationManager and AdminApi enabled to test fallbacks.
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
      writePolicyGate     : (): WritePolicyDecision => policyDecision,
      registrationHandler : async (req, url): Promise<Response | null> => {
        if (req.method === 'POST' && url.pathname === '/registration') {
          const parsed = await req.json() as { scheme?: unknown };
          inspectedScheme = parsed.scheme;
          // Return null after inspecting body so built-in registration handles it.
          return null;
        }
        return null;
      },
      customRouteHandler: async (req, url): Promise<Response | null> => {
        if (url.pathname === '/admin/api/custom-ping') {
          customAdminCalls += 1;
          if (req.method === 'GET') {
            return Response.json({ pong: true }, { status: 200 });
          }
        }
        return null;
      },
    });
    await server.start();
    activeServer = server;
    const baseUrl = `http://127.0.0.1:${server.httpServer.port}`;

    // 1. Inspecting req.json() in registrationHandler and returning null must leave the body
    // readable for built-in POST /registration (returning 400 validation error, NOT 500).
    const regFallbackRes = await fetch(`${baseUrl}/registration`, {
      method  : 'POST',
      headers : { 'content-type': 'application/json' },
      body    : JSON.stringify({ scheme: 'pow', registrationData: { did: 'did:example:alice' } }),
    });
    expect(inspectedScheme).toBe('pow');
    expect(regFallbackRes.status).toBe(400);

    // 2. With built-in AdminApi enabled, unauthenticated GET AND OPTIONS /admin/api/* must
    // never invoke customRouteHandler (GET -> 401, OPTIONS -> 204), while authenticated
    // requests reach customRouteHandler.
    const adminPreflight = await fetch(`${baseUrl}/admin/api/custom-ping`, { method: 'OPTIONS' });
    expect(adminPreflight.status).toBe(204);
    expect(customAdminCalls).toBe(0);

    const unauthCustomAdmin = await fetch(`${baseUrl}/admin/api/custom-ping`);
    expect(unauthCustomAdmin.status).toBe(401);
    expect(customAdminCalls).toBe(0);

    const authCustomAdmin = await fetch(`${baseUrl}/admin/api/custom-ping`, {
      headers: { authorization: 'Bearer admin-secret-token' },
    });
    expect(authCustomAdmin.status).toBe(200);
    expect(await authCustomAdmin.json()).toEqual({ pong: true });
    expect(customAdminCalls).toBe(1);

    const authUnknownAdmin = await fetch(`${baseUrl}/admin/api/nonexistent`, {
      headers: { authorization: 'Bearer admin-secret-token' },
    });
    expect(authUnknownAdmin.status).toBe(404);

    // 3. HttpDwnRpcClient.applyReplicatedMessage() must see terminal === false for 503 and
    // retryable: true 403 denials, and terminal === true for permanent 403 denials.
    const rpcClient = new HttpDwnRpcClient(undefined, { maxRetries: 0 });
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const { message: repWrite } = await TestDataGenerator.generateRecordsWrite({
      author : alice,
      data   : TestDataGenerator.randomBytes(16),
    });

    // 3a. HTTP 503 transient denial -> non-terminal.
    let err503: unknown;
    try {
      await rpcClient.applyReplicatedMessage({
        dwnUrl       : baseUrl,
        targetDid    : alice.did,
        message      : repWrite,
        ancestryOnly : true,
      });
    } catch (error) {
      err503 = error;
    }
    expect(err503).toBeInstanceOf(DwnRpcError);
    expect((err503 as DwnRpcError).terminal).toBe(false);

    // 3b. HTTP 403 with retryable: true (renewable custom lease) -> non-terminal.
    policyDecision = {
      allowed   : false,
      status    : 403,
      code      : 'LeaseExpired',
      detail    : 'Renew tenant storage lease to resume writes',
      retryable : true,
    };
    let errRetryable403: unknown;
    try {
      await rpcClient.applyReplicatedMessage({
        dwnUrl       : baseUrl,
        targetDid    : alice.did,
        message      : repWrite,
        ancestryOnly : true,
      });
    } catch (error) {
      errRetryable403 = error;
    }
    expect(errRetryable403).toBeInstanceOf(DwnRpcError);
    expect((errRetryable403 as DwnRpcError).terminal).toBe(false);

    // 3c. HTTP 403 permanent policy denial -> terminal.
    policyDecision = {
      allowed : false,
      status  : 403,
      code    : 'AccountBanned',
      detail  : 'Tenant permanently suspended',
    };
    let errPermanent403: unknown;
    try {
      await rpcClient.applyReplicatedMessage({
        dwnUrl       : baseUrl,
        targetDid    : alice.did,
        message      : repWrite,
        ancestryOnly : true,
      });
    } catch (error) {
      errPermanent403 = error;
    }
    expect(errPermanent403).toBeInstanceOf(DwnRpcError);
    expect((errPermanent403 as DwnRpcError).terminal).toBe(true);
  });
});
