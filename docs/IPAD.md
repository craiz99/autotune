# Running Inton on iPhone, iPad & Any Browser (Zero-Install Web App)

Inton's entire audio engine — FFT-YIN pitch tracking, bilateral vocal contour, TD-PSOLA pitch shifting (`±15 st`), L/R Compare monitoring, Tone Strip, `.inton` project archive codec, and 16/24-bit WAV export — is 100% pure TypeScript + Web Audio with zero native C++ dependencies or backend servers.

You can use Inton on **iPhone, iPad, or any desktop browser** in three ways (while keeping the macOS Electron app untouched):

1. **Zero-Install Web App (Instant Browser Mode)** — open an HTTPS URL directly in iPhone/iPad Safari or Chrome with **no installation required**. Sessions auto-save locally in IndexedDB so tab reloads don't lose takes, and an offline Service Worker caches the app after first load.
2. **Optional Home Screen PWA ("Add to Home Screen")** — hides Safari chrome and respects iOS safe areas in both portrait and landscape.
3. **Native iOS / iPadOS App (Capacitor + Xcode)** — installs an `.ipa` directly over USB for TestFlight or offline disk launch.

---

## Option 1: Zero-Install Web App over HTTPS — Recommended

> **Important (iOS Safari Microphone Requirement):** Apple Safari only enables `getUserMedia` (microphone recording) and `AudioWorklet` on **HTTPS** origins (or `localhost`). Opening a plain `http://192.168.x.x:4173` LAN URL will play back audio and the Demo session, but Safari blocks microphone access until served over HTTPS.

### Automatic HTTPS via GitHub Pages (Included Workflow)
This repository includes `.github/workflows/deploy-web.yml`:
1. In your GitHub repository, open **Settings → Pages** and set **Source** to **GitHub Actions**.
2. Push to `main` (or trigger **Deploy Inton Web App** manually in the **Actions** tab).
3. Open the published `https://<user>.github.io/<repo>/` URL directly in **iPhone Safari**, **iPad Safari**, or any desktop browser — microphone capture, IndexedDB session recovery, and offline caching work immediately with zero install.

### Or Build & Host `dist-web/` Locally / Anywhere

```bash
npm install
npm run build:web
```

This creates and verifies a self-contained static bundle in `dist-web/` (including `index.html`, `manifest.webmanifest`, `sw.js`, opaque full-bleed `apple-touch-icon.png`, `worklets/recorderWorklet.js`, and the compiled pitch worker).

#### Method A — Instant Local HTTPS via Tailscale Serve (Best for Private Studio Use)
If both your Mac and iPhone/iPad run [Tailscale](https://tailscale.com/):
```bash
# Terminal 1: start the static preview server on your Mac
npm run preview:web

# Terminal 2: expose it over automatic HTTPS to your private Tailscale network
tailscale serve https / http://127.0.0.1:4173
```
Tailscale prints a private `https://<your-mac>.<tailnet>.ts.net/` URL reachable only by your devices, with a trusted HTTPS certificate so iPhone/iPad microphone capture works immediately.

#### Method B — Static HTTPS Hosting (Cloudflare Pages or Vercel)
Upload or deploy the `dist-web/` folder to any static HTTPS host:
- **Cloudflare Pages**: Drag & drop `dist-web/` in the Cloudflare Pages dashboard (or run `npx wrangler pages deploy dist-web --project-name inton`).
- **Vercel**: Run `npx vercel dist-web --prod`.

#### Method C — Quick LAN Preview (Playback / Demo Only, No Mic)
To preview the UI and Demo session quickly on local Wi-Fi without HTTPS:
```bash
npm run preview:web
```
Then open `http://<your-mac-lan-ip>:4173` in iPhone or iPad Safari.

### Optional: Add Inton to Your iPhone / iPad Home Screen
1. Open your HTTPS URL in **Safari** (works seamlessly in both **Portrait** and **Landscape** on iPhone).
2. Tap the **Share** button (square with upward arrow in the Safari toolbar).
3. Tap **Add to Home Screen** → **Add**.
4. Launch **Inton** from the Home Screen icon — it opens full-screen without Safari chrome and respects iOS safe areas.

### iPhone Layout Highlights
- **Portrait (`< 960 px`)**: Slim top bar (`INTON•`, live timecode, `KEY · BPM` chip, `MIC` sheet, `⋯` Project & Session sheet), full-stage center workspace (`01 TRACKS`, `02 PITCH`, `03 TONE`), and a thumb-zone bottom Transport Dock (`Undo/Redo`, `RTZ`, `Play/Pause`, Swiss Red `Record`, `OUT L/R` meter).
- **Landscape (`height ≤ 500 px`)**: Transport and workspace tabs fold inline into the 42 px top bar, maximizing vertical and horizontal space for multi-track waveforms and the note-dragging Pitch Editor.
- **Browser Auto-Save & iOS Share Sheet**: Web mode automatically persists your active session in IndexedDB (tap **`⋯` → `NEW / CLEAR`** to start fresh) and uses the native iOS Share Sheet (with automatic download fallback) when saving `.inton` archives or exporting Stereo WAVs.

---

## Option 2: Native iPadOS App via Capacitor + Xcode

If you want a standalone native iPadOS app with zero browser URL bar, offline launch from disk, and TestFlight / App Store distribution:

### Prerequisites
- macOS with **Xcode 15+** installed
- CocoaPods (`brew install cocoapods`)
- An iPad connected via USB-C/Lightning (with **Settings → Privacy & Security → Developer Mode** enabled on iPadOS)

### Steps

1. **Build the web bundle**:
   ```bash
   npm run build:web
   ```

2. **Initialize Capacitor in a separate wrapper directory** (keeps the Electron repo clean):
   ```bash
   mkdir -p ../inton-ipad && cd ../inton-ipad
   npm init -y
   npm install @capacitor/core @capacitor/cli @capacitor/ios
   ```

3. **Create `capacitor.config.ts`** pointing to Inton's `dist-web` output:
   ```ts
   import type { CapacitorConfig } from '@capacitor/cli'

   const config: CapacitorConfig = {
     appId: 'com.inton.daw',
     appName: 'Inton',
     webDir: '../autotune/dist-web',
     ios: {
       contentInset: 'never',
       allowsLinkPreview: false,
     },
   }

   export default config
   ```

4. **Generate the Xcode project and add Microphone permission**:
   ```bash
   npx cap add ios
   npx cap sync ios
   ```
   Open `ios/App/App/Info.plist` and add:
   ```xml
   <key>NSMicrophoneUsageDescription</key>
   <string>Inton needs microphone access to record vocals and monitor input levels.</string>
   ```

5. **Build & Run on your iPad**:
   ```bash
   npx cap open ios
   ```
   In Xcode:
   - Select the **App** target → **Signing & Capabilities** → choose your Apple ID / Team.
   - Select your connected iPad in the top device picker.
   - Press **⌘R** to build and install Inton natively onto your iPad.

---

## iPad Recording, Touch & `.inton` File Portability Tips

- **Silent Mode / Headphones**: Make sure your iPad isn't muted, and use **wired USB-C / 3.5 mm headphones** (or a USB-C audio interface) when recording vocals or using **L/R COMPARE** so you hear crisp stereo Left (Raw) vs. Right (Tuned) separation with minimal latency. Bluetooth headphones drop iPadOS into low-bandwidth HFP mode during recording.
- **Pitch Editor Touch Gestures**:
  - **Drag a note vertically** with one finger to retune it up or down across `C2–C6` (`±15 st`). Dragging near the top or bottom edge auto-scrolls the pitch axis smoothly.
  - **Pinch with two fingers** on the Pitch Editor canvas to zoom in horizontally (`1×–8×`) and pan across long vocal takes.
  - Use the **H-ZOOM / V-ZOOM / FIT** toolbar buttons in Expanded mode for precise zoom control.
- **Saving & Opening `.inton` Sessions between Mac & iPad**:
  - Tap **SAVE** on iPad to download a standard `.inton` project archive to the iPad **Files** app (or iCloud Drive).
  - AirDrop or sync that `.inton` file to your Mac and double-click it to open the exact same multi-track session, manual note overrides, and 32-bit float vocal takes in Inton for macOS — and vice versa via **OPEN** on iPad.
