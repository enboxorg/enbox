import type { PayloadSchema, SchemaValue } from '../catalog-types.js';

export type SchemaRegistry = Readonly<Record<string, PayloadSchema>>;
export type SchemaBundleOptions = { definitionPrefix?: string };

const annotations = new Set(['$id', '$schema', 'title', 'description', 'examples', '$comment']);
const literalValues = new Set(['examples', 'default', 'enum', 'const']);

function isObject(value: SchemaValue | undefined): value is PayloadSchema {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function lookupSchema(registry: SchemaRegistry, uri: string): PayloadSchema {
  const schema = Object.hasOwn(registry, uri) ? registry[uri] : undefined;
  if (schema?.$id !== uri) {
    throw new TypeError(`bundleSchema: unregistered schema '${uri}'.`);
  }
  return schema;
}

function assertReferenceAnnotations(value: PayloadSchema, root = false): void {
  for (const key of Object.keys(value)) {
    if (key === '$id' && !root) {
      throw new TypeError('bundleSchema: nested identifier scopes are unsupported.');
    }
    if (key !== '$ref' && !annotations.has(key)) {
      throw new TypeError(`bundleSchema: '${key}' cannot override a shared schema reference.`);
    }
  }
}

function schemaFragment(registry: SchemaRegistry, uri: string): PayloadSchema {
  const { $id: _id, $schema: _dialect, ...body } = lookupSchema(registry, uri);
  return body;
}

function collectInitialAliases(definitions: Record<string, SchemaValue>): Map<string, string> {
  const aliases = new Map<string, string>();
  for (const [name, schema] of Object.entries(definitions)) {
    if (isObject(schema) && typeof schema.$ref === 'string' && !schema.$ref.startsWith('#') && !aliases.has(schema.$ref)) {
      aliases.set(schema.$ref, name);
    }
  }
  return aliases;
}

function deriveDefinitionName(uri: string, prefix: string, definitions: Record<string, SchemaValue>): string {
  const parts = new URL(uri).pathname.split('/').filter(Boolean);
  const leaf = parts.at(-1) ?? '';
  let name = /^v\d+$/.test(leaf) ? parts.at(-2)! : leaf.replace(/\.json$/, '');
  if (prefix !== '' && name !== undefined) {
    name = prefix + name.replace(/(^|-)([a-zA-Z])/g, (_match, _separator, letter: string): string => letter.toUpperCase());
  }
  if (!/^[a-zA-Z][a-zA-Z0-9-]*$/.test(name) || Object.hasOwn(definitions, name)) {
    throw new TypeError(`bundleSchema: definition name collision for '${uri}'; declare an explicit local alias.`);
  }
  return name;
}

type BundleContext = {
  registry: SchemaRegistry;
  prefix: string;
  definitions: Record<string, SchemaValue>;
  aliases: Map<string, string>;
  expanded: Set<string>;
  expanding: Set<string>;
};

function ensureBundledDefinition(uri: string, ctx: BundleContext): string {
  lookupSchema(ctx.registry, uri);
  let name = ctx.aliases.get(uri);
  if (name === undefined) {
    name = deriveDefinitionName(uri, ctx.prefix, ctx.definitions);
    ctx.aliases.set(uri, name);
    ctx.definitions[name] = { $ref: uri };
  }
  if (ctx.expanding.has(uri)) {
    throw new TypeError(`bundleSchema: cyclic shared schema '${uri}'.`);
  }
  const pointer = `#/definitions/${name.replace(/~/g, '~0').replace(/\//g, '~1')}`;
  if (!ctx.expanded.has(uri)) {
    ctx.expanding.add(uri);
    ctx.definitions[name] = visitBundledSchema(schemaFragment(ctx.registry, uri), ctx, pointer);
    ctx.expanding.delete(uri);
    ctx.expanded.add(uri);
  }
  return pointer;
}

function rewriteSchemaRef(value: PayloadSchema, ctx: BundleContext, localBase?: string, isRoot = false): SchemaValue | undefined {
  if (typeof value.$ref !== 'string') {
    return undefined;
  }
  if (!value.$ref.startsWith('#')) {
    assertReferenceAnnotations(value, isRoot);
    return { ...value, $ref: ensureBundledDefinition(value.$ref, ctx) };
  }
  if (localBase === undefined) {
    return undefined;
  }
  if (value.$ref !== '#' && !value.$ref.startsWith('#/')) {
    throw new TypeError('bundleSchema: imported local references must be JSON Pointers.');
  }
  return { ...value, $ref: localBase + value.$ref.slice(1) };
}

function visitBundledSchema(value: SchemaValue, ctx: BundleContext, localBase?: string, isRoot = false): SchemaValue {
  if (Array.isArray(value)) {
    return value.map((child): SchemaValue => visitBundledSchema(child, ctx, localBase));
  }
  if (!isObject(value)) {
    return value;
  }
  if (!isRoot && typeof value.$id === 'string') {
    throw new TypeError('bundleSchema: nested identifier scopes are unsupported.');
  }
  const rewritten = rewriteSchemaRef(value, ctx, localBase, isRoot);
  if (rewritten !== undefined) {
    return rewritten;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, child]): [string, SchemaValue] => [
      key,
      literalValues.has(key) ? structuredClone(child) : visitBundledSchema(child, ctx, localBase),
    ]),
  );
}

/**
 * Bundle registered value schemas into one self-contained Draft-07 document.
 * Local pointers in imported fragments are rebound to their embedded location.
 * Registry import cycles and nested identifier scopes fail explicitly; no URI is fetched.
 */
export function bundleSchema(source: PayloadSchema, registry: SchemaRegistry, options: SchemaBundleOptions = {}): PayloadSchema {
  const prefix = options.definitionPrefix ?? '';
  if (!/^(?:[a-zA-Z][a-zA-Z0-9]*)?$/.test(prefix)) {
    throw new TypeError('bundleSchema: definitionPrefix must be an identifier.');
  }

  let root = source;
  let rootImport: string | undefined;
  if (typeof source.$ref === 'string' && !source.$ref.startsWith('#')) {
    assertReferenceAnnotations(source, true);
    const { $ref, ...metadata } = source;
    rootImport = $ref;
    root = { ...schemaFragment(registry, $ref), ...metadata };
  }
  const definitions: Record<string, SchemaValue> = { ...(isObject(root.definitions) ? root.definitions : {}) };
  const ctx: BundleContext = {
    registry,
    prefix,
    definitions,
    aliases   : collectInitialAliases(definitions),
    expanded  : new Set(),
    expanding : new Set(rootImport === undefined ? [] : [rootImport]),
  };

  for (const [name, value] of Object.entries(definitions)) {
    if (isObject(value) && typeof value.$ref === 'string' && !value.$ref.startsWith('#')) {
      assertReferenceAnnotations(value);
      ensureBundledDefinition(value.$ref, ctx);
      const { $ref: _ref, ...metadata } = value;
      definitions[name] = { ...(definitions[ctx.aliases.get(value.$ref)!] as PayloadSchema), ...metadata };
    } else {
      definitions[name] = visitBundledSchema(value, ctx);
    }
  }
  const { definitions: _definitions, ...body } = root;
  const result = visitBundledSchema(body, ctx, rootImport === undefined ? undefined : '#', true) as PayloadSchema;
  return Object.keys(definitions).length === 0 ? result : { ...result, definitions };
}
