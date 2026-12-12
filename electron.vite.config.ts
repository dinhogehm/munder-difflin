import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import react from '@vitejs/plugin-react';
import { resolve, dirname } from 'node:path';
import { readFileSync, copyFileSync, mkdirSync, statSync, realpathSync } from 'node:fs';
import { searchForWorkspaceRoot, type Plugin } from 'vite';

// Single source of truth for the displayed app version: package.json.
const pkg = JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf-8'));
const define = { __APP_VERSION__: JSON.stringify(pkg.version) };

// Anonymous product analytics (src/main/analytics.ts, contract in TELEMETRY.md).
// The PostHog project key is a PUBLIC write-only token, but it is still injected
// at BUILD time from the environment (release CI sets it from a repo secret)
// rather than committed: local dev builds and forks compile with '' and the
// whole analytics module no-ops for them. Main-process only.
const defineMain = {
  ...define,
  __POSTHOG_KEY__: JSON.stringify(process.env.POSTHOG_KEY ?? ''),
  __POSTHOG_HOST__: JSON.stringify(process.env.POSTHOG_HOST ?? 'https://us.i.posthog.com')
};

// Copy raw .cjs main-process sidecars into out/main after the main bundle is
// written. electron-vite/rollup neither bundles nor copies require()'d .cjs
// sidecars, so without this the boot-time `require('./slack-trigger.cjs')` is
// missing from out/main — which crashed the packaged app (#66) AND `npm run
// dev` (#67). A writeBundle hook runs after the main build in BOTH dev and
// build, so the sidecar is emitted from a single place for every path.
function copyMainSidecars() {
  const ASSETS: Array<[string, string]> = [
    ['src/main/slack-trigger.cjs', 'out/main/slack-trigger.cjs'],
    // The Slack polling core, pure like the trigger core above.
    ['src/main/slack-poll.cjs', 'out/main/slack-poll.cjs'],
    // Knowledge Graph core: required by knowledge.ts at runtime (pure-JS, no
    // native deps), so it must be emitted next to the main bundle like the
    // Slack sidecar above.
    ['src/main/kg-core.cjs', 'out/main/kg-core.cjs']
  ];
  return {
    name: 'copy-main-cjs-sidecars',
    writeBundle() {
      for (const [fromRel, toRel] of ASSETS) {
        const from = resolve(__dirname, fromRel);
        const to = resolve(__dirname, toRel);
        mkdirSync(dirname(to), { recursive: true });
        copyFileSync(from, to);
        const copied = statSync(to);
        if (!copied.isFile() || copied.size === 0) {
          throw new Error(`Failed to copy main-process sidecar: ${fromRel} -> ${toRel}`);
        }
      }
    }
  };
}

// The boot splash's light beams (src/renderer/src/splashRays.ts) must start before the app's
// bundle, not after it. Vite folds every <script type="module"> of index.html into ONE entry, and
// nothing in an ES module graph evaluates until the whole graph is fetched and linked, so
// importing the beams first from main.tsx still waits for the ~12 MB app chunk. Here they are a
// rollup entry of their own (renderer input above) and this plugin puts their script tag before
// the app's: module scripts run in document order once each one's own graph is in, so the tiny
// beams chunk runs as soon as the page is parsed. main.tsx imports the same chunk (by the same
// URL), so the module is evaluated once and bootSplash.ts can stop it.
const SPLASH_RAYS_SRC = resolve(__dirname, 'src/renderer/src/splashRays.ts');
function splashRaysEntry(): Plugin {
  return {
    name: 'splash-rays-entry',
    transformIndexHtml: {
      order: 'post',
      handler(html, ctx) {
        let src = '/src/splashRays.ts';
        if (ctx.bundle) {
          const chunk = Object.values(ctx.bundle).find((c) => c.type === 'chunk' && c.isEntry && c.name === 'splashRays');
          if (!chunk) throw new Error('splash-rays-entry: the splashRays entry chunk is missing from the bundle');
          src = './' + chunk.fileName;
        }
        // Right before the first module script (the app's entry), so it is first in run order
        // and still after the charset and CSP metas.
        const at = html.indexOf('<script type="module"');
        if (at < 0) throw new Error('splash-rays-entry: no module script in index.html');
        return `${html.slice(0, at)}<script type="module" crossorigin src="${src}"></script>\n    ${html.slice(at)}`;
      }
    }
  };
}

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin(), copyMainSidecars()],
    define: defineMain,
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/main/index.ts') }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    define,
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/preload/index.ts') }
      }
    }
  },
  renderer: {
    define,
    root: resolve(__dirname, 'src/renderer'),
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/renderer/index.html'),
          // The splash beams are an entry of their own, see splashRaysEntry.
          splashRays: SPLASH_RAYS_SRC
        }
      }
    },
    // Dev server only: a worktree whose node_modules is a link to another checkout still loads its fonts.
    server: { fs: { allow: [searchForWorkspaceRoot(__dirname), realpathSync(resolve(__dirname, 'node_modules'))] } },
    plugins: [react(), splashRaysEntry()],
    resolve: {
      alias: {
        '@': resolve(__dirname, 'src/renderer/src'),
        '@brand': resolve(__dirname, 'docs'),
        '@shared': resolve(__dirname, 'src/shared')
      }
    }
  }
});
