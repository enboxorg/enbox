import { existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const outDir = resolve(dirname(fileURLToPath(import.meta.url)), '../out');
const portFlagIndex = process.argv.indexOf('--port');
const requestedPort = portFlagIndex !== -1 ? Number(process.argv[portFlagIndex + 1]) : 4173;
const port = Number.isInteger(requestedPort) && requestedPort > 0 && requestedPort <= 65535 ? requestedPort : 4173;

function resolveStaticPath(pathname) {
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    return undefined;
  }

  const trimmed = decodedPath.replace(/^\/+/, '');
  const candidates = trimmed === ''
    ? ['index.html']
    : [trimmed, `${trimmed}.html`, join(trimmed, 'index.html')];

  for (const candidate of candidates) {
    const fullPath = resolve(outDir, candidate);
    if (!fullPath.startsWith(`${outDir}/`) && fullPath !== outDir) {
      continue;
    }
    if (existsSync(fullPath) && statSync(fullPath).isFile()) {
      return fullPath;
    }
  }
  return undefined;
}

const server = Bun.serve({
  hostname : '127.0.0.1',
  port,
  fetch(request) {
    const url = new URL(request.url);
    const filePath = resolveStaticPath(url.pathname);
    if (filePath) {
      return new Response(Bun.file(filePath));
    }

    const notFoundPath = resolve(outDir, '404.html');
    if (existsSync(notFoundPath)) {
      return new Response(Bun.file(notFoundPath), { status: 404 });
    }
    return new Response('Not Found', { status: 404 });
  },
});

console.log(`Serving apps/docs/out at http://${server.hostname}:${server.port}`);
