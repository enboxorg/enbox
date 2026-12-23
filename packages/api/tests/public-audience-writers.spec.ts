import type { AnonymousDwnApi } from '@enbox/agent';
import type { BearerDid } from '@enbox/dids';
import type { ModuleDefinition, RecordsWriteMessage } from '@enbox/dwn-sdk-js';

import sinon from 'sinon';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';

import { PlatformAgentTestHarness } from '@enbox/agent/test';
import { DwnInterface, EnboxUserAgent } from '@enbox/agent';
import { Message, resolveModuleGraph } from '@enbox/dwn-sdk-js';

import { defineModule } from '../src/define-module.js';
import { Enbox } from '../src/enbox.js';
import { ReadOnlyRecord } from '../src/read-only-record.js';
import { recordCodecs } from '../src/record-codec.js';
import { recordRepresentationsEqual } from '../src/module-definition-utils.js';

import { testDwnUrl } from './utils/test-config.js';

const notesdDefinition = {
  module    : 'https://example.com/modules/api-public-audience',
  published : true,
  types     : {
    notebook: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://example.com/schemas/notebook',
    },
    page: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://example.com/schemas/page',
    },
    delta: {
      dataFormats        : ['application/octet-stream'],
      encryptionRequired : true,
    },
    attachment: {
      dataFormats        : ['application/octet-stream'],
      encryptionRequired : true,
    },
    secret: {
      dataFormats        : ['text/plain'],
      encryptionRequired : true,
    },
    singletonSecret: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
    },
    standalone: {
      dataFormats        : ['text/plain'],
      encryptionRequired : true,
    },
  },
  structure: {
    secret          : {},
    singletonSecret : { $recordLimit: { max: 1 } },
    standalone      : { $publishable: true },
    notebook        : {
      page: {
        $publishable    : true,
        $publicAudience : ['delta', 'attachment'],
        delta           : { $immutable: true, $squash: true },
        attachment      : { $immutable: true },
      },
    },
  },
} as const satisfies ModuleDefinition;

const typedNotesd = defineModule({
  definition : notesdDefinition,
  codecs     : {
    notebook        : recordCodecs.json<{ title: string }>(),
    page            : recordCodecs.json<{ title: string }>(),
    delta           : recordCodecs.bytes(),
    attachment      : recordCodecs.bytes(),
    secret          : recordCodecs.text(),
    singletonSecret : recordCodecs.json<{ token: string }>(),
    standalone      : recordCodecs.text(),
  },
});

describe('@enbox/api publicAudience writers, ReadOnlyRecord decryption & definition comparison', () => {
  afterEach(() => {
    sinon.restore();
  });

  describe('recordRepresentationsEqual()', () => {
    function pageNode(overrides: { $publishable?: boolean; $publicAudience?: string[] }): ReturnType<typeof resolveModuleGraph>['nodesByDeclaredPath'] extends Map<string, infer V> ? V : never {
      const def: ModuleDefinition = {
        ...notesdDefinition,
        structure: {
          ...notesdDefinition.structure,
          notebook: {
            page: {
              ...(overrides.$publishable === undefined ? {} : { $publishable: overrides.$publishable }),
              ...(overrides.$publicAudience === undefined ? {} : { $publicAudience: overrides.$publicAudience }),
              delta      : { $immutable: true, $squash: true },
              attachment : { $immutable: true },
            },
          },
        },
      };
      return resolveModuleGraph(def).nodesByDeclaredPath.get('notebook/page')!;
    }

    it('treats $publicAudience as an order-independent set and detects $publishable or membership differences', () => {
      const a = pageNode({ $publishable: true, $publicAudience: ['delta', 'attachment'] });
      const b = pageNode({ $publishable: true, $publicAudience: ['attachment', 'delta'] });
      const onlyDelta = pageNode({ $publishable: true, $publicAudience: ['delta'] });
      const noAudience = pageNode({ $publishable: true });
      const notPublishable = pageNode({ $publishable: false });

      expect(recordRepresentationsEqual(a as any, b as any)).toBe(true);
      expect(recordRepresentationsEqual(a as any, onlyDelta as any)).toBe(false);
      expect(recordRepresentationsEqual(a as any, noAudience as any)).toBe(false);
      expect(recordRepresentationsEqual(noAudience as any, notPublishable as any)).toBe(false);
    });
  });

  describe('ReadOnlyRecord stream guards', () => {
    const baseMessage = {
      recordId      : 'rec-1',
      authorization : { signature: { payload: 'p', signatures: [{ protected: 'h', signature: 's' }] } },
      descriptor    : {
        dataCid          : 'cid-expected',
        dataFormat       : 'text/plain',
        dataSize         : 5,
        dateCreated      : '2026-01-01T00:00:00.000000Z',
        interface        : 'Records',
        messageTimestamp : '2026-01-01T00:00:00.000000Z',
        method           : 'Write',
        published        : true,
        datePublished    : '2026-01-01T00:00:00.000000Z',
      },
    } as unknown as RecordsWriteMessage;

    it('cancels returned stream and throws on recordId or dataCid mismatch', async () => {
      for (const [label, wrongMsg, expectedErr] of [
        ['recordId', { ...baseMessage, recordId: 'rec-other' }, 'returned record \'rec-other\''],
        ['dataCid', { ...baseMessage, descriptor: { ...baseMessage.descriptor, dataCid: 'cid-other' } }, 'returned data CID \'cid-other\''],
      ] as const) {
        let cancelled = false;
        const stream = new ReadableStream<Uint8Array>({
          cancel(): void {
            cancelled = true;
          },
          start(controller): void {
            controller.enqueue(new Uint8Array([1, 2, 3]));
          },
        });
        const anonStub = {
          recordsRead: sinon.stub().resolves({
            status : { code: 200, detail: 'OK' },
            entry  : { recordsWrite: wrongMsg, data: stream },
          }),
        } as unknown as AnonymousDwnApi;

        const record = new ReadOnlyRecord({
          anonymousDwn : anonStub,
          rawMessage   : baseMessage,
          remoteOrigin : 'did:example:alice',
        });

        await expect(record.data.text(), label).rejects.toThrow(expectedErr);
        expect(cancelled).toBe(true);
      }
    });
  });

  describe('TypedEnbox & ReadOnlyRecord end-to-end', () => {
    let harness: PlatformAgentTestHarness;
    let aliceDid: BearerDid;
    let enbox: Enbox;

    beforeAll(async () => {
      harness = await PlatformAgentTestHarness.setup({
        agentClass  : EnboxUserAgent,
        agentStores : 'memory',
      });
      await harness.clearStorage();
      await harness.createAgentDid();

      const identity = await harness.createIdentity({ name: 'Alice', testDwnUrls: [testDwnUrl] });
      aliceDid = identity.did;

      enbox = new Enbox({ agent: harness.agent, connectedDid: aliceDid.uri });
      await enbox.using(typedNotesd).configure();

      // Mirror the installed module definition to the remote DWN so remote writes & anonymous reads work.
      const modQuery = await harness.agent.dwn.processRequest({
        author        : aliceDid.uri,
        target        : aliceDid.uri,
        messageType   : DwnInterface.ModulesQuery,
        messageParams : { filter: { module: notesdDefinition.module } },
      });
      const configuredDef = modQuery.reply.entries![0].descriptor.definition;
      const sendMod = await harness.agent.dwn.sendRequest({
        author        : aliceDid.uri,
        target        : aliceDid.uri,
        messageType   : DwnInterface.ModulesConfigure,
        messageParams : { definition: configuredDef },
      });
      expect(sendMod.reply.status.code).toBe(202);
    });

    afterAll(async () => {
      await harness.clearStorage();
      await harness.closeStorage();
    });

    it('fails fast in TypedEnbox.records.create and records.set for non-$publishable encrypted paths', async () => {
      const app = enbox.using(typedNotesd);

      await expect(app.records.create('secret', {
        data      : 'top-secret',
        published : true,
      })).rejects.toThrow('does not allow publishing');

      await expect(app.records.set('singletonSecret', {
        data      : { token: 'x' },
        published : true,
      })).rejects.toThrow('does not allow publishing');
    });

    async function pushRecord(record: { rawMessage: Record<string, unknown> }): Promise<void> {
      const messageCid = await Message.getCid(record.rawMessage as unknown as RecordsWriteMessage);
      const res = await harness.agent.dwn.sendRequest({
        author      : aliceDid.uri,
        target      : aliceDid.uri,
        messageType : DwnInterface.RecordsWrite,
        messageCid,
      });
      expect([202, 204]).toContain(res.reply.status.code);
    }

    it('publishes, refreshes metadata on lazy reads, decrypts >30KB payloads anonymously, withdraws, and replaces data', async () => {
      const app = enbox.using(typedNotesd);
      const anon = Enbox.anonymous();

      // 1. Notebook + page + delta + attachment via TypedEnbox.
      const nb = await app.records.create('notebook', { data: { title: 'Public Docs' } });
      await pushRecord(nb);

      const page = await app.records.create('notebook/page', {
        data            : { title: 'Hello Public World' },
        parentContextId : nb.contextId,
      });
      await pushRecord(page);

      const delta = await app.records.create('notebook/page/delta', {
        data            : new TextEncoder().encode('delta-payload'),
        dataFormat      : 'application/octet-stream',
        parentContextId : page.contextId,
      });
      expect(delta.encryption?.publicAudience).toBeUndefined();
      expect(delta.encryption?.keyEncryption.some((e): boolean => e.derivationScheme === 'publicAudience')).toBe(true);

      // Publish page in 1 update & send to remote DWN.
      await page.update({ published: true });
      expect(page.published).toBe(true);
      expect(page.encryption?.disclosedAudienceKey).toBeDefined();
      await pushRecord(page);

      // Anonymous query (inline <= 30KB) decrypts page automatically via ReadOnlyRecord.
      const anonPageQuery = await anon.dwn.records.query({
        from   : aliceDid.uri,
        filter : { recordId: page.id },
      });
      expect(anonPageQuery.records).toHaveLength(1);
      expect(await anonPageQuery.records[0].data.json()).toEqual({ title: 'Hello Public World' });

      // 2. Large (>30KB) standalone $publishable record exercises lazy ReadOnlyRecord.readRecordData() & metadata refresh.
      const largeBody = 'L'.repeat(40 * 1024);
      const largeRec = await app.records.create('standalone', {
        data      : largeBody,
        published : true,
        tags      : { rev: '1' },
      });
      await pushRecord(largeRec);

      // Obtain a stale query handle before metadata update (no inline encodedData because > 30KB).
      const staleAnonQuery = await anon.dwn.records.query({
        from   : aliceDid.uri,
        filter : { recordId: largeRec.id },
      });
      expect(staleAnonQuery.records).toHaveLength(1);
      const staleAnonRecord = staleAnonQuery.records[0];

      // Also obtain a stale authenticated Record handle via local query (no inline data because > 30KB).
      const staleAuthQuery = await app.records.query('standalone', {
        filter: { recordId: largeRec.id },
      });
      expect(staleAuthQuery.records).toHaveLength(1);
      const staleAuthRecord = staleAuthQuery.records[0];

      // Perform a metadata-only tag update (same dataCid, newer timestamp) locally and remotely.
      await largeRec.update({ tags: { rev: '2' } });
      await pushRecord(largeRec);

      // Reading data from both stale handles decrypts correctly AND refreshes tags via isNewerRecordsWrite.
      expect(await staleAnonRecord.data.text()).toBe(largeBody);
      expect(staleAnonRecord.tags).toEqual({ rev: '2' });

      expect(await staleAuthRecord.data.text()).toBe(largeBody);
      expect(staleAuthRecord.tags).toEqual({ rev: '2' });

      // Anonymous direct RecordsRead (stream path) also decrypts seamlessly.
      const anonRead = await anon.dwn.records.read({
        from   : aliceDid.uri,
        filter : { recordId: largeRec.id },
      });
      expect(anonRead.record).toBeDefined();
      expect(await anonRead.record!.data.text()).toBe(largeBody);

      // 3. Withdraw page -> anonymous query returns 0 records; replacement-data republish works.
      await page.update({ published: false });
      expect(page.encryption?.disclosedAudienceKey).toBeUndefined();
      await pushRecord(page);

      const withdrawnQuery = await anon.dwn.records.query({
        from   : aliceDid.uri,
        filter : { recordId: page.id },
      });
      expect(withdrawnQuery.records).toHaveLength(0);

      await page.update({ data: { title: 'Updated Public Page' }, published: true });
      await pushRecord(page);
      const republishedQuery = await anon.dwn.records.query({
        from   : aliceDid.uri,
        filter : { recordId: page.id },
      });
      expect(republishedQuery.records).toHaveLength(1);
      expect(await republishedQuery.records[0].data.json()).toEqual({ title: 'Updated Public Page' });
    });
  });
});
