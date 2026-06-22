/**
 * CardioFlashe — main application controller
 */

import { PPGProcessor }                      from './ppg.js';
import { saveMeasurement, isFirebaseConfigured } from './firebase-config.js';

// ── Constants ─────────────────────────────────────────────
const STABILIZE_DURATION = 5;   // seconds — camera warm-up before recording
const MEASURE_DURATION   = 60;  // seconds — actual PPG recording window
const TARGET_FPS         = 30;
const TARGET_INTERVAL_MS = 1000 / TARGET_FPS;

const SESSION_LABELS = { morning: 'Matin', noon: 'Midi', evening: 'Soir' };

// ── App class ─────────────────────────────────────────────
class CardioApp {
  constructor() {
    this.processor  = new PPGProcessor(TARGET_FPS);

    // Camera / capture state
    this.stream       = null;
    this.videoTrack   = null;
    this.rafId        = null;
    this.lastFrameMs  = 0;
    this.torchEnabled = false;
    this.wakeLock     = null;

    // Measurement phase: 'idle' | 'stabilize' | 'measure' | 'processing'
    this.phase      = 'idle';
    this.phaseStart = 0;  // performance.now() timestamp

    // For live BPM throttle
    this.lastBPMUpdateSec = -1;

    // Results
    this.results       = null;
    this.participantId = '';
    this.session       = '';
    this.measureStart  = null;  // Date object

    // Off-screen canvas for frame extraction
    this.captureCanvas = document.createElement('canvas');
    this.captureCtx    = this.captureCanvas.getContext('2d', { willReadFrequently: true });

    this._cacheDOM();
    this._bindEvents();
    this._resizeCanvases();
    window.addEventListener('resize', () => this._resizeCanvases());

    // Warn if screen goes hidden mid-measure
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && this.phase === 'measure') {
        this._showToast('Mesure interrompue — écran masqué', 'error');
        this._abort();
      }
    });

    // Register service worker
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
  }

  // ── DOM cache ──────────────────────────────────────────
  _cacheDOM() {
    this.screens = {
      setup:   document.getElementById('screen-setup'),
      measure: document.getElementById('screen-measure'),
      results: document.getElementById('screen-results')
    };
    this.video          = document.getElementById('video');
    this.signalCanvas   = document.getElementById('signal-canvas');
    this.signalCtx      = this.signalCanvas.getContext('2d');
    this.resultCanvas   = document.getElementById('result-canvas');
    this.resultCtx      = this.resultCanvas.getContext('2d');

    this.timerEl        = document.getElementById('timer');
    this.phaseLabel     = document.getElementById('phase-label');
    this.bpmLiveEl      = document.getElementById('bpm-live');
    this.qualityLiveEl  = document.getElementById('quality-live');
    this.fingerStatusEl = document.getElementById('finger-status');
    this.torchWarning   = document.getElementById('torch-warning');
    this.processingOvl  = document.getElementById('processing-overlay');
    this.ringPulse      = document.getElementById('ring-pulse');
    this.toast          = document.getElementById('toast');
  }

  // ── Event bindings ─────────────────────────────────────
  _bindEvents() {
    document.getElementById('btn-start').addEventListener('click',  () => this._onStart());
    document.getElementById('btn-abort').addEventListener('click',  () => this._abort());
    document.getElementById('btn-save').addEventListener('click',   () => this._onSave());
    document.getElementById('btn-export').addEventListener('click', () => this._onExport());
    document.getElementById('btn-new').addEventListener('click',    () => this._onNew());
  }

  // ── Screen management ──────────────────────────────────
  _showScreen(name) {
    Object.entries(this.screens).forEach(([k, el]) => {
      el.classList.toggle('active', k === name);
    });
  }

  _resizeCanvases() {
    const dpr = window.devicePixelRatio || 1;
    for (const canvas of [this.signalCanvas, this.resultCanvas]) {
      const rect = canvas.getBoundingClientRect();
      if (rect.width === 0) continue;
      canvas.width  = Math.round(rect.width  * dpr);
      canvas.height = Math.round(rect.height * dpr);
    }
  }

  // ── Start flow ─────────────────────────────────────────
  async _onStart() {
    this.participantId = document.getElementById('participant-id').value.trim();
    const sessionEl    = document.querySelector('input[name="session"]:checked');
    this.session       = sessionEl?.value ?? '';

    if (!this.participantId) {
      this._showToast('Veuillez entrer votre ID participant', 'error');
      return;
    }
    if (!this.session) {
      this._showToast('Veuillez choisir le moment de la mesure', 'error');
      return;
    }

    const btn      = document.getElementById('btn-start');
    btn.disabled   = true;
    btn.textContent = 'Connexion caméra…';

    try {
      await this._initCamera();
      await this._requestWakeLock();
      this.processor.reset();
      this.measureStart  = new Date();
      this.phase         = 'stabilize';
      this.phaseStart    = performance.now();
      this.lastBPMUpdateSec = -1;
      this._showScreen('measure');
      this._resizeCanvases();
      this._startCapture();
    } catch (err) {
      btn.disabled    = false;
      btn.textContent = 'Démarrer la mesure';
      this._showToast('Erreur caméra : ' + err.message, 'error');
    }
  }

  // ── Camera init ────────────────────────────────────────
  async _initCamera() {
    const constraints = {
      video: {
        facingMode: { exact: 'environment' },
        width:     { ideal: 640 },
        height:    { ideal: 480 },
        frameRate: { ideal: 30, max: 60 }
      },
      audio: false
    };

    try {
      this.stream = await navigator.mediaDevices.getUserMedia(constraints);
    } catch {
      // Fallback: drop the 'exact' constraint (some browsers refuse it)
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: 'environment',
          width:     { ideal: 640 },
          height:    { ideal: 480 }
        },
        audio: false
      });
    }

    this.videoTrack = this.stream.getVideoTracks()[0];
    this.video.srcObject = this.stream;

    await new Promise((resolve, reject) => {
      this.video.onloadedmetadata = resolve;
      setTimeout(() => reject(new Error('Timeout caméra')), 10_000);
    });
    await this.video.play();

    this.captureCanvas.width  = this.video.videoWidth  || 640;
    this.captureCanvas.height = this.video.videoHeight || 480;

    await this._tryEnableTorch();
  }

  async _tryEnableTorch() {
    try {
      const caps = this.videoTrack.getCapabilities?.() ?? {};
      if (caps.torch) {
        await this.videoTrack.applyConstraints({ advanced: [{ torch: true }] });
        this.torchEnabled = true;
      } else {
        this.torchWarning.classList.remove('hidden');
      }
    } catch {
      this.torchWarning.classList.remove('hidden');
    }
  }

  _stopCamera() {
    this._stopCapture();
    this._disableTorch();
    if (this.stream) {
      this.stream.getTracks().forEach(t => t.stop());
      this.stream     = null;
      this.videoTrack = null;
    }
    this.torchEnabled = false;
  }

  async _disableTorch() {
    if (this.torchEnabled && this.videoTrack) {
      try {
        await this.videoTrack.applyConstraints({ advanced: [{ torch: false }] });
      } catch {}
    }
  }

  // ── Wake lock ──────────────────────────────────────────
  async _requestWakeLock() {
    if (!('wakeLock' in navigator)) return;
    try {
      this.wakeLock = await navigator.wakeLock.request('screen');
    } catch {}
  }

  _releaseWakeLock() {
    this.wakeLock?.release().catch(() => {});
    this.wakeLock = null;
  }

  // ── Capture loop ───────────────────────────────────────
  _startCapture() {
    this.lastFrameMs = 0;
    this.rafId = requestAnimationFrame(ts => this._captureLoop(ts));
  }

  _stopCapture() {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  _captureLoop(timestamp) {
    // Throttle to TARGET_FPS
    if (timestamp - this.lastFrameMs < TARGET_INTERVAL_MS - 2) {
      this.rafId = requestAnimationFrame(ts => this._captureLoop(ts));
      return;
    }
    this.lastFrameMs = timestamp;

    const elapsed = (timestamp - this.phaseStart) / 1000;
    const red     = this._extractRedMean();

    if (this.phase === 'stabilize') {
      this._updateStabilizeUI(elapsed, red);
      if (elapsed >= STABILIZE_DURATION) {
        // Switch to measure phase
        this.phase      = 'measure';
        this.phaseStart = timestamp;
        this.processor.reset();
      }
    } else if (this.phase === 'measure') {
      this.processor.addSample(red, timestamp);
      this._updateMeasureUI(elapsed, red, timestamp);

      if (elapsed >= MEASURE_DURATION) {
        this.phase = 'processing';
        this._finalize();
        return; // don't schedule next frame
      }
    }

    this._drawLiveSignal();
    this.rafId = requestAnimationFrame(ts => this._captureLoop(ts));
  }

  /** Draw current video frame to off-screen canvas, return mean red of centre ROI. */
  _extractRedMean() {
    const cw = this.captureCanvas.width;
    const ch = this.captureCanvas.height;
    this.captureCtx.drawImage(this.video, 0, 0, cw, ch);

    // Use central 25 % of frame
    const roiW = Math.floor(cw * 0.25);
    const roiH = Math.floor(ch * 0.25);
    const roiX = Math.floor((cw - roiW) / 2);
    const roiY = Math.floor((ch - roiH) / 2);

    const { data } = this.captureCtx.getImageData(roiX, roiY, roiW, roiH);
    let red = 0;
    const n = data.length / 4;
    for (let i = 0; i < data.length; i += 4) red += data[i];
    return red / n;
  }

  // ── UI updates during capture ──────────────────────────
  _updateStabilizeUI(elapsed, red) {
    const remaining = STABILIZE_DURATION - elapsed;
    this.timerEl.textContent   = remaining.toFixed(1);
    this.phaseLabel.textContent = 'Stabilisation…';
    this._updateFingerStatus(red);
  }

  _updateMeasureUI(elapsed, red, timestamp) {
    const remaining = MEASURE_DURATION - elapsed;
    const m = Math.floor(remaining / 60);
    const s = Math.floor(remaining % 60);
    this.timerEl.textContent    = `${m}:${s.toString().padStart(2, '0')}`;
    this.phaseLabel.textContent = 'Mesure en cours…';

    this._updateFingerStatus(red);

    // Update live stats once per second (after 10 s of data)
    const nowSec = Math.floor(elapsed);
    if (nowSec !== this.lastBPMUpdateSec && this.processor.length > this.processor.fps * 10) {
      this.lastBPMUpdateSec = nowSec;
      const liveBPM = this.processor.estimateBPM(10);
      if (liveBPM) this.bpmLiveEl.textContent = liveBPM;
      const q = this.processor.liveQuality();
      this.qualityLiveEl.textContent = q + '%';

      // Animate ring on each "beat" estimate
      this.ringPulse.classList.remove('active');
      void this.ringPulse.offsetWidth; // reflow
      this.ringPulse.classList.add('active');
    }
  }

  _updateFingerStatus(red) {
    const detected = red > 80;
    this.fingerStatusEl.textContent = detected
      ? '✓ Doigt détecté — ne bougez pas'
      : '⚠ Placez votre doigt sur la caméra';
    this.fingerStatusEl.className = detected ? 'finger-status finger-ok' : 'finger-status finger-warn';
  }

  // ── Live signal visualization ──────────────────────────
  _drawLiveSignal() {
    const canvas = this.signalCanvas;
    const ctx    = this.signalCtx;
    const dpr    = window.devicePixelRatio || 1;
    const W      = canvas.width;
    const H      = canvas.height;
    const w      = W / dpr;
    const h      = H / dpr;

    ctx.save();
    ctx.scale(dpr, dpr);

    // Background
    ctx.fillStyle = '#0d1117';
    ctx.fillRect(0, 0, w, h);

    // Grid lines
    ctx.strokeStyle = '#1a2233';
    ctx.lineWidth   = 1;
    for (let i = 1; i < 4; i++) {
      const y = (h / 4) * i;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }

    const signal = this.processor.getRecentSignal(5);
    if (signal.length < 2) { ctx.restore(); return; }

    const xStep = w / (signal.length - 1);

    // Gradient fill under curve
    const grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0,   'rgba(230,57,70,.35)');
    grad.addColorStop(1,   'rgba(230,57,70,.0)');

    ctx.beginPath();
    signal.forEach((v, i) => {
      const x = i * xStep;
      const y = h - (v * h * 0.75 + h * 0.12);
      i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
    });
    ctx.lineTo(w, h);
    ctx.lineTo(0, h);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    // Signal line
    ctx.beginPath();
    ctx.strokeStyle = '#e63946';
    ctx.lineWidth   = 2;
    ctx.lineJoin    = 'round';
    ctx.lineCap     = 'round';
    signal.forEach((v, i) => {
      const x = i * xStep;
      const y = h - (v * h * 0.75 + h * 0.12);
      i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
    });
    ctx.stroke();

    ctx.restore();
  }

  // ── Finalize measurement ───────────────────────────────
  async _finalize() {
    this._stopCapture();
    this._releaseWakeLock();

    this.processingOvl.classList.remove('hidden');
    await new Promise(r => setTimeout(r, 80)); // allow repaint

    this.results = this.processor.analyze();

    this._stopCamera();
    this.processingOvl.classList.add('hidden');

    // Always persist locally first
    if (this.results.success) {
      this._saveLocally(this._buildPayload());
    }

    this._showResultsScreen();
  }

  _abort() {
    this._stopCamera();
    this._releaseWakeLock();
    this.phase = 'idle';
    const btn      = document.getElementById('btn-start');
    btn.disabled   = false;
    btn.textContent = 'Démarrer la mesure';
    this.torchWarning.classList.add('hidden');
    this.ringPulse.classList.remove('active');
    this._showScreen('setup');
  }

  // ── Results screen ─────────────────────────────────────
  _showResultsScreen() {
    const errorCard   = document.getElementById('result-error');
    const errorMsg    = document.getElementById('result-error-msg');
    const resultsData = document.getElementById('results-data');

    if (!this.results.success) {
      errorMsg.textContent = this.results.error;
      errorCard.classList.remove('hidden');
      resultsData.classList.add('hidden');
    } else {
      errorCard.classList.add('hidden');
      resultsData.classList.remove('hidden');

      document.getElementById('res-bpm').textContent      = this.results.bpm;
      document.getElementById('res-ibi').textContent      = this.results.meanIBI + ' ms';
      document.getElementById('res-rmssd').textContent    = this.results.rmssd + ' ms';
      document.getElementById('res-sdnn').textContent     = this.results.sdnn + ' ms';
      document.getElementById('res-duration').textContent = this.results.duration + ' s';
      document.getElementById('res-beats').textContent    = this.results.peakCount;

      const qEl = document.getElementById('res-quality');
      qEl.textContent = this.results.quality + '%';
      qEl.style.color = this.results.quality >= 70 ? '#2dc653'
                      : this.results.quality >= 40 ? '#f4a261'
                      :                              '#e63946';
    }

    document.getElementById('res-participant').textContent = this.participantId;
    document.getElementById('res-session').textContent     = SESSION_LABELS[this.session] ?? this.session;
    document.getElementById('res-datetime').textContent    = new Date().toLocaleString('fr-FR');

    // Reset save button state
    const saveBtn = document.getElementById('btn-save');
    saveBtn.disabled   = false;
    saveBtn.style.background = '';
    saveBtn.textContent = '☁ Enregistrer sur Firebase';
    if (!isFirebaseConfigured) {
      saveBtn.textContent = '⚠ Firebase non configuré';
      saveBtn.disabled = true;
    }

    this._showScreen('results');
    this._resizeCanvases();

    if (this.results.success) {
      // Draw processed signal chart (next tick so canvas has its final size)
      setTimeout(() => this._drawResultSignal(), 50);
    }
  }

  _drawResultSignal() {
    const canvas = this.resultCanvas;
    const ctx    = this.resultCtx;
    const dpr    = window.devicePixelRatio || 1;
    const W      = canvas.width;
    const H      = canvas.height;
    const w      = W / dpr;
    const h      = H / dpr;

    ctx.save();
    ctx.scale(dpr, dpr);

    ctx.fillStyle = '#0d1117';
    ctx.fillRect(0, 0, w, h);

    const sig   = this.results.processedSignal;
    const peaks = this.results.peakIndices;
    if (!sig || sig.length < 2) { ctx.restore(); return; }

    const xStep = w / (sig.length - 1);

    // Signal line
    ctx.beginPath();
    ctx.strokeStyle = '#e63946';
    ctx.lineWidth   = 1.5;
    ctx.lineJoin    = 'round';
    sig.forEach((v, i) => {
      const x = i * xStep;
      const y = h - ((v + 1) / 2 * h * 0.78 + h * 0.11);
      i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
    });
    ctx.stroke();

    // Peaks
    ctx.fillStyle = '#2dc653';
    peaks.forEach(pi => {
      if (pi >= sig.length) return;
      const x = pi * xStep;
      const y = h - ((sig[pi] + 1) / 2 * h * 0.78 + h * 0.11);
      ctx.beginPath();
      ctx.arc(x, y, 3, 0, Math.PI * 2);
      ctx.fill();
    });

    ctx.restore();
  }

  // ── Save to Firebase ───────────────────────────────────
  async _onSave() {
    const btn      = document.getElementById('btn-save');
    btn.disabled   = true;
    btn.textContent = 'Envoi en cours…';

    try {
      const payload = this._buildPayload();
      const docId   = await saveMeasurement(payload);

      btn.textContent       = '✓ Enregistré';
      btn.style.background  = '#2dc653';
      this._showToast('Données envoyées sur Firebase', 'success');

      // Mark local entry as synced
      this._markLocalSynced(docId);
    } catch (e) {
      btn.disabled    = false;
      btn.style.background = '';
      btn.textContent = '☁ Enregistrer sur Firebase';
      this._showToast(e.message.split('\n')[0], 'error');
    }
  }

  // ── CSV export ─────────────────────────────────────────
  _onExport() {
    const local = this._loadLocal();

    // Include current session even if not yet saved
    const currentExists = this.results?.success &&
      local.some(r => r.participantId === this.participantId &&
                       r.session      === this.session &&
                       r.date         === new Date().toISOString().split('T')[0]);

    const rows = !currentExists && this.results?.success
      ? [...local, this._buildPayload()]
      : local;

    if (rows.length === 0) {
      this._showToast('Aucune donnée à exporter', 'error');
      return;
    }

    const headers = [
      'participantId','session','date','time',
      'bpm','meanIBI_ms','rmssd_ms','sdnn_ms',
      'signalQuality','peakCount','duration_s','firebaseId'
    ];

    const csv = [
      headers.join(','),
      ...rows.map(r => headers.map(k => r[k] ?? '').join(','))
    ].join('\n');

    const blob     = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url      = URL.createObjectURL(blob);
    const a        = document.createElement('a');
    const dateStr  = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    a.href         = url;
    a.download     = `cardioflashe_${this.participantId}_${dateStr}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  // ── New measurement ────────────────────────────────────
  _onNew() {
    this.results = null;
    this.processor.reset();
    const btn    = document.getElementById('btn-start');
    btn.disabled = false;
    btn.textContent = 'Démarrer la mesure';
    this.torchWarning.classList.add('hidden');
    this.ringPulse.classList.remove('active');
    this._showScreen('setup');
  }

  // ── Local storage helpers ──────────────────────────────
  _buildPayload() {
    const now = new Date();
    return {
      participantId: this.participantId,
      session:       this.session,
      date:          now.toISOString().split('T')[0],
      time:          now.toTimeString().slice(0, 8),
      bpm:           this.results.bpm,
      meanIBI_ms:    this.results.meanIBI,
      rmssd_ms:      this.results.rmssd,
      sdnn_ms:       this.results.sdnn,
      signalQuality: this.results.quality,
      peakCount:     this.results.peakCount,
      duration_s:    this.results.duration,
      ibis:          this.results.ibis
    };
  }

  _saveLocally(payload) {
    const store = this._loadLocal();
    store.push({ ...payload, savedAt: new Date().toISOString(), firebaseId: '' });
    try {
      localStorage.setItem('cf_measurements', JSON.stringify(store));
    } catch {}
  }

  _markLocalSynced(firebaseId) {
    const store = this._loadLocal();
    const last  = store.at(-1);
    if (last) last.firebaseId = firebaseId;
    try {
      localStorage.setItem('cf_measurements', JSON.stringify(store));
    } catch {}
  }

  _loadLocal() {
    try {
      return JSON.parse(localStorage.getItem('cf_measurements') || '[]');
    } catch {
      return [];
    }
  }

  // ── Toast ──────────────────────────────────────────────
  _showToast(msg, type = 'info') {
    this.toast.textContent  = msg;
    this.toast.className    = `toast toast-${type}`;
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => this.toast.classList.add('hidden'), 3500);
  }
}

// ── Bootstrap ─────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  window._app = new CardioApp();
});
