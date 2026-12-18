/**
 * Pre-compiles Ajv validators from json schemas
 * Ajv supports generating standalone validation functions from JSON Schemas at compile/build time.
 * These functions can then be used during runtime to do validation without initializing Ajv.
 * It is useful for several reasons:
 * - to avoid dynamic code evaluation with Function constructor (used for schema compilation) -
 *   when it is prohibited by the browser page [Content Security Policy](https://ajv.js.org/security.html#content-security-policy).
 * - to reduce the browser bundle size - Ajv is not included in the bundle
 * - to reduce the start-up time - the validation and compilation of schemas will happen during build time.
 */

import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';

import Ajv from 'ajv/dist/2020.js';
import standaloneCode from 'ajv/dist/standalone/index.js';

import Authorization from '../json-schemas/authorization.json' with { type: 'json' };
import AuthorizationDelegatedGrant from '../json-schemas/authorization-delegated-grant.json' with { type: 'json' };
import AuthorizationOwner from '../json-schemas/authorization-owner.json' with { type: 'json' };
import Audience from '../json-schemas/encryption/audience.json' with { type: 'json' };
import Definitions from '../json-schemas/definitions.json' with { type: 'json' };
import GeneralJwk from '../json-schemas/jwk/general-jwk.json' with { type: 'json' };
import GeneralJws from '../json-schemas/general-jws.json' with { type: 'json' };
import GenericSignaturePayload from '../json-schemas/signature-payloads/generic-signature-payload.json' with { type: 'json' };
import JwkVerificationMethod from '../json-schemas/jwk-verification-method.json' with { type: 'json' };
import MessagesFilter from '../json-schemas/interface-methods/messages-filter.json' with { type: 'json' };
import MessagesQuery from '../json-schemas/interface-methods/messages-query.json' with { type: 'json' };
import MessagesRead from '../json-schemas/interface-methods/messages-read.json' with { type: 'json' };
import MessagesSubscribe from '../json-schemas/interface-methods/messages-subscribe.json' with { type: 'json' };
import NumberRangeFilter from '../json-schemas/interface-methods/number-range-filter.json' with { type: 'json' };
import PaginationCursor from '../json-schemas/interface-methods/pagination-cursor.json' with { type: 'json' };
import ProgressToken from '../json-schemas/interface-methods/progress-token.json' with { type: 'json' };
import PermissionGrantData from '../json-schemas/permissions/permission-grant-data.json' with { type: 'json' };
import PermissionRequestData from '../json-schemas/permissions/permission-request-data.json' with { type: 'json' };
import PermissionRevocationData from '../json-schemas/permissions/permission-revocation-data.json' with { type: 'json' };
import PermissionScope from '../json-schemas/permissions/permission-scope.json' with { type: 'json' };
import PermissionsDefinitions from '../json-schemas/permissions/permissions-definitions.json' with { type: 'json' };
import PermissionsScopes from '../json-schemas/permissions/scopes.json' with { type: 'json' };
import ModuleDefinition from '../json-schemas/interface-methods/module-definition.json' with { type: 'json' };
import ModuleRuleSet from '../json-schemas/interface-methods/module-rule-set.json' with { type: 'json' };
import ModulesConfigure from '../json-schemas/interface-methods/modules-configure.json' with { type: 'json' };
import ModulesQuery from '../json-schemas/interface-methods/modules-query.json' with { type: 'json' };
import PublicJwk from '../json-schemas/jwk/public-jwk.json' with { type: 'json' };
import RecordsCount from '../json-schemas/interface-methods/records-count.json' with { type: 'json' };
import RecordsDelete from '../json-schemas/interface-methods/records-delete.json' with { type: 'json' };
import RecordsFilter from '../json-schemas/interface-methods/records-filter.json' with { type: 'json' };
import RecordsQuery from '../json-schemas/interface-methods/records-query.json' with { type: 'json' };
import RecordsRead from '../json-schemas/interface-methods/records-read.json' with { type: 'json' };
import RecordsSubscribe from '../json-schemas/interface-methods/records-subscribe.json' with { type: 'json' };
import RecordsWrite from '../json-schemas/interface-methods/records-write.json' with { type: 'json' };
import RecordsWriteDataEncoded from '../json-schemas/interface-methods/records-write-data-encoded.json' with { type: 'json' };
import RecordsWriteSignaturePayload from '../json-schemas/signature-payloads/records-write-signature-payload.json' with { type: 'json' };
import RecordsWriteUnidentified from '../json-schemas/interface-methods/records-write-unidentified.json' with { type: 'json' };
import StringRangeFilter from '../json-schemas/interface-methods/string-range-filter.json' with { type: 'json' };
import WrappedGrantKeyEnvelope from '../json-schemas/encryption/wrapped-grant-key-envelope.json' with { type: 'json' };

const schemas = {
  Authorization,
  AuthorizationDelegatedGrant,
  AuthorizationOwner,
  Audience,
  RecordsCount,
  RecordsDelete,
  RecordsQuery,
  RecordsSubscribe,
  RecordsWrite,
  RecordsWriteDataEncoded,
  RecordsWriteUnidentified,
  Definitions,
  GeneralJwk,
  GeneralJws,
  JwkVerificationMethod,
  MessagesFilter,
  MessagesQuery,
  MessagesRead,
  MessagesSubscribe,
  NumberRangeFilter,
  PaginationCursor,
  ProgressToken,
  PermissionGrantData,
  PermissionRequestData,
  PermissionRevocationData,
  PermissionScope,
  PermissionsDefinitions,
  PermissionsScopes,
  ModuleDefinition,
  ModuleRuleSet,
  ModulesConfigure,
  ModulesQuery,
  RecordsRead,
  RecordsFilter,
  PublicJwk,
  GenericSignaturePayload,
  RecordsWriteSignaturePayload,
  StringRangeFilter,
  WrappedGrantKeyEnvelope
};

const ajv = new Ajv({
  allowUnionTypes : true,
  code            : { source: true, esm: true },
  strictTuples    : false,
});

for (const schemaName in schemas) {
  ajv.addSchema(schemas[schemaName], schemaName);
}

let moduleCode = standaloneCode(ajv);

// Ajv standalone code generator emits `require()` calls for runtime helpers (e.g. `ucs2length`
// used by `maxLength`) even when `esm: true` is set. Inline the tiny `ucs2length` helper so
// `@enbox/dwn-sdk-js` has zero runtime dependency on `ajv`, and convert any other CJS requires
// to top-level ESM imports.
const UCS2_LENGTH_HELPER = `function ucs2length(str) {
  const len = str.length;
  let length = 0;
  let pos = 0;
  let value;
  while (pos < len) {
    length++;
    value = str.charCodeAt(pos++);
    if (value >= 0xd800 && value <= 0xdbff && pos < len) {
      value = str.charCodeAt(pos);
      if ((value & 0xfc00) === 0xdc00) { pos++; }
    }
  }
  return length;
}`;
let needsUcs2Length = false;
const importStatements = [];
moduleCode = moduleCode.replace(
  /(?:const|var)\s+(\w+)\s*=\s*require\("([^"]+)"\)\.default;/g,
  (_match, varName, modulePath) => {
    if (modulePath === 'ajv/dist/runtime/ucs2length' || modulePath === 'ajv/dist/runtime/ucs2length.js') {
      needsUcs2Length = true;
      return `const ${varName} = ucs2length;`;
    }
    const modAlias = `${varName}Mod`;
    const esmPath = modulePath.endsWith('.js') ? modulePath : `${modulePath}.js`;
    importStatements.push(`import ${modAlias} from "${esmPath}";`);
    return `const ${varName} = ${modAlias}.default ?? ${modAlias};`;
  }
);
const preamble = [
  ...(needsUcs2Length ? [UCS2_LENGTH_HELPER] : []),
  ...importStatements,
];
if (preamble.length > 0) {
  moduleCode = preamble.join('\n') + '\n' + moduleCode;
}

const __dirname = url.fileURLToPath(new URL('.', import.meta.url));

fs.mkdirSync(path.join(__dirname, '../generated'), { recursive: true });
fs.writeFileSync(path.join(__dirname, '../generated/precompiled-validators.js'), moduleCode);
