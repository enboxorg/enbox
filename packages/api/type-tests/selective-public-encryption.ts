import type {
  ContextRecord,
  EffectivePublicVisibility,
  PublishableContextKeyErrorReason,
  ReadOnlyRecord,
  Record,
  RecordModel,
  TypedRecord,
} from '@enbox/api';
import type { ModuleDefinition, RecordsWriteMessage } from '@enbox/dwn-sdk-js';

import { PublishableContextKeyError } from '@enbox/api';

declare const record: Record<{ title: string }>;
declare const typedRecord: TypedRecord<{ title: string }>;
declare const contextRecord: ContextRecord<{ title: string }>;
declare const readOnlyRecord: ReadOnlyRecord;
declare const publishableError: PublishableContextKeyError;

const recordVisibility: EffectivePublicVisibility = record.effectivePublicVisibility;
const typedVisibility: EffectivePublicVisibility = typedRecord.effectivePublicVisibility;
const contextVisibility: EffectivePublicVisibility = contextRecord.effectivePublicVisibility;
const readOnlyVisibility: EffectivePublicVisibility = readOnlyRecord.effectivePublicVisibility;

const recordAncestors: readonly RecordsWriteMessage[] = record.publishedAncestors;
const typedAncestors: readonly RecordsWriteMessage[] = typedRecord.publishedAncestors;
const contextAncestors: readonly RecordsWriteMessage[] = contextRecord.publishedAncestors;
const readOnlyAncestors: readonly RecordsWriteMessage[] = readOnlyRecord.publishedAncestors;

const model: RecordModel = record.toJSON();
const modelVisibility: EffectivePublicVisibility | undefined = model.effectivePublicVisibility;
const modelAncestors: readonly RecordsWriteMessage[] | undefined = model.publishedAncestors;

const errorReason: PublishableContextKeyErrorReason = publishableError.reason;
const isErrorInstance: boolean = publishableError instanceof PublishableContextKeyError;

const PublishableDefinition = {
  module    : 'https://example.com/modules/type-test-publishable',
  published : true,
  types     : {
    page  : { dataFormats: ['application/json'], encryptionRequired: true },
    delta : { dataFormats: ['application/json'], encryptionRequired: true },
  },
  structure: {
    page: {
      $publishable : true,
      delta        : { $publishable: 'inherit' },
    },
  },
} as const satisfies ModuleDefinition;

void PublishableDefinition;
void recordVisibility;
void typedVisibility;
void contextVisibility;
void readOnlyVisibility;
void recordAncestors;
void typedAncestors;
void contextAncestors;
void readOnlyAncestors;
void modelVisibility;
void modelAncestors;
void errorReason;
void isErrorInstance;
