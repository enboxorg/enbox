import { describe, expect, it } from 'bun:test';

import { assessAudit, assessWorkspaceAliases, findAliasedDependencies, parseAudit } from './security-audit.mjs';

const advisory = {
  url                 : 'https://github.com/advisories/GHSA-vfj7-8cjw-p6xm',
  title               : 'stack exhaustion',
  severity            : 'high',
  vulnerable_versions : '<=3.0.3',
};
const report = { braces: [advisory] };

describe('security audit gate', () => {
  it('accepts a clean registry response and valid advisory exit code', () => {
    expect(parseAudit('{}', '', 0)).toEqual({});
    expect(parseAudit(JSON.stringify(report), '', 1)).toEqual(report);
  });

  it('fails closed on command errors, malformed responses, and skipped registries', () => {
    for (const [stdout, stderr, code] of [
      ['{}', '', 1], ['{}', 'error: network unavailable', 0], ['{}', 'Skipped private packages', 0],
      ['<html>proxy error</html>', '', 1], ['[]', '', 0], ['null', '', 0],
      ['{"error":"registry unavailable"}', '', 1], ['{"braces":[]}', '', 1],
      [JSON.stringify(report), '', 0], [JSON.stringify({ braces: [{ ...advisory, severity: 'unknown' }] }), '', 1],
    ]) {
      expect(() => parseAudit(stdout, stderr, code)).toThrow();
    }
  });

  it('blocks every advisory regardless of severity or dependency scope', () => {
    const severities = ['low', 'moderate', 'high', 'critical'];
    const findings = assessAudit({
      braces       : severities.map(severity => ({ ...advisory, severity })),
      'sprintf-js' : [{ ...advisory, url: 'https://github.com/advisories/GHSA-hp3w-g68c-fv3c' }],
    });
    expect(findings).toHaveLength(5);
    for (const severity of severities) {
      expect(findings.some(finding => finding.includes(`braces: ${severity} `))).toBe(true);
    }
    expect(findings.some(finding => finding.includes('sprintf-js: high '))).toBe(true);
  });

  it('passes only when the complete audit is empty', () => {
    expect(assessAudit({})).toEqual([]);
    expect(assessAudit(report)).toHaveLength(1);
  });
});

describe('aliased dependency override detection', () => {
  it('rejects npm: aliases in package manifests and nested overrides', () => {
    const findings = findAliasedDependencies({
      manifests: [
        {
          path     : 'package.json',
          manifest : {
            overrides: {
              picomatch : 'npm:@ryotsu/picomatch@4.0.7-a',
              nested    : { braces: 'npm:@fork/braces@3.0.3' },
            },
            resolutions: {
              minimatch: 'npm:@fork/minimatch@11.0.0',
            },
          },
        },
        {
          path     : 'packages/example/package.json',
          manifest : {
            dependencies    : { foo: 'npm:@fork/foo@1.0.0' },
            devDependencies : { bar: 'npm:@fork/bar@2.0.0' },
          },
        },
      ],
      lockfile: { workspaces: {}, packages: {} },
    });

    expect(findings).toEqual([
      'package.json overrides.picomatch: aliased override "npm:@ryotsu/picomatch@4.0.7-a"',
      'package.json overrides.nested.braces: aliased override "npm:@fork/braces@3.0.3"',
      'package.json resolutions.minimatch: aliased override "npm:@fork/minimatch@11.0.0"',
      'packages/example/package.json dependencies.foo: aliased dependency "npm:@fork/foo@1.0.0"',
      'packages/example/package.json devDependencies.bar: aliased dependency "npm:@fork/bar@2.0.0"',
    ]);
  });

  it('rejects npm: aliases and mismatched package resolutions in bun.lock', () => {
    const findings = findAliasedDependencies({
      manifests : [],
      lockfile  : {
        overrides  : { picomatch: 'npm:@ryotsu/picomatch@4.0.7-a' },
        workspaces : {
          'packages/app': { dependencies: { helper: 'npm:@fork/helper@1.0.0' } },
        },
        packages: {
          picomatch                       : ['@ryotsu/picomatch@4.0.7-a', '', {}, 'sha512-abc'],
          'parent/child'                  : ['@fork/child@1.0.0', '', {}, 'sha512-def'],
          'parent/@scope/pkg'             : ['@other/pkg@2.0.0', '', {}, 'sha512-ghi'],
          '@enbox/agent'                  : ['@enbox/agent@workspace:packages/agent', '', {}],
          '@typescript-eslint/estree'     : [
            '@typescript-eslint/estree@8.76.0',
            '',
            { peerDependencies: { '@typescript/native': 'npm:typescript@>=7.1.0-beta' } },
            'sha512-jkl',
          ],
        },
      },
    });

    expect(findings).toEqual([
      'bun.lock overrides.picomatch: aliased override "npm:@ryotsu/picomatch@4.0.7-a"',
      'bun.lock workspaces["packages/app"].dependencies.helper: aliased dependency "npm:@fork/helper@1.0.0"',
      'bun.lock packages["picomatch"]: resolves to aliased package "@ryotsu/picomatch@4.0.7-a"',
      'bun.lock packages["parent/child"]: resolves to aliased package "@fork/child@1.0.0"',
      'bun.lock packages["parent/@scope/pkg"]: resolves to aliased package "@other/pkg@2.0.0"',
    ]);
  });

  it('passes cleanly on the current workspace manifests and bun.lock', async () => {
    expect(await assessWorkspaceAliases()).toEqual([]);
  });
});
