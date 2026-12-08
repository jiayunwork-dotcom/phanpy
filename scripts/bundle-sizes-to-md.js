#!/usr/bin/env node

// Converts vite build output to markdown table
// Input: vite build output lines starting with "dist/"
// Output: markdown table with File, Size, Gzip, Map columns
//
// Source maps are diagnostic-only: the build moves them out of dist/ into
// sourcemaps/ (see extractSourcemapsPlugin in vite.config.js). The Map
// column is therefore only filled when the diagnostic map actually exists
// for a script; chunks without one (locales, icons) stay blank.

import { existsSync } from 'fs';
import { join } from 'path';
import { createInterface } from 'readline';

const sourcemapsDir = join(process.cwd(), 'sourcemaps');

const rl = createInterface({
  input: process.stdin,
  terminal: false,
});

const rows = [];

rl.on('line', (line) => {
  if (!line.startsWith('dist/')) return;

  // Parse line like: dist/assets/main-xxx.js   357.39 kB │ gzip: 111.67 kB │ map: 1,503.67 kB
  const parts = line.split('│').map((p) => p.trim());

  // First part: "dist/assets/file.js   357.39 kB"
  const firstPart = parts[0];
  const match = firstPart.match(/^(\S+)\s+(.+)$/);
  if (!match) return;

  let file = match[1];
  const size = match[2].trim();

  // Source map files themselves are not public artifacts
  if (file.endsWith('.map')) return;

  // The service worker is emitted as sw.mjs during the build and renamed
  // to sw.js afterwards; report the file that actually ships in dist/
  if (file === 'dist/sw.mjs') file = 'dist/sw.js';

  // Optional gzip and map
  let gzip = '';
  let map = '';

  for (let i = 1; i < parts.length; i++) {
    if (parts[i].startsWith('gzip:')) {
      gzip = parts[i].replace('gzip:', '').trim();
    } else if (parts[i].startsWith('map:')) {
      map = parts[i].replace('map:', '').trim();
    }
  }

  rows.push({ file, size, gzip, map });
});

rl.on('close', () => {
  // The build has finished by now (stdin closed), so sourcemaps/ reflects
  // this build. Only list the map size when the diagnostic map really
  // exists for a script; scripts without one (locales, icons) stay blank.
  for (const row of rows) {
    if (
      row.map &&
      !existsSync(join(sourcemapsDir, row.file.slice('dist/'.length) + '.map'))
    ) {
      row.map = '';
    }
  }

  console.log('## 📦 Bundle Size Report\n');
  console.log('| File | Size | Gzip | Map |');
  console.log('|------|------|------|-----|');
  for (const row of rows) {
    console.log(`| ${row.file} | ${row.size} | ${row.gzip} | ${row.map} |`);
  }
});
