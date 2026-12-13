import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { build as esbuild } from 'esbuild'
import type { Plugin } from 'vite'

/**
 * Compiles `src/audio/recorderWorklet.ts` into a zero-import standalone JS file
 * served at `/worklets/recorderWorklet.js` in both dev and production (`inton://app`).
 */
function audioWorkletPlugin(): Plugin {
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

  return {
    name: 'inton-audio-worklet',
    configureServer(server) {
      server.middlewares.use('/worklets/recorderWorklet.js', async (_req, res, next) => {
        try {
          const code = await compileWorklet()
          res.setHeader('Content-Type', 'application/javascript; charset=utf-8')
          res.setHeader('Cache-Control', 'no-store')
          res.end(code)
        } catch (err) {
          next(err)
        }
      })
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

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      outDir: 'out/main',
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
        },
        output: {
          format: 'cjs',
        },
      },
    },
    resolve: {
      alias: {
        '@shared': resolve(__dirname, 'src/shared'),
      },
    },
  },
  preload: {
    // Bundle everything into a single CJS file so `sandbox: true` works cleanly
    plugins: [],
    build: {
      outDir: 'out/preload',
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/preload/index.ts'),
        },
        output: {
          format: 'cjs',
          entryFileNames: 'index.cjs',
        },
      },
    },
    resolve: {
      alias: {
        '@shared': resolve(__dirname, 'src/shared'),
      },
    },
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    plugins: [react(), tailwindcss(), audioWorkletPlugin()],
    worker: {
      format: 'es',
    },
    build: {
      outDir: resolve(__dirname, 'out/renderer'),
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
  },
})
