import type { EnboxTestContext } from '@enbox/api/testing';
import type { DidResolutionResult, DidResolver } from '@enbox/dids';
import type { DwnRpcRequest, DwnRpcResponse, EnboxRpc } from '@enbox/dwn-clients';

import { AnonymousDwnApi } from '@enbox/agent';
import { BillsModule } from '../src/generated/bills.js';
import { CareerHistoryModule } from '../src/generated/career-history.js';
import { createEnboxTestContext } from '@enbox/api/testing';
import { createYjs1Doc } from '@enbox/crdt/yjs1';
import { MediaLibraryModule } from '../src/generated/media-library.js';
import { PlacesModule } from '../src/generated/places.js';
import { recordData } from './utils/record-examples.js';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { DataStream, DwnInterfaceName, DwnMethodName } from '@enbox/dwn-sdk-js';
import { defineApplicationManifest, DwnReaderApi, PublicAudienceAccessLostError } from '@enbox/api';
import { NotebookCodecs, NotebookModule } from '../src/generated/notebook.js';

async function toDataStream(data: DwnRpcRequest['data']): Promise<ReadableStream<Uint8Array> | undefined> {
  if (data instanceof Uint8Array) {
    return DataStream.fromBytes(data);
  }
  if (data instanceof Blob) {
    return DataStream.fromBytes(new Uint8Array(await data.arrayBuffer()));
  }
  return undefined;
}

function createInProcessReader(context: EnboxTestContext): DwnReaderApi {
  const ownerDid = context.enbox.connectedDid;
  const dwnNode = context.enbox.agent.dwn.node;

  const didResolver: DidResolver = {
    resolve: async (didUri: string): Promise<DidResolutionResult> => {
      const identity = await context.enbox.agent.did.get({ didUri });
      if (identity === undefined) {
        return {
          didDocument           : null,
          didDocumentMetadata   : {},
          didResolutionMetadata : { error: 'notFound' },
        };
      }
      const existingServices = identity.document.service ?? [];
      const hasDwnService = existingServices.some((service): boolean => service.type === 'DecentralizedWebNode');
      const didDocument = hasDwnService
        ? identity.document
        : {
          ...identity.document,
          service: [
            ...existingServices,
            {
              id              : `${identity.uri}#dwn`,
              type            : 'DecentralizedWebNode',
              serviceEndpoint : 'http://in-process.dwn',
            },
          ],
        };
      return {
        didDocument,
        didDocumentMetadata   : identity.metadata,
        didResolutionMetadata : {},
      };
    },
  } as DidResolver;

  const rpcClient: EnboxRpc = {
    get transportProtocols(): string[] {
      return ['http:'];
    },
    sendDwnRequest: async (request: DwnRpcRequest): Promise<DwnRpcResponse> => {
      const rawData = await toDataStream(request.data);
      const reply = await dwnNode.processMessage(request.targetDid, request.message, { dataStream: rawData });
      if (
        request.message.descriptor.interface === DwnInterfaceName.Records &&
        request.message.descriptor.method === DwnMethodName.Read &&
        'entry' in reply &&
        reply.entry?.data !== undefined
      ) {
        const bytes = await DataStream.toBytes(reply.entry.data);
        const data = new ReadableStream<Uint8Array>({
          start(controller): void {
            controller.enqueue(bytes);
            controller.close();
          },
        });
        return {
          ...reply,
          entry: { ...reply.entry, data },
        } as unknown as DwnRpcResponse;
      }
      return reply as unknown as DwnRpcResponse;
    },
    getServerInfo: async (): Promise<never> => {
      throw new Error(`getServerInfo is unused for in-process reader (${ownerDid}).`);
    },
  };

  return new DwnReaderApi(new AnonymousDwnApi({ didResolver, rpcClient }));
}

describe('selective publication ($publishable and $publicAudience) on catalog modules', () => {
  let context: EnboxTestContext;
  let reader: DwnReaderApi;
  let ownerDid: string;

  beforeAll(async () => {
    const application = defineApplicationManifest({
      modules: [NotebookModule, PlacesModule, CareerHistoryModule, MediaLibraryModule, BillsModule],
    });
    context = await createEnboxTestContext({ application });
    ownerDid = context.enbox.connectedDid;
    reader = createInProcessReader(context);
  }, 60_000);

  afterAll(async () => {
    await context.close();
  });

  it('publishes and withdraws a Notebook page with its $publicAudience delta and attachment children', async () => {
    const notebookApi = context.enbox.using(NotebookModule);
    const notebook = await notebookApi.records.create('notebook', { data: { name: 'Public notes' } });
    const page = await notebookApi.records.create('notebook/page', {
      parentContextId : notebook.contextId,
      data            : { title: 'Field Guide' },
    });

    const crdt = createYjs1Doc();
    let deltaBytes: Uint8Array;
    try {
      crdt.insertText(0, 'Published notebook body.');
      deltaBytes = crdt.encodeFullState();
    } finally {
      crdt.destroy();
    }

    const delta = await notebookApi.records.create('notebook/page/delta', {
      parentContextId : page.contextId,
      data            : deltaBytes,
    });
    const attachment = await notebookApi.records.create('notebook/page/attachment', {
      parentContextId : page.contextId,
      data            : {
        filename : 'guide.txt',
        mimeType : 'text/plain',
        blob     : new Blob(['Attached guide bytes.'], { type: 'text/plain' }),
      },
    });

    // Unpublished encrypted page is inaccessible to anonymous readers.
    await expect(
      reader.records.openPublicAudience({ from: ownerDid, module: NotebookModule, recordId: page.id }),
    ).rejects.toThrow(PublicAudienceAccessLostError);

    // Selectively publish the page without rewriting delta or attachment records.
    await page.update({ published: true });

    const view = await reader.records.openPublicAudience({
      from     : ownerDid,
      module   : NotebookModule,
      recordId : page.id,
    });
    try {
      expect(await view.page.data.json()).toEqual({ title: 'Field Guide' });

      const deltas = await view.query('delta');
      expect(deltas.status.code).toBe(200);
      expect(deltas.records.map((record): string => record.id)).toEqual([delta.id]);
      const materialized = createYjs1Doc();
      try {
        materialized.applyDurable(await deltas.records[0].data.bytes(), { recordId: delta.id });
        expect(materialized.getText()).toBe('Published notebook body.');
      } finally {
        materialized.destroy();
      }

      const loadedAttachment = await view.read('attachment', attachment.id);
      expect(loadedAttachment.status.code).toBe(200);
      expect(loadedAttachment.record).toBeDefined();
      const envelopeBytes = await loadedAttachment.record!.data.bytes();
      const decodedAttachment = await NotebookCodecs.attachment.decode(
        recordData(new Blob([envelopeBytes], { type: 'application/octet-stream' })),
        'application/octet-stream',
      );
      expect(decodedAttachment.filename).toBe('guide.txt');
      expect(decodedAttachment.mimeType).toBe('text/plain');
      expect(await decodedAttachment.blob.text()).toBe('Attached guide bytes.');

      // Withdrawing publication revokes anonymous access immediately without rewriting children.
      await page.update({ published: false });
      await expect(view.refreshPage()).rejects.toThrow(PublicAudienceAccessLostError);
    } finally {
      await view.close();
    }

    await expect(
      reader.records.openPublicAudience({ from: ownerDid, module: NotebookModule, recordId: page.id }),
    ).rejects.toThrow(PublicAudienceAccessLostError);
  }, 30_000);

  it('publishes and withdraws standalone $publishable records in Places and Career History', async () => {
    const placesApi = context.enbox.using(PlacesModule);
    const place = await placesApi.records.create('place', {
      data: { name: 'Cedar Roasters', category: 'cafe', coordinates: { latitude: 47.61, longitude: -122.33 } },
    });

    const beforePublish = await reader.records.read({ from: ownerDid, filter: { recordId: place.id } });
    expect(beforePublish.status.code).toBe(401);

    await place.update({ published: true });
    const afterPublish = await reader.records.read({ from: ownerDid, filter: { recordId: place.id } });
    expect(afterPublish.status.code).toBe(200);
    expect(await afterPublish.record!.data.json()).toEqual({
      name        : 'Cedar Roasters',
      category    : 'cafe',
      coordinates : { latitude: 47.61, longitude: -122.33 },
    });

    await place.update({ published: false });
    const afterWithdraw = await reader.records.read({ from: ownerDid, filter: { recordId: place.id } });
    expect(afterWithdraw.status.code).toBe(401);

    const careerApi = context.enbox.using(CareerHistoryModule);
    const work = await careerApi.records.create('work', {
      data      : { name: 'Cedar Maps', position: 'Cartographer', startDate: '2020-09' },
      published : true,
    });
    const publicWork = await reader.records.read({ from: ownerDid, filter: { recordId: work.id } });
    expect(publicWork.status.code).toBe(200);
    expect(await publicWork.record!.data.json()).toEqual({
      name      : 'Cedar Maps',
      position  : 'Cartographer',
      startDate : '2020-09',
    });
  }, 30_000);

  it('exposes only listed $publicAudience annotations on Media Library while keeping activity private', async () => {
    const mediaApi = context.enbox.using(MediaLibraryModule);
    const book = await mediaApi.records.create('work', {
      data: { '@type': 'Book', name: 'The Dispossessed' },
    });
    const review = await mediaApi.records.create('work/annotation', {
      parentContextId : book.contextId,
      data            : { kind: 'review', body: 'A standout science-fiction novel.' },
    });
    const activity = await mediaApi.records.create('work/activity', {
      parentContextId : book.contextId,
      data            : { kind: 'progress', mode: 'read', recordedAt: '2026-06-01T12:00:00Z', position: { unit: 'page', value: 80 } },
    });

    await book.update({ published: true });

    const view = await reader.records.openPublicAudience({
      from     : ownerDid,
      module   : MediaLibraryModule,
      recordId : book.id,
    });
    try {
      const annotations = await view.query('annotation');
      expect(annotations.status.code).toBe(200);
      expect(annotations.records.map((record): string => record.id)).toEqual([review.id]);
      expect(await annotations.records[0].data.json()).toEqual({
        kind : 'review',
        body : 'A standout science-fiction novel.',
      });
    } finally {
      await view.close();
    }

    // Unlisted activity child stays strictly private even while its parent work is published.
    const privateActivity = await reader.records.read({ from: ownerDid, filter: { recordId: activity.id } });
    expect(privateActivity.status.code).toBe(401);

    // Nested series/episode can also be published independently with its own annotation audience.
    const series = await mediaApi.records.create('series', {
      data: { '@type': 'PodcastSeries', name: 'Field Notes' },
    });
    const episode = await mediaApi.records.create('series/episode', {
      parentContextId : series.contextId,
      data            : { '@type': 'PodcastEpisode', name: 'Episode 14' },
      published       : true,
    });
    const episodeNote = await mediaApi.records.create('series/episode/annotation', {
      parentContextId : episode.contextId,
      data            : { kind: 'note', body: 'Maps simplify to clarify.' },
    });
    const episodeView = await reader.records.openPublicAudience({
      from     : ownerDid,
      module   : MediaLibraryModule,
      recordId : episode.id,
    });
    try {
      const episodeAnnotations = await episodeView.query('annotation');
      expect(episodeAnnotations.status.code).toBe(200);
      expect(episodeAnnotations.records.map((record): string => record.id)).toEqual([episodeNote.id]);
    } finally {
      await episodeView.close();
    }
  }, 30_000);

  it('rejects publishing records in strictly private encrypted modules', async () => {
    const billsApi = context.enbox.using(BillsModule);
    await expect(
      billsApi.records.create('bill', {
        data      : { payee: 'City Power', state: 'due', amount: { amount: '85.00', currency: 'USD' } },
        published : true,
      }),
    ).rejects.toThrow('$publishable');
  });
});
