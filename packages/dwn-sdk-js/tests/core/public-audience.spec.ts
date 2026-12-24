import { describe, expect, it } from 'bun:test';

import { DateSort } from '../../src/types/records-types.js';
import { DwnConstant } from '../../src/core/dwn-constant.js';
import { DwnErrorCode } from '../../src/core/dwn-error.js';
import { Jws } from '../../src/utils/jws.js';
import { Message } from '../../src/core/message.js';
import { RecordsCount } from '../../src/interfaces/records-count.js';
import { RecordsQuery } from '../../src/interfaces/records-query.js';
import { RecordsRead } from '../../src/interfaces/records-read.js';
import { RecordsSubscribe } from '../../src/interfaces/records-subscribe.js';
import { TestDataGenerator } from '../utils/test-data-generator.js';
import { Time } from '../../src/utils/time.js';
import { DwnInterfaceName, DwnMethodName } from '../../src/index.js';

describe('publicAudience request parsing', () => {
  const module = 'https://notesd.example/public-audience/v1';
  const base = { module, modulePath: 'notebook/page/delta', parentId: 'page1' };

  it('rejects non-anonymous, schema-invalid, and improperly scoped publicAudience requests', async () => {
    const signer = Jws.createSigner(await TestDataGenerator.generateDidKeyPersona());
    const readFilter = { ...base, recordId: 'd1' };

    for (const run of [
      async (): Promise<unknown> => RecordsRead.parse((await RecordsRead.create({ filter: readFilter, publicAudience: true, signer })).message),
      async (): Promise<unknown> => RecordsQuery.parse((await RecordsQuery.create({ filter: base, publicAudience: true, signer })).message),
      async (): Promise<unknown> => RecordsCount.parse((await RecordsCount.create({ filter: base, publicAudience: true, signer })).message),
      async (): Promise<unknown> => RecordsSubscribe.parse((await RecordsSubscribe.create({ filter: base, publicAudience: true, signer })).message),
      async (): Promise<unknown> => RecordsQuery.parse((await RecordsQuery.create({
        filter: base, permissionGrantId: 'g1', publicAudience: true,
      })).message),
      async (): Promise<unknown> => RecordsRead.parse((await RecordsRead.create({
        filter: readFilter, includeReplicationSupport: true, publicAudience: true,
      })).message),
    ]) {
      await expect(run()).rejects.toThrow(DwnErrorCode.RecordsPublicAudienceRequestMustBeAnonymous);
    }

    expect((): void => Message.validateJsonSchema({
      descriptor: {
        interface        : DwnInterfaceName.Records, method           : DwnMethodName.Query,
        messageTimestamp : Time.getCurrentTimestamp(), filter           : base, publicAudience   : false,
      },
    })).toThrow();

    const overDepth = `${Array.from({ length: DwnConstant.maxRecordNestingDepth }, (_, i): string => `s${i}`).join('/')}/page1`;
    for (const filter of [
      { modulePath: base.modulePath, parentId: base.parentId },
      { module, parentId: base.parentId },
      { module, modulePath: base.modulePath },
      { module, modulePath: base.modulePath, parentId: [base.parentId] },
      { ...base, published: true },
      { ...base, published: false },
      { ...base, datePublished: { from: Time.getCurrentTimestamp() } },
      { ...base, contextId: 'nb1/otherPage' },
      { ...base, contextId: overDepth },
    ]) {
      await expect(RecordsQuery.parse((await RecordsQuery.create({ filter, publicAudience: true })).message))
        .rejects.toThrow(DwnErrorCode.RecordsPublicAudienceFilterInvalid);
    }
    await expect(RecordsRead.parse((await RecordsRead.create({ filter: base, publicAudience: true })).message))
      .rejects.toThrow(DwnErrorCode.RecordsPublicAudienceFilterInvalid);
    for (const dateSort of [DateSort.PublishedAscending, DateSort.PublishedDescending]) {
      await expect(RecordsQuery.parse((await RecordsQuery.create({ filter: base, dateSort, publicAudience: true })).message))
        .rejects.toThrow(DwnErrorCode.RecordsPublicAudienceFilterInvalid);
    }
  });
});
