import type { BearerDid, DidResolver } from '@enbox/dids';
import type {
  ContextKeyBundle,
  DataEncodedRecordsWriteMessage,
  DisclosedContextKey,
  GenericMessage,
  GenericMessageReply,
  MessageSigner,
  ModuleDefinition,
  ModulesConfigureMessage,
  ModulesQueryReply,
  PermissionConditions,
  PermissionScope,
  RecordsQueryReply,
  RecordsReadReply,
  RecordsSubscribeReply,
  RecordsWriteMessage,
} from '@enbox/dwn-sdk-js';
import type { PrivateKeyJwk, PublicKeyJwk } from '@enbox/crypto';

import { X25519 } from '@enbox/crypto';
import { beforeAll, describe, expect, it } from 'bun:test';
import {
  ContentEncryptionAlgorithm,
  CONTEXT_DERIVATION_SCHEME,
  CONTEXT_SEAL_DERIVATION_SCHEME,
  DataStream,
  DateSort,
  DwnInterfaceName,
  DwnMethodName,
  Encoder,
  Encryption,
  KeyAgreementAlgorithm,
  KeyDerivationScheme,
  ModulesConfigure,
  ModulesQuery,
  PermissionConditionPublication,
  PermissionsModule,
  RecordsDelete,
  RecordsQuery,
  RecordsRead,
  RecordsSubscribe,
  RecordsWrite,
  Time,
} from '@enbox/dwn-sdk-js';
import { DidJwk, UniversalResolver } from '@enbox/dids';

import { verifyRemoteDwnResponse } from '../src/remote-dwn-response.js';

import { deferred } from './utils/deferred.js';

const moduleUri = 'https://example.com/remote-response';
const otherModuleUri = 'https://example.com/other-module';
const recordSchema = 'https://example.com/schemas/note';
const textEncoder = new TextEncoder();

describe('verifyRemoteDwnResponse', () => {
  let attacker: BearerDid;
  let didResolver: DidResolver;
  let target: BearerDid;
  let attackerSigner: MessageSigner;
  let targetSigner: MessageSigner;

  beforeAll(async () => {
    [target, attacker] = await Promise.all([DidJwk.create(), DidJwk.create()]);
    [targetSigner, attackerSigner] = await Promise.all([signerForDid(target), signerForDid(attacker)]);
    didResolver = new UniversalResolver({ didResolvers: [DidJwk] });
  });

  function verifyResponse(message: GenericMessage, reply: GenericMessageReply): Promise<void> {
    return verifyRemoteDwnResponse({ didResolver, message, reply, targetDid: target.uri });
  }

  it('preserves unsuccessful query responses that contain no artifacts', async () => {
    const [modulesQuery, recordsQuery] = await Promise.all([
      ModulesQuery.create({ filter: { module: moduleUri } }),
      RecordsQuery.create({ filter: { module: moduleUri }, signer: targetSigner }),
    ]);
    const reply = { status: { code: 500, detail: 'Internal Server Error' } };

    await expect(verifyResponse(modulesQuery.message, reply)).resolves.toBeUndefined();
    await expect(verifyResponse(recordsQuery.message, reply)).resolves.toBeUndefined();
  });

  describe('ModulesQuery', () => {
    it('accepts a configuration signed directly by the target DID', async () => {
      const query = await ModulesQuery.create({ filter: { module: moduleUri } });
      const configure = await ModulesConfigure.create({
        definition : moduleDefinition(moduleUri),
        signer     : targetSigner,
      });
      const reply: ModulesQueryReply = {
        entries : [configure.message],
        status  : { code: 200, detail: 'OK' },
      };

      await expect(verifyResponse(query.message, reply)).resolves.toBeUndefined();
    });

    it('rejects a configuration signed by an attacker', async () => {
      const query = await ModulesQuery.create({ filter: { module: moduleUri } });
      const configure = await ModulesConfigure.create({
        definition : moduleDefinition(moduleUri),
        signer     : attackerSigner,
      });

      await expect(verifyResponse(query.message, moduleReply(configure.message)))
        .rejects.toThrow(`instead of '${target.uri}'`);
    });

    it('rejects a signed configuration whose definition was changed in transit', async () => {
      const query = await ModulesQuery.create({ filter: { module: moduleUri } });
      const configure = await ModulesConfigure.create({
        definition : moduleDefinition(moduleUri),
        signer     : targetSigner,
      });
      const tampered = structuredClone(configure.message);
      tampered.descriptor.definition.published = false;

      await expect(verifyResponse(query.message, moduleReply(tampered))).rejects.toThrow();
    });

    it('rejects a valid configuration for a different requested module', async () => {
      const query = await ModulesQuery.create({ filter: { module: moduleUri } });
      const configure = await ModulesConfigure.create({
        definition : moduleDefinition(otherModuleUri),
        signer     : targetSigner,
      });

      await expect(verifyResponse(query.message, moduleReply(configure.message)))
        .rejects.toThrow(`while '${moduleUri}' was requested`);
    });

    it('rejects multiple configurations for one exact module query', async () => {
      const query = await ModulesQuery.create({ filter: { module: moduleUri } });
      const configure = await ModulesConfigure.create({
        definition : moduleDefinition(moduleUri),
        signer     : targetSigner,
      });
      const reply = moduleReply(configure.message);
      reply.entries!.push(configure.message);

      await expect(verifyResponse(query.message, reply)).rejects.toThrow('multiple configurations');
    });

    it('rejects entries attached to an unsuccessful response', async () => {
      const query = await ModulesQuery.create({ filter: { module: moduleUri } });
      const configure = await ModulesConfigure.create({
        definition : moduleDefinition(moduleUri),
        signer     : targetSigner,
      });
      const reply = moduleReply(configure.message);
      reply.status = { code: 500, detail: 'Internal Server Error' };

      await expect(verifyResponse(query.message, reply)).rejects.toThrow('status 500 with entries');
    });

    it('rejects an unpublished configuration returned to an anonymous query', async () => {
      const query = await ModulesQuery.create({ filter: { module: moduleUri } });
      const configure = await ModulesConfigure.create({
        definition : { ...moduleDefinition(moduleUri), published: false },
        signer     : targetSigner,
      });

      await expect(verifyResponse(query.message, moduleReply(configure.message)))
        .rejects.toThrow('anonymous query returned unpublished module');
    });
  });

  describe('RecordsQuery', () => {
    it('accepts an authenticated matching record whose inline bytes match its descriptor', async () => {
      const data = textEncoder.encode('authentic record');
      const recordsWrite = await createRecordsWrite(data, targetSigner);
      const query = await RecordsQuery.create({
        filter : { recordId: recordsWrite.message.recordId },
        signer : targetSigner,
      });
      const reply = recordsQueryReply(recordsWrite.message, data);

      await expect(verifyResponse(query.message, reply)).resolves.toBeUndefined();
    });

    it('rejects signed records whose descriptor or signature was changed in transit', async () => {
      const data = textEncoder.encode('signed record');
      const recordsWrite = await createRecordsWrite(data, targetSigner);
      const query = await RecordsQuery.create({ filter: { recordId: recordsWrite.message.recordId }, signer: targetSigner });
      const changedDescriptor = structuredClone(recordsWrite.message);
      changedDescriptor.descriptor.dataFormat = 'application/json';
      const changedSignature = structuredClone(recordsWrite.message);
      const signature = changedSignature.authorization!.signature.signatures[0].signature;
      changedSignature.authorization!.signature.signatures[0].signature = replaceLastCharacter(signature);

      for (const message of [changedDescriptor, changedSignature]) {
        await expect(verifyResponse(query.message, recordsQueryReply(message, data))).rejects.toThrow();
      }
    });

    it('rejects an authenticated record outside the requested filter', async () => {
      const data = textEncoder.encode('wrong record');
      const recordsWrite = await createRecordsWrite(data, targetSigner);
      const query = await RecordsQuery.create({ filter: { recordId: 'not-the-returned-record' }, signer: targetSigner });

      await expect(verifyResponse(query.message, recordsQueryReply(recordsWrite.message, data)))
        .rejects.toThrow('does not match the request filter');
    });

    it('rejects inline bytes that do not match the signed data CID', async () => {
      const data = textEncoder.encode('expected bytes');
      const recordsWrite = await createRecordsWrite(data, targetSigner);
      const query = await RecordsQuery.create({ filter: { recordId: recordsWrite.message.recordId }, signer: targetSigner });

      await expect(verifyResponse(
        query.message,
        recordsQueryReply(recordsWrite.message, textEncoder.encode('tampered bytes')),
      )).rejects.toThrow();
    });

    it('rejects entries attached to an unsuccessful response', async () => {
      const data = textEncoder.encode('injected error entry');
      const recordsWrite = await createRecordsWrite(data, targetSigner);
      const query = await RecordsQuery.create({ filter: { recordId: recordsWrite.message.recordId }, signer: targetSigner });
      const reply = recordsQueryReply(recordsWrite.message, data);
      reply.status = { code: 500, detail: 'Internal Server Error' };

      await expect(verifyResponse(query.message, reply)).rejects.toThrow('status 500 with entries');
    });

    it('requires anonymous results to be both published and matched by the original filter', async () => {
      const data = textEncoder.encode('visibility checks');
      const unpublishedWrite = await createRecordsWrite(data, targetSigner);
      const publishedWrite = await createRecordsWrite(data, targetSigner, true);
      const anonymousQuery = await RecordsQuery.create({ filter: { module: moduleUri } });
      const unpublishedQuery = await RecordsQuery.create({ filter: { module: moduleUri, published: false } });

      await expect(verifyResponse(anonymousQuery.message, recordsQueryReply(unpublishedWrite.message, data)))
        .rejects.toThrow('anonymous query returned unpublished');

      await expect(verifyResponse(unpublishedQuery.message, recordsQueryReply(publishedWrite.message, data)))
        .rejects.toThrow('does not match the request filter');
    });

    it('accepts an update only when it carries its matching authenticated initial write', async () => {
      const initialData = textEncoder.encode('initial data');
      const updatedData = textEncoder.encode('updated data');
      const initialWrite = await createRecordsWrite(initialData, targetSigner);
      await Time.minimalSleep();
      const update = await RecordsWrite.createFrom({
        data                : updatedData,
        recordsWriteMessage : initialWrite.message,
        signer              : targetSigner,
      });
      const query = await RecordsQuery.create({ filter: { recordId: update.message.recordId }, signer: targetSigner });
      const reply: RecordsQueryReply = {
        entries : [{ ...update.message, encodedData: Encoder.bytesToBase64Url(updatedData), initialWrite: initialWrite.message }],
        status  : { code: 200, detail: 'OK' },
      };

      await expect(verifyResponse(query.message, reply)).resolves.toBeUndefined();
    });

    it('rejects an update with a missing or mismatched initial write', async () => {
      const initialData = textEncoder.encode('initial data');
      const updatedData = textEncoder.encode('updated data');
      const initialWrite = await createRecordsWrite(initialData, targetSigner);
      const unrelatedInitialWrite = await createRecordsWrite(textEncoder.encode('unrelated data'), targetSigner);
      await Time.minimalSleep();
      const update = await RecordsWrite.createFrom({
        data                : updatedData,
        recordsWriteMessage : initialWrite.message,
        signer              : targetSigner,
      });
      const query = await RecordsQuery.create({ filter: { recordId: update.message.recordId }, signer: targetSigner });
      const entries = [
        { ...update.message, encodedData: Encoder.bytesToBase64Url(updatedData) },
        { ...update.message, encodedData: Encoder.bytesToBase64Url(updatedData), initialWrite: unrelatedInitialWrite.message },
      ];

      for (const entry of entries) {
        const reply: RecordsQueryReply = { entries: [entry], status: { code: 200, detail: 'OK' } };
        await expect(verifyResponse(query.message, reply)).rejects.toThrow();
      }
    });
  });

  describe('RecordsSubscribe snapshot', () => {
    it('accepts an authenticated matching initial snapshot', async () => {
      const data = textEncoder.encode('snapshot record');
      const recordsWrite = await createRecordsWrite(data, targetSigner, true);
      const subscribe = await RecordsSubscribe.create({ filter: { module: moduleUri } });
      const reply: RecordsSubscribeReply = {
        entries      : [{ ...recordsWrite.message, encodedData: Encoder.bytesToBase64Url(data) }],
        status       : { code: 200, detail: 'OK' },
        subscription : { id: 'valid-snapshot', close: async (): Promise<void> => {} },
      };

      await expect(verifyResponse(subscribe.message, reply)).resolves.toBeUndefined();
    });

    it('closes a subscription whose initial snapshot fails verification', async () => {
      const data = textEncoder.encode('tampered snapshot record');
      const recordsWrite = await createRecordsWrite(data, targetSigner, true);
      const tamperedWrite = structuredClone(recordsWrite.message);
      const signature = tamperedWrite.authorization!.signature.signatures[0].signature;
      tamperedWrite.authorization!.signature.signatures[0].signature = replaceLastCharacter(signature);
      const subscribe = await RecordsSubscribe.create({ filter: { module: moduleUri } });
      let closed = false;
      const reply: RecordsSubscribeReply = {
        entries      : [{ ...tamperedWrite, encodedData: Encoder.bytesToBase64Url(data) }],
        status       : { code: 200, detail: 'OK' },
        subscription : { id: 'invalid-snapshot', close: async (): Promise<void> => { closed = true; } },
      };

      await expect(verifyResponse(subscribe.message, reply)).rejects.toThrow();
      expect(closed).toBe(true);
    });
  });

  describe('RecordsRead', () => {
    it('streams authentic bytes and verifies them before successful end-of-stream', async () => {
      const data = textEncoder.encode('streamed record');
      const recordsWrite = await createRecordsWrite(data, targetSigner);
      const read = await RecordsRead.create({ filter: { recordId: recordsWrite.message.recordId }, signer: targetSigner });
      const reply = recordsReadReply(recordsWrite.message, data);

      await expect(verifyResponse(read.message, reply)).resolves.toBeUndefined();

      expect(await DataStream.toBytes(reply.entry!.data!)).toEqual(data);
    });

    it('cancels an unread source when the verified stream is discarded', async () => {
      const data = textEncoder.encode('discarded record');
      const recordsWrite = await createRecordsWrite(data, targetSigner);
      const read = await RecordsRead.create({ filter: { recordId: recordsWrite.message.recordId }, signer: targetSigner });
      let cancelled = false;
      const reply = recordsReadReply(recordsWrite.message, data);
      reply.entry!.data = new ReadableStream<Uint8Array>({
        cancel(): void {
          cancelled = true;
        },
      });

      await expect(verifyResponse(read.message, reply)).resolves.toBeUndefined();
      await reply.entry!.data!.cancel();

      expect(cancelled).toBe(true);
    });

    it('cancels the source while a verified read is pending', async () => {
      const data = textEncoder.encode('stalled record');
      const recordsWrite = await createRecordsWrite(data, targetSigner);
      const read = await RecordsRead.create({ filter: { recordId: recordsWrite.message.recordId }, signer: targetSigner });
      const pullStarted = deferred();
      const releasePull = deferred();
      let cancelled = false;
      const reply = recordsReadReply(recordsWrite.message, data);
      reply.entry!.data = new ReadableStream<Uint8Array>({
        cancel(): void {
          cancelled = true;
          releasePull.resolve();
        },
        pull(): Promise<void> {
          pullStarted.resolve();
          return releasePull.promise;
        },
      }, { highWaterMark: 0 });

      await expect(verifyResponse(read.message, reply)).resolves.toBeUndefined();
      const reader = reply.entry!.data!.getReader();
      const pendingRead = reader.read();
      await pullStarted.promise;

      await reader.cancel();

      expect(cancelled).toBe(true);
      await expect(pendingRead).resolves.toEqual({ done: true, value: undefined });
    });

    it('fails the returned stream when bytes are tampered with or differ from the signed size', async () => {
      const data = textEncoder.encode('expected stream');
      const recordsWrite = await createRecordsWrite(data, targetSigner);
      const read = await RecordsRead.create({ filter: { recordId: recordsWrite.message.recordId }, signer: targetSigner });
      const invalidPayloads = [
        textEncoder.encode('tampered stream'),
        textEncoder.encode('short'),
        textEncoder.encode('expected stream plus extra bytes'),
      ];

      for (const invalidData of invalidPayloads) {
        const reply = recordsReadReply(recordsWrite.message, invalidData);
        await expect(verifyResponse(read.message, reply)).resolves.toBeUndefined();

        await expect(DataStream.toBytes(reply.entry!.data!)).rejects.toThrow();
      }
    });

    it('accepts an authenticated unpublished record returned by an anonymous read', async () => {
      const data = textEncoder.encode('anyone-readable record');
      const recordsWrite = await createRecordsWrite(data, targetSigner);
      const read = await RecordsRead.create({ filter: { recordId: recordsWrite.message.recordId } });
      const reply = recordsReadReply(recordsWrite.message, data);

      await expect(verifyResponse(read.message, reply)).resolves.toBeUndefined();

      expect(await DataStream.toBytes(reply.entry!.data!)).toEqual(data);
    });

    it('rejects an unpublished record from a published-sorted read', async () => {
      const data = textEncoder.encode('unpublished record');
      const recordsWrite = await createRecordsWrite(data, targetSigner);
      const read = await RecordsRead.create({
        dateSort : DateSort.PublishedDescending,
        filter   : { recordId: recordsWrite.message.recordId },
        signer   : targetSigner,
      });

      await expect(verifyResponse(read.message, recordsReadReply(recordsWrite.message, data)))
        .rejects.toThrow('does not match the request filter');
    });

    it('authenticates and preserves 410 responses whose record data is unavailable', async () => {
      const data = textEncoder.encode('unavailable record');
      const initialWrite = await createRecordsWrite(data, targetSigner);
      await Time.minimalSleep();
      const update = await RecordsWrite.createFrom({
        data,
        recordsWriteMessage : initialWrite.message,
        signer              : targetSigner,
      });
      const read = await RecordsRead.create({ filter: { recordId: initialWrite.message.recordId }, signer: targetSigner });

      for (const recordsWrite of [initialWrite, update]) {
        const reply: RecordsReadReply = {
          entry  : { recordsWrite: recordsWrite.message },
          status : { code: 410, detail: 'Record data not available' },
        };

        await expect(verifyResponse(read.message, reply)).resolves.toBeUndefined();
      }
    });

    it('authenticates a deleted record and its initial write in a 404 response', async () => {
      const data = textEncoder.encode('deleted record');
      const initialWrite = await createRecordsWrite(data, targetSigner);
      const recordsDelete = await RecordsDelete.create({
        recordId : initialWrite.message.recordId,
        signer   : targetSigner,
      });
      const read = await RecordsRead.create({ filter: { recordId: initialWrite.message.recordId }, signer: targetSigner });
      const reply: RecordsReadReply = {
        entry: {
          initialWrite  : initialWrite.message,
          recordsDelete : recordsDelete.message,
        },
        status: { code: 404, detail: 'Not Found' },
      };

      await expect(verifyResponse(read.message, reply)).resolves.toBeUndefined();
    });

    it('rejects a tombstone when the read filter depends on the missing last write', async () => {
      const data = textEncoder.encode('deleted record');
      const initialWrite = await createRecordsWrite(data, targetSigner);
      const recordsDelete = await RecordsDelete.create({ recordId: initialWrite.message.recordId, signer: targetSigner });
      const read = await RecordsRead.create({
        filter : { recordId: initialWrite.message.recordId, dataCid: initialWrite.message.descriptor.dataCid },
        signer : targetSigner,
      });
      const reply: RecordsReadReply = {
        entry: {
          initialWrite  : initialWrite.message,
          recordsDelete : recordsDelete.message,
        },
        status: { code: 404, detail: 'Not Found' },
      };

      await expect(verifyResponse(read.message, reply))
        .rejects.toThrow('cannot be authenticated against a filter');
    });

    it('rejects a tombstone from a published-sorted read', async () => {
      const initialWrite = await createRecordsWrite(textEncoder.encode('deleted record'), targetSigner, true);
      const recordsDelete = await RecordsDelete.create({ recordId: initialWrite.message.recordId, signer: targetSigner });
      const read = await RecordsRead.create({
        dateSort : DateSort.PublishedAscending,
        filter   : { recordId: initialWrite.message.recordId },
        signer   : targetSigner,
      });
      const reply: RecordsReadReply = {
        entry  : { initialWrite: initialWrite.message, recordsDelete: recordsDelete.message },
        status : { code: 404, detail: 'Not Found' },
      };

      await expect(verifyResponse(read.message, reply)).rejects.toThrow('published date sort');
    });

    it('rejects inconsistent RecordsRead entry and status combinations', async () => {
      const data = textEncoder.encode('record state');
      const initialWrite = await createRecordsWrite(data, targetSigner);
      const recordsDelete = await RecordsDelete.create({
        recordId : initialWrite.message.recordId,
        signer   : targetSigner,
      });
      const read = await RecordsRead.create({ filter: { recordId: initialWrite.message.recordId }, signer: targetSigner });
      const invalidReplies: RecordsReadReply[] = [
        { status: { code: 200, detail: 'OK' } },
        {
          entry  : { recordsWrite: initialWrite.message },
          status : { code: 200, detail: 'OK' },
        },
        {
          entry  : { data: DataStream.fromBytes(data), recordsWrite: initialWrite.message },
          status : { code: 410, detail: 'Record data not available' },
        },
        {
          entry  : { recordsDelete: recordsDelete.message, recordsWrite: initialWrite.message },
          status : { code: 404, detail: 'Not Found' },
        },
        {
          entry  : {},
          status : { code: 200, detail: 'OK' },
        },
        {
          entry  : { initialWrite: initialWrite.message, recordsDelete: recordsDelete.message },
          status : { code: 200, detail: 'OK' },
        },
      ];

      for (const reply of invalidReplies) {
        await expect(verifyResponse(read.message, reply)).rejects.toThrow();
      }
    });

    it('rejects a tombstone with an unauthenticated or unrelated initial write', async () => {
      const initialWrite = await createRecordsWrite(textEncoder.encode('deleted record'), targetSigner);
      const unrelatedWrite = await createRecordsWrite(textEncoder.encode('unrelated record'), targetSigner);
      const recordsDelete = await RecordsDelete.create({
        recordId : initialWrite.message.recordId,
        signer   : targetSigner,
      });
      const tamperedDelete = structuredClone(recordsDelete.message);
      const deleteSignature = tamperedDelete.authorization.signature.signatures[0].signature;
      tamperedDelete.authorization.signature.signatures[0].signature = replaceLastCharacter(deleteSignature);
      const read = await RecordsRead.create({ filter: { recordId: initialWrite.message.recordId }, signer: targetSigner });
      const invalidReplies: RecordsReadReply[] = [
        {
          entry  : { initialWrite: unrelatedWrite.message, recordsDelete: recordsDelete.message },
          status : { code: 404, detail: 'Not Found' },
        },
        {
          entry  : { initialWrite: initialWrite.message, recordsDelete: tamperedDelete },
          status : { code: 404, detail: 'Not Found' },
        },
      ];

      for (const reply of invalidReplies) {
        await expect(verifyResponse(read.message, reply)).rejects.toThrow();
      }
    });
  });

  describe('selective public encryption — uniform verification & spoofing resistance', () => {
    let delegate: BearerDid;
    let delegateSigner: MessageSigner;
    let modulePathKeyPair: { keyId: string; publicKeyJwk: PublicKeyJwk; privateKeyJwk: PrivateKeyJwk };

    beforeAll(async () => {
      delegate = await DidJwk.create();
      delegateSigner = await signerForDid(delegate);
      modulePathKeyPair = await generateCanonicalX25519Pair();
    });

    async function createDelegatedWriteGrant(options?: {
      signer?: MessageSigner;
      grantee?: string;
      delegated?: boolean;
      dateExpires?: string;
      dateCreated?: string;
      scope?: PermissionScope;
      conditions?: PermissionConditions;
      module?: string;
      modulePath?: string;
      tamperEncodedData?: boolean;
    }): Promise<DataEncodedRecordsWriteMessage> {
      const grantData = {
        dateExpires : options?.dateExpires ?? '2999-01-01T00:00:00.000000Z',
        delegated   : options?.delegated ?? true,
        scope       : options?.scope ?? {
          interface : DwnInterfaceName.Records,
          method    : DwnMethodName.Write,
          module    : moduleUri,
        },
        ...(options?.conditions === undefined ? {} : { conditions: options.conditions }),
      };
      const grantBytes = Encoder.objectToBytes(grantData);
      const grantWrite = await RecordsWrite.create({
        data        : grantBytes,
        dataFormat  : 'application/json',
        dateCreated : options?.dateCreated,
        module      : options?.module ?? PermissionsModule.uri,
        modulePath  : options?.modulePath ?? PermissionsModule.grantPath,
        recipient   : options?.grantee ?? delegate.uri,
        signer      : options?.signer ?? targetSigner,
      });

      const encodedData = options?.tamperEncodedData
        ? Encoder.bytesToBase64Url(Encoder.objectToBytes({ ...grantData, description: 'tampered' }))
        : Encoder.bytesToBase64Url(grantBytes);

      return {
        ...grantWrite.message,
        encodedData,
      } as DataEncodedRecordsWriteMessage;
    }

    async function createPublishableRoot(options?: {
      authorDid?: string;
      signer?: MessageSigner;
      delegatedGrant?: DataEncodedRecordsWriteMessage;
      published?: boolean;
      modulePath?: string;
      plaintext?: string;
      dateCreated?: string;
      messageTimestamp?: string;
    }): Promise<{
      write: RecordsWrite;
      ciphertext: Uint8Array;
      contextKey: ContextKeyBundle;
      disclosedKey: DisclosedContextKey;
    }> {
      const signer = options?.signer ?? targetSigner;
      const authorDid = options?.authorDid ??
        (options?.delegatedGrant !== undefined ? target.uri : (signer === targetSigner ? target.uri : attacker.uri));
      const modulePath = options?.modulePath ?? 'page';
      const plaintext = textEncoder.encode(options?.plaintext ?? 'encrypted root');
      const dek = crypto.getRandomValues(new Uint8Array(32));
      const iv = crypto.getRandomValues(new Uint8Array(16));
      const ciphertext = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, dek, iv, plaintext);
      const dateCreated = options?.dateCreated ?? Time.getCurrentTimestamp();
      const messageTimestamp = options?.messageTimestamp ?? dateCreated;
      const datePublished = options?.published === true ? dateCreated : undefined;

      const descriptor = await RecordsWrite.createDescriptor({
        data       : ciphertext,
        dataFormat : 'text/plain',
        dateCreated,
        messageTimestamp,
        datePublished,
        module     : moduleUri,
        modulePath,
        published  : options?.published,
      });
      const recordId = await RecordsWrite.getEntryId(authorDid, descriptor);
      const contextId = recordId;

      const ctxPair = await generateCanonicalX25519Pair();
      const sealedPrivateKey = await Encryption.wrapContextSeal({
        privateKeyBytes : await X25519.privateKeyToBytes({ privateKey: ctxPair.privateKeyJwk }),
        keyInput        : {
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          derivationScheme : CONTEXT_SEAL_DERIVATION_SCHEME,
          keyId            : modulePathKeyPair.keyId,
          publicKey        : modulePathKeyPair.publicKeyJwk,
          module           : moduleUri,
          contextPath      : modulePath,
          contextId,
          contextKeyId     : ctxPair.keyId,
        },
      });
      const contextKey: ContextKeyBundle = {
        keyId        : ctxPair.keyId,
        publicKeyJwk : ctxPair.publicKeyJwk,
        sealedPrivateKey,
      };
      const disclosedKey: DisclosedContextKey = {
        keyId         : ctxPair.keyId,
        privateKeyJwk : ctxPair.privateKeyJwk,
      };

      const write = await RecordsWrite.create({
        data            : ciphertext,
        dataFormat      : 'text/plain',
        dateCreated,
        messageTimestamp,
        datePublished,
        delegatedGrant  : options?.delegatedGrant,
        module          : moduleUri,
        modulePath,
        published       : options?.published,
        recordId,
        signer,
        encryptionInput : {
          algorithm            : ContentEncryptionAlgorithm.A256CTR,
          initializationVector : iv,
          key                  : dek,
          contextKey,
          ...(options?.published === true ? { publicKeys: [disclosedKey] } : {}),
          keyEncryptionInputs  : [
            {
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              derivationScheme : KeyDerivationScheme.ModulePath,
              keyId            : modulePathKeyPair.keyId,
              publicKey        : modulePathKeyPair.publicKeyJwk,
            },
            {
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              derivationScheme : CONTEXT_DERIVATION_SCHEME,
              keyId            : contextKey.keyId,
              publicKey        : contextKey.publicKeyJwk,
              module           : moduleUri,
              contextPath      : modulePath,
              contextId,
            },
          ],
        },
      });

      return { write, ciphertext, contextKey, disclosedKey };
    }

    async function createEncryptedChild(options: {
      parentWrite: RecordsWriteMessage;
      wrapContextKey?: { keyId: string; publicKeyJwk: PublicKeyJwk; contextId?: string; modulePath?: string };
      modulePath?: string;
      signer?: MessageSigner;
      plaintext?: string;
    }): Promise<{ write: RecordsWrite; ciphertext: Uint8Array }> {
      const plaintext = textEncoder.encode(options.plaintext ?? 'encrypted child');
      const dek = crypto.getRandomValues(new Uint8Array(32));
      const iv = crypto.getRandomValues(new Uint8Array(16));
      const ciphertext = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, dek, iv, plaintext);
      const keyEncryptionInputs: any[] = [{
        algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
        derivationScheme : KeyDerivationScheme.ModulePath,
        keyId            : modulePathKeyPair.keyId,
        publicKey        : modulePathKeyPair.publicKeyJwk,
      }];
      if (options.wrapContextKey !== undefined) {
        keyEncryptionInputs.push({
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          derivationScheme : CONTEXT_DERIVATION_SCHEME,
          keyId            : options.wrapContextKey.keyId,
          publicKey        : options.wrapContextKey.publicKeyJwk,
          module           : moduleUri,
          contextPath      : options.wrapContextKey.modulePath ?? options.parentWrite.descriptor.modulePath,
          contextId        : options.wrapContextKey.contextId ?? options.parentWrite.contextId,
        });
      }

      const write = await RecordsWrite.create({
        data            : ciphertext,
        dataFormat      : 'text/plain',
        module          : moduleUri,
        modulePath      : options.modulePath ?? 'page/delta',
        parentContextId : options.parentWrite.contextId,
        signer          : options.signer ?? targetSigner,
        encryptionInput : {
          algorithm            : ContentEncryptionAlgorithm.A256CTR,
          initializationVector : iv,
          key                  : dek,
          keyEncryptionInputs,
        },
      });
      return { write, ciphertext };
    }

    it('accepts direct published and inherited encrypted records on anonymous and signed read/query/subscribe responses', async () => {
      const root = await createPublishableRoot({ published: true });
      const child = await createEncryptedChild({
        parentWrite    : root.write.message,
        wrapContextKey : { keyId: root.contextKey.keyId, publicKeyJwk: root.contextKey.publicKeyJwk },
      });

      // Anonymous RecordsRead — direct published root and inherited child.
      const anonReadRoot = await RecordsRead.create({ filter: { recordId: root.write.message.recordId } });
      await expect(verifyResponse(anonReadRoot.message, recordsReadReply(root.write.message, root.ciphertext))).resolves.toBeUndefined();

      const anonReadChild = await RecordsRead.create({ filter: { recordId: child.write.message.recordId } });
      const childReadReply: RecordsReadReply = {
        ...recordsReadReply(child.write.message, child.ciphertext),
        publishedAncestors: [root.write.message],
      };
      await expect(verifyResponse(anonReadChild.message, childReadReply)).resolves.toBeUndefined();

      // Anonymous RecordsRead 410 (data not available) with verified publishedAncestors.
      const child410Reply: RecordsReadReply = {
        status             : { code: 410, detail: 'Record data not available' },
        entry              : { recordsWrite: child.write.message },
        publishedAncestors : [root.write.message],
      };
      await expect(verifyResponse(anonReadChild.message, child410Reply)).resolves.toBeUndefined();

      // Anonymous RecordsQuery — inherited child with verified publishedAncestors.
      const anonQuery = await RecordsQuery.create({
        filter: { module: moduleUri, modulePath: 'page/delta', parentId: root.write.message.recordId },
      });
      const childQueryReply: RecordsQueryReply = {
        ...recordsQueryReply(child.write.message, child.ciphertext),
        publishedAncestors: [root.write.message],
      };
      await expect(verifyResponse(anonQuery.message, childQueryReply)).resolves.toBeUndefined();

      // Signed RecordsQuery — private encrypted child without publicKeys remains unaffected.
      const privateRoot = await createPublishableRoot({ published: false });
      const privateChild = await createEncryptedChild({
        parentWrite    : privateRoot.write.message,
        wrapContextKey : { keyId: privateRoot.contextKey.keyId, publicKeyJwk: privateRoot.contextKey.publicKeyJwk },
      });
      const signedQuery = await RecordsQuery.create({
        filter : { recordId: privateChild.write.message.recordId },
        signer : targetSigner,
      });
      await expect(
        verifyResponse(signedQuery.message, recordsQueryReply(privateChild.write.message, privateChild.ciphertext))
      ).resolves.toBeUndefined();
    });

    it('accepts valid embedded authorDelegatedGrant authority and rejects forged or invalid grants on both signed and unsigned responses', async () => {
      const validGrant = await createDelegatedWriteGrant();
      const delegatedRoot = await createPublishableRoot({
        signer         : delegateSigner,
        delegatedGrant : validGrant,
        published      : true,
      });
      const child = await createEncryptedChild({
        parentWrite    : delegatedRoot.write.message,
        wrapContextKey : { keyId: delegatedRoot.contextKey.keyId, publicKeyJwk: delegatedRoot.contextKey.publicKeyJwk },
      });

      // Valid delegated publication accepted on both anonymous and signed responses.
      const anonRead = await RecordsRead.create({ filter: { recordId: child.write.message.recordId } });
      await expect(verifyResponse(anonRead.message, {
        ...recordsReadReply(child.write.message, child.ciphertext),
        publishedAncestors: [delegatedRoot.write.message],
      })).resolves.toBeUndefined();

      const signedRead = await RecordsRead.create({
        filter : { recordId: delegatedRoot.write.message.recordId },
        signer : targetSigner,
      });
      await expect(verifyResponse(
        signedRead.message,
        recordsReadReply(delegatedRoot.write.message, delegatedRoot.ciphertext),
      )).resolves.toBeUndefined();

      // Attacker-signed published ancestor or direct publicKeys rejected on BOTH signed and unsigned responses!
      const attackerRoot = await createPublishableRoot({ signer: attackerSigner, published: true });
      const attackerReadAnon = await RecordsRead.create({ filter: { recordId: attackerRoot.write.message.recordId } });
      const attackerReadSigned = await RecordsRead.create({
        filter : { recordId: attackerRoot.write.message.recordId },
        signer : targetSigner,
      });
      await expect(verifyResponse(
        attackerReadAnon.message,
        recordsReadReply(attackerRoot.write.message, attackerRoot.ciphertext),
      )).rejects.toThrow(`instead of '${target.uri}'`);
      await expect(verifyResponse(
        attackerReadSigned.message,
        recordsReadReply(attackerRoot.write.message, attackerRoot.ciphertext),
      )).rejects.toThrow(`instead of '${target.uri}'`);

      // Signed response carrying attacker-signed publishedAncestors must also be rejected!
      const signedChildRead = await RecordsRead.create({
        filter : { recordId: child.write.message.recordId },
        signer : targetSigner,
      });
      await expect(verifyResponse(signedChildRead.message, {
        ...recordsReadReply(child.write.message, child.ciphertext),
        publishedAncestors: [attackerRoot.write.message],
      })).rejects.toThrow(`instead of '${target.uri}'`);

      // Invalid embedded grant variants — every single one must be rejected on both unsigned and signed responses.
      const invalidGrants: DataEncodedRecordsWriteMessage[] = [
        // Wrong grantor (attacker signed the grant).
        await createDelegatedWriteGrant({ signer: attackerSigner }),
        // Tampered grant encodedData (dataCid mismatch).
        await createDelegatedWriteGrant({ tamperEncodedData: true }),
        // Wrong module/modulePath (not a Permissions grant record).
        await createDelegatedWriteGrant({ module: moduleUri, modulePath: 'note' }),
        // Non-delegated grant (`delegated: false`).
        await createDelegatedWriteGrant({ delegated: false }),
        // Expired grant.
        await createDelegatedWriteGrant({ dateCreated: '2020-01-01T00:00:00.000000Z', dateExpires: '2020-01-02T00:00:00.000000Z' }),
        // Not-yet-active grant (dateGranted in the future relative to write messageTimestamp).
        await createDelegatedWriteGrant({ dateCreated: '2998-01-01T00:00:00.000000Z', dateExpires: '2999-01-01T00:00:00.000000Z' }),
        // Wrong interface (`Messages`).
        await createDelegatedWriteGrant({
          scope: { interface: DwnInterfaceName.Messages, method: DwnMethodName.Read, module: moduleUri },
        }),
        // Wrong method (`Read` instead of `Write`).
        await createDelegatedWriteGrant({
          scope: { interface: DwnInterfaceName.Records, method: DwnMethodName.Read, module: moduleUri },
        }),
        // Non-matching module scope.
        await createDelegatedWriteGrant({
          scope: { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: otherModuleUri },
        }),
        // Non-matching modulePath scope.
        await createDelegatedWriteGrant({
          scope: { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: moduleUri, modulePath: 'other' },
        }),
        // Prohibited publication condition.
        await createDelegatedWriteGrant({
          conditions: { publication: PermissionConditionPublication.Prohibited },
        }),
      ];

      for (const badGrant of invalidGrants) {
        const badRoot = await createPublishableRoot({
          signer         : delegateSigner,
          delegatedGrant : badGrant,
          published      : true,
        });
        const badReadSigned = await RecordsRead.create({
          filter : { recordId: badRoot.write.message.recordId },
          signer : targetSigner,
        });
        const badReadAnon = await RecordsRead.create({
          filter: { recordId: badRoot.write.message.recordId },
        });
        await expect(verifyResponse(
          badReadSigned.message,
          recordsReadReply(badRoot.write.message, badRoot.ciphertext),
        )).rejects.toThrow();
        await expect(verifyResponse(
          badReadAnon.message,
          recordsReadReply(badRoot.write.message, badRoot.ciphertext),
        )).rejects.toThrow();
      }
    });

    it('rejects historical initialWrite as current proof, missing/mismatched publishedAncestors, omitted siblings, forged d, and strict published filter widening', async () => {
      const root = await createPublishableRoot({ published: true });
      await Time.minimalSleep();
      // Withdraw root (`published: false`, publicKeys stripped).
      const withdrawnEncryption = structuredClone(root.write.message.encryption!);
      delete withdrawnEncryption.publicKeys;
      const withdrawnRoot = await RecordsWrite.createFrom({
        recordsWriteMessage : root.write.message,
        published           : false,
        encryption          : withdrawnEncryption,
        signer              : targetSigner,
      });

      // Historical `initialWrite` (created published) must NOT prove current publication on anonymous read/query!
      const anonRead = await RecordsRead.create({ filter: { recordId: root.write.message.recordId } });
      await expect(verifyResponse(anonRead.message, {
        status : { code: 200, detail: 'OK' },
        entry  : {
          recordsWrite : withdrawnRoot.message,
          initialWrite : root.write.message,
          data         : DataStream.fromBytes(root.ciphertext),
        },
      })).rejects.toThrow('without verified direct or inherited publication');

      // Spoofing own historical `initialWrite` inside `publishedAncestors` must also fail (not a proper `/`-delimited prefix!).
      await expect(verifyResponse(anonRead.message, {
        status : { code: 200, detail: 'OK' },
        entry  : {
          recordsWrite : withdrawnRoot.message,
          initialWrite : root.write.message,
          data         : DataStream.fromBytes(root.ciphertext),
        },
        publishedAncestors: [root.write.message],
      })).rejects.toThrow('without verified direct or inherited publication');

      // Anonymous encrypted child with missing `publishedAncestors` rejected.
      const child = await createEncryptedChild({
        parentWrite    : root.write.message,
        wrapContextKey : { keyId: root.contextKey.keyId, publicKeyJwk: root.contextKey.publicKeyJwk },
      });
      const anonChildRead = await RecordsRead.create({ filter: { recordId: child.write.message.recordId } });
      await expect(verifyResponse(
        anonChildRead.message,
        recordsReadReply(child.write.message, child.ciphertext),
      )).rejects.toThrow('without verified direct or inherited publication');

      // Omitted private sibling under published parent (no `context` wrap) rejected even when parent is in `publishedAncestors`.
      const privateSibling = await createEncryptedChild({
        parentWrite : root.write.message,
        modulePath  : 'page/privateNote',
      });
      const anonPrivateRead = await RecordsRead.create({ filter: { recordId: privateSibling.write.message.recordId } });
      await expect(verifyResponse(anonPrivateRead.message, {
        ...recordsReadReply(privateSibling.write.message, privateSibling.ciphertext),
        publishedAncestors: [root.write.message],
      })).rejects.toThrow('without verified direct or inherited publication');

      // Mismatched `keyId` in child `context` wrap rejected.
      const wrongKeyPair = await generateCanonicalX25519Pair();
      const mismatchedChild = await createEncryptedChild({
        parentWrite    : root.write.message,
        wrapContextKey : { keyId: wrongKeyPair.keyId, publicKeyJwk: wrongKeyPair.publicKeyJwk },
      });
      const anonMismatchRead = await RecordsRead.create({ filter: { recordId: mismatchedChild.write.message.recordId } });
      await expect(verifyResponse(anonMismatchRead.message, {
        ...recordsReadReply(mismatchedChild.write.message, mismatchedChild.ciphertext),
        publishedAncestors: [root.write.message],
      })).rejects.toThrow('without verified direct or inherited publication');

      // Explicit `filter.published: true` and `DateSort.PublishedDescending` must reject unpublished inherited children.
      const explicitPublishedQuery = await RecordsQuery.create({
        filter: { module: moduleUri, published: true },
      });
      await expect(verifyResponse(explicitPublishedQuery.message, {
        ...recordsQueryReply(child.write.message, child.ciphertext),
        publishedAncestors: [root.write.message],
      })).rejects.toThrow('does not match the request filter');

      const publishedSortQuery = await RecordsQuery.create({
        dateSort : DateSort.PublishedDescending,
        filter   : { module: moduleUri },
      });
      await expect(verifyResponse(publishedSortQuery.message, {
        ...recordsQueryReply(child.write.message, child.ciphertext),
        publishedAncestors: [root.write.message],
      })).rejects.toThrow('does not match the request filter');

      // Forged `d` with valid `x` in `publicKeys` rejected via `X25519.computePublicKey`.
      const forgedPrivatePair = await generateCanonicalX25519Pair();
      const forgedRoot = structuredClone(root.write.message);
      forgedRoot.encryption!.publicKeys![0].privateKeyJwk.d = forgedPrivatePair.privateKeyJwk.d;
      await expect(verifyResponse(anonRead.message, recordsReadReply(forgedRoot, root.ciphertext))).rejects.toThrow();
    });

    it('enforces anonymous encrypted delete tombstone rules on RecordsRead 404 responses', async () => {
      // 1. Opaque 404 (no entry) passes cleanly.
      const opaqueRead = await RecordsRead.create({ filter: { recordId: 'deleted-private-initial' } });
      await expect(verifyResponse(opaqueRead.message, { status: { code: 404, detail: 'Not Found' } })).resolves.toBeUndefined();

      // 2. `create published -> delete`: verifiable on anonymous RecordsRead 404.
      const pubRoot = await createPublishableRoot({ published: true });
      const pubDelete = await RecordsDelete.create({ recordId: pubRoot.write.message.recordId, signer: targetSigner });
      const anonReadPubDel = await RecordsRead.create({ filter: { recordId: pubRoot.write.message.recordId } });
      await expect(verifyResponse(anonReadPubDel.message, {
        status : { code: 404, detail: 'Not Found' },
        entry  : { recordsDelete: pubDelete.message, initialWrite: pubRoot.write.message },
      })).resolves.toBeUndefined();

      // 3. Inherited child delete under live verified publishedAncestors passes.
      const child = await createEncryptedChild({
        parentWrite    : pubRoot.write.message,
        wrapContextKey : { keyId: pubRoot.contextKey.keyId, publicKeyJwk: pubRoot.contextKey.publicKeyJwk },
      });
      const childDelete = await RecordsDelete.create({ recordId: child.write.message.recordId, signer: targetSigner });
      const anonReadChildDel = await RecordsRead.create({ filter: { recordId: child.write.message.recordId } });
      await expect(verifyResponse(anonReadChildDel.message, {
        status             : { code: 404, detail: 'Not Found' },
        entry              : { recordsDelete: childDelete.message, initialWrite: child.write.message },
        publishedAncestors : [pubRoot.write.message],
      })).resolves.toBeUndefined();

      // 4. `create private -> delete` (or leaked `create private -> publish -> delete` tombstone):
      // initialWrite.descriptor.published !== true with no publishedAncestors -> REJECTED on anonymous!
      const privRoot = await createPublishableRoot({ published: false });
      const privDelete = await RecordsDelete.create({ recordId: privRoot.write.message.recordId, signer: targetSigner });
      const anonReadPrivDel = await RecordsRead.create({ filter: { recordId: privRoot.write.message.recordId } });
      await expect(verifyResponse(anonReadPrivDel.message, {
        status : { code: 404, detail: 'Not Found' },
        entry  : { recordsDelete: privDelete.message, initialWrite: privRoot.write.message },
      })).rejects.toThrow('without verified direct or inherited publication');

      // Signed RecordsRead 404 of private record tombstone passes cleanly.
      const signedReadPrivDel = await RecordsRead.create({
        filter : { recordId: privRoot.write.message.recordId },
        signer : targetSigner,
      });
      await expect(verifyResponse(signedReadPrivDel.message, {
        status : { code: 404, detail: 'Not Found' },
        entry  : { recordsDelete: privDelete.message, initialWrite: privRoot.write.message },
      })).resolves.toBeUndefined();
    });

    it('rejects sibling contextId prefix spoofing (non-slash-delimited prefix)', async () => {
      // Craft an encrypted record whose contextId shares a non-`/`-delimited prefix with a valid published ancestor.
      const ancestor = await createPublishableRoot({ published: true });
      const spoofedChild = await createEncryptedChild({
        parentWrite    : ancestor.write.message,
        wrapContextKey : { keyId: ancestor.contextKey.keyId, publicKeyJwk: ancestor.contextKey.publicKeyJwk },
      });
      // Replace the ancestor's contextId check by testing a sibling record at a different root whose
      // context wrap claims the ancestor's keyId/module/modulePath/contextId, while its own contextId
      // is NOT under `${ancestor.contextId}/`.
      const unrelatedRoot = await createPublishableRoot({ published: false });
      const siblingUnderUnrelated = await createEncryptedChild({
        parentWrite    : unrelatedRoot.write.message,
        wrapContextKey : {
          keyId        : ancestor.contextKey.keyId,
          publicKeyJwk : ancestor.contextKey.publicKeyJwk,
          contextId    : ancestor.write.message.contextId,
          modulePath   : ancestor.write.message.descriptor.modulePath,
        },
      });
      expect(spoofedChild.write.message.contextId.startsWith(`${ancestor.write.message.contextId}/`)).toBe(true);
      expect(siblingUnderUnrelated.write.message.contextId.startsWith(`${ancestor.write.message.contextId}/`)).toBe(false);

      const anonRead = await RecordsRead.create({ filter: { recordId: siblingUnderUnrelated.write.message.recordId } });
      await expect(verifyResponse(anonRead.message, {
        ...recordsReadReply(siblingUnderUnrelated.write.message, siblingUnderUnrelated.ciphertext),
        publishedAncestors: [ancestor.write.message],
      })).rejects.toThrow('without verified direct or inherited publication');
    });

    it('rejects malformed publishedAncestors, stray ancestors on empty/error replies, and invalid grant authority cases', async () => {
      const validRoot = await createPublishableRoot({ published: true });
      const privateRoot = await createPublishableRoot({ published: false });

      // 1. Non-array publishedAncestors is rejected.
      const anonQuery = await RecordsQuery.create({ filter: { module: moduleUri } });
      await expect(verifyResponse(anonQuery.message, {
        entries            : [],
        publishedAncestors : {} as any,
        status             : { code: 200, detail: 'OK' },
      })).rejects.toThrow('publishedAncestors must be an array');

      // 2. Duplicate recordId in publishedAncestors is rejected.
      await expect(verifyResponse(anonQuery.message, {
        entries            : [],
        publishedAncestors : [validRoot.write.message, validRoot.write.message],
        status             : { code: 200, detail: 'OK' },
      })).rejects.toThrow('contained duplicate recordId');

      // 3. Unsuccessful RecordsQuery carrying stray publishedAncestors is rejected.
      await expect(verifyResponse(anonQuery.message, {
        entries            : [],
        publishedAncestors : [validRoot.write.message],
        status             : { code: 400, detail: 'Bad Request' },
      })).rejects.toThrow('used status 400 with entries');

      // 4. Empty 404 RecordsRead carrying stray publishedAncestors is rejected.
      const anonRead = await RecordsRead.create({ filter: { recordId: validRoot.write.message.recordId } });
      await expect(verifyResponse(anonRead.message, {
        publishedAncestors : [validRoot.write.message],
        status             : { code: 404, detail: 'Not Found' },
      })).rejects.toThrow('without an entry contained publishedAncestors');

      // 5. Unpublished ancestor in publishedAncestors is rejected (descriptor.published !== true).
      await expect(verifyResponse(anonQuery.message, {
        entries            : [],
        publishedAncestors : [privateRoot.write.message],
        status             : { code: 200, detail: 'OK' },
      })).rejects.toThrow('without descriptor.published === true');

      // 6. Chained authorDelegatedGrant is rejected.
      const outerGrant = await createDelegatedWriteGrant();
      const chainedGrantWrite = await RecordsWrite.create({
        data           : Encoder.objectToBytes({ dateExpires: '2999-01-01T00:00:00.000000Z', delegated: true, scope: { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: moduleUri } }),
        dataFormat     : 'application/json',
        delegatedGrant : outerGrant,
        module         : PermissionsModule.uri,
        modulePath     : PermissionsModule.grantPath,
        recipient      : attacker.uri,
        signer         : delegateSigner,
      });
      const chainedGrant: DataEncodedRecordsWriteMessage = {
        ...chainedGrantWrite.message,
        encodedData: Encoder.bytesToBase64Url(
          Encoder.objectToBytes({ dateExpires: '2999-01-01T00:00:00.000000Z', delegated: true, scope: { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: moduleUri } }),
        ),
      };
      const chainedRoot = await createPublishableRoot({
        authorDid      : delegate.uri,
        signer         : attackerSigner,
        delegatedGrant : chainedGrant,
        published      : true,
      });
      await expect(
        verifyResponse(anonQuery.message, recordsQueryReply(chainedRoot.write.message, chainedRoot.ciphertext))
      ).rejects.toThrow('chained authorDelegatedGrant');

      // 7. authorDelegatedGrant that is not a permissions grant record is rejected.
      const nonGrant = await createDelegatedWriteGrant({
        module     : moduleUri,
        modulePath : 'notAGrant',
      });
      const nonGrantRoot = await createPublishableRoot({
        signer         : delegateSigner,
        delegatedGrant : nonGrant,
        published      : true,
      });
      await expect(
        verifyResponse(anonQuery.message, recordsQueryReply(nonGrantRoot.write.message, nonGrantRoot.ciphertext))
      ).rejects.toThrow('not a permissions grant record');

      // 8. authorDelegatedGrant missing encodedData is rejected.
      const validGrant = await createDelegatedWriteGrant();
      const grantWithoutData = { ...validGrant } as any;
      delete grantWithoutData.encodedData;
      const missingDataRoot = await createPublishableRoot({
        signer         : delegateSigner,
        delegatedGrant : grantWithoutData,
        published      : true,
      });
      await expect(
        verifyResponse(anonQuery.message, recordsQueryReply(missingDataRoot.write.message, missingDataRoot.ciphertext))
      ).rejects.toThrow('encodedData');

      // 9. Non-delegated grant (`delegated: false`) embedded as authorDelegatedGrant is rejected.
      const nonDelegatedGrant = await createDelegatedWriteGrant({ delegated: false });
      const nonDelegatedRoot = await createPublishableRoot({
        signer         : delegateSigner,
        delegatedGrant : nonDelegatedGrant,
        published      : true,
      });
      await expect(
        verifyResponse(anonQuery.message, recordsQueryReply(nonDelegatedRoot.write.message, nonDelegatedRoot.ciphertext))
      ).rejects.toThrow('not a delegated grant');

      // 10. authorDelegatedGrant signed by attacker instead of targetDid is rejected.
      const wrongGrantorGrant = await createDelegatedWriteGrant({ signer: attackerSigner });
      const wrongGrantorRoot = await createPublishableRoot({
        authorDid      : attacker.uri,
        signer         : delegateSigner,
        delegatedGrant : wrongGrantorGrant,
        published      : true,
      });
      await expect(
        verifyResponse(anonQuery.message, recordsQueryReply(wrongGrantorRoot.write.message, wrongGrantorRoot.ciphertext))
      ).rejects.toThrow(`instead of '${target.uri}'`);

      // 11. authorDelegatedGrant whose grantee !== signer is rejected.
      const wrongGranteeGrant = await createDelegatedWriteGrant({ grantee: attacker.uri });
      const wrongGranteeRoot = await createPublishableRoot({
        signer         : delegateSigner,
        delegatedGrant : wrongGranteeGrant,
        published      : true,
      });
      await expect(
        verifyResponse(anonQuery.message, recordsQueryReply(wrongGranteeRoot.write.message, wrongGranteeRoot.ciphertext))
      ).rejects.toThrow('RecordsAuthorDelegatedGrantGrantedToAndOwnerSignatureMismatch');

      // 12. Query with dateSort PublishedDescending requires direct publication (inherited child rejected).
      const child = await createEncryptedChild({
        parentWrite    : validRoot.write.message,
        wrapContextKey : { keyId: validRoot.contextKey.keyId, publicKeyJwk: validRoot.contextKey.publicKeyJwk },
      });
      const publishedDescQuery = await RecordsQuery.create({
        filter   : { module: moduleUri, modulePath: 'page/delta' },
        dateSort : DateSort.PublishedDescending,
      });
      await expect(verifyResponse(publishedDescQuery.message, {
        ...recordsQueryReply(child.write.message, child.ciphertext),
        publishedAncestors: [validRoot.write.message],
      })).rejects.toThrow('does not match the request filter');

      const datePublishedQuery = await RecordsQuery.create({
        filter: { module: moduleUri, modulePath: 'page', datePublished: { from: '2020-01-01T00:00:00.000000Z' } },
      });
      await expect(
        verifyResponse(datePublishedQuery.message, recordsQueryReply(validRoot.write.message, validRoot.ciphertext))
      ).resolves.toBeUndefined();
    });
  });
});

async function generateCanonicalX25519Pair(): Promise<{
  keyId: string;
  publicKeyJwk: PublicKeyJwk;
  privateKeyJwk: PrivateKeyJwk;
}> {
  const generated = await X25519.generateKey();
  const privateKeyJwk: PrivateKeyJwk = { kty: 'OKP', crv: 'X25519', x: generated.x!, d: generated.d! };
  const publicKeyJwk: PublicKeyJwk = { kty: 'OKP', crv: 'X25519', x: generated.x! };
  const keyId = await Encryption.getKeyId(publicKeyJwk);
  return { keyId, publicKeyJwk, privateKeyJwk };
}

async function signerForDid(did: BearerDid): Promise<MessageSigner> {
  const signer = await did.getSigner();
  return {
    algorithm : signer.algorithm,
    keyId     : signer.keyId,
    sign      : async (content: Uint8Array): Promise<Uint8Array> => signer.sign({ data: content }),
  };
}

function moduleDefinition(module: string): ModuleDefinition {
  return {
    module,
    published : true,
    structure : {},
    types     : {},
  };
}

function moduleReply(message: ModulesConfigureMessage): ModulesQueryReply {
  return {
    entries : [message],
    status  : { code: 200, detail: 'OK' },
  };
}

async function createRecordsWrite(data: Uint8Array, signer: MessageSigner, published?: boolean): Promise<RecordsWrite> {
  return RecordsWrite.create({
    data,
    dataFormat : 'text/plain',
    module     : moduleUri,
    modulePath : 'note',
    schema     : recordSchema,
    signer,
    published,
  });
}

function recordsQueryReply(message: RecordsWriteMessage, data: Uint8Array): RecordsQueryReply {
  return {
    entries : [{ ...message, encodedData: Encoder.bytesToBase64Url(data) }],
    status  : { code: 200, detail: 'OK' },
  };
}

function recordsReadReply(message: RecordsWriteMessage, data: Uint8Array): RecordsReadReply {
  return {
    entry: {
      data         : DataStream.fromBytes(data),
      recordsWrite : message,
    },
    status: { code: 200, detail: 'OK' },
  };
}

function replaceLastCharacter(value: string): string {
  const replacement = value.endsWith('A') ? 'B' : 'A';
  return `${value.slice(0, -1)}${replacement}`;
}
