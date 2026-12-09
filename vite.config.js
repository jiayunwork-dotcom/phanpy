import { execSync } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs';
import { dirname, join, relative, resolve, sep } from 'path';

import { lingui } from '@lingui/vite-plugin';
import preact from '@preact/preset-vite';
import Sonda from 'sonda/vite';
import { uid } from 'uid/single';
import { createLogger, defineConfig, loadEnv } from 'vite';
import generateFile from 'vite-plugin-generate-file';
import htmlPlugin from 'vite-plugin-html-config';
import { VitePWA } from 'vite-plugin-pwa';
import removeConsole from 'vite-plugin-remove-console';
import { run } from 'vite-plugin-run';

import { escapeHtml, resolveClientName } from './scripts/client-name-env.js';
import { ALL_LOCALES } from './src/locales.js';

const allowedEnvPrefixes = ['VITE_', 'PHANPY_'];
const { NODE_ENV } = process.env;
const {
  PHANPY_WEBSITE: WEBSITE,
  PHANPY_APP_ERROR_LOGGING: ERROR_LOGGING,
  PHANPY_REFERRER_POLICY: REFERRER_POLICY,
  PHANPY_DISALLOW_ROBOTS: DISALLOW_ROBOTS,
  PHANPY_COMMIT_HASH: COMMIT_HASH,
  PHANPY_COMMIT_TIME: COMMIT_TIME,
  PHANPY_BUILD_TIME: BUILD_TIME,
  PHANPY_DEV,
} = loadEnv('production', process.cwd(), allowedEnvPrefixes);

// The client name is resolved separately from Vite's own env loading so that
// references inside `.env.local` can only expand to allow-listed public
// variables — secrets in the process environment must never reach dist/.
const { clientName: CLIENT_NAME } = resolveClientName(
  process.cwd(),
  'production',
);
console.log(`client name: ${CLIENT_NAME}`);

const now = new Date();
const buildTime = BUILD_TIME ? new Date(BUILD_TIME) : now;

let commitHash;
let commitTime;
let fakeCommitHash = false;
if (COMMIT_HASH && COMMIT_TIME) {
  console.log('Using provided commit hash and timestamp');
  commitHash = COMMIT_HASH;
  commitTime = new Date(COMMIT_TIME);
} else {
  try {
    console.log('Fetching commit hash and timestamp from Git');
    const gitResult = execSync('git log -1 --format="%h %cI"')
      .toString()
      .trim();
    const [hash, time] = gitResult.split(' ');
    commitHash = hash;
    commitTime = new Date(time);
  } catch (error) {
    // If error, means git is not installed or not a git repo (could be downloaded instead of git cloned)
    // Fallback to random hash which should be different on every build run 🤞
    console.log(
      'Falling back to randomly-generated commit hash, and current timestamp',
    );
    commitHash = uid();
    commitTime = now;
    fakeCommitHash = true;
  }
}
console.log(`commit hash: ${commitHash}`);
console.log(`commit time: ${commitTime.toISOString()}`);
console.log(`build time:  ${buildTime.toISOString()}`);

let rollbarCode = fs.readFileSync(
  resolve(import.meta.dirname, './rollbar.js'),
  'utf-8',
);
rollbarCode = rollbarCode.replace('__PHANPY_COMMIT_HASH__', `'${commitHash}'`);

// https://github.com/vitejs/vite/issues/9597#issuecomment-1209305107
const excludedPostCSSWarnings = [
  ':is()', // This IS fine
  'display: box;', // Browsers are kinda late for the ellipsis support
];
const logger = createLogger();
const originalWarn = logger.warn;
logger.warn = (msg, options) => {
  if (
    msg.includes('vite:css') &&
    excludedPostCSSWarnings.some((str) => msg.includes(str))
  ) {
    return;
  }
  originalWarn(msg, options);
};

// Source maps are generated for diagnostics (Rollbar) only — they must NOT
// ship inside `dist/`. The build emits them with `sourcemap: 'hidden'` (no
// `sourceMappingURL` references in public files), then this plugin moves the
// maps out of `dist/` into a sibling `sourcemaps/` directory and records a
// manifest so scripts/collect-rollbar-sourcemaps.js can verify that every
// map really belongs to this exact build.
const SOURCEMAPS_DIR = 'sourcemaps';
const toPosixPath = (path) => path.split(sep).join('/');
const sha256File = (path) =>
  createHash('sha256').update(fs.readFileSync(path)).digest('hex');

// Injects the resolved client name into the HTML entries *instead of* letting
// Vite expand the `%PHANPY_CLIENT_NAME%` placeholders itself. The name only
// lands in HTML (title, apple title, document meta) and the PWA manifest —
// never in the JS/CSS bundles, whose hashes therefore stay stable across
// custom builds. The runtime reads it back from the document meta tag, so it
// keeps working when the web manifest fails to load (e.g. returns 404).
function clientNameHtmlPlugin(clientName, isBuild) {
  const escapedName = escapeHtml(clientName);
  const metaTag = `<meta name="phanpy-client-name" content="${escapedName}" />`;
  return {
    name: 'phanpy:client-name-html',
    transformIndexHtml: {
      order: 'pre',
      handler(html) {
        let result = html
          .replaceAll('%PHANPY_CLIENT_NAME%', escapedName)
          .replace(/(<head[^>]*>)/i, `$1\n    ${metaTag}`);
        // In dev, modules can be evaluated before the document is queried;
        // expose the name as a global as an extra fallback. Nothing is
        // injected in production builds, keeping JS bundles name-free.
        if (!isBuild) {
          const devScript = `<script>globalThis.__PHANPY_CLIENT_NAME__=${JSON.stringify(
            clientName,
          )};</script>`;
          result = result.replace(/(<head[^>]*>)/i, `$1\n    ${devScript}`);
        }
        return result;
      },
    },
  };
}

function extractSourcemapsPlugin() {
  let outDir;
  let mapsDir;
  return {
    name: 'phanpy:extract-sourcemaps',
    apply: 'build',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
      mapsDir = resolve(config.root, SOURCEMAPS_DIR);
    },
    // Runs after vite-plugin-pwa has built and renamed sw.js (post + sequential)
    closeBundle: {
      sequential: true,
      order: 'post',
      handler() {
        if (!outDir || !fs.existsSync(outDir)) return;

        // Start from a clean slate: this directory must only ever reflect
        // the maps of the build that just finished
        fs.rmSync(mapsDir, { recursive: true, force: true });

        const files = [];
        const walk = (dir) => {
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (entry.isFile()) files.push(full);
          }
        };
        walk(outDir);

        // Move every emitted source map out of the deployable directory
        const manifestFiles = {};
        for (const full of files) {
          if (!full.endsWith('.map')) continue;
          const rel = relative(outDir, full);
          const dest = join(mapsDir, rel);
          fs.mkdirSync(dirname(dest), { recursive: true });
          fs.renameSync(full, dest);
          const scriptRel = rel.slice(0, -'.map'.length);
          const scriptFull = join(outDir, scriptRel);
          if (fs.existsSync(scriptFull)) {
            manifestFiles[toPosixPath(scriptRel)] = {
              map: toPosixPath(rel),
              scriptSha256: sha256File(scriptFull),
              mapSha256: sha256File(dest),
            };
          }
        }

        // Safety net: public files must not keep any source map references
        for (const full of files) {
          if (!/\.(js|mjs|css)$/.test(full) || !fs.existsSync(full)) continue;
          const code = fs.readFileSync(full, 'utf-8');
          const cleaned = full.endsWith('.css')
            ? code.replace(/\n?\/\*# sourceMappingURL=[^*]*\*\/\n?$/, '')
            : code.replace(/\n?\/\/# sourceMappingURL=\S+\n?$/, '');
          if (cleaned !== code) fs.writeFileSync(full, cleaned);
        }

        // Record which maps belong to which public scripts of this build
        const manifest = {
          version: 1,
          commitHash,
          buildTime: buildTime.toISOString(),
          files: Object.fromEntries(
            Object.entries(manifestFiles).sort(([a], [b]) =>
              a.localeCompare(b),
            ),
          ),
        };
        fs.mkdirSync(mapsDir, { recursive: true });
        fs.writeFileSync(
          join(mapsDir, 'manifest.json'),
          JSON.stringify(manifest, null, 2) + '\n',
        );
      },
    },
  };
}

// https://vitejs.dev/config/
export default defineConfig(({ command }) => {
  const isBuild = command === 'build';
  return {
    customLogger: logger,
    base: './',
    envPrefix: allowedEnvPrefixes,
    appType: 'mpa',
    mode: NODE_ENV,
    define: {
      __BUILD_TIME__: JSON.stringify(buildTime),
      __COMMIT_HASH__: JSON.stringify(commitHash),
      __COMMIT_TIME__: JSON.stringify(commitTime),
      __FAKE_COMMIT_HASH__: fakeCommitHash,
    },
    server: {
      host: true,
      watch: {
        awaitWriteFinish: {
          pollInterval: 1000,
        },
        // Ignore specific folders to prevent auto-refresh
        ignored: [
          // Add folder paths here (glob patterns)
          // Example: '**/node_modules/**',
          // Example: '**/dist/**',
          // Example: '**/scripts/**',
        ],
      },
    },
    css: {
      preprocessorMaxWorkers: 1,
    },
    plugins: [
      // Replaces the client-name placeholders before Vite's own HTML env
      // expansion, keeping the resolved name out of the JS bundles
      clientNameHtmlPlugin(CLIENT_NAME, isBuild),
      // Has to come before preact(), else JSX macros won't be transformed
      // https://lingui.dev/blog/2026/10/01/native-macro-transform
      lingui({ macroTransform: true }),
      ...preact().filter(
        (plugin) => !isBuild || plugin.name !== 'preact:devtools',
      ),
      run({
        silent: false,
        input: [
          {
            name: 'messages:extract:clean',
            run: ['npm', 'run', 'messages:extract:clean'],
            pattern: 'src/**/*.{js,jsx,ts,tsx}',
          },
          // {
          //   name: 'update-catalogs',
          //   run: ['node', 'scripts/catalogs.js'],
          //   pattern: 'src/locales/*.po',
          // },
        ],
      }),
      removeConsole({
        includes: ['log', 'debug', 'info', 'warn', 'error'],
        // Plugin can't parse import attributes syntax (`with { type: 'json' }`)
        external: ['src/locales.js', 'src/utils/supports.js'],
      }),
      htmlPlugin({
        metas: [
          // Learn more: https://web.dev/articles/referrer-best-practices
          {
            name: 'referrer',
            content: REFERRER_POLICY || 'origin',
          },
          // Metacrap https://broken-links.com/2015/12/01/little-less-metacrap/
          ...(WEBSITE
            ? [
                {
                  property: 'twitter:card',
                  content: 'summary_large_image',
                },
                {
                  property: 'og:url',
                  content: WEBSITE,
                },
                {
                  property: 'og:title',
                  content: CLIENT_NAME,
                },
                {
                  property: 'og:description',
                  content: 'Minimalistic opinionated Mastodon web client',
                },
                {
                  property: 'og:image',
                  content: `${WEBSITE}/og-image-2.jpg`,
                },
              ]
            : []),
        ],
        headScripts: ERROR_LOGGING ? [rollbarCode] : [],
        links: !!WEBSITE
          ? [
              {
                rel: 'canonical',
                href: WEBSITE,
              },
              ...ALL_LOCALES.map((lang) => ({
                rel: 'alternate',
                hreflang: lang,
                // *Fully-qualified* URLs
                href: `${WEBSITE}/?lang=${lang}`,
              })),
              // https://developers.google.com/search/docs/specialty/international/localized-versions#xdefault
              {
                rel: 'alternate',
                hreflang: 'x-default',
                href: `${WEBSITE}`,
              },
            ]
          : [],
      }),
      generateFile([
        {
          type: 'json',
          output: './version.json',
          data: {
            buildTime,
            commitHash,
          },
        },
        ...(DISALLOW_ROBOTS
          ? [
              {
                type: 'raw',
                output: './robots.txt',
                data: 'User-agent: *\nDisallow: /',
              },
            ]
          : []),
      ]),
      {
        // https://developers.cloudflare.com/pages/configuration/early-hints/
        name: 'generate-headers',
        writeBundle(options, bundle) {
          const cssFiles = Object.keys(bundle).filter((file) =>
            file.endsWith('.css'),
          );
          if (cssFiles.length > 0) {
            const links = cssFiles
              .map((file) => `  Link: <${file}>; rel=preload; as=style`)
              .join('\n');
            fs.writeFileSync(resolve(options.dir, '_headers'), `/\n${links}`);
          }
        },
      },
      VitePWA({
        manifest: {
          id: './', // Cannot be empty string for Web Install API to work
          start_url: './',
          scope: './',
          name: CLIENT_NAME,
          short_name: CLIENT_NAME,
          description: 'Minimalistic opinionated Mastodon web client',
          // https://github.com/cheeaun/phanpy/issues/231
          theme_color: undefined,
          background_color: '#b7cdf9', // background for splash
          icons: [
            {
              src: 'logo-192.png',
              sizes: '192x192',
              type: 'image/png',
            },
            {
              src: 'logo-512.png',
              sizes: '512x512',
              type: 'image/png',
            },
            {
              src: 'logo-monochrome-maskable-512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'monochrome',
            },
            {
              src: 'logo-maskable-512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'maskable',
            },
          ],
          categories: ['social', 'news'],
          share_target: {
            action: './share',
            method: 'POST',
            enctype: 'multipart/form-data',
            params: {
              title: 'title',
              text: 'text',
              url: 'url',
              files: [
                {
                  name: 'files',
                  accept: ['image/*', 'video/*', 'audio/*'],
                },
              ],
            },
          },
        },
        strategies: 'injectManifest',
        injectRegister: 'inline',
        injectManifest: {
          // Prevent "Unable to find a place to inject the manifest" error
          injectionPoint: undefined,
        },
        devOptions: {
          enabled: NODE_ENV === 'development',
          type: 'module',
        },
      }),
      isBuild &&
        !process.env.CI &&
        Sonda({
          deep: true,
          brotli: true,
          open: false,
        }),
      {
        name: 'css-ordering-plugin',
        transformIndexHtml(html) {
          const stylesheets = [];
          html = html.replace(
            /<link[^>]*rel=["']stylesheet["'][^>]*>/g,
            (match) => {
              stylesheets.push(match);
              return '';
            },
          );

          // Try to place before first <link> tag, fallback to after last <meta> tag
          const linkRegex = /<link[^>]*>/;
          if (linkRegex.test(html)) {
            return html.replace(linkRegex, (match) => {
              return stylesheets.join('') + match;
            });
          } else {
            return html.replace(/(<meta[^>]*>)(?![\s\S]*<meta)/, (match) => {
              return match + stylesheets.join('');
            });
          }
        },
      },
      // Has to run last: moves source maps out of dist/ once every other
      // plugin (including the service worker build) is done writing
      extractSourcemapsPlugin(),
    ],
    build: {
      // Maps are generated but not referenced from public files; they are
      // moved out of dist/ by extractSourcemapsPlugin for diagnostics only
      sourcemap: 'hidden',
      cssCodeSplit: false,
      rolldownOptions: {
        external: ['@xmldom/xmldom'], // exifreader's optional dependency, not needed
        input: {
          main: resolve(import.meta.dirname, 'index.html'),
          compose: resolve(import.meta.dirname, 'compose/index.html'),
        },
        output: {
          // NOTE: Comment this for now. This messes up async imports.
          // Without SplitVendorChunkPlugin, pushing everything to vendor is not "smart" enough
          // manualChunks: (id, { getModuleInfo }) => {
          //   // if (id.includes('@formatjs/intl-segmenter/polyfill')) return 'intl-segmenter-polyfill';
          //   if (/tiny.*light/.test(id)) return 'tinyld-light';

          //   // Implement logic similar to splitVendorChunkPlugin
          //   if (id.includes('node_modules')) {
          //     // Check if this module is dynamically imported
          //     const moduleInfo = getModuleInfo(id);
          //     if (moduleInfo) {
          //       // If it's imported dynamically, don't put in vendor
          //       const isDynamicOnly =
          //         moduleInfo.importers.length === 0 &&
          //         moduleInfo.dynamicImporters.length > 0;
          //       if (isDynamicOnly) return null;
          //     }
          //     return 'vendor';
          //   }
          // },
          // Icons in own chunk for caching
          codeSplitting: {
            groups: [
              {
                name: 'icons',
                test: /@mingcute[\\/]icons[\\/]dist[\\/]styles[\\/]/,
                priority: 10,
              },
            ],
          },
          chunkFileNames: (chunkInfo) => {
            const { facadeModuleId } = chunkInfo;
            if (facadeModuleId && facadeModuleId.includes('locales')) {
              return 'assets/locales/[name]-[hash].js';
            }
            return 'assets/[name]-[hash].js';
          },
          assetFileNames: (assetInfo) => {
            const { originalFileNames } = assetInfo;
            if (originalFileNames?.[0]?.includes('assets/sandbox')) {
              return 'assets/sandbox/[name]-[hash].[ext]';
            }
            return 'assets/[name]-[hash].[ext]';
          },
        },
        plugins: [
          {
            name: 'exclude-sandbox',
            generateBundle(_, bundle) {
              if (!PHANPY_DEV) {
                Object.entries(bundle).forEach(([name, chunk]) => {
                  if (name.includes('sandbox')) {
                    delete bundle[name];
                  }
                });
              }
            },
          },
          {
            name: 'remove-chunk-sourcemaps',
            generateBundle(_, bundle) {
              // Remove .js.map files and sourcemap references for specific chunks
              Object.keys(bundle).forEach((fileName) => {
                const shouldRemoveSourcemap =
                  fileName.includes('locales/') ||
                  fileName.includes('assets/icons-');

                if (fileName.endsWith('.js.map') && shouldRemoveSourcemap) {
                  delete bundle[fileName];
                } else if (fileName.endsWith('.js') && shouldRemoveSourcemap) {
                  const chunk = bundle[fileName];
                  if (chunk.type === 'chunk' && chunk.code) {
                    // Remove sourceMappingURL comment
                    chunk.code = chunk.code.replace(
                      /\/\/# sourceMappingURL=.+\.js\.map\n?$/,
                      '',
                    );
                  }
                }
              });
            },
          },
        ],
      },
    },
  };
});
