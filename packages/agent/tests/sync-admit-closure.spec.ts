import type { ReplicationApplyResult } from '@enbox/dwn-sdk-js';

import type { AdmitOutcome } from '../src/sync-admit-closure.js';

import sinon from 'sinon';

import { TestDataGenerator } from '@enbox/dwn-sdk-js/testing';
import { afterEach, describe, expect, it } from 'bun:test';
import { DwnErrorCode, Encoder, ENCRYPTION_CONTROL_AUDIENCE_PATH, Message, Time } from '@enbox/dwn-sdk-js';

import { admitClosure } from '../src/sync-admit-closure.js';
import { DwnInterface } from '../src/types/dwn.js';
import { SyncWorkInterruptedError } from '../src/sync-messages.js';

/** CIDs of freshly-applied entries, in admission order ([] for non-admitted outcomes). */
function freshCidsOf(outcome: AdmitOutcome): string[] {
  return outcome.kind === 'admitted' ? outcome.appliedEntries.map(entry => entry.messageCid) : [];
}

describe('admitClosure', () => {
  afterEach(() => {
    sinon.restore();
  });

  function createMockAgent(): any {
    return {
      agentDid          : 'did:example:agent',
      processDwnRequest : sinon.stub().resolves({ message: { descriptor: { interface: 'Messages', method: 'Read' } } }),
      dwn               : {
        isRemoteMode           : true,
        processRequest         : sinon.stub().resolves({ message: { descriptor: { interface: 'Records', method: 'Query' } } }),
        applyReplicatedMessage : sinon.stub(),
      },
      rpc: {
        sendDwnRequest: sinon.stub(),
      },
    };
  }

  function streamFromBytes(bytes: Uint8Array): ReadableStream<Uint8Array> {
    return new Blob([bytes]).stream();
  }

  async function readStreamBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let totalLength = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) { break; }
        chunks.push(value);
        totalLength += value.length;
      }
    } finally {
      reader.releaseLock();
    }

    const bytes = new Uint8Array(totalLength);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return bytes;
  }

  it('fetches a missing initial write and retries the root in dependency order', async () => {
    const module = 'https://example.com/module';
    const initial = await TestDataGenerator.generateRecordsWrite({ module });
    await Time.minimalSleep();
    const update = await TestDataGenerator.generateFromRecordsWrite({
      author        : initial.author,
      existingWrite : initial.recordsWrite,
    });
    const rootCid = await Message.getCid(update.message);
    const agent = createMockAgent();

    agent.rpc.sendDwnRequest.resolves({
      status  : { code: 200 },
      entries : [{ ...initial.message }],
    });
    agent.dwn.applyReplicatedMessage
      .onFirstCall().resolves({
        kind    : 'Incomplete',
        missing : [{ type: 'InitialWrite', recordId: initial.message.recordId, module }],
      })
      .onSecondCall().resolves({ kind: 'Applied' })
      .onThirdCall().resolves({ kind: 'Applied' });

    const outcome = await admitClosure(rootCid, {
      did        : 'did:example:alice',
      dwnUrl     : 'https://dwn.example.com',
      agent,
      prefetched : [{ message: update.message }],
    });

    const initialCid = await Message.getCid(initial.message);
    expect(outcome).toMatchObject({ kind: 'admitted', handledCids: [initialCid, rootCid] });
    expect(freshCidsOf(outcome)).toEqual([initialCid, rootCid]);
    expect(agent.dwn.applyReplicatedMessage.callCount).toBe(3);
    expect(agent.dwn.applyReplicatedMessage.secondCall.args[1]).toEqual(initial.message);
    expect(agent.dwn.applyReplicatedMessage.thirdCall.args[1]).toEqual(update.message);
  });

  it('cancels a root body opened before a missing dependency is retried', async () => {
    const module = 'https://example.com/stream-cleanup';
    const parent = await TestDataGenerator.generateRecordsWrite({
      data       : new Uint8Array([1]),
      module,
      modulePath : 'parent',
    });
    const child = await TestDataGenerator.generateRecordsWrite({
      author          : parent.author,
      data            : new Uint8Array([2]),
      parentContextId : parent.message.contextId,
      module,
      modulePath      : 'parent/child',
    });
    const parentCid = await Message.getCid(parent.message);
    const childCid = await Message.getCid(child.message);
    const cancelUnusedBody = sinon.spy();
    const unusedBody = new ReadableStream<Uint8Array>({ cancel: cancelUnusedBody }, { highWaterMark: 0 });
    const childBodyFactory = sinon.stub();
    childBodyFactory.onFirstCall().resolves(unusedBody);
    childBodyFactory.onSecondCall().resolves(streamFromBytes(child.dataBytes!));
    const agent = createMockAgent();

    agent.rpc.sendDwnRequest.resolves({
      status : { code: 200 },
      entry  : {
        message : parent.message,
        data    : streamFromBytes(parent.dataBytes!),
      },
    });
    let parentMissing = true;
    agent.dwn.applyReplicatedMessage.callsFake(async (
      _tenant: string,
      message: unknown,
      options: { dataStream: ReadableStream<Uint8Array> },
    ): Promise<ReplicationApplyResult> => {
      if (message === child.message && parentMissing) {
        parentMissing = false;
        return {
          kind    : 'Incomplete',
          missing : [{ type: 'Parent', recordId: parent.message.recordId, messageCid: parentCid, module }],
        };
      }
      await readStreamBytes(options.dataStream);
      return { kind: 'Applied' };
    });

    const outcome = await admitClosure(childCid, {
      did        : child.author.did,
      dwnUrl     : 'https://dwn.example.com',
      agent,
      prefetched : [{
        dataStreamFactory : childBodyFactory,
        isLatestBaseState : true,
        message           : child.message,
      }],
    });

    expect(outcome).toMatchObject({ kind: 'admitted', handledCids: [parentCid, childCid] });
    expect(childBodyFactory.calledTwice).toBe(true);
    expect(cancelUnusedBody.calledOnce).toBe(true);
  });

  it('cancels a fetched dependency body when interrupted before its admission pass', async () => {
    const module = 'https://example.com/interrupted-dependency';
    const root = await TestDataGenerator.generateRecordsWrite({ module });
    const dependency = await TestDataGenerator.generateRecordsWrite({
      data: new Uint8Array([4, 5, 6]),
      module,
    });
    const rootCid = await Message.getCid(root.message);
    const cancelDependencyBody = sinon.spy();
    const dependencyBody = new ReadableStream<Uint8Array>(
      { cancel: cancelDependencyBody },
      { highWaterMark: 0 },
    );
    const agent = createMockAgent();
    let interrupted = false;

    agent.rpc.sendDwnRequest.callsFake(async () => {
      interrupted = true;
      return {
        status : { code: 200 },
        entry  : { recordsWrite: dependency.message, data: dependencyBody },
      };
    });
    agent.dwn.applyReplicatedMessage.resolves({
      kind    : 'Incomplete',
      missing : [{
        type     : 'RecordData',
        dataCid  : dependency.message.descriptor.dataCid,
        module,
        recordId : dependency.message.recordId,
      }],
    });

    await expect(admitClosure(rootCid, {
      did            : root.author.did,
      dwnUrl         : 'https://dwn.example.com',
      agent,
      prefetched     : [{ message: root.message }],
      shouldContinue : (): boolean => !interrupted,
    })).rejects.toBeInstanceOf(SyncWorkInterruptedError);

    expect(agent.dwn.applyReplicatedMessage.calledOnce).toBe(true);
    expect(cancelDependencyBody.calledOnce).toBe(true);
  });

  it('defers missing dependencies without remote reads during page intake', async () => {
    const module = 'https://example.com/module';
    const initial = await TestDataGenerator.generateRecordsWrite({ module });
    await Time.minimalSleep();
    const update = await TestDataGenerator.generateFromRecordsWrite({
      author        : initial.author,
      existingWrite : initial.recordsWrite,
    });
    const rootCid = await Message.getCid(update.message);
    const agent = createMockAgent();
    agent.dwn.applyReplicatedMessage.resolves({
      kind    : 'Incomplete',
      missing : [{ type: 'InitialWrite', recordId: initial.message.recordId, module }],
    });

    const outcome = await admitClosure(rootCid, {
      agent,
      did             : 'did:example:alice',
      dwnUrl          : 'https://dwn.example.com',
      prefetched      : [{ message: update.message, verifiedMessageCid: rootCid }],
      remoteHydration : 'defer',
    });

    expect(outcome).toMatchObject({ kind: 'deferred', rootCid });
    expect(agent.dwn.applyReplicatedMessage.calledOnce).toBe(true);
    expect(agent.dwn.processRequest.notCalled).toBe(true);
    expect(agent.rpc.sendDwnRequest.notCalled).toBe(true);
  });

  it('reports duplicate and superseded applies as admitted but not fresh', async () => {
    const write = await TestDataGenerator.generateRecordsWrite({ module: 'https://example.com/module' });
    const rootCid = await Message.getCid(write.message);
    const agent = createMockAgent();
    agent.dwn.applyReplicatedMessage.resolves({ kind: 'Duplicate' });

    const outcome = await admitClosure(rootCid, {
      did        : 'did:example:alice',
      dwnUrl     : 'https://dwn.example.com',
      agent,
      prefetched : [{ message: write.message }],
    });

    expect(outcome).toMatchObject({ kind: 'admitted', handledCids: [rootCid] });
    expect(outcome.kind === 'admitted' ? outcome.rootResult : undefined).toEqual({ kind: 'Duplicate' });
    expect(freshCidsOf(outcome)).toEqual([]);
  });

  it('marks a remotely sourced CID before applying it to the local DWN', async () => {
    const write = await TestDataGenerator.generateRecordsWrite({ module: 'https://example.com/module' });
    const rootCid = await Message.getCid(write.message);
    const agent = createMockAgent();
    const order: string[] = [];
    agent.dwn.applyReplicatedMessage.callsFake(async (): Promise<{ kind: 'Applied' }> => {
      order.push('apply');
      return { kind: 'Applied' };
    });

    const outcome = await admitClosure(rootCid, {
      did           : 'did:example:alice',
      dwnUrl        : 'https://dwn.example.com',
      agent,
      onBeforeApply : (messageCid): void => { order.push(`mark:${messageCid}`); },
      prefetched    : [{ message: write.message }],
    });

    expect(outcome.kind).toBe('admitted');
    expect(order).toEqual([`mark:${rootCid}`, 'apply']);
  });

  it('splits RecordsQuery initialWrite hints into separately admissible entries', async () => {
    const module = 'https://example.com/module';
    const parent = await TestDataGenerator.generateRecordsWrite({ module });
    const parentUpdate = await TestDataGenerator.generateFromRecordsWrite({
      author        : parent.author,
      existingWrite : parent.recordsWrite,
    });
    const child = await TestDataGenerator.generateRecordsWrite({
      author          : parent.author,
      module,
      modulePath      : 'testRecord',
      parentContextId : parent.message.contextId,
    });
    const rootCid = await Message.getCid(child.message);
    const agent = createMockAgent();

    agent.rpc.sendDwnRequest.resolves({
      status  : { code: 200 },
      entries : [{
        ...parentUpdate.message,
        encodedData  : Encoder.bytesToBase64Url(parentUpdate.dataBytes),
        initialWrite : parent.message,
      }],
    });
    agent.dwn.applyReplicatedMessage
      .onFirstCall().resolves({
        kind    : 'Incomplete',
        missing : [{ type: 'Parent', recordId: parent.message.recordId, module }],
      })
      .onSecondCall().resolves({ kind: 'Applied' })
      .onThirdCall().resolves({ kind: 'Applied' })
      .onCall(3).resolves({ kind: 'Applied' });

    const outcome = await admitClosure(rootCid, {
      did        : 'did:example:alice',
      dwnUrl     : 'https://dwn.example.com',
      agent,
      prefetched : [{ message: child.message }],
    });

    expect(outcome.kind).toBe('admitted');
    expect(agent.dwn.applyReplicatedMessage.callCount).toBe(4);
    expect(agent.dwn.applyReplicatedMessage.secondCall.args[1]).toEqual(parent.message);

    const appliedParentUpdate = agent.dwn.applyReplicatedMessage.thirdCall.args[1];
    expect(appliedParentUpdate.recordId).toBe(parent.message.recordId);
    expect('initialWrite' in appliedParentUpdate).toBe(false);
    expect('encodedData' in appliedParentUpdate).toBe(false);
    expect(agent.dwn.applyReplicatedMessage.getCall(3).args[1]).toEqual(child.message);
  });

  it('defers when the root message cannot be fetched', async () => {
    const agent = createMockAgent();
    agent.rpc.sendDwnRequest.resolves({ status: { code: 404 } });

    const outcome = await admitClosure('missing-cid', {
      did    : 'did:example:alice',
      dwnUrl : 'https://dwn.example.com',
      agent,
    });

    expect(outcome).toEqual({ kind: 'deferred', rootCid: 'missing-cid', detail: 'root message not available' });
    expect(agent.dwn.applyReplicatedMessage.called).toBe(false);
  });

  it('fails terminal dependencies without retrying', async () => {
    const root = await TestDataGenerator.generateRecordsWrite();
    const rootCid = await Message.getCid(root.message);
    const agent = createMockAgent();

    agent.dwn.applyReplicatedMessage.resolves({
      kind    : 'Incomplete',
      missing : [{
        type     : 'Module',
        module   : 'https://example.com/module',
        terminal : true,
      }],
    });

    const outcome = await admitClosure(rootCid, {
      did        : 'did:example:alice',
      dwnUrl     : 'https://dwn.example.com',
      agent,
      prefetched : [{ message: root.message }],
    });

    expect(outcome).toEqual({
      kind   : 'failed',
      rootCid,
      reason : 'terminal',
      detail : JSON.stringify({ type: 'Module', module: 'https://example.com/module', terminal: true }),
    });
    expect(agent.rpc.sendDwnRequest.called).toBe(false);
  });

  it('returns invalid outcomes without recording dependency retries', async () => {
    const root = await TestDataGenerator.generateRecordsWrite();
    const rootCid = await Message.getCid(root.message);
    const agent = createMockAgent();

    agent.dwn.applyReplicatedMessage.resolves({
      kind   : 'Invalid',
      reason : `${DwnErrorCode.RecordsWriteGetInitialWriteNotFound}: malformed as invalid`,
    });

    const outcome = await admitClosure(rootCid, {
      did        : 'did:example:alice',
      dwnUrl     : 'https://dwn.example.com',
      agent,
      prefetched : [{ message: root.message }],
    });

    expect(outcome).toEqual({
      kind   : 'failed',
      rootCid,
      reason : 'invalid',
      detail : `${DwnErrorCode.RecordsWriteGetInitialWriteNotFound}: malformed as invalid`,
    });
    expect(agent.rpc.sendDwnRequest.called).toBe(false);
  });

  it('fails scoped RecordsDelete admission as unknown when the initial write is unavailable in remote mode', async () => {
    const module = 'https://example.com/module';
    const initial = await TestDataGenerator.generateRecordsWrite({ module });
    const recordsDelete = await TestDataGenerator.generateRecordsDelete({
      author   : initial.author,
      recordId : initial.message.recordId,
    });
    const rootCid = await Message.getCid(recordsDelete.message);
    const agent = createMockAgent();

    const outcome = await admitClosure(rootCid, {
      did        : 'did:example:alice',
      dwnUrl     : 'https://dwn.example.com',
      scope      : { kind: 'moduleSet', modules: [module] },
      agent,
      prefetched : [{ message: recordsDelete.message }],
    });

    expect(outcome).toEqual({
      kind   : 'failed',
      rootCid,
      reason : 'terminal',
      detail : 'root message scope is unknown',
    });
    expect(agent.dwn.applyReplicatedMessage.called).toBe(false);
  });

  it('fetches dependencies by message CID', async () => {
    const root = await TestDataGenerator.generateRecordsWrite();
    const dependency = await TestDataGenerator.generateRecordsWrite({ data: new Uint8Array([1, 2, 3]) });
    const rootCid = await Message.getCid(root.message);
    const dependencyCid = await Message.getCid(dependency.message);
    const agent = createMockAgent();

    agent.rpc.sendDwnRequest.resolves({
      status : { code: 200 },
      entry  : {
        message : dependency.message,
        data    : streamFromBytes(dependency.dataBytes!),
      },
    });
    agent.dwn.applyReplicatedMessage
      .onFirstCall().resolves({
        kind    : 'Incomplete',
        missing : [{ type: 'Grant', permissionGrantId: 'grant-1', messageCid: dependencyCid }],
      })
      .onSecondCall().resolves({ kind: 'Applied' })
      .onThirdCall().resolves({ kind: 'Applied' });

    const outcome = await admitClosure(rootCid, {
      did                : 'did:example:alice',
      dwnUrl             : 'https://dwn.example.com',
      agent,
      permissionGrantIds : ['messages-read-grant'],
      prefetched         : [{ message: root.message }],
    });

    expect(outcome).toMatchObject({ kind: 'admitted', handledCids: [dependencyCid, rootCid] });
    expect(freshCidsOf(outcome)).toEqual([dependencyCid, rootCid]);
    expect(agent.processDwnRequest.firstCall.args[0].messageParams).toEqual({
      messageCid         : dependencyCid,
      permissionGrantIds : ['messages-read-grant'],
    });
    expect(agent.dwn.applyReplicatedMessage.secondCall.args[2].dataStream).toBeDefined();
  });

  it('fetches role records with a delegated query grant', async () => {
    const module = 'https://example.com/module';
    const root = await TestDataGenerator.generateRecordsWrite({ module });
    const role = await TestDataGenerator.generateRecordsWrite({
      module,
      modulePath : 'thread/member',
      recipient  : 'did:example:bob',
    });
    const rootCid = await Message.getCid(root.message);
    const roleCid = await Message.getCid(role.message);
    const agent = createMockAgent();
    const permissionsApi = {
      getPermissionForRequest: sinon.stub().resolves({ grant: { id: 'records-query-grant' } }),
    };

    agent.rpc.sendDwnRequest.resolves({
      status  : { code: 200 },
      entries : [role.message],
    });
    agent.dwn.applyReplicatedMessage
      .onFirstCall().resolves({
        kind    : 'Incomplete',
        missing : [{
          type          : 'Role',
          contextPrefix : 'thread-context',
          module,
          modulePath    : 'thread/member',
          recipient     : 'did:example:bob',
        }],
      })
      .onSecondCall().resolves({ kind: 'Applied' })
      .onThirdCall().resolves({ kind: 'Applied' });

    const outcome = await admitClosure(rootCid, {
      did         : 'did:example:alice',
      dwnUrl      : 'https://dwn.example.com',
      delegateDid : 'did:example:delegate',
      agent,
      permissionsApi,
      prefetched  : [{ message: root.message }],
    });

    expect(outcome).toMatchObject({ kind: 'admitted', handledCids: [roleCid, rootCid] });
    expect(freshCidsOf(outcome)).toEqual([roleCid, rootCid]);
    expect(permissionsApi.getPermissionForRequest.firstCall.args[0]).toEqual({
      connectedDid : 'did:example:alice',
      delegateDid  : 'did:example:delegate',
      messageType  : DwnInterface.RecordsQuery,
      module,
    });
    expect(agent.dwn.processRequest.firstCall.args[0]).toMatchObject({
      author        : 'did:example:delegate',
      granteeDid    : 'did:example:delegate',
      messageType   : DwnInterface.RecordsQuery,
      messageParams : {
        filter: {
          contextId  : 'thread-context',
          module,
          modulePath : 'thread/member',
          recipient  : 'did:example:bob',
        },
        permissionGrantId: 'records-query-grant',
      },
    });
  });

  it('admits dependency chains deeper than the historical eight-pass budget', async () => {
    const chain = await Promise.all(
      Array.from({ length: 10 }, () => TestDataGenerator.generateRecordsWrite())
    );
    const cids = await Promise.all(chain.map(entry => Message.getCid(entry.message)));
    const rootIndex = chain.length - 1;
    const rootCid = cids[rootIndex];
    const agent = createMockAgent();
    const appliedCids = new Set<string>();

    agent.rpc.sendDwnRequest.callsFake(async () => {
      const messageCid = agent.processDwnRequest.lastCall.args[0].messageParams.messageCid;
      const index = cids.indexOf(messageCid);
      return {
        status : { code: 200 },
        entry  : { message: chain[index].message },
      };
    });

    agent.dwn.applyReplicatedMessage.callsFake(async (_tenant: string, message: any) => {
      const cid = await Message.getCid(message);
      const index = cids.indexOf(cid);
      if (appliedCids.has(cid)) {
        return { kind: 'Duplicate' };
      }

      if (index > 0 && !appliedCids.has(cids[index - 1])) {
        return {
          kind    : 'Incomplete',
          missing : [{
            type              : 'Grant',
            messageCid        : cids[index - 1],
            permissionGrantId : `grant-${index - 1}`,
          }],
        };
      }

      appliedCids.add(cid);
      return { kind: 'Applied' };
    });

    const outcome = await admitClosure(rootCid, {
      did        : 'did:example:alice',
      dwnUrl     : 'https://dwn.example.com',
      agent,
      prefetched : [{ message: chain[rootIndex].message }],
    });

    expect(outcome.kind).toBe('admitted');
    expect(appliedCids).toEqual(new Set(cids));
  });

  it.each(['Parent', 'Ancestor'] as const)('fetches a foreign %s by record ID and module', async (type) => {
    const module = 'https://example.com/module';
    const referencedModule = 'https://example.com/referenced-module';
    const referenced = await TestDataGenerator.generateRecordsWrite({ module: referencedModule, modulePath: 'parent' });
    const root = await TestDataGenerator.generateRecordsWrite({
      author          : referenced.author,
      module,
      modulePath      : 'attachment/child',
      parentContextId : referenced.message.contextId,
    });
    const rootCid = await Message.getCid(root.message);
    const referencedCid = await Message.getCid(referenced.message);
    const agent = createMockAgent();

    agent.rpc.sendDwnRequest.resolves({
      status  : { code: 200 },
      entries : [referenced.message],
    });
    agent.dwn.applyReplicatedMessage
      .onFirstCall().resolves({
        kind    : 'Incomplete',
        missing : [{
          type,
          module   : referencedModule,
          recordId : referenced.message.recordId,
        }],
      })
      .onSecondCall().resolves({ kind: 'Applied' })
      .onThirdCall().resolves({ kind: 'Applied' });

    const outcome = await admitClosure(rootCid, {
      did        : 'did:example:alice',
      dwnUrl     : 'https://dwn.example.com',
      agent,
      prefetched : [{ message: root.message }],
    });

    expect(outcome).toMatchObject({ kind: 'admitted', handledCids: [referencedCid, rootCid] });
    expect(freshCidsOf(outcome)).toEqual([referencedCid, rootCid]);
    expect(agent.dwn.processRequest.firstCall.args[0]).toMatchObject({
      author        : 'did:example:alice',
      messageType   : DwnInterface.RecordsQuery,
      messageParams : {
        filter: {
          module   : referencedModule,
          recordId : referenced.message.recordId,
        },
      },
    });
    expect(agent.dwn.applyReplicatedMessage.secondCall.args[1]).toEqual(referenced.message);
  });


  it('fetches encryption control dependencies from the source module feed', async () => {
    const module = 'https://example.com/module-control';
    const root = await TestDataGenerator.generateRecordsWrite({ module });
    const tags = {
      module,
      contextId : 'root-context',
      rolePath  : 'thread/member',
      keyId     : 'key-id',
    };
    const audience = await TestDataGenerator.generateRecordsWrite({
      module,
      modulePath: ENCRYPTION_CONTROL_AUDIENCE_PATH,
      tags,
    });
    const rootCid = await Message.getCid(root.message);
    const audienceCid = await Message.getCid(audience.message);
    const agent = createMockAgent();
    const cursor = {
      streamId : 'control-feed',
      epoch    : 'epoch-1',
      position : '1',
    };

    agent.rpc.sendDwnRequest
      .onFirstCall().resolves({
        status  : { code: 200 },
        entries : [],
        cursor,
        drained : false,
      })
      .onSecondCall().resolves({
        status  : { code: 200 },
        entries : [{
          seq               : '1',
          messageCid        : audienceCid,
          isLatestBaseState : true,
          module,
          message           : audience.message,
          encodedData       : Encoder.bytesToBase64Url(audience.dataBytes!),
        }],
        drained: true,
      });
    agent.dwn.applyReplicatedMessage
      .onFirstCall().resolves({
        kind    : 'Incomplete',
        missing : [{
          type       : 'EncryptionControl',
          module,
          modulePath : ENCRYPTION_CONTROL_AUDIENCE_PATH,
          tags,
        }],
      })
      .onSecondCall().resolves({ kind: 'Applied' })
      .onThirdCall().resolves({ kind: 'Applied' });

    const outcome = await admitClosure(rootCid, {
      did                : 'did:example:alice',
      dwnUrl             : 'https://dwn.example.com',
      delegateDid        : 'did:example:delegate',
      permissionGrantIds : ['messages-query-grant'],
      agent,
      prefetched         : [{ message: root.message }],
    });

    expect(outcome).toMatchObject({ kind: 'admitted', handledCids: [audienceCid, rootCid] });
    expect(freshCidsOf(outcome)).toEqual([audienceCid, rootCid]);
    expect(agent.processDwnRequest.firstCall.args[0]).toMatchObject({
      author        : 'did:example:alice',
      granteeDid    : 'did:example:delegate',
      messageType   : DwnInterface.MessagesQuery,
      messageParams : {
        filters            : [{ module, modulePathPrefix: ENCRYPTION_CONTROL_AUDIENCE_PATH }],
        permissionGrantIds : ['messages-query-grant'],
      },
    });
    expect(agent.processDwnRequest.secondCall.args[0]).toMatchObject({
      messageParams: { cursor },
    });
    expect(agent.dwn.applyReplicatedMessage.secondCall.args[1]).toEqual(audience.message);
  });

  it('fetches record data with RecordsRead and retries with the data stream', async () => {
    const module = 'https://example.com/module';
    const root = await TestDataGenerator.generateRecordsWrite({ module });
    const dataRecord = await TestDataGenerator.generateRecordsWrite({
      data: new Uint8Array([4, 5, 6]),
      module,
    });
    const rootCid = await Message.getCid(root.message);
    const dataRecordCid = await Message.getCid(dataRecord.message);
    const dataCid = dataRecord.message.descriptor.dataCid;
    const agent = createMockAgent();

    agent.rpc.sendDwnRequest.resolves({
      status : { code: 200 },
      entry  : {
        recordsWrite : dataRecord.message,
        data         : streamFromBytes(dataRecord.dataBytes!),
      },
    });
    agent.dwn.applyReplicatedMessage
      .onFirstCall().resolves({
        kind    : 'Incomplete',
        missing : [{ type: 'RecordData', recordId: dataRecord.message.recordId, dataCid, module }],
      })
      .onSecondCall().resolves({ kind: 'Applied' })
      .onThirdCall().resolves({ kind: 'Applied' });

    const outcome = await admitClosure(rootCid, {
      did        : 'did:example:alice',
      dwnUrl     : 'https://dwn.example.com',
      agent,
      prefetched : [{ message: root.message }],
    });

    expect(outcome).toMatchObject({ kind: 'admitted', handledCids: [dataRecordCid, rootCid] });
    expect(freshCidsOf(outcome)).toEqual([dataRecordCid, rootCid]);
    expect(agent.dwn.processRequest.firstCall.args[0]).toMatchObject({
      messageType   : DwnInterface.RecordsRead,
      messageParams : {
        filter: { recordId: dataRecord.message.recordId },
      },
    });
    expect(agent.dwn.applyReplicatedMessage.secondCall.args[2].dataStream).toBeDefined();
  });

  it('fails admission when a record data dependency exceeds descriptor dataSize', async () => {
    const module = 'https://example.com/module';
    const root = await TestDataGenerator.generateRecordsWrite({ module });
    const dataRecord = await TestDataGenerator.generateRecordsWrite({
      data: new Uint8Array([4]),
      module,
    });
    const rootCid = await Message.getCid(root.message);
    const dataCid = dataRecord.message.descriptor.dataCid;
    const agent = createMockAgent();

    agent.rpc.sendDwnRequest.resolves({
      status : { code: 200 },
      entry  : {
        recordsWrite : dataRecord.message,
        data         : streamFromBytes(new Uint8Array([4, 5])),
      },
    });
    agent.dwn.applyReplicatedMessage
      .onFirstCall().resolves({
        kind    : 'Incomplete',
        missing : [{ type: 'RecordData', recordId: dataRecord.message.recordId, dataCid, module }],
      })
      .onSecondCall().callsFake(async (
        _tenant: string,
        _message: unknown,
        options: { dataStream?: ReadableStream<Uint8Array> },
      ): Promise<{ kind: 'Applied' }> => {
        await readStreamBytes(options.dataStream!);
        return { kind: 'Applied' };
      });

    const outcome = await admitClosure(rootCid, {
      did        : 'did:example:alice',
      dwnUrl     : 'https://dwn.example.com',
      agent,
      prefetched : [{ message: root.message }],
    });

    expect(outcome.kind).toBe('failed');
    if (outcome.kind !== 'failed') {
      throw new Error('expected admission to fail');
    }
    expect(outcome.rootCid).toBe(rootCid);
    expect(outcome.reason).toBe('invalid');
    expect(outcome.detail).toContain('RecordsWrite data exceeded descriptor dataSize');
    expect(agent.dwn.applyReplicatedMessage.callCount).toBe(2);
  });

  it('does not admit a source-latest RecordsWrite when its data is unavailable', async () => {
    const recordsWrite = await TestDataGenerator.generateRecordsWrite({
      data   : new Uint8Array([1, 2, 3]),
      module : 'https://example.com/module',
    });
    const rootCid = await Message.getCid(recordsWrite.message);
    const agent = createMockAgent();

    const outcome = await admitClosure(rootCid, {
      did        : 'did:example:alice',
      dwnUrl     : 'https://dwn.example.com',
      agent,
      prefetched : [{
        message           : recordsWrite.message,
        isLatestBaseState : true,
      }],
    });

    expect(outcome).toEqual({
      kind    : 'failed',
      rootCid : rootCid,
      reason  : 'terminal',
      detail  : 'latest records write data is unavailable',
    });
    expect(agent.dwn.applyReplicatedMessage.called).toBe(false);
  });

  it('defers a missing source-latest body without attempting hydration during page intake', async () => {
    const recordsWrite = await TestDataGenerator.generateRecordsWrite({
      data   : new Uint8Array([1, 2, 3]),
      module : 'https://example.com/module',
    });
    const rootCid = await Message.getCid(recordsWrite.message);
    const agent = createMockAgent();

    const outcome = await admitClosure(rootCid, {
      agent,
      did        : 'did:example:alice',
      dwnUrl     : 'https://dwn.example.com',
      prefetched : [{
        isLatestBaseState  : true,
        message            : recordsWrite.message,
        verifiedMessageCid : rootCid,
      }],
      remoteHydration: 'defer',
    });

    expect(outcome).toEqual({
      kind   : 'deferred',
      rootCid,
      detail : 'latest records write data is not present in the received page',
    });
    expect(agent.dwn.applyReplicatedMessage.notCalled).toBe(true);
    expect(agent.rpc.sendDwnRequest.notCalled).toBe(true);
  });

  it('defers a source-latest RecordsWrite when its retryable data fetch is temporarily unavailable', async () => {
    const recordsWrite = await TestDataGenerator.generateRecordsWrite({
      data   : new Uint8Array([1, 2, 3]),
      module : 'https://example.com/module',
    });
    const rootCid = await Message.getCid(recordsWrite.message);
    const agent = createMockAgent();
    const dataStreamFactory = sinon.stub().resolves(undefined);

    const outcome = await admitClosure(rootCid, {
      did        : 'did:example:alice',
      dwnUrl     : 'https://dwn.example.com',
      agent,
      prefetched : [{
        dataStreamFactory,
        message           : recordsWrite.message,
        isLatestBaseState : true,
      }],
    });

    expect(outcome).toEqual({
      kind   : 'deferred',
      rootCid,
      detail : 'latest records write data fetch returned no data',
    });
    expect(dataStreamFactory.calledOnce).toBe(true);
    expect(agent.dwn.applyReplicatedMessage.called).toBe(false);
  });

  it('hydrates a role root through the replication-support hook instead of an owner-shaped fetch', async () => {
    const recordsWrite = await TestDataGenerator.generateRecordsWrite({
      data   : new Uint8Array([1, 2, 3]),
      module : 'https://example.com/module',
    });
    const rootCid = await Message.getCid(recordsWrite.message);
    const agent = createMockAgent();
    const fetchReplicationSupport = sinon.stub().resolves({
      dependencies : [],
      root         : {
        bufferedData      : recordsWrite.dataBytes,
        isLatestBaseState : true,
        message           : recordsWrite.message,
      },
    });
    agent.dwn.applyReplicatedMessage.resolves({ kind: 'Applied' });

    const outcome = await admitClosure(rootCid, {
      did        : 'did:example:owner',
      dwnUrl     : 'https://dwn.example.com',
      agent,
      fetchReplicationSupport,
      prefetched : [{ message: recordsWrite.message, isLatestBaseState: true }],
    });

    expect(outcome.kind).toBe('admitted');
    expect(fetchReplicationSupport.calledOnce).toBe(true);
    expect(agent.rpc.sendDwnRequest.notCalled).toBe(true);
  });

  it('requests role replication support only after local admission reports a missing dependency', async () => {
    const module = 'https://example.com/module';
    const root = await TestDataGenerator.generateRecordsWrite({ module });
    const configure = await TestDataGenerator.generateModulesConfigure({
      author           : root.author,
      moduleDefinition : { module, published: true, structure: {}, types: {} },
    });
    const rootCid = await Message.getCid(root.message);
    const configureCid = await Message.getCid(configure.message);
    const agent = createMockAgent();
    const fetchReplicationSupport = sinon.stub().resolves({
      dependencies : [{ message: configure.message, isLatestBaseState: true }],
      root         : { bufferedData: root.dataBytes, isLatestBaseState: true, message: root.message },
    });
    agent.dwn.applyReplicatedMessage
      .onFirstCall().resolves({ kind: 'Incomplete', missing: [{ type: 'Module', module }] })
      .onSecondCall().resolves({ kind: 'Applied' })
      .onThirdCall().resolves({ kind: 'Applied' });

    const outcome = await admitClosure(rootCid, {
      did        : root.author.did,
      dwnUrl     : 'https://dwn.example.com',
      agent,
      fetchReplicationSupport,
      prefetched : [{ bufferedData: root.dataBytes, isLatestBaseState: true, message: root.message }],
    });

    expect(outcome).toMatchObject({ kind: 'admitted', handledCids: [configureCid, rootCid] });
    expect(fetchReplicationSupport.calledOnce).toBe(true);
    expect(agent.rpc.sendDwnRequest.notCalled).toBe(true);
  });

  it('fetches the newest tenant module config', async () => {
    const module = 'https://example.com/module';
    const definition = {
      module,
      published : true,
      types     : {
        post: { schema: 'https://example.com/post', dataFormats: ['text/plain'] },
      },
      structure: { post: {} },
    };
    const older = await TestDataGenerator.generateModulesConfigure({ moduleDefinition: definition });
    const newer = await TestDataGenerator.generateModulesConfigure({
      author           : older.author,
      moduleDefinition : definition,
    });
    older.message.descriptor.messageTimestamp = '2024-01-01T00:00:00.000000Z';
    newer.message.descriptor.messageTimestamp = '2024-01-02T00:00:00.000000Z';

    const root = await TestDataGenerator.generateRecordsWrite({
      author: older.author,
      module,
    });
    const rootCid = await Message.getCid(root.message);
    const newerCid = await Message.getCid(newer.message);
    const agent = createMockAgent();

    agent.rpc.sendDwnRequest.resolves({
      status  : { code: 200 },
      entries : [older.message, newer.message],
    });
    agent.dwn.applyReplicatedMessage
      .onFirstCall().resolves({
        kind    : 'Incomplete',
        missing : [{ type: 'Module', module }],
      })
      .onSecondCall().resolves({ kind: 'Applied' })
      .onThirdCall().resolves({ kind: 'Applied' });

    const outcome = await admitClosure(rootCid, {
      did        : older.author.did,
      dwnUrl     : 'https://dwn.example.com',
      agent,
      prefetched : [{ message: root.message }],
    });

    expect(outcome).toMatchObject({ kind: 'admitted', handledCids: [newerCid, rootCid] });
    expect(freshCidsOf(outcome)).toEqual([newerCid, rootCid]);
    expect(agent.dwn.processRequest.firstCall.args[0]).toMatchObject({
      author        : older.author.did,
      messageType   : DwnInterface.ModulesQuery,
      messageParams : {
        filter: { module },
      },
    });
    expect(agent.dwn.applyReplicatedMessage.secondCall.args[1]).toEqual(newer.message);
  });
});
