import type { ContextRecordsApi } from '../src/typed-enbox.js';
import type { DwnSubscriptionMessage } from '@enbox/dwn-clients';
import type { ModuleDefinition } from '@enbox/dwn-sdk-js';
import type { Record } from '../src/record.js';
import type { DwnApi, RecordsQueryRequest, RecordsQueryResponse } from '../src/dwn-api.js';

import sinon from 'sinon';
import { describe, expect, it } from 'bun:test';

import { DateSort } from '@enbox/dwn-sdk-js';
import { DwnInterface } from '@enbox/agent';
import { Poller } from '@enbox/dwn-sdk-js/testing';

import { createEnboxTestContext } from '../src/testing.js';
import { defineApplicationManifest } from '../src/application-manifest.js';
import { defineModule } from '../src/define-module.js';
import { DwnResponseError } from '../src/dwn-response-error.js';
import { recordCodecs } from '../src/record-codec.js';
import { TypedEnbox } from '../src/typed-enbox.js';

const definition = {
  module    : 'https://example.com/modules/typed-record-subscription',
  published : true,
  types     : {
    note: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://example.com/schemas/subscribed-note',
    },
    label: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://example.com/schemas/subscribed-label',
    },
    ignored: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://example.com/schemas/subscribed-ignored',
    },
  },
  structure: { ignored: {}, label: {}, note: {} },
} as const satisfies ModuleDefinition;

const module = defineModule({ definition : definition, codecs     : {
  ignored : recordCodecs.json<{ value: string }>(),
  label   : recordCodecs.json<{ text: string }>(),
  note    : recordCodecs.json<{ title: string }>(),
} });
const application = defineApplicationManifest({ modules: [module] } as const);

function testRecord(
  id: string,
  timestamp: string,
  options: { deleted?: boolean; path?: 'label' | 'note' } = {},
): Record {
  const path = options.path ?? 'note';
  const message = options.deleted === true
    ? {
      descriptor: {
        interface        : 'Records',
        method           : 'Delete',
        messageTimestamp : timestamp,
        recordId         : id,
      },
    }
    : {
      recordId   : id,
      contextId  : id,
      descriptor : {
        interface        : 'Records',
        method           : 'Write',
        dataCid          : `data-${id}-${timestamp}`,
        dataFormat       : 'application/json',
        dataSize         : 1,
        dateCreated      : timestamp,
        messageTimestamp : timestamp,
        module           : definition.module,
        modulePath       : path,
      },
    };
  return {
    deleted    : options.deleted === true,
    id,
    modulePath : path,
    rawMessage : message,
  } as Record;
}

function queryReply(
  records: Record[],
  cursor?: { messageCid: string; value: string },
): RecordsQueryResponse {
  return { status: { code: 200, detail: 'OK' }, records, cursor };
}

function event(): DwnSubscriptionMessage {
  return { type: 'event' } as DwnSubscriptionMessage;
}

function contextRecords(dwn: DwnApi): ContextRecordsApi<
  typeof definition,
  typeof module.codecs,
  'note'
> {
  return new TypedEnbox(dwn, module, {
    context: {
      contextId    : 'noteContext',
      modulePath   : 'note',
      allowedPaths : new Set(['note']),
    },
  }).records as unknown as ContextRecordsApi<typeof definition, typeof module.codecs, 'note'>;
}

describe('typed record subscriptions', () => {
  it('requires context scope for initial replay', async () => {
    const notes = new TypedEnbox({} as DwnApi, module);
    const subscribe = notes.records.subscribe as unknown as (...args: unknown[]) => Promise<unknown>;

    await expect(subscribe('note', { initial: true }, (): void => {}))
      .rejects.toThrow('initial replay requires a context-bound records surface');
  });

  it('scopes ordinary subscriptions to their caller and closes a late handle', async () => {
    const firstClose = sinon.stub().resolves();
    const lateClose = sinon.stub().resolves();
    let finishOpening!: (reply: unknown) => void;
    const pendingReply = new Promise(resolve => { finishOpening = resolve; });
    const subscribeRecordFrames = sinon.stub();
    subscribeRecordFrames.onFirstCall().resolves({
      status       : { code: 200, detail: 'OK' },
      subscription : { id: 'first', close: firstClose },
    });
    subscribeRecordFrames.onSecondCall().returns(pendingReply);
    const typed = new TypedEnbox({
      connectedDid      : 'did:example:alice',
      followedContextId : undefined,
      followedSourceId  : undefined,
      recordTenantDid   : 'did:example:alice',
      subscribeRecordFrames,
    } as unknown as DwnApi, module);
    (typed as unknown as { _configured: boolean })._configured = true;

    const activeController = new AbortController();
    const active = await typed.records.subscribe(
      'note',
      { signal: activeController.signal },
      (): void => {},
    );
    activeController.abort(new Error('stream hidden'));
    await Poller.pollUntilSuccessOrTimeout(async (): Promise<void> => {
      expect(firstClose.calledOnce).toBe(true);
    });
    await active.close();
    expect(firstClose.calledOnce).toBe(true);

    const openingController = new AbortController();
    const opening = typed.records.subscribe(
      'note',
      { signal: openingController.signal },
      (): void => {},
    );
    await Poller.pollUntilSuccessOrTimeout(async (): Promise<void> => {
      expect(subscribeRecordFrames.calledTwice).toBe(true);
    });
    const reason = new Error('route changed');
    openingController.abort(reason);
    await expect(opening).rejects.toBe(reason);

    finishOpening({
      status       : { code: 200, detail: 'OK' },
      subscription : { id: 'late', close: lateClose },
    });
    await Poller.pollUntilSuccessOrTimeout(async (): Promise<void> => {
      expect(lateClose.calledOnce).toBe(true);
    });
  });

  it('hands paginated initial records to one live stream without missing overlap', async () => {
    const first = testRecord('first', '2026-01-01T00:00:00.000000Z');
    const current = testRecord('mutable', '2026-01-01T00:00:02.000000Z');
    const secondPage = testRecord('second-page', '2026-01-01T00:00:03.000000Z');
    const live = testRecord('live', '2026-01-01T00:00:04.000000Z');
    const deletedFirst = testRecord('first', '2026-01-01T00:00:05.000000Z', { deleted: true });
    const afterHandoff = testRecord('after', '2026-01-01T00:00:06.000000Z');
    const duringDrain = testRecord('during-drain', '2026-01-01T00:00:07.000000Z');
    const close = sinon.stub().resolves();
    const order: string[] = [];
    const queries: RecordsQueryRequest[] = [];
    const received: Array<{ id: string; type: 'delete' | 'write' }> = [];
    let deliver!: (message: DwnSubscriptionMessage, record?: Record) => void | Promise<void>;
    let duringDrainDelivery: Promise<void> | undefined;
    let queryCalls = 0;
    const dwn = {
      connectedDid      : 'did:example:alice',
      followedContextId : undefined,
      followedSourceId  : undefined,
      recordTenantDid   : 'did:example:alice',
      records           : {
        query: async (request: RecordsQueryRequest): Promise<RecordsQueryResponse> => {
          queryCalls += 1;
          queries.push(request);
          order.push(`query-${queryCalls}`);
          if (queryCalls === 1) {
            return queryReply([first, current], { messageCid: 'page-1', value: 'cursor-1' });
          }
          await deliver(event(), live);
          await deliver(event(), deletedFirst);
          return queryReply([secondPage]);
        },
      },
      subscribeRecordFrames: async (
        _request: { paths: readonly string[]; module: string },
        handler: typeof deliver,
      ) => {
        order.push('subscribe');
        deliver = handler;
        await deliver(event(), current);
        return {
          status       : { code: 200, detail: 'OK' },
          subscription : { id: 'initial-live', close },
        };
      },
    } as unknown as DwnApi;
    const records = contextRecords(dwn);

    const subscription = await records.subscribe('note', { initial: true }, async (change): Promise<void> => {
      if (change.type === 'error') {
        throw change.error;
      }
      order.push(`${change.type}-${change.record.id}`);
      received.push({ id: change.record.id, type: change.type });
      if (change.record.id === 'live') {
        duringDrainDelivery = Promise.resolve(deliver(event(), duringDrain));
      }
    });
    await duringDrainDelivery;

    expect(order).toEqual([
      'subscribe',
      'query-1',
      'write-first',
      'write-mutable',
      'query-2',
      'write-second-page',
      'write-mutable',
      'write-live',
      'delete-first',
      'write-during-drain',
    ]);
    expect(received).toEqual([
      { id: 'first', type: 'write' },
      { id: 'mutable', type: 'write' },
      { id: 'second-page', type: 'write' },
      { id: 'mutable', type: 'write' },
      { id: 'live', type: 'write' },
      { id: 'first', type: 'delete' },
      { id: 'during-drain', type: 'write' },
    ]);
    expect(queries).toHaveLength(2);
    expect(queries[0]).toMatchObject({
      dateSort   : DateSort.CreatedAscending,
      pagination : { limit: 100 },
    });
    expect(queries[1]).toMatchObject({
      dateSort   : DateSort.CreatedAscending,
      pagination : {
        cursor : { messageCid: 'page-1', value: 'cursor-1' },
        limit  : 100,
      },
    });

    await deliver(event(), afterHandoff);
    expect(received.at(-1)).toEqual({ id: 'after', type: 'write' });
    await subscription.close();
    expect(close.calledOnce).toBe(true);
  });

  it('finishes the fixed handoff while sustained live writes remain ordered behind it', async () => {
    const overlap = testRecord('overlap', '2026-01-01T00:00:00.000000Z');
    const close = sinon.stub().resolves();
    const pendingDeliveries: Promise<void>[] = [];
    const received: string[] = [];
    let releaseLive!: () => void;
    let reportLiveStarted!: () => void;
    const liveGate = new Promise<void>(resolve => {
      releaseLive = resolve;
    });
    const liveStarted = new Promise<void>(resolve => {
      reportLiveStarted = resolve;
    });
    let deliver!: (message: DwnSubscriptionMessage, record?: Record) => void | Promise<void>;
    let keepWriting = true;
    let sequence = 0;
    const dwn = {
      connectedDid          : 'did:example:alice',
      followedContextId     : undefined,
      followedSourceId      : undefined,
      recordTenantDid       : 'did:example:alice',
      records               : { query: async (): Promise<RecordsQueryResponse> => queryReply([]) },
      subscribeRecordFrames : async (
        _request: { paths: readonly string[]; module: string },
        handler: typeof deliver,
      ) => {
        deliver = handler;
        await deliver(event(), overlap);
        return {
          status       : { code: 200, detail: 'OK' },
          subscription : { id: 'fixed-handoff', close },
        };
      },
    } as unknown as DwnApi;
    const records = contextRecords(dwn);

    const opening = records.subscribe('note', { initial: true }, async (change): Promise<void> => {
      if (change.type === 'error') {
        throw change.error;
      }
      received.push(change.record.id);
      if (keepWriting) {
        sequence += 1;
        const id = `live-${sequence}`;
        pendingDeliveries.push(Promise.resolve(deliver(
          event(),
          testRecord(id, `2026-01-01T00:00:01.${String(sequence).padStart(6, '0')}Z`),
        )));
      }
      if (change.record.id === 'live-1') {
        reportLiveStarted();
        await liveGate;
      }
    });

    const [subscription] = await Promise.all([opening, liveStarted]);
    keepWriting = false;
    expect(received).toEqual(['overlap', 'live-1']);
    releaseLive();
    await Promise.all(pendingDeliveries);
    expect(received).toEqual(['overlap', 'live-1', 'live-2']);
    await subscription.close();
  });

  it('closes and rejects an initial subscription whose overlap exceeds its bound', async () => {
    const close = sinon.stub().resolves();
    const dwn = {
      connectedDid          : 'did:example:alice',
      followedContextId     : undefined,
      followedSourceId      : undefined,
      recordTenantDid       : 'did:example:alice',
      records               : { query: async (): Promise<RecordsQueryResponse> => queryReply([]) },
      subscribeRecordFrames : async (
        _request: { paths: readonly string[]; module: string },
        handler: (message: DwnSubscriptionMessage, record?: Record) => void | Promise<void>,
      ) => {
        for (let index = 0; index <= 1_000; index++) {
          await handler(event(), testRecord(`overlap-${index}`, '2026-01-01T00:00:00.000000Z'));
        }
        return {
          status       : { code: 200, detail: 'OK' },
          subscription : { id: 'overflow', close },
        };
      },
    } as unknown as DwnApi;
    const records = contextRecords(dwn);

    await expect(records.subscribe('note', { initial: true }, (): void => {}))
      .rejects.toThrow('initial replay exceeded the 1000-change overlap limit');
    expect(close.calledOnce).toBe(true);
  });

  it('uses an operation signal to close and cancel an initial replay', async () => {
    const buffered = testRecord('buffered-before-cancel', '2026-01-01T00:00:00.000000Z');
    const close = sinon.stub().resolves();
    const query = sinon.stub();
    const received: string[] = [];
    let resolveQuery!: (reply: RecordsQueryResponse) => void;
    const queryResult = new Promise<RecordsQueryResponse>(resolve => {
      resolveQuery = resolve;
    });
    query.returns(queryResult);
    const dwn = {
      connectedDid          : 'did:example:alice',
      followedContextId     : undefined,
      followedSourceId      : undefined,
      recordTenantDid       : 'did:example:alice',
      records               : { query },
      subscribeRecordFrames : async (
        _request: { paths: readonly string[]; module: string },
        handler: (message: DwnSubscriptionMessage, record?: Record) => void | Promise<void>,
      ) => {
        await handler(event(), buffered);
        return {
          status       : { code: 200, detail: 'OK' },
          subscription : { id: 'cancelled-replay', close },
        };
      },
    } as unknown as DwnApi;
    const records = contextRecords(dwn);
    const controller = new AbortController();
    const opening = records.subscribe('note', { initial: true, signal: controller.signal }, change => {
      if (change.type !== 'error') {
        received.push(change.record.id);
      }
    });

    await Poller.pollUntilSuccessOrTimeout(async (): Promise<void> => {
      expect(query.calledOnce).toBe(true);
    });
    controller.abort(new Error('initial replay superseded'));
    await Poller.pollUntilSuccessOrTimeout(async (): Promise<void> => {
      expect(close.calledOnce).toBe(true);
    });
    await expect(opening).rejects.toThrow('initial replay superseded');
    expect(received).toEqual([]);
    resolveQuery(queryReply([]));
    expect((await records.query('note')).records).toEqual([]);
  });

  it('releases each opening abort race during a long initial replay', async () => {
    const close = sinon.stub().resolves();
    const initial = Array.from({ length: 150 }, (_, index) =>
      testRecord(`initial-${index}`, `2026-01-01T00:00:00.${String(index).padStart(6, '0')}Z`));
    const dwn = {
      connectedDid          : 'did:example:alice',
      followedContextId     : undefined,
      followedSourceId      : undefined,
      recordTenantDid       : 'did:example:alice',
      records               : { query: async (): Promise<RecordsQueryResponse> => queryReply(initial) },
      subscribeRecordFrames : async () => ({
        status       : { code: 200, detail: 'OK' },
        subscription : { id: 'long-initial-replay', close },
      }),
    } as unknown as DwnApi;
    const records = contextRecords(dwn);
    const controller = new AbortController();
    const addAbort = sinon.spy(AbortSignal.prototype, 'addEventListener');
    const removeAbort = sinon.spy(AbortSignal.prototype, 'removeEventListener');

    try {
      const subscription = await records.subscribe('note', { initial: true, signal: controller.signal }, (): void => {});
      await subscription.close();

      expect(addAbort.callCount).toBeGreaterThan(initial.length);
      expect(removeAbort.callCount).toBe(addAbort.callCount);
    } finally {
      addAbort.restore();
      removeAbort.restore();
    }
  });

  it('closes the live subscription when initial replay fails', async () => {
    const close = sinon.stub().resolves();
    const dwn = {
      connectedDid      : 'did:example:alice',
      followedContextId : undefined,
      followedSourceId  : undefined,
      recordTenantDid   : 'did:example:alice',
      records           : {
        query: async (): Promise<RecordsQueryResponse> => ({
          status  : { code: 500, detail: 'query failed' },
          records : [],
        }),
      },
      subscribeRecordFrames: async () => ({
        status       : { code: 200, detail: 'OK' },
        subscription : { id: 'initial-failure', close },
      }),
    } as unknown as DwnApi;
    const records = contextRecords(dwn);

    await expect(records.subscribe('note', { initial: true }, (): void => {}))
      .rejects.toBeInstanceOf(DwnResponseError);
    expect(close.calledOnce).toBe(true);
  });

  it('closes and rejects when the initial replay listener rejects', async () => {
    const initial = testRecord('initial', '2026-01-01T00:00:00.000000Z');
    const close = sinon.stub().resolves();
    const dwn = {
      connectedDid          : 'did:example:alice',
      followedContextId     : undefined,
      followedSourceId      : undefined,
      recordTenantDid       : 'did:example:alice',
      records               : { query: async (): Promise<RecordsQueryResponse> => queryReply([initial]) },
      subscribeRecordFrames : async () => ({
        status       : { code: 200, detail: 'OK' },
        subscription : { id: 'initial-listener-failure', close },
      }),
    } as unknown as DwnApi;
    const records = contextRecords(dwn);
    const failure = new Error('initial listener failed');
    const listener = sinon.stub().rejects(failure);

    await expect(records.subscribe('note', { initial: true }, listener)).rejects.toBe(failure);
    expect(listener.calledOnce).toBe(true);
    expect(close.calledOnce).toBe(true);
  });

  it('closes a live subscription after its listener rejects', async () => {
    const close = sinon.stub().resolves();
    let deliver!: (message: DwnSubscriptionMessage, record?: Record) => void | Promise<void>;
    const dwn = {
      connectedDid          : 'did:example:alice',
      followedContextId     : undefined,
      followedSourceId      : undefined,
      recordTenantDid       : 'did:example:alice',
      subscribeRecordFrames : async (
        _request: { paths: readonly string[]; module: string },
        handler: typeof deliver,
      ) => {
        deliver = handler;
        return {
          status       : { code: 200, detail: 'OK' },
          subscription : { id: 'listener-failure', close },
        };
      },
    } as unknown as DwnApi;
    const records = contextRecords(dwn);
    const listener = sinon.stub().onFirstCall().rejects(new Error('listener failed'));

    const subscription = await records.subscribe('note', listener);
    await deliver(event(), testRecord('first', '2026-01-01T00:00:00.000000Z'));
    await deliver(event(), testRecord('second', '2026-01-01T00:00:01.000000Z'));

    expect(listener.calledOnce).toBe(true);
    expect(close.calledOnce).toBe(true);
    await subscription.close();
    expect(close.calledOnce).toBe(true);
  });

  it('delivers one path-discriminated stream without re-reading inline payloads', async () => {
    const context = await createEnboxTestContext({ application });
    const processRequest = sinon.spy(context.enbox.agent, 'processDwnRequest');

    try {
      const notes = context.enbox.using(module);
      await expect(notes.records.subscribe([], (): void => {})).rejects.toThrow(
        'at least one module path is required',
      );
      await notes.records.create('note', { data: { title: 'existing snapshot' } });
      const changes: Array<{ id: string; path: 'label' | 'note'; value?: string; type: 'write' | 'delete' }> = [];

      const subscription = await notes.records.subscribe(['note', 'label'], async (event): Promise<void> => {
        if (event.type === 'error') {
          throw event.error;
        }
        changes.push(event.type === 'delete'
          ? { id: event.record.id, path: event.path, type: event.type }
          : {
            id    : event.record.id,
            path  : event.path,
            type  : event.type,
            value : event.path === 'note'
              ? (await event.record.value()).title
              : (await event.record.value()).text,
          });
      });

      expect(changes).toEqual([]);
      const subscribeRequest = processRequest.getCalls().find(
        call => call.args[0].messageType === DwnInterface.MessagesSubscribe,
      )!.args[0];
      expect(subscribeRequest).toMatchObject({
        messageParams: {
          filters: [
            { interface: 'Records', module: definition.module, modulePath: 'note' },
            { interface: 'Records', module: definition.module, modulePath: 'label' },
          ],
        },
        target: context.session.did,
      });

      const created = await notes.records.create('note', { data: { title: 'live frame' } });
      const label = await notes.records.create('label', { data: { text: 'live label' } });
      await notes.records.create('ignored', { data: { value: 'not subscribed' } });
      await Poller.pollUntilSuccessOrTimeout(async () => {
        expect(changes).toContainEqual({ id: created.id, path: 'note', type: 'write', value: 'live frame' });
        expect(changes).toContainEqual({ id: label.id, path: 'label', type: 'write', value: 'live label' });
      });
      expect(changes).toHaveLength(2);

      await created.delete();
      await Poller.pollUntilSuccessOrTimeout(async () => {
        expect(changes).toContainEqual({ id: created.id, path: 'note', type: 'delete' });
      });
      expect(processRequest.getCalls().some((call): boolean =>
        call.args[0].messageType === DwnInterface.RecordsRead
        && call.args[0].messageParams.filter.recordId === created.id
      )).toBe(false);

      await subscription.close();
    } finally {
      processRequest.restore();
      await context.close();
    }
  });

  it('isolates scoped context subscriptions and binds default execution confinement', async () => {
    const notebookDefinition = {
      module    : 'https://example.com/modules/scoped-context-subscription',
      published : true,
      types     : {
        notebook: {
          dataFormats : ['application/json'],
          schema      : 'https://example.com/schemas/scoped-notebook',
        },
        page: {
          dataFormats        : ['application/json'],
          encryptionRequired : true,
          schema             : 'https://example.com/schemas/scoped-page',
        },
      },
      structure: {
        notebook: {
          page: {},
        },
      },
    } as const satisfies ModuleDefinition;
    const notebookModule = defineModule({
      definition : notebookDefinition,
      codecs     : {
        notebook : recordCodecs.json<{ name: string }>(),
        page     : recordCodecs.json<{ body: string }>(),
      },
    });
    const scopedApp = defineApplicationManifest({ modules: [notebookModule] } as const);
    const context = await createEnboxTestContext({ application: scopedApp });

    try {
      const notebooks = context.enbox.using(notebookModule);
      const nbA = await notebooks.records.create('notebook', { data: { name: 'Notebook A' } });
      const nbB = await notebooks.records.create('notebook', { data: { name: 'Notebook B' } });
      const scopedA = notebooks.scope({
        allowedPaths : new Set(['notebook', 'notebook/page']),
        contextId    : nbA.contextId!,
        contextPath  : 'notebook',
      });
      const scopedB = notebooks.scope({
        allowedPaths : new Set(['notebook', 'notebook/page']),
        contextId    : nbB.contextId!,
        contextPath  : 'notebook',
      });

      const initialA = await scopedA.create('notebook/page', {
        data            : { body: 'initial A' },
        parentContextId : nbA.contextId,
      });
      await scopedB.create('notebook/page', {
        data            : { body: 'initial B' },
        parentContextId : nbB.contextId,
      });

      const observedA: Array<{ body?: string; id: string; type: 'delete' | 'write' }> = [];
      const subscription = await scopedA.subscribe(
        'notebook/page',
        { initial: true },
        async (change): Promise<void> => {
          if (change.type === 'error') {
            throw change.error;
          }
          observedA.push({
            body : change.type === 'write' ? (await change.record.value()).body : undefined,
            id   : change.record.id,
            type : change.type,
          });
        },
      );

      expect(observedA).toEqual([{ body: 'initial A', id: initialA.id, type: 'write' }]);

      await scopedB.create('notebook/page', {
        data            : { body: 'live B' },
        parentContextId : nbB.contextId,
      });
      const liveA = await scopedA.create('notebook/page', {
        data            : { body: 'live A' },
        parentContextId : nbA.contextId,
      });

      await Poller.pollUntilSuccessOrTimeout(async (): Promise<void> => {
        expect(observedA).toEqual([
          { body: 'initial A', id: initialA.id, type: 'write' },
          { body: 'live A', id: liveA.id, type: 'write' },
        ]);
      });

      const untypedQuery = scopedA.query as unknown as (
        path: string,
        request: { from?: string },
      ) => Promise<unknown>;
      await expect(untypedQuery('notebook/page', { from: 'did:example:foreign' })).rejects.toThrow(
        'Context-bound operations cannot target another tenant.',
      );

      await subscription.close();
    } finally {
      await context.close();
    }
  });
});
