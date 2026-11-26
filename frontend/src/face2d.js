/**
 * VK Voice Agent — Cute 2D Animated Characters with Lip Sync
 * Illustration-quality characters drawn with Canvas 2D gradients.
 * Characters: Robot, Monkey, Cat, Human, Alien
 */

const CHARACTERS = {
  robot: { name: 'Robot' },
  monkey: { name: 'Monkey' },
  cat: { name: 'Cat' },
  human: { name: 'Human' },
  alien: { name: 'Alien' },
};

export class AnimatedFace {
  constructor(containerId, characterType = 'robot') {
    this.containerId = containerId;
    this.canvas = null;
    this.ctx = null;
    this.animId = null;
    this.isLoaded = false;
    this.characterType = characterType;
    this.audioContext = null;
    this.analyser = null;
    this.isSpeaking = false;
    this._currentAudio = null;
    this._lipSyncMode = 'none';
    this.state = { mouthOpen: 0, mouthWidth: 0.5, leftEyeOpen: 1, rightEyeOpen: 1, browY: 0, pupilX: 0, pupilY: 0, headX: 0, headY: 0, smile: 0 };
    this.target = { ...this.state };
    this.blinkTimer = 0;
    this.nextBlink = 2 + Math.random() * 4;
    this.blinkPhase = 0;
    this.time = 0;
    this.emotion = 'neutral';
  }

  init() {
    const container = document.getElementById(this.containerId);
    if (!container) return false;
    this.canvas = document.createElement('canvas');
    this.canvas.style.width = '100%';
    this.canvas.style.height = '100%';
    this.canvas.style.display = 'block';
    container.appendChild(this.canvas);
    this.ctx = this.canvas.getContext('2d');
    this.isLoaded = true;
    this._animate();
    this._onResize();
    window.addEventListener('resize', () => this._onResize());
    return true;
  }

  _onResize() {
    const container = document.getElementById(this.containerId);
    if (!container || !this.canvas) return;
    const r = container.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    this.canvas.width = r.width * dpr;
    this.canvas.height = r.height * dpr;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.w = r.width;
    this.h = r.height;
  }

  connectAudio(audioElement) {
    this.isSpeaking = true;
    this._currentAudio = audioElement;
    try {
      if (!this.audioContext || this.audioContext.state === 'closed') this.audioContext = new AudioContext();
      if (this.audioContext.state === 'suspended') this.audioContext.resume();
      this.analyser = this.audioContext.createAnalyser();
      this.analyser.fftSize = 256;
      this.analyser.smoothingTimeConstant = 0.4;
      const source = this.audioContext.createMediaElementSource(audioElement);
      source.connect(this.analyser);
      this.analyser.connect(this.audioContext.destination);
      this._lipSyncMode = 'fft';
    } catch (e) {
      this.analyser = null;
      this._lipSyncMode = 'time';
    }
    const onStop = () => { this.isSpeaking = false; this._currentAudio = null; this.target.mouthOpen = 0; };
    audioElement.addEventListener('ended', onStop, { once: true });
    audioElement.addEventListener('pause', onStop, { once: true });
  }

  createSyncedAudio(base64Audio) {
    const bytes = Uint8Array.from(atob(base64Audio), c => c.charCodeAt(0));
    const isWav = bytes[0] === 0x52 && bytes[1] === 0x49;
    const blob = new Blob([bytes], { type: isWav ? 'audio/wav' : 'audio/mpeg' });
    const url = URL.createObjectURL(blob);
    const audio = new Audio();
    audio.crossOrigin = 'anonymous';
    audio.src = url;
    return { audio, url, cleanup: () => URL.revokeObjectURL(url) };
  }

  setEmotion(name) {
    this.emotion = name;
    const p = { neutral: { smile: 0, browY: 0 }, happy: { smile: 0.7, browY: 0.1 }, sad: { smile: -0.3, browY: 0.25 }, surprised: { smile: 0, browY: 0.4 }, thinking: { smile: 0, browY: 0.2 }, excited: { smile: 0.8, browY: 0.15 } }[name] || { smile: 0, browY: 0 };
    Object.assign(this.target, p);
  }

  detectEmotion(text) {
    const l = text.toLowerCase();
    const m = { happy: ['great','awesome','glad','happy','love','sure','perfect'], sad: ['sorry','unfortunately','difficult','problem'], surprised: ['wow','incredible','really'], thinking: ['let me think','hmm','maybe','interesting','consider'], excited: ['exciting','brilliant','fantastic','definitely','cool'] };
    for (const [e, kw] of Object.entries(m)) for (const k of kw) if (l.includes(k)) { this.setEmotion(e); return e; }
    this.setEmotion('neutral');
    return 'neutral';
  }

  setCharacter(type) { if (CHARACTERS[type]) this.characterType = type; }
  static getCharacters() { return CHARACTERS; }


  _animate() {
    this.animId = requestAnimationFrame(() => this._animate());
    if (!this.ctx || !this.w) return;
    const dt = 1 / 60;
    this.time += dt;
    this._updateLipSync();
    this._updateBlink(dt);
    this._updateIdle(dt);
    this._smooth(dt);
    this._draw();
  }

  _updateLipSync() {
    if (!this.isSpeaking) return;
    if (this._lipSyncMode === 'fft' && this.analyser) {
      const d = new Uint8Array(this.analyser.frequencyBinCount);
      this.analyser.getByteFrequencyData(d);
      const sr = this.audioContext?.sampleRate || 44100;
      const bw = sr / this.analyser.fftSize;
      let low = 0, ln = 0;
      for (let i = Math.floor(85/bw); i < Math.min(Math.floor(400/bw), d.length); i++) { low += d[i]; ln++; }
      low = ln ? low/ln/255 : 0;
      let mid = 0, mn = 0;
      for (let i = Math.floor(400/bw); i < Math.min(Math.floor(2500/bw), d.length); i++) { mid += d[i]; mn++; }
      mid = mn ? mid/mn/255 : 0;
      let hi = 0, hn = 0;
      for (let i = Math.floor(2500/bw); i < Math.min(Math.floor(8000/bw), d.length); i++) { hi += d[i]; hn++; }
      hi = hn ? hi/hn/255 : 0;
      this.target.mouthOpen = Math.min((low + mid + hi) * 1.2, 1.0);
      this.target.mouthWidth = low > mid ? 0.65 : (hi > mid ? 0.35 : 0.5);
    } else if (this._currentAudio && !this._currentAudio.paused) {
      const t = this._currentAudio.currentTime;
      this.target.mouthOpen = Math.min((Math.sin(t*14)*0.5+0.5 + Math.sin(t*19)*0.3+0.3)/2, 0.9);
      this.target.mouthWidth = 0.4 + Math.sin(t*7)*0.15;
    }
  }

  _updateBlink(dt) {
    this.blinkTimer += dt;
    if (this.blinkPhase > 0) {
      this.blinkPhase += dt * 8;
      const v = this.blinkPhase < 1 ? 1 - this.blinkPhase : (this.blinkPhase < 2 ? this.blinkPhase - 1 : 1);
      this.target.leftEyeOpen = v;
      this.target.rightEyeOpen = v;
      if (this.blinkPhase >= 2) this.blinkPhase = 0;
    }
    if (this.blinkTimer >= this.nextBlink && this.blinkPhase === 0) {
      this.blinkPhase = 0.01;
      this.blinkTimer = 0;
      this.nextBlink = 2 + Math.random() * 4;
    }
  }

  _updateIdle(dt) {
    this.target.headX = Math.sin(this.time * 0.7) * 0.02;
    this.target.headY = Math.sin(this.time * 0.5) * 0.015;
    this.target.pupilX = Math.sin(this.time * 1.1) * 0.08;
    this.target.pupilY = Math.sin(this.time * 0.8) * 0.05;
    if (this.isSpeaking) {
      this.target.headX += Math.sin(this.time * 2.5) * 0.03;
      this.target.headY += Math.sin(this.time * 1.8) * 0.02;
    }
  }

  _smooth(dt) {
    const sp = 10 * dt;
    for (const k of Object.keys(this.state)) this.state[k] += (this.target[k] - this.state[k]) * Math.min(sp, 1);
  }

  _draw() {
    const ctx = this.ctx, w = this.w, h = this.h;
    if (!ctx || !w) return;
    const cx = w / 2, cy = h * 0.45;
    const sc = Math.min(w, h) / 420;
    const s = this.state;

    // Background
    const bg = ctx.createRadialGradient(cx, cy, 0, cx, cy, Math.max(w, h) * 0.7);
    bg.addColorStop(0, '#141428');
    bg.addColorStop(1, '#060610');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    ctx.save();
    ctx.translate(cx + s.headX * 80 * sc, cy + s.headY * 40 * sc);

    // Dispatch to character-specific draw
    const drawer = {
      robot: () => this._drawRobot(ctx, sc, s),
      monkey: () => this._drawMonkey(ctx, sc, s),
      cat: () => this._drawCat(ctx, sc, s),
      human: () => this._drawHuman(ctx, sc, s),
      alien: () => this._drawAlien(ctx, sc, s),
    };
    (drawer[this.characterType] || drawer.robot)();

    // Speaking glow
    if (this.isSpeaking && s.mouthOpen > 0.1) {
      ctx.shadowColor = '#76b900';
      ctx.shadowBlur = 25 * sc * s.mouthOpen;
      ctx.strokeStyle = `rgba(118,185,0,${s.mouthOpen * 0.3})`;
      ctx.lineWidth = 2 * sc;
      ctx.beginPath();
      ctx.arc(0, -10 * sc, 110 * sc, 0, Math.PI * 2);
      ctx.stroke();
      ctx.shadowBlur = 0;
    }

    ctx.restore();

    // Status
    ctx.fillStyle = '#76b900';
    ctx.font = `${10 * Math.max(sc, 0.8)}px monospace`;
    ctx.textAlign = 'center';
    ctx.fillText(this.isSpeaking ? `speaking · ${this.emotion}` : this.emotion, w / 2, h - 10);
  }

  // ─── Robot (cute chatbot style) ───────────────────────────────────
  _drawRobot(ctx, sc, s) {
    // Body (capsule shape)
    const bodyGrad = ctx.createLinearGradient(0, 60 * sc, 0, 160 * sc);
    bodyGrad.addColorStop(0, '#4dd9a0');
    bodyGrad.addColorStop(1, '#2a9d6e');
    ctx.fillStyle = bodyGrad;
    this._roundRect(ctx, -55 * sc, 60 * sc, 110 * sc, 100 * sc, 35 * sc);
    ctx.fill();

    // Head (rounded)
    const headGrad = ctx.createRadialGradient(-15 * sc, -30 * sc, 10 * sc, 0, 0, 90 * sc);
    headGrad.addColorStop(0, '#7ee8c7');
    headGrad.addColorStop(0.6, '#4dd9a0');
    headGrad.addColorStop(1, '#30b883');
    ctx.fillStyle = headGrad;
    ctx.beginPath();
    ctx.ellipse(0, -10 * sc, 80 * sc, 75 * sc, 0, 0, Math.PI * 2);
    ctx.fill();

    // Head shine
    ctx.fillStyle = 'rgba(255,255,255,0.15)';
    ctx.beginPath();
    ctx.ellipse(-20 * sc, -40 * sc, 40 * sc, 25 * sc, -0.3, 0, Math.PI * 2);
    ctx.fill();

    // Antenna
    ctx.strokeStyle = '#4dd9a0';
    ctx.lineWidth = 3 * sc;
    ctx.beginPath();
    ctx.moveTo(0, -82 * sc);
    ctx.lineTo(0, -100 * sc);
    ctx.stroke();
    // Antenna ball (glows when speaking)
    const antennaGlow = this.isSpeaking ? 0.5 + s.mouthOpen * 0.5 : 0.3;
    ctx.fillStyle = `rgba(120,240,200,${antennaGlow})`;
    ctx.shadowColor = '#7ef0c8';
    ctx.shadowBlur = 10 * sc * antennaGlow;
    ctx.beginPath();
    ctx.arc(0, -104 * sc, 6 * sc, 0, Math.PI * 2);
    ctx.fill();
    ctx.shadowBlur = 0;

    // Eyes (big, round, cute)
    this._drawCuteEyes(ctx, sc, s, '#1a1a2e', '#ffffff', 30, -18, 22, 20);

    // Mouth
    this._drawMouth(ctx, sc, s, 40 * sc, '#2a6b50');
  }

  // ─── Monkey (cute baby monkey) ────────────────────────────────────
  _drawMonkey(ctx, sc, s) {
    // Ears (behind head)
    for (const side of [-1, 1]) {
      // Outer ear
      ctx.fillStyle = '#8B5E3C';
      ctx.beginPath();
      ctx.arc(side * 82 * sc, -15 * sc, 28 * sc, 0, Math.PI * 2);
      ctx.fill();
      // Inner ear
      ctx.fillStyle = '#E8B090';
      ctx.beginPath();
      ctx.arc(side * 82 * sc, -15 * sc, 18 * sc, 0, Math.PI * 2);
      ctx.fill();
    }

    // Body
    ctx.fillStyle = '#7A4E2D';
    this._roundRect(ctx, -50 * sc, 65 * sc, 100 * sc, 90 * sc, 30 * sc);
    ctx.fill();
    // Belly
    ctx.fillStyle = '#D4A574';
    ctx.beginPath();
    ctx.ellipse(0, 95 * sc, 35 * sc, 30 * sc, 0, 0, Math.PI * 2);
    ctx.fill();

    // Head (fur)
    const furGrad = ctx.createRadialGradient(-10 * sc, -30 * sc, 10 * sc, 0, -5 * sc, 95 * sc);
    furGrad.addColorStop(0, '#A0703C');
    furGrad.addColorStop(0.7, '#8B5E3C');
    furGrad.addColorStop(1, '#6B4420');
    ctx.fillStyle = furGrad;
    ctx.beginPath();
    ctx.ellipse(0, -10 * sc, 82 * sc, 80 * sc, 0, 0, Math.PI * 2);
    ctx.fill();

    // Face (lighter area)
    ctx.fillStyle = '#E8C89A';
    ctx.beginPath();
    ctx.ellipse(0, 8 * sc, 55 * sc, 55 * sc, 0, 0, Math.PI * 2);
    ctx.fill();

    // Top fur tufts
    ctx.fillStyle = '#7A4E2D';
    for (let i = -2; i <= 2; i++) {
      ctx.beginPath();
      ctx.ellipse(i * 12 * sc, -80 * sc, 8 * sc, 15 * sc, i * 0.15, 0, Math.PI * 2);
      ctx.fill();
    }

    // Eyes (big, cute)
    this._drawCuteEyes(ctx, sc, s, '#3a2510', '#D4A050', 30, -15, 24, 22);

    // Nose (wide)
    ctx.fillStyle = '#6B4420';
    ctx.beginPath();
    ctx.ellipse(0, 18 * sc, 12 * sc, 7 * sc, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#3a2510';
    ctx.beginPath();
    ctx.ellipse(-4 * sc, 18 * sc, 3 * sc, 4 * sc, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.ellipse(4 * sc, 18 * sc, 3 * sc, 4 * sc, 0, 0, Math.PI * 2);
    ctx.fill();

    // Mouth
    this._drawMouth(ctx, sc, s, 38 * sc, '#6B4420');
  }

  // ─── Cat (cute kawaii cat) ────────────────────────────────────────
  _drawCat(ctx, sc, s) {
    // Ears (pointy, behind head)
    for (const side of [-1, 1]) {
      ctx.fillStyle = '#E8A050';
      ctx.beginPath();
      ctx.moveTo(side * 40 * sc, -65 * sc);
      ctx.lineTo(side * 70 * sc, -130 * sc);
      ctx.lineTo(side * 90 * sc, -60 * sc);
      ctx.closePath();
      ctx.fill();
      // Inner ear
      ctx.fillStyle = '#FFB0B0';
      ctx.beginPath();
      ctx.moveTo(side * 48 * sc, -70 * sc);
      ctx.lineTo(side * 68 * sc, -115 * sc);
      ctx.lineTo(side * 82 * sc, -65 * sc);
      ctx.closePath();
      ctx.fill();
    }

    // Body
    ctx.fillStyle = '#E8A050';
    this._roundRect(ctx, -55 * sc, 55 * sc, 110 * sc, 90 * sc, 35 * sc);
    ctx.fill();
    // White chest
    ctx.fillStyle = '#FFF8F0';
    ctx.beginPath();
    ctx.ellipse(0, 85 * sc, 35 * sc, 35 * sc, 0, 0, Math.PI * 2);
    ctx.fill();

    // Head
    const catGrad = ctx.createRadialGradient(-10 * sc, -25 * sc, 10 * sc, 0, 0, 85 * sc);
    catGrad.addColorStop(0, '#F0B868');
    catGrad.addColorStop(1, '#E89840');
    ctx.fillStyle = catGrad;
    ctx.beginPath();
    ctx.ellipse(0, -8 * sc, 78 * sc, 72 * sc, 0, 0, Math.PI * 2);
    ctx.fill();

    // White face patch
    ctx.fillStyle = '#FFF8F0';
    ctx.beginPath();
    ctx.ellipse(0, 10 * sc, 50 * sc, 45 * sc, 0, 0, Math.PI * 2);
    ctx.fill();

    // Stripes on forehead
    ctx.strokeStyle = '#C07830';
    ctx.lineWidth = 2.5 * sc;
    for (let i = -1; i <= 1; i++) {
      ctx.beginPath();
      ctx.moveTo(i * 15 * sc, -55 * sc);
      ctx.lineTo(i * 12 * sc, -35 * sc);
      ctx.stroke();
    }

    // Eyes (big, round)
    this._drawCuteEyes(ctx, sc, s, '#222', '#886644', 28, -12, 22, 22);

    // Cat nose (triangle)
    ctx.fillStyle = '#FF8888';
    ctx.beginPath();
    ctx.moveTo(0, 14 * sc);
    ctx.lineTo(-6 * sc, 22 * sc);
    ctx.lineTo(6 * sc, 22 * sc);
    ctx.closePath();
    ctx.fill();

    // Whiskers
    ctx.strokeStyle = '#AAA';
    ctx.lineWidth = 1.2 * sc;
    for (const side of [-1, 1]) {
      for (let i = -1; i <= 1; i++) {
        ctx.beginPath();
        ctx.moveTo(side * 25 * sc, (22 + i * 7) * sc);
        ctx.lineTo(side * 75 * sc, (18 + i * 10) * sc);
        ctx.stroke();
      }
    }

    // Mouth
    this._drawMouth(ctx, sc, s, 32 * sc, '#CC6666');

    // Tail (decorative, behind body)
    ctx.strokeStyle = '#E89840';
    ctx.lineWidth = 8 * sc;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(50 * sc, 110 * sc);
    ctx.quadraticCurveTo(100 * sc, 80 * sc, 85 * sc, 40 * sc);
    ctx.stroke();
    ctx.strokeStyle = '#C07830';
    ctx.lineWidth = 3 * sc;
    ctx.setLineDash([6 * sc, 8 * sc]);
    ctx.beginPath();
    ctx.moveTo(50 * sc, 110 * sc);
    ctx.quadraticCurveTo(100 * sc, 80 * sc, 85 * sc, 40 * sc);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // ─── Human ────────────────────────────────────────────────────────
  _drawHuman(ctx, sc, s) {
    // Neck + shoulders
    ctx.fillStyle = '#D4A574';
    this._roundRect(ctx, -18 * sc, 68 * sc, 36 * sc, 45 * sc, 8 * sc);
    ctx.fill();
    ctx.fillStyle = '#76b900';
    this._roundRect(ctx, -70 * sc, 100 * sc, 140 * sc, 60 * sc, 20 * sc);
    ctx.fill();

    // Head
    const skinGrad = ctx.createRadialGradient(-10 * sc, -20 * sc, 10 * sc, 0, 0, 90 * sc);
    skinGrad.addColorStop(0, '#F0C8A0');
    skinGrad.addColorStop(1, '#D4A574');
    ctx.fillStyle = skinGrad;
    ctx.beginPath();
    ctx.ellipse(0, -5 * sc, 75 * sc, 82 * sc, 0, 0, Math.PI * 2);
    ctx.fill();

    // Hair
    ctx.fillStyle = '#1a0e05';
    ctx.beginPath();
    ctx.ellipse(0, -40 * sc, 80 * sc, 55 * sc, 0, Math.PI, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.ellipse(-70 * sc, -20 * sc, 15 * sc, 45 * sc, 0.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.ellipse(70 * sc, -20 * sc, 15 * sc, 45 * sc, -0.2, 0, Math.PI * 2);
    ctx.fill();

    // Ears
    ctx.fillStyle = '#D4A574';
    ctx.beginPath();
    ctx.ellipse(-76 * sc, -5 * sc, 10 * sc, 18 * sc, -0.15, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.ellipse(76 * sc, -5 * sc, 10 * sc, 18 * sc, 0.15, 0, Math.PI * 2);
    ctx.fill();

    // Eyes
    this._drawCuteEyes(ctx, sc, s, '#1a0e05', '#5a3a20', 28, -15, 18, 16);

    // Nose
    ctx.strokeStyle = '#C09060';
    ctx.lineWidth = 1.5 * sc;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.quadraticCurveTo(-6 * sc, 15 * sc, -4 * sc, 18 * sc);
    ctx.quadraticCurveTo(0, 21 * sc, 4 * sc, 18 * sc);
    ctx.quadraticCurveTo(6 * sc, 15 * sc, 0, 0);
    ctx.stroke();

    // Eyebrows
    ctx.strokeStyle = '#1a0e05';
    ctx.lineWidth = 2.5 * sc;
    ctx.lineCap = 'round';
    for (const side of [-1, 1]) {
      const by = -36 * sc - s.browY * 12 * sc;
      ctx.beginPath();
      ctx.moveTo(side * 40 * sc, by + 3 * sc);
      ctx.quadraticCurveTo(side * 28 * sc, by - 4 * sc, side * 15 * sc, by);
      ctx.stroke();
    }

    // Mouth
    this._drawMouth(ctx, sc, s, 36 * sc, '#CC5050');
  }

  // ─── Alien ────────────────────────────────────────────────────────
  _drawAlien(ctx, sc, s) {
    // Body
    ctx.fillStyle = '#225544';
    this._roundRect(ctx, -45 * sc, 75 * sc, 90 * sc, 80 * sc, 25 * sc);
    ctx.fill();

    // Head (tall oval)
    const alienGrad = ctx.createRadialGradient(-10 * sc, -30 * sc, 10 * sc, 0, -10 * sc, 100 * sc);
    alienGrad.addColorStop(0, '#A0E8A0');
    alienGrad.addColorStop(0.6, '#70C870');
    alienGrad.addColorStop(1, '#408840');
    ctx.fillStyle = alienGrad;
    ctx.beginPath();
    ctx.ellipse(0, -15 * sc, 70 * sc, 95 * sc, 0, 0, Math.PI * 2);
    ctx.fill();

    // Head shine
    ctx.fillStyle = 'rgba(255,255,255,0.12)';
    ctx.beginPath();
    ctx.ellipse(-15 * sc, -55 * sc, 35 * sc, 25 * sc, -0.3, 0, Math.PI * 2);
    ctx.fill();

    // Eyes (HUGE)
    this._drawCuteEyes(ctx, sc, s, '#000000', '#112211', 32, -20, 30, 28);

    // Nostrils
    ctx.fillStyle = '#306030';
    ctx.beginPath();
    ctx.ellipse(-4 * sc, 20 * sc, 3 * sc, 4 * sc, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.ellipse(4 * sc, 20 * sc, 3 * sc, 4 * sc, 0, 0, Math.PI * 2);
    ctx.fill();

    // Mouth
    this._drawMouth(ctx, sc, s, 30 * sc, '#408850');
  }

  // ─── Shared: Cute Eyes ────────────────────────────────────────────
  _drawCuteEyes(ctx, sc, s, pupilColor, irisColor, spacing, eyeY, eyeW, eyeH) {
    for (const side of [-1, 1]) {
      const ex = side * spacing * sc;
      const ey = eyeY * sc;
      const open = side === -1 ? s.leftEyeOpen : s.rightEyeOpen;
      const ew = eyeW * sc;
      const eh = eyeH * sc * open;

      // White
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.ellipse(ex, ey, ew, eh, 0, 0, Math.PI * 2);
      ctx.fill();

      if (open > 0.15) {
        // Iris (gradient)
        const irisGrad = ctx.createRadialGradient(ex, ey, 2 * sc, ex, ey, 12 * sc * open);
        irisGrad.addColorStop(0, irisColor);
        irisGrad.addColorStop(1, pupilColor);
        ctx.fillStyle = irisGrad;
        ctx.beginPath();
        ctx.ellipse(ex + s.pupilX * 6 * sc, ey + s.pupilY * 4 * sc, 12 * sc * open, 12 * sc * open, 0, 0, Math.PI * 2);
        ctx.fill();

        // Pupil
        ctx.fillStyle = pupilColor;
        ctx.beginPath();
        ctx.ellipse(ex + s.pupilX * 6 * sc, ey + s.pupilY * 4 * sc, 6 * sc * open, 6 * sc * open, 0, 0, Math.PI * 2);
        ctx.fill();

        // Shine (two spots)
        ctx.fillStyle = 'rgba(255,255,255,0.85)';
        ctx.beginPath();
        ctx.ellipse(ex - 4 * sc, ey - 5 * sc * open, 3.5 * sc, 3.5 * sc, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = 'rgba(255,255,255,0.5)';
        ctx.beginPath();
        ctx.ellipse(ex + 3 * sc, ey + 2 * sc * open, 2 * sc, 2 * sc, 0, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  // ─── Shared: Animated Mouth ───────────────────────────────────────
  _drawMouth(ctx, sc, s, mouthY, color) {
    const mo = s.mouthOpen;
    const mw = s.mouthWidth * 60 * sc;
    const mh = mo * 20 * sc;

    if (mo > 0.05) {
      // Open mouth
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.ellipse(0, mouthY, mw * 0.45, Math.max(mh * 0.7, 3 * sc), 0, 0, Math.PI * 2);
      ctx.fill();

      // Inner dark
      ctx.fillStyle = '#1a0808';
      ctx.beginPath();
      ctx.ellipse(0, mouthY, mw * 0.35, Math.max(mh * 0.5, 2 * sc), 0, 0, Math.PI * 2);
      ctx.fill();

      // Teeth
      if (mo > 0.25) {
        ctx.fillStyle = '#f5f0e8';
        ctx.fillRect(-mw * 0.25, mouthY - mh * 0.35, mw * 0.5, Math.min(mh * 0.2, 5 * sc));
      }

      // Tongue
      if (mo > 0.5) {
        ctx.fillStyle = '#e05555';
        ctx.beginPath();
        ctx.ellipse(0, mouthY + mh * 0.15, mw * 0.15, mh * 0.15, 0, 0, Math.PI);
        ctx.fill();
      }
    } else {
      // Closed mouth with smile
      ctx.strokeStyle = color;
      ctx.lineWidth = 2 * sc;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(-18 * sc, mouthY + s.smile * -4 * sc);
      ctx.quadraticCurveTo(0, mouthY + s.smile * 8 * sc, 18 * sc, mouthY + s.smile * -4 * sc);
      ctx.stroke();
    }
  }

  // ─── Utility ──────────────────────────────────────────────────────
  _roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }

  dispose() {
    cancelAnimationFrame(this.animId);
    if (this.canvas && this.canvas.parentNode) this.canvas.parentNode.removeChild(this.canvas);
    this.isLoaded = false;
  }
}
