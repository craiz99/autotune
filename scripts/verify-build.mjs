import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = process.cwd()

const requiredFiles = [
  'out/main/index.js',
  'out/preload/index.cjs',
  'out/renderer/index.html',
  'out/renderer/worklets/recorderWorklet.js',
]

for (const rel of requiredFiles) {
  const full = join(root, rel)
  if (!existsSync(full)) {
    throw new Error(`[verify-build] Missing required build artifact: ${rel}`)
  }
}

// Ensure recorderWorklet.js is zero-import standalone JS
const workletCode = readFileSync(join(root, 'out/renderer/worklets/recorderWorklet.js'), 'utf8')
if (/\bimport\s+[\w{*'"]/.test(workletCode) || /\brequire\(/.test(workletCode)) {
  throw new Error('[verify-build] recorderWorklet.js must be zero-import standalone JS!')
}
if (!workletCode.includes('registerProcessor')) {
  throw new Error('[verify-build] recorderWorklet.js does not call registerProcessor!')
}

// Ensure pitchWorker and exportWorker bundles exist in renderer assets
const assetsDir = join(root, 'out/renderer/assets')
const assets = existsSync(assetsDir) ? readdirSync(assetsDir) : []
const hasPitchWorker = assets.some((name) => name.includes('pitchWorker') && name.endsWith('.js'))
if (!hasPitchWorker) {
  throw new Error('[verify-build] Missing compiled pitchWorker bundle in out/renderer/assets/')
}
const hasExportWorker = assets.some((name) => name.includes('exportWorker') && name.endsWith('.js'))
if (!hasExportWorker) {
  throw new Error('[verify-build] Missing compiled exportWorker bundle in out/renderer/assets/')
}

// Ensure preload bundle has no relative require() outside node/electron built-ins
const preloadCode = readFileSync(join(root, 'out/preload/index.cjs'), 'utf8')
if (/require\(["']\.\.?\//.test(preloadCode)) {
  throw new Error('[verify-build] Sandboxed preload bundle contains relative require() calls!')
}

console.log('[verify-build] All Electron main, sandboxed preload, renderer, worker, and AudioWorklet bundles verified.')
