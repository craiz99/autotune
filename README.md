# Inton

**Inton** is a minimalist macOS vocal DAW built with a Swiss International Typographic Style / Dieter Rams Braun interface and a pure TypeScript DSP engine (zero native C++ / `node-gyp` build dependencies).

It combines multi-track vocal recording and backing-track playback with non-destructive **subtle, formant-preserving pitch correction** (TD-PSOLA + FFT-YIN + edge-preserving bilateral smoothing), musical **added vibrato** (delayed onset bloom on sustained notes with natural-vibrato ducking), a clean per-track **Vocal Tone Channel Strip**, single-file `.inton` project persistence, and 16/24-bit Stereo WAV mixdown export.

---

## Prerequisites (macOS)

- **macOS 12 (Monterey) or later** — Apple Silicon (`arm64`) or Intel (`x64`)
- **Node.js 20+** and **npm 10+**
- **Zero C++ / `node-gyp` compilation required for `npm run dev`** — all DSP, WAV encoding, and `.inton` archive logic is pure TypeScript.
- **Packaging (`npm run build:mac`)** invokes Apple's `codesign` utility (included with Xcode Command Line Tools; install via `xcode-select --install` if not already present).

---

## Quick Start (Local Development)

```bash
git clone https://github.com/craiz99/autotune.git autotune
cd autotune
npm install
npm run dev
```

> **npm 12 / `ignore-scripts` note**: `electron` and `esbuild` download their platform binaries via npm `postinstall` lifecycle scripts. If your environment disables lifecycle scripts (for example npm 12 defaults or `npm_config_ignore_scripts=true`), run `npm install --ignore-scripts=false` or complete binary setup manually:
> ```bash
> node node_modules/esbuild/install.js && node node_modules/electron/install.js
> ```

### First-Run Mic Notes in Dev Mode
- When running `npm run dev`, macOS grants microphone access to the parent host process (**Terminal**, **iTerm2**, or **VS Code**). Accept the macOS Microphone prompt when it appears.
- Open macOS **Control Center → Mic Mode** while recording and make sure it is set to **Standard** (not *Voice Isolation* or *Wide Spectrum*), which can otherwise suppress vocal harmonics and singing formants.

---

## Try It Immediately — Built-In Demo Take

You can audition Inton's subtle pitch correction, added vibrato, and tone strip right away without plugging in a microphone:

1. Click **`DEMO`** in the top bar (or press **`⇧⌘D`**). Inton synthesizes a realistic formant vocal phrase (with gentle pitch drift and a sustained final note) alongside a warm stereo backing pad, pre-configured with **`65% STRENGTH`**, **`25¢ ADD VIB`**, **`HPF 80 Hz`**, **`25% COMPRESS`**, and **`18% ROOM`**.
2. Press **`Space`** to play.
3. In **`01 / PITCH CORRECTION`**:
   - Switch between **`CHROMATIC`**, **`SCALE`** (`C Major`), and **`CUSTOM`** note tiles.
   - Sweep **`STRENGTH`** (starts at `65%` — compare subtle polish vs. `85%` tighter lock) and **`GLIDE`** (`80 ms`), and toggle **`A/B BYPASS`** to hear the difference.
   - Adjust **`ADD VIB`** (starts at `25¢` — try `0¢` vs. `25–35¢`) and notice how vibrato blooms organically on the held final note after `220 ms` (`ONSET`) without creating pitch steps on faster notes.
4. In **`02 / TONE STRIP`**, audition the active **`HPF 80 Hz`**, **`25% COMPRESS`**, and **`18% ROOM`** settings, try dialing **`+2.0 dB WARMTH`** / **`+2.0 dB AIR`** or toggling **`A/B BYPASS`**, and click **`EXPORT WAV`** (**`⌘E`**) to render a normalized 24-bit stereo WAV.

---

## Building a Local macOS `.app` & `.dmg`

Inton builds and signs cleanly on your Mac with **no paid Apple Developer certificate** required (`scripts/adhoc-sign.mjs` invokes Apple's `codesign` from Xcode Command Line Tools to perform strict inside-out ad-hoc signing during `afterPack` so Apple Silicon AMFI launches the app cleanly):

```bash
# Build BOTH Apple Silicon (arm64) and Intel (x64) bundles & DMGs
npm run build:mac

# Or build a single architecture explicitly (faster for local use)
npm run build:mac:arm64   # Apple Silicon -> dist/mac-arm64/Inton.app
npm run build:mac:x64     # Intel         -> dist/mac/Inton.app
```

Outputs are created in `dist/`:
- Apple Silicon: `dist/mac-arm64/Inton.app` and `dist/Inton-1.0.0-arm64.dmg`
- Intel: `dist/mac/Inton.app` and `dist/Inton-1.0.0.dmg`

### Optional: Verify Signature & Troubleshoot macOS Mic Permissions (TCC)

Replace `dist/mac-arm64/Inton.app` with `dist/mac/Inton.app` on Intel Macs:

```bash
# Verify the inside-out ad-hoc code signature
codesign -dvv dist/mac-arm64/Inton.app
codesign --verify --strict --verbose=2 dist/mac-arm64/Inton.app

# If macOS Gatekeeper flags a copied unsigned bundle, clear quarantine attributes
xattr -cr dist/mac-arm64/Inton.app

# If you rebuild a packaged Inton.app and macOS streams silence even though
# Microphone is enabled in System Settings (stale cdhash in TCC), reset & relaunch:
tccutil reset Microphone com.inton.daw
```

> **Note on TCC scope**: `tccutil reset Microphone com.inton.daw` resets Microphone permissions for the **packaged `Inton.app`**. During **`npm run dev`**, macOS attributes Microphone permissions to the parent host app (**Terminal**, **iTerm2**, or **VS Code**), which can be managed under **System Settings → Privacy & Security → Microphone**.
>
> Inton's in-app **`MIC`** diagnostics popover automatically detects stale digital-zero streams, Bluetooth HFP low-sample-rate microphones, and wrong USB interface channels (offering a 1-click **"Switch to Ch X"** button) as well as direct **Open System Settings** and **Relaunch Inton** controls.

---

## Scripts & Testing

```bash
npm run typecheck   # Strict TypeScript check (main, preload, renderer, DSP, tests)
npm test            # Vitest Layer 1 + Layer 2 DSP, codec, music theory & store tests
npm run build       # Production Electron + Vite build + worker/worklet verification
npm run test:e2e    # Playwright real Electron fake-mic end-to-end audio & export tests
```

---

## macOS Hardware Checklist

- **Headphones recommended**: Inton intentionally mutes live mic monitoring to speakers (`GainNode(0)`) to prevent feedback; wear wired headphones when recording over a backing track.
- **Built-in MacBook Mic**: Works out of the box at native CoreAudio sample rate (48 kHz mono unity gain).
- **USB Audio Interfaces (Focusrite Scarlett, Audient, Universal Audio, etc.)**: Open the **`MIC`** popover, select your interface, and choose the discrete input channel (`Channel 1`, `Channel 2`, … or `Ch 1 + 2 Mix`).
- **AirPods / Bluetooth Headsets**: macOS switches Bluetooth headsets into low-bandwidth 16 kHz HFP mode when their mic is active. Inton warns you in the **`MIC`** popover — prefer wired headphones or your Mac's built-in / USB microphone for recording.

---

## Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| **`Space`** | Play / Pause (or Stop Recording) |
| **`R`** | Start / Stop Recording on armed track |
| **`S`** | Split selected clip at playhead |
| **`M`** | Mute / Unmute selected track |
| **`Delete` / `Backspace`** | Delete selected clip |
| **`⌘Z` / `Ctrl+Z`** | Undo |
| **`⇧⌘Z` / `Ctrl+Shift+Z`** | Redo |
| **`⌘N` / `Ctrl+N`** | New Project |
| **`⌘O` / `Ctrl+O`** | Open `.inton` Project |
| **`⌘S` / `Ctrl+S`** | Save `.inton` Project (`⇧⌘S` for Save As) |
| **`⌘I` / `Ctrl+I`** | Import Audio File |
| **`⌘E` / `Ctrl+E`** | Export Stereo WAV |
| **`⇧⌘D` / `Ctrl+Shift+D`** | Load Built-In Demo Session |
| **`Shift + Drag`** (Dial) | 5× precision fine adjustment |
| **`Double-Click` / `⌥ + Click`** (Dial) | Reset dial to default value |
