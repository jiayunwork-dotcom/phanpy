// Resolution of `PHANPY_CLIENT_NAME` for custom builds.
//
// Why this exists:
// - A build may run with secrets (e.g. API keys) in the process environment.
//   Vite's default env expansion would happily expand any `$SECRET` reference
//   in `.env.local` and bake the secret into the published files. Client-name
//   references may therefore only point at a small allow-list of *public*
//   variables (`PHANPY_DEFAULT_LANG`, `PHANPY_WEBSITE`); anything else is
//   treated as missing.
// - The resolved name must stay out of the JS bundles so that changing the
//   name never changes hashed chunk names or contents. It is only written to
//   the HTML entries and the PWA manifest, and read back at runtime from the
//   HTML document (see src/utils/client-name.js).
//
// Precedence (mirrors the documented behavior):
// 1. `PHANPY_CLIENT_NAME` set directly in the process environment — used
//    verbatim, no expansion at all.
// 2. Otherwise the value from the env files (`.env.local` overrides `.env`),
//    with allow-listed variable references expanded.
// 3. An empty/blank name, or one longer than 128 UTF-8 bytes, falls back to
//    the literal default `Phanpy`.

import fs from 'node:fs';
import path from 'node:path';

import {
  DEFAULT_CLIENT_NAME,
  MAX_CLIENT_NAME_BYTES,
} from './client-name-constants.js';

// Only these public build variables may be referenced from the client name.
// Every other reference (including variables that happen to exist in the
// process environment, such as secrets) resolves as if it were unset.
const EXPANDABLE_VARS = ['PHANPY_DEFAULT_LANG', 'PHANPY_WEBSITE'];

// Matches shell-style references: $VAR, ${VAR} and ${VAR:-default}.
const REFERENCE_REGEX =
  /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-((?:\\}|[^}])*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;

// Minimal dotenv-compatible parser (Vite does not expose its internal one).
// Supports `KEY=value`, quoted values (single/double/backtick, including
// multi-line double-quoted values), `export ` prefixes and `#` comments.
export function parseDotenv(content) {
  const out = {};
  if (!content) return out;
  const lines = String(content).split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) continue;

    const match = line.match(
      /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*=\s*([\s\S]*)$/,
    );
    if (!match) continue;
    const [, key, rawStart] = match;
    const quote = rawStart[0];

    if (quote === '"' || quote === "'" || quote === '`') {
      // Buffer until the (possibly escaped) closing quote
      let raw = rawStart;
      while (!isQuotedClosed(raw, quote) && i + 1 < lines.length) {
        raw += `\n${lines[++i]}`;
      }
      out[key] = unquote(raw, quote);
    } else {
      // Unquoted: drop inline comments and surrounding whitespace
      out[key] = rawStart.replace(/\s+#.*$/, '').trim();
    }
  }
  return out;
}

function isQuotedClosed(raw, quote) {
  // Walk past the opening quote and look for the first unescaped closing one
  for (let i = 1; i < raw.length; i++) {
    if (raw[i] === '\\' && quote !== "'") {
      i++;
      continue;
    }
    if (raw[i] === quote) return true;
  }
  return false;
}

function unquote(raw, quote) {
  const inner = raw.slice(1, raw.lastIndexOf(quote));
  if (quote === "'") {
    // Single quotes are fully literal, apart from the escaped quote itself
    return inner.replace(/\\'/g, "'");
  }
  return inner.replace(/\\(n|r|t|\\|")/g, (_, char) => {
    switch (char) {
      case 'n':
        return '\n';
      case 'r':
        return '\r';
      case 't':
        return '\t';
      default:
        return char;
    }
  });
}

function loadEnvFile(root, relPath) {
  const full = path.join(root, relPath);
  if (!fs.existsSync(full)) return {};
  try {
    return parseDotenv(fs.readFileSync(full, 'utf8'));
  } catch {
    // A malformed env file must not take the whole build down
    return {};
  }
}

// Same file order and first-wins semantics as Vite's loadEnv(mode):
// .env.${mode}.local, .env.local, .env.${mode}, .env
function loadEnvFiles(root, mode) {
  const merged = {};
  for (const relPath of [
    `.env.${mode}.local`,
    '.env.local',
    `.env.${mode}`,
    '.env',
  ]) {
    const parsed = loadEnvFile(root, relPath);
    for (const [key, value] of Object.entries(parsed)) {
      if (merged[key] === undefined) merged[key] = value;
    }
  }
  return merged;
}

// Public values visible to reference expansion. Process environment wins over
// file values, mirroring how the build itself reads these variables. Only the
// allow-listed names are ever exposed here.
function getPublicVariables(fileEnv) {
  const vars = {};
  for (const key of EXPANDABLE_VARS) {
    const value = process.env[key] ?? fileEnv[key];
    if (value !== undefined) vars[key] = value;
  }
  return vars;
}

function unescapeDefault(value) {
  if (value === undefined) return undefined;
  return value.replace(/\\(.)/g, '$1');
}

// Expands allow-listed references in a raw env value. Unknown/unset
// references use their literal `:-` default when present, otherwise an empty
// string. Defaults and substituted values are inserted verbatim (no
// recursive expansion) so a value can contain `$` characters safely.
export function expandClientNameValue(rawValue, publicVars) {
  if (rawValue === undefined || rawValue === null) return '';
  return String(rawValue).replace(
    REFERENCE_REGEX,
    (match, braceName, def, bareName) => {
      const name = braceName ?? bareName;
      if (!Object.hasOwn(publicVars, name)) {
        return braceName !== undefined ? (unescapeDefault(def) ?? '') : '';
      }
      return publicVars[name];
    },
  );
}

function isValidClientName(name) {
  if (typeof name !== 'string') return false;
  if (!name.trim()) return false;
  if (Buffer.byteLength(name, 'utf8') > MAX_CLIENT_NAME_BYTES) return false;
  return true;
}

// Resolves the client name for a build rooted at `root`.
// Returns `{ clientName, source }` where `source` is one of
// `'process'`, `'file'` or `'default'` (mainly useful for tests/logging).
export function resolveClientName(root = process.cwd(), mode = 'production') {
  // 1. Process environment always wins and is used literally.
  const processValue = process.env.PHANPY_CLIENT_NAME;
  if (processValue !== undefined) {
    return {
      clientName: isValidClientName(processValue)
        ? processValue
        : DEFAULT_CLIENT_NAME,
      source: 'process',
    };
  }

  // 2. Env files, with `.env.local` overriding `.env`.
  const fileEnv = loadEnvFiles(root, mode);
  const publicVars = getPublicVariables(fileEnv);
  const expanded = expandClientNameValue(
    fileEnv.PHANPY_CLIENT_NAME,
    publicVars,
  );

  if (isValidClientName(expanded)) {
    return { clientName: expanded, source: 'file' };
  }

  // 3. Fallback for unset, empty/blank or too-long names.
  return { clientName: DEFAULT_CLIENT_NAME, source: 'default' };
}

// Escapes a string for safe inclusion in an HTML text/attribute context.
// Quotes and ampersands must round-trip as their original characters once
// the HTML is parsed, so only markup-significant characters are escaped.
export function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
