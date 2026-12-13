import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron as electron, expect, test } from '@playwright/test'
import { synthesizeFormantVocal } from '../../src/dsp/demoVocalSynth'
import { analyzeYin } from '../../src/dsp/yin'
import { midiToHz } from '../../src/shared/musicTheory'
import { decodeWav, encodeWav } from '../../src/shared/wavCodec'
import { readStoreZip } from '../../src/shared/zipStore'

const tmpDir = join(tmpdir(), `inton-e2e-${Date.now()}`)
const fakeMicWavPath = join(tmpDir, 'offpitch_c4_minus45c.wav')
const projectSavePath = join(tmpDir, 'session.inton')
const exportWavPath = join(tmpDir, 'mixdown.wav')
const screenshotDir = process.env.INTON_E2E_SCREENSHOT_DIR || tmpDir

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid])
}

test.beforeAll(() => {
  mkdirSync(tmpDir, { recursive: true })
  if (screenshotDir !== tmpDir) {
    mkdirSync(screenshotDir, { recursive: true })
  }

  // Generate a 5-second continuous formant-rich vowel sung 45 cents flat of C4 (MIDI 59.55 -> ~254.9 Hz)
  // Strictly 16-bit signed PCM mono WAV so Chromium --use-file-for-fake-audio-capture streams accurately.
  const sr = 48000
  const targetHz = midiToHz(59.55)
  const samples = synthesizeFormantVocal({
    durationSec: 5.0,
    sampleRate: sr,
    f0AtSec: () => targetHz,
    vowel: 'a',
    amplitude: 0.45,
    attackSec: 0.015,
    releaseSec: 0.015,
  })
  const wavBytes = encodeWav([samples], sr, 16)
  writeFileSync(fakeMicWavPath, wavBytes)
})

test.afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true })
})

test('End-to-end Electron fake-mic recording, subtle pitch correction, added vibrato, .inton save/open, and WAV export pitch verification', async () => {
  const electronApp = await electron.launch({
    args: [
      resolve(process.cwd(), 'out/main/index.js'),
      '--no-sandbox',
      '--disable-gpu',
      '--mute-audio',
      '--autoplay-policy=no-user-gesture-required',
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      `--use-file-for-fake-audio-capture=${fakeMicWavPath}`,
    ],
    env: {
      ...process.env,
      DISPLAY: process.env.DISPLAY || ':99',
    },
  })

  const consoleErrors: string[] = []
  const pageErrors: string[] = []

  try {
    const page = await electronApp.firstWindow()
    await page.setViewportSize({ width: 1360, height: 840 })

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text())
      }
    })
    page.on('pageerror', (err) => {
      pageErrors.push(String(err))
    })

    // 1. Verify app loads over custom privileged inton://app protocol
    await page.waitForSelector('[data-testid="inton-app"]', { timeout: 15_000 })
    const currentUrl = page.url()
    expect(currentUrl.startsWith('inton://app/')).toBe(true)

    // 2. Quick visual capture of the Demo Session + Mic Popover + 1080x680 fit check
    await page.getByTestId('btn-load-demo').click()
    await expect(page.getByTestId('timeline-clip')).toHaveCount(2, { timeout: 10_000 })
    // Allow pitchWorker to render the demo vocal contour
    await page.waitForTimeout(800)
    await page.screenshot({ path: join(screenshotDir, 'e2e_demo_workspace.png') })

    // Verify minWidth (1080x680) fits the entire TopBar including EXPORT WAV with zero clipping
    await page.setViewportSize({ width: 1080, height: 680 })
    await page.waitForTimeout(150)
    const exportBtnBox = await page.getByTestId('btn-export').boundingBox()
    expect(exportBtnBox).not.toBeNull()
    expect((exportBtnBox?.x ?? 0) + (exportBtnBox?.width ?? 0)).toBeLessThanOrEqual(1080)
    await page.screenshot({ path: join(screenshotDir, 'e2e_min_viewport_1080.png') })
    await page.setViewportSize({ width: 1360, height: 840 })
    await page.waitForTimeout(150)

    // Open Mic Diagnostics popover and capture screenshot, then close
    await page.getByTestId('btn-mic').click()
    await expect(page.getByTestId('mic-popover')).toBeVisible()
    await page.waitForTimeout(300)
    await page.screenshot({ path: join(screenshotDir, 'e2e_mic_popover.png') })
    await page.getByTestId('btn-mic').click()
    await expect(page.getByTestId('mic-popover')).toBeHidden()

    // 3. Reset to a clean project via New Project menu action for isolated fake-mic recording verification
    await electronApp.evaluate(({ dialog }) => {
      dialog.showMessageBox = (async () => ({ response: 0, checkboxChecked: false })) as typeof dialog.showMessageBox
    })
    await page.evaluate(() => {
      // Clear demo clips cleanly using Undo (single loadDemo action) or delete tracks
    })
    // Delete both demo clips cleanly so Track 1 starts completely empty at t=0
    const deleteAllClips = async () => {
      const clips = page.getByTestId('timeline-clip')
      while ((await clips.count()) > 0) {
        await clips.first().click()
        await page.getByTestId('btn-delete-clip').click()
      }
    }
    await deleteAllClips()
    await expect(page.getByTestId('timeline-clip')).toHaveCount(0)

    // Ensure Track 1 (index 0) is selected & armed, count-in OFF so recording starts immediately at t=0
    await page.getByTestId('track-header-0').click()
    await page.getByTestId('btn-rtz').click()

    // Disable count-in if active
    const countInBtn = page.getByTestId('btn-countin')
    if ((await countInBtn.getAttribute('aria-pressed')) === 'true') {
      await countInBtn.click()
    }

    // 4. Record from fake-mic (-45c C4 vocal WAV) for ~1.8s via real AudioWorklet
    await page.getByTestId('btn-record').click()
    await page.waitForTimeout(1800)
    await page.getByTestId('btn-stop').click()

    // Verify recorded clip appeared on timeline
    await expect(page.getByTestId('timeline-clip')).toHaveCount(1, { timeout: 10_000 })

    // 5. Configure Pitch Correction (Scale C Major, Strength ~80%, Add Vibrato ~30c) & Tone Strip
    await page.getByTestId('pitch-mode-scale').click()

    // Check current Strength / Vibrato and dial cleanly via aria-valuenow
    const strengthDial = page.getByTestId('pitch-strength')
    await strengthDial.focus()
    for (let i = 0; i < 6; i++) {
      const val = Number(await strengthDial.getAttribute('aria-valuenow'))
      if (val >= 0.78) break
      await page.keyboard.press('ArrowUp')
    }

    const vibDepthDial = page.getByTestId('pitch-add-vib-depth')
    await vibDepthDial.focus()
    for (let i = 0; i < 12; i++) {
      const val = Number(await vibDepthDial.getAttribute('aria-valuenow'))
      if (val >= 28) break
      await page.keyboard.press('ArrowUp')
    }

    // Wait for pitchWorker to finish rendering corrected audio + contour
    await page.waitForTimeout(1000)

    // Adjust Tone Strip (Warmth +1.5dB)
    const warmthDial = page.getByTestId('tone-warmth')
    await warmthDial.focus()
    await page.keyboard.press('ArrowUp')
    await page.keyboard.press('ArrowUp')

    // 6. Test playback transport advancement
    console.log('[e2e] step 6: playback')
    await page.getByTestId('btn-rtz').click()
    await page.getByTestId('btn-play').click()
    await page.waitForTimeout(500)
    const tcText = await page.getByTestId('timecode-display').innerText()
    expect(tcText).not.toBe('00:00.00')
    await page.getByTestId('btn-stop').click()

    // 7. Save & Reopen `.inton` project file (with main-process dialog stubbed)
    console.log('[e2e] step 7: save/open .inton')
    await electronApp.evaluate(({ dialog }, targetPath) => {
      dialog.showSaveDialog = (async () => ({
        canceled: false,
        filePath: targetPath,
      })) as typeof dialog.showSaveDialog
    }, projectSavePath)

    await page.getByTestId('btn-save').click()
    await expect
      .poll(() => existsSync(projectSavePath), { timeout: 10_000 })
      .toBe(true)

    // Verify saved `.inton` is a valid STORE ZIP containing project.json + WAV asset
    const zipEntries = readStoreZip(new Uint8Array(readFileSync(projectSavePath)))
    expect(zipEntries.has('project.json')).toBe(true)
    const wavAssetEntries = [...zipEntries.keys()].filter((k) => k.startsWith('assets/') && k.endsWith('.wav'))
    expect(wavAssetEntries.length).toBeGreaterThanOrEqual(1)

    // Reopen saved `.inton` project and verify clip restores
    await electronApp.evaluate(({ dialog }, targetPath) => {
      dialog.showOpenDialog = (async () => ({
        canceled: false,
        filePaths: [targetPath],
      })) as typeof dialog.showOpenDialog
    }, projectSavePath)

    await page.getByTestId('btn-open').click()
    await expect(page.getByTestId('timeline-clip')).toHaveCount(1, { timeout: 10_000 })
    await page.waitForTimeout(1000)

    // 8. Export Stereo WAV and verify pitch correction acoustically with YIN!
    console.log('[e2e] step 8: export WAV')
    await electronApp.evaluate(({ dialog }, targetPath) => {
      dialog.showSaveDialog = (async () => ({
        canceled: false,
        filePath: targetPath,
      })) as typeof dialog.showSaveDialog
    }, exportWavPath)

    await page.getByTestId('btn-export').click()
    await expect(page.getByTestId('export-modal')).toBeVisible()
    await page.screenshot({ path: join(screenshotDir, 'e2e_export_modal.png') })
    await page.getByTestId('export-confirm').click()

    await expect(page.getByTestId('export-modal')).toBeHidden({ timeout: 20_000 })
    console.log('[e2e] step 8b: export modal hidden, checking file')
    await expect
      .poll(() => existsSync(exportWavPath), { timeout: 10_000 })
      .toBe(true)

    // Decode exported stereo WAV in Node and verify non-silent, finite, pitch-corrected vocal!
    console.log('[e2e] step 8c: decoding WAV + running YIN')
    const exportedBytes = new Uint8Array(readFileSync(exportWavPath))
    const decoded = decodeWav(exportedBytes)
    expect(decoded.channels.length).toBe(2)
    expect(decoded.sampleRate).toBe(48000)

    const mono = new Float32Array(decoded.channels[0].length)
    let peak = 0
    let nonFiniteCount = 0
    for (let i = 0; i < mono.length; i++) {
      const s = 0.5 * (decoded.channels[0][i] + decoded.channels[1][i])
      if (!Number.isFinite(s)) nonFiniteCount++
      mono[i] = s
      const a = Math.abs(s)
      if (a > peak) peak = a
    }
    expect(nonFiniteCount).toBe(0)
    expect(peak).toBeGreaterThan(0.05)

    // Analyze voiced pitch across the middle [25%..75%] of the recorded clip region (first ~1.5s)
    const clipEndSample = Math.min(mono.length, Math.round(1.5 * decoded.sampleRate))
    const yin = analyzeYin(mono.subarray(0, clipEndSample), decoded.sampleRate)
    const voicedMidis: number[] = []
    const startFrame = Math.floor(yin.rawMidi.length * 0.25)
    const endFrame = Math.floor(yin.rawMidi.length * 0.75)
    for (let i = startFrame; i < endFrame; i++) {
      if (yin.voiced[i] === 1 && Number.isFinite(yin.rawMidi[i])) {
        voicedMidis.push(yin.rawMidi[i])
      }
    }
    expect(voicedMidis.length).toBeGreaterThan(20)

    // Input was 59.55 (-45 cents flat of C4=60.00). At ~80% strength, corrected median should land within ±14c of 60.00!
    const medMidi = median(voicedMidis)
    const errorCentsFromC4 = Math.abs(medMidi - 60.0) * 100
    console.log(`[e2e] exported median MIDI=${medMidi.toFixed(3)}, error from C4=${errorCentsFromC4.toFixed(1)}c`)
    expect(errorCentsFromC4).toBeLessThan(14)

    // 9. Assert zero runtime console/page errors
    expect(pageErrors).toEqual([])
    expect(consoleErrors).toEqual([])
    console.log('[e2e] step 9: assertions passed, closing Electron')
  } finally {
    await electronApp
      .evaluate(({ dialog, app }) => {
        dialog.showMessageBox = (async () => ({
          response: 0,
          checkboxChecked: false,
        })) as typeof dialog.showMessageBox
        setTimeout(() => app.exit(0), 1500)
      })
      .catch(() => {})
    await electronApp.close()
  }
})
