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

function serveStaticFile(filePath, request) {
  const file = Bun.file(filePath);
  const rangeHeader = request.headers.get('range');
  if (!rangeHeader) {
    return new Response(file, {
      headers: { 'Accept-Ranges': 'bytes' },
    });
  }

  const size = file.size;
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match || (match[1] === '' && match[2] === '')) {
    return new Response(null, {
      status: 416,
      headers: { 'Content-Range': `bytes */${size}` },
    });
  }

  const startStr = match[1];
  const endStr = match[2];
  let start;
  let end;
  if (startStr === '') {
    const suffix = Number(endStr);
    start = Math.max(size - suffix, 0);
    end = size - 1;
  } else {
    start = Number(startStr);
    end = endStr === '' ? size - 1 : Math.min(Number(endStr), size - 1);
  }

  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) {
    return new Response(null, {
      status: 416,
      headers: { 'Content-Range': `bytes */${size}` },
    });
  }

  return new Response(file.slice(start, end + 1), {
    status: 206,
    headers: {
      'Accept-Ranges': 'bytes',
      'Content-Range': `bytes ${start}-${end}/${size}`,
      'Content-Length': String(end - start + 1),
      ...(file.type ? { 'Content-Type': file.type } : {}),
    },
  });
}

const server = Bun.serve({
  hostname : '127.0.0.1',
  port,
  fetch(request) {
    const url = new URL(request.url);
    const filePath = resolveStaticPath(url.pathname);
    if (filePath) {
      return serveStaticFile(filePath, request);
    }

    const notFoundPath = resolve(outDir, '404.html');
    if (existsSync(notFoundPath)) {
      return new Response(Bun.file(notFoundPath), { status: 404 });
    }
    return new Response('Not Found', { status: 404 });
  },
});

console.log(`Serving apps/docs/out at http://${server.hostname}:${server.port}`);
