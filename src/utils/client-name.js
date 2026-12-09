// Runtime access to the client (app) name.
//
// The name is intentionally NOT part of the JS bundles: it is injected into
// each HTML document as a `<meta name="phanpy-client-name">` tag, so that
// custom builds with different names ship byte-identical JavaScript while
// each page still displays its own name. Reading it from the document also
// keeps working when the PWA manifest fails to load (e.g. 404).
import { DEFAULT_CLIENT_NAME } from '../../scripts/client-name-constants.js';

let cachedClientName;

export default function getClientName() {
  if (cachedClientName !== undefined) return cachedClientName;
  if (typeof document !== 'undefined') {
    const meta = document.querySelector('meta[name="phanpy-client-name"]');
    if (meta && meta.content) {
      cachedClientName = meta.content;
      return cachedClientName;
    }
  }
  // Dev fallback: the HTML plugin sets this global via an inline script.
  // It is never defined for production builds, so no client name is baked
  // into a JS chunk.
  const devClientName = globalThis.__PHANPY_CLIENT_NAME__;
  cachedClientName =
    typeof devClientName === 'string' && devClientName
      ? devClientName
      : DEFAULT_CLIENT_NAME;
  return cachedClientName;
}
