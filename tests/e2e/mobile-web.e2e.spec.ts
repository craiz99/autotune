import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { extname, join, normalize, resolve } from 'node:path'
import { chromium, expect, test } from '@playwright/test'
import { synthesizeFormantVocal } from '../../src/dsp/demoVocalSynth'
import { midiToHz } from '../../src/shared/musicTheory'
import { encodeWav } from '../../src/shared/wavCodec'

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
}

const distWebDir = resolve(process.cwd(), 'dist-web')
const tmpDir = join(tmpdir(), `inton-mobile-web-e2e-${Date.now()}`)
const fakeMicWavPath = join(tmpDir, 'iphone_vocal_a4.wav')
const screenshotDir = process.env.INTON_E2E_SCREENSHOT_DIR || tmpDir

let server: Server | null = null
let baseUrl = ''

test.beforeAll(async () => {
  if (!existsSync(join(distWebDir, 'index.html'))) {
    throw new Error('dist-web/index.html missing — run `npm run build:web` before E2E tests.')
  }

  mkdirSync(tmpDir, { recursive: true })
  if (screenshotDir !== tmpDir) {
    mkdirSync(screenshotDir, { recursive: true })
  }

  // 16-bit signed PCM mono WAV for Chromium --use-file-for-fake-audio-capture
  const sr = 48000
  const samples = synthesizeFormantVocal({
    durationSec: 4.0,
    sampleRate: sr,
    f0AtSec: () => midiToHz(69), // A4 = 440 Hz
    vowel: 'a',
    amplitude: 0.42,
    attackSec: 0.015,
    releaseSec: 0.015,
  })
  writeFileSync(fakeMicWavPath, encodeWav([samples], sr, 16))

  server = createServer((req, res) => {
    const reqUrl = (req.url || '/').split('?')[0]
    const rel = reqUrl === '/' ? 'index.html' : reqUrl.replace(/^\/+/, '')
    const candidate = resolve(distWebDir, normalize(rel))
    if (!candidate.startsWith(distWebDir) || !existsSync(candidate) || statSync(candidate).isDirectory()) {
      res.writeHead(404)
      res.end('Not found')
      return
    }
    const ext = extname(candidate).toLowerCase()
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    })
    res.end(readFileSync(candidate))
  })

  await new Promise<void>((resolveListen) => {
    server!.listen(0, '127.0.0.1', () => {
      const addr = server!.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      baseUrl = `http://127.0.0.1:${port}/`
      resolveListen()
    })
  })
})

test.afterAll(async () => {
  if (server) {
    await new Promise<void>((resolveClose) => server!.close(() => resolveClose()))
    server = null
  }
  rmSync(tmpDir, { recursive: true, force: true })
})

function resolveChromiumExecutable(): string | undefined {
  const defaultPath = chromium.executablePath()
  if (defaultPath && existsSync(defaultPath)) {
    return undefined
  }
  const fallbacks = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ]
  for (const candidate of fallbacks) {
    if (candidate && existsSync(candidate)) {
      return candidate
    }
  }
  return undefined
}

test('Zero-install Web App on iPhone Portrait (390x844) & Landscape (844x390): layout fit, tabs, fake-mic recording, IndexedDB reload recovery, and WAV export', async () => {
  const executablePath = resolveChromiumExecutable()
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: [
      '--no-sandbox',
      '--disable-gpu',
      '--mute-audio',
      '--autoplay-policy=no-user-gesture-required',
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      `--use-file-for-fake-audio-capture=${fakeMicWavPath}`,
    ],
  })

  const consoleErrors: string[] = []
  const pageErrors: string[] = []

  try {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      acceptDownloads: true,
      permissions: ['microphone'],
    })

    const page = await context.newPage()
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text())
      }
    })
    page.on('pageerror', (err) => {
      pageErrors.push(String(err))
    })

    // 1. Load standalone dist-web/ bundle on iPhone portrait viewport
    await page.goto(baseUrl, { waitUntil: 'networkidle' })
    await page.waitForSelector('[data-testid="inton-app"]', { timeout: 15_000 })
    await expect(page.getByTestId('inton-app')).toHaveAttribute('data-viewport-mode', 'mobile-portrait')
    await expect(page.getByTestId('mobile-topbar')).toBeVisible()
    await expect(page.getByTestId('mobile-transport-dock')).toBeVisible()

    // Ensure zero horizontal document overflow in portrait
    const portraitOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    )
    expect(portraitOverflow).toBeLessThanOrEqual(0)

    // 2. Open Project Sheet, load Demo session, verify 2 clips appear
    await page.getByTestId('mobile-btn-project-menu').click()
    await expect(page.getByTestId('mobile-project-sheet')).toBeVisible()
    await page.screenshot({ path: join(screenshotDir, 'mobile_portrait_project_sheet.png') })
    await page.getByTestId('btn-load-demo').click()
    await expect(page.getByTestId('timeline-clip')).toHaveCount(2, { timeout: 10_000 })
    await page.waitForTimeout(700)
    await page.screenshot({ path: join(screenshotDir, 'mobile_portrait_tracks.png') })

    // 3. Switch to 02 PITCH: verify PitchContourCanvas + TUNING <-> SCALE & KEY toggle
    await page.getByTestId('mobile-tab-pitch').click()
    await expect(page.getByTestId('mobile-pitch-workspace')).toBeVisible()
    await expect(page.getByTestId('pitch-contour-canvas')).toBeVisible()
    await expect(page.getByTestId('pitch-strength')).toBeVisible()
    await page.screenshot({ path: join(screenshotDir, 'mobile_portrait_pitch_tuning.png') })

    await page.getByTestId('mobile-pitch-sub-scale').click()
    await expect(page.getByTestId('note-tile-C')).toBeVisible()
    await expect(page.getByTestId('pitch-mode-scale')).toHaveAttribute('aria-pressed', 'true')
    await page.screenshot({ path: join(screenshotDir, 'mobile_portrait_pitch_scale.png') })

    // 4. Switch to 03 TONE: verify spacious mobile Braun dials & HPF
    await page.getByTestId('mobile-tab-tone').click()
    await expect(page.getByTestId('mobile-tone-workspace')).toBeVisible()
    await expect(page.getByTestId('tone-warmth')).toBeVisible()
    await expect(page.getByTestId('tone-room')).toBeVisible()
    await page.screenshot({ path: join(screenshotDir, 'mobile_portrait_tone.png') })

    // 5. Open & close Mic bottom sheet
    await page.getByTestId('btn-mic').click()
    await expect(page.getByTestId('mic-popover')).toBeVisible()
    await page.getByRole('button', { name: 'Close microphone popover' }).click()
    await expect(page.getByTestId('mic-popover')).toHaveCount(0)

    // 6. Switch back to 01 TRACKS, add a new vocal layer & record a short fake-mic clip
    await page.getByTestId('mobile-tab-tracks').click()
    await page.getByTestId('btn-add-track').click()
    // Disable count-in via Project Sheet so recording starts immediately
    await page.getByTestId('mobile-btn-project-menu').click()
    await page.getByTestId('btn-countin').click()
    await page.getByTestId('mobile-close-project-sheet').click()

    await page.getByTestId('btn-record').click()
    await page.waitForTimeout(900)
    await page.getByTestId('btn-record').click()
    await expect(page.getByTestId('timeline-clip')).toHaveCount(3, { timeout: 10_000 })

    // Wait for debounced IndexedDB autosave (~900ms + margin)
    await page.waitForTimeout(1400)

    // 7. Reload page and verify IndexedDB session recovery restores all 3 clips automatically
    await page.reload({ waitUntil: 'networkidle' })
    await page.waitForSelector('[data-testid="inton-app"]', { timeout: 15_000 })
    await expect(page.getByTestId('timeline-clip')).toHaveCount(3, { timeout: 10_000 })
    await expect(page.getByTestId('status-banner')).toContainText('Restored previous browser session')

    // 8. Export Stereo WAV in pure web mode and verify valid RIFF/WAVE download
    await page.getByTestId('mobile-btn-project-menu').click()
    await page.getByTestId('btn-export').click()
    await expect(page.getByTestId('export-modal')).toBeVisible()
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 20_000 }),
      page.getByTestId('export-confirm').click(),
    ])
    const downloadPath = await download.path()
    expect(downloadPath).toBeTruthy()
    const wavHeader = readFileSync(downloadPath!).subarray(0, 12).toString('ascii')
    expect(wavHeader.startsWith('RIFF')).toBe(true)
    expect(wavHeader.slice(8, 12)).toBe('WAVE')

    // 9. Test iPhone Landscape (844x390): inline topbar tabs, no bottom dock, zero horizontal overflow
    await page.setViewportSize({ width: 844, height: 390 })
    await page.waitForTimeout(150)
    await expect(page.getByTestId('inton-app')).toHaveAttribute('data-viewport-mode', 'mobile-landscape')
    await expect(page.getByTestId('mobile-transport-dock')).toHaveCount(0)
    await expect(page.getByTestId('mobile-tab-pitch')).toBeVisible()
    const landscapeOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    )
    expect(landscapeOverflow).toBeLessThanOrEqual(0)
    await page.screenshot({ path: join(screenshotDir, 'mobile_landscape_tracks.png') })

    await page.getByTestId('mobile-tab-pitch').click()
    await expect(page.getByTestId('pitch-contour-canvas')).toBeVisible()
    await page.screenshot({ path: join(screenshotDir, 'mobile_landscape_pitch.png') })

    // 10. Clear web session via NEW / CLEAR and confirm clean reload
    await page.getByTestId('mobile-tab-tracks').click()
    await page.getByTestId('mobile-btn-project-menu').click()
    await page.getByTestId('btn-new-session').click()
    await page.getByRole('dialog').getByText('Cancel', { exact: true }).click()
    await expect(page.getByTestId('timeline-clip')).toHaveCount(3)
    await page.getByTestId('mobile-btn-project-menu').click()
    await page.getByTestId('btn-new-session').click()
    const [archive] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('dialog').getByText('Save', { exact: true }).click(),
    ])
    expect(archive.suggestedFilename()).toMatch(/\.inton$/)
    await page.getByRole('dialog').getByText('Cancel', { exact: true }).click()
    await expect(page.getByTestId('timeline-clip')).toHaveCount(3)
    await page.getByTestId('mobile-btn-project-menu').click()
    await page.getByTestId('btn-new-session').click()
    await page.getByRole('dialog').getByText('Discard', { exact: true }).click()
    await expect(page.getByTestId('timeline-clip')).toHaveCount(0)
    await page.reload({ waitUntil: 'networkidle' })
    await page.waitForSelector('[data-testid="inton-app"]', { timeout: 15_000 })
    await expect(page.getByTestId('timeline-clip')).toHaveCount(0)

    expect(consoleErrors).toEqual([])
    expect(pageErrors).toEqual([])
  } finally {
    await browser.close()
  }
})
