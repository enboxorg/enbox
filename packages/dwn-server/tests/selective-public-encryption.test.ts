import type { Dialect } from '@enbox/dwn-sql-store';
import type { JsonRpcResponse } from '@enbox/dwn-clients';
import type {
  ContextKeyBundle,
  DisclosedContextKey,
  Dwn,
  DwnEncryption,
  ModuleDefinition,
  ModuleRuleSet,
  Persona,
  PrivateKeyJwk,
  PublicKeyJwk,
  RecordsQueryReply,
  RecordsReadReply,
  RecordsWriteMessage,
  X25519KeyEncryptionInput,
} from '@enbox/dwn-sdk-js';

import { Convert } from '@enbox/common';
import sinon from 'sinon';
import { X25519 } from '@enbox/crypto';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  ContentEncryptionAlgorithm,
  CONTEXT_DERIVATION_SCHEME,
  CONTEXT_SEAL_DERIVATION_SCHEME,
  DataStream,
  DateSort,
  Encoder,
  Encryption,
  ENCRYPTION_CONTROL_AUDIENCE_PATH,
  ENCRYPTION_CONTROL_AUDIENCE_SCHEMA_URI,
  Jws,
  KeyAgreementAlgorithm,
  KeyDerivationScheme,
  Modules,
  PermissionsModule,
  Records,
  RecordsQuery,
  RecordsRead,
  RecordsWrite,
  ROLE_AUDIENCE_DERIVATION_SCHEME,
  SEAL_DERIVATION_SCHEME,
  TestDataGenerator,
  Time,
} from '@enbox/dwn-sdk-js';
import {
  createJsonRpcRequest,
  HttpDwnRpcClient,
  WebSocketDwnRpcClient,
} from '@enbox/dwn-clients';

import { config } from '../src/config.js';
import { dwnRpcRequestInit } from './utils.js';
import { getTestDwn } from './test-dwn.js';
import { HttpApi } from '../src/http-api.js';
import { WsApi } from '../src/ws-api.js';

type ContextKeyPair = {
  keyId: string;
  publicKeyJwk: PublicKeyJwk;
  privateKeyJwk: PrivateKeyJwk;
};

type AncestorContextWrap = {
  module: string;
  contextPath: string;
  contextId: string;
  keyId: string;
  publicKey: PublicKeyJwk;
};

const NODE_DEFAULT_MAX_HTTP_HEADER_BYTES = 16_384;

async function generateContextKeyPair(): Promise<ContextKeyPair> {
  const privateKey = await X25519.generateKey();
  const publicKey = await X25519.computePublicKey({ key: privateKey });
  const publicKeyJwk: PublicKeyJwk = { kty: 'OKP', crv: 'X25519', x: publicKey.x! };
  const privateKeyJwk: PrivateKeyJwk = { kty: 'OKP', crv: 'X25519', x: publicKey.x!, d: privateKey.d! };
  const keyId = await Encryption.getKeyId(publicKeyJwk);
  return { keyId, publicKeyJwk, privateKeyJwk };
}

function getPathKeyAgreement(definition: ModuleDefinition, modulePath: string): PublicKeyJwk {
  let current: ModuleRuleSet = definition.structure as ModuleRuleSet;
  for (const segment of modulePath.split('/')) {
    current = current[segment] as ModuleRuleSet;
  }
  return current.$keyAgreement!.publicKeyJwk;
}

async function installEncryptedModule(dwn: Dwn, owner: Persona, definition: ModuleDefinition): Promise<ModuleDefinition> {
  const keyDeriver = TestDataGenerator.createModulePathKeyDeriver(owner.keyId, owner.encryptionKeyPair.privateJwk);
  const withKeys = await Modules.deriveAndInjectPublicEncryptionKeys(definition, keyDeriver);
  const configure = await TestDataGenerator.generateModulesConfigure({ author: owner, moduleDefinition: withKeys });
  const reply = await dwn.processMessage(owner.did, configure.message);
  expect(reply.status.code, reply.status.detail).toBe(202);
  return withKeys;
}

async function writeEncryptedRecord(input: {
  dwn: Dwn;
  tenant: string;
  author: Persona;
  definition: ModuleDefinition;
  modulePath: string;
  plaintext: Uint8Array;
  dataFormat?: string;
  parentContextId?: string;
  published?: boolean;
  dateCreated?: string;
  messageTimestamp?: string;
  contextKeyPair?: ContextKeyPair;
  ancestorContextWrap?: AncestorContextWrap;
  extraKeyEncryptionInputs?: X25519KeyEncryptionInput[];
  onResolvedContextId?: (contextId: string) => Promise<X25519KeyEncryptionInput[]>;
}): Promise<{ message: RecordsWriteMessage; ciphertext: Uint8Array }> {
  const {
    ancestorContextWrap,
    author,
    contextKeyPair,
    dataFormat = 'text/plain',
    definition,
    dwn,
    extraKeyEncryptionInputs = [],
    modulePath,
    onResolvedContextId,
    parentContextId,
    plaintext,
    published,
    tenant,
  } = input;

  const moduleUri = definition.module;
  const pathPublicKey = getPathKeyAgreement(definition, modulePath);
  const pathKeyId = await Encryption.getKeyId(pathPublicKey);

  const cek = TestDataGenerator.randomBytes(32);
  const iv = TestDataGenerator.randomBytes(16);
  const ciphertext = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, cek, iv, plaintext);
  const timestamp = input.messageTimestamp ?? input.dateCreated ?? Time.getCurrentTimestamp();
  const dateCreated = input.dateCreated ?? timestamp;
  const datePublished = published === true ? timestamp : undefined;

  const descriptor = await RecordsWrite.createDescriptor({
    module           : moduleUri,
    modulePath,
    data             : ciphertext,
    dataFormat,
    dateCreated,
    messageTimestamp : timestamp,
    parentContextId,
    published,
    datePublished,
  });
  const recordId = await RecordsWrite.getEntryId(author.did, descriptor);
  const contextId = parentContextId === undefined ? recordId : `${parentContextId}/${recordId}`;

  const keyEncryptionInputs: X25519KeyEncryptionInput[] = [{
    algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
    derivationScheme : KeyDerivationScheme.ModulePath,
    keyId            : pathKeyId,
    publicKey        : pathPublicKey,
  }];

  let contextKey: ContextKeyBundle | undefined;
  let publicKeys: DisclosedContextKey[] | undefined;

  if (contextKeyPair !== undefined) {
    const sealedPrivateKey = await Encryption.wrapContextSeal({
      privateKeyBytes : await X25519.privateKeyToBytes({ privateKey: contextKeyPair.privateKeyJwk }),
      keyInput        : {
        algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
        derivationScheme : CONTEXT_SEAL_DERIVATION_SCHEME,
        publicKey        : pathPublicKey,
        keyId            : pathKeyId,
        module           : moduleUri,
        contextPath      : modulePath,
        contextId,
        contextKeyId     : contextKeyPair.keyId,
      },
    });
    contextKey = { keyId: contextKeyPair.keyId, publicKeyJwk: contextKeyPair.publicKeyJwk, sealedPrivateKey };
    keyEncryptionInputs.push({
      algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
      derivationScheme : CONTEXT_DERIVATION_SCHEME,
      keyId            : contextKeyPair.keyId,
      publicKey        : contextKeyPair.publicKeyJwk,
      module           : moduleUri,
      contextPath      : modulePath,
      contextId,
    });
    if (published === true) {
      publicKeys = [{ keyId: contextKeyPair.keyId, privateKeyJwk: contextKeyPair.privateKeyJwk }];
    }
  }

  if (ancestorContextWrap !== undefined) {
    keyEncryptionInputs.push({
      algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
      derivationScheme : CONTEXT_DERIVATION_SCHEME,
      keyId            : ancestorContextWrap.keyId,
      publicKey        : ancestorContextWrap.publicKey,
      module           : ancestorContextWrap.module,
      contextPath      : ancestorContextWrap.contextPath,
      contextId        : ancestorContextWrap.contextId,
    });
  }

  keyEncryptionInputs.push(...extraKeyEncryptionInputs);
  if (onResolvedContextId !== undefined) {
    keyEncryptionInputs.push(...await onResolvedContextId(contextId));
  }

  const encryption: DwnEncryption = await Encryption.buildEncryptionProperty({
    algorithm            : ContentEncryptionAlgorithm.A256CTR,
    key                  : cek,
    initializationVector : iv,
    keyEncryptionInputs,
    ...(contextKey === undefined ? {} : { contextKey }),
    ...(publicKeys === undefined ? {} : { publicKeys }),
  });

  const recordsWrite = await RecordsWrite.create({
    module           : moduleUri,
    modulePath,
    data             : ciphertext,
    dataFormat,
    dateCreated,
    messageTimestamp : timestamp,
    parentContextId,
    published,
    datePublished,
    signer           : Jws.createSigner(author),
    encryption,
  });

  const reply = await dwn.processMessage(tenant, recordsWrite.message, { dataStream: DataStream.fromBytes(ciphertext) });
  expect(reply.status.code, reply.status.detail).toBe(202);
  return { message: recordsWrite.message, ciphertext };
}

async function updatePublishState(input: {
  dwn: Dwn;
  tenant: string;
  signer: Persona;
  sourceMessage: RecordsWriteMessage;
  contextKeyPair: ContextKeyPair;
  published: boolean;
}): Promise<RecordsWriteMessage> {
  const timestamp = Time.getCurrentTimestamp();
  const nextEncryption = structuredClone(input.sourceMessage.encryption!);
  if (input.published) {
    nextEncryption.publicKeys = [{ keyId: input.contextKeyPair.keyId, privateKeyJwk: input.contextKeyPair.privateKeyJwk }];
  } else {
    delete nextEncryption.publicKeys;
  }

  const update = await RecordsWrite.createFrom({
    recordsWriteMessage : input.sourceMessage,
    published           : input.published,
    datePublished       : input.published ? timestamp : undefined,
    messageTimestamp    : timestamp,
    encryption          : nextEncryption,
    signer              : Jws.createSigner(input.signer),
  });

  const reply = await input.dwn.processMessage(input.tenant, update.message);
  expect(reply.status.code, reply.status.detail).toBe(202);
  return update.message;
}

describe('selective public encryption (HTTP GET gateway and JSON-RPC)', function () {
  let dwn: Dwn;
  let dialect: Dialect;
  let httpApi: HttpApi;
  let wsApi: WsApi;
  let baseUrl: string;
  let wsUrl: string;
  let alice: Persona;

  const notebookModuleUri = 'https://example.com/modules/selective-notebook';

  const notebookDefinition: ModuleDefinition = {
    module    : notebookModuleUri,
    published : false,
    types     : {
      page        : { dataFormats: ['text/plain', 'application/octet-stream'], encryptionRequired: true },
      attachment  : { dataFormats: ['text/plain', 'application/json'], encryptionRequired: true },
      privateNote : { dataFormats: ['text/plain'], encryptionRequired: true },
      publicMeta  : { dataFormats: ['text/plain'] },
    },
    structure: {
      page: {
        $publishable : true,
        attachment   : { $publishable: 'inherit' },
        privateNote  : {},
        publicMeta   : {},
      },
    },
  };

  beforeEach(async function () {
    sinon.restore();
    ({ dwn, dialect } = await getTestDwn({ withEvents: true }));
    httpApi = await HttpApi.create(config, dwn, undefined, undefined, undefined, { ttlCacheDialect: dialect });
    await httpApi.start(0);
    const port = httpApi.server.port;
    baseUrl = `http://localhost:${port}`;
    wsUrl = `ws://127.0.0.1:${port}`;
    wsApi = new WsApi(httpApi, dwn);
    wsApi.start();

    alice = await TestDataGenerator.generateDidKeyPersona();
  });

  afterEach(async function () {
    sinon.restore();
    await WebSocketDwnRpcClient.closeAllConnections();
    await wsApi.close();
    await httpApi.close();
    await dwn.close();
  });

  describe('HTTP GET /:did/records/:id and /:did/read/records/:id', function () {
    it('streams decrypted plaintext for directly published records with no-store and exact Content-Length, and returns 404 after withdrawal', async function () {
      const installed = await installEncryptedModule(dwn, alice, notebookDefinition);
      const pageKey = await generateContextKeyPair();

      // Multi-chunk binary payload (> 64 KiB) exercises streaming AES-256-CTR across block boundaries.
      const plaintext = new Uint8Array(80_005);
      for (let i = 0; i < plaintext.byteLength; i++) {
        plaintext[i] = (i * 31 + 17) & 0xff;
      }

      const created = await writeEncryptedRecord({
        dwn,
        tenant         : alice.did,
        author         : alice,
        definition     : installed,
        modulePath     : 'page',
        plaintext,
        dataFormat     : 'application/octet-stream',
        published      : false,
        contextKeyPair : pageKey,
      });

      expect((await fetch(`${baseUrl}/${alice.did}/records/${created.message.recordId}`)).status).toBe(404);

      await Time.minimalSleep();
      const publishedMsg = await updatePublishState({
        dwn,
        tenant         : alice.did,
        signer         : alice,
        sourceMessage  : created.message,
        contextKeyPair : pageKey,
        published      : true,
      });

      for (const route of ['records', 'read/records']) {
        const requestUrl = `${baseUrl}/${alice.did}/${route}/${created.message.recordId}`;

        // Verify exact Content-Length on the Response returned by HttpApi before
        // Bun.serve switches multi-chunk ReadableStreams to chunked transfer.
        const directResp = await httpApi.server.fetch(new Request(requestUrl));
        expect(directResp.status).toBe(200);
        expect(directResp.headers.get('content-type')).toBe('application/octet-stream');
        expect(directResp.headers.get('content-length')).toBe(String(plaintext.byteLength));
        expect(directResp.headers.get('cache-control')).toBe('no-store');
        expect(directResp.headers.get('dwn-response')).toBeNull();
        expect(new Uint8Array(await directResp.arrayBuffer())).toEqual(plaintext);

        const resp = await fetch(requestUrl);
        expect(resp.status).toBe(200);
        expect(resp.headers.get('content-type')).toBe('application/octet-stream');
        expect(resp.headers.get('cache-control')).toBe('no-store');
        expect(resp.headers.get('dwn-response')).toBeNull();
        expect(new Uint8Array(await resp.arrayBuffer())).toEqual(plaintext);
      }

      await Time.minimalSleep();
      const withdrawnMsg = await updatePublishState({
        dwn,
        tenant         : alice.did,
        signer         : alice,
        sourceMessage  : publishedMsg,
        contextKeyPair : pageKey,
        published      : false,
      });
      expect((await fetch(`${baseUrl}/${alice.did}/records/${created.message.recordId}`)).status).toBe(404);

      await Time.minimalSleep();
      await updatePublishState({
        dwn,
        tenant         : alice.did,
        signer         : alice,
        sourceMessage  : withdrawnMsg,
        contextKeyPair : pageKey,
        published      : true,
      });
      const republishedResp = await fetch(`${baseUrl}/${alice.did}/records/${created.message.recordId}`);
      expect(republishedResp.status).toBe(200);
      expect(new Uint8Array(await republishedResp.arrayBuffer())).toEqual(plaintext);
    });

    it('streams decrypted plaintext for inherited children while keeping private siblings 404', async function () {
      const installed = await installEncryptedModule(dwn, alice, notebookDefinition);
      const pageKey = await generateContextKeyPair();

      const page = await writeEncryptedRecord({
        dwn,
        tenant         : alice.did,
        author         : alice,
        definition     : installed,
        modulePath     : 'page',
        plaintext      : Encoder.stringToBytes('public page body'),
        published      : false,
        contextKeyPair : pageKey,
      });

      const attachmentPlaintext = Encoder.stringToBytes('{"name":"diagram.png","version":1}');
      const attachment = await writeEncryptedRecord({
        dwn,
        tenant              : alice.did,
        author              : alice,
        definition          : installed,
        modulePath          : 'page/attachment',
        parentContextId     : page.message.contextId,
        plaintext           : attachmentPlaintext,
        dataFormat          : 'application/json',
        ancestorContextWrap : {
          module      : installed.module,
          contextPath : 'page',
          contextId   : page.message.contextId,
          keyId       : pageKey.keyId,
          publicKey   : pageKey.publicKeyJwk,
        },
      });

      const privateNote = await writeEncryptedRecord({
        dwn,
        tenant          : alice.did,
        author          : alice,
        definition      : installed,
        modulePath      : 'page/privateNote',
        parentContextId : page.message.contextId,
        plaintext       : Encoder.stringToBytes('internal scratchpad'),
      });

      expect((await fetch(`${baseUrl}/${alice.did}/records/${attachment.message.recordId}`)).status).toBe(404);

      await Time.minimalSleep();
      const publishedPage = await updatePublishState({
        dwn,
        tenant         : alice.did,
        signer         : alice,
        sourceMessage  : page.message,
        contextKeyPair : pageKey,
        published      : true,
      });

      const childUrl = `${baseUrl}/${alice.did}/records/${attachment.message.recordId}`;
      const directChildResp = await httpApi.server.fetch(new Request(childUrl));
      expect(directChildResp.status).toBe(200);
      expect(directChildResp.headers.get('content-length')).toBe(String(attachmentPlaintext.byteLength));
      expect(directChildResp.headers.get('cache-control')).toBe('no-store');
      expect(await directChildResp.text()).toBe('{"name":"diagram.png","version":1}');

      const childResp = await fetch(childUrl);
      expect(childResp.status).toBe(200);
      expect(childResp.headers.get('content-type')).toBe('application/json');
      expect(childResp.headers.get('cache-control')).toBe('no-store');
      expect(childResp.headers.get('dwn-response')).toBeNull();
      expect(await childResp.text()).toBe('{"name":"diagram.png","version":1}');

      expect((await fetch(`${baseUrl}/${alice.did}/records/${privateNote.message.recordId}`)).status).toBe(404);

      await Time.minimalSleep();
      await updatePublishState({
        dwn,
        tenant         : alice.did,
        signer         : alice,
        sourceMessage  : publishedPage,
        contextKeyPair : pageKey,
        published      : false,
      });
      expect((await fetch(`${baseUrl}/${alice.did}/records/${attachment.message.recordId}`)).status).toBe(404);
    });

    it('handles zero-byte records, missing disclosure key (404), CEK unwrap failure (500), truncated streams, and client cancellation', async function () {
      const installed = await installEncryptedModule(dwn, alice, notebookDefinition);
      const emptyKey = await generateContextKeyPair();
      const emptyPage = await writeEncryptedRecord({
        dwn,
        tenant         : alice.did,
        author         : alice,
        definition     : installed,
        modulePath     : 'page',
        plaintext      : new Uint8Array(0),
        published      : true,
        contextKeyPair : emptyKey,
      });

      const zeroResp = await fetch(`${baseUrl}/${alice.did}/records/${emptyPage.message.recordId}`);
      expect(zeroResp.status).toBe(200);
      expect(zeroResp.headers.get('content-length')).toBe('0');
      expect(zeroResp.headers.get('cache-control')).toBe('no-store');
      expect(new Uint8Array(await zeroResp.arrayBuffer())).toEqual(new Uint8Array(0));

      const pageKey = await generateContextKeyPair();
      const plaintext = new Uint8Array(65_536).fill(0x41);
      const published = await writeEncryptedRecord({
        dwn,
        tenant         : alice.did,
        author         : alice,
        definition     : installed,
        modulePath     : 'page',
        plaintext,
        published      : true,
        contextKeyPair : pageKey,
      });

      // 1. Missing disclosure key -> 404 + upstream stream cancelled (never serve ciphertext).
      const withoutPublicKeys = structuredClone(published.message);
      delete withoutPublicKeys.encryption!.publicKeys;
      let missingKeyCancelled = false;
      const processStub = sinon.stub(dwn, 'processMessage').resolves({
        status : { code: 200, detail: 'OK' },
        entry  : {
          recordsWrite : withoutPublicKeys,
          data         : new ReadableStream<Uint8Array>({
            start(c): void {
              c.enqueue(published.ciphertext);
            },
            cancel(): void {
              missingKeyCancelled = true;
            },
          }),
        },
      } as RecordsReadReply);

      const missingKeyResp = await fetch(`${baseUrl}/${alice.did}/records/${published.message.recordId}`);
      expect(missingKeyResp.status).toBe(404);
      expect(await missingKeyResp.text()).toBe('');
      expect(missingKeyCancelled).toBe(true);

      // 2. Corrupted CEK wrap -> 500 + upstream stream cancelled.
      const corruptedMessage = structuredClone(published.message);
      const contextEntry = corruptedMessage.encryption!.keyEncryption.find(
        (entry): boolean => entry.derivationScheme === CONTEXT_DERIVATION_SCHEME,
      )!;
      contextEntry.encryptedKey = Encoder.bytesToBase64Url(new Uint8Array(40).fill(0x55));
      let unwrapErrCancelled = false;
      processStub.resolves({
        status : { code: 200, detail: 'OK' },
        entry  : {
          recordsWrite : corruptedMessage,
          data         : new ReadableStream<Uint8Array>({
            start(c): void {
              c.enqueue(published.ciphertext);
            },
            cancel(): void {
              unwrapErrCancelled = true;
            },
          }),
        },
      } as RecordsReadReply);

      expect((await fetch(`${baseUrl}/${alice.did}/records/${published.message.recordId}`)).status).toBe(500);
      expect(unwrapErrCancelled).toBe(true);

      // 3. Truncated ciphertext stream aborts HTTP GET.
      processStub.resolves({
        status : { code: 200, detail: 'OK' },
        entry  : {
          recordsWrite : published.message,
          data         : new ReadableStream<Uint8Array>({
            start(c): void {
              c.enqueue(published.ciphertext.subarray(0, 1_024));
              c.close();
            },
          }),
        },
      } as RecordsReadReply);

      let truncatedAborted = false;
      try {
        const resp = await fetch(`${baseUrl}/${alice.did}/records/${published.message.recordId}`);
        if ((await resp.arrayBuffer()).byteLength !== plaintext.byteLength) {
          truncatedAborted = true;
        }
      } catch {
        truncatedAborted = true;
      }
      expect(truncatedAborted).toBe(true);

      // 4. Client mid-stream cancellation cancels upstream ciphertext stream.
      let upstreamCancelled = false;
      let offset = 0;
      processStub.resolves({
        status : { code: 200, detail: 'OK' },
        entry  : {
          recordsWrite : published.message,
          data         : new ReadableStream<Uint8Array>({
            pull(c): void {
              if (offset >= published.ciphertext.byteLength) {
                c.close();
                return;
              }
              const end = Math.min(offset + 1_024, published.ciphertext.byteLength);
              c.enqueue(published.ciphertext.subarray(offset, end));
              offset = end;
            },
            cancel(): void {
              upstreamCancelled = true;
            },
          }),
        },
      } as RecordsReadReply);

      const streamResp = await httpApi.server.fetch(new Request(`${baseUrl}/${alice.did}/records/${published.message.recordId}`));
      expect(streamResp.status).toBe(200);
      const reader = streamResp.body!.getReader();
      expect((await reader.read()).done).toBe(false);
      await reader.cancel('client aborted');
      expect(upstreamCancelled).toBe(true);
    });
  });

  describe('HTTP GET /:did/read/modules/:module/*', function () {
    it('keeps PublishedDescending without ancestor scope and defaults inherited children in unpublished modules to CreatedDescending with explicit dateSort override', async function () {
      const installed = await installEncryptedModule(dwn, alice, notebookDefinition);
      const key1 = await generateContextKeyPair();
      const key2 = await generateContextKeyPair();

      await writeEncryptedRecord({
        dwn,
        tenant           : alice.did,
        author           : alice,
        definition       : installed,
        modulePath       : 'page',
        plaintext        : Encoder.stringToBytes('older published page'),
        published        : true,
        dateCreated      : '2025-01-01T00:00:01.000000Z',
        messageTimestamp : '2025-01-01T00:00:01.000000Z',
        contextKeyPair   : key1,
      });
      const page2 = await writeEncryptedRecord({
        dwn,
        tenant           : alice.did,
        author           : alice,
        definition       : installed,
        modulePath       : 'page',
        plaintext        : Encoder.stringToBytes('newer published page'),
        published        : true,
        dateCreated      : '2025-01-01T00:00:02.000000Z',
        messageTimestamp : '2025-01-01T00:00:02.000000Z',
        contextKeyPair   : key2,
      });

      const ancestorContextWrap: AncestorContextWrap = {
        module      : installed.module,
        contextPath : 'page',
        contextId   : page2.message.contextId,
        keyId       : key2.keyId,
        publicKey   : key2.publicKeyJwk,
      };

      await writeEncryptedRecord({
        dwn,
        tenant           : alice.did,
        author           : alice,
        definition       : installed,
        modulePath       : 'page/attachment',
        parentContextId  : page2.message.contextId,
        plaintext        : Encoder.stringToBytes('first attachment'),
        dateCreated      : '2025-01-01T00:00:03.000000Z',
        messageTimestamp : '2025-01-01T00:00:03.000000Z',
        ancestorContextWrap,
      });
      await writeEncryptedRecord({
        dwn,
        tenant           : alice.did,
        author           : alice,
        definition       : installed,
        modulePath       : 'page/attachment',
        parentContextId  : page2.message.contextId,
        plaintext        : Encoder.stringToBytes('second attachment'),
        dateCreated      : '2025-01-01T00:00:04.000000Z',
        messageTimestamp : '2025-01-01T00:00:04.000000Z',
        ancestorContextWrap,
      });

      const plainBytes = Encoder.stringToBytes('plaintext child metadata');
      const plainWrite = await RecordsWrite.create({
        signer          : Jws.createSigner(alice),
        module          : notebookModuleUri,
        modulePath      : 'page/publicMeta',
        parentContextId : page2.message.contextId,
        data            : plainBytes,
        dataFormat      : 'text/plain',
        published       : true,
      });
      expect((await dwn.processMessage(alice.did, plainWrite.message, { dataStream: DataStream.fromBytes(plainBytes) })).status.code).toBe(202);

      const encodedModuleWithSlash = Convert.string(`${notebookModuleUri}/`).toBase64Url();

      // 1. Root path without ancestor scope keeps DateSort.PublishedDescending.
      const querySpy = sinon.spy(RecordsQuery, 'create');
      const rootResp = await fetch(`${baseUrl}/${alice.did}/read/modules/${encodedModuleWithSlash}/page`);
      expect(rootResp.status).toBe(200);
      expect(rootResp.headers.get('cache-control')).toBe('no-store');
      expect(await rootResp.text()).toBe('newer published page');
      expect(querySpy.lastCall.args[0].dateSort).toBe(DateSort.PublishedDescending);

      // 2. Inherited child scoped by contextId defaults to CreatedDescending with exact Content-Length.
      const byContextUrl =
        `${baseUrl}/${alice.did}/read/modules/${encodedModuleWithSlash}/page/attachment`
        + `?filter.contextId=${page2.message.contextId}`;
      const directByContextResp = await httpApi.server.fetch(new Request(byContextUrl));
      expect(directByContextResp.status).toBe(200);
      expect(directByContextResp.headers.get('content-length')).toBe(String('second attachment'.length));
      expect(directByContextResp.headers.get('cache-control')).toBe('no-store');
      expect(await directByContextResp.text()).toBe('second attachment');

      // 3. Inherited child scoped by parentId defaults to CreatedDescending.
      const byParentResp = await fetch(
        `${baseUrl}/${alice.did}/read/modules/${encodedModuleWithSlash}/page/attachment?filter.parentId=${page2.message.recordId}`,
      );
      expect(byParentResp.status).toBe(200);
      expect(await byParentResp.text()).toBe('second attachment');

      // 4. Explicit dateSort=createdAscending overrides the default.
      const ascResp = await fetch(`${byContextUrl}&dateSort=createdAscending`);
      expect(ascResp.status).toBe(200);
      expect(await ascResp.text()).toBe('first attachment');

      // 5. Non-publishable encrypted sibling stays on PublishedDescending and returns 404.
      const privateResp = await fetch(
        `${baseUrl}/${alice.did}/read/modules/${encodedModuleWithSlash}/page/privateNote?filter.contextId=${page2.message.contextId}`,
      );
      expect(privateResp.status).toBe(404);
      expect(querySpy.lastCall.args[0].dateSort).toBe(DateSort.PublishedDescending);

      // 6. Plaintext sibling stays on PublishedDescending and preserves dwn-response.
      const plainResp = await fetch(
        `${baseUrl}/${alice.did}/read/modules/${encodedModuleWithSlash}/page/publicMeta?filter.contextId=${page2.message.contextId}`,
      );
      expect(plainResp.status).toBe(200);
      expect(plainResp.headers.get('dwn-response')).not.toBeNull();
      expect(await plainResp.text()).toBe('plaintext child metadata');
      expect(querySpy.lastCall.args[0].dateSort).toBe(DateSort.PublishedDescending);
    });

    it('returns 404 for uninstalled modules, handles core modules, and returns 400 on unexpected store errors', async function () {
      const encodedMissing = Convert.string('https://example.com/modules/not-installed').toBase64Url();
      expect((await fetch(
        `${baseUrl}/${alice.did}/read/modules/${encodedMissing}/page/attachment?filter.contextId=some-context`,
      )).status).toBe(404);

      const encodedCore = Convert.string(PermissionsModule.uri).toBase64Url();
      expect((await fetch(
        `${baseUrl}/${alice.did}/read/modules/${encodedCore}/grant?filter.parentId=missing-parent`,
      )).status).toBe(404);

      sinon.stub(dwn.storage.messageStore, 'query').rejects(new Error('unexpected store failure'));
      expect((await fetch(
        `${baseUrl}/${alice.did}/read/modules/${encodedMissing}/page/attachment?filter.parentId=parent-1`,
      )).status).toBe(400);
    });
  });

  describe('JSON-RPC POST / and WebSocket parity (realistic single-root notebook + role)', function () {
    it('returns raw ciphertext + signed envelopes + publishedAncestors within Node 16 KiB header limits', async function () {
      const collaborativeUri = 'https://example.com/modules/collaborative-notebook';
      const collaborativeDef: ModuleDefinition = {
        module    : collaborativeUri,
        published : false,
        types     : {
          page       : { dataFormats: ['text/plain'], encryptionRequired: true },
          attachment : { dataFormats: ['text/plain'], encryptionRequired: true },
          editor     : { dataFormats: ['application/json'] },
        },
        structure: {
          page: {
            $publishable : true,
            $actions     : [{ role: 'page/editor', can: ['read'] }],
            editor       : { $role: true },
            attachment   : {
              $publishable : 'inherit',
              $actions     : [{ role: 'page/editor', can: ['create', 'read'] }],
            },
          },
        },
      };

      const installed = await installEncryptedModule(dwn, alice, collaborativeDef);
      const pageKey = await generateContextKeyPair();
      let editorWrap!: X25519KeyEncryptionInput;

      const page = await writeEncryptedRecord({
        dwn,
        tenant              : alice.did,
        author              : alice,
        definition          : installed,
        modulePath          : 'page',
        plaintext           : Encoder.stringToBytes('published notebook page'),
        published           : true,
        contextKeyPair      : pageKey,
        onResolvedContextId : async (ctxId): Promise<X25519KeyEncryptionInput[]> => {
          const pair = await generateContextKeyPair();
          const roleSealPublicKey = getPathKeyAgreement(installed, 'page/editor');
          const sealedPrivateKey = await Encryption.wrapSeal({
            privateKeyBytes : await X25519.privateKeyToBytes({ privateKey: pair.privateKeyJwk }),
            keyInput        : {
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              derivationScheme : SEAL_DERIVATION_SCHEME,
              module           : collaborativeUri,
              rolePath         : 'page/editor',
              contextId        : ctxId,
              audienceKeyId    : pair.keyId,
              keyId            : await Encryption.getKeyId(roleSealPublicKey),
              publicKey        : roleSealPublicKey,
            },
          });
          const audienceData = Encoder.objectToBytes({
            module       : collaborativeUri,
            rolePath     : 'page/editor',
            contextId    : ctxId,
            keyId        : pair.keyId,
            publicKeyJwk : pair.publicKeyJwk,
            sealedPrivateKey,
          });
          const audienceWrite = await RecordsWrite.create({
            signer     : Jws.createSigner(alice),
            module     : collaborativeUri,
            modulePath : ENCRYPTION_CONTROL_AUDIENCE_PATH,
            schema     : ENCRYPTION_CONTROL_AUDIENCE_SCHEMA_URI,
            dataFormat : 'application/json',
            data       : audienceData,
            tags       : { module: collaborativeUri, rolePath: 'page/editor', contextId: ctxId, keyId: pair.keyId },
          });
          const audienceReply = await dwn.processMessage(alice.did, audienceWrite.message, {
            dataStream: DataStream.fromBytes(audienceData),
          });
          expect(audienceReply.status.code, audienceReply.status.detail).toBe(202);

          editorWrap = {
            algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
            derivationScheme : ROLE_AUDIENCE_DERIVATION_SCHEME,
            keyId            : pair.keyId,
            publicKey        : pair.publicKeyJwk,
            module           : collaborativeUri,
            rolePath         : 'page/editor',
          };
          return [editorWrap];
        },
      });

      const attachmentPlaintext = Encoder.stringToBytes('inherited notebook attachment payload');
      const attachment = await writeEncryptedRecord({
        dwn,
        tenant                   : alice.did,
        author                   : alice,
        definition               : installed,
        modulePath               : 'page/attachment',
        parentContextId          : page.message.contextId,
        plaintext                : attachmentPlaintext,
        extraKeyEncryptionInputs : [editorWrap],
        ancestorContextWrap      : {
          module      : collaborativeUri,
          contextPath : 'page',
          contextId   : page.message.contextId,
          keyId       : pageKey.keyId,
          publicKey   : pageKey.publicKeyJwk,
        },
      });

      // 1. HTTP JSON-RPC POST / RecordsRead — raw ciphertext body + dwn-response header under 16 KiB.
      const readMsg = await RecordsRead.create({ filter: { recordId: attachment.message.recordId } });
      const rpcRequest = createJsonRpcRequest(crypto.randomUUID(), 'dwn.processMessage', {
        target  : alice.did,
        message : readMsg.toJSON(),
      });
      const rawRpcResp = await fetch(baseUrl, dwnRpcRequestInit(rpcRequest));
      expect(rawRpcResp.status).toBe(200);
      const dwnResponseHeader = rawRpcResp.headers.get('dwn-response');
      expect(dwnResponseHeader).not.toBeNull();
      expect(dwnResponseHeader!.length).toBeGreaterThan(0);
      expect(dwnResponseHeader!.length).toBeLessThan(NODE_DEFAULT_MAX_HTTP_HEADER_BYTES);

      const rpcReadReply = (JSON.parse(dwnResponseHeader!) as JsonRpcResponse).result.reply as RecordsReadReply;
      expect(rpcReadReply.status.code).toBe(200);
      expect(rpcReadReply.publishedAncestors).toHaveLength(1);
      expect(rpcReadReply.publishedAncestors![0].recordId).toBe(page.message.recordId);
      expect(rpcReadReply.entry!.recordsWrite!.encryption!.keyEncryption).toHaveLength(3);

      const rawCiphertextBytes = new Uint8Array(await rawRpcResp.arrayBuffer());
      expect(rawCiphertextBytes).toEqual(attachment.ciphertext);
      expect(rawCiphertextBytes).not.toEqual(attachmentPlaintext);

      const decryptedViaRpc = await DataStream.toBytes(await Records.decryptPublic(
        rpcReadReply.entry!.recordsWrite!,
        DataStream.fromBytes(rawCiphertextBytes),
        rpcReadReply.publishedAncestors,
      ));
      expect(decryptedViaRpc).toEqual(attachmentPlaintext);

      // 2. HttpDwnRpcClient RecordsRead & RecordsQuery + WebSocketDwnRpcClient RecordsQuery parity.
      const httpClient = new HttpDwnRpcClient();
      const clientReadReply = await httpClient.sendDwnRequest({
        dwnUrl    : baseUrl,
        targetDid : alice.did,
        message   : readMsg.toJSON(),
      }) as RecordsReadReply;
      expect(clientReadReply.status.code).toBe(200);
      expect(clientReadReply.publishedAncestors).toHaveLength(1);
      expect(await DataStream.toBytes(await Records.decryptPublic(
        clientReadReply.entry!.recordsWrite!,
        clientReadReply.entry!.data!,
        clientReadReply.publishedAncestors,
      ))).toEqual(attachmentPlaintext);

      const queryMsg = await RecordsQuery.create({
        filter: { module: collaborativeUri, modulePath: 'page/attachment', contextId: page.message.contextId },
      });
      const httpQueryReply = await httpClient.sendDwnRequest({
        dwnUrl    : baseUrl,
        targetDid : alice.did,
        message   : queryMsg.toJSON(),
      }) as RecordsQueryReply;
      expect(httpQueryReply.status.code).toBe(200);
      expect(httpQueryReply.entries).toHaveLength(1);
      expect(httpQueryReply.publishedAncestors).toHaveLength(1);

      const wsClient = new WebSocketDwnRpcClient();
      const wsQueryReply = await wsClient.sendDwnRequest({
        dwnUrl    : wsUrl,
        targetDid : alice.did,
        message   : queryMsg.toJSON(),
      }) as RecordsQueryReply;
      expect(wsQueryReply.status.code).toBe(200);
      expect(wsQueryReply.entries).toHaveLength(1);
      expect(wsQueryReply.publishedAncestors).toHaveLength(1);
    });
  });
});
