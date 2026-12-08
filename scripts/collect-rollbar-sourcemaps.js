#!/usr/bin/env node

// Collects the diagnostic source maps of this build for the Rollbar deploy
// step, and pairs every map with the public script URL it belongs to.
//
// The build keeps source maps out of the deployable dist/ directory and
// moves them to sourcemaps/ instead (see extractSourcemapsPlugin in
// vite.config.js), recording sourcemaps/manifest.json so this script can
// prove that every uploaded map belongs to the exact scripts being shipped.
//
// Behavior:
// - Every public script that should carry a diagnostic map (all JS chunks
//   and sw.js, except the locales/* and icons-* chunks that never had maps)
//   must have its map present, parse as a v3 source map, and match the
//   hashes recorded by this build.
// - Any missing map, unparseable map, or map left over from a previous
//   version fails the whole batch: the offending script path is reported
//   and nothing is emitted for upload.
// - On success, `source_maps` and `minified_urls` are written to
//   $GITHUB_OUTPUT (space-separated, index-aligned), or printed to stdout
//   when not running inside GitHub Actions.
//
// Configuration via environment variables:
// - ROLLBAR_DIST_DIR       (default: ./dist)
// - ROLLBAR_SOURCEMAPS_DIR (default: ./sourcemaps)
// - ROLLBAR_HOST_BASE      (default: https://dev.phanpy.social)

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const distDir = path.resolve(root, process.env.ROLLBAR_DIST_DIR || 'dist');
const mapsDir = path.resolve(
  root,
  process.env.ROLLBAR_SOURCEMAPS_DIR || 'sourcemaps',
);
const hostBase = (
  process.env.ROLLBAR_HOST_BASE || 'https://dev.phanpy.social'
).replace(/\/+$/, '');

// Scripts that never carry a diagnostic source map:
// - locales/* and icons-* chunks: maps removed by the build on purpose
//   (see remove-chunk-sourcemaps in vite.config.js)
// - temml.min-*: a pre-built static asset, not a bundled chunk
// - rolldown-runtime-*: the bundler runtime chunk, emitted without a map
// Everything else (page chunks, lazy chunks, sw.js) must have its map
// recorded in the manifest of this build.
function expectsSourcemap(rel) {
  return !(
    rel.includes('locales/') ||
    rel.includes('assets/icons-') ||
    /(^|\/)assets\/temml\.min-[^/]*\.js$/.test(rel) ||
    /(^|\/)assets\/rolldown-runtime-[^/]*\.js$/.test(rel)
  );
}

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

function fail(errors) {
  console.error('✗ Refusing to upload source maps to Rollbar:');
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}

function listScripts(dir) {
  const scripts = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.js')) {
        scripts.push(path.relative(dir, full).split(path.sep).join('/'));
      }
    }
  };
  walk(dir);
  return scripts.sort();
}

const errors = [];

if (!fs.existsSync(distDir)) {
  fail([`dist directory not found: ${distDir} — run \`npm run build\` first`]);
}
if (!fs.existsSync(mapsDir)) {
  fail([
    `sourcemaps directory not found: ${mapsDir} — run \`npm run build\` first`,
  ]);
}

const manifestPath = path.join(mapsDir, 'manifest.json');
if (!fs.existsSync(manifestPath)) {
  fail([
    `source maps manifest not found: ${manifestPath} — this build did not record its source maps, run \`npm run build\` again`,
  ]);
}
let manifest;
try {
  manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
} catch {
  fail([`source maps manifest is not valid JSON: ${manifestPath}`]);
}
const manifestFiles = manifest?.files;
if (!manifestFiles || typeof manifestFiles !== 'object') {
  fail([`source maps manifest has no "files" entries: ${manifestPath}`]);
}

const scripts = listScripts(distDir);
const scriptSet = new Set(scripts);
const pairs = [];

for (const rel of scripts) {
  if (!expectsSourcemap(rel)) continue;

  const mapRel = `${rel}.map`;
  const mapPath = path.join(mapsDir, mapRel);
  const entry = manifestFiles[rel];

  if (!entry) {
    errors.push(
      `dist/${rel}: no source map recorded for this script in sourcemaps/manifest.json`,
    );
    continue;
  }
  if (entry.map !== mapRel) {
    errors.push(
      `dist/${rel}: manifest records ${entry.map} instead of sourcemaps/${mapRel}`,
    );
    continue;
  }
  if (!fs.existsSync(mapPath)) {
    errors.push(`dist/${rel}: missing source map sourcemaps/${mapRel}`);
    continue;
  }

  const mapBuffer = fs.readFileSync(mapPath);
  let mapJson;
  try {
    mapJson = JSON.parse(mapBuffer.toString('utf-8'));
  } catch {
    errors.push(
      `dist/${rel}: source map sourcemaps/${mapRel} is not valid JSON`,
    );
    continue;
  }
  if (
    mapJson?.version !== 3 ||
    typeof mapJson?.mappings !== 'string' ||
    !Array.isArray(mapJson?.sources)
  ) {
    errors.push(
      `dist/${rel}: source map sourcemaps/${mapRel} is not a valid v3 source map`,
    );
    continue;
  }

  // The map must belong to this exact build of the public script — a map
  // left over from a previous version must fail the batch
  const scriptHash = sha256(fs.readFileSync(path.join(distDir, rel)));
  if (scriptHash !== entry.scriptSha256) {
    errors.push(
      `dist/${rel}: script does not match the build that produced sourcemaps/${mapRel} (stale map from a previous version?)`,
    );
    continue;
  }
  if (sha256(mapBuffer) !== entry.mapSha256) {
    errors.push(
      `dist/${rel}: source map sourcemaps/${mapRel} does not match this build (stale map from a previous version?)`,
    );
    continue;
  }

  pairs.push({ script: rel, map: mapRel });
}

// The manifest must not describe scripts that this build did not ship
for (const rel of Object.keys(manifestFiles)) {
  if (!scriptSet.has(rel)) {
    errors.push(
      `sourcemaps/manifest.json lists ${rel}, which is not part of this build's dist (leftover from a previous version?)`,
    );
  }
}

if (errors.length) fail(errors);

const mapsDirRel = path.relative(root, mapsDir).split(path.sep).join('/');
const sourceMaps = pairs.map((pair) => `${mapsDirRel}/${pair.map}`).join(' ');
const minifiedUrls = pairs
  .map((pair) => `${hostBase}/${pair.script}`)
  .join(' ');

if (process.env.GITHUB_OUTPUT) {
  fs.appendFileSync(
    process.env.GITHUB_OUTPUT,
    `source_maps=${sourceMaps}\nminified_urls=${minifiedUrls}\n`,
  );
} else {
  console.log(`source_maps=${sourceMaps}`);
  console.log(`minified_urls=${minifiedUrls}`);
}
console.error(
  `✓ ${pairs.length} source map(s) validated and paired with their public scripts`,
);
