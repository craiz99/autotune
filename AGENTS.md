# Inton — Agent Engineering Handbook

Minimalist macOS vocal DAW (Electron 33, React 19, Zustand 5, pure TypeScript DSP — zero native C++ / `node-gyp`). Read this before editing any module so subtle DSP, security, CoreAudio, and Swiss UI invariants never regress.

---

## 1. Architecture & Strict Module Boundaries

Enforce one-way dependencies across the six layers below:

### `src/dsp/` — Pure TypeScript Signal Processing
- Files: `fft.ts`, `yin.ts`, `pitchMarks.ts`, `noteSegmentation.ts`, `pitchContour.ts`, `tdPsola.ts`, `pitchPipeline.ts`, `impulseResponse.ts`, `demoVocalSynth.ts`.
- **Zero DOM, Web Audio, Electron, or Node imports.** May import only from `src/shared/`.
- Must stay 100% deterministic and directly Node-testable in Vitest.

### `src/shared/` — Cross-Process Domain & Binary Codecs
- Files: `types.ts`, `musicTheory.ts`, `wavCodec.ts`, `zipStore.ts`.
- Holds serializable types, music theory / pitch-hash / note-override canonicalization, 16/24-bit PCM WAV codec, and uncompressed STORE-ZIP `.inton` archive codec. Zero DOM, Node, or Electron imports.

### `src/main/` & `src/preload/` — Hardened Electron 33 Shell
- Files: `main/index.ts`, `main/protocol.ts`, `main/micPermissions.ts`, `main/ipcHandlers.ts`, `main/projectIO.ts`, `preload/index.ts`.
- **Sandbox defaults**: `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`. Preload compiles to a single CJS bundle (`out/preload/index.cjs`) with zero relative `require()` calls.
- **Privileged scheme (`inton://app`)**: Registered in `protocol.ts` and served with strict path-traversal protection and exact MIME types.
- **Mandatory pre-`whenReady()` ordering** in `src/main/index.ts`:
  1. `registerIntonScheme()`
  2. `app.requestSingleInstanceLock()`
  3. `app.on('open-file', ...)` (macOS Finder `.inton` launch)
  All three MUST execute **before** `app.whenReady()`.
- **WHATWG custom-scheme origin nuance**: Node's `new URL('inton://app').origin` evaluates to `'null'`. `isTrustedAppOrigin()` (`src/main/micPermissions.ts`) explicitly verifies `protocol === 'inton:'`, `hostname === 'app'`, and empty `port`/credentials, and rejects opaque `'null'` strings without falling through.
- **IPC sender validation**: Every `ipcMain.handle` channel in `INVOKE_CHANNELS` (`src/main/ipcHandlers.ts`) MUST call `assertTrustedSender(event)`, confirming `event.senderFrame === win.webContents.mainFrame` and a trusted origin (`IPC_CHANNELS.externalOpenRequest` is a main→renderer push channel).
- **Main exclusively owns filesystem paths**: NEVER accept raw file paths from the renderer. Use opaque transfer IDs (`openProject` -> `commitProjectOpen`) and the two-phase Finder `open-file` handshake (`consumePendingOpenFile` / `acceptExternalOpen(requestId)` / `rejectExternalOpen(requestId)`).

### `src/audio/` — Web Audio Runtime, Worker & Offline Export
- Files: `audioEngine.ts`, `audioBufferPool.ts`, `micInputManager.ts`, `metronome.ts`, `trackStrip.ts`, `offlineExport.ts`, `pitchWorker.ts`, `recorderWorklet.ts`.
- **`recorderWorklet.ts`**: Compiled via esbuild IIFE (`electron.vite.config.ts`) into a **zero-import** standalone file served at `/worklets/recorderWorklet.js`.
- **`pitchWorker.ts`**: ES-module Web Worker. `AudioEngine` tracks monotonic `keyRevisions` per `${trackId}:${assetId}` to drop stale worker results on rapid edits.
- **`MicInputManager`**: Ref-counted `'preview' | 'record'` stream leases, discrete multi-channel routing, Bluetooth HFP detection, and 2 s digital-zero diagnostics.
- **`offlineExport.ts`**: Renders normalized 16/24-bit Stereo WAV mixdowns via `OfflineAudioContext`.

### `src/store/` — Strictly Serializable Zustand State
- File: `dawStore.ts`.
- **NEVER** store `AudioBuffer`, `Float32Array`, Web Audio nodes, or pitch analysis results in Zustand (binary audio & analysis live in `AudioBufferPool` / `AudioEngine`).
- Wrap continuous drags in `beginTransaction()` / `commitTransaction()` / `cancelTransaction()` so Undo/Redo pushes one atomic snapshot.
- Maintains non-overlapping single-lane clips per track and ref-counted audio asset garbage collection.

### `src/renderer/` — Warm Matte Light Swiss UI
- Files: `index.html`, `main.tsx`, `App.tsx`, `utils/importAudio.ts`, `styles/tokens.css`, `styles/global.css`, `components/*` (`TopBar`, `Timeline`, `TrackHeader`, `ClipView`, `InspectorPanel`, `PitchInspector`, `PitchContourCanvas`, `NoteStrip`, `ToneStrip`, `Dial`, `MicPopover`, `ExportModal`, `StatusBanner`).
- High-frequency playhead, level meters, and scrub indicators update inside a **single `requestAnimationFrame` loop** reading mutable `audioEngine.telemetry` directly outside React renders.

---

## 2. Commands & Environment Gotchas

| Script | Action |
| :--- | :--- |
| `npm run dev` | Start Electron + Vite dev server with HMR |
| `npm run typecheck` | Strict `tsc --noEmit` on `tsconfig.node.json` and `tsconfig.web.json` |
| `npm test` | Run Vitest unit suites (`tests/dsp`, `tests/shared`, `tests/store`, `tests/audio`, `tests/main`) |
| `npm run test:watch` | Interactive Vitest watch mode |
| `npm run build` | Production `electron-vite build` + `scripts/verify-build.mjs` |
| `npm run build:web` | Standalone iPad / Web PWA bundle (`vite.web.config.ts` → `dist-web/`) |
| `npm run preview:ipad` | Serve `dist-web/` on LAN port 4173 for iPad preview |
| `npm run test:e2e` | Real Electron Playwright E2E suite (`tests/e2e/app.e2e.spec.ts`) |
| `npm run generate:icon` | Regenerate macOS `build/icon.png` / `build/icon.icns` & opaque iPad/PWA icons |
| `npm run install:mac` | 1-command native-arch `dir` build + safe atomic install to `/Applications/Inton.app` |
| `npm run build:mac` | Build both `arm64` and `x64` `.app` + `.dmg` bundles (macOS only) |
| `npm run build:mac:arm64` | Build Apple Silicon `.app` + `.dmg` (`--mac dmg dir --arm64 --publish=never`) |
| `npm run build:mac:x64` | Build Intel `.app` + `.dmg` (`--mac dmg dir --x64 --publish=never`) |

### Build & Install Gotchas
- **npm 12 / `ignore-scripts` caveat**: When lifecycle scripts are disabled, Electron and esbuild platform binaries will be missing. Bootstrap them explicitly:
  ```bash
  node node_modules/esbuild/install.js && node node_modules/electron/install.js
  ```
- **Post-build assertions (`scripts/verify-build.mjs`)**: Runs automatically at the end of `npm run build` and fails the build if:
  - Any of `out/main/index.js`, `out/preload/index.cjs`, `out/renderer/index.html`, `out/renderer/worklets/recorderWorklet.js` is missing.
  - `recorderWorklet.js` contains `import` or `require()`, or omits `registerProcessor`.
  - `out/preload/index.cjs` contains any relative `require('./...' | '../...')`.
  - `out/renderer/assets/` lacks a compiled `pitchWorker*.js` bundle.

### Linux Headless Playwright E2E Rules (`tests/e2e/app.e2e.spec.ts`)
- Always run `npm run build` first (Playwright launches `out/main/index.js`).
- Run under Xvfb (`DISPLAY=:99 npm run test:e2e` or `xvfb-run -a npm run test:e2e`).
- Always launch Electron with `--mute-audio` and pass a **16-bit signed PCM WAV** (`encodeWav([samples], 48000, 16)`) to `--use-file-for-fake-audio-capture`.
- **NEVER** pass `--alsa-output-device=null` — Chromium's audio clock races at ~200× real time and outputs silence.
- Stub native OS dialogs (`dialog.showSaveDialog`, `dialog.showOpenDialog`, `dialog.showMessageBox`) inside `electronApp.evaluate(...)` so headless runs never block on native file portals.

### Test Suite Layout (`tests/`)
- `tests/dsp/` — Node unit tests for YIN pitch tracking, note segmentation, contour & override math, and TD-PSOLA synthesis (`yin`, `noteSegmentation`, `pitchContour`, `tdPsola`).
- `tests/shared/` — Music theory, WAV codec, STORE-ZIP codec, and macOS/iPad PNG/ICNS icon format verification (`iconFormat.test.ts`).
- `tests/store/` — Zustand transaction Undo/Redo, clip non-overlap, override quantization, auto key-snapping, L/R compare lifecycle, and asset GC (`dawStore.test.ts`).
- `tests/audio/` — Pure audio mapping & channel routing assertions (`audioMapping.test.ts`).
- `tests/main/` — Main-process `.inton` path/symlink validation & external open guards.
- `tests/e2e/` — Real Electron fake-mic recording, pitch correction, L/R compare, zoomable editor, `.inton` save/open, `1080×680` fit, and WAV export pitch verification (`app.e2e.spec.ts`).

---

## 3. Non-Negotiable Engineering Invariants

### DSP (`src/dsp/` & `src/shared/musicTheory.ts`)
- **Scale-independent analysis**: `slowMidi` (edge-preserving bilateral filter) and `baseNotes` are computed **once** inside `analyzeAudio()` and cached on `PitchAnalysisResult`. Changing key, scale, strength, glide, vibrato, or overrides must never re-run YIN or note segmentation.
- **Decomposed manual note override**: Inside an overridden note segment, target shift is decomposed as:
  `(ov.targetMidi - noteMeanSlow) + strength * (noteMeanSlow - mSlow[k])`
  so coarse transposition applies faithfully even when `strength === 0`, while `strength` controls fine pitch tightening.
- **Pitch-shift safety clamp**: Total semitone delta passes through a piecewise-linear **`±15.0 st`** passthrough band with a C¹-smooth `tanh` shoulder asymptotically bounded to **`±18.0 st`** (`pitchContour.ts`), supporting full `C2–C6` (`MIDI 36–84`) vocal-range shifting.
- **TD-PSOLA wide-shift & Hann LUT invariants**: `HANN_LUT` (`src/dsp/tdPsola.ts`) allocates `HANN_LUT_SIZE + 2` entries with sentinel zeros. Keep single-epoch Hann radii (`0.6*ta..1.4*ta`) on downward shifts (never widen past `T_a` — causes `-12 st` spectral null); cap grain half-width toward `1.05 * T_s` + 25 Hz DC blocker only when `T_s < 0.75 * T_a`; scale RMS matching half-window to `max(10ms, 1.25 * segMaxTargetPeriod)` with `[0.30, 2.8]` clamp.
- **Sample-rate-invariant Room IR**: `generateRoomIR()` (`src/dsp/impulseResponse.ts`) normalizes energy via vocal-band **`[200, 3000] Hz` DFT RMS** with `ConvolverNode.normalize = false`, keeping wet level identical across 44.1 / 48 / 96 kHz.
- **Dry-bypass & override hashing**: `isDryPitchHash()` recognizes `'dry'`, `'dry:<mask>'`, and `'dry:<mask>:<ov>'`. `isPitchProcessingActive(params)` MUST return `true` whenever `noteOverrides.length > 0` (even if `strength === 0` and `addVibratoDepthCents === 0`), unless `enabled === false` or `bypassed === true`.

### Audio Engine, L/R Compare & Scrubbing (`src/audio/` & `src/store/`)
- **Live-only `L/R COMPARE` isolation**: `lrCompareTrackId` is non-undoable monitoring state that NEVER alters `isTrackAudible()` or offline WAV exports. `TrackStripGraph` routes Dry → `lrCompareInputL` and Wet → `lrCompareInputR` via `ChannelMergerNode(2)` with mono `Math.SQRT1_2` loudness matching and `setLrCompareMode(true)` bypassing pan/room/compressor cleanly; live pitch edits hot-swap ONLY `'lr-wet'`.
- **Subpath-safe worklet URL & iPadOS Web Audio**: Resolve `recorderWorklet.js` via `new URL('./worklets/recorderWorklet.js', document.baseURI)` (never hardcode root `/worklets/...`); call `unlockAudioSync()` on gesture entry points; gate destructive 150 ms CoreAudio watchdog rebuilds to Electron desktop (`window.intonApi`).
- **Zero-churn scrubbing**: Continuous timeline ruler, playhead handle, and Pitch Editor mini-ruler drags MUST go through `beginScrub()` -> `scrubTo(sec)` -> `endScrub()` — zero React re-renders and zero Web Audio node churn during pointer move; commit final seek/playback state once on `endScrub()`.
- **Deferred node disconnect**: Call `.disconnect()` inside `onended` handlers rather than synchronously while fade-out ramps are still active, preventing audio clicks.
- **Metronome bucket isolation**: Keep `countInNodes` and `loopNodes` in separate sets (`src/audio/metronome.ts`) so stopping playback or ending count-in never cuts off active clicks in the other bucket.
- **Millisecond override quantization**: `clearTrackNoteOverride` and `resetClipNoteOverrides` (`src/store/dawStore.ts`) MUST quantize timestamps with `Math.round(x * 1000) / 1000` to match `canonicalizeNoteOverrides()` exactly.

### macOS Microphone, Security & Packaging (`src/main/`, `scripts/`, `electron-builder.yml`)
- **Inside-out `afterPack` ad-hoc signing**: `scripts/adhoc-sign.mjs` runs in `afterPack` — **NEVER** move it to `afterSign` while `mac.identity: null` (electron-builder skips `afterSign`). Sign deepest-first inside-out, **NEVER** pass `--deep` when signing, and **ALWAYS** verify with `codesign --verify --deep --strict`.
- **Electron 33 media permission APIs**: In `src/main/micPermissions.ts`, `setPermissionRequestHandler` inspects `details.mediaTypes` (plural array — every entry must be `'audio'`), while `setPermissionCheckHandler` inspects `details.mediaType` (singular `'audio' | 'unknown'`). Always deny camera/video and `setDevicePermissionHandler(() => false)`.
- **Discrete 8-channel CoreAudio**: Request `channelCount: { ideal: 8 }` and set `channelInterpretation = 'discrete'` so multi-input USB interfaces (Scarlett, Audient, UA) expose discrete channels 1–8 without downmix.
- **150 ms CoreAudio watchdog**: `AudioEngine` monitors `AudioContext.currentTime` progress over 150 ms on Electron desktop to catch wedged macOS audio clocks.
- **Strict split Prod/Dev CSP**: Configured in `src/main/index.ts` (while `src/main/protocol.ts` intentionally omits any restrictive `Permissions-Policy` header, which breaks `getUserMedia` on custom schemes).
- **TCC `cdhash` on rebuild**: Rebuilding an ad-hoc signed `Inton.app` changes its `cdhash`; if macOS records digital zeros despite Microphone being enabled in System Settings, run `tccutil reset Microphone com.inton.daw` and relaunch.
- **Finder `.inton` two-phase open**: Main queues external open paths, validates `.inton` on both raw and `fs.realpath` resolved paths, checks dirty-project confirmation via native dialog only after renderer accepts `requestId`, and defers committing `activeProjectPath` until `commitProjectOpen` succeeds so failed or rejected opens never hijack `Cmd+S`.
- **Safe standalone install (`scripts/install-mac.mjs`)**: Detects native arch under Rosetta (`sysctl -n hw.optional.arm64`), builds the fast `dir` target, checks `pgrep` before sending `osascript` quit (avoiding Finder *"Where is Inton?"* popups and unsaved-changes hangs), stages on the same volume via `ditto --rsrc` + `xattr -cr` + `codesign --verify --deep --strict`, and swaps atomically with backup rollback.
- **App icon & Finder UTI**: `build/icon.png` (1024×1024 RGBA, 824×824 Apple HIG squircle with 100 px transparent margin), `build/icon.icns` (all 8 PNG chunks: `ic11, ic12, ic07, ic08, ic13, ic09, ic14, ic10`), and opaque full-bleed iPad/PWA icons (`src/renderer/public/apple-touch-icon.png`, `icon-192.png`, `icon-512.png`) are generated by `npm run generate:icon`; `.inton` files bind via `UTExportedTypeDeclarations` (`com.inton.project`).

---

## 4. Swiss Design System & UX Guardrails

- **Token discipline**: Use `src/renderer/styles/tokens.css` exclusively (never scatter raw hex colors):
  - Warm Matte Light palette: `#F4F3EE` canvas, `#FFFFFF` surface, `#141413` primary ink, **WCAG AA `#66645C` muted ink**.
  - **Single functional accent**: Swiss Red `#D92B2B` (record arm, playhead, manual overrides, destructive triggers).
  - **Zero drop shadows** (`box-shadow: none`); use crisp 1 px architectural hairlines (`#D4D2C9` / `#B8B5AA`).
  - Numerics use `font-variant-numeric: tabular-nums` (`--font-mono`) and strict SI unit casing (`80 Hz`, `48 kHz`, `dB`, `ms`, `st`).
- **`1080×680` fit guarantee**: The entire workspace MUST fit cleanly at `1080×680` with zero clipped controls — including the expanded Pitch Editor header with `OVERRIDE` and `RESET`.
- **`Dial` (`src/renderer/components/Dial.tsx`)**: Use incremental pointer deltas so toggling `Shift` (5× fine drag) mid-drag never jumps, and clean up open undo transactions on unmount.
- **Keyboard focus guards**:
  - `isEditableTarget()` (`src/renderer/App.tsx`) allows global transport/edit shortcuts when `<input type="range">` has focus; only text inputs, `<textarea>`, `<select>`, and `contentEditable` block them.
  - `PitchContourCanvas` MUST call `e.stopPropagation()` on `Backspace` / `Delete` when resetting a focused note override so the keystroke never bubbles to delete the selected audio clip.
- **Timeline lead-in math**: All ruler ticks, clip positions, playhead coordinates, and pointer-to-time scrub conversions MUST include `TIMELINE_LEAD_IN_PX` consistently (`src/renderer/components/Timeline.tsx`).

---

## 5. Definition of Done Checklist

- [ ] Strict layer boundaries intact (`src/dsp` & `src/shared` pure; no binary data in Zustand; main owns all filesystem paths).
- [ ] Regression tests added/updated for any DSP, store, IPC, codec, icon, or packaging change.
- [ ] `npm run typecheck` passes with 0 errors (`tsconfig.node.json` & `tsconfig.web.json`).
- [ ] `npm test` passes 100% of Vitest suites.
- [ ] `npm run build` passes including `scripts/verify-build.mjs`.
- [ ] `node --check scripts/*.mjs` passes if any build/install/icon script changed.
- [ ] `npm run test:e2e` passes under Xvfb with 0 console/page errors and verified `1080×680` layout fit.
