// Regression tests for the source map release flow:
// - dist/ stays deployable: no source maps shipped, no mapping references
// - diagnostic maps are collected from sourcemaps/ and paired with the
//   public script URLs for Rollbar (scripts/collect-rollbar-sourcemaps.js)
// - the collection step fails the whole batch when a map is missing,
//   unparseable, or left over from a previous version
// - npm run build:sizes reports public artifacts with per-script map sizes
//   (scripts/bundle-sizes-to-md.js)
//
// Run with: node --test  (from the repository root)
// (this file is ignored by playwright — see testIgnore in playwright.config.js)

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');
const collectScript = path.join(
  repoRoot,
  'scripts',
  'collect-rollbar-sourcemaps.js',
);
const sizesScript = path.join(repoRoot, 'scripts', 'bundle-sizes-to-md.js');

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'phanpy-sourcemaps-'));
}

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

const fakeMap = (name) =>
  JSON.stringify({
    version: 3,
    file: name,
    sources: [`../src/${name}.js`],
    sourcesContent: ['// source'],
    names: [],
    mappings: 'AAAA',
  });

// Builds a fixture dist/ + sourcemaps/ pair the same way the real build
// does: maps live outside dist, manifest records both hashes
function makeFixture({ mapped = {}, unmapped = {} } = {}) {
  const root = makeTempDir();
  const distDir = path.join(root, 'dist');
  const mapsDir = path.join(root, 'sourcemaps');
  const files = {};

  for (const [rel, content] of Object.entries(mapped)) {
    writeFile(distDir, rel, content);
    const mapRel = `${rel}.map`;
    const mapContent = fakeMap(path.basename(rel));
    writeFile(mapsDir, mapRel, mapContent);
    files[rel] = {
      map: mapRel,
      scriptSha256: sha256(Buffer.from(content)),
      mapSha256: sha256(Buffer.from(mapContent)),
    };
  }
  for (const [rel, content] of Object.entries(unmapped)) {
    writeFile(distDir, rel, content);
  }

  writeFile(
    mapsDir,
    'manifest.json',
    JSON.stringify({ version: 1, files }, null, 2),
  );
  return { root, distDir, mapsDir, files };
}

const defaultMapped = () => ({
  'assets/main-aaa11111.js': 'console.log("main");\n',
  'assets/compose-bbb22222.js': 'console.log("compose entry");\n',
  'assets/compose-ccc33333.js': 'console.log("compose chunk");\n',
  'sw.js': 'self.addEventListener("push",()=>{});\n',
});

const defaultUnmapped = () => ({
  'assets/locales/en-ddd44444.js': 'console.log("locale");\n',
  'assets/icons-eee55555.js': 'console.log("icons");\n',
  'assets/temml.min-fff66666.js': 'console.log("temml");\n',
  'assets/rolldown-runtime-ggg77777.js': 'console.log("runtime");\n',
});

function runCollect(root, env = {}) {
  const githubOutput = path.join(makeTempDir(), 'github-output.txt');
  const result = spawnSync('node', [collectScript], {
    cwd: root,
    env: {
      ...process.env,
      GITHUB_OUTPUT: githubOutput,
      ...env,
    },
    encoding: 'utf-8',
  });
  const output = fs.existsSync(githubOutput)
    ? fs.readFileSync(githubOutput, 'utf-8')
    : null;
  return { result, output };
}

function parseGithubOutput(output) {
  const parsed = {};
  for (const line of output.trim().split('\n')) {
    const idx = line.indexOf('=');
    parsed[line.slice(0, idx)] = line.slice(idx + 1);
  }
  return parsed;
}

test('collect: pairs every diagnostic map with its public script URL', () => {
  const { root } = makeFixture({
    mapped: defaultMapped(),
    unmapped: defaultUnmapped(),
  });
  const { result, output } = runCollect(root);
  if (result.status !== 0) console.error(result.stderr);
  assert.equal(result.status, 0, result.stderr);

  const { source_maps, minified_urls } = parseGithubOutput(output);
  const maps = source_maps.split(' ');
  const urls = minified_urls.split(' ');
  assert.equal(maps.length, 4);
  assert.equal(urls.length, maps.length);

  // Each compose-* chunk is paired with its own map
  const pairs = Object.fromEntries(urls.map((url, i) => [url, maps[i]]));
  assert.equal(
    pairs['https://dev.phanpy.social/assets/compose-bbb22222.js'],
    'sourcemaps/assets/compose-bbb22222.js.map',
  );
  assert.equal(
    pairs['https://dev.phanpy.social/assets/compose-ccc33333.js'],
    'sourcemaps/assets/compose-ccc33333.js.map',
  );
  // sw.js is locatable
  assert.equal(
    pairs['https://dev.phanpy.social/sw.js'],
    'sourcemaps/sw.js.map',
  );
  assert.equal(
    pairs['https://dev.phanpy.social/assets/main-aaa11111.js'],
    'sourcemaps/assets/main-aaa11111.js.map',
  );

  // Chunks that never had maps stay out of the upload list
  for (const value of [...maps, ...urls]) {
    assert.ok(!value.includes('locales/'), value);
    assert.ok(!value.includes('icons-'), value);
    assert.ok(!value.includes('temml.min-'), value);
    assert.ok(!value.includes('rolldown-runtime-'), value);
  }
});

test('collect: fails when a map is missing, naming the script', () => {
  const { root, mapsDir } = makeFixture({ mapped: defaultMapped() });
  fs.unlinkSync(path.join(mapsDir, 'sw.js.map'));
  const { result, output } = runCollect(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /dist\/sw\.js/);
  // Nothing is uploaded for the batch
  assert.equal(output, null);
});

test('collect: fails when a map is not valid JSON, naming the script', () => {
  const { root, mapsDir } = makeFixture({ mapped: defaultMapped() });
  writeFile(mapsDir, 'assets/compose-bbb22222.js.map', 'not json{{{');
  const { result, output } = runCollect(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /dist\/assets\/compose-bbb22222\.js/);
  assert.match(result.stderr, /not valid JSON/);
  assert.equal(output, null);
});

test('collect: fails when a map is from a previous version', () => {
  const { root, distDir, mapsDir } = makeFixture({
    mapped: defaultMapped(),
  });
  // "Previous version": script rebuilt with different content, map untouched
  writeFile(
    distDir,
    'sw.js',
    'self.addEventListener("push",()=>{ /* v2 */ });\n',
  );
  const { result, output } = runCollect(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /dist\/sw\.js/);
  assert.match(result.stderr, /previous version/);
  assert.equal(output, null);
});

test('collect: fails when a map file was replaced with an older one', () => {
  const { root, mapsDir } = makeFixture({ mapped: defaultMapped() });
  // Same-name map with different (valid) content than this build recorded
  writeFile(mapsDir, 'assets/main-aaa11111.js.map', fakeMap('older-main'));
  const { result, output } = runCollect(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /dist\/assets\/main-aaa11111\.js/);
  assert.equal(output, null);
});

test('collect: fails when the manifest describes another build', () => {
  const { root, mapsDir } = makeFixture({ mapped: defaultMapped() });
  writeFile(
    mapsDir,
    'manifest.json',
    JSON.stringify({
      version: 1,
      files: {
        'assets/main-old00000.js': {
          map: 'assets/main-old00000.js.map',
          scriptSha256: '0'.repeat(64),
          mapSha256: '0'.repeat(64),
        },
      },
    }),
  );
  const { result, output } = runCollect(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /main-old00000\.js/);
  assert.match(result.stderr, /dist\/assets\/main-aaa11111\.js/);
  assert.equal(output, null);
});

test('collect: fails when the manifest is missing or unparseable', () => {
  const missing = makeFixture({ mapped: defaultMapped() });
  fs.unlinkSync(path.join(missing.mapsDir, 'manifest.json'));
  assert.equal(runCollect(missing.root).result.status, 1);

  const broken = makeFixture({ mapped: defaultMapped() });
  writeFile(broken.mapsDir, 'manifest.json', '{nope');
  assert.equal(runCollect(broken.root).result.status, 1);
});

test('collect: fails when dist or sourcemaps directories are missing', () => {
  const root = makeTempDir();
  assert.equal(runCollect(root).result.status, 1);
  writeFile(root, 'dist/x.js', '');
  assert.equal(runCollect(root).result.status, 1);
});

function runSizes(root, stdin) {
  return spawnSync('node', [sizesScript], {
    cwd: root,
    input: stdin,
    encoding: 'utf-8',
  });
}

test('sizes: reports public artifacts with per-script map sizes', () => {
  const root = makeTempDir();
  // Diagnostic maps exist only for main and sw.js
  writeFile(root, 'sourcemaps/assets/main-aaa11111.js.map', fakeMap('main'));
  writeFile(root, 'sourcemaps/sw.js.map', fakeMap('sw'));

  const viteOutput = [
    'dist/index.html                                    2.62 kB │ gzip:   0.91 kB',
    'dist/assets/style-abc12345.css                   470.05 kB │ gzip:  74.38 kB',
    'dist/assets/main-aaa11111.js                     422.86 kB │ gzip: 128.42 kB │ map: 1,827.75 kB',
    'dist/assets/locales/en-bbb22222.js                49.16 kB │ gzip:  18.44 kB │ map:   134.30 kB',
    'dist/assets/icons-ccc33333.js                    111.51 kB │ gzip:  35.22 kB │ map:   158.54 kB',
    'dist/assets/rolldown-runtime-ddd44444.js           1.45 kB │ gzip:   0.78 kB',
    'dist/sw.mjs                                       25.57 kB │ gzip:   8.46 kB │ map:   202.46 kB',
  ].join('\n');

  const { stdout, status } = runSizes(root, viteOutput);
  assert.equal(status, 0);

  // Script with a diagnostic map lists its map size
  assert.match(
    stdout,
    /\| dist\/assets\/main-aaa11111\.js \| 422\.86 kB \| 128\.42 kB \| 1,827\.75 kB \|/,
  );
  // The service worker is reported as the shipped sw.js, not sw.mjs
  assert.match(
    stdout,
    /\| dist\/sw\.js \| 25\.57 kB \| 8\.46 kB \| 202\.46 kB \|/,
  );
  assert.ok(!stdout.includes('sw.mjs'));
  // Scripts without diagnostic maps leave the Map column blank
  assert.match(
    stdout,
    /\| dist\/assets\/locales\/en-bbb22222\.js \| 49\.16 kB \| 18\.44 kB \|  \|/,
  );
  assert.match(
    stdout,
    /\| dist\/assets\/icons-ccc33333\.js \| 111\.51 kB \| 35\.22 kB \|  \|/,
  );
  assert.match(
    stdout,
    /\| dist\/assets\/rolldown-runtime-ddd44444\.js \| 1\.45 kB \| 0\.78 kB \|  \|/,
  );
  assert.match(
    stdout,
    /\| dist\/assets\/style-abc12345\.css \| 470\.05 kB \| 74\.38 kB \|  \|/,
  );
});

// --- Integration tests against the real build artifacts ----------------

const realDist = path.join(repoRoot, 'dist');
const realMaps = path.join(repoRoot, 'sourcemaps');
const hasBuild =
  fs.existsSync(realDist) &&
  fs.existsSync(path.join(realMaps, 'manifest.json'));
const needsBuild = { skip: !hasBuild && 'run `npm run build` first' };

function listFiles(dir, filter) {
  const out = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && filter(full)) out.push(full);
    }
  };
  walk(dir);
  return out;
}

test(
  'build: dist ships no source maps or mapping references',
  needsBuild,
  () => {
    const maps = listFiles(realDist, (f) => f.endsWith('.map'));
    assert.deepEqual(maps, [], `dist must not contain source maps: ${maps}`);

    const referencing = listFiles(
      realDist,
      (f) =>
        /\.(js|mjs|css|html)$/.test(f) &&
        fs.readFileSync(f, 'utf-8').includes('sourceMappingURL'),
    );
    assert.deepEqual(
      referencing,
      [],
      `public files must not reference source maps: ${referencing}`,
    );
  },
);

test('build: diagnostic maps exist for the shipped scripts', needsBuild, () => {
  assert.ok(
    fs.existsSync(path.join(realMaps, 'sw.js.map')),
    'sw.js.map must be collected',
  );
  // The compose page ships two compose-* chunks, each with its own map
  const composeChunks = fs
    .readdirSync(path.join(realDist, 'assets'))
    .filter((f) => /^compose-.*\.js$/.test(f));
  assert.ok(
    composeChunks.length >= 2,
    `expected at least two compose-* chunks, got ${composeChunks}`,
  );
  for (const chunk of composeChunks) {
    assert.ok(
      fs.existsSync(path.join(realMaps, 'assets', `${chunk}.map`)),
      `missing map for ${chunk}`,
    );
  }
});

test(
  'build: collection validates the real build and pairs URLs',
  needsBuild,
  () => {
    const { result, output } = runCollect(repoRoot);
    if (result.status !== 0) console.error(result.stderr);
    assert.equal(result.status, 0, result.stderr);

    const { source_maps, minified_urls } = parseGithubOutput(output);
    const maps = source_maps.split(' ');
    const urls = minified_urls.split(' ');
    assert.equal(maps.length, urls.length);
    assert.ok(maps.length > 0);

    for (const [i, map] of maps.entries()) {
      // Every uploaded map exists and pairs with a shipped script URL
      assert.ok(fs.existsSync(path.join(repoRoot, map)), map);
      const url = urls[i];
      assert.ok(url.startsWith('https://dev.phanpy.social/'), url);
      const scriptRel = url.slice('https://dev.phanpy.social/'.length);
      assert.ok(
        fs.existsSync(path.join(realDist, scriptRel)),
        `URL points at a file that is not shipped: ${url}`,
      );
      // The map next to the URL is the one named after the script
      assert.equal(map, `sourcemaps/${scriptRel}.map`);
      // And it resolves this build's source positions
      const json = JSON.parse(
        fs.readFileSync(path.join(repoRoot, map), 'utf-8'),
      );
      assert.equal(json.version, 3);
      assert.ok(json.sources.length > 0);
    }

    // sw.js is locatable
    assert.ok(urls.includes('https://dev.phanpy.social/sw.js'));

    // Chunks that never had maps stay out of the list
    for (const value of [...maps, ...urls]) {
      assert.ok(!value.includes('locales/'), value);
      assert.ok(!value.includes('icons-'), value);
    }
  },
);
