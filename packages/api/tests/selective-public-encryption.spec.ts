import type { AnonymousDwnApi } from '@enbox/agent';
import type { BearerDid } from '@enbox/dids';
import type { DwnSubscriptionMessage } from '@enbox/dwn-clients';
import type { ModuleDefinition, RecordsReadReply, RecordsWriteMessage } from '@enbox/dwn-sdk-js';

import sinon from 'sinon';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { DataStream, Encoder, Poller, resolveModuleGraph, Time } from '@enbox/dwn-sdk-js';

import { PlatformAgentTestHarness } from '@enbox/agent/test';
import {
  decryptPublicRecordData,
  DwnInterface,
  EnboxUserAgent,
} from '@enbox/agent';

import { defineModule } from '../src/define-module.js';
import { DwnApi } from '../src/dwn-api.js';
import { Enbox } from '../src/enbox.js';
import { ReadOnlyRecord } from '../src/read-only-record.js';
import { recordCodecs } from '../src/record-codec.js';
import { recordRepresentationsEqual } from '../src/module-definition-utils.js';
import { testDwnUrl } from './utils/test-config.js';
import { TypedEnbox } from '../src/typed-enbox.js';

const testDwnUrls: string[] = [testDwnUrl];
const textDecoder = new TextDecoder();

function createDriveModuleDefinition(uri: string): ModuleDefinition {
  return {
    module    : uri,
    published : true,
    types     : {
      file: {
        dataFormats        : ['application/json'],
        encryptionRequired : true,
        schema             : `${uri}/file`,
      },
      content: {
        dataFormats        : ['application/octet-stream'],
        encryptionRequired : true,
        schema             : `${uri}/content`,
      },
      secret: {
        dataFormats        : ['application/json'],
        encryptionRequired : true,
        schema             : `${uri}/secret`,
      },
      vaultConfig: {
        dataFormats        : ['application/json'],
        encryptionRequired : true,
        schema             : `${uri}/vault-config`,
      },
    },
    structure: {
      file: {
        $publishable : true,
        content      : {
          $publishable: true,
        },
      },
      secret      : {},
      vaultConfig : {
        $recordLimit: { max: 1 },
      },
    },
  };
}

describe('Selective public encryption (disclosedCek) in @enbox/api', () => {
  let harness: PlatformAgentTestHarness;
  let aliceDid: BearerDid;
  let dwnAlice: DwnApi;

  beforeAll(async () => {
    harness = await PlatformAgentTestHarness.setup({
      agentClass       : EnboxUserAgent,
      agentStores      : 'memory',
      testDataLocation : `__TESTDATA__/selective-public-api-${crypto.randomUUID()}`,
    });
    await harness.clearStorage();
    await harness.createAgentDid();

    const alice = await harness.createIdentity({ name: 'Alice', testDwnUrls });
    aliceDid = alice.did;
    dwnAlice = new DwnApi({ agent: harness.agent, connectedDid: aliceDid.uri });
  });

  beforeEach(async () => {
    sinon.restore();
    await harness.syncStore.clear();
    await harness.dwnDataStore.clear();
    await harness.dwnMessageStore.clear();
    await harness.dwnResumableTaskStore.clear();
    await harness.agent.permissions.clear();
    harness.dwnStores.clear();
  });

  afterEach(() => {
    sinon.restore();
  });

  afterAll(async () => {
    sinon.restore();
    await harness.clearStorage();
    await harness.closeStorage();
  });

  function createTypedDrive(uri: string): {
    definition: ModuleDefinition;
    typed: TypedEnbox<ModuleDefinition, {
      file: ReturnType<typeof recordCodecs.json<{ name: string; mimeType: string }>>;
      content: ReturnType<typeof recordCodecs.bytes>;
      secret: ReturnType<typeof recordCodecs.json<{ note: string }>>;
      vaultConfig: ReturnType<typeof recordCodecs.json<{ locked: boolean }>>;
    }>;
  } {
    const definition = createDriveModuleDefinition(uri);
    const typedModule = defineModule({
      definition,
      codecs: {
        file        : recordCodecs.json<{ name: string; mimeType: string }>(),
        content     : recordCodecs.bytes(),
        secret      : recordCodecs.json<{ note: string }>(),
        vaultConfig : recordCodecs.json<{ locked: boolean }>(),
      },
    });
    return {
      definition,
      typed: new TypedEnbox(dwnAlice, typedModule),
    };
  }

  it('publishes file + >30KB content metadata-only, decrypts anonymously via DwnReaderApi & ReadOnlyRecord, receives via RecordsSubscribe, and withdraws', async () => {
    const uri = `https://example.com/drive/${crypto.randomUUID()}`;
    const { definition, typed } = createTypedDrive(uri);
    await typed.configure();
    await harness.agent.sync.setIdentityOptions({ did: aliceDid.uri, options: { modules: [uri] } });

    // 1. Create private encrypted `file` (small <=30KB) and `file/content` (>30KB, not inlined in query).
    const filePayload = { name: 'report.bin', mimeType: 'application/octet-stream' };
    const fileRecord = await typed.records.create('file', {
      data: filePayload,
    });
    expect(fileRecord.published).toBeUndefined();
    expect(fileRecord.encryption).toBeDefined();
    expect(fileRecord.encryption!.disclosedCek).toBeUndefined();

    const largeBytes = new Uint8Array(40 * 1024);
    for (let i = 0; i < largeBytes.length; i++) {
      largeBytes[i] = (i * 31 + 7) & 0xff;
    }
    const contentRecord = await typed.records.create('file/content', {
      data            : largeBytes,
      parentContextId : fileRecord.contextId,
    });
    expect(contentRecord.published).toBeUndefined();
    expect(contentRecord.encryption).toBeDefined();
    expect(contentRecord.encryption!.disclosedCek).toBeUndefined();

    // Push module + private encrypted records to Alice's remote DWN.
    await harness.agent.sync.sync('push');

    const originalFileDataCid = fileRecord.dataCid;
    const originalFileDataSize = fileRecord.dataSize;
    const originalContentDataCid = contentRecord.dataCid;
    const originalContentDataSize = contentRecord.dataSize;

    // 2. Open native RecordsSubscribe on Alice's remote DWN before publishing `file`.
    const receivedEvents: DwnSubscriptionMessage[] = [];
    const subReply = await dwnAlice.records.subscribe({
      from   : aliceDid.uri,
      filter : {
        module     : uri,
        modulePath : 'file',
      },
      subscriptionHandler: (message: DwnSubscriptionMessage): void => {
        receivedEvents.push(message);
      },
    });
    expect(subReply.status.code).toBe(200);
    expect(subReply.subscription).toBeDefined();

    try {
      // 3. Metadata-only publish BOTH records (zero data re-upload!).
      const processSpy = sinon.spy(harness.agent, 'processDwnRequest');
      await Time.minimalSleep();
      await fileRecord.update({ published: true });
      await Time.minimalSleep();
      await contentRecord.update({ published: true });

      // Confirm zero data stream was passed during either metadata-only publish.
      const writeCalls = processSpy.getCalls().filter(
        (call): boolean => call.args[0].messageType === DwnInterface.RecordsWrite,
      );
      expect(writeCalls).toHaveLength(2);
      for (const call of writeCalls) {
        expect(call.args[0].dataStream).toBeUndefined();
      }
      processSpy.restore();

      // Push the metadata-only publish updates to the remote DWN.
      await harness.agent.sync.sync('push');

      expect(fileRecord.published).toBe(true);
      expect(fileRecord.dataCid).toBe(originalFileDataCid);
      expect(fileRecord.dataSize).toBe(originalFileDataSize);
      expect(fileRecord.encryption?.disclosedCek).toBeDefined();

      expect(contentRecord.published).toBe(true);
      expect(contentRecord.dataCid).toBe(originalContentDataCid);
      expect(contentRecord.dataSize).toBe(originalContentDataSize);
      expect(contentRecord.encryption?.disclosedCek).toBeDefined();

      // Verify native RecordsSubscribe received the published encrypted `file` event and decrypts via disclosedCek.
      await Poller.pollUntilSuccessOrTimeout(async () => {
        const match = receivedEvents.find((event): boolean =>
          event.type === 'event' &&
          (event.event.message as RecordsWriteMessage).recordId === fileRecord.id &&
          (event.event.message as RecordsWriteMessage).descriptor.published === true
        );
        expect(match).toBeDefined();
      });

      const publishedEvent = receivedEvents.find((event): boolean =>
        event.type === 'event' &&
        (event.event.message as RecordsWriteMessage).recordId === fileRecord.id &&
        (event.event.message as RecordsWriteMessage).descriptor.published === true
      );
      expect(publishedEvent?.type).toBe('event');
      if (publishedEvent?.type === 'event') {
        const eventWrite = publishedEvent.event.message as RecordsWriteMessage;
        expect(eventWrite.encryption?.disclosedCek).toBe(fileRecord.encryption!.disclosedCek);
        const eventPlaintext = await DataStream.toBytes(await decryptPublicRecordData(
          eventWrite,
          DataStream.fromBytes(Encoder.base64UrlToBytes(publishedEvent.encodedData!)),
        ));
        expect(JSON.parse(textDecoder.decode(eventPlaintext))).toEqual(filePayload);
      }

      // 4. Anonymous DwnReaderApi query & read transparently decrypt via ReadOnlyRecord.
      const reader = Enbox.anonymous({
        didDhtNetwork: {
          allowPrivateGatewayUri : true,
          gatewayUri             : process.env.DID_DHT_GATEWAY_URI ?? 'http://localhost:7527',
        },
      });

      // 4a. Query small `file` -> inline encodedData decrypted.
      const fileQuery = await reader.dwn.records.query({
        from   : aliceDid.uri,
        filter : { module: uri, modulePath: 'file' },
      });
      expect(fileQuery.status.code).toBe(200);
      expect(fileQuery.records).toHaveLength(1);
      expect(fileQuery.records[0]).toBeInstanceOf(ReadOnlyRecord);
      expect(await fileQuery.records[0].data.json()).toEqual(filePayload);

      // 4b. Read small `file` -> initial stream decrypted, AND second lazy read decrypts too.
      const fileRead = await reader.dwn.records.read({
        from   : aliceDid.uri,
        filter : { recordId: fileRecord.id },
      });
      expect(fileRead.status.code).toBe(200);
      expect(await fileRead.record!.data.json()).toEqual(filePayload);
      // After initial stream is consumed, a second `.data.json()` triggers lazy `readRecordData()`.
      expect(await fileRead.record!.data.json()).toEqual(filePayload);

      // 4c. Query >30KB `file/content` -> no inline encodedData -> lazy `.data.bytes()` fetches & decrypts full 40KB!
      const contentQuery = await reader.dwn.records.query({
        from   : aliceDid.uri,
        filter : {
          contextId  : fileRecord.contextId,
          module     : uri,
          modulePath : 'file/content',
        },
      });
      expect(contentQuery.status.code).toBe(200);
      expect(contentQuery.records).toHaveLength(1);
      const queriedContent = contentQuery.records[0];

      // Perform a newer metadata-only tag update on `content` before lazy `.data.bytes()` so ReadOnlyRecord refreshes metadata!
      await Time.minimalSleep();
      await contentRecord.update({ tags: { version: 'v2' } });
      await harness.agent.sync.sync('push');

      const decryptedContentBytes = await queriedContent.data.bytes();
      expect(decryptedContentBytes).toEqual(largeBytes);
      expect(queriedContent.tags).toEqual({ version: 'v2' });
      expect(queriedContent.timestamp).toBe(contentRecord.timestamp);

      // 5. Withdraw both records (`published: false`) -> anonymous blocked, owner still decrypts.
      await Time.minimalSleep();
      await fileRecord.update({ published: false });
      await Time.minimalSleep();
      await contentRecord.update({ published: false });
      await harness.agent.sync.sync('push');

      expect(fileRecord.published).toBe(false);
      expect(fileRecord.datePublished).toBeUndefined();
      expect(fileRecord.encryption?.disclosedCek).toBeUndefined();
      expect(fileRecord.dataCid).toBe(originalFileDataCid);

      expect(contentRecord.published).toBe(false);
      expect(contentRecord.encryption?.disclosedCek).toBeUndefined();
      expect(contentRecord.dataCid).toBe(originalContentDataCid);

      const withdrawnQuery = await reader.dwn.records.query({
        from   : aliceDid.uri,
        filter : { module: uri, modulePath: 'file' },
      });
      expect(withdrawnQuery.status.code).toBe(200);
      expect(withdrawnQuery.records).toHaveLength(0);

      const withdrawnRead = await reader.dwn.records.read({
        from   : aliceDid.uri,
        filter : { recordId: contentRecord.id },
      });
      expect(withdrawnRead.status.code).toBe(401);
      expect(withdrawnRead.record).toBeUndefined();

      // Owner Alice still reads & decrypts both withdrawn records via KMS.
      expect(await fileRecord.value()).toEqual(filePayload);
      expect(await contentRecord.value()).toEqual(largeBytes);
    } finally {
      await subReply.subscription!.close();
    }

    // Verify module definition has $publishable on expected paths.
    expect(definition.structure.file.$publishable).toBe(true);
  }, 30_000);

  it('refreshes descriptor and encryption on lazy Record.readStoredRecordData when a newer same-dataCid write exists', async () => {
    const uri = `https://example.com/drive-refresh/${crypto.randomUUID()}`;
    const { typed } = createTypedDrive(uri);
    await typed.configure();

    // Create >30KB private encrypted content locally so query returns a handle without inline data.
    const fileRecord = await typed.records.create('file', {
      data: { name: 'lazy.bin', mimeType: 'application/octet-stream' },
    });
    const payload = new Uint8Array(35 * 1024).fill(0xab);
    const contentRecord = await typed.records.create('file/content', {
      data            : payload,
      parentContextId : fileRecord.contextId,
    });

    // Query returns a separate Record handle whose snapshot predates publication (no disclosedCek).
    const page = await typed.records.query('file/content', { within: fileRecord.contextId });
    expect(page.records).toHaveLength(1);
    const staleHandle = page.records[0];
    expect(staleHandle.published).toBeUndefined();
    expect(staleHandle.encryption?.disclosedCek).toBeUndefined();

    // Publish the record via the primary handle (metadata-only, same dataCid).
    await Time.minimalSleep();
    await contentRecord.update({ published: true, tags: { publishedBy: 'owner' } });
    expect(contentRecord.encryption?.disclosedCek).toBeDefined();

    // Lazy data read on staleHandle fetches the newer write, refreshes _descriptor & _encryption, and decrypts!
    const bytes = await staleHandle.data.bytes();
    expect(bytes).toEqual(payload);
    expect(staleHandle.published).toBe(true);
    expect(staleHandle.tags).toEqual({ publishedBy: 'owner' });
    expect(staleHandle.encryption?.disclosedCek).toBe(contentRecord.encryption!.disclosedCek);
  });

  it('validates recordId and dataCid on lazy ReadOnlyRecord.readRecordData', async () => {
    const baseMessage: RecordsWriteMessage = {
      authorization : { signature: { signatures: [] } } as any,
      descriptor    : {
        dataCid          : 'bafyrei-expected-cid',
        dataFormat       : 'text/plain',
        dataSize         : 10,
        dateCreated      : '2026-01-01T00:00:00.000000Z',
        datePublished    : '2026-01-01T00:00:00.000000Z',
        interface        : 'Records' as any,
        messageTimestamp : '2026-01-01T00:00:00.000000Z',
        method           : 'Write' as any,
        module           : 'https://example.com/drive',
        modulePath       : 'file',
        published        : true,
      },
      recordId: 'record-expected',
    };

    const anonStub = {
      recordsRead: sinon.stub(),
    } as unknown as sinon.SinonStubbedInstance<AnonymousDwnApi>;

    // Mismatched recordId -> cancels stream and rejects.
    let cancelledRecordId = false;
    anonStub.recordsRead.resolves({
      entry: {
        data: new ReadableStream<Uint8Array>({
          cancel(): void { cancelledRecordId = true; },
        }),
        recordsWrite: { ...baseMessage, recordId: 'record-wrong' },
      },
      status: { code: 200, detail: 'OK' },
    } as RecordsReadReply);

    const mismatchIdRecord = new ReadOnlyRecord({
      anonymousDwn : anonStub as unknown as AnonymousDwnApi,
      rawMessage   : baseMessage,
      remoteOrigin : aliceDid.uri,
    });
    await expect(mismatchIdRecord.data.text()).rejects.toThrow('returned record \'record-wrong\'');
    expect(cancelledRecordId).toBe(true);

    // Mismatched dataCid -> cancels stream and rejects.
    let cancelledDataCid = false;
    anonStub.recordsRead.resolves({
      entry: {
        data: new ReadableStream<Uint8Array>({
          cancel(): void { cancelledDataCid = true; },
        }),
        recordsWrite: {
          ...baseMessage,
          descriptor: { ...baseMessage.descriptor, dataCid: 'bafyrei-wrong-cid' },
        },
      },
      status: { code: 200, detail: 'OK' },
    } as RecordsReadReply);

    const mismatchCidRecord = new ReadOnlyRecord({
      anonymousDwn : anonStub as unknown as AnonymousDwnApi,
      rawMessage   : baseMessage,
      remoteOrigin : aliceDid.uri,
    });
    await expect(mismatchCidRecord.data.text()).rejects.toThrow('returned data CID \'bafyrei-wrong-cid\'');
    expect(cancelledDataCid).toBe(true);
  });

  it('fails fast in TypedEnbox on non-$publishable encrypted paths and detects $publishable mismatch in recordRepresentationsEqual', async () => {
    const uri = `https://example.com/drive-failfast/${crypto.randomUUID()}`;
    const { definition, typed } = createTypedDrive(uri);

    // TypedEnbox.records.create fails fast before even auto-configuring.
    await expect(typed.records.create('secret', {
      data      : { note: 'cannot publish' },
      published : true,
    })).rejects.toThrow('does not allow publishing');
    expect(typed.isConfigured).toBe(false);

    // TypedEnbox.records.set also fails fast on a non-$publishable encrypted singleton.
    await expect(typed.records.set('vaultConfig', {
      data      : { locked: true },
      published : true,
    })).rejects.toThrow('does not allow publishing');

    // recordRepresentationsEqual catches $publishable divergence.
    const publishableDef = structuredClone(definition);
    publishableDef.structure.secret.$publishable = true;
    const graphA = resolveModuleGraph(definition, (): undefined => undefined, { requireKeyAgreement: false });
    const graphB = resolveModuleGraph(publishableDef, (): undefined => undefined, { requireKeyAgreement: false });
    expect(recordRepresentationsEqual(
      graphA.nodesByDeclaredPath.get('secret')!,
      graphB.nodesByDeclaredPath.get('secret')!,
    )).toBe(false);
    expect(recordRepresentationsEqual(
      graphA.nodesByDeclaredPath.get('file')!,
      graphB.nodesByDeclaredPath.get('file')!,
    )).toBe(true);
  });
});
