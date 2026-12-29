import type * as AgentModule from '@enbox/agent';
import type * as DwnSdkModule from '@enbox/dwn-sdk-js';
import type * as StoresLevelModule from '@enbox/dwn-sdk-js/stores/level';
import type { DatabaseOptions } from 'level';
import type { Persona } from '@enbox/dwn-sdk-js/testing';

import { build } from 'esbuild';
import { join } from 'node:path';
import { Level } from 'level';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdtemp, readFile, rm } from 'node:fs/promises';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { defaultTestModuleDefinition, TestDataGenerator } from '@enbox/dwn-sdk-js/testing';

type BrowserBundleExports = Pick<
  typeof DwnSdkModule,
  | 'DataStream'
  | 'DurableEventLog'
  | 'Dwn'
  | 'DwnError'
  | 'DwnErrorCode'
  | 'EventEmitterWakePublisher'
  | 'Jws'
  | 'Message'
  | 'ModulesConfigure'
  | 'RecordsRead'
  | 'Time'
> & Pick<
  typeof StoresLevelModule,
  'DataStoreLevel' | 'MessageStoreLevel' | 'ResumableTaskStoreLevel'
> & Pick<typeof AgentModule, 'AgentDwnApi'>;

type MessageStoreLevelCtor = typeof StoresLevelModule.MessageStoreLevel;

const packageDir = fileURLToPath(new URL('../', import.meta.url));

async function createNodeLevelDatabase<V>(
  location: string,
  options?: DatabaseOptions<string, V>,
): Promise<Level<string, V>> {
  return new Level<string, V>(location, { ...options, keyEncoding: 'utf8' });
}

interface CommitPauseControl {
  attempts: number;
  caughtConflict: unknown;
  paused: Promise<void>;
  release: () => void;
}

describe('browser bundle DwnError identity', () => {
  let bundleDir: string;
  let bundleSource: string;
  let bundled: BrowserBundleExports;
  let tempDir: string;
  let dwn: DwnSdkModule.Dwn | undefined;

  async function resolveAgentMessageStoreLevel(dataPath: string): Promise<MessageStoreLevelCtor> {
    const defaultLog = await bundled.AgentDwnApi.createDefaultMessageLog(dataPath);
    try {
      return defaultLog.messageStore.constructor as MessageStoreLevelCtor;
    } finally {
      defaultLog.wakePublisher?.close();
    }
  }

  async function createBundledDwn(dataPath: string): Promise<{
    alice: Persona;
    dwn: DwnSdkModule.Dwn;
    messageStore: StoresLevelModule.MessageStoreLevel;
  }> {
    const AgentMessageStoreLevel = await resolveAgentMessageStoreLevel(dataPath);
    expect(AgentMessageStoreLevel).toBe(bundled.MessageStoreLevel);

    const wakePublisher = new bundled.EventEmitterWakePublisher();
    const messageStore = new AgentMessageStoreLevel({
      location            : join(dataPath, 'MESSAGESTORE'),
      createLevelDatabase : createNodeLevelDatabase,
      wakePublisher,
    });
    const dataStore = new bundled.DataStoreLevel({
      blockstoreLocation  : join(dataPath, 'DATASTORE'),
      createLevelDatabase : createNodeLevelDatabase,
    });
    const resumableTaskStore = new bundled.ResumableTaskStoreLevel({
      location            : join(dataPath, 'RESUMABLETASKSTORE'),
      createLevelDatabase : createNodeLevelDatabase,
    });
    const eventLog = new bundled.DurableEventLog(messageStore, wakePublisher);

    dwn = await bundled.Dwn.create({ dataStore, eventLog, messageStore, resumableTaskStore });

    const alice = await TestDataGenerator.generateDidKeyPersona();
    const moduleConfig = await bundled.ModulesConfigure.create({
      definition : defaultTestModuleDefinition,
      signer     : bundled.Jws.createSigner(alice),
    });
    expect((await dwn.processMessage(alice.did, moduleConfig.message)).status.code).toBe(202);

    return { alice, dwn, messageStore };
  }

  function pauseFirstCommit(
    messageStore: StoresLevelModule.MessageStoreLevel,
    targetCid: string,
  ): CommitPauseControl {
    let release!: () => void;
    let markPaused!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const paused = new Promise<void>((resolve) => { markPaused = resolve; });

    const control: CommitPauseControl = {
      attempts       : 0,
      caughtConflict : undefined,
      paused,
      release,
    };

    const originalCommit = messageStore.commitLatestState.bind(messageStore);
    messageStore.commitLatestState = async (tenant, transition, options): Promise<any> => {
      const putCid = await bundled.Message.getCid(transition.put.message);
      if (putCid === targetCid) {
        control.attempts += 1;
        if (control.attempts === 1) {
          markPaused();
          await gate;
        }
      }
      try {
        return await originalCommit(tenant, transition, options);
      } catch (error) {
        if (control.caughtConflict === undefined) {
          control.caughtConflict = error;
        }
        throw error;
      }
    };

    return control;
  }

  beforeAll(async () => {
    bundleDir = await mkdtemp(join(tmpdir(), 'enbox-browser-dwn-bundle-'));
    const outfile = join(bundleDir, 'browser-dwn.mjs');

    // Bundle @enbox/agent, @enbox/dwn-sdk-js, and @enbox/dwn-sdk-js/stores/level for
    // browser targets with no `events` alias: `#level` resolves to `dist/browser-level.mjs`.
    await build({
      stdin: {
        contents: `
export { AgentDwnApi } from '@enbox/agent';
export {
  DataStream,
  DurableEventLog,
  Dwn,
  DwnError,
  DwnErrorCode,
  EventEmitterWakePublisher,
  Jws,
  Message,
  ModulesConfigure,
  RecordsRead,
  Time,
} from '@enbox/dwn-sdk-js';
export { DataStoreLevel, MessageStoreLevel, ResumableTaskStoreLevel } from '@enbox/dwn-sdk-js/stores/level';
`,
        resolveDir : packageDir,
        loader     : 'js',
      },
      bundle   : true,
      platform : 'browser',
      format   : 'esm',
      outfile,
    });

    bundleSource = await readFile(outfile, 'utf8');
    bundled = await import(pathToFileURL(outfile).href) as BrowserBundleExports;
  });

  afterAll(async () => {
    await rm(bundleDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'enbox-browser-dwn-error-'));
  });

  afterEach(async () => {
    if (dwn !== undefined) {
      await dwn.close();
      dwn = undefined;
    }
    await rm(tempDir, { recursive: true, force: true });
  });

  it('bundles a single DwnError class and shares MessageStoreLevel across @enbox/agent and stores/level', async () => {
    expect((bundleSource.match(/this\.name\s*=\s*["']DwnError["']/g) ?? []).length).toBe(1);
    expect(bundleSource).not.toMatch(/from\s*["']events["']|require\(\s*["']events["']\s*\)/);

    const AgentMessageStoreLevel = await resolveAgentMessageStoreLevel(tempDir);
    expect(AgentMessageStoreLevel).toBe(bundled.MessageStoreLevel);
  });

  it('retries concurrent RecordsWrite updates through browser-bundled Dwn and AgentDwnApi MessageStoreLevel', async () => {
    const { alice, dwn: localDwn, messageStore } = await createBundledDwn(tempDir);

    const initial = await TestDataGenerator.generateRecordsWrite({
      author : alice,
      data   : new TextEncoder().encode('initial'),
    });
    expect((await localDwn.processMessage(alice.did, initial.message, { dataStream: initial.dataStream })).status.code).toBe(202);

    await bundled.Time.minimalSleep();
    const olderUpdate = await TestDataGenerator.generateFromRecordsWrite({
      author        : alice,
      existingWrite : initial.recordsWrite,
      data          : new TextEncoder().encode('older'),
    });

    await bundled.Time.minimalSleep();
    const newerUpdateBytes = new TextEncoder().encode('newer');
    const newerUpdate = await TestDataGenerator.generateFromRecordsWrite({
      author        : alice,
      existingWrite : initial.recordsWrite,
      data          : newerUpdateBytes,
    });
    const newerUpdateCid = await bundled.Message.getCid(newerUpdate.message);

    const pause = pauseFirstCommit(messageStore, newerUpdateCid);
    const newerPromise = localDwn.processMessage(alice.did, newerUpdate.message, { dataStream: newerUpdate.dataStream });
    let released = false;
    try {
      await pause.paused;

      const olderReply = await localDwn.processMessage(alice.did, olderUpdate.message, { dataStream: olderUpdate.dataStream });
      expect(olderReply.status.code).toBe(202);

      pause.release();
      released = true;
    } finally {
      if (!released) {
        pause.release();
        await newerPromise.catch(() => undefined);
      }
    }
    const newerReply = await newerPromise;

    expect(pause.caughtConflict).toBeInstanceOf(bundled.DwnError);
    expect((pause.caughtConflict as Error).constructor).toBe(bundled.DwnError);
    expect((pause.caughtConflict as DwnSdkModule.DwnError).code).toBe(bundled.DwnErrorCode.MessageStoreLatestStateConflict);
    expect(pause.attempts).toBe(2);
    expect(newerReply.status.code).toBe(202);

    const read = await bundled.RecordsRead.create({
      signer : bundled.Jws.createSigner(alice),
      filter : { recordId: initial.message.recordId },
    });
    const readReply = await localDwn.processMessage(alice.did, read.message);
    expect(readReply.status.code).toBe(200);
    expect(await bundled.DataStream.toBytes(readReply.entry!.data!)).toEqual(newerUpdateBytes);
  });

  it('retries duplicate concurrent applyReplicatedMessage calls without escaping MessageStoreLatestStateConflict', async () => {
    const { alice, dwn: localDwn, messageStore } = await createBundledDwn(tempDir);

    const payload = new TextEncoder().encode('replicated-record');
    const write = await TestDataGenerator.generateRecordsWrite({
      author : alice,
      data   : payload,
    });
    const writeCid = await bundled.Message.getCid(write.message);

    const pause = pauseFirstCommit(messageStore, writeCid);
    const firstPromise = localDwn.applyReplicatedMessage(alice.did, write.message, {
      dataStream: bundled.DataStream.fromBytes(payload),
    });
    let released = false;
    try {
      await pause.paused;

      const secondResult = await localDwn.applyReplicatedMessage(alice.did, write.message, {
        dataStream: bundled.DataStream.fromBytes(payload),
      });
      expect(secondResult.kind).toBe('Applied');

      pause.release();
      released = true;
    } finally {
      if (!released) {
        pause.release();
        await firstPromise.catch(() => undefined);
      }
    }
    const firstResult = await firstPromise;

    expect(pause.caughtConflict).toBeInstanceOf(bundled.DwnError);
    expect((pause.caughtConflict as Error).constructor).toBe(bundled.DwnError);
    expect((pause.caughtConflict as DwnSdkModule.DwnError).code).toBe(bundled.DwnErrorCode.MessageStoreLatestStateConflict);
    expect(['Duplicate', 'Superseded']).toContain(firstResult.kind);
  });
});
