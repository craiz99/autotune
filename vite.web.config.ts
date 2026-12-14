import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { build as esbuild } from 'esbuild'
import { defineConfig } from 'vite'
import type { Plugin } from 'vite'

/**
 * Standalone Web / iPadOS PWA build configuration.
 * - Emits `dist-web/` with relative `./` asset paths (works at root OR subpaths like GitHub Pages).
 * - Compiles `src/audio/recorderWorklet.ts` to zero-import `worklets/recorderWorklet.js` in dev, preview, and build.
 * - Injects `<link rel="manifest" href="./manifest.webmanifest" />` ONLY for the web/iPad target
 *   so the desktop Electron `inton://app` bundle stays cleanly isolated.
 */
function webAudioWorkletPlugin(): Plugin {
  const workletEntry = resolve(__dirname, 'src/audio/recorderWorklet.ts')

  async function compileWorklet(): Promise<string> {
    const result = await esbuild({
      entryPoints: [workletEntry],
      bundle: true,
      format: 'iife',
      platform: 'browser',
      target: 'es2022',
      write: false,
      minify: false,
    })
    return result.outputFiles[0].text
  }

  const serveMiddleware = async (_req: unknown, res: { setHeader: (k: string, v: string) => void; end: (s: string) => void }, next: (err?: unknown) => void) => {
    try {
      const code = await compileWorklet()
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      res.end(code)
    } catch (err) {
      next(err)
    }
  }

  return {
    name: 'inton-web-audio-worklet',
    configureServer(server) {
      server.middlewares.use('/worklets/recorderWorklet.js', serveMiddleware)
    },
    configurePreviewServer(server) {
      server.middlewares.use('/worklets/recorderWorklet.js', serveMiddleware)
    },
    async generateBundle() {
      const code = await compileWorklet()
      this.emitFile({
        type: 'asset',
        fileName: 'worklets/recorderWorklet.js',
        source: code,
      })
    },
  }
}

function webManifestHtmlPlugin(): Plugin {
  return {
    name: 'inton-web-manifest-link',
    transformIndexHtml(html) {
      return html.replace(
        '</head>',
        '    <link rel="manifest" href="./manifest.webmanifest" />\n  </head>',
      )
    },
  }
}

export default defineConfig({
  root: resolve(__dirname, 'src/renderer'),
  publicDir: resolve(__dirname, 'src/renderer/public'),
  base: './',
  plugins: [react(), tailwindcss(), webAudioWorkletPlugin(), webManifestHtmlPlugin()],
  worker: {
    format: 'es',
  },
  build: {
    outDir: resolve(__dirname, 'dist-web'),
    emptyOutDir: true,
    rollupOptions: {
      input: {
        index: resolve(__dirname, 'src/renderer/index.html'),
      },
    },
  },
  resolve: {
    alias: {
      '@shared': resolve(__dirname, 'src/shared'),
      '@dsp': resolve(__dirname, 'src/dsp'),
      '@audio': resolve(__dirname, 'src/audio'),
      '@store': resolve(__dirname, 'src/store'),
      '@renderer': resolve(__dirname, 'src/renderer'),
    },
  },
})
