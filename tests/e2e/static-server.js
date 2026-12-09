// @ts-check
// Minimal same-origin static file server for client-name E2E tests.
// Serves two build directories under one origin (e.g. /a/ and /b/) so the
// pages can be compared without cross-origin interference.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import { expect, test as base } from '@playwright/test';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

/**
 * @param {Record<string, string>} mounts map of URL prefix (e.g. '/a') to a
 *   directory on disk
 * @param {{ blockManifest?: boolean }} [options]
 */
export async function startStaticServer(mounts, options = {}) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const prefix = Object.keys(mounts)
      .sort((a, b) => b.length - a.length)
      .find((p) => url.pathname === p || url.pathname.startsWith(`${p}/`));

    if (!prefix) {
      res.statusCode = 404;
      res.end('not found');
      return;
    }

    // Simulate a missing install manifest while every other file stays
    // readable: the page must still display its own client name.
    if (
      options.blockManifest &&
      url.pathname.startsWith(`${prefix}/`) &&
      url.pathname.endsWith('/manifest.webmanifest')
    ) {
      res.statusCode = 404;
      res.end('manifest missing');
      return;
    }

    let rel = url.pathname.slice(prefix.length) || '/';
    let full = path.join(mounts[prefix], decodeURIComponent(rel));
    if (fs.existsSync(full) && fs.statSync(full).isDirectory()) {
      full = path.join(full, 'index.html');
    }
    if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.statusCode = 404;
      res.end('not found');
      return;
    }
    res.setHeader(
      'content-type',
      MIME_TYPES[path.extname(full)] ?? 'application/octet-stream',
    );
    fs.createReadStream(full).pipe(res);
  });

  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('static server failed to bind');
  }
  const origin = `http://127.0.0.1:${address.port}`;
  return {
    origin,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
      }),
  };
}

export const test = base;
export { expect };
