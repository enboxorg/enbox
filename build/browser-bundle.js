/**
 * Shared browser bundle builder for all packages.
 *
 * Produces a single ESM bundle at dist/browser.mjs.
 * Invoke from a package directory:
 *   bun ../../build/browser-bundle.js [--entry src/browser.ts] [--metafile]
 *
 * Options:
 *   --entry          Override the primary entry point (default: src/index.ts)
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

const aliases = {};
const externals = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--entry' && args[i + 1]) {
    entryPoint = args[i + 1];
    i++;
  } else if (args[i] === '--alias' && args[i + 1]) {
    const separatorIndex = args[i + 1].lastIndexOf(':');
    if (separatorIndex <= 0 || separatorIndex === args[i + 1].length - 1) {
      throw new Error(`invalid --alias value "${args[i + 1]}"; expected specifier:replacement`);
    }
    const specifier = args[i + 1].slice(0, separatorIndex);
    const replacement = args[i + 1].slice(separatorIndex + 1);
    aliases[specifier] = replacement;
    i++;
  } else if (args[i] === '--external' && args[i + 1]) {
    externals.push(args[i + 1]);
    i++;
  }
}

const config = browserConfig({ entryPoint, aliases, externals });

// Primary ESM bundle
const result = await esbuild.build({
  ...config,
  metafile,
  outfile : 'dist/browser.mjs',
});

if (metafile && result.metafile) {
  fs.writeFileSync('bundle-metadata.json', JSON.stringify(result.metafile, null, 4), 'utf8');
}
