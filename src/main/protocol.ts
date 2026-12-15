import fs from 'node:fs/promises'
import path from 'node:path'
import { protocol } from 'electron'

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.wasm': 'application/wasm',
}

/**
 * Register the privileged `inton://` scheme BEFORE `app.whenReady()`.
 * Required so `inton://app` is treated as a secure origin for Web Audio,
 * AudioWorklet, Web Workers, and getUserMedia.
 */
export function registerIntonScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: 'inton',
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
      },
    },
  ])
}

/**
 * Serve compiled renderer assets under `inton://app/...` with strict root jailing,
 * exact MIME types, and no restrictive `Permissions-Policy` header.
 */
export function registerIntonProtocolHandler(rendererDir: string): void {
  const rootDir = path.resolve(rendererDir)
  let cachedRealRootPromise: Promise<string> | null = null

  const getRealRoot = (): Promise<string> => {
    if (!cachedRealRootPromise) {
      cachedRealRootPromise = fs.realpath(rootDir).catch((err) => {
        cachedRealRootPromise = null
        throw err
      })
    }
    return cachedRealRootPromise
  }

  protocol.handle('inton', async (request) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', {
        status: 405,
        headers: {
          Allow: 'GET, HEAD',
          'X-Content-Type-Options': 'nosniff',
        },
      })
    }

    let url: URL
    try {
      url = new URL(request.url)
    } catch {
      return new Response('Bad Request', { status: 400 })
    }

    if (
      url.protocol !== 'inton:' ||
      url.hostname !== 'app' ||
      url.port !== '' ||
      url.username !== '' ||
      url.password !== ''
    ) {
      return new Response('Not Found', { status: 404 })
    }

    let decodedPath: string
    try {
      decodedPath = decodeURIComponent(url.pathname)
    } catch {
      return new Response('Bad Request', { status: 400 })
    }

    if (decodedPath.includes('\0') || decodedPath.includes('\\')) {
      return new Response('Forbidden', { status: 403 })
    }

    const stripped = decodedPath.replace(/^\/+/, '')
    const relativePath = stripped.length === 0 ? 'index.html' : stripped
    const resolvedPath = path.resolve(rootDir, relativePath)

    if (!resolvedPath.startsWith(rootDir + path.sep)) {
      return new Response('Forbidden', { status: 403 })
    }

    try {
      const [realRoot, realTarget] = await Promise.all([
        getRealRoot(),
        fs.realpath(resolvedPath),
      ])

      if (!realTarget.startsWith(realRoot + path.sep)) {
        return new Response('Forbidden', { status: 403 })
      }

      const stat = await fs.stat(realTarget)
      if (!stat.isFile()) {
        return new Response('Not Found', { status: 404 })
      }

      const ext = path.extname(realTarget).toLowerCase()
      const contentType = MIME_TYPES[ext] ?? 'application/octet-stream'

      if (request.method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: {
            'Content-Type': contentType,
            'Content-Length': String(stat.size),
            'X-Content-Type-Options': 'nosniff',
          },
        })
      }

      const data = await fs.readFile(realTarget)
      return new Response(data, {
        status: 200,
        headers: {
          'Content-Type': contentType,
          'Content-Length': String(data.byteLength),
          'Cache-Control': 'no-cache',
          'X-Content-Type-Options': 'nosniff',
        },
      })
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return new Response('Not Found', { status: 404 })
      }
      return new Response('Internal Server Error', { status: 500 })
    }
  })
}
