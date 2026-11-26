/**
 * VoiceOrb - a Siri / Jarvis style glowing presence.
 *
 * A clean, audio-reactive orb drawn on a 2D canvas. No 3D model, no uncanny
 * face, very light on the GPU. It breathes while idle and pulses with the
 * voice while speaking, driven by the same WebAudio analyser the 3D avatar
 * used.
 *
 * It implements the same interface main.js expects from an avatar, so it drops
 * straight into the avatar slot:
 *   init(), isLoaded, isSpeaking, setEmotion(name),
 *   createSyncedAudio(base64) -> { audio, url, cleanup },
 *   connectAudio(audioElement), dispose()
 */

// Emotion -> base hue (degrees). Green is home, cooler when thinking, warm on alert.
const HUES = {
  neutral: 90, happy: 95, excited: 105, thinking: 160,
  concerned: 35, surprised: 110, sad: 200, alert: 10,
};

export class VoiceOrb {
  constructor(containerId) {
    this.containerId = containerId;
    this.canvas = null;
    this.ctx = null;
    this.isLoaded = false;
    this.isSpeaking = false;
    this._raf = null;
    this._t = 0;
    this._level = 0;        // smoothed audio level 0..1
    this._hue = HUES.neutral;
    this._targetHue = HUES.neutral;
    this.analyser = null;
    this.audioContext = null;
    this._freq = null;
    this._currentAudio = null;
  }

  async init() {
    const container = document.getElementById(this.containerId);
    if (!container) throw new Error(`Container #${this.containerId} not found`);
    container.innerHTML = '';

    this.canvas = document.createElement('canvas');
    this.canvas.style.width = '100%';
    this.canvas.style.height = '100%';
    this.canvas.style.display = 'block';
    container.appendChild(this.canvas);
    this.ctx = this.canvas.getContext('2d');

    this._resize();
    if (typeof ResizeObserver !== 'undefined') {
      this._ro = new ResizeObserver(() => this._resize());
      this._ro.observe(container);
    }

    this.isLoaded = true;
    this._loop();
    return true;
  }

  _resize() {
    const c = this.canvas;
    const r = c.parentElement.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    c.width = Math.max(1, Math.floor(r.width * dpr));
    c.height = Math.max(1, Math.floor(r.height * dpr));
    this._dpr = dpr;
  }

  setEmotion(name) {
    this._targetHue = HUES[name] != null ? HUES[name] : HUES.neutral;
  }

  /** Build an <audio> element from base64 TTS, same as the 3D avatar. */
  createSyncedAudio(base64Audio) {
    const bytes = Uint8Array.from(atob(base64Audio), (c) => c.charCodeAt(0));
    const isWav = bytes[0] === 0x52 && bytes[1] === 0x49;
    const mime = isWav ? 'audio/wav' : 'audio/mpeg';
    const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
    const audio = new Audio();
    audio.crossOrigin = 'anonymous';
    audio.src = url;
    return { audio, url, cleanup: () => URL.revokeObjectURL(url) };
  }

  /** Hook the playing audio into the analyser so the orb reacts to it. */
  connectAudio(audioElement) {
    this.isSpeaking = true;
    this._currentAudio = audioElement;
    try {
      if (!this.audioContext || this.audioContext.state === 'closed') {
        this.audioContext = new AudioContext();
      }
      if (this.audioContext.state === 'suspended') this.audioContext.resume();

      this.analyser = this.audioContext.createAnalyser();
      this.analyser.fftSize = 256;
      this.analyser.smoothingTimeConstant = 0.7;
      this._freq = new Uint8Array(this.analyser.frequencyBinCount);

      const src = this.audioContext.createMediaElementSource(audioElement);
      src.connect(this.analyser);
      this.analyser.connect(this.audioContext.destination);
    } catch (e) {
      // No analyser: fall back to a steady pulse while the clip plays.
      this.analyser = null;
    }

    const done = () => { this.isSpeaking = false; this._currentAudio = null; };
    audioElement.addEventListener('ended', done, { once: true });
    audioElement.addEventListener('pause', done, { once: true });
  }

  _audioLevel() {
    if (this.isSpeaking && this.analyser) {
      this.analyser.getByteFrequencyData(this._freq);
      let sum = 0;
      for (let i = 0; i < this._freq.length; i++) sum += this._freq[i];
      return Math.min(1, (sum / this._freq.length / 255) * 2.2);
    }
    if (this.isSpeaking && this._currentAudio && !this._currentAudio.paused) {
      // No analyser: gentle synthetic pulse.
      return 0.35 + 0.25 * (0.5 + 0.5 * Math.sin(this._t * 9));
    }
    return 0;
  }

  _loop() {
    this._raf = requestAnimationFrame(() => this._loop());
    const ctx = this.ctx;
    const W = this.canvas.width, H = this.canvas.height;
    this._t += 1 / 60;

    // Smooth the audio level and the hue.
    const target = this._audioLevel();
    this._level += (target - this._level) * 0.25;
    this._hue += (this._targetHue - this._hue) * 0.05;

    // Idle breathing when quiet.
    const breathe = 0.5 + 0.5 * Math.sin(this._t * 1.4);
    const energy = this.isSpeaking ? this._level : breathe * 0.12;

    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#05080a';
    ctx.fillRect(0, 0, W, H);

    const cx = W / 2, cy = H / 2;
    const base = Math.min(W, H) * 0.20;
    const r = base * (1 + energy * 0.55);
    const hue = this._hue;

    ctx.save();
    ctx.globalCompositeOperation = 'lighter';

    // Outer glow halo.
    const halo = ctx.createRadialGradient(cx, cy, r * 0.4, cx, cy, r * 3.2);
    halo.addColorStop(0, `hsla(${hue}, 85%, 55%, ${0.33 + energy * 0.4})`);
    halo.addColorStop(0.5, `hsla(${hue + 25}, 85%, 45%, ${0.10 + energy * 0.15})`);
    halo.addColorStop(1, 'hsla(0,0%,0%,0)');
    ctx.fillStyle = halo;
    ctx.fillRect(0, 0, W, H);

    // Reactive waveform ring.
    const points = 96;
    ctx.beginPath();
    for (let i = 0; i <= points; i++) {
      const a = (i / points) * Math.PI * 2;
      let bin = 0;
      if (this._freq && this.isSpeaking) {
        // Fold the index so the ring is symmetric and closes seamlessly.
        const frac = i / points;
        const folded = frac < 0.5 ? frac * 2 : (1 - frac) * 2;
        const idx = Math.floor(folded * (this._freq.length * 0.7));
        bin = (this._freq[idx] || 0) / 255;
      }
      const wob = Math.sin(a * 3 + this._t * 2) * 0.04
                + Math.sin(a * 5 - this._t * 1.3) * 0.03;
      const rr = r * (1.25 + bin * 0.6 + wob + energy * 0.1);
      const x = cx + Math.cos(a + this._t * 0.3) * rr;
      const y = cy + Math.sin(a + this._t * 0.3) * rr;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.closePath();
    ctx.lineWidth = Math.max(1.5, base * 0.03);
    ctx.strokeStyle = `hsla(${hue + 15}, 90%, 65%, ${0.5 + energy * 0.4})`;
    ctx.stroke();

    // Core sphere.
    const core = ctx.createRadialGradient(
      cx - r * 0.25, cy - r * 0.25, r * 0.1, cx, cy, r);
    core.addColorStop(0, `hsla(${hue + 20}, 95%, 80%, 0.95)`);
    core.addColorStop(0.55, `hsla(${hue}, 90%, 50%, 0.9)`);
    core.addColorStop(1, `hsla(${hue - 10}, 85%, 30%, 0.15)`);
    ctx.fillStyle = core;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();

    ctx.restore();
  }

  dispose() {
    if (this._raf) cancelAnimationFrame(this._raf);
    if (this._ro) this._ro.disconnect();
    try { if (this.audioContext) this.audioContext.close(); } catch (e) {}
    this.isLoaded = false;
    this.canvas = null;
  }
}
