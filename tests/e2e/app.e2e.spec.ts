import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron as electron, expect, test } from '@playwright/test'
import { synthesizeFormantVocal } from '../../src/dsp/demoVocalSynth'
import { analyzeYin } from '../../src/dsp/yin'
import { encodeMp3 } from '../../src/shared/mp3Codec'
import { midiToHz } from '../../src/shared/musicTheory'
import { decodeWav, encodeWav } from '../../src/shared/wavCodec'
import { readStoreZip } from '../../src/shared/zipStore'

const tmpDir = join(tmpdir(), `inton-e2e-${Date.now()}`)
const fakeMicWavPath = join(tmpDir, 'offpitch_c4_minus45c.wav')
const vocalStemMp3Path = join(tmpDir, 'DemoTrack_Vocals.mp3')
const backingStemMp3Path = join(tmpDir, 'DemoTrack_(No_Vocals).mp3')
const projectSavePath = join(tmpDir, 'session.inton')
const exportWavPath = join(tmpDir, 'mixdown.wav')
const exportMp3Path = join(tmpDir, 'remix_320k.mp3')
const screenshotDir = process.env.INTON_E2E_SCREENSHOT_DIR || tmpDir

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid])
}

test.beforeAll(async () => {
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

  // Playwright compiles specs as CJS; load @breezystack/lamejs's true ESM entry natively
  const { Mp3Encoder } = (await (new Function(
    'return import("@breezystack/lamejs")',
  )() as Promise<{ Mp3Encoder: typeof import('@breezystack/lamejs').Mp3Encoder }>))

  // Generate real MP3 stem fixtures (2s vocal stem + 2s stereo backing pad) via pure-JS MP3 encoder
  const stemVocal = synthesizeFormantVocal({
    durationSec: 2.0,
    sampleRate: sr,
    f0AtSec: () => targetHz,
    vowel: 'a',
    amplitude: 0.4,
    attackSec: 0.015,
    releaseSec: 0.015,
  })
  writeFileSync(vocalStemMp3Path, encodeMp3([stemVocal, stemVocal], sr, 192, Mp3Encoder))

  const backingFrames = Math.floor(2.0 * sr)
  const backingL = new Float32Array(backingFrames)
  const backingR = new Float32Array(backingFrames)
  for (let i = 0; i < backingFrames; i++) {
    const t = i / sr
    backingL[i] = 0.12 * Math.sin(2 * Math.PI * 130.81 * t)
    backingR[i] = 0.12 * Math.sin(2 * Math.PI * 196.0 * t)
  }
  writeFileSync(backingStemMp3Path, encodeMp3([backingL, backingR], sr, 192, Mp3Encoder))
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

    // 2. Quick visual capture of the Demo Session + Auto Key-Snap + Compact & Expanded 1080x680 fit check
    await page.getByTestId('btn-load-demo').click()
    await expect(page.getByTestId('timeline-clip')).toHaveCount(2, { timeout: 10_000 })
    // Allow pitchWorker to render the demo vocal contour & detected note blocks
    await page.waitForTimeout(900)
    await page.screenshot({ path: join(screenshotDir, 'e2e_v2_demo_workspace.png') })

    // 2a. Verify Automatic Key Snapping: switch to CHROMATIC -> pick Project Key D -> auto-snaps to SCALE, Undo reverts both atomically
    const modKey = process.platform === 'darwin' ? 'Meta' : 'Control'
    await page.getByTestId('pitch-mode-chromatic').click()
    await expect(page.getByTestId('pitch-mode-chromatic')).toHaveAttribute('aria-pressed', 'true')
    await page.getByTestId('select-project-key').selectOption('2')
    await expect(page.getByTestId('pitch-mode-scale')).toHaveAttribute('aria-pressed', 'true')
    await page.keyboard.press(`${modKey}+z`)
    await expect(page.getByTestId('select-project-key')).toHaveValue('0')
    await expect(page.getByTestId('pitch-mode-chromatic')).toHaveAttribute('aria-pressed', 'true')
    await page.getByTestId('pitch-mode-scale').click()

    // 2b. Verify Compact minWidth (1080x680) fits TopBar + Pitch header (OVERRIDE + L/R + BYPASS + RESET (1) + EXPAND)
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

    const assertPitchHeaderFits = async () => {
      const pitchSectionBox = await page.locator('section[aria-label="Pitch Correction"]').boundingBox()
      const overrideScaleBox = await page.getByTestId('pitch-override-scale').boundingBox()
      const lrBtnBox = await page.getByTestId('btn-lr-compare').boundingBox()
      const bypassBtnBox = await page.getByTestId('pitch-bypass-btn').boundingBox()
      const resetNotesBox = await page.getByTestId('btn-reset-notes').boundingBox()
      const expandBtnBox = await page.getByTestId('btn-pitch-expand').boundingBox()
      const hardPresetBox = await page.getByTestId('pitch-preset-hard').boundingBox()
      const addVibOnsetBox = await page.getByTestId('pitch-add-vib-onset').boundingBox()
      expect(pitchSectionBox).not.toBeNull()
      expect(overrideScaleBox).not.toBeNull()
      expect(lrBtnBox).not.toBeNull()
      expect(bypassBtnBox).not.toBeNull()
      expect(resetNotesBox).not.toBeNull()
      expect(expandBtnBox).not.toBeNull()
      expect(hardPresetBox).not.toBeNull()
      expect(addVibOnsetBox).not.toBeNull()
      if (
        pitchSectionBox &&
        overrideScaleBox &&
        lrBtnBox &&
        bypassBtnBox &&
        resetNotesBox &&
        expandBtnBox &&
        hardPresetBox &&
        addVibOnsetBox
      ) {
        const pitchRight = pitchSectionBox.x + pitchSectionBox.width + 1
        const pitchBottom = pitchSectionBox.y + pitchSectionBox.height + 1
        expect(overrideScaleBox.x + overrideScaleBox.width).toBeLessThanOrEqual(pitchRight)
        expect(lrBtnBox.x + lrBtnBox.width).toBeLessThanOrEqual(pitchRight)
        expect(bypassBtnBox.x + bypassBtnBox.width).toBeLessThanOrEqual(pitchRight)
        expect(resetNotesBox.x + resetNotesBox.width).toBeLessThanOrEqual(pitchRight)
        expect(expandBtnBox.x + expandBtnBox.width).toBeLessThanOrEqual(pitchRight)
        expect(hardPresetBox.x).toBeGreaterThanOrEqual(pitchSectionBox.x - 1)
        expect(hardPresetBox.y + hardPresetBox.height).toBeLessThanOrEqual(pitchBottom)
        expect(addVibOnsetBox.x + addVibOnsetBox.width).toBeLessThanOrEqual(pitchRight)
      }
    }

    await assertPitchHeaderFits()
    await page.screenshot({ path: join(screenshotDir, 'e2e_v4_min_viewport_1080_compact.png') })

    // Verify one-click HARD preset sets 100% / 0ms / 0% / 0c and Undo reverts cleanly
    await page.getByTestId('pitch-preset-hard').click()
    await expect(page.getByTestId('pitch-preset-hard')).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByTestId('pitch-glide')).toHaveAttribute('aria-valuenow', '0')
    await expect(page.getByTestId('pitch-strength')).toHaveAttribute('aria-valuenow', '1')
    await page.waitForTimeout(450)
    await page.screenshot({ path: join(screenshotDir, 'e2e_hard_preset_demo.png') })
    await page.keyboard.press(`${modKey}+z`)
    await expect(page.getByTestId('pitch-glide')).toHaveAttribute('aria-valuenow', '80')

    // 2c. Expand Full-Width Pitch Editor at 1080x680 -> verify header fits AND Track 1 remains visible above drawer
    await page.getByTestId('btn-pitch-expand').click()
    await expect(page.getByTestId('inspector-panel')).toHaveAttribute('data-expanded', 'true')
    await expect(page.getByTestId('inspector-expanded-tabs')).toBeVisible()
    await expect(page.getByTestId('pitch-zoom-bar')).toBeVisible()
    await page.waitForTimeout(200)
    await assertPitchHeaderFits()

    const lanesBox = await page.getByTestId('timeline-lanes-scroll').boundingBox()
    const trackRow0Box = await page.getByTestId('track-row-0').boundingBox()
    const inspectorBox = await page.getByTestId('inspector-panel').boundingBox()
    const initialCapBox = await page.getByTestId('timeline-playhead-cap').boundingBox()
    expect(lanesBox).not.toBeNull()
    expect(trackRow0Box).not.toBeNull()
    expect(inspectorBox).not.toBeNull()
    expect(initialCapBox).not.toBeNull()
    if (lanesBox && trackRow0Box && inspectorBox && initialCapBox) {
      // Track 1 must have at least 40px of visible height inside timeline lanes above the expanded inspector
      const visibleTop = Math.max(lanesBox.y, trackRow0Box.y)
      const visibleBottom = Math.min(lanesBox.y + lanesBox.height, trackRow0Box.y + trackRow0Box.height, inspectorBox.y)
      expect(visibleBottom - visibleTop).toBeGreaterThanOrEqual(40)
      // Playhead cap unclipped inside lanes scroll viewport at t=0
      expect(initialCapBox.x).toBeGreaterThanOrEqual(lanesBox.x)
    }
    await page.screenshot({ path: join(screenshotDir, 'e2e_v2_min_viewport_1080.png') })
    await page.screenshot({ path: join(screenshotDir, 'e2e_v4_min_viewport_1080_expanded.png') })

    // Clean up demo override & scale override, resize back to 1360x840
    await page.getByTestId('btn-reset-notes').click()
    await expect(page.getByTestId('btn-reset-notes')).toBeHidden({ timeout: 5000 })
    await page.getByTestId('pitch-use-project-key').click()
    await page.setViewportSize({ width: 1360, height: 840 })
    await page.waitForTimeout(200)

    // 2d. Test Expanded Zoom Controls (H-ZOOM, V-ZOOM, overview scrollbar, FIT), L/R COMPARE badge, and 02 / TONE tab persistence
    await page.getByTestId('btn-pitch-hzoom-in').click()
    await expect(page.getByTestId('pitch-hzoom-value')).toHaveText('1.5×')
    await expect(page.getByTestId('pitch-h-scrollbar')).toBeVisible()
    await page.getByTestId('btn-pitch-vzoom-in').click()
    await expect(page.getByTestId('pitch-vzoom-value')).toHaveText('1.4×')
    await page.getByTestId('btn-lr-compare').click()
    await expect(page.getByTestId('btn-lr-compare')).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByTestId('lr-compare-badge')).toBeVisible()
    await page.waitForTimeout(200)
    await page.screenshot({ path: join(screenshotDir, 'e2e_v2_pitch_editor_expanded.png') })
    await page.screenshot({ path: join(screenshotDir, 'e2e_v4_expanded_zoomed_lr.png') })

    // Switch to 02 / TONE tab and back to 01 / PITCH -> zoom viewport state must persist
    await page.getByTestId('tab-inspector-tone').click()
    await expect(page.getByTestId('tone-bypass-btn')).toBeVisible()
    await page.getByTestId('tab-inspector-pitch').click()
    await expect(page.getByTestId('pitch-hzoom-value')).toHaveText('1.5×')
    await expect(page.getByTestId('pitch-vzoom-value')).toHaveText('1.4×')

    // Reset zoom via FIT and turn off L/R Compare
    await page.getByTestId('btn-pitch-zoom-fit').click()
    await expect(page.getByTestId('pitch-hzoom-value')).toHaveText('1.0×')
    await expect(page.getByTestId('pitch-vzoom-value')).toHaveText('1.0×')
    await page.getByTestId('btn-lr-compare').click()
    await expect(page.getByTestId('lr-compare-badge')).toHaveCount(0)

    // Test Inline "+ VOCAL" Add Layer row -> auto-arms new layer & 1-step Undo removes it cleanly
    await page.getByTestId('btn-add-track').click()
    await expect(page.getByTestId('track-header-2')).toBeVisible()
    await expect(page.getByTestId('track-arm-2')).toHaveAttribute('aria-pressed', 'true')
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

    // 2e. Open scalable TOOLS menu -> launch Live Pitch Tuner -> verify real fake-mic C4 −45¢ detection
    await page.getByTestId('btn-tools').click()
    await expect(page.getByTestId('tools-menu')).toBeVisible()
    await page.getByTestId('tool-item-tuner').click()
    await expect(page.getByTestId('tools-menu')).toBeHidden()
    await expect(page.getByTestId('live-tuner-panel')).toBeVisible()

    // Wait for AudioWorklet streaming FFT-YIN tracker to lock onto the fake-mic C4 −45¢ vowel (~254.9 Hz)
    await expect(page.getByTestId('tuner-note')).toHaveText('C4', { timeout: 6000 })
    await expect(page.getByTestId('tuner-status')).toHaveText('FLAT', { timeout: 4000 })

    // Allow stabilized numeric cents readout to settle for ~250 ms and verify −45 ± 5¢ & ~255 Hz
    await page.waitForTimeout(300)
    const liveCentsRaw = await page.getByTestId('tuner-cents').innerText()
    const parsedLiveCents = Number(liveCentsRaw.replace('−', '-').replace('¢', '').trim())
    expect(Number.isFinite(parsedLiveCents)).toBe(true)
    expect(Math.abs(parsedLiveCents - -45)).toBeLessThanOrEqual(5)

    const liveHzRaw = await page.getByTestId('tuner-hz').innerText()
    const parsedLiveHz = Number(liveHzRaw.replace('Hz', '').trim())
    expect(parsedLiveHz).toBeGreaterThan(250)
    expect(parsedLiveHz).toBeLessThan(260)

    // Exercise CHR/KEY, FAST/SMOOTH, and A4 calibration controls cleanly
    await page.getByTestId('tuner-mode-key').click()
    await expect(page.getByTestId('tuner-mode-key')).toHaveAttribute('aria-pressed', 'true')
    await page.getByTestId('tuner-mode-chr').click()
    await expect(page.getByTestId('tuner-mode-chr')).toHaveAttribute('aria-pressed', 'true')
    await page.getByTestId('tuner-feel-smooth').click()
    await expect(page.getByTestId('tuner-feel-smooth')).toHaveAttribute('aria-pressed', 'true')
    await page.getByTestId('tuner-feel-fast').click()
    await expect(page.getByTestId('tuner-feel-fast')).toHaveAttribute('aria-pressed', 'true')
    await page.getByTestId('tuner-ref-a4-inc').click()
    await expect(page.getByTestId('tuner-ref-a4')).toHaveText('A4 441')
    await page.getByTestId('tuner-ref-a4').dblclick()
    await expect(page.getByTestId('tuner-ref-a4')).toHaveText('A4 440')
    await page.screenshot({ path: join(screenshotDir, 'e2e_live_tuner.png') })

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

    // 4. Record from fake-mic (-45c C4 vocal WAV) for ~1.8s via real AudioWorklet while Live Tuner stays open!
    await page.getByTestId('btn-record').click()
    await page.waitForTimeout(900)
    // Verify tuner remains locked onto C4 mid-recording (shared mic lease)
    await expect(page.getByTestId('tuner-note')).toHaveText('C4')
    await page.waitForTimeout(900)
    await page.getByTestId('btn-stop').click()

    await expect(page.getByTestId('timeline-clip')).toHaveCount(1, { timeout: 10_000 })

    // Close Live Tuner via 'T' keyboard shortcut
    await page.keyboard.press('t')
    await expect(page.getByTestId('live-tuner-panel')).toBeHidden()

    // 5. Configure Pitch Correction + Test Wide +12 st Octave Note-Target Override (C4 -> C5 = MIDI 72.00)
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

    // Focus interactive Pitch Contour canvas -> select detected C4 note -> nudge +2 st -> Backspace reset check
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

    // Apply wide +12 semitone octave shift (C4 -> C5 = MIDI 72.00, proving removal of ±5 st cap!)
    for (let step = 0; step < 12; step++) {
      await page.keyboard.press('ArrowUp')
    }
    await expect(page.getByTestId('btn-reset-notes')).toBeVisible({ timeout: 5000 })
    await page.waitForTimeout(1000)

    // Adjust Tone Strip (Warmth +1.5dB)
    const warmthDial = page.getByTestId('tone-warmth')
    await warmthDial.focus()
    await page.keyboard.press('ArrowUp')
    await page.keyboard.press('ArrowUp')

    // 6. Test live L/R Compare playback transport advancement
    console.log('[e2e] step 6: playback with L/R Compare')
    await page.getByTestId('btn-lr-compare').click()
    await expect(page.getByTestId('btn-lr-compare')).toHaveAttribute('aria-pressed', 'true')
    await page.getByTestId('btn-rtz').click()
    await page.getByTestId('btn-play').click()
    await page.waitForTimeout(500)
    const tcText = await page.getByTestId('timecode-display').innerText()
    expect(tcText).not.toBe('00:00.00')
    await page.getByTestId('btn-stop').click()

    // 7. Save & Reopen `.inton` project file (verifying +12 st noteOverrides persist and L/R Compare clears cleanly!)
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

    // Reopen saved `.inton` project and verify clip + note override restore intact and L/R Compare resets to OFF!
    await electronApp.evaluate(({ dialog }, targetPath) => {
      dialog.showOpenDialog = (async () => ({
        canceled: false,
        filePaths: [targetPath],
      })) as typeof dialog.showOpenDialog
    }, projectSavePath)

    await page.getByTestId('btn-open').click()
    await expect(page.getByTestId('timeline-clip')).toHaveCount(1, { timeout: 10_000 })
    await expect(page.getByTestId('btn-reset-notes')).toBeVisible({ timeout: 5000 })
    await expect(page.getByTestId('btn-lr-compare')).toHaveAttribute('aria-pressed', 'false')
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

    // Emit `open-file` again and accept Discard Changes -> clip + C5 note override restore cleanly!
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

    // 8. Export Stereo WAV WITH L/R Compare toggled ON — verify BOTH L and R channels land on tuned C5 (72.00)
    //    (proves both wide +12 st octave shift AND that live L/R Compare never contaminates exported stereo WAVs!)
    console.log('[e2e] step 8: export WAV while L/R Compare active')
    await page.getByTestId('btn-lr-compare').click()
    await expect(page.getByTestId('btn-lr-compare')).toHaveAttribute('aria-pressed', 'true')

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

    console.log('[e2e] step 8c: decoding WAV + running YIN on BOTH L and R channels')
    const exportedBytes = new Uint8Array(readFileSync(exportWavPath))
    const decoded = decodeWav(exportedBytes)
    expect(decoded.channels.length).toBe(2)
    expect(decoded.sampleRate).toBe(48000)

    const clipEndSample = Math.min(decoded.channels[0].length, Math.round(1.5 * decoded.sampleRate))
    for (let ch = 0; ch < 2; ch++) {
      const chData = decoded.channels[ch]
      let peak = 0
      let nonFiniteCount = 0
      for (let i = 0; i < chData.length; i++) {
        const s = chData[i]
        if (!Number.isFinite(s)) nonFiniteCount++
        const a = Math.abs(s)
        if (a > peak) peak = a
      }
      expect(nonFiniteCount).toBe(0)
      expect(peak).toBeGreaterThan(0.05)

      const yin = analyzeYin(chData.subarray(0, clipEndSample), decoded.sampleRate)
      const voicedMidis: number[] = []
      const startFrame = Math.floor(yin.rawMidi.length * 0.25)
      const endFrame = Math.floor(yin.rawMidi.length * 0.75)
      for (let i = startFrame; i < endFrame; i++) {
        if (yin.voiced[i] === 1 && Number.isFinite(yin.rawMidi[i])) {
          voicedMidis.push(yin.rawMidi[i])
        }
      }
      expect(voicedMidis.length).toBeGreaterThan(20)

      // Input was 59.55 (-45c C4), overridden +12 st to C5 (72.00) -> BOTH L and R channels must land on C5 within ±20c!
      const medMidi = median(voicedMidis)
      const errorCentsFromC5 = Math.abs(medMidi - 72.0) * 100
      console.log(
        `[e2e] exported ch${ch} median MIDI=${medMidi.toFixed(3)}, error from C5(72.0)=${errorCentsFromC5.toFixed(1)}c`,
      )
      expect(errorCentsFromC5).toBeLessThan(20)
    }

    // A clean saved session still needs a close prompt during a new take.
    await page.getByTestId('btn-rtz').click()
    await page.getByTestId('btn-record').click()
    await page.waitForTimeout(800)
    const closeOptions = await electronApp.evaluate(({ BrowserWindow, dialog }) => {
      const buttons: string[] = []
      dialog.showMessageBox = (async (_win: unknown, options: { buttons?: string[] }) => {
        buttons.push(...(options.buttons ?? []))
        return { response: 1, checkboxChecked: false }
      }) as typeof dialog.showMessageBox
      BrowserWindow.getAllWindows()[0].close()
      return buttons
    })
    expect(closeOptions).toContain('Stop and Save')
    const closed = page.waitForEvent('close', { timeout: 10_000 })
    await electronApp.evaluate(({ BrowserWindow, dialog }) => {
      dialog.showMessageBox = (async () => ({ response: 2, checkboxChecked: false })) as typeof dialog.showMessageBox
      BrowserWindow.getAllWindows()[0].close()
    })
    await closed
    const savedOnClose = readStoreZip(new Uint8Array(readFileSync(projectSavePath)))
    const newAudio = [...savedOnClose.keys()].find((key) => key.endsWith('.wav') && !zipEntries.has(key))
    expect(newAudio).toBeTruthy()
    expect(decodeWav(savedOnClose.get(newAudio!)!).channels[0].length).toBeGreaterThan(1000)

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
    if (electronApp.process().exitCode === null) await electronApp.close().catch(() => undefined)
  }
})

test('End-to-end Electron multi-file MP3 stem import, auto-classification, track toggle, vocal pitch edit, and stereo MP3 export', async () => {
  const electronApp = await electron.launch({
    args: [
      resolve(process.cwd(), 'out/main/index.js'),
      '--no-sandbox',
      '--disable-gpu',
      '--mute-audio',
      '--autoplay-policy=no-user-gesture-required',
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
    await page.setViewportSize({ width: 1080, height: 680 })

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text())
      }
    })
    page.on('pageerror', (err) => {
      pageErrors.push(String(err))
    })

    await page.waitForSelector('[data-testid="inton-app"]', { timeout: 15_000 })

    // 1. Open Import Stems modal at 1080x680 and verify AI splitters guide is visible and fits viewport
    await page.getByTestId('btn-import').click()
    await expect(page.getByTestId('import-stems-modal')).toBeVisible()
    await expect(page.getByTestId('import-ai-tools-guide')).toBeVisible()
    await expect(page.getByTestId('stem-tool-uvr5')).toBeVisible()
    await expect(page.getByTestId('stem-tool-demucs')).toBeVisible()
    await expect(page.getByTestId('stem-tool-bandlab')).toBeVisible()

    // Stub native open dialog to return BOTH MP3 stems (backing first to verify vocal-first ordering)
    await electronApp.evaluate(
      ({ dialog }, paths) => {
        dialog.showOpenDialog = (async () => ({
          canceled: false,
          filePaths: paths,
        })) as typeof dialog.showOpenDialog
      },
      [backingStemMp3Path, vocalStemMp3Path],
    )

    await page.getByTestId('import-choose-files').click()
    await expect(page.getByTestId('import-staged-list')).toBeVisible()
    // Row 0 is DemoTrack_(No_Vocals).mp3 -> BACK; Row 1 is DemoTrack_Vocals.mp3 -> VOCAL
    await expect(page.getByTestId('import-staged-backing-0')).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByTestId('import-staged-vocal-1')).toHaveAttribute('aria-pressed', 'true')
    await page.screenshot({ path: join(screenshotDir, 'e2e_import_stems_modal.png') })

    // 2. Confirm multi-stem import -> appends 2 tracks (4 total), vocal first, Pitch OFF by default
    await page.getByTestId('import-modal-confirm').click()
    await expect(page.getByTestId('import-stems-modal')).toBeHidden({ timeout: 15_000 })
    await expect(page.getByTestId('timeline-clip')).toHaveCount(2, { timeout: 10_000 })

    // Track 2 (index 2) is appended Vocal stem (VOX); Track 3 (index 3) is appended Backing stem (BG)
    await expect(page.getByTestId('track-kind-2')).toHaveText('VOX')
    await expect(page.getByTestId('track-kind-3')).toHaveText('BG')

    // Pitch Correction defaults to OFF on the newly selected vocal stem
    await expect(page.getByTestId('pitch-enabled-toggle')).toHaveAttribute('aria-pressed', 'false')

    // 3. Verify manual TrackHeader VOX/BG toggle works and round-trips
    await page.getByTestId('track-kind-3').click()
    await expect(page.getByTestId('track-kind-3')).toHaveText('VOX')
    await page.getByTestId('track-kind-3').click()
    await expect(page.getByTestId('track-kind-3')).toHaveText('BG')

    // Re-select vocal stem track and enable Pitch Correction
    await page.getByTestId('track-header-2').click()
    await page.getByTestId('pitch-enabled-toggle').click()
    await expect(page.getByTestId('pitch-enabled-toggle')).toHaveAttribute('aria-pressed', 'true')
    await page.waitForTimeout(800)

    // 4. Open Export modal, switch to MP3 (320 kbps), and export stereo remix to MP3
    await electronApp.evaluate(({ dialog }, targetPath) => {
      dialog.showSaveDialog = (async () => ({
        canceled: false,
        filePath: targetPath,
      })) as typeof dialog.showSaveDialog
    }, exportMp3Path)

    await page.getByTestId('btn-export').click()
    await expect(page.getByTestId('export-modal')).toBeVisible()
    await page.getByTestId('export-format-mp3').click()
    await expect(page.getByTestId('export-format-mp3')).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByTestId('export-mp3-320')).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByTestId('export-filename')).toHaveValue(/\.mp3$/i)
    await page.screenshot({ path: join(screenshotDir, 'e2e_export_mp3_modal.png') })

    await page.getByTestId('export-confirm').click()
    await expect(page.getByTestId('export-modal')).toBeHidden({ timeout: 25_000 })

    await expect
      .poll(() => existsSync(exportMp3Path), { timeout: 10_000 })
      .toBe(true)

    const mp3Bytes = new Uint8Array(readFileSync(exportMp3Path))
    expect(mp3Bytes.byteLength).toBeGreaterThan(20_000)
    // Verify valid MPEG-1 Layer III frame sync in exported MP3
    let foundSync = false
    for (let i = 0; i + 1 < mp3Bytes.length; i++) {
      if (mp3Bytes[i] === 0xff && (mp3Bytes[i + 1] & 0xfe) === 0xfa) {
        foundSync = true
        break
      }
    }
    expect(foundSync).toBe(true)

    // Decode exported MP3 in Chromium Web Audio and verify stereo channels, duration, and both stems' energy
    const mp3Analysis = await page.evaluate(async (rawBytes: number[]) => {
      const ctx = new AudioContext()
      try {
        const u8 = new Uint8Array(rawBytes)
        const decoded = await ctx.decodeAudioData(u8.buffer.slice(0))
        const sr = decoded.sampleRate
        const start = Math.floor(0.3 * sr)
        const end = Math.min(decoded.length, Math.floor(1.7 * sr))
        const len = Math.max(1, end - start)

        // Normalized single-bin DFT magnitude via Goertzel algorithm
        const toneMag = (samples: Float32Array, freqHz: number): number => {
          const omega = (2 * Math.PI * freqHz) / sr
          const coeff = 2 * Math.cos(omega)
          let s1 = 0
          let s2 = 0
          for (let i = start; i < end; i++) {
            const s0 = samples[i] + coeff * s1 - s2
            s2 = s1
            s1 = s0
          }
          const power = s1 * s1 + s2 * s2 - coeff * s1 * s2
          return (2 * Math.sqrt(Math.max(0, power))) / len
        }

        const chL = decoded.getChannelData(0)
        const chR = decoded.numberOfChannels >= 2 ? decoded.getChannelData(1) : chL

        let peakL = 0
        let peakR = 0
        let nonFinite = 0
        for (let i = 0; i < decoded.length; i++) {
          if (!Number.isFinite(chL[i]) || !Number.isFinite(chR[i])) nonFinite++
          const aL = Math.abs(chL[i])
          const aR = Math.abs(chR[i])
          if (aL > peakL) peakL = aL
          if (aR > peakR) peakR = aR
        }

        const bandPeak = (samples: Float32Array, minHz: number, maxHz: number, stepHz = 0.5): number => {
          let best = 0
          for (let f = minHz; f <= maxHz + 1e-6; f += stepHz) {
            const m = toneMag(samples, f)
            if (m > best) best = m
          }
          return best
        }

        return {
          numberOfChannels: decoded.numberOfChannels,
          duration: decoded.duration,
          peakL,
          peakR,
          nonFinite,
          // Vocal stem (59.55 MIDI -> ~258.6 Hz @ 55% strength, with formant energy at 3x ~776 Hz)
          vocalF0L: bandPeak(chL, 254, 263),
          vocalF0R: bandPeak(chR, 254, 263),
          vocalFormantL: bandPeak(chL, 760, 792, 1.0),
          vocalFormantR: bandPeak(chR, 760, 792, 1.0),
          // Backing stem: L = 130.81 Hz (C3), R = 196.00 Hz (G3), off-band reference = 165.00 Hz
          backingL_130: toneMag(chL, 130.81),
          backingL_196: toneMag(chL, 196.0),
          backingR_130: toneMag(chR, 130.81),
          backingR_196: toneMag(chR, 196.0),
          noiseL: toneMag(chL, 165.0),
          noiseR: toneMag(chR, 165.0),
        }
      } finally {
        await ctx.close().catch(() => undefined)
      }
    }, Array.from(mp3Bytes))

    console.log('[e2e] decoded MP3 analysis:', JSON.stringify(mp3Analysis))
    expect(mp3Analysis.numberOfChannels).toBe(2)
    // 2.0s stems + 1.5s reverb tail -> ~3.5s
    expect(mp3Analysis.duration).toBeGreaterThan(3.0)
    expect(mp3Analysis.duration).toBeLessThan(4.2)
    expect(mp3Analysis.nonFinite).toBe(0)
    expect(mp3Analysis.peakL).toBeGreaterThan(0.1)
    expect(mp3Analysis.peakR).toBeGreaterThan(0.1)

    // Both stems present in the stereo MP3 mix:
    // 1. Vocal stem fundamental + formant harmonic strong on both channels
    expect(mp3Analysis.vocalF0L).toBeGreaterThan(Math.max(0.02, mp3Analysis.noiseL * 5))
    expect(mp3Analysis.vocalF0R).toBeGreaterThan(Math.max(0.02, mp3Analysis.noiseR * 5))
    expect(mp3Analysis.vocalFormantL).toBeGreaterThan(Math.max(0.05, mp3Analysis.noiseL * 10))
    expect(mp3Analysis.vocalFormantR).toBeGreaterThan(Math.max(0.05, mp3Analysis.noiseR * 10))
    // 2. Stereo backing stem: 130.81 Hz dominant on Left, 196.00 Hz dominant on Right
    expect(mp3Analysis.backingL_130).toBeGreaterThan(Math.max(0.02, mp3Analysis.noiseL * 5))
    expect(mp3Analysis.backingL_130).toBeGreaterThan(mp3Analysis.backingL_196 * 3)
    expect(mp3Analysis.backingR_196).toBeGreaterThan(Math.max(0.02, mp3Analysis.noiseR * 5))
    expect(mp3Analysis.backingR_196).toBeGreaterThan(mp3Analysis.backingR_130 * 3)

    expect(pageErrors).toEqual([])
    expect(consoleErrors).toEqual([])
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
    if (electronApp.process().exitCode === null) await electronApp.close().catch(() => undefined)
  }
})

