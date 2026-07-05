# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Running the app

There is no build step and no package manager. The app is a static vanilla JS PWA served directly by any HTTP server. You cannot open `index.html` as a `file://` URL because the camera API and service worker require a secure origin.

Pick any option:

```
# Node.js (no install needed)
npx serve . -p 8080
# or
npx http-server . -p 8080

# Python (if available)
python -m http.server 8080

# Vercel CLI (mirrors production exactly)
npx vercel dev
```

Then open `http://localhost:8080` in a mobile browser or Chrome DevTools with device emulation. To test on a real phone (same Wi-Fi), use your PC's local IP: `http://192.168.X.X:8080` — note that the torch/camera may refuse non-HTTPS origins on some Android browsers; use Vercel for real device testing.

The app is deployed to Vercel (project `cardio-flashe-mobile`). Push to `master` to trigger a deploy.

**Service worker caching:** During development the service worker (`sw.js`) aggressively caches static assets under the name `cardioflashe-v1`. After changing JS/CSS files, open DevTools → Application → Service Workers → click "Skip waiting" or do a hard reload (Ctrl+Shift+R) to bypass the cache.

## Architecture

The app is a three-screen single-page application with no framework and no bundler.

```
index.html          — Three <main> screens toggled by the .active class
app.js              — CardioApp class: orchestrates everything (camera, UI, storage)
ppg.js              — PPGProcessor class: pure signal processing, no DOM access
firebase-config.js  — Firebase init + saveMeasurement() export
sw.js               — Service worker: cache-first static, network-first Firebase
style.css           — All styles
manifest.json       — PWA manifest
```

### Data flow

1. `CardioApp._onStart()` initialises the rear camera with torch enabled via `MediaDevices.getUserMedia` + `VideoTrack.applyConstraints({ torch: true })`.
2. A `requestAnimationFrame` loop throttled to 30 fps runs `_captureLoop()`.
3. Each frame draws the video to an off-screen canvas and calls `_extractRedMean()` which reads the centre 25 % ROI and returns the mean red-channel value.
4. Two phases are timed with `performance.now()`:
   - **stabilize** (5 s): UI countdown, no samples stored in `PPGProcessor`.
   - **measure** (60 s): each sample is pushed to `PPGProcessor.addSample(red, timestamp)`.
5. At the end of measure, `_finalize()` calls `PPGProcessor.analyze()` which runs the full signal processing pipeline and returns a results object.
6. Results are saved to `localStorage` (`cf_measurements`) immediately, then optionally pushed to Firestore via `saveMeasurement()` in `firebase-config.js`.

### PPG signal processing pipeline (`ppg.js`)

`PPGProcessor.analyze()` processes the raw red-channel buffer:

1. Skip the first 3 s (artefacts from camera stabilisation).
2. Moving-average smooth (window = 5 samples).
3. Detrend: subtract a long moving average (≤1.5 s window) to remove DC baseline and respiratory drift.
4. Invert: blood volume increases → red channel decreases → invert so heartbeat peaks point up.
5. Second moving-average smooth (window = 3 samples).
6. Normalise to [−1, 1].
7. Peak detection: local maxima with minimum physiological distance (60/220 BPM equivalent) and minimum height 0.2.
8. Compute IBIs from peak timestamps; filter to 300–2000 ms (30–200 BPM).
9. Compute BPM, RMSSD, SDNN, and quality score (% of IBIs within 20 % of the median IBI).

`estimateBPM(windowSeconds)` runs the same pipeline on only the last N seconds of data for the live BPM display during measurement.

### Firebase

Firebase SDK is imported directly from the CDN as ES modules (`https://www.gstatic.com/firebasejs/10.12.0/...`). The config and credentials are hardcoded in `firebase-config.js`. Measurements are stored in the `measurements` Firestore collection on project `electric-signal-386710`.

`isFirebaseConfigured` (exported boolean) is checked in `app.js` to disable the save button when Firebase failed to initialise.

### Local storage

All successful measurements are persisted to `localStorage` under the key `cf_measurements` as a JSON array. Each entry includes a `firebaseId` field that is set to the Firestore document ID after a successful cloud save. CSV export reads from this array and merges the current unsaved session if present.
