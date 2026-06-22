/**
 * PPGProcessor — photoplethysmography signal processing.
 *
 * Algorithm overview:
 *  1. Raw red-channel mean is extracted per frame (~30 fps).
 *  2. Moving-average smoothing removes high-frequency camera noise.
 *  3. Detrending (subtract slow MA) removes DC baseline and respiration drift.
 *  4. Signal is inverted: more blood → less transmitted light → trough → invert to peak.
 *  5. Peaks are detected with minimum physiological distance constraint.
 *  6. IBIs (inter-beat intervals) are filtered to 300–2000 ms (30–200 BPM).
 *  7. BPM, RMSSD, SDNN, and signal quality are computed from the IBI series.
 */
export class PPGProcessor {
  constructor(fps = 30) {
    this.fps = fps;
    this.reset();
  }

  reset() {
    this.rawSignal  = [];   // red-channel means (0–255)
    this.timestamps = [];   // performance.now() timestamps (ms)
  }

  get length() { return this.rawSignal.length; }

  get durationMs() {
    if (this.timestamps.length < 2) return 0;
    return this.timestamps.at(-1) - this.timestamps[0];
  }

  addSample(redValue, timestamp) {
    this.rawSignal.push(redValue);
    this.timestamps.push(timestamp);
  }

  // ── Finger detection ──────────────────────────────────────
  isFingerDetected() {
    if (this.rawSignal.length < 5) return false;
    const recent = this.rawSignal.slice(-10);
    const mean   = recent.reduce((a, b) => a + b, 0) / recent.length;
    // Red channel dominates when finger covers flash — expect high value
    return mean > 80;
  }

  // ── Signal quality during measurement ─────────────────────
  // Returns 0–100; based on variance of recent signal (should oscillate)
  liveQuality() {
    const n = Math.min(this.rawSignal.length, Math.round(this.fps * 5));
    if (n < 10) return 0;
    const window = this.rawSignal.slice(-n);
    const mean   = window.reduce((a, b) => a + b, 0) / n;
    const std    = Math.sqrt(window.reduce((acc, v) => acc + (v - mean) ** 2, 0) / n);
    // Good signal: std between 1 and 15 (oscillations visible but not noise-dominated)
    const score  = Math.min(100, Math.max(0, (std - 0.5) / 10 * 100));
    return Math.round(score);
  }

  // ── Real-time BPM estimate (last windowSeconds of data) ───
  estimateBPM(windowSeconds = 10) {
    const windowMs  = windowSeconds * 1000;
    const nowTs     = this.timestamps.at(-1);
    const startTs   = nowTs - windowMs;
    const startIdx  = this.timestamps.findIndex(t => t >= startTs);
    if (startIdx < 0 || this.timestamps.length - startIdx < this.fps * 3) return null;

    const sig = this.rawSignal.slice(startIdx);
    const ts  = this.timestamps.slice(startIdx);

    const processed = this._processSignal(sig, windowSeconds);
    if (!processed) return null;

    const minDist = Math.round(this.fps * 60 / 220);
    const peaks   = this._findPeaks(processed, minDist, 0.25);
    if (peaks.length < 2) return null;

    const ibis = this._peaksToIBIs(peaks, ts);
    if (ibis.length === 0) return null;

    const mean = ibis.reduce((a, b) => a + b, 0) / ibis.length;
    return Math.round(60000 / mean);
  }

  // ── Normalized signal for live waveform display ───────────
  getRecentSignal(seconds = 5) {
    const n      = Math.max(2, Math.round(this.fps * seconds));
    const signal = this.rawSignal.slice(-n);
    return this._normalize01(signal);
  }

  // ── Full analysis on complete recording ───────────────────
  analyze() {
    const minSamples = this.fps * 15; // need at least 15 s
    if (this.rawSignal.length < minSamples) {
      return { success: false, error: 'Signal trop court (< 15 s)' };
    }

    // Skip first 3 s (stabilization artefacts)
    const skip        = Math.round(this.fps * 3);
    const signal      = this.rawSignal.slice(skip);
    const timestamps  = this.timestamps.slice(skip);
    const durationS   = (timestamps.at(-1) - timestamps[0]) / 1000;

    const processed = this._processSignal(signal, durationS);
    if (!processed) return { success: false, error: 'Traitement du signal échoué' };

    const minDist = Math.round(this.fps * 60 / 220);
    const peaks   = this._findPeaks(processed, minDist, 0.2);

    if (peaks.length < 3) {
      return {
        success: false,
        error: 'Battements non détectés — repositionner le doigt et réessayer'
      };
    }

    const ibis = this._peaksToIBIs(peaks, timestamps);
    if (ibis.length < 3) {
      return { success: false, error: 'Intervalles RR insuffisants (trop de bruit)' };
    }

    const meanIBI = ibis.reduce((a, b) => a + b, 0) / ibis.length;
    const bpm     = Math.round(60000 / meanIBI);

    if (bpm < 30 || bpm > 220) {
      return { success: false, error: `BPM hors plage physiologique (${bpm})` };
    }

    // RMSSD — root mean square of successive differences
    const sucDiffs = [];
    for (let i = 1; i < ibis.length; i++) sucDiffs.push((ibis[i] - ibis[i - 1]) ** 2);
    const rmssd = Math.round(Math.sqrt(sucDiffs.reduce((a, b) => a + b, 0) / sucDiffs.length));

    // SDNN — standard deviation of all IBIs
    const variance = ibis.reduce((acc, v) => acc + (v - meanIBI) ** 2, 0) / ibis.length;
    const sdnn     = Math.round(Math.sqrt(variance));

    // Signal quality: % of IBIs within 20 % of median IBI
    const sorted    = [...ibis].sort((a, b) => a - b);
    const medianIBI = sorted[Math.floor(sorted.length / 2)];
    const inliers   = ibis.filter(v => Math.abs(v - medianIBI) / medianIBI < 0.2).length;
    const quality   = Math.round((inliers / ibis.length) * 100);

    return {
      success:        true,
      bpm,
      meanIBI:        Math.round(meanIBI),
      rmssd,
      sdnn,
      quality,
      peakCount:      peaks.length,
      ibis,
      duration:       parseFloat(durationS.toFixed(1)),
      processedSignal: processed,
      peakIndices:    peaks
    };
  }

  // ── Private helpers ───────────────────────────────────────

  /** Full pipeline: smooth → detrend → invert → smooth again → normalize */
  _processSignal(signal, durationSeconds) {
    if (signal.length < 10) return null;

    const smooth1    = this._movingAverage(signal, 5);
    const detrended  = this._detrend(smooth1, Math.min(durationSeconds, 1.5));
    const inverted   = detrended.map(v => -v);
    const smooth2    = this._movingAverage(inverted, 3);
    return this._normalize11(smooth2);
  }

  /** Moving average (causal edges handled by shrinking window) */
  _movingAverage(data, w) {
    const half = Math.floor(w / 2);
    return data.map((_, i) => {
      const a = Math.max(0, i - half);
      const b = Math.min(data.length - 1, i + half);
      let s = 0;
      for (let j = a; j <= b; j++) s += data[j];
      return s / (b - a + 1);
    });
  }

  /** Remove slow drift: subtract a long moving average */
  _detrend(data, trendWindowSeconds) {
    const w     = Math.max(5, Math.round(this.fps * trendWindowSeconds));
    const trend = this._movingAverage(data, w);
    return data.map((v, i) => v - trend[i]);
  }

  /** Normalize to [0, 1] for display */
  _normalize01(data) {
    const min = Math.min(...data);
    const max = Math.max(...data);
    const rng = max - min;
    if (rng < 1e-10) return data.map(() => 0.5);
    return data.map(v => (v - min) / rng);
  }

  /** Normalize to [-1, 1] for peak detection */
  _normalize11(data) {
    const min = Math.min(...data);
    const max = Math.max(...data);
    const rng = max - min;
    if (rng < 1e-10) return data.map(() => 0);
    const mid = (max + min) / 2;
    return data.map(v => (v - mid) / (rng / 2));
  }

  /**
   * Local-maxima peak detector with minimum distance constraint.
   * When two peaks are closer than minDist, the taller one is kept.
   */
  _findPeaks(data, minDist, minHeight = 0.2) {
    const peaks = [];
    for (let i = 1; i < data.length - 1; i++) {
      if (data[i] > data[i - 1] && data[i] > data[i + 1] && data[i] >= minHeight) {
        if (peaks.length === 0 || i - peaks.at(-1) >= minDist) {
          peaks.push(i);
        } else if (data[i] > data[peaks.at(-1)]) {
          peaks[peaks.length - 1] = i;
        }
      }
    }
    return peaks;
  }

  /** Convert peak sample indices → IBI array (ms), filtered to physiology */
  _peaksToIBIs(peaks, timestamps) {
    const ibis = [];
    for (let i = 1; i < peaks.length; i++) {
      const ibi = timestamps[peaks[i]] - timestamps[peaks[i - 1]];
      if (ibi >= 300 && ibi <= 2000) ibis.push(ibi);
    }
    return ibis;
  }
}
