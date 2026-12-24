import type { ModuleActionRule, ModuleDefinition, ModuleMetadata, ModuleRuleSet, ModuleType } from '@enbox/dwn-sdk-js';

import { ModulesConfigure, resolveModuleGraph } from '@enbox/dwn-sdk-js';

import { assertModulePath, assertRoleReference } from './roles.js';

export type AttachModuleDefinitionOptions = {
  module: string;
  source: ModuleDefinition;
  /** Optional descriptive metadata for the generated definition; `addModuleAttachment` preserves `source.metadata` when omitted. */
  metadata?: ModuleMetadata;
  /** One concrete source root; owner-local sibling state is deliberately excluded. */
  root: string;
  provider: ModuleDefinition;
  parentPath: string;
  alias: string;
  attachment: string;
  /** Explicit local source-role to provider-role mappings; one source role may map to several provider roles. */
  roleBindings: Readonly<Record<string, readonly string[]>>;
  /** Complete actions for the newly attached root, including any intended create authority. */
  rootActions: readonly ModuleActionRule[];
  /** Extra authored definitions needed by either source or provider. */
  dependencies?: readonly ModuleDefinition[];
};

/**
 * Author a concrete extension from an existing record subtree. Source memberships
 * are replaced with explicit provider references, never copied or implicitly merged.
 * Run codegen on the result for literal-preserving typed application exports.
 */
export function attachModuleDefinition(options: AttachModuleDefinitionOptions): ModuleDefinition {
  if (options.module === options.source.module) {
    throw new TypeError('attachModuleDefinition: an extension must have its own module URI.');
  }
  return buildAttachment(options, false);
}

/** Add another structural location for an existing record tree while keeping its module and payload identities. */
export function addModuleAttachment(options: Omit<AttachModuleDefinitionOptions, 'module'>): ModuleDefinition {
  if (Object.hasOwn(options.source.structure, options.attachment)) {
    throw new TypeError(`addModuleAttachment: '${options.attachment}' conflicts with an existing root.`);
  }
  return buildAttachment({ ...options, module: options.source.module }, true);
}

type AttachmentVisitContext = {
  options: AttachModuleDefinitionOptions;
  types: Record<string, ModuleType>;
  boundRoles: Set<string>;
  sourceRoles: Set<string>;
};

function rebindAction(action: ModuleActionRule, ctx: AttachmentVisitContext): ModuleActionRule[] {
  const { options, boundRoles } = ctx;
  if (action.role !== undefined && !action.role.includes(':')) {
    const targets = options.roleBindings[action.role];
    if (targets === undefined || targets.length === 0) {
      throw new TypeError(`attachModuleDefinition: source role '${action.role}' needs an explicit binding.`);
    }
    boundRoles.add(action.role);
    return targets.map((role): ModuleActionRule => {
      assertModulePath(role);
      return { ...structuredClone(action), role: `${options.alias}:${role}` };
    });
  }
  if (action.of !== undefined && !action.of.includes(':')) {
    if (action.of !== options.root && !action.of.startsWith(`${options.root}/`)) {
      throw new TypeError(`attachModuleDefinition: actor '${action.of}' lies outside the selected subtree.`);
    }
    return [{ ...structuredClone(action), of: `${options.attachment}/${action.of}` }];
  }
  return [structuredClone(action)];
}

function visitAttachmentChild(
  key: string,
  child: ModuleRuleSet,
  path: string,
  result: ModuleRuleSet,
  ctx: AttachmentVisitContext,
): void {
  const childPath = `${path}/${key}`;
  if (child.$role === true) {
    ctx.sourceRoles.add(childPath);
    if (ctx.options.roleBindings[childPath] === undefined) {
      throw new TypeError(`attachModuleDefinition: membership '${childPath}' needs an explicit binding.`);
    }
    return;
  }
  result[key] = visitAttachmentNode(child, childPath, ctx);
}

const STRIPPED_ATTACHMENT_DIRECTIVES = new Set(['$publishable', '$publicAudience']);

function visitAttachmentNode(node: ModuleRuleSet, path: string, ctx: AttachmentVisitContext): ModuleRuleSet {
  const result: ModuleRuleSet = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === '$ref') {
      throw new TypeError('attachModuleDefinition: source subtree must contain concrete records only.');
    }
    if (STRIPPED_ATTACHMENT_DIRECTIVES.has(key)) {
      continue;
    }
    if (key === '$actions') {
      result.$actions = ((value as ModuleActionRule[]) ?? []).flatMap((action): ModuleActionRule[] => rebindAction(action, ctx));
    } else if (key.startsWith('$')) {
      result[key] = structuredClone(value);
    } else {
      visitAttachmentChild(key, value as ModuleRuleSet, path, result, ctx);
    }
  }
  const name = path.split('/').at(-1)!;
  if (ctx.options.source.types[name] === undefined) {
    throw new TypeError(`attachModuleDefinition: missing type '${name}'.`);
  }
  ctx.types[name] = structuredClone(ctx.options.source.types[name]);
  return result;
}

function buildAttachment(options: AttachModuleDefinitionOptions, includeSource: boolean): ModuleDefinition {
  const { source, provider, root, alias, attachment, parentPath } = options;
  assertModulePath(root);
  assertModulePath(attachment);
  assertModulePath(parentPath);
  if (root.includes('/') || attachment.includes('/') || !/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(alias)) {
    throw new TypeError('attachModuleDefinition: root, attachment, and alias must be single names.');
  }
  if (options.module === provider.module) {
    throw new TypeError('attachModuleDefinition: an extension must have its own module URI.');
  }
  const sourceRoot = source.structure[root];
  if (sourceRoot === undefined || sourceRoot.$ref !== undefined || sourceRoot.$role === true) {
    throw new TypeError(`attachModuleDefinition: '${root}' must be a concrete source root.`);
  }
  const uses = { ...source.uses };
  if (Object.hasOwn(uses, alias) || Object.values(uses).includes(provider.module)) {
    throw new TypeError('attachModuleDefinition: provider alias or URI conflicts with a source dependency.');
  }
  uses[alias] = provider.module;
  const ctx: AttachmentVisitContext = { options, types: {}, boundRoles: new Set(), sourceRoles: new Set() };
  const subtree = visitAttachmentNode(sourceRoot, root, ctx);
  subtree.$actions = structuredClone([...options.rootActions]);
  for (const role of Object.keys(options.roleBindings)) {
    assertRoleReference(role);
    if (!ctx.sourceRoles.has(role) || !ctx.boundRoles.has(role)) {
      throw new TypeError(`attachModuleDefinition: unused or unknown source role '${role}'.`);
    }
  }
  const metadata = options.metadata ?? (includeSource ? source.metadata : undefined);
  const definition: ModuleDefinition = {
    module    : options.module,
    published : includeSource ? source.published : true,
    ...(metadata === undefined ? {} : { metadata: structuredClone(metadata) }),
    uses,
    types     : includeSource ? structuredClone(source.types) : ctx.types,
    structure : { ...(includeSource ? structuredClone(source.structure) : {}), [attachment]: { $ref: `${alias}:${parentPath}`, [root]: subtree } },
  };
  validateAuthoredGraph(definition, [provider, ...(options.dependencies ?? [])]);
  return definition;
}

/** Validate authored graphs without treating dependency installation as authority. */
export function validateAuthoredGraph(definition: ModuleDefinition, dependencies: readonly ModuleDefinition[]): void {
  const lookup = new Map<string, ModuleDefinition>();
  for (const dependency of dependencies) {
    if (lookup.has(dependency.module)) {
      throw new TypeError(`Duplicate dependency '${dependency.module}'.`);
    }
    lookup.set(dependency.module, dependency);
  }
  ModulesConfigure.validateModuleDefinition(definition, { requireKeyAgreement: false });
  resolveModuleGraph(definition, (uri): ModuleDefinition | undefined => lookup.get(uri), { requireKeyAgreement: false });
}
