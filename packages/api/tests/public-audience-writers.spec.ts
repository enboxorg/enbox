import type { BearerDid } from '@enbox/dids';
import type { ModuleDefinition, PublicAudienceKeyEncryption } from '@enbox/dwn-sdk-js';

import sinon from 'sinon';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import {
  DataStream,
  PUBLIC_AUDIENCE_DERIVATION_SCHEME,
  Records,
  resolveModuleGraph,
  Time,
} from '@enbox/dwn-sdk-js';

import { PlatformAgentTestHarness } from '@enbox/agent/test';
import { DwnInterface, EnboxUserAgent } from '@enbox/agent';

import { defineModule } from '../src/define-module.js';
import { DwnApi } from '../src/dwn-api.js';
import { recordCodecs } from '../src/record-codec.js';
import { recordRepresentationsEqual } from '../src/module-definition-utils.js';
import { testDwnUrl } from './utils/test-config.js';
import { TypedEnbox } from '../src/typed-enbox.js';

const testDwnUrls: string[] = [testDwnUrl];
const textEncoder = new TextEncoder();

function createNotebookDefinition(
  uri: string,
  publicAudience: readonly string[] = ['delta', 'attachment'],
): ModuleDefinition {
  return {
    module    : uri,
    published : true,
    types     : {
      notebook: {
        dataFormats        : ['application/json'],
        encryptionRequired : true,
        schema             : `${uri}/notebook`,
      },
      admin: {
        dataFormats : ['application/json'],
        schema      : `${uri}/admin`,
      },
      editor: {
        dataFormats : ['application/json'],
        schema      : `${uri}/editor`,
      },
      page: {
        dataFormats        : ['application/json'],
        encryptionRequired : true,
        schema             : `${uri}/page`,
      },
      delta: {
        dataFormats        : ['application/octet-stream'],
        encryptionRequired : true,
        schema             : `${uri}/delta`,
      },
      attachment: {
        dataFormats        : ['application/octet-stream'],
        encryptionRequired : true,
        schema             : `${uri}/attachment`,
      },
    },
    structure: {
      notebook: {
        $actions: [
          { role: 'notebook/admin', can: ['read'] },
          { role: 'notebook/editor', can: ['read'] },
        ],
        admin  : { $role: true },
        editor : { $role: true },
        page   : {
          $publishable    : true,
          $publicAudience : publicAudience,
          $actions        : [
            { role: 'notebook/admin', can: ['read'] },
            { role: 'notebook/editor', can: ['read'] },
          ],
          delta: {
            $immutable : true,
            $squash    : true,
            $actions   : [
              { role: 'notebook/admin', can: ['create', 'read', 'squash', 'co-delete'] },
              { role: 'notebook/editor', can: ['create', 'read'] },
            ],
          },
          attachment: {
            $immutable : true,
            $actions   : [
              { role: 'notebook/admin', can: ['create', 'read', 'co-delete'] },
              { role: 'notebook/editor', can: ['create', 'read'] },
            ],
          },
        },
      },
    },
  };
}

describe('Public audience ($publicAudience) writers in @enbox/api', () => {
  let harness: PlatformAgentTestHarness;
  let aliceDid: BearerDid;
  let dwnAlice: DwnApi;

  beforeAll(async () => {
    harness = await PlatformAgentTestHarness.setup({
      agentClass       : EnboxUserAgent,
      agentStores      : 'memory',
      testDataLocation : `__TESTDATA__/public-audience-api-${crypto.randomUUID()}`,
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

  function createTypedNotebook(uri: string, publicAudience?: readonly string[]): {
    definition: ModuleDefinition;
    typed: TypedEnbox<ModuleDefinition, {
      notebook: ReturnType<typeof recordCodecs.json<{ title: string }>>;
      admin: ReturnType<typeof recordCodecs.json<Record<string, never>>>;
      editor: ReturnType<typeof recordCodecs.json<Record<string, never>>>;
      page: ReturnType<typeof recordCodecs.json<{ title: string }>>;
      delta: ReturnType<typeof recordCodecs.bytes>;
      attachment: ReturnType<typeof recordCodecs.bytes>;
    }>;
  } {
    const definition = createNotebookDefinition(uri, publicAudience);
    const typedModule = defineModule({
      definition,
      codecs: {
        notebook   : recordCodecs.json<{ title: string }>(),
        admin      : recordCodecs.json<Record<string, never>>(),
        editor     : recordCodecs.json<Record<string, never>>(),
        page       : recordCodecs.json<{ title: string }>(),
        delta      : recordCodecs.bytes(),
        attachment : recordCodecs.bytes(),
      },
    });
    return {
      definition,
      typed: new TypedEnbox(dwnAlice, typedModule),
    };
  }

  it('compares sorted $publicAudience member sets in recordRepresentationsEqual', () => {
    const uri = 'https://example.com/public-audience-cmp';
    const defDeltaAttachment = createNotebookDefinition(uri, ['delta', 'attachment']);
    const defAttachmentDelta = createNotebookDefinition(uri, ['attachment', 'delta']);
    const defDeltaOnly = createNotebookDefinition(uri, ['delta']);
    const defAttachmentOnly = createNotebookDefinition(uri, ['attachment']);
    const defNone = structuredClone(defDeltaAttachment);
    delete defNone.structure.notebook.page.$publicAudience;

    const graphDA = resolveModuleGraph(defDeltaAttachment, (): undefined => undefined, { requireKeyAgreement: false });
    const graphAD = resolveModuleGraph(defAttachmentDelta, (): undefined => undefined, { requireKeyAgreement: false });
    const graphD = resolveModuleGraph(defDeltaOnly, (): undefined => undefined, { requireKeyAgreement: false });
    const graphA = resolveModuleGraph(defAttachmentOnly, (): undefined => undefined, { requireKeyAgreement: false });
    const graphNone = resolveModuleGraph(defNone, (): undefined => undefined, { requireKeyAgreement: false });

    // Reordered identical member sets are equal.
    expect(recordRepresentationsEqual(
      graphDA.nodesByDeclaredPath.get('notebook/page')!,
      graphAD.nodesByDeclaredPath.get('notebook/page')!,
    )).toBe(true);

    // Adding, removing, replacing, or omitting $publicAudience produces inequality.
    expect(recordRepresentationsEqual(
      graphDA.nodesByDeclaredPath.get('notebook/page')!,
      graphD.nodesByDeclaredPath.get('notebook/page')!,
    )).toBe(false);
    expect(recordRepresentationsEqual(
      graphD.nodesByDeclaredPath.get('notebook/page')!,
      graphA.nodesByDeclaredPath.get('notebook/page')!,
    )).toBe(false);
    expect(recordRepresentationsEqual(
      graphDA.nodesByDeclaredPath.get('notebook/page')!,
      graphNone.nodesByDeclaredPath.get('notebook/page')!,
    )).toBe(false);
    expect(recordRepresentationsEqual(
      graphNone.nodesByDeclaredPath.get('notebook/page')!,
      graphNone.nodesByDeclaredPath.get('notebook/page')!,
    )).toBe(true);
  });

  it('supports TypedEnbox page create, member writes, metadata-only publish/withdraw/republish, and replacement-data edits', async () => {
    const uri = `https://example.com/typed-notesd/${crypto.randomUUID()}`;
    const { typed } = createTypedNotebook(uri, ['delta', 'attachment']);
    const firstConfig = await typed.configure();
    expect(firstConfig.status.code).toBe(202);

    // Re-configuring with reordered $publicAudience is a 200 no-op.
    const { typed: reorderedTyped } = createTypedNotebook(uri, ['attachment', 'delta']);
    const secondConfig = await reorderedTyped.configure();
    expect(secondConfig.status.code).toBe(200);

    // TypedEnbox fails fast when attempting to directly publish a listed $publicAudience member.
    await expect(typed.records.create('notebook/page/delta', {
      data            : textEncoder.encode('cannot-publish-member'),
      parentContextId : 'ctx/page',
      published       : true,
    })).rejects.toThrow('does not allow publishing');

    // Create notebook, private page, immutable delta, and immutable attachment.
    const notebook = await typed.records.create('notebook', {
      data: { title: 'My Notebook' },
    });
    const page = await typed.records.create('notebook/page', {
      data            : { title: 'Draft Page' },
      parentContextId : notebook.contextId,
    });
    expect(page.published).toBeUndefined();
    expect(page.encryption?.publicAudience).toBeDefined();
    expect(page.encryption?.disclosedCek).toBeUndefined();
    expect(page.encryption?.disclosedAudienceKey).toBeUndefined();
    const initialBundle = structuredClone(page.encryption!.publicAudience!);

    const deltaPayload = textEncoder.encode('initial-crdt-delta');
    const delta = await typed.records.create('notebook/page/delta', {
      data            : deltaPayload,
      parentContextId : page.contextId,
    });
    const deltaAudienceWraps = delta.encryption!.keyEncryption.filter(
      (entry): entry is PublicAudienceKeyEncryption => entry.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME,
    );
    expect(deltaAudienceWraps).toHaveLength(1);
    expect(deltaAudienceWraps[0].keyId).toBe(initialBundle.keyId);

    const attachmentPayload = textEncoder.encode('png-bytes');
    const attachment = await typed.records.create('notebook/page/attachment', {
      data            : attachmentPayload,
      parentContextId : page.contextId,
    });
    expect(attachment.encryption!.keyEncryption.some(
      (entry): boolean => entry.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME && entry.keyId === initialBundle.keyId,
    )).toBe(true);

    // Metadata-only publish via Record.update({ published: true }): zero dataStream and zero extra RecordsRead!
    const processSpy = sinon.spy(harness.agent, 'processDwnRequest');
    await Time.minimalSleep();
    await page.update({ published: true });

    const callsDuringPublish = processSpy.getCalls();
    const writeCalls = callsDuringPublish.filter(
      (call): boolean => call.args[0].messageType === DwnInterface.RecordsWrite,
    );
    const readCalls = callsDuringPublish.filter(
      (call): boolean => call.args[0].messageType === DwnInterface.RecordsRead,
    );
    expect(writeCalls).toHaveLength(1);
    expect(writeCalls[0].args[0].dataStream).toBeUndefined();
    expect(readCalls).toHaveLength(0);
    processSpy.restore();

    expect(page.published).toBe(true);
    expect(page.encryption?.publicAudience).toEqual(initialBundle);
    expect(page.encryption?.disclosedCek).toBeDefined();
    expect(page.encryption?.disclosedAudienceKey).toBeDefined();
    const publishedDisclosedCek = page.encryption!.disclosedCek!;
    const publishedAudienceKey = page.encryption!.disclosedAudienceKey!;

    // Verify stored delta ciphertext decrypts with the page's disclosed audience key.
    const rawDeltaRead = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsRead,
      messageParams : { filter: { recordId: delta.id } },
    });
    expect(rawDeltaRead.reply.status.code).toBe(200);
    const decryptedDelta = await DataStream.toBytes(await Records.decryptWithPublicAudience(
      rawDeltaRead.reply.entry!.recordsWrite,
      rawDeltaRead.reply.entry!.data!,
      Records.getDisclosedAudienceKeyBytes(page.rawMessage as any)!,
    ));
    expect(decryptedDelta).toEqual(deltaPayload);

    // Metadata-only withdraw strips both disclosures & datePublished while preserving publicAudience on handle.
    await Time.minimalSleep();
    await page.update({ published: false });
    expect(page.published).toBe(false);
    expect(page.datePublished).toBeUndefined();
    expect(page.encryption?.disclosedCek).toBeUndefined();
    expect(page.encryption?.disclosedAudienceKey).toBeUndefined();
    expect(page.encryption?.publicAudience).toEqual(initialBundle);

    // Republish reopens the exact same seal.
    await Time.minimalSleep();
    await page.update({ published: true });
    expect(page.published).toBe(true);
    expect(page.encryption?.disclosedCek).toBe(publishedDisclosedCek);
    expect(page.encryption?.disclosedAudienceKey).toBe(publishedAudienceKey);

    // Replacement-data edit while published mints fresh CEK while keeping publicAudience + disclosedAudienceKey.
    await Time.minimalSleep();
    await page.update({ data: { title: 'Published Edited Title' } });
    expect(page.published).toBe(true);
    expect(page.encryption?.publicAudience).toEqual(initialBundle);
    expect(page.encryption?.disclosedAudienceKey).toBe(publishedAudienceKey);
    expect(page.encryption?.disclosedCek).toBeDefined();
    expect(page.encryption?.disclosedCek).not.toBe(publishedDisclosedCek);
    expect(await page.value()).toEqual({ title: 'Published Edited Title' });

    // Replacement-data edit while withdrawing strips disclosures and preserves publicAudience.
    await Time.minimalSleep();
    await page.update({ data: { title: 'Private Edited Title' }, published: false });
    expect(page.published).toBe(false);
    expect(page.datePublished).toBeUndefined();
    expect(page.encryption?.publicAudience).toEqual(initialBundle);
    expect(page.encryption?.disclosedCek).toBeUndefined();
    expect(page.encryption?.disclosedAudienceKey).toBeUndefined();
    expect(await page.value()).toEqual({ title: 'Private Edited Title' });
  });
});
