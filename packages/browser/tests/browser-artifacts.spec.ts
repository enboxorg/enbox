import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'bun:test';

type BrowserArtifact = 'agent' | 'api' | 'auth' | 'browser' | 'dwnSdkLevel';

const artifactPaths: Record<BrowserArtifact, string> = {
  agent       : '../../agent/dist/browser.mjs',
  api         : '../../api/dist/browser.mjs',
  auth        : '../../auth/dist/browser.mjs',
  browser     : '../dist/browser.mjs',
  dwnSdkLevel : '../../dwn-sdk-js/dist/browser-level.mjs',
};

async function readArtifact(artifact: BrowserArtifact): Promise<string> {
  return readFile(new URL(artifactPaths[artifact], import.meta.url), 'utf8');
}

function expectExternalImport(source: string, specifier: string): void {
  const escaped = specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  expect(source).toMatch(new RegExp(`(?:from\\s*["']${escaped}["']|import\\(\\s*["']${escaped}["']\\s*\\))`));
}

describe('browser bundle artifacts', () => {
  it('keeps first-party package roots external to preserve single class identities', async () => {
    const agent = await readArtifact('agent');
    const api = await readArtifact('api');
    const auth = await readArtifact('auth');
    const browser = await readArtifact('browser');
    const dwnSdkLevel = await readArtifact('dwnSdkLevel');

    expectExternalImport(agent, '@enbox/connect');
    expectExternalImport(agent, '@enbox/dwn-sdk-js');
    expectExternalImport(agent, '@enbox/dwn-sdk-js/stores/level');
    expectExternalImport(auth, '@enbox/connect');
    expectExternalImport(api, '@enbox/agent');
    expectExternalImport(api, '@enbox/auth');
    expect(api).not.toContain('@enbox/auth/auth-manager');
    expectExternalImport(browser, '@enbox/api');
    expectExternalImport(browser, '@enbox/auth/browser');
    expectExternalImport(browser, '@enbox/modules');

    expect(agent).not.toMatch(/this\.name\s*=\s*["']DwnError["']/);
    expect(agent).not.toMatch(/\bclass\s+MessageStoreLevel\b/);
    expect(agent).not.toContain('commitLatestState');
    expect(agent).not.toContain('MessageStoreLatestStateConflict');

    expect(dwnSdkLevel).toMatch(/export\s*\{[^}]*\bLevel\b[^}]*\}/);
    expect(dwnSdkLevel).not.toMatch(/this\.name\s*=\s*["']DwnError["']/);

    const dwnSdkLevelModule = await readFile(
      new URL('../../dwn-sdk-js/dist/esm/src/store/level-module.js', import.meta.url),
      'utf8',
    );
    expect(dwnSdkLevelModule).toMatch(/export\s*\{\s*Level\s*\}\s*from\s*["']level["']/);

    expect(api).not.toContain('class EnboxUserAgent');
    expect(api).not.toContain('createEnboxTestContext');
    expect(browser).not.toContain('class EnboxUserAgent');
  });

  it('does not leak Level or Node builtin imports from browser artifacts', async () => {
    for (const artifact of Object.keys(artifactPaths) as BrowserArtifact[]) {
      const source = await readArtifact(artifact);

      expect(source).not.toMatch(/from\s*["']level["']/);
      expect(source).not.toMatch(/from\s*["']events["']/);
      expect(source).not.toMatch(/require\(\s*["']events["']\s*\)/);
      expect(source).not.toContain('process.env');
    }
  });

  it('keeps Node-only password and LevelStorage imports out of the auth browser artifact', async () => {
    const auth = await readArtifact('auth');

    expectExternalImport(auth, '@enbox/agent');
    expectExternalImport(auth, '@enbox/connect');
    expect(auth).not.toContain('node:fs');
    expect(auth).not.toContain('node:child_process');
    expect(auth).not.toContain('fromEnv');
    expect(auth).not.toContain('LevelStorage');
    expect(auth).not.toContain('browser-level');
    expect(auth).not.toContain('abstract-level');
    expect(auth).toContain('fromCallback');
  });
});
