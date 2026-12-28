import type { ReplicationApplyResult } from '@enbox/dwn-sdk-js';
import type { RequestContext } from '../src/lib/json-rpc-router.js';

import { AdminStore } from '../src/admin/admin-store.js';
import { DwnServerErrorCode } from '../src/dwn-error.js';
import { getTestDwn } from './test-dwn.js';
import { handleDwnApplyReplicatedMessage } from '../src/json-rpc-handlers/dwn/apply-replicated-message.js';
import { RateLimiter } from '../src/rate-limiter.js';
import { TestDataGenerator } from '@enbox/dwn-sdk-js/testing';
import { createJsonRpcRequest, JsonRpcErrorCodes } from '@enbox/dwn-clients';
import { createRecordsWriteMessage, createSpyByteStream, expectAppliedResultWithPosition } from './utils.js';
import { DataStream, DwnErrorCode, Encoder, Jws, Message, RecordsDelete, RecordsRead, RecordsWrite, Time } from '@enbox/dwn-sdk-js';
import { describe, expect, it, spyOn } from 'bun:test';

describe('handleDwnApplyReplicatedMessage', () => {
  it('returns a structured replication result from the DWN apply path', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const { recordsWrite, dataStream } = await createRecordsWriteMessage(alice);
    const requestId = crypto.randomUUID();
    const dwnRequest = createJsonRpcRequest(requestId, 'dwn.applyReplicatedMessage', {
      message : recordsWrite.toJSON(),
      target  : alice.did,
    });

    const { dwn } = await getTestDwn();
    await TestDataGenerator.installDefaultTestModule(dwn, alice);
    const context: RequestContext = { dwn, transport: 'http', dataStream };

    const { jsonRpcResponse } = await handleDwnApplyReplicatedMessage(
      dwnRequest,
      context,
    );

    expect(jsonRpcResponse.error).toBeUndefined();
    await expectAppliedResultWithPosition(jsonRpcResponse.result.result as ReplicationApplyResult, alice.did, recordsWrite.toJSON());
    await dwn.close();
  });

  it('rejects RecordsWrite over non-HTTP transports', async () => {
    const requestId = crypto.randomUUID();
    const dwnRequest = createJsonRpcRequest(requestId, 'dwn.applyReplicatedMessage', {
      message: {
        descriptor: {
          dataSize  : 1,
          interface : 'Records',
          method    : 'Write',
        },
      },
      target: 'did:key:abc1234',
    });
    const { dwn } = await getTestDwn();
    const context: RequestContext = { dwn, transport: 'ws' };

    const { jsonRpcResponse } = await handleDwnApplyReplicatedMessage(
      dwnRequest,
      context,
    );

    expect(jsonRpcResponse.error).toBeDefined();
    expect(jsonRpcResponse.error.code).toBe(JsonRpcErrorCodes.InvalidParams);
    expect(jsonRpcResponse.error.message).toBe('RecordsWrite is not supported via ws');
    await dwn.close();
  });

  it('accepts an explicitly ancestry-only initial RecordsWrite over WebSocket', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const { recordsWrite } = await createRecordsWriteMessage(alice);
    const requestId = crypto.randomUUID();
    const dwnRequest = createJsonRpcRequest(requestId, 'dwn.applyReplicatedMessage', {
      ancestryOnly : true,
      message      : recordsWrite.toJSON(),
      target       : alice.did,
    });
    const { dwn } = await getTestDwn();
    await TestDataGenerator.installDefaultTestModule(dwn, alice);

    const { jsonRpcResponse } = await handleDwnApplyReplicatedMessage(dwnRequest, {
      dwn,
      transport: 'ws',
    });

    expect(jsonRpcResponse.error).toBeUndefined();
    expect(jsonRpcResponse.result.result).toEqual(expect.objectContaining({
      kind         : 'Applied',
      ancestryOnly : true,
    }));
    await dwn.close();
  });

  it('rejects ancestryOnly for a non-initial RecordsWrite before applying it', async () => {
    const initial = await TestDataGenerator.generateRecordsWrite();
    const update = await TestDataGenerator.generateFromRecordsWrite({
      author        : initial.author,
      existingWrite : initial.recordsWrite,
    });
    const dwnRequest = createJsonRpcRequest(crypto.randomUUID(), 'dwn.applyReplicatedMessage', {
      ancestryOnly : true,
      message      : update.message,
      target       : initial.author.did,
    });
    const { dwn } = await getTestDwn();
    const applySpy = spyOn(dwn, 'applyReplicatedMessage');

    const { jsonRpcResponse } = await handleDwnApplyReplicatedMessage(dwnRequest, {
      dwn,
      transport: 'ws',
    });

    expect(jsonRpcResponse.error?.code).toBe(JsonRpcErrorCodes.InvalidParams);
    expect(jsonRpcResponse.error?.message).toContain('data-less initial RecordsWrite');
    expect(applySpy).toHaveBeenCalledTimes(0);
    await dwn.close();
  });

  it('rejects ancestryOnly when record data is also present', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const data = new Uint8Array([1, 2, 3]);
    const { recordsWrite } = await createRecordsWriteMessage(alice, { data });
    const dwnRequest = createJsonRpcRequest(crypto.randomUUID(), 'dwn.applyReplicatedMessage', {
      ancestryOnly : true,
      encodedData  : Encoder.bytesToBase64Url(data),
      message      : recordsWrite.toJSON(),
      target       : alice.did,
    });
    const { dwn } = await getTestDwn();
    const applySpy = spyOn(dwn, 'applyReplicatedMessage');

    const { jsonRpcResponse } = await handleDwnApplyReplicatedMessage(dwnRequest, {
      dwn,
      transport: 'ws',
    });

    expect(jsonRpcResponse.error?.code).toBe(JsonRpcErrorCodes.InvalidParams);
    expect(applySpy).toHaveBeenCalledTimes(0);
    await dwn.close();
  });

  it('rejects a non-boolean materialization confirmation option before applying', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const { recordsWrite } = await createRecordsWriteMessage(alice);
    const dwnRequest = createJsonRpcRequest(crypto.randomUUID(), 'dwn.applyReplicatedMessage', {
      includeMaterializationConfirmation : 'yes',
      message                            : recordsWrite.toJSON(),
      target                             : alice.did,
    });
    const { dwn } = await getTestDwn();
    const applySpy = spyOn(dwn, 'applyReplicatedMessage');

    const { jsonRpcResponse } = await handleDwnApplyReplicatedMessage(dwnRequest, {
      dwn,
      transport: 'http',
    });

    expect(jsonRpcResponse.error?.code).toBe(JsonRpcErrorCodes.InvalidParams);
    expect(jsonRpcResponse.error?.message).toContain('includeMaterializationConfirmation must be a boolean');
    expect(applySpy).toHaveBeenCalledTimes(0);
    await dwn.close();
  });

  it('rejects public confirmation for both missing and stored writes', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const missing = await createRecordsWriteMessage(alice);
    const stored = await createRecordsWriteMessage(alice);
    const { dwn } = await getTestDwn();
    await TestDataGenerator.installDefaultTestModule(dwn, alice);
    expect(await dwn.applyReplicatedMessage(alice.did, stored.recordsWrite.message, {
      dataStream: stored.dataStream,
    })).toEqual(expect.objectContaining({ kind: 'Applied' }));
    const applySpy = spyOn(dwn, 'applyReplicatedMessage');

    for (const recordsWrite of [missing.recordsWrite, stored.recordsWrite]) {
      const request = createJsonRpcRequest(crypto.randomUUID(), 'dwn.applyReplicatedMessage', {
        includeMaterializationConfirmation : true,
        message                            : recordsWrite.toJSON(),
        target                             : alice.did,
      });
      const { jsonRpcResponse } = await handleDwnApplyReplicatedMessage(request, {
        dwn,
        transport: 'http',
      });

      expect(jsonRpcResponse.error?.code).toBe(JsonRpcErrorCodes.Forbidden);
      expect(jsonRpcResponse.error?.message).toContain('authenticated local-node connection');
    }
    expect(applySpy).toHaveBeenCalledTimes(0);
    await dwn.close();
  });

  it('rejects materialization confirmation over WebSocket before applying', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const { recordsWrite } = await createRecordsWriteMessage(alice);
    const request = createJsonRpcRequest(crypto.randomUUID(), 'dwn.applyReplicatedMessage', {
      includeMaterializationConfirmation : true,
      message                            : recordsWrite.toJSON(),
      target                             : alice.did,
    });
    const { dwn } = await getTestDwn();
    const applySpy = spyOn(dwn, 'applyReplicatedMessage');

    const { jsonRpcResponse } = await handleDwnApplyReplicatedMessage(request, {
      dwn,
      isLocalNodeAuthenticated : true,
      transport                : 'ws',
    });

    expect(jsonRpcResponse.error?.code).toBe(JsonRpcErrorCodes.InvalidParams);
    expect(jsonRpcResponse.error?.message).toContain('requires HTTP transport');
    expect(applySpy).toHaveBeenCalledTimes(0);
    await dwn.close();
  });

  it('applies a missing write before later confirming its completed duplicate', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const data = new Uint8Array([9, 10, 11, 12]);
    const { recordsWrite } = await createRecordsWriteMessage(alice, { data });
    const initialRequest = createJsonRpcRequest(crypto.randomUUID(), 'dwn.applyReplicatedMessage', {
      includeMaterializationConfirmation : true,
      message                            : recordsWrite.toJSON(),
      target                             : alice.did,
    });
    const { dwn } = await getTestDwn();
    const context: RequestContext = { dwn, isLocalNodeAuthenticated: true, transport: 'http' };

    try {
      await TestDataGenerator.installDefaultTestModule(dwn, alice);
      const initial = await handleDwnApplyReplicatedMessage(initialRequest, context);
      expect(initial.jsonRpcResponse.result.result).toEqual(expect.objectContaining({
        ancestryOnly : true,
        kind         : 'Applied',
      }));

      const pending = await handleDwnApplyReplicatedMessage(initialRequest, context);
      expect(pending.jsonRpcResponse.result.result).toEqual({ kind: 'Duplicate' });

      expect(await dwn.applyReplicatedMessage(alice.did, recordsWrite.message, {
        dataStream: DataStream.fromBytes(data),
      })).toEqual(expect.objectContaining({ kind: 'Applied' }));

      const confirmation = await handleDwnApplyReplicatedMessage(initialRequest, context);
      expect(confirmation.jsonRpcResponse.result.result).toEqual({ kind: 'Duplicate', materialized: true });
    } finally {
      await dwn.close();
    }
  });

  it('decodes encoded RecordsWrite data over non-HTTP transports', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const dataBytes = new Uint8Array(1_048_577);
    dataBytes.fill(11);
    dataBytes[0] = 1;
    dataBytes[dataBytes.length - 1] = 2;
    const { recordsWrite } = await createRecordsWriteMessage(alice, { data: dataBytes });
    const requestId = crypto.randomUUID();
    const dwnRequest = createJsonRpcRequest(requestId, 'dwn.applyReplicatedMessage', {
      encodedData : Encoder.bytesToBase64Url(dataBytes),
      message     : recordsWrite.toJSON(),
      target      : alice.did,
    });

    const { dwn } = await getTestDwn();
    const applySpy = spyOn(dwn, 'applyReplicatedMessage').mockImplementation(async (_target, _message, options) => {
      const receivedBytes = await DataStream.toBytes(options!.dataStream!);
      expect(receivedBytes).toEqual(dataBytes);
      return { kind: 'Applied' };
    });
    const context: RequestContext = { dwn, transport: 'ws' };

    const { jsonRpcResponse } = await handleDwnApplyReplicatedMessage(
      dwnRequest,
      context,
    );

    expect(jsonRpcResponse.error).toBeUndefined();
    expect(jsonRpcResponse.result.result).toEqual({ kind: 'Applied' });
    expect(applySpy).toHaveBeenCalledTimes(1);
    await dwn.close();
  });

  it('rejects encoded data whose decoded length does not match descriptor dataSize', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const dataBytes = new Uint8Array([1, 2, 3, 4]);
    const { recordsWrite } = await createRecordsWriteMessage(alice, { data: dataBytes });
    const requestId = crypto.randomUUID();
    const dwnRequest = createJsonRpcRequest(requestId, 'dwn.applyReplicatedMessage', {
      encodedData : Encoder.bytesToBase64Url(dataBytes.slice(0, 2)),
      message     : recordsWrite.toJSON(),
      target      : alice.did,
    });

    const { dwn } = await getTestDwn();
    const applySpy = spyOn(dwn, 'applyReplicatedMessage').mockImplementation(async () => ({ kind: 'Applied' }));
    const context: RequestContext = { dwn, transport: 'ws' };

    const { jsonRpcResponse } = await handleDwnApplyReplicatedMessage(
      dwnRequest,
      context,
    );

    expect(jsonRpcResponse.error).toBeDefined();
    expect(jsonRpcResponse.error.code).toBe(JsonRpcErrorCodes.InvalidParams);
    expect(jsonRpcResponse.error.message).toContain('does not match descriptor dataSize');
    expect(applySpy).toHaveBeenCalledTimes(0);
    await dwn.close();
  });

  it('rejects encoded data with invalid base64url characters', async () => {
    const requestId = crypto.randomUUID();
    const dwnRequest = createJsonRpcRequest(requestId, 'dwn.applyReplicatedMessage', {
      encodedData : 'abc+',
      message     : {
        descriptor: {
          dataSize  : 3,
          interface : 'Records',
          method    : 'Write',
        },
      },
      target: 'did:key:abc1234',
    });
    const { dwn } = await getTestDwn();
    const applySpy = spyOn(dwn, 'applyReplicatedMessage').mockImplementation(async () => ({ kind: 'Applied' }));
    const context: RequestContext = { dwn, transport: 'ws' };

    const { jsonRpcResponse } = await handleDwnApplyReplicatedMessage(
      dwnRequest,
      context,
    );

    expect(jsonRpcResponse.error).toBeDefined();
    expect(jsonRpcResponse.error.code).toBe(JsonRpcErrorCodes.InvalidParams);
    expect(jsonRpcResponse.error.message).toContain('encodedData must be valid base64url data');
    expect(applySpy).toHaveBeenCalledTimes(0);
    await dwn.close();
  });

  it('rejects padded encoded data before decoding', async () => {
    const requestId = crypto.randomUUID();
    const dwnRequest = createJsonRpcRequest(requestId, 'dwn.applyReplicatedMessage', {
      encodedData : 'AA==',
      message     : {
        descriptor: {
          dataSize  : 1,
          interface : 'Records',
          method    : 'Write',
        },
      },
      target: 'did:key:abc1234',
    });
    const { dwn } = await getTestDwn();
    const applySpy = spyOn(dwn, 'applyReplicatedMessage').mockImplementation(async () => ({ kind: 'Applied' }));
    const context: RequestContext = { dwn, transport: 'ws' };

    const { jsonRpcResponse } = await handleDwnApplyReplicatedMessage(
      dwnRequest,
      context,
    );

    expect(jsonRpcResponse.error).toBeDefined();
    expect(jsonRpcResponse.error.code).toBe(JsonRpcErrorCodes.InvalidParams);
    expect(jsonRpcResponse.error.message).toContain('encodedData must be valid base64url data');
    expect(applySpy).toHaveBeenCalledTimes(0);
    await dwn.close();
  });

  it('rejects encoded data that exceeds the configured max record data size before decoding', async () => {
    const requestId = crypto.randomUUID();
    const dwnRequest = createJsonRpcRequest(requestId, 'dwn.applyReplicatedMessage', {
      encodedData : Encoder.bytesToBase64Url(new Uint8Array([1, 2, 3, 4])),
      message     : {
        descriptor: {
          dataSize  : 4,
          interface : 'Records',
          method    : 'Write',
        },
      },
      target: 'did:key:abc1234',
    });
    const { dwn } = await getTestDwn();
    const applySpy = spyOn(dwn, 'applyReplicatedMessage').mockImplementation(async () => ({ kind: 'Applied' }));
    const context: RequestContext = {
      dwn,
      transport : 'ws',
      config    : { maxRecordDataSize: 3 } as any,
    };

    const { jsonRpcResponse } = await handleDwnApplyReplicatedMessage(
      dwnRequest,
      context,
    );

    expect(jsonRpcResponse.error).toBeDefined();
    expect(jsonRpcResponse.error.code).toBe(JsonRpcErrorCodes.InvalidParams);
    expect(jsonRpcResponse.error.message).toContain('exceeds max record data size');
    expect(applySpy).toHaveBeenCalledTimes(0);
    await dwn.close();
  });

  it('invokes message processed hooks only when replicated apply returns Applied', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const { recordsWrite, dataStream } = await createRecordsWriteMessage(alice);
    const requestId = crypto.randomUUID();
    const dwnRequest = createJsonRpcRequest(requestId, 'dwn.applyReplicatedMessage', {
      message : recordsWrite.toJSON(),
      target  : alice.did,
    });
    const { dwn } = await getTestDwn();
    spyOn(dwn, 'applyReplicatedMessage').mockImplementation(async () => ({ kind: 'Applied' }));
    const hook = { onMessageProcessed: spyOn({ onMessageProcessed: (): void => {} }, 'onMessageProcessed') };
    const context: RequestContext = {
      dwn,
      transport             : 'http',
      dataStream,
      messageProcessedHooks : [hook],
    };

    const { jsonRpcResponse } = await handleDwnApplyReplicatedMessage(
      dwnRequest,
      context,
    );

    expect(jsonRpcResponse.error).toBeUndefined();
    expect(hook.onMessageProcessed).toHaveBeenCalledTimes(1);
    expect(hook.onMessageProcessed.mock.calls[0][0].tenant).toBe(alice.did);
    expect(hook.onMessageProcessed.mock.calls[0][0].status.code).toBe(202);
    await dwn.close();
  });

  it('does not invoke message processed hooks for non-Applied replication outcomes', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const { recordsWrite } = await createRecordsWriteMessage(alice);
    const requestId = crypto.randomUUID();
    const dwnRequest = createJsonRpcRequest(requestId, 'dwn.applyReplicatedMessage', {
      message : recordsWrite.toJSON(),
      target  : alice.did,
    });
    const { dwn } = await getTestDwn();
    spyOn(dwn, 'applyReplicatedMessage').mockImplementation(async () => ({ kind: 'Duplicate' }));
    const hook = { onMessageProcessed: spyOn({ onMessageProcessed: (): void => {} }, 'onMessageProcessed') };
    const context: RequestContext = {
      dwn,
      transport             : 'http',
      messageProcessedHooks : [hook],
    };

    const { jsonRpcResponse } = await handleDwnApplyReplicatedMessage(
      dwnRequest,
      context,
    );

    expect(jsonRpcResponse.error).toBeUndefined();
    expect(hook.onMessageProcessed).toHaveBeenCalledTimes(0);
    await dwn.close();
  });

  it('should reject when per-tenant rate limit is exceeded', async () => {
    const rateLimiter = new RateLimiter({ refillRate: 10, maxTokens: 1 });
    try {
      const { dwn } = await getTestDwn();
      const applySpy = spyOn(dwn, 'applyReplicatedMessage').mockImplementation(async () => ({ kind: 'Applied' }));
      const context: RequestContext = {
        dwn,
        transport         : 'http',
        tenantRateLimiter : rateLimiter,
      };

      const message = {
        descriptor: {
          interface        : 'Records',
          method           : 'Query',
          messageTimestamp : new Date().toISOString(),
          filter           : {},
        },
      };

      const firstRequest = createJsonRpcRequest(crypto.randomUUID(), 'dwn.applyReplicatedMessage', {
        message,
        target: 'did:key:rate-limited',
      });
      await handleDwnApplyReplicatedMessage(firstRequest, context);

      const secondRequest = createJsonRpcRequest(crypto.randomUUID(), 'dwn.applyReplicatedMessage', {
        message,
        target: 'did:key:rate-limited',
      });
      const { jsonRpcResponse } = await handleDwnApplyReplicatedMessage(secondRequest, context);

      expect(jsonRpcResponse.error).toBeDefined();
      expect(jsonRpcResponse.error.code).toBe(JsonRpcErrorCodes.TooManyRequests);
      expect(jsonRpcResponse.error.message).toContain(DwnServerErrorCode.RateLimitExceeded);
      expect(jsonRpcResponse.error.message).toContain('retry after');
      expect(jsonRpcResponse.error.data).toHaveProperty('retryAfterSec');
      expect(applySpy).toHaveBeenCalledTimes(1);
      await dwn.close();
    } finally {
      rateLimiter.destroy();
    }
  });

  it('should enforce quota for a new replicated RecordsWrite confirmation before applying it', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const data = new Uint8Array([1, 2, 3, 4]);
    const { recordsWrite } = await createRecordsWriteMessage(alice, { data });
    const requestId = crypto.randomUUID();
    const dwnRequest = createJsonRpcRequest(requestId, 'dwn.applyReplicatedMessage', {
      includeMaterializationConfirmation : true,
      message                            : recordsWrite.toJSON(),
      target                             : alice.did,
    });
    const { dwn } = await getTestDwn();
    const applySpy = spyOn(dwn, 'applyReplicatedMessage').mockImplementation(async () => ({ kind: 'Applied' }));
    const context: RequestContext = {
      dwn,
      transport                : 'http',
      dataStream               : DataStream.fromBytes(data),
      isLocalNodeAuthenticated : true,
      adminStore               : {
        getTenantMessageCount : async (): Promise<number> => 1,
        getTenantStorageSize  : async (): Promise<number> => 0,
      } as any,
      config: {
        quotaMaxMessages     : 1,
        quotaMaxStorageBytes : 0,
      } as any,
    };

    const { jsonRpcResponse } = await handleDwnApplyReplicatedMessage(
      dwnRequest,
      context,
    );

    expect(jsonRpcResponse.id).toBe(requestId);
    expect(jsonRpcResponse.error).toBeDefined();
    expect(jsonRpcResponse.error.message).toContain(DwnServerErrorCode.TenantMessageQuotaExceeded);
    expect(applySpy).toHaveBeenCalledTimes(0);
    await dwn.close();
  });

  it('should continue enforcing message-count quota for a dataless replicated RecordsWrite', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const { recordsWrite } = await createRecordsWriteMessage(alice);
    const dwnRequest = createJsonRpcRequest(crypto.randomUUID(), 'dwn.applyReplicatedMessage', {
      message : recordsWrite.toJSON(),
      target  : alice.did,
    });
    const { dwn } = await getTestDwn();
    const applySpy = spyOn(dwn, 'applyReplicatedMessage').mockImplementation(async () => ({ kind: 'Applied' }));

    const { jsonRpcResponse } = await handleDwnApplyReplicatedMessage(
      dwnRequest,
      {
        dwn,
        transport  : 'http',
        adminStore : {
          getTenantMessageCount : async (): Promise<number> => 1,
          getTenantStorageSize  : async (): Promise<number> => 0,
        } as any,
        config: {
          quotaMaxMessages     : 1,
          quotaMaxStorageBytes : 1,
        } as any,
      },
    );

    expect(jsonRpcResponse.id).toBe(dwnRequest.id);
    expect(jsonRpcResponse.error).toBeDefined();
    expect(jsonRpcResponse.error.message).toContain(DwnServerErrorCode.TenantMessageQuotaExceeded);
    expect(applySpy).toHaveBeenCalledTimes(0);
    await dwn.close();
  });

  it('should reject message-embedded encodedData in favor of the validated transport field', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const data = new Uint8Array([1, 2, 3, 4]);
    const { recordsWrite } = await createRecordsWriteMessage(alice, { data });
    const message = {
      ...recordsWrite.toJSON(),
      encodedData: Encoder.bytesToBase64Url(data),
    };
    const dwnRequest = createJsonRpcRequest(crypto.randomUUID(), 'dwn.applyReplicatedMessage', {
      message,
      target: alice.did,
    });
    const { dwn } = await getTestDwn();
    const applySpy = spyOn(dwn, 'applyReplicatedMessage').mockImplementation(async () => ({ kind: 'Applied' }));

    const { jsonRpcResponse } = await handleDwnApplyReplicatedMessage(
      dwnRequest,
      {
        dwn,
        transport  : 'http',
        adminStore : {
          getTenantMessageCount : async (): Promise<number> => 0,
          getTenantStorageSize  : async (): Promise<number> => 0,
        } as any,
        config: {
          quotaMaxMessages     : 0,
          quotaMaxStorageBytes : data.length + 1,
        } as any,
      },
    );

    expect(jsonRpcResponse.error).toBeDefined();
    expect(jsonRpcResponse.error.code).toBe(JsonRpcErrorCodes.InvalidParams);
    expect(jsonRpcResponse.error.message).toContain('message.encodedData is not supported');
    expect(applySpy).toHaveBeenCalledTimes(0);
    await dwn.close();
  });

  it('should retain a quota-blocked initial write without data so a later tombstone can apply', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const data = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const { recordsWrite } = await createRecordsWriteMessage(alice, { data });
    const { dwn, dialect } = await getTestDwn();
    const adminStore = AdminStore.createFromDialect(dialect, 0);

    try {
      await TestDataGenerator.installDefaultTestModule(dwn, alice);
      const quotaContext = {
        dwn,
        transport : 'http' as const,
        adminStore,
        config    : {
          quotaMaxMessages     : 100,
          quotaMaxStorageBytes : data.length - 1,
        } as any,
      };
      const initialRequest = createJsonRpcRequest(crypto.randomUUID(), 'dwn.applyReplicatedMessage', {
        message : recordsWrite.toJSON(),
        target  : alice.did,
      });

      const blockedApply = await handleDwnApplyReplicatedMessage(
        initialRequest,
        { ...quotaContext, dataStream: DataStream.fromBytes(data) },
      );
      expect(blockedApply.jsonRpcResponse.id).toBe(initialRequest.id);
      expect(blockedApply.jsonRpcResponse.error).toBeDefined();
      expect(blockedApply.jsonRpcResponse.error.message).toContain(DwnServerErrorCode.TenantStorageQuotaExceeded);
      expect(await adminStore.getTenantStorageSize(alice.did)).toBe(0);

      const initialApply = await handleDwnApplyReplicatedMessage(initialRequest, quotaContext);
      expect(initialApply.jsonRpcResponse.error).toBeUndefined();
      expect((initialApply.jsonRpcResponse.result.result as ReplicationApplyResult).kind).toBe('Applied');
      expect(await adminStore.getTenantStorageSize(alice.did)).toBe(0);

      await Time.minimalSleep();
      const recordsDelete = await RecordsDelete.create({
        recordId : recordsWrite.message.recordId,
        signer   : Jws.createSigner(alice),
      });
      const deleteRequest = createJsonRpcRequest(crypto.randomUUID(), 'dwn.applyReplicatedMessage', {
        message : recordsDelete.toJSON(),
        target  : alice.did,
      });

      const deleteApply = await handleDwnApplyReplicatedMessage(deleteRequest, quotaContext);
      expect(deleteApply.jsonRpcResponse.error).toBeUndefined();
      expect((deleteApply.jsonRpcResponse.result.result as ReplicationApplyResult).kind).toBe('Applied');
      expect(await adminStore.getTenantStorageSize(alice.did)).toBe(0);
    } finally {
      await dwn.close();
      await adminStore.close();
    }
  });

  it('should retain a quota-blocked initial write without data so a smaller update can apply', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const initialData = TestDataGenerator.randomBytes(32);
    const updateData = new Uint8Array([9, 10, 11, 12]);
    const { recordsWrite } = await createRecordsWriteMessage(alice, { data: initialData });
    const { dwn, dialect } = await getTestDwn();
    const adminStore = AdminStore.createFromDialect(dialect, 0);

    try {
      await TestDataGenerator.installDefaultTestModule(dwn, alice);
      const quotaContext = {
        dwn,
        transport : 'http' as const,
        adminStore,
        config    : {
          quotaMaxMessages     : 100,
          quotaMaxStorageBytes : updateData.length,
        } as any,
      };
      const initialRequest = createJsonRpcRequest(crypto.randomUUID(), 'dwn.applyReplicatedMessage', {
        message : recordsWrite.toJSON(),
        target  : alice.did,
      });

      const blockedApply = await handleDwnApplyReplicatedMessage(
        initialRequest,
        { ...quotaContext, dataStream: DataStream.fromBytes(initialData) },
      );
      expect(blockedApply.jsonRpcResponse.error).toBeDefined();
      expect(blockedApply.jsonRpcResponse.error.message).toContain(DwnServerErrorCode.TenantStorageQuotaExceeded);
      expect(await adminStore.getTenantStorageSize(alice.did)).toBe(0);

      const initialApply = await handleDwnApplyReplicatedMessage(initialRequest, quotaContext);
      expect(initialApply.jsonRpcResponse.error).toBeUndefined();
      expect((initialApply.jsonRpcResponse.result.result as ReplicationApplyResult).kind).toBe('Applied');
      expect(await adminStore.getTenantStorageSize(alice.did)).toBe(0);

      await Time.minimalSleep();
      const update = await RecordsWrite.createFrom({
        recordsWriteMessage : recordsWrite.message,
        data                : updateData,
        signer              : Jws.createSigner(alice),
      });
      const updateRequest = createJsonRpcRequest(crypto.randomUUID(), 'dwn.applyReplicatedMessage', {
        message : update.toJSON(),
        target  : alice.did,
      });

      const updateApply = await handleDwnApplyReplicatedMessage(
        updateRequest,
        { ...quotaContext, dataStream: DataStream.fromBytes(updateData) },
      );
      expect(updateApply.jsonRpcResponse.error).toBeUndefined();
      expect((updateApply.jsonRpcResponse.result.result as ReplicationApplyResult).kind).toBe('Applied');
      expect(await adminStore.getTenantStorageSize(alice.did)).toBe(updateData.length);
    } finally {
      await dwn.close();
      await adminStore.close();
    }
  });

  it('should skip quota for a fully stored replicated duplicate echo', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const data = new Uint8Array([5, 6, 7, 8]);
    const { recordsWrite } = await createRecordsWriteMessage(alice, { data });
    const dwnRequest = createJsonRpcRequest(crypto.randomUUID(), 'dwn.applyReplicatedMessage', {
      message : recordsWrite.toJSON(),
      target  : alice.did,
    });
    const { dwn } = await getTestDwn();
    await TestDataGenerator.installDefaultTestModule(dwn, alice);

    const firstApply = await handleDwnApplyReplicatedMessage(
      dwnRequest,
      {
        dwn,
        transport  : 'http',
        dataStream : DataStream.fromBytes(data),
      },
    );
    expect(firstApply.jsonRpcResponse.error).toBeUndefined();

    const duplicateApply = await handleDwnApplyReplicatedMessage(
      dwnRequest,
      {
        dwn,
        transport  : 'http',
        dataStream : DataStream.fromBytes(data),
        adminStore : {
          getTenantMessageCount : async (): Promise<number> => 1,
          getTenantStorageSize  : async (): Promise<number> => 1_000,
        } as any,
        config: {
          quotaMaxMessages     : 1,
          quotaMaxStorageBytes : 1,
        } as any,
      },
    );

    expect(duplicateApply.jsonRpcResponse.error).toBeUndefined();
    expect((duplicateApply.jsonRpcResponse.result.result as ReplicationApplyResult).kind).toBe('Duplicate');
    await dwn.close();
  });

  it('should cancel a duplicate echo data stream without reading it', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const data = new Uint8Array([5, 6, 7, 8]);
    const { recordsWrite } = await createRecordsWriteMessage(alice, { data });
    const dwnRequest = createJsonRpcRequest(crypto.randomUUID(), 'dwn.applyReplicatedMessage', {
      message : recordsWrite.toJSON(),
      target  : alice.did,
    });
    const { dwn } = await getTestDwn();
    await TestDataGenerator.installDefaultTestModule(dwn, alice);

    const firstApply = await handleDwnApplyReplicatedMessage(
      dwnRequest,
      {
        dwn,
        transport  : 'http',
        dataStream : DataStream.fromBytes(data),
      },
    );
    expect(firstApply.jsonRpcResponse.error).toBeUndefined();

    let pulls = 0;
    let streamWasCanceled = false;
    const duplicateStream = new ReadableStream<Uint8Array>({
      pull(controller): void {
        pulls++;
        controller.enqueue(data);
      },
      cancel(): void {
        streamWasCanceled = true;
      },
    });

    const duplicateApply = await handleDwnApplyReplicatedMessage(
      dwnRequest,
      {
        dwn,
        transport  : 'http',
        dataStream : duplicateStream,
      },
    );

    expect(duplicateApply.jsonRpcResponse.error).toBeUndefined();
    expect((duplicateApply.jsonRpcResponse.result.result as ReplicationApplyResult).kind).toBe('Duplicate');
    expect(pulls).toBeLessThan(3);
    expect(streamWasCanceled).toBe(true);
    await dwn.close();
  });

  it('should abort an octet-stream body when it exceeds descriptor dataSize', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const data = new Uint8Array([1, 2, 3, 4]);
    const { recordsWrite } = await createRecordsWriteMessage(alice, { data });
    const dwnRequest = createJsonRpcRequest(crypto.randomUUID(), 'dwn.applyReplicatedMessage', {
      message : recordsWrite.toJSON(),
      target  : alice.did,
    });
    const { dwn } = await getTestDwn();
    await TestDataGenerator.installDefaultTestModule(dwn, alice);

    let streamWasCanceled = false;
    let pulls = 0;
    const overlongStream = new ReadableStream<Uint8Array>({
      pull(controller): void {
        pulls++;
        if (pulls === 1) {
          controller.enqueue(data);
          return;
        }

        controller.enqueue(new Uint8Array([9]));
      },
      cancel(): void {
        streamWasCanceled = true;
      },
    });

    const apply = await handleDwnApplyReplicatedMessage(
      dwnRequest,
      {
        dwn,
        transport  : 'http',
        dataStream : overlongStream,
      },
    );

    expect(apply.jsonRpcResponse.error).toBeUndefined();
    const result = apply.jsonRpcResponse.result.result as ReplicationApplyResult;
    expect(result.kind).toBe('Invalid');
    if (result.kind !== 'Invalid') {
      throw new Error(`expected Invalid replication result, received ${result.kind}`);
    }
    expect(result.reason).toContain(DwnErrorCode.RecordsWriteDataSizeMismatch);
    expect(streamWasCanceled).toBe(true);
    await dwn.close();
  });

  it('completes stored ancestry data at the message and storage quota limits', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const data = new Uint8Array([9, 10, 11, 12]);
    const { recordsWrite } = await createRecordsWriteMessage(alice, { data });
    const dwnRequest = createJsonRpcRequest(crypto.randomUUID(), 'dwn.applyReplicatedMessage', {
      message : recordsWrite.toJSON(),
      target  : alice.did,
    });
    const { dwn, dialect } = await getTestDwn();
    const adminStore = AdminStore.createFromDialect(dialect, 0);

    try {
      await TestDataGenerator.installDefaultTestModule(dwn, alice);
      const datalessApply = await handleDwnApplyReplicatedMessage(dwnRequest, {
        dwn,
        transport: 'http',
      });
      expect(datalessApply.jsonRpcResponse.error).toBeUndefined();
      expect(datalessApply.jsonRpcResponse.result.result).toEqual(expect.objectContaining({
        kind         : 'Applied',
        ancestryOnly : true,
      }));
      const messageCount = await adminStore.getTenantMessageCount(alice.did);

      const replay = await handleDwnApplyReplicatedMessage(dwnRequest, {
        dwn,
        transport  : 'http',
        dataStream : DataStream.fromBytes(data),
        adminStore,
        config     : {
          quotaMaxMessages     : messageCount,
          quotaMaxStorageBytes : data.length,
        } as any,
      });

      expect(replay.jsonRpcResponse.error).toBeUndefined();
      expect(replay.jsonRpcResponse.result.result).toEqual(expect.objectContaining({ kind: 'Applied' }));
      expect(await adminStore.getTenantMessageCount(alice.did)).toBe(messageCount);
      expect(await adminStore.getTenantStorageSize(alice.did)).toBe(data.length);
      const recordsRead = await RecordsRead.create({
        filter : { recordId: recordsWrite.message.recordId },
        signer : Jws.createSigner(alice),
      });
      const readReply = await dwn.processMessage(alice.did, recordsRead.message);
      expect(readReply.status.code).toBe(200);
      expect(await DataStream.toBytes(readReply.entry!.data!)).toEqual(data);
    } finally {
      await dwn.close();
      await adminStore.close();
    }
  });

  it('rejects stored ancestry completion when the new body exceeds storage quota', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const data = new Uint8Array([9, 10, 11, 12]);
    const { recordsWrite } = await createRecordsWriteMessage(alice, { data });
    const request = createJsonRpcRequest(crypto.randomUUID(), 'dwn.applyReplicatedMessage', {
      message : recordsWrite.toJSON(),
      target  : alice.did,
    });
    const { dwn, dialect } = await getTestDwn();
    const adminStore = AdminStore.createFromDialect(dialect, 0);

    try {
      await TestDataGenerator.installDefaultTestModule(dwn, alice);
      expect((await handleDwnApplyReplicatedMessage(request, { dwn, transport: 'http' })).jsonRpcResponse.result.result)
        .toEqual(expect.objectContaining({ ancestryOnly: true, kind: 'Applied' }));

      const replay = await handleDwnApplyReplicatedMessage(request, {
        dwn,
        transport  : 'http',
        dataStream : DataStream.fromBytes(data),
        adminStore,
        config     : {
          quotaMaxMessages     : 100,
          quotaMaxStorageBytes : data.length - 1,
        } as any,
      });

      expect(replay.jsonRpcResponse.error?.message).toContain(DwnServerErrorCode.TenantStorageQuotaExceeded);
      expect(await adminStore.getTenantStorageSize(alice.did)).toBe(0);
    } finally {
      await dwn.close();
      await adminStore.close();
    }
  });

  it('rejects invalid body bytes without completing stored ancestry', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const data = new Uint8Array([9, 10, 11, 12]);
    const { recordsWrite } = await createRecordsWriteMessage(alice, { data });
    const request = createJsonRpcRequest(crypto.randomUUID(), 'dwn.applyReplicatedMessage', {
      message : recordsWrite.toJSON(),
      target  : alice.did,
    });
    const { dwn } = await getTestDwn();

    try {
      await TestDataGenerator.installDefaultTestModule(dwn, alice);
      expect((await handleDwnApplyReplicatedMessage(request, { dwn, transport: 'http' })).jsonRpcResponse.result.result)
        .toEqual(expect.objectContaining({ ancestryOnly: true, kind: 'Applied' }));

      const replay = await handleDwnApplyReplicatedMessage(request, {
        dwn,
        transport  : 'http',
        dataStream : DataStream.fromBytes(new Uint8Array([1, 2, 3, 4])),
      });

      const result = replay.jsonRpcResponse.result.result as ReplicationApplyResult;
      expect(result.kind).toBe('Invalid');
      if (result.kind !== 'Invalid') {
        throw new Error(`expected Invalid replication result, received ${result.kind}`);
      }
      expect(result.reason).toContain(DwnErrorCode.RecordsWriteDataCidMismatch);
      const recordsRead = await RecordsRead.create({
        filter : { recordId: recordsWrite.message.recordId },
        signer : Jws.createSigner(alice),
      });
      expect((await dwn.processMessage(alice.did, recordsRead.message)).status.code).toBe(404);
    } finally {
      await dwn.close();
    }
  });

  it('defers only the indexed write whose record data is unavailable', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const data = new Uint8Array(31_000).fill(7);
    const { recordsWrite } = await createRecordsWriteMessage(alice, { data });
    const request = createJsonRpcRequest(crypto.randomUUID(), 'dwn.applyReplicatedMessage', {
      message : recordsWrite.toJSON(),
      target  : alice.did,
    });
    const { dwn, dialect } = await getTestDwn();
    const adminStore = AdminStore.createFromDialect(dialect, 0);

    try {
      await TestDataGenerator.installDefaultTestModule(dwn, alice);
      const initial = await handleDwnApplyReplicatedMessage(request, {
        dwn,
        transport  : 'http',
        dataStream : DataStream.fromBytes(data),
      });
      expect(initial.jsonRpcResponse.result.result).toEqual(expect.objectContaining({ kind: 'Applied' }));

      const messageCount = await adminStore.getTenantMessageCount(alice.did);
      await dwn.storage.dataStore.delete(alice.did, recordsWrite.message.recordId, recordsWrite.message.descriptor.dataCid);
      const replay = await handleDwnApplyReplicatedMessage(request, {
        dwn,
        transport  : 'http',
        dataStream : DataStream.fromBytes(data),
        adminStore,
        config     : {
          quotaMaxMessages     : messageCount,
          quotaMaxStorageBytes : 0,
        } as any,
      });
      expect(replay.jsonRpcResponse.error).toBeUndefined();
      expect(replay.jsonRpcResponse.result.result).toEqual({ kind: 'Deferred', reason: 'record-data-unavailable' });
    } finally {
      await dwn.close();
      await adminStore.close();
    }
  });

  it('should classify a data replay as superseded when newer record state already won', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const initialData = new Uint8Array([1, 2, 3, 4]);
    const updateData = new Uint8Array([5, 6, 7, 8]);
    const { recordsWrite: initialWrite } = await createRecordsWriteMessage(alice, { data: initialData });
    const updateWrite = await RecordsWrite.createFrom({
      recordsWriteMessage : initialWrite.message,
      data                : updateData,
      messageTimestamp    : Time.createOffsetTimestamp({ seconds: 1 }, initialWrite.message.descriptor.messageTimestamp),
      signer              : Jws.createSigner(alice),
    });
    const initialRequest = createJsonRpcRequest(crypto.randomUUID(), 'dwn.applyReplicatedMessage', {
      message : initialWrite.toJSON(),
      target  : alice.did,
    });
    const updateRequest = createJsonRpcRequest(crypto.randomUUID(), 'dwn.applyReplicatedMessage', {
      message : updateWrite.toJSON(),
      target  : alice.did,
    });
    const { dwn } = await getTestDwn();

    try {
      await TestDataGenerator.installDefaultTestModule(dwn, alice);
      const ancestryApply = await handleDwnApplyReplicatedMessage(initialRequest, {
        dwn,
        transport: 'http',
      });
      expect(ancestryApply.jsonRpcResponse.result.result).toEqual(expect.objectContaining({
        kind         : 'Applied',
        ancestryOnly : true,
      }));

      const updateApply = await handleDwnApplyReplicatedMessage(updateRequest, {
        dwn,
        transport  : 'http',
        dataStream : DataStream.fromBytes(updateData),
      });
      expect((updateApply.jsonRpcResponse.result.result as ReplicationApplyResult).kind).toBe('Applied');

      const confirmationRequest = createJsonRpcRequest(crypto.randomUUID(), 'dwn.applyReplicatedMessage', {
        includeMaterializationConfirmation : true,
        message                            : initialWrite.toJSON(),
        target                             : alice.did,
      });
      const replay = await handleDwnApplyReplicatedMessage(confirmationRequest, {
        dwn,
        dataStream               : DataStream.fromBytes(initialData),
        isLocalNodeAuthenticated : true,
        transport                : 'http',
      });

      expect(replay.jsonRpcResponse.error).toBeUndefined();
      expect(replay.jsonRpcResponse.result.result)
        .toEqual({ kind: 'Superseded', currentWriteMaterialized: true });
    } finally {
      await dwn.close();
    }
  });

  it('should classify a proven obsolete replay before charging quota', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const initialData = new Uint8Array(8).fill(1);
    const updateData = new Uint8Array(4).fill(2);
    const { recordsWrite: initialWrite } = await createRecordsWriteMessage(alice, { data: initialData });
    const updateWrite = await RecordsWrite.createFrom({
      recordsWriteMessage : initialWrite.message,
      data                : updateData,
      messageTimestamp    : Time.createOffsetTimestamp({ seconds: 1 }, initialWrite.message.descriptor.messageTimestamp),
      signer              : Jws.createSigner(alice),
    });
    const initialRequest = createJsonRpcRequest(crypto.randomUUID(), 'dwn.applyReplicatedMessage', {
      message : initialWrite.toJSON(),
      target  : alice.did,
    });
    const updateRequest = createJsonRpcRequest(crypto.randomUUID(), 'dwn.applyReplicatedMessage', {
      message : updateWrite.toJSON(),
      target  : alice.did,
    });
    const { dwn, dialect } = await getTestDwn();
    const adminStore = AdminStore.createFromDialect(dialect, 0);
    const quotaContext = {
      dwn,
      transport : 'http' as const,
      adminStore,
      config    : {
        quotaMaxMessages     : 100,
        quotaMaxStorageBytes : updateData.length,
      } as any,
    };

    try {
      await TestDataGenerator.installDefaultTestModule(dwn, alice);
      const ancestryApply = await handleDwnApplyReplicatedMessage(initialRequest, quotaContext);
      expect((ancestryApply.jsonRpcResponse.result.result as ReplicationApplyResult).kind).toBe('Applied');

      const updateApply = await handleDwnApplyReplicatedMessage(updateRequest, {
        ...quotaContext,
        dataStream: DataStream.fromBytes(updateData),
      });
      expect((updateApply.jsonRpcResponse.result.result as ReplicationApplyResult).kind).toBe('Applied');
      expect(await adminStore.getTenantStorageSize(alice.did)).toBe(updateData.length);

      const replay = await handleDwnApplyReplicatedMessage(initialRequest, {
        ...quotaContext,
        dataStream: DataStream.fromBytes(initialData),
      });

      expect(replay.jsonRpcResponse.error).toBeUndefined();
      expect(replay.jsonRpcResponse.result.result).toEqual({ kind: 'Superseded' });
      expect(await adminStore.getTenantStorageSize(alice.did)).toBe(updateData.length);
    } finally {
      await dwn.close();
      await adminStore.close();
    }
  });

  it('should confirm a displaced update after reaching the message-count quota', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const initialData = new Uint8Array([1]);
    const firstData = new Uint8Array([2]);
    const currentData = new Uint8Array([3]);
    const { recordsWrite: initialWrite } = await createRecordsWriteMessage(alice, { data: initialData });
    const firstUpdate = await RecordsWrite.createFrom({
      data                : firstData,
      messageTimestamp    : Time.createOffsetTimestamp({ seconds: 1 }, initialWrite.message.descriptor.messageTimestamp),
      recordsWriteMessage : initialWrite.message,
      signer              : Jws.createSigner(alice),
    });
    const currentWrite = await RecordsWrite.createFrom({
      data                : currentData,
      messageTimestamp    : Time.createOffsetTimestamp({ seconds: 1 }, firstUpdate.message.descriptor.messageTimestamp),
      recordsWriteMessage : firstUpdate.message,
      signer              : Jws.createSigner(alice),
    });
    const { dwn, dialect } = await getTestDwn();
    const adminStore = AdminStore.createFromDialect(dialect, 0);

    try {
      await TestDataGenerator.installDefaultTestModule(dwn, alice);
      for (const [write, data] of [
        [initialWrite, initialData],
        [firstUpdate, firstData],
        [currentWrite, currentData],
      ] as const) {
        expect(await dwn.applyReplicatedMessage(alice.did, write.message, {
          dataStream: DataStream.fromBytes(data),
        })).toEqual(expect.objectContaining({ kind: 'Applied' }));
      }

      const displacedCid = await Message.getCid(firstUpdate.message);
      expect(await dwn.storage.messageStore.get(alice.did, displacedCid)).toBeUndefined();
      const messageCount = await adminStore.getTenantMessageCount(alice.did);
      const request = createJsonRpcRequest(crypto.randomUUID(), 'dwn.applyReplicatedMessage', {
        includeMaterializationConfirmation : true,
        message                            : firstUpdate.toJSON(),
        target                             : alice.did,
      });
      let bodyCancelled = false;
      const replay = await handleDwnApplyReplicatedMessage(request, {
        dwn,
        adminStore,
        isLocalNodeAuthenticated : true,
        transport                : 'http',
        config                   : {
          quotaMaxMessages     : messageCount,
          quotaMaxStorageBytes : 0,
        } as any,
        dataStream: new ReadableStream<Uint8Array>({
          cancel(): void {
            bodyCancelled = true;
          },
        }),
      });

      expect(replay.jsonRpcResponse.error).toBeUndefined();
      expect(replay.jsonRpcResponse.result.result)
        .toEqual({ kind: 'Superseded', currentWriteMaterialized: true });
      expect(bodyCancelled).toBe(true);
      expect(await adminStore.getTenantMessageCount(alice.did)).toBe(messageCount);
    } finally {
      await dwn.close();
      await adminStore.close();
    }
  });

  it('should classify a data replay as superseded when an older tombstone won', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const data = new Uint8Array([1, 2, 3, 4]);
    const { recordsWrite } = await createRecordsWriteMessage(alice, { data });
    const recordsDelete = await RecordsDelete.create({
      messageTimestamp : Time.createOffsetTimestamp({ seconds: -60 }),
      recordId         : recordsWrite.message.recordId,
      signer           : Jws.createSigner(alice),
    });
    const writeRequest = createJsonRpcRequest(crypto.randomUUID(), 'dwn.applyReplicatedMessage', {
      message : recordsWrite.toJSON(),
      target  : alice.did,
    });
    const deleteRequest = createJsonRpcRequest(crypto.randomUUID(), 'dwn.applyReplicatedMessage', {
      message : recordsDelete.toJSON(),
      target  : alice.did,
    });
    const { dwn } = await getTestDwn();

    try {
      await TestDataGenerator.installDefaultTestModule(dwn, alice);
      const ancestryApply = await handleDwnApplyReplicatedMessage(writeRequest, {
        dwn,
        transport: 'http',
      });
      expect(ancestryApply.jsonRpcResponse.result.result).toEqual(expect.objectContaining({ kind: 'Applied' }));

      const deleteApply = await handleDwnApplyReplicatedMessage(deleteRequest, {
        dwn,
        transport: 'http',
      });
      expect((deleteApply.jsonRpcResponse.result.result as ReplicationApplyResult).kind).toBe('Applied');

      const replay = await handleDwnApplyReplicatedMessage(writeRequest, {
        dwn,
        transport  : 'http',
        dataStream : DataStream.fromBytes(data),
      });

      expect(replay.jsonRpcResponse.error).toBeUndefined();
      expect(replay.jsonRpcResponse.result.result).toEqual({ kind: 'Superseded' });
    } finally {
      await dwn.close();
    }
  });

  it('returns an internal JSON-RPC error for unexpected thrown errors', async () => {
    const requestId = crypto.randomUUID();
    const dwnRequest = createJsonRpcRequest(requestId, 'dwn.applyReplicatedMessage', {
      message: {
        descriptor: {
          interface : 'Modules',
          method    : 'Configure',
        },
      },
      target: 'did:key:abc1234',
    });
    const { dwn } = await getTestDwn();
    spyOn(dwn, 'applyReplicatedMessage').mockImplementation(() => {
      throw new Error('unexpected error');
    });
    const context: RequestContext = { dwn, transport: 'http' };

    const { jsonRpcResponse } = await handleDwnApplyReplicatedMessage(
      dwnRequest,
      context,
    );

    expect(jsonRpcResponse.error).toBeDefined();
    expect(jsonRpcResponse.error.code).toBe(JsonRpcErrorCodes.InternalError);
    expect(jsonRpcResponse.error.message).toBe('an unexpected error occurred while applying the replicated message');
    await dwn.close();
  });

  it('rejects oversized streaming replicated writes pre-dispatch while allowing exact-limit and dataless writes', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const oversizedData = new Uint8Array(16).fill(2);
    const { recordsWrite: oversizedWrite } = await createRecordsWriteMessage(alice, { data: oversizedData });
    const { recordsWrite: exactWrite, dataStream: exactStream } = await createRecordsWriteMessage(alice, { data: new Uint8Array(8).fill(5) });
    const { dwn } = await getTestDwn();
    await TestDataGenerator.installDefaultTestModule(dwn, alice);
    const applySpy = spyOn(dwn, 'applyReplicatedMessage');
    const spy = createSpyByteStream([oversizedData]);

    const rejected = await handleDwnApplyReplicatedMessage(
      createJsonRpcRequest('rep-over', 'dwn.applyReplicatedMessage', {
        message : oversizedWrite.toJSON(),
        target  : alice.did,
      }),
      { dwn, transport: 'http', dataStream: spy.stream, config: { maxRecordDataSize: 8 } as any },
    );
    expect(rejected.httpStatus).toBe(400);
    expect(rejected.jsonRpcResponse.error?.code).toBe(JsonRpcErrorCodes.InvalidParams);
    expect(rejected.jsonRpcResponse.error?.message).toContain('exceeds max record data size');
    expect(applySpy).toHaveBeenCalledTimes(0);
    expect(spy.getPulls()).toBe(0);
    expect(spy.isCancelled()).toBe(true);

    // Dataless ancestry-only write above the lowered limit remains unaffected.
    const dataless = await handleDwnApplyReplicatedMessage(
      createJsonRpcRequest('rep-dataless', 'dwn.applyReplicatedMessage', {
        message : oversizedWrite.toJSON(),
        target  : alice.did,
      }),
      { dwn, transport: 'http', config: { maxRecordDataSize: 8 } as any },
    );
    expect(dataless.jsonRpcResponse.error).toBeUndefined();
    expect(dataless.jsonRpcResponse.result.result).toEqual(expect.objectContaining({ kind: 'Applied', ancestryOnly: true }));

    // Exact-limit streaming write succeeds.
    const exact = await handleDwnApplyReplicatedMessage(
      createJsonRpcRequest('rep-exact', 'dwn.applyReplicatedMessage', {
        message : exactWrite.toJSON(),
        target  : alice.did,
      }),
      { dwn, transport: 'http', dataStream: exactStream, config: { maxRecordDataSize: 8 } as any },
    );
    expect(exact.jsonRpcResponse.error).toBeUndefined();
    expect(exact.jsonRpcResponse.result.result).toEqual(expect.objectContaining({ kind: 'Applied' }));
    await dwn.close();
  });

  it('rejects malformed params shapes with InvalidParams before inspecting message properties', async () => {
    const { dwn } = await getTestDwn();
    const context: RequestContext = { dwn, transport: 'http' };

    for (const badParams of [undefined, null, [], {}, { target: 'did:key:a' }, { target: 'did:key:a', message: null }, { target: 'did:key:a', message: {} }]) {
      const { jsonRpcResponse, httpStatus } = await handleDwnApplyReplicatedMessage(
        createJsonRpcRequest('rep-bad', 'dwn.applyReplicatedMessage', badParams),
        context,
      );
      expect(httpStatus).toBe(400);
      expect(jsonRpcResponse.id).toBe('rep-bad');
      expect(jsonRpcResponse.error?.code).toBe(JsonRpcErrorCodes.InvalidParams);
    }
    await dwn.close();
  });

  it('cancels the capped inbound data stream when dwn.applyReplicatedMessage throws mid-read', async () => {
    const alice = await TestDataGenerator.generateDidKeyPersona();
    const { recordsWrite } = await createRecordsWriteMessage(alice, { data: new Uint8Array([1, 2, 3, 4]) });
    const { dwn } = await getTestDwn();
    const spy = createSpyByteStream([new Uint8Array([1, 2]), new Uint8Array([3, 4])]);

    spyOn(dwn, 'applyReplicatedMessage').mockImplementation(async (_target, _message, options) => {
      const reader = options!.dataStream!.getReader();
      await reader.read();
      reader.releaseLock();
      throw new Error('simulated replicated mid-read failure');
    });

    const { jsonRpcResponse } = await handleDwnApplyReplicatedMessage(
      createJsonRpcRequest('rep-mid-read-err', 'dwn.applyReplicatedMessage', {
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
