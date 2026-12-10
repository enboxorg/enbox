import type { Dwn } from '@enbox/dwn-sdk-js';
import type { WritePolicyContext, WritePolicyDecision } from '../src/extension-hooks.js';

import { TestDataGenerator } from '@enbox/dwn-sdk-js';
import { afterEach, describe, expect, it } from 'bun:test';
import { createHttpDwnRpcRequestBody, HTTP_DWN_RPC_MEDIA_TYPE } from '@enbox/dwn-clients';

import { config } from '../src/config.js';
import { DwnServer } from '../src/dwn-server.js';
import { getTestDwn } from './test-dwn.js';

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
    const writeBody = await writeRes.json() as { error?: { message?: string; data?: { code?: string } } };
    expect(writeBody.error?.message).toBe('Tenant storage lease exceeded');
    expect(writeBody.error?.data?.code).toBe('StorageQuotaExceeded');
    expect(seenContexts).toHaveLength(1);
    expect(seenContexts[0].tenant).toBe(alice.did);
    expect(seenContexts[0].declaredDataSize).toBe(64);
    expect(seenContexts[0].transport).toBe('http');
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

    // 2. registrationHandler on POST /registration and GET /registration/quota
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

    // 3. customRouteHandler on /admin/api/* when built-in AdminApi is disabled
    const customRes = await fetch(`${baseUrl}/admin/api/custom-ping`);
    expect(customRes.status).toBe(200);
    expect(await customRes.json()).toEqual({ pong: true });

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
});
