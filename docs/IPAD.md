# Installing & Running Inton on iPad

Inton's entire audio engine — FFT-YIN pitch tracking, bilateral vocal contour, TD-PSOLA pitch shifting (`±15 st`), L/R Compare monitoring, Tone Strip, `.inton` project archive codec, and 16/24-bit WAV export — is 100% pure TypeScript + Web Audio with zero native C++ dependencies. That means it runs directly on iPadOS.

You have two ways to install Inton on your iPad:

1. **Safari PWA ("Add to Home Screen")** — fastest, free, **no Xcode or Apple Developer account required**.
2. **Native iPadOS App (Capacitor + Xcode)** — installs an `.ipa` directly over USB for offline native use or TestFlight.

---

## Option 1: Install via iPad Safari ("Add to Home Screen") — Recommended

> **Important (iPadOS Microphone Requirement):** Apple Safari only enables `getUserMedia` (microphone recording) and `AudioWorklet` on **HTTPS** origins (or `localhost`). Opening a plain `http://192.168.x.x:4173` LAN URL will play back audio and the Demo session, but Safari blocks microphone access until served over HTTPS.

### Step 1: Build the standalone iPad bundle on your Mac

```bash
npm install
npm run build:web
```

This creates a self-contained static bundle in `dist-web/` (including `index.html`, `manifest.webmanifest`, opaque full-bleed `apple-touch-icon.png`, `worklets/recorderWorklet.js`, and the compiled pitch worker).

### Step 2: Host `dist-web/` over HTTPS (pick any free method)

#### Method A — Instant Local HTTPS via Tailscale Serve (Best for Private Studio Use)
If both your Mac and iPad run [Tailscale](https://tailscale.com/):
```bash
# Terminal 1: start the static preview server on your Mac
npm run preview:ipad

# Terminal 2: expose it over automatic HTTPS to your private Tailscale network
tailscale serve https / http://127.0.0.1:4173
```
Tailscale prints a private `https://<your-mac>.<tailnet>.ts.net/` URL reachable only by your devices, with a trusted HTTPS certificate so iPad microphone capture works immediately.

#### Method B — Static HTTPS Hosting (GitHub Pages, Cloudflare Pages, or Vercel)
Upload or deploy the `dist-web/` folder to any static HTTPS host:
- **Cloudflare Pages**: Drag & drop `dist-web/` in the Cloudflare Pages dashboard (or run `npx wrangler pages deploy dist-web --project-name inton`).
- **Vercel**: Run `npx vercel dist-web --prod`.
- **GitHub Pages**: Publish `dist-web/` to `gh-pages` — Inton resolves `worklets/recorderWorklet.js` and manifest assets relative to `./`, so subpath URLs like `https://<user>.github.io/<repo>/` work out of the box.

#### Method C — Quick LAN Preview (Playback / Demo Only, No Mic)
To preview the UI and Demo session quickly on local Wi-Fi without HTTPS:
```bash
npm run preview:ipad
```
Then open `http://<your-mac-lan-ip>:4173` in iPad Safari.

### Step 3: Add Inton to your iPad Home Screen
1. Open your HTTPS URL in **Safari** on iPad (landscape orientation recommended).
2. Tap the **Share** button (square with upward arrow in the Safari toolbar).
3. Tap **Add to Home Screen** → **Add**.
4. Launch **Inton** from the Home Screen icon — it opens full-screen without Safari chrome and respects iPadOS safe areas.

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
