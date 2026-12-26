import { describe, expect, test } from 'bun:test';

import type { DwnModuleDefinition } from '@enbox/agent';
import type { ModuleRequest } from '../src/types.js';

import { DwnInterfaceName, DwnMethodName } from '@enbox/dwn-sdk-js';
import { normalizeModuleRequests, normalizePermissionPolicy } from '../src/permissions.js';

/** Minimal module definition for testing. */
const TestModule = {
  module    : 'https://example.com/test',
  published : true,
  types     : { entry: { dataFormats: ['application/json'] } },
  structure : { entry: {} },
} satisfies DwnModuleDefinition;

/** Structural higher-level module carrying runtime-only application data. */
const TypedTestModule = {
  definition : TestModule,
  codecs     : { entry: { decode: (): void => {}, encode: (): void => {} } },
} as const;

const OtherModule = {
  ...TestModule,
  module: 'https://example.com/other',
} satisfies DwnModuleDefinition;

function scopeKeys(result: ReturnType<typeof normalizeModuleRequests>[number]): string[] {
  return result.permissionScopes
    .map((scope) => `${scope.interface}.${scope.method}`)
    .sort();
}

describe('normalizeModuleRequests', () => {
  test('returns empty array for undefined input', () => {
    expect(normalizeModuleRequests(undefined)).toEqual([]);
  });

  test('returns empty array for empty array input', () => {
    expect(normalizeModuleRequests([])).toEqual([]);
  });

  test('keeps installation-only dependencies entirely outside granted scopes', () => {
    const requests = normalizeModuleRequests([
      { definition: TestModule, permissions: [], installationOnly: true },
      { definition: OtherModule, permissions: ['read'] },
    ]);
    expect(requests[0]).toEqual({ moduleDefinition: TestModule, permissionScopes: [] });
    expect(requests[1].permissionScopes).toHaveLength(3);
    expect(requests.flatMap(request => request.permissionScopes).every(scope => scope.module === OtherModule.module)).toBe(true);
  });

  test('rejects malformed installation-only policies before creating any scopes', () => {
    for (const entry of [
      { definition: TestModule, installationOnly: true },
      { definition: TestModule, permissions: ['read'], installationOnly: true },
      { definition: TestModule, permissions: [], installationOnly: false },
    ]) {
      expect(() => normalizeModuleRequests([entry as unknown as ModuleRequest]))
        .toThrow('installationOnly requires true and explicit empty permissions');
    }
  });

  test('normalizes a bare module definition with default permissions', () => {
    const result = normalizeModuleRequests([TestModule]);

    expect(result).toHaveLength(1);
    expect(result[0].moduleDefinition).toBe(TestModule);
    expect(scopeKeys(result[0])).toEqual([
      `${DwnInterfaceName.Messages}.${DwnMethodName.Read}`,
      `${DwnInterfaceName.Modules}.${DwnMethodName.Query}`,
      `${DwnInterfaceName.Records}.${DwnMethodName.Delete}`,
      `${DwnInterfaceName.Records}.${DwnMethodName.Read}`,
      `${DwnInterfaceName.Records}.${DwnMethodName.Write}`,
    ].sort());
  });

  test('normalizes a structural definition carrier with default permissions', () => {
    const result = normalizeModuleRequests([TypedTestModule]);

    expect(result).toHaveLength(1);
    expect(result[0].moduleDefinition).toBe(TestModule);
    expect(scopeKeys(result[0])).toEqual([
      `${DwnInterfaceName.Messages}.${DwnMethodName.Read}`,
      `${DwnInterfaceName.Modules}.${DwnMethodName.Query}`,
      `${DwnInterfaceName.Records}.${DwnMethodName.Delete}`,
      `${DwnInterfaceName.Records}.${DwnMethodName.Read}`,
      `${DwnInterfaceName.Records}.${DwnMethodName.Write}`,
    ].sort());
  });

  test('normalizes an explicit { definition, permissions } entry', () => {
    const result = normalizeModuleRequests([
      { definition: TestModule, permissions: ['read', 'write'] },
    ]);

    expect(result).toHaveLength(1);
    expect(result[0].moduleDefinition).toBe(TestModule);
    expect(scopeKeys(result[0])).toEqual([
      `${DwnInterfaceName.Messages}.${DwnMethodName.Read}`,
      `${DwnInterfaceName.Modules}.${DwnMethodName.Query}`,
      `${DwnInterfaceName.Records}.${DwnMethodName.Read}`,
      `${DwnInterfaceName.Records}.${DwnMethodName.Write}`,
    ].sort());
  });

  test('normalizes a structural definition carrier with explicit readonly permissions', () => {
    const modules = [
      { module: TypedTestModule, permissions: ['read'] },
    ] as const;
    const result = normalizeModuleRequests(modules);

    expect(result).toHaveLength(1);
    expect(result[0].moduleDefinition).toBe(TestModule);
    expect(scopeKeys(result[0])).toEqual([
      `${DwnInterfaceName.Messages}.${DwnMethodName.Read}`,
      `${DwnInterfaceName.Modules}.${DwnMethodName.Query}`,
      `${DwnInterfaceName.Records}.${DwnMethodName.Read}`,
    ].sort());
  });

  test('normalizes class-instance structural carriers and class-based explicit requests', () => {
    class ClassCarrier {
      public readonly definition = TestModule;
    }

    class ExplicitPolicyRequest {
      public readonly module: ClassCarrier;
      public readonly permissions: readonly ['read'];
      public readonly installationOnly?: true;

      public constructor(module: ClassCarrier, permissions: readonly ['read']) {
        this.module = module;
        this.permissions = permissions;
      }
    }

    class InstallationOnlyRequest {
      public readonly definition = OtherModule;
      public readonly permissions = [] as const;
      public readonly installationOnly = true as const;
    }

    const bareCarrierResult = normalizeModuleRequests([new ClassCarrier()]);
    expect(bareCarrierResult).toHaveLength(1);
    expect(bareCarrierResult[0].moduleDefinition).toBe(TestModule);
    expect(scopeKeys(bareCarrierResult[0])).toEqual([
      `${DwnInterfaceName.Messages}.${DwnMethodName.Read}`,
      `${DwnInterfaceName.Modules}.${DwnMethodName.Query}`,
      `${DwnInterfaceName.Records}.${DwnMethodName.Delete}`,
      `${DwnInterfaceName.Records}.${DwnMethodName.Read}`,
      `${DwnInterfaceName.Records}.${DwnMethodName.Write}`,
    ].sort());

    const explicitClassResult = normalizeModuleRequests([
      new ExplicitPolicyRequest(new ClassCarrier(), ['read']),
      new InstallationOnlyRequest(),
    ]);
    expect(explicitClassResult).toHaveLength(2);
    expect(explicitClassResult[0].moduleDefinition).toBe(TestModule);
    expect(scopeKeys(explicitClassResult[0])).toEqual([
      `${DwnInterfaceName.Messages}.${DwnMethodName.Read}`,
      `${DwnInterfaceName.Modules}.${DwnMethodName.Query}`,
      `${DwnInterfaceName.Records}.${DwnMethodName.Read}`,
    ].sort());
    expect(explicitClassResult[1]).toEqual({
      moduleDefinition : OtherModule,
      permissionScopes : [],
    });
  });

  test('rejects non-plain unwrapped definitions even when carried by a class instance', () => {
    class NonPlainDefinition {
      public readonly module = TestModule.module;
      public readonly published = true;
      public readonly types = TestModule.types;
      public readonly structure = TestModule.structure;
    }

    class BadCarrier {
      public readonly definition = new NonPlainDefinition() as unknown as DwnModuleDefinition;
    }

    expect(() => normalizeModuleRequests([new BadCarrier()])).toThrow(
      'normalizeModuleRequests: modules[0] must provide a module definition',
    );
  });

  test('rejects unsupported runtime permission names', () => {
    for (const permission of ['query', 'subscribe', 'configure']) {
      expect(() => normalizeModuleRequests([
        { definition: TestModule, permissions: [permission] as any },
      ])).toThrow('Supported permissions: read, write, delete');
    }
  });

  test('rejects non-array and duplicate runtime permission policies with deterministic paths', () => {
    expect(() => normalizeModuleRequests([{
      definition  : TestModule,
      permissions : 'read' as unknown as readonly ['read'],
    }])).toThrow('normalizeModuleRequests: modules[0].permissions must be an array.');

    expect(() => normalizeModuleRequests([{
      definition  : TestModule,
      permissions : ['delete', 'read', 'delete'],
    }])).toThrow(
      'normalizeModuleRequests: modules[0].permissions contains duplicate permission \'delete\' at indexes 0 and 2.',
    );
  });

  test('copies readonly permission policies without mutating their inputs', () => {
    const permissions = Object.freeze(['write', 'read'] as const);
    const modules = Object.freeze([Object.freeze({ definition: TestModule, permissions })] as const);

    const result = normalizeModuleRequests(modules);

    expect(result).toHaveLength(1);
    expect(permissions).toEqual(['write', 'read']);
    expect(modules[0].permissions).toBe(permissions);
  });

  test('rejects duplicate module URIs across raw, carrier, and explicit forms', () => {
    const cases: readonly (readonly ModuleRequest[])[] = [
      [TestModule, TypedTestModule],
      [TestModule, { definition: TestModule, permissions: ['read'] }],
      [TypedTestModule, { module: TypedTestModule, permissions: ['write'] }],
      [{ definition: TypedTestModule, permissions: ['delete'] }, TestModule],
    ];

    for (const modules of cases) {
      expect(() => normalizeModuleRequests(modules)).toThrow(
        'normalizeModuleRequests: duplicate module URI \'https://example.com/test\' at indexes 0 and 1.',
      );
    }
  });

  test('rejects malformed raw definitions and carriers with stable indexes', () => {
    const malformedRequests = [
      {} as ModuleRequest,
      { definition: {} } as ModuleRequest,
      { definition: { ...TestModule, published: undefined } } as unknown as ModuleRequest,
      { module: { definition: {} }, permissions: ['read'] } as ModuleRequest,
    ];

    for (const request of malformedRequests) {
      expect(() => normalizeModuleRequests([OtherModule, request])).toThrow(
        'normalizeModuleRequests: modules[1] must provide a module definition with a non-empty module URI, ' +
        'boolean published flag, and object-valued types and structure.',
      );
    }
  });

  test('reports the first duplicate URI with stable indexes without classifying definitions', () => {
    const conflictingDefinition = { ...TestModule, published: false };

    expect(() => normalizeModuleRequests([
      OtherModule,
      { definition: TestModule, permissions: ['read'] },
      { module: { definition: conflictingDefinition }, permissions: ['write'] },
    ])).toThrow(
      'normalizeModuleRequests: duplicate module URI \'https://example.com/test\' at indexes 1 and 2.',
    );
  });

  test('handles mixed bare and explicit entries', () => {
    const result = normalizeModuleRequests([
      TestModule,
      { definition: OtherModule, permissions: ['read'] },
    ]);

    expect(result).toHaveLength(2);
  });
});

describe('normalizePermissionPolicy', () => {
  test('returns a fresh copy of the default policy when omitted', () => {
    const first = normalizePermissionPolicy(undefined, 'permissions');
    const second = normalizePermissionPolicy(undefined, 'permissions');

    expect(first).toEqual(['read', 'write', 'delete']);
    expect(first).not.toBe(second);
    first.pop();
    expect(second).toEqual(['read', 'write', 'delete']);
  });
});
