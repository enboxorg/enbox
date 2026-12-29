/**
 * Shared browser bundle builder for all packages.
 *
 * Produces a single ESM bundle at dist/browser.mjs (or --outfile).
 * Invoke from a package directory:
 *   bun ../../build/browser-bundle.js [--entry src/browser.ts] [--outfile dist/browser.mjs] [--metafile]
 *
 * Options:
 *   --entry          Override the primary entry point (default: src/index.ts)
 *   --outfile        Override the output file path (default: dist/browser.mjs)
 *   --alias          Additional esbuild alias: --alias specifier:replacement (can be repeated)
 *   --external       Exact module specifier to leave external (can be repeated)
 *   --metafile       Write bundle-metadata.json with esbuild metafile output
 */
import fs from 'node:fs';
import esbuild from 'esbuild';
import { browserConfig } from './esbuild-browser-config.cjs';

const args = process.argv.slice(2);
const metafile = args.includes('--metafile');
let entryPoint = './src/index.ts';
let outfile = 'dist/browser.mjs';

function requireValue(flag, index) {
  const value = args[index + 1];
  if (!value || value.startsWith('--')) {
    throw new Error(`missing value for ${flag}`);
  }
  return value;
}

const aliases = {};
const externals = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--entry') {
    entryPoint = requireValue('--entry', i);
    i++;
  } else if (args[i] === '--outfile') {
    outfile = requireValue('--outfile', i);
    i++;
  } else if (args[i] === '--alias') {
    const value = requireValue('--alias', i);
    const separatorIndex = value.lastIndexOf(':');
    if (separatorIndex <= 0 || separatorIndex === value.length - 1) {
      throw new Error(`invalid --alias value "${value}"; expected specifier:replacement`);
    }
    const specifier = value.slice(0, separatorIndex);
    const replacement = value.slice(separatorIndex + 1);
    aliases[specifier] = replacement;
    i++;
  } else if (args[i] === '--external') {
    externals.push(requireValue('--external', i));
    i++;
  }
}

const config = browserConfig({ entryPoint, aliases, externals });

// Primary ESM bundle
const result = await esbuild.build({
  ...config,
  metafile,
  outfile,
});

if (metafile && result.metafile) {
  fs.writeFileSync('bundle-metadata.json', JSON.stringify(result.metafile, null, 4), 'utf8');
}
