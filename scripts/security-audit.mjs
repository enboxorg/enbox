#!/usr/bin/env bun

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const severities = new Set(['low', 'moderate', 'high', 'critical']);
const dependencySections = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const manifestSections = ['overrides', 'resolutions', ...dependencySections];

const isPlainRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const packageNameFromKey = key => key.match(/(?:^|\/)(@[^/]+\/[^/]+|[^/]+)$/)?.[1] ?? key;
const packageNameFromSpec = spec => spec.replace(/(?<=.)@.*$/, '');

function collectNpmAliases(record, prefix, label, findings) {
  if (!isPlainRecord(record)) {
    return;
  }
  for (const [key, value] of Object.entries(record)) {
    const path = `${prefix}.${key}`;
    if (typeof value === 'string' && /^npm:/i.test(value)) {
      findings.push(`${path}: ${label} "${value}"`);
    } else if (isPlainRecord(value)) {
      collectNpmAliases(value, path, label, findings);
    }
  }
}

/**
 * Reject `npm:` dependency aliases/overrides and mismatched lockfile resolutions,
 * which cause `bun audit` to stop matching upstream package advisories.
 */
export function findAliasedDependencies({ manifests = [], lockfile }) {
  if (!isPlainRecord(lockfile)) {
    throw new Error('audit: expected a lockfile object');
  }

  const findings = [];

  for (const { path, manifest } of manifests) {
    if (!isPlainRecord(manifest)) {
      throw new Error(`audit: expected a manifest object for ${path}`);
    }
    for (const section of manifestSections) {
      const label = section === 'overrides' || section === 'resolutions' ? 'aliased override' : 'aliased dependency';
      collectNpmAliases(manifest[section], `${path} ${section}`, label, findings);
    }
  }

  collectNpmAliases(lockfile.overrides, 'bun.lock overrides', 'aliased override', findings);

  for (const [workspace, metadata] of Object.entries(isPlainRecord(lockfile.workspaces) ? lockfile.workspaces : {})) {
    if (!isPlainRecord(metadata)) {
      continue;
    }
    for (const section of dependencySections) {
      collectNpmAliases(metadata[section], `bun.lock workspaces["${workspace}"].${section}`, 'aliased dependency', findings);
    }
  }

  for (const [key, entry] of Object.entries(isPlainRecord(lockfile.packages) ? lockfile.packages : {})) {
    if (Array.isArray(entry) && typeof entry[0] === 'string' && packageNameFromSpec(entry[0]) !== packageNameFromKey(key)) {
      findings.push(`bun.lock packages["${key}"]: resolves to aliased package "${entry[0]}"`);
    }
  }

  return findings;
}

/** Load the root manifest, workspace manifests, and bun.lock to verify no aliased dependencies exist. */
export async function assessWorkspaceAliases(repoRoot = root) {
  const readJson = async relPath => JSON.parse(await readFile(join(repoRoot, relPath), 'utf8'));
  const rootManifest = await readJson('package.json');
  const workspaces = Array.isArray(rootManifest.workspaces) ? rootManifest.workspaces : [];
  const manifests = [
    { path: 'package.json', manifest: rootManifest },
    ...await Promise.all(workspaces.map(async ws => ({ path: `${ws}/package.json`, manifest: await readJson(`${ws}/package.json`) }))),
  ];
  const lockfile = Bun.JSONC.parse(await readFile(join(repoRoot, 'bun.lock'), 'utf8'));
  return findAliasedDependencies({ manifests, lockfile });
}

/** Reject incomplete registry responses and distinguish audit findings from CLI failures. */
export function parseAudit(stdout, stderr, exitCode) {
  const report = JSON.parse(stdout);
  if (!isPlainRecord(report)) {
    throw new Error('audit: expected a package advisory map');
  }
  for (const [name, advisories] of Object.entries(report)) {
    if (!name || !Array.isArray(advisories) || advisories.length === 0) {
      throw new Error('audit: invalid package advisory list');
    }
    for (const advisory of advisories) {
      if (!advisory || !/^https:\/\/github\.com\/advisories\/GHSA-[\da-z-]+$/.test(advisory.url)
        || !severities.has(advisory.severity) || typeof advisory.title !== 'string'
        || typeof advisory.vulnerable_versions !== 'string') {
        throw new Error(`audit: invalid advisory for ${name}`);
      }
    }
  }
  const expectedExit = Object.keys(report).length === 0 ? 0 : 1;
  if (exitCode !== expectedExit || /skipped|error:|failed/i.test(stderr)) {
    throw new Error(`audit: registry query failed or skipped packages (exit ${exitCode}): ${stderr}`);
  }
  return report;
}

/** Every advisory blocks CI, including development-only dependencies. */
export function assessAudit(report) {
  return Object.entries(report).flatMap(([name, advisories]) =>
    advisories.map(advisory => `${name}: ${advisory.severity} ${advisory.url}`));
}

async function queryAudit() {
  const child = Bun.spawn([process.execPath, 'audit', '--json'], {
    cwd    : root,
    stdout : 'pipe',
    stderr : 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  return parseAudit(stdout, stderr, exitCode);
}

if (import.meta.main) {
  const [aliasFailures, report] = await Promise.all([
    assessWorkspaceAliases(),
    queryAudit(),
  ]);
  const failures = [...aliasFailures, ...assessAudit(report)];
  if (failures.length > 0) {
    console.error(failures.join('\n'));
    process.exitCode = 1;
  } else {
    console.log('Security audit passed; no advisories or aliased dependency overrides found.');
  }
}
