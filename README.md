# Inton

**Inton** is a minimalist macOS vocal DAW built with a Swiss International Typographic Style / Dieter Rams Braun interface and a pure TypeScript DSP engine (zero native C++ / `node-gyp` build dependencies).

It combines multi-track vocal recording and backing-track playback with non-destructive **subtle, formant-preserving pitch correction** (TD-PSOLA + FFT-YIN + edge-preserving bilateral smoothing), an **Interactive Expandable Note-Target Pitch Editor** with direct semitone note dragging and reference-tone auditioning, musical **added vibrato** (delayed onset bloom on sustained notes with natural-vibrato ducking), a clean per-track **Vocal Tone Channel Strip**, single-file `.inton` project persistence, and 16/24-bit Stereo WAV mixdown export.

---

## Prerequisites (macOS)

- **macOS 12 (Monterey) or later** — Apple Silicon (`arm64`) or Intel (`x64`)
- **Node.js 20+** and **npm 10+**
- **Zero C++ / `node-gyp` compilation required for `npm run dev`** — all DSP, WAV encoding, and `.inton` archive logic is pure TypeScript.
- **Packaging & Standalone Install (`npm run install:mac` / `npm run build:mac`)** invoke Apple's `codesign` utility (included with Xcode Command Line Tools; install via `xcode-select --install` if not already present).

---

## Install Standalone Mac App (No Terminal Needed)

Install **Inton** directly as a native macOS app with its Swiss squircle icon — launch anytime from **Spotlight (`⌘Space` → `Inton`)**, your **Dock**, or by **double-clicking any `.inton` project file in Finder**, with no terminal open:

```bash
git clone https://github.com/craiz99/autotune.git autotune
cd autotune
npm install
npm run install:mac
```

What `npm run install:mac` does automatically:
- Detects your Mac's native architecture (`arm64` Apple Silicon or `x64` Intel, even when Node runs under Rosetta).
- Builds the production bundle and fast `dir` app package (skipping slow `.dmg` compression) with inside-out ad-hoc signing (`scripts/adhoc-sign.mjs` — no paid Apple Developer certificate required).
- Safely stages and atomically installs **`/Applications/Inton.app`** (automatically falling back to `~/Applications/Inton.app` if `/Applications` is not writable), registers LaunchServices for `.inton` Finder double-click, and launches **Inton**.

Useful installer options:

```bash
npm run install:mac -- --no-launch            # Install without launching Inton afterward
npm run install:mac -- --dir ~/Applications   # Install to a custom folder
npm run install:mac -- --arch arm64           # Override architecture (arm64 or x64)
npm run install:mac -- --force-quit           # Force-quit a running Inton.app if needed
```

> **Re-installing after pulling updates**: Every local ad-hoc rebuild changes `Inton.app`'s code-directory hash (`cdhash`). If macOS streams silence after reinstalling even though Microphone is enabled in System Settings, reset TCC once and relaunch:
> ```bash
> tccutil reset Microphone com.inton.daw
> ```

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

You can audition Inton's subtle pitch correction, interactive note-target editing, added vibrato, and tone strip right away without plugging in a microphone:

1. Click **`DEMO`** in the top bar (or press **`⇧⌘D`**). Inton synthesizes a realistic formant vocal phrase (with gentle pitch drift and a sustained final note) alongside a warm stereo backing pad, pre-configured with **`65% STRENGTH`**, **`25¢ ADD VIB`**, **`HPF 80 Hz`**, **`25% COMPRESS`**, and **`18% ROOM`**.
2. Press **`Space`** to play.
3. In **`01 / PITCH`**:
   - Click **`L/R`** / **`L/R COMPARE`** (put on headphones!) to hear your original dry vocal in the **Left** speaker and the pitch-corrected vocal in the **Right** speaker side-by-side (`L: RAW · R: TUNED`) without affecting exported stereo WAVs.
   - Change the **Project Key** or **Scale** in the top bar — active vocal tracks following the project key automatically snap to the new scale immediately.
   - Click **`EXPAND`** in the top-right corner of the Pitch Editor to open the spacious **full-width Pitch Editor** (with a **`01 / PITCH` | `02 / TONE`** tab bar, **`H-ZOOM`** `1×–8×`, **`V-ZOOM`** `1×–3×`, trackpad pinch / `⌘+Scroll` zoom, and an overview scrollbar).
   - Hover over any detected note block to inspect the live **`SUNG → AIM`** pitch and cents readout.
   - Drag any note block up or down across the full vocal range (**`C2–C6`**, up to **`±15 st`** per note with smooth edge auto-scrolling) — Inton plays a soft reference pitch tone as you cross semitones and highlights overridden notes in Swiss Red.
   - Double-click an overridden note (or press **`Backspace`** / **`Delete`** while focused) to return it to auto-scale, or click **`RESET (N)`** to reset all manual overrides for the inspected clip.
   - Switch between **`CHROMATIC`**, **`SCALE`** (`C Major`), and **`CUSTOM`** note tiles, sweep **`STRENGTH`** and **`GLIDE`**, adjust **`ADD VIB`**, and toggle **`A/B BYPASS`** to hear the difference.
4. **Scrub effortlessly** anywhere in your take:
   - Drag the red playhead handle on the timeline ruler (with a live floating timecode pill), click/drag anywhere along the bar ruler, click any empty lane space to select and seek, or scrub directly across the Pitch Editor's **Mini Scrub Ruler** to jump straight to a note.
5. **Stack vocal & audio layers**:
   - Click **`+ VOCAL`** directly below your tracks (or **`+`** in the **`LAYERS`** header / press **`⇧⌘N`**) to create, select, and auto-arm a new vocal layer in one undoable step, ready to record harmonies immediately.
   - Click **`+ AUDIO`** (or drag-and-drop any audio file onto the window) to import a backing track or stem onto a new layer.
6. In **`02 / TONE STRIP`**, audition **`HPF 80 Hz`**, **`25% COMPRESS`**, and **`18% ROOM`**, try dialing **`+2.0 dB WARMTH`** / **`+2.0 dB AIR`** or toggling **`A/B BYPASS`**, and click **`EXPORT WAV`** (**`⌘E`**) to render a normalized 24-bit stereo WAV.

---

## Run on iPhone, iPad & Any Browser (Zero-Install Web App)

Inton runs **100% client-side in the browser with no install required** alongside the macOS Electron app (`npm run build:web` → `dist-web/`):
- **iPhone-native Swiss UI** (portrait-first with thumb-zone Transport + `01 TRACKS / 02 PITCH / 03 TONE` workspaces, automatic landscape expansion, 108 px track rail, canvas-first Pitch Editor with `TUNING / SCALE & KEY` switcher, and bottom sheets for Project & Mic).
- **Automatic browser session recovery (IndexedDB)** so reloading or backgrounding iOS Safari never loses recorded takes, plus **iOS Share Sheet / Files** delivery for `.inton` archives and 16/24-bit Stereo WAV exports.
- **Offline-capable Service Worker** (`dist-web/sw.js`) and **automated GitHub Pages HTTPS deployment** (`.github/workflows/deploy-web.yml`) so Safari enables live microphone capture and `AudioWorklet` out of the box.

See **[docs/IPAD.md](docs/IPAD.md)** for full instructions covering zero-install HTTPS Web use (GitHub Pages, Tailscale Serve, Cloudflare Pages, Vercel), optional "Add to Home Screen", and native iOS/iPadOS Capacitor builds.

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
codesign --verify --deep --strict --verbose=2 dist/mac-arm64/Inton.app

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
npm run typecheck      # Strict TypeScript check (main, preload, renderer, DSP, tests)
npm test               # Vitest unit suites (DSP, codec, music theory, icon, store, audio & tests/main/)
npm run build          # Production Electron + Vite build + worker/worklet verification
npm run build:web      # Standalone iPad / Web PWA production bundle -> dist-web/
npm run preview:ipad   # Serve dist-web/ over local LAN (port 4173) for iPad preview
npm run test:e2e       # Playwright real Electron fake-mic end-to-end audio & export tests
npm run install:mac    # 1-command native-arch build & atomic install into /Applications/Inton.app
npm run generate:icon  # Regenerate macOS icon.png/icon.icns & opaque iPad/PWA icons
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
| **`R`** | Start / Stop Recording on armed layer |
| **`S`** | Split selected clip at playhead |
| **`M`** | Mute / Unmute selected layer |
| **`Delete` / `Backspace`** | Delete selected clip (or reset focused note in Pitch Editor) |
| **`←` / `→`** (Pitch Editor) | Select previous / next detected note block |
| **`↑` / `↓`** (Pitch Editor) | Nudge selected note target ±1 semitone (with reference tone) |
| **`Esc`** (Pitch Editor) | Cancel active note drag / clear note selection |
| **`←` / `→`** (Playhead Handle) | Scrub playhead ±0.5 s (`Shift + ←` / `→` for ±2 s) |
| **`Home`** (Playhead Handle) | Jump playhead to `00:00.00` |
| **`⇧⌘N` / `Ctrl+Shift+N`** | New auto-armed Vocal Layer |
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
