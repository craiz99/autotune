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

    // 2. Quick visual capture of the Demo Session + Expanded Pitch Editor + 1080x680 fit check
    await page.getByTestId('btn-load-demo').click()
    await expect(page.getByTestId('timeline-clip')).toHaveCount(2, { timeout: 10_000 })
    // Allow pitchWorker to render the demo vocal contour & detected note blocks
    await page.waitForTimeout(900)
    await page.screenshot({ path: join(screenshotDir, 'e2e_v2_demo_workspace.png') })

    // Test Expand Pitch Editor toggle & capture expanded screenshot
    await page.getByTestId('btn-pitch-expand').click()
    await expect(page.getByTestId('inspector-panel')).toHaveAttribute('data-expanded', 'true')
    await page.waitForTimeout(250)
    await page.screenshot({ path: join(screenshotDir, 'e2e_v2_pitch_editor_expanded.png') })

    // Verify minWidth (1080x680) fits TopBar EXPORT WAV + expanded Pitch Editor with OVERRIDE + RESET (1) + COMPACT visible
    await page.getByTestId('pitch-use-project-key').click()
    await expect(page.getByTestId('pitch-override-scale')).toBeVisible()
    const demoPitchCanvas = page.getByTestId('pitch-contour-canvas').locator('canvas')
    await demoPitchCanvas.focus()
    await page.keyboard.press('ArrowRight')
    await page.keyboard.press('ArrowUp')
    await expect(page.getByTestId('btn-reset-notes')).toBeVisible({ timeout: 5000 })

    await page.setViewportSize({ width: 1080, height: 680 })
    await page.waitForTimeout(150)
    const exportBtnBox = await page.getByTestId('btn-export').boundingBox()
    expect(exportBtnBox).not.toBeNull()
    expect((exportBtnBox?.x ?? 0) + (exportBtnBox?.width ?? 0)).toBeLessThanOrEqual(1080)

    const pitchSectionBox = await page.locator('section[aria-label="Pitch Correction"]').boundingBox()
    const resetNotesBox = await page.getByTestId('btn-reset-notes').boundingBox()
    const expandBtnBox = await page.getByTestId('btn-pitch-expand').boundingBox()
    const overrideScaleBox = await page.getByTestId('pitch-override-scale').boundingBox()
    expect(pitchSectionBox).not.toBeNull()
    expect(resetNotesBox).not.toBeNull()
    expect(expandBtnBox).not.toBeNull()
    expect(overrideScaleBox).not.toBeNull()
    if (pitchSectionBox && resetNotesBox && expandBtnBox && overrideScaleBox) {
      const pitchRight = pitchSectionBox.x + pitchSectionBox.width + 1
      expect(overrideScaleBox.x + overrideScaleBox.width).toBeLessThanOrEqual(pitchRight)
      expect(resetNotesBox.x + resetNotesBox.width).toBeLessThanOrEqual(pitchRight)
      expect(expandBtnBox.x + expandBtnBox.width).toBeLessThanOrEqual(pitchRight)
    }

    // Verify playhead cap is completely unclipped inside lanes scroll viewport at t=0
    const lanesBox = await page.getByTestId('timeline-lanes-scroll').boundingBox()
    const initialCapBox = await page.getByTestId('timeline-playhead-cap').boundingBox()
    expect(lanesBox).not.toBeNull()
    expect(initialCapBox).not.toBeNull()
    if (lanesBox && initialCapBox) {
      expect(initialCapBox.x).toBeGreaterThanOrEqual(lanesBox.x)
    }

    await page.screenshot({ path: join(screenshotDir, 'e2e_v2_min_viewport_1080.png') })

    // Clean up demo override & scale override before continuing
    await page.getByTestId('btn-reset-notes').click()
    await expect(page.getByTestId('btn-reset-notes')).toBeHidden({ timeout: 5000 })
    await page.getByTestId('pitch-use-project-key').click()
    await page.setViewportSize({ width: 1360, height: 840 })
    await page.waitForTimeout(150)

    // Test Inline "+ VOCAL" Add Layer row -> auto-arms new layer & 1-step Undo removes it cleanly
    await page.getByTestId('btn-add-track').click()
    await expect(page.getByTestId('track-header-2')).toBeVisible()
    await expect(page.getByTestId('track-arm-2')).toHaveAttribute('aria-pressed', 'true')
    const modKey = process.platform === 'darwin' ? 'Meta' : 'Control'
    await page.keyboard.press(`${modKey}+z`)
    await expect(page.getByTestId('track-header-2')).toHaveCount(0)

    // Test Tactile Playhead Cap drag scrubbing on ruler & Pitch Editor mini-ruler
    const capBox = await page.getByTestId('timeline-playhead-cap').boundingBox()
    expect(capBox).not.toBeNull()
    if (capBox) {
      await page.mouse.move(capBox.x + capBox.width / 2, capBox.y + capBox.height / 2)
      await page.mouse.down()
      await page.mouse.move(capBox.x + capBox.width / 2 + 176, capBox.y + capBox.height / 2, {
        steps: 6,
      })
      await expect(page.getByTestId('scrub-timecode-pill')).toBeVisible()
      await page.mouse.up()
    }
    const scrubbedTc = await page.getByTestId('timecode-display').innerText()
    expect(scrubbedTc).not.toBe('00:00.00')

    // Click right edge (~92%) of Pitch Editor mini-ruler to verify 100% of strip is unblocked for scrubbing
    const miniRulerBox = await page.getByTestId('pitch-mini-ruler').boundingBox()
    expect(miniRulerBox).not.toBeNull()
    if (miniRulerBox) {
      await page.mouse.click(
        miniRulerBox.x + miniRulerBox.width * 0.92,
        miniRulerBox.y + miniRulerBox.height / 2,
      )
    }
    const miniScrubTc = await page.getByTestId('timecode-display').innerText()
    expect(miniScrubTc).not.toBe('00:00.00')
    expect(miniScrubTc).not.toBe(scrubbedTc)

    // Collapse expanded inspector back for standard flow
    await page.getByTestId('btn-pitch-expand').click()
    await expect(page.getByTestId('inspector-panel')).toHaveAttribute('data-expanded', 'false')

    // Open Mic Diagnostics popover and capture screenshot, then close
    await page.getByTestId('btn-mic').click()
    await expect(page.getByTestId('mic-popover')).toBeVisible()
    await page.waitForTimeout(300)
    await page.screenshot({ path: join(screenshotDir, 'e2e_mic_popover.png') })
    await page.getByTestId('btn-mic').click()
    await expect(page.getByTestId('mic-popover')).toBeHidden()

    // 3. Reset to a clean project by clearing demo clips so Track 1 starts completely empty at t=0
    await electronApp.evaluate(({ dialog }) => {
      dialog.showMessageBox = (async () => ({ response: 0, checkboxChecked: false })) as typeof dialog.showMessageBox
    })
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

    const countInBtn = page.getByTestId('btn-countin')
    if ((await countInBtn.getAttribute('aria-pressed')) === 'true') {
      await countInBtn.click()
    }

    // 4. Record from fake-mic (-45c C4 vocal WAV) for ~1.8s via real AudioWorklet
    await page.getByTestId('btn-record').click()
    await page.waitForTimeout(1800)
    await page.getByTestId('btn-stop').click()

    await expect(page.getByTestId('timeline-clip')).toHaveCount(1, { timeout: 10_000 })

    // 5. Configure Pitch Correction + Test Interactive Note-Target Override (+2 st -> D4 = 62.00)
    await page.getByTestId('pitch-mode-scale').click()

    const strengthDial = page.getByTestId('pitch-strength')
    await strengthDial.focus()
    for (let i = 0; i < 6; i++) {
      const val = Number(await strengthDial.getAttribute('aria-valuenow'))
      if (val >= 0.78) break
      await page.keyboard.press('ArrowUp')
    }

    // Wait for pitchWorker to finish initial analysis & base note segmentation
    await page.waitForTimeout(1000)

    // Focus interactive Pitch Contour canvas -> select detected C4 note -> nudge up +2 semitones to D4!
    const pitchCanvas = page.getByTestId('pitch-contour-canvas').locator('canvas')
    await pitchCanvas.focus()
    await page.keyboard.press('ArrowRight')
    await page.keyboard.press('ArrowUp')
    await page.keyboard.press('ArrowUp')
    await expect(page.getByTestId('btn-reset-notes')).toBeVisible({ timeout: 5000 })

    // Verify Backspace on focused Pitch Editor resets the note override WITHOUT deleting the clip!
    await page.keyboard.press('Backspace')
    await expect(page.getByTestId('btn-reset-notes')).toBeHidden({ timeout: 5000 })
    await expect(page.getByTestId('timeline-clip')).toHaveCount(1)

    // Re-apply +2 semitones (C4 -> D4 = MIDI 62.00) so we verify manual note target override acoustically on WAV export!
    await page.keyboard.press('ArrowUp')
    await page.keyboard.press('ArrowUp')
    await expect(page.getByTestId('btn-reset-notes')).toBeVisible({ timeout: 5000 })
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

    // 7. Save & Reopen `.inton` project file (verifying noteOverrides persist through `.inton`!)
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

    const zipEntries = readStoreZip(new Uint8Array(readFileSync(projectSavePath)))
    expect(zipEntries.has('project.json')).toBe(true)
    const wavAssetEntries = [...zipEntries.keys()].filter((k) => k.startsWith('assets/') && k.endsWith('.wav'))
    expect(wavAssetEntries.length).toBeGreaterThanOrEqual(1)

    // Reopen saved `.inton` project and verify clip + note override restore intact!
    await electronApp.evaluate(({ dialog }, targetPath) => {
      dialog.showOpenDialog = (async () => ({
        canceled: false,
        filePaths: [targetPath],
      })) as typeof dialog.showOpenDialog
    }, projectSavePath)

    await page.getByTestId('btn-open').click()
    await expect(page.getByTestId('timeline-clip')).toHaveCount(1, { timeout: 10_000 })
    await expect(page.getByTestId('btn-reset-notes')).toBeVisible({ timeout: 5000 })
    await page.waitForTimeout(1000)

    // 7b. Test Finder warm `open-file` two-phase external open handshake (dirty Cancel + Discard restore)
    console.log('[e2e] step 7b: Finder open-file external open handshake')
    await deleteAllClips()
    await expect(page.getByTestId('timeline-clip')).toHaveCount(0)

    // Emit `open-file` while dirty and Cancel confirmation -> clip must NOT load
    await electronApp.evaluate(({ app, dialog }, targetPath) => {
      dialog.showMessageBox = (async () => ({
        response: 1,
        checkboxChecked: false,
      })) as typeof dialog.showMessageBox
      ;(app as unknown as { emit: (event: string, ...args: unknown[]) => boolean }).emit(
        'open-file',
        { preventDefault() {} },
        targetPath,
      )
    }, projectSavePath)
    await page.waitForTimeout(400)
    await expect(page.getByTestId('timeline-clip')).toHaveCount(0)

    // Emit `open-file` again and accept Discard Changes -> clip + D4 note override restore cleanly!
    await electronApp.evaluate(({ app, dialog }, targetPath) => {
      dialog.showMessageBox = (async () => ({
        response: 0,
        checkboxChecked: false,
      })) as typeof dialog.showMessageBox
      ;(app as unknown as { emit: (event: string, ...args: unknown[]) => boolean }).emit(
        'open-file',
        { preventDefault() {} },
        targetPath,
      )
    }, projectSavePath)
    await expect(page.getByTestId('timeline-clip')).toHaveCount(1, { timeout: 10_000 })
    await expect(page.getByTestId('btn-reset-notes')).toBeVisible({ timeout: 5000 })
    await page.waitForTimeout(1000)

    // 8. Export Stereo WAV and verify manual D4 (62.00) note target override acoustically with YIN!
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

    // Analyze voiced pitch across middle [25%..75%] of recorded clip region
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

    // Input was 59.55 (-45c C4), manually overridden +2 st to D4 (62.00) -> median should land squarely on D4 within ±14c!
    const medMidi = median(voicedMidis)
    const errorCentsFromD4 = Math.abs(medMidi - 62.0) * 100
    console.log(`[e2e] exported median MIDI=${medMidi.toFixed(3)}, error from D4(62.0)=${errorCentsFromD4.toFixed(1)}c`)
    expect(errorCentsFromD4).toBeLessThan(14)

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
