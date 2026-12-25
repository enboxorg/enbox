import type { PermissionScope } from '../../src/types/permission-types.js';
import type { RecordsQueryReplyEntry } from '../../src/types/records-types.js';

import { Jws } from '../../src/utils/jws.js';
import { Message } from '../../src/core/message.js';
import { PermissionsModule } from '../../src/modules/permissions.js';
import { RecordsRead } from '../../src/interfaces/records-read.js';
import { RecordsWrite } from '../../src/interfaces/records-write.js';
import { TestDataGenerator } from '../utils/test-data-generator.js';
import { Time } from '../../src/utils/time.js';
import { describe, expect, it } from 'bun:test';
import { DwnError, DwnErrorCode } from '../../src/core/dwn-error.js';
import { DwnInterfaceName, DwnMethodName } from '../../src/enums/dwn-interface-method.js';

describe('Message', () => {
  describe('getAuthor()', () => {
    it('should return the author of a message', async () => {
      const bob = await TestDataGenerator.generatePersona();

      // create a record message
      const { message: recordsWriteMessage } = await TestDataGenerator.generateRecordsWrite({ author: bob });
      const recordsWriteAuthor = Message.getAuthor(recordsWriteMessage);
      expect(recordsWriteAuthor).toBe(bob.did);

      // create a delete message
      const { message: recordsDeleteMessage } = await TestDataGenerator.generateRecordsDelete({ author: bob });
      const recordsDeleteAuthor = Message.getAuthor(recordsDeleteMessage);
      expect(recordsDeleteAuthor).toBe(bob.did);

      // create a module configure message
      const { message: modulesConfigureMessage } = await TestDataGenerator.generateModulesConfigure({ author: bob });
      const modulesConfigureAuthor = Message.getAuthor(modulesConfigureMessage);
      expect(modulesConfigureAuthor).toBe(bob.did);
    });

    it('should get the author of a delegated message', async () => {
      const alice = await TestDataGenerator.generatePersona();
      const deviceX = await TestDataGenerator.generatePersona();

      // create a delegation scope from alice to deviceX for writing records in a module
      const scope:PermissionScope = {
        interface : DwnInterfaceName.Records,
        method    : DwnMethodName.Write,
        module    : 'https://example.com/module/test',
      };

      // create the delegated grant message
      const bobGrant = await PermissionsModule.createGrant({
        delegated   : true,
        dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
        grantedTo   : deviceX.did,
        scope       : scope,
        signer      : Jws.createSigner(alice)
      });

      // create a record message using the grant
      const writeData = TestDataGenerator.randomBytes(32);

      const { message } = await RecordsWrite.create({
        signer         : Jws.createSigner(deviceX),
        delegatedGrant : bobGrant.dataEncodedMessage,
        module         : 'https://example.com/module/test',
        modulePath     : 'test/path',
        dataFormat     : 'application/json',
        data           : writeData,
      });

      // expect message author to be alice
      const author = Message.getAuthor(message);
      expect(author).toBe(alice.did);

      // expect message signer to be deviceX
      const signer = Message.getSigner(message);
      expect(signer).toBe(deviceX.did);
    });

    it('returns undefined for an unsigned message', async () => {
      const { message } = await RecordsRead.create({
        filter: {
          recordId: await TestDataGenerator.randomCborSha256Cid()
        }
      });

      const author = Message.getAuthor(message);
      expect(author).toBeUndefined();
    });
  });

  describe('getSigner()', () => {
    it('should return `undefined` if message is not signed', async () => {
      const recordsRead = await RecordsRead.create({
        filter: {
          recordId: await TestDataGenerator.randomCborSha256Cid()
        }
      });

      const author = Message.getSigner(recordsRead.message);
      expect(author).toBeUndefined();
    });

    it('should throw MessageGetSignerMissingSignature when authorization has no signature entry', async () => {
      const recordsRead = await RecordsRead.create({
        filter: { recordId: await TestDataGenerator.randomCborSha256Cid() }
      });

      for (const authorization of [{}, { signature: { payload: 'abc', signatures: [] } }]) {
        let caught: unknown;
        try {
          Message.getSigner({ ...recordsRead.message, authorization } as any);
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(DwnError);
        expect((caught as DwnError).code).toBe(DwnErrorCode.MessageGetSignerMissingSignature);
      }
    });
  });

  describe('getRequester()', () => {
    it('should return the signer for delegated messages and author for direct messages', async () => {
      const alice = await TestDataGenerator.generatePersona();
      const deviceX = await TestDataGenerator.generatePersona();
      const scope: PermissionScope = {
        interface : DwnInterfaceName.Records,
        method    : DwnMethodName.Write,
        module    : 'https://example.com/module/test',
      };
      const delegatedGrant = await PermissionsModule.createGrant({
        delegated   : true,
        dateExpires : Time.createOffsetTimestamp({ seconds: 100 }),
        grantedTo   : deviceX.did,
        scope,
        signer      : Jws.createSigner(alice),
      });
      const delegatedWrite = await RecordsWrite.create({
        signer         : Jws.createSigner(deviceX),
        delegatedGrant : delegatedGrant.dataEncodedMessage,
        module         : 'https://example.com/module/test',
        modulePath     : 'test/path',
        dataFormat     : 'application/json',
        data           : TestDataGenerator.randomBytes(32),
      });
      const directWrite = await TestDataGenerator.generateRecordsWrite({ author: alice });
      const unsignedRead = await RecordsRead.create({
        filter: {
          recordId: await TestDataGenerator.randomCborSha256Cid()
        }
      });

      expect(Message.getRequester(delegatedWrite.message)).toBe(deviceX.did);
      expect(Message.getRequester(directWrite.message)).toBe(alice.did);
      expect(Message.getRequester(unsignedRead.message)).toBeUndefined();
    });
  });

  describe('toJSON()', () => {
    it('should return the message passed in to the constructor', async () => {
      // create a message without `authorization`
      const { message } = await RecordsRead.create({
        filter: {
          recordId: await TestDataGenerator.randomCborSha256Cid()
        }
      });

      // NOTE: parse() calls constructor internally
      const recordsRead = await RecordsRead.parse(message);
      expect(recordsRead.toJSON()).toBe(message);
    });
  });

  describe('compareMessageTimestamp', () => {
    it('should return 0 if age is same', async () => {
      const dateModified = Time.getCurrentTimestamp();
      const a = (await TestDataGenerator.generateRecordsWrite({ messageTimestamp: dateModified })).message;
      const b = JSON.parse(JSON.stringify(a)); // create a deep copy of `a`

      const compareResult = await Message.compareMessageTimestamp(a, b);
      expect(compareResult).toBe(0);
    });
  });

  describe('getNewestMessage', () => {
    it('should return the newest message', async () => {
      const a = (await TestDataGenerator.generateRecordsWrite()).message;
      await Time.minimalSleep();
      const b = (await TestDataGenerator.generateRecordsWrite()).message;
      await Time.minimalSleep();
      const c = (await TestDataGenerator.generateRecordsWrite()).message; // c is the newest since its created last

      const newestMessage = await Message.getNewestMessage([b, c, a]);
      expect((newestMessage as any).recordId).toBe(c.recordId);
    });
  });

  describe('getOldestMessage', () => {
    it('should return the newest message', async () => {
      const a = (await TestDataGenerator.generateRecordsWrite()).message;
      await Time.minimalSleep();
      const b = (await TestDataGenerator.generateRecordsWrite()).message;
      await Time.minimalSleep();
      const c = (await TestDataGenerator.generateRecordsWrite()).message; // c is the newest since its created last

      const newestMessage = await Message.getOldestMessage([b, c, a]);
      expect((newestMessage as any).recordId).toBe(a.recordId);
    });
  });

  describe('getCid()', () => {
    it('should exclude encodedData from the CID even when the encoded body is empty', async () => {
      const { message } = await TestDataGenerator.generateRecordsWrite();
      const messageCid = await Message.getCid(message);

      for (const encodedData of [TestDataGenerator.randomString(25), '']) {
        const messageWithData: RecordsQueryReplyEntry = { ...message, encodedData };

        expect(await Message.getCid(messageWithData)).toBe(messageCid);
      }
    });
  });
});
