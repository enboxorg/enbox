#!/usr/bin/env bun

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const severities = new Set(['low', 'moderate', 'high', 'critical']);
const dependencySections = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const overrideSections = ['overrides', 'resolutions'];

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function collectNpmAliases(record, prefix, label, findings) {
  if (!isPlainRecord(record)) {
    return;
  }
  for (const [key, value] of Object.entries(record)) {
    const path = `${prefix}.${key}`;
    if (typeof value === 'string') {
      if (/^npm:/i.test(value)) {
        findings.push(`${path}: ${label} "${value}"`);
      }
    } else if (isPlainRecord(value)) {
      collectNpmAliases(value, path, label, findings);
    }
  }
}

function expectedPackageNameFromKey(key) {
  const segments = key.split('/');
  if (segments.length >= 2 && segments[segments.length - 2].startsWith('@')) {
    return `${segments[segments.length - 2]}/${segments[segments.length - 1]}`;
  }
  return segments[segments.length - 1];
}

function resolvedPackageNameFromSpec(spec) {
  const separator = spec.indexOf('@', 1);
  return separator > 0 ? spec.slice(0, separator) : spec;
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
    for (const section of overrideSections) {
      collectNpmAliases(manifest[section], `${path} ${section}`, 'aliased override', findings);
    }
    for (const section of dependencySections) {
      collectNpmAliases(manifest[section], `${path} ${section}`, 'aliased dependency', findings);
    }
  }

  collectNpmAliases(lockfile.overrides, 'bun.lock overrides', 'aliased override', findings);

  if (isPlainRecord(lockfile.workspaces)) {
    for (const [workspace, metadata] of Object.entries(lockfile.workspaces)) {
      if (!isPlainRecord(metadata)) {
        continue;
      }
      for (const section of dependencySections) {
        collectNpmAliases(
          metadata[section],
          `bun.lock workspaces["${workspace}"].${section}`,
          'aliased dependency',
          findings,
        );
      }
    }
  }

  if (isPlainRecord(lockfile.packages)) {
    for (const [key, entry] of Object.entries(lockfile.packages)) {
      if (!Array.isArray(entry) || typeof entry[0] !== 'string') {
        continue;
      }
      const resolved = entry[0];
      if (resolvedPackageNameFromSpec(resolved) !== expectedPackageNameFromKey(key)) {
        findings.push(`bun.lock packages["${key}"]: resolves to aliased package "${resolved}"`);
      }
    }
  }

  return findings;
}

/** Load the root manifest, workspace manifests, and bun.lock to verify no aliased dependencies exist. */
export async function assessWorkspaceAliases(repoRoot = root) {
  const rootManifest = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8'));
  const workspaces = Array.isArray(rootManifest.workspaces) ? rootManifest.workspaces : [];

  const manifests = [
    { path: 'package.json', manifest: rootManifest },
    ...await Promise.all(workspaces.map(async (workspace) => {
      const manifestPath = `${workspace}/package.json`;
      const manifest = JSON.parse(await readFile(join(repoRoot, manifestPath), 'utf8'));
      return { path: manifestPath, manifest };
    })),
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
