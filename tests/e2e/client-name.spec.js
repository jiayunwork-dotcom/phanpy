// @ts-check
// E2E: two custom builds with different client names, served from two
// directories of the same origin. Each page must display its own build's
// name on launch and while switching routes, even when its install manifest
// returns 404 and every other static file remains readable.
//
// The two `dist/` trees are built on demand into tests/e2e/builds/ (skipped
// when already present), with fixed commit/build inputs so the only variable
// between them is PHANPY_CLIENT_NAME.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { expect, startStaticServer, test } from './static-server';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');
const buildsDir = path.join(import.meta.dirname, 'builds');

const FROZEN_ENV = {
  ...process.env,
  CI: '1',
  PHANPY_COMMIT_HASH: 'e2ebuild',
  PHANPY_COMMIT_TIME: '2026-01-01T00:00:00Z',
  PHANPY_BUILD_TIME: '2026-01-01T00:00:00Z',
  PHANPY_WEBSITE: 'https://example.test',
};

function buildDist(dir, envLocal) {
  if (fs.existsSync(path.join(dir, 'index.html'))) return;
  fs.mkdirSync(dir, { recursive: true });
  const envLocalPath = path.join(repoRoot, '.env.local');
  const previousEnvLocal = fs.existsSync(envLocalPath)
    ? fs.readFileSync(envLocalPath)
    : null;
  try {
    fs.writeFileSync(envLocalPath, envLocal);
    execFileSync('npm', ['run', 'build'], {
      cwd: repoRoot,
      env: FROZEN_ENV,
      stdio: 'ignore',
    });
    fs.cpSync(path.join(repoRoot, 'dist'), dir, { recursive: true });
  } finally {
    if (previousEnvLocal === null) fs.rmSync(envLocalPath, { force: true });
    else fs.writeFileSync(envLocalPath, previousEnvLocal);
  }
}

test.beforeAll(() => {
  buildDist(path.join(buildsDir, 'alpha'), 'PHANPY_CLIENT_NAME=Alpha App\n');
  buildDist(path.join(buildsDir, 'beta'), 'PHANPY_CLIENT_NAME=Beta App\n');
});

test.describe.configure({ mode: 'serial' });

test.describe('same-origin custom builds show their own client name', () => {
  /** @type {Awaited<ReturnType<typeof startStaticServer>>} */
  let server;

  test.beforeAll(async () => {
    server = await startStaticServer(
      {
        '/a': path.join(buildsDir, 'alpha'),
        '/b': path.join(buildsDir, 'beta'),
      },
      { blockManifest: true },
    );
  });

  test.afterAll(async () => {
    await server?.close();
  });

  test.beforeEach(async ({ page }) => {
    // The app ships a service worker; keep these runs SW-free so requests go
    // straight to the test server and the two directories never share caches.
    await page.route('**/sw.js', (route) => route.fulfill({ status: 404 }));
  });

  test('home and compose pages use their own name on launch', async ({
    page,
  }) => {
    const manifestFailures = [];
    page.on('response', (response) => {
      if (response.url().includes('manifest.webmanifest')) {
        manifestFailures.push([response.url(), response.status()]);
      }
    });

    // First build, home page
    await page.goto(`${server.origin}/a/`);
    await expect(page).toHaveTitle('Alpha App');
    await expect(
      page.locator('meta[name="phanpy-client-name"]'),
    ).toHaveAttribute('content', 'Alpha App');

    // First build, compose page (keeps its "Compose /" prefix)
    await page.goto(`${server.origin}/a/compose/`);
    await expect(page).toHaveTitle('Compose / Alpha App');

    // Second build in the other directory of the same origin
    await page.goto(`${server.origin}/b/`);
    await expect(page).toHaveTitle('Beta App');
    await expect(
      page.locator('meta[name="phanpy-client-name"]'),
    ).toHaveAttribute('content', 'Beta App');

    await page.goto(`${server.origin}/b/compose/`);
    await expect(page).toHaveTitle('Compose / Beta App');

    // Headless shells may not fetch the web manifest on their own; probe it
    // directly. It must 404 in both directories while the pages still work.
    const statuses = await page.evaluate(async (origin) => {
      const results = {};
      for (const prefix of ['/a', '/b']) {
        const response = await fetch(`${origin}${prefix}/manifest.webmanifest`);
        results[prefix] = response.status;
      }
      return results;
    }, server.origin);
    expect(statuses).toEqual({ '/a': 404, '/b': 404 });
    for (const [, status] of manifestFailures) {
      expect(status).toBe(404);
    }
  });

  test('name stays correct when switching hash routes after launch', async ({
    page,
  }) => {
    await page.goto(`${server.origin}/a/`);
    await expect(page).toHaveTitle('Alpha App');

    // Hash-route changes do not reload the document; the title hook must keep
    // rendering the build's own name with each page's existing prefix.
    await page.evaluate(() => {
      location.hash = '#/login';
    });
    await expect(page).toHaveTitle(/Log in \/ Alpha App/);

    await page.evaluate(() => {
      location.hash = '#/welcome';
    });
    await expect(page).toHaveTitle('Alpha App');

    // And the sibling build independently shows its own name
    await page.goto(`${server.origin}/b/`);
    await expect(page).toHaveTitle('Beta App');
    await page.evaluate(() => {
      location.hash = '#/login';
    });
    await expect(page).toHaveTitle(/Log in \/ Beta App/);
  });

  test('all other static assets remain readable despite the manifest 404', async ({
    page,
  }) => {
    const failed = [];
    page.on('response', (response) => {
      if (response.status() >= 400 && !response.url().includes('manifest')) {
        failed.push(`${response.status()} ${response.url()}`);
      }
    });
    await page.goto(`${server.origin}/a/`);
    await expect(
      page.locator('meta[name="phanpy-client-name"]'),
    ).toHaveAttribute('content', 'Alpha App');
    expect(failed).toEqual([]);
  });
});
