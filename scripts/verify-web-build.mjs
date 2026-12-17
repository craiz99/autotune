import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = process.cwd()

const requiredFiles = [
  'dist-web/index.html',
  'dist-web/manifest.webmanifest',
  'dist-web/sw.js',
  'dist-web/worklets/recorderWorklet.js',
  'dist-web/apple-touch-icon.png',
  'dist-web/icon-192.png',
  'dist-web/icon-512.png',
]

for (const rel of requiredFiles) {
  const full = join(root, rel)
  if (!existsSync(full)) {
    throw new Error(`[verify-web-build] Missing required web build artifact: ${rel}`)
  }
}

// Ensure recorderWorklet.js is zero-import standalone JS
const workletCode = readFileSync(join(root, 'dist-web/worklets/recorderWorklet.js'), 'utf8')
if (/\bimport\s+[\w{*'"]/.test(workletCode) || /\brequire\(/.test(workletCode)) {
  throw new Error('[verify-web-build] recorderWorklet.js must be zero-import standalone JS!')
}
if (!workletCode.includes('registerProcessor')) {
  throw new Error('[verify-web-build] recorderWorklet.js does not call registerProcessor!')
}

// Ensure pitchWorker and exportWorker bundles exist in dist-web/assets/
const assetsDir = join(root, 'dist-web/assets')
const assets = existsSync(assetsDir) ? readdirSync(assetsDir) : []
const hasPitchWorker = assets.some((name) => name.includes('pitchWorker') && name.endsWith('.js'))
if (!hasPitchWorker) {
  throw new Error('[verify-web-build] Missing compiled pitchWorker bundle in dist-web/assets/')
}
const hasExportWorker = assets.some((name) => name.includes('exportWorker') && name.endsWith('.js'))
if (!hasExportWorker) {
  throw new Error('[verify-web-build] Missing compiled exportWorker bundle in dist-web/assets/')
}

// Ensure index.html links manifest and uses relative ./ paths (subpath-safe for GitHub Pages)
const indexHtml = readFileSync(join(root, 'dist-web/index.html'), 'utf8')
if (!indexHtml.includes('./manifest.webmanifest')) {
  throw new Error('[verify-web-build] dist-web/index.html is missing ./manifest.webmanifest link!')
}
if (/(?:src|href)="\/assets\//.test(indexHtml)) {
  throw new Error('[verify-web-build] dist-web/index.html contains non-relative /assets/ path!')
}

// Ensure manifest allows portrait + landscape on iPhone & iPad
const manifest = JSON.parse(readFileSync(join(root, 'dist-web/manifest.webmanifest'), 'utf8'))
if (manifest.orientation !== 'any') {
  throw new Error(`[verify-web-build] manifest.webmanifest orientation must be "any", got "${manifest.orientation}"`)
}

// Ensure Service Worker precaches worklet & index
const swCode = readFileSync(join(root, 'dist-web/sw.js'), 'utf8')
if (!swCode.includes('./worklets/recorderWorklet.js') || !swCode.includes('./index.html')) {
  throw new Error('[verify-web-build] dist-web/sw.js is missing required precache entries!')
}

console.log('[verify-web-build] All standalone Web / iPhone / iPad PWA bundles, Service Worker, worker, and AudioWorklet verified.')
