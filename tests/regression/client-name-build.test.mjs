// Regression tests for custom builds driven by PHANPY_CLIENT_NAME.
//
// These tests run real `vite build` invocations inside throwaway copies of
// the repository and assert that:
// - a client name that references a process-only private variable never
//   leaks that variable (or its value) into dist/, sourcemaps or the HTML
// - changing only the resolved client name leaves every shipped JS/CSS file
//   name and byte untouched; only the HTML entries and manifest.webmanifest
//   may differ, and they must carry the build's own name
// - blank / over-long names fall back to `Phanpy`
//
// Slow by nature (each case builds the app), so skipped unless
// PHANPY_RUN_BUILD_TESTS is set. Run with:
//   PHANPY_RUN_BUILD_TESTS=1 node --test tests/regression/client-name-build.test.mjs
//
// This file is ignored by playwright — see testIgnore in playwright.config.js.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');
const enabled = !!process.env.PHANPY_RUN_BUILD_TESTS;
const skip = {
  skip: !enabled && 'set PHANPY_RUN_BUILD_TESTS=1 to run build tests',
};

// Fixed build inputs so only the client name can change the output
const FROZEN_ENV = {
  CI: '1',
  PHANPY_COMMIT_HASH: 'testbuild',
  PHANPY_COMMIT_TIME: '2026-01-01T00:00:00Z',
  PHANPY_BUILD_TIME: '2026-01-01T00:00:00Z',
  PHANPY_WEBSITE: 'https://example.test',
};

function makeRepoCopy() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'phanpy-build-'));
  for (const entry of [
    'index.html',
    'compose',
    'public',
    'rollbar.js',
    'scripts',
    'src',
    'vite.config.js',
    'package.json',
    'package-lock.json',
    'lingui.config.js',
    '.env',
    '.env.production',
    '.oxfmtrc.json',
  ]) {
    fs.cpSync(path.join(repoRoot, entry), path.join(root, entry), {
      recursive: true,
    });
  }
  // node_modules via symlink: no need to copy the whole dependency tree
  fs.symlinkSync(
    path.join(repoRoot, 'node_modules'),
    path.join(root, 'node_modules'),
  );
  return root;
}

function runBuild(root, { env = {}, envLocal = null } = {}) {
  if (envLocal !== null) {
    fs.writeFileSync(path.join(root, '.env.local'), envLocal);
  }
  const result = spawnSync('npm', ['run', 'build'], {
    cwd: root,
    env: { ...process.env, ...FROZEN_ENV, ...env },
    encoding: 'utf-8',
  });
  if (result.status !== 0) {
    throw new Error(
      `build failed (${result.status})\n${result.stdout}\n${result.stderr}`,
    );
  }
  return root;
}

function listFiles(dir, filter = () => true) {
  const out = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (filter(full)) out.push(full);
    }
  };
  walk(dir);
  return out;
}

function relativeHashes(root, subdir, filter) {
  const base = path.join(root, subdir);
  return Object.fromEntries(
    listFiles(base, filter).map((full) => [
      path.relative(base, full).split(path.sep).join('/'),
      fs.readFileSync(full),
    ]),
  );
}

const isCodeAsset = (full) => /\.(js|mjs|css)$/.test(full);

function readJson(root, rel) {
  return JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
}

test(
  'build: private variable referenced from .env.local never reaches dist',
  skip,
  () => {
    const root = makeRepoCopy();
    runBuild(root, {
      envLocal: 'PHANPY_CLIENT_NAME=${BUILD_SECRET_NAME}\n',
      env: { BUILD_SECRET_NAME: 'Super Secret Token 42' },
    });

    const dist = path.join(root, 'dist');
    const maps = path.join(root, 'sourcemaps');

    // The reference is not allow-listed, so the name falls back to default
    const manifest = readJson(dist, 'manifest.webmanifest');
    assert.equal(manifest.name, 'Phanpy');
    assert.equal(manifest.short_name, 'Phanpy');

    // Neither the variable name nor its value may appear in published files
    // or the diagnostic source maps
    for (const dir of [dist, maps]) {
      for (const file of listFiles(dir)) {
        const content = fs.readFileSync(file, 'utf8');
        assert.ok(
          !content.includes('BUILD_SECRET_NAME'),
          `secret variable name leaked into ${path.relative(root, file)}`,
        );
        assert.ok(
          !content.includes('Super Secret Token 42'),
          `secret value leaked into ${path.relative(root, file)}`,
        );
      }
    }
  },
);

test(
  'build: changing only the client name leaves all JS/CSS artifacts byte-identical',
  skip,
  () => {
    const first = makeRepoCopy();
    runBuild(first, { envLocal: 'PHANPY_CLIENT_NAME=First App\n' });

    const second = makeRepoCopy();
    runBuild(second, { envLocal: 'PHANPY_CLIENT_NAME=Second App\n' });

    const firstCode = relativeHashes(first, 'dist', isCodeAsset);
    const secondCode = relativeHashes(second, 'dist', isCodeAsset);

    // Same filenames...
    assert.deepEqual(
      Object.keys(firstCode).sort(),
      Object.keys(secondCode).sort(),
    );
    // ...and identical bytes for every one
    for (const [rel, bytes] of Object.entries(firstCode)) {
      assert.ok(Buffer.compare(bytes, secondCode[rel]) === 0, `${rel} changed`);
    }

    // Every other non-HTML/non-manifest asset is identical too (hashes etc.)
    const firstAll = relativeHashes(first, 'dist', (f) => !/\.(html)$/.test(f));
    const secondAll = relativeHashes(
      second,
      'dist',
      (f) => !/\.(html)$/.test(f),
    );
    for (const [rel, bytes] of Object.entries(firstAll)) {
      if (rel === 'manifest.webmanifest') continue;
      assert.ok(
        secondAll[rel] && Buffer.compare(bytes, secondAll[rel]) === 0,
        `unexpected change in ${rel}`,
      );
    }

    // Only HTML entries and the manifest carry the names
    const allowedDifferences = new Set([
      'index.html',
      'compose/index.html',
      'manifest.webmanifest',
    ]);
    const allFirst = new Set(Object.keys(firstAll));
    for (const rel of Object.keys(secondAll)) allFirst.add(rel);
    for (const rel of allFirst) {
      const changed =
        !firstAll[rel] ||
        !secondAll[rel] ||
        Buffer.compare(firstAll[rel], secondAll[rel]) !== 0;
      if (changed) {
        assert.ok(
          allowedDifferences.has(rel),
          `unexpected file changed: ${rel}`,
        );
      }
    }

    // Each build's name-bearing files use its own name
    const manifestA = readJson(first, 'dist/manifest.webmanifest');
    const manifestB = readJson(second, 'dist/manifest.webmanifest');
    assert.equal(manifestA.name, 'First App');
    assert.equal(manifestA.short_name, 'First App');
    assert.equal(manifestB.name, 'Second App');
    assert.equal(manifestB.short_name, 'Second App');

    const indexA = fs.readFileSync(path.join(first, 'dist/index.html'), 'utf8');
    const indexB = fs.readFileSync(
      path.join(second, 'dist/index.html'),
      'utf8',
    );
    assert.match(indexA, /<title>First App<\/title>/);
    assert.match(indexB, /<title>Second App<\/title>/);
    assert.match(indexA, /<meta name="phanpy-client-name" content="First App"/);
    assert.match(
      indexB,
      /<meta name="phanpy-client-name" content="Second App"/,
    );

    const composeA = fs.readFileSync(
      path.join(first, 'dist/compose/index.html'),
      'utf8',
    );
    assert.match(composeA, /<title>Compose \/ First App<\/title>/);
    const composeB = fs.readFileSync(
      path.join(second, 'dist/compose/index.html'),
      'utf8',
    );
    assert.match(composeB, /<title>Compose \/ Second App<\/title>/);
  },
);

test(
  'build: blank and over-long names in .env.local fall back to Phanpy',
  skip,
  () => {
    const blank = makeRepoCopy();
    runBuild(blank, { envLocal: 'PHANPY_CLIENT_NAME=   \n' });
    assert.equal(readJson(blank, 'dist/manifest.webmanifest').name, 'Phanpy');

    const tooLong = makeRepoCopy();
    runBuild(tooLong, {
      envLocal: `PHANPY_CLIENT_NAME=${'a'.repeat(129)}\n`,
    });
    assert.equal(readJson(tooLong, 'dist/manifest.webmanifest').name, 'Phanpy');

    const exactly128 = makeRepoCopy();
    const name = 'a'.repeat(128);
    runBuild(exactly128, { envLocal: `PHANPY_CLIENT_NAME=${name}\n` });
    assert.equal(readJson(exactly128, 'dist/manifest.webmanifest').name, name);
  },
);
