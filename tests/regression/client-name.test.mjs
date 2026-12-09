// Regression tests for custom-build client name resolution.
//
// Covers the rules in scripts/client-name-env.js:
// - PHANPY_CLIENT_NAME set in the process environment is used verbatim and
//   never expanded
// - otherwise .env.local overrides .env
// - file values may only reference PHANPY_DEFAULT_LANG / PHANPY_WEBSITE;
//   references to anything else (including process-only secrets) resolve as
//   missing, with optional literal :- defaults
// - empty/blank names and names over 128 UTF-8 bytes fall back to `Phanpy`
//
// Run with: node --test  (from the repository root)
// (this file is ignored by playwright — see testIgnore in playwright.config.js)

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { DEFAULT_CLIENT_NAME } from '../../scripts/client-name-constants.js';
import {
  escapeHtml,
  expandClientNameValue,
  parseDotenv,
  resolveClientName,
} from '../../scripts/client-name-env.js';

const WATCHED_KEYS = [
  'PHANPY_CLIENT_NAME',
  'PHANPY_DEFAULT_LANG',
  'PHANPY_WEBSITE',
  'SECRET_TOKEN',
];

function withEnv(env, fn) {
  const saved = {};
  for (const key of WATCHED_KEYS) {
    if (key in process.env) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  }
  Object.assign(process.env, env);
  try {
    return fn();
  } finally {
    for (const key of Object.keys(env)) delete process.env[key];
    Object.assign(process.env, saved);
  }
}

function makeRoot(files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'phanpy-client-name-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return root;
}

const resolve = (root, env = {}) =>
  withEnv(env, () => resolveClientName(root, 'production'));

test('parseDotenv handles quoted, export-prefixed and comment lines', () => {
  assert.deepEqual(
    parseDotenv(
      ['# comment', 'A=1', 'export B=two', 'C="three"', "D='four'", ''].join(
        '\n',
      ),
    ),
    { A: '1', B: 'two', C: 'three', D: 'four' },
  );
});

test('parseDotenv supports multi-line double-quoted values', () => {
  assert.deepEqual(parseDotenv('M="line one\nline two"\nN=x'), {
    M: 'line one\nline two',
    N: 'x',
  });
});

test('parseDotenv keeps quotes and ampersands inside values intact', () => {
  const parsed = parseDotenv('NAME=Q&A "Test" & Co\n');
  assert.equal(parsed.NAME, 'Q&A "Test" & Co');
});

test('.env.local overrides .env for the client name', () => {
  const root = makeRoot({
    '.env': 'PHANPY_CLIENT_NAME=Base\n',
    '.env.local': 'PHANPY_CLIENT_NAME=Local\n',
  });
  assert.equal(resolve(root).clientName, 'Local');
});

test('falls back to .env when .env.local does not set the name', () => {
  const root = makeRoot({
    '.env': 'PHANPY_CLIENT_NAME=Base\n',
    '.env.local': 'PHANPY_WEBSITE=https://x.test\n',
  });
  assert.equal(resolve(root).clientName, 'Base');
});

test('file values may reference PHANPY_DEFAULT_LANG and PHANPY_WEBSITE', () => {
  const root = makeRoot({
    '.env': 'PHANPY_DEFAULT_LANG=en\nPHANPY_WEBSITE=https://a.test\n',
    '.env.local':
      'PHANPY_CLIENT_NAME=App ${PHANPY_DEFAULT_LANG} $PHANPY_WEBSITE\n',
  });
  assert.equal(resolve(root).clientName, 'App en https://a.test');
});

test('process environment wins over env files for the public vars', () => {
  const root = makeRoot({
    '.env': 'PHANPY_DEFAULT_LANG=en\n',
    '.env.local': 'PHANPY_CLIENT_NAME=Lang ${PHANPY_DEFAULT_LANG}\n',
  });
  assert.equal(
    resolve(root, { PHANPY_DEFAULT_LANG: 'zh-CN' }).clientName,
    'Lang zh-CN',
  );
});

test('references to other variables resolve as missing, even when set in process', () => {
  const root = makeRoot({
    '.env.local': 'PHANPY_CLIENT_NAME=X-${SECRET_TOKEN}-Y\n',
  });
  // The secret is present in the build process but must not be expandable
  const result = resolve(root, { SECRET_TOKEN: 'super-secret' });
  assert.equal(result.clientName, 'X--Y');
});

test('references to unset public variables resolve as missing', () => {
  const root = makeRoot({
    '.env.local': 'PHANPY_CLIENT_NAME=X-${PHANPY_DEFAULT_LANG}-Y\n',
  });
  assert.equal(resolve(root).clientName, 'X--Y');
});

test('literal :- defaults are used only for missing references', () => {
  const rootWithDefault = makeRoot({
    '.env.local': 'PHANPY_CLIENT_NAME=A-${NOPE:-fallback}-B\n',
  });
  assert.equal(resolve(rootWithDefault).clientName, 'A-fallback-B');

  const rootWithSetVar = makeRoot({
    '.env': 'PHANPY_DEFAULT_LANG=en\n',
    '.env.local': 'PHANPY_CLIENT_NAME=A-${PHANPY_DEFAULT_LANG:-fb}-B\n',
  });
  assert.equal(resolve(rootWithSetVar).clientName, 'A-en-B');
});

test('nested-looking references inside defaults are not re-expanded', () => {
  assert.equal(
    expandClientNameValue('${NOPE:-a$SECRET_TOKEN}b', {
      SECRET_TOKEN: 'leak',
    }),
    'a$SECRET_TOKENb',
  );
});

test('process PHANPY_CLIENT_NAME is used literally without expansion', () => {
  const root = makeRoot({
    '.env.local': 'PHANPY_CLIENT_NAME=FromFile\n',
  });
  const result = resolve(root, {
    PHANPY_CLIENT_NAME: 'Literal $SECRET_TOKEN ${SECRET_TOKEN}',
    SECRET_TOKEN: 'leak',
  });
  assert.equal(result.clientName, 'Literal $SECRET_TOKEN ${SECRET_TOKEN}');
  assert.equal(result.source, 'process');
});

test('empty and blank names fall back to the default', () => {
  for (const value of ['', '   ', '\t']) {
    const root = makeRoot({ '.env.local': `PHANPY_CLIENT_NAME=${value}\n` });
    assert.equal(resolve(root).clientName, DEFAULT_CLIENT_NAME);
  }
  assert.equal(
    resolve(makeRoot({ '.env': 'PHANPY_DEFAULT_LANG=en\n' })).clientName,
    DEFAULT_CLIENT_NAME,
  );
});

test('blank process PHANPY_CLIENT_NAME also falls back to the default', () => {
  const root = makeRoot({ '.env.local': 'PHANPY_CLIENT_NAME=FromFile\n' });
  assert.equal(
    resolve(root, { PHANPY_CLIENT_NAME: '  ' }).clientName,
    DEFAULT_CLIENT_NAME,
  );
});

test('names over 128 UTF-8 bytes fall back to the default', () => {
  const root128 = makeRoot({
    '.env': `PHANPY_CLIENT_NAME=${'a'.repeat(128)}\n`,
  });
  assert.equal(resolve(root128).clientName, 'a'.repeat(128));

  const root129 = makeRoot({
    '.env': `PHANPY_CLIENT_NAME=${'a'.repeat(129)}\n`,
  });
  assert.equal(resolve(root129).clientName, DEFAULT_CLIENT_NAME);

  // 32 emoji = 128 bytes (valid), 33 emoji = 132 bytes (invalid)
  const rootEmojiOk = makeRoot({
    '.env': `PHANPY_CLIENT_NAME=${'😀'.repeat(32)}\n`,
  });
  assert.equal(resolve(rootEmojiOk).clientName, '😀'.repeat(32));

  const rootEmojiLong = makeRoot({
    '.env': `PHANPY_CLIENT_NAME=${'😀'.repeat(33)}\n`,
  });
  assert.equal(resolve(rootEmojiLong).clientName, DEFAULT_CLIENT_NAME);
});

test('an over-long process name falls back to the default too', () => {
  const root = makeRoot({ '.env': 'PHANPY_CLIENT_NAME=FromFile\n' });
  assert.equal(
    resolve(root, { PHANPY_CLIENT_NAME: 'a'.repeat(129) }).clientName,
    DEFAULT_CLIENT_NAME,
  );
});

test('escapeHtml round-trips quotes and ampersands as literal characters', () => {
  assert.equal(
    escapeHtml('Q&A "x" \'y\' <z>'),
    'Q&amp;A &quot;x&quot; &#39;y&#39; &lt;z&gt;',
  );
});

test('non-reference dollar signs are preserved', () => {
  assert.equal(expandClientNameValue('100$', {}), '100$');
  assert.equal(expandClientNameValue('a $ b', {}), 'a $ b');
});
