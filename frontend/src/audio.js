/**
 * Continuous Audio System — Always-on mic with adaptive VAD.
 *
 * Flow:
 *   1. User clicks "Start conversation" once
 *   2. First 2 seconds: calibrates to room noise level
 *   3. Speech = 2.5x louder than room baseline
 *   4. Silence = back to near-baseline for 1.5s → sends audio
 *   5. Max 30s speech timeout → force-sends if silence never detected
 *   6. If user speaks during TTS → interrupts
 */

const SAMPLE_RATE = 16000;
const CHUNK_SIZE = 4096;

// Adaptive VAD — thresholds set after calibration
const CALIBRATION_MS = 2000;       // 2 seconds to measure room noise
const SPEECH_MULTIPLIER = 2.5;     // Speech must be 2.5x louder than baseline
const SILENCE_MULTIPLIER = 1.3;    // Back within 1.3x of baseline = silence
const SPEECH_START_MS = 200;       // Sustained speech for 200ms to confirm
const SILENCE_END_MS = 1500;       // 1.5s silence → end of turn
const MIN_SPEECH_MS = 300;         // Ignore < 300ms speech
const MAX_SPEECH_MS = 30000;       // Force-send after 30s (safety timeout)

export class ConversationalAudio {
  constructor(vadInstance = null) {
    this.stream = null;
    this.audioContext = null;
    this.analyser = null;
    this.processor = null;
    this.source = null;

    this.vad = vadInstance;          // LiteRT VAD instance
    this.isListening = false;
    this.isCalibrating = false;     // True during room noise measurement
    this.isCalibrated = false;
    this.isSpeaking = false;        // User is currently speaking
    this.speechBuffer = [];         // Buffered audio during speech
    this.speechStartTime = 0;
    this.silenceStartTime = 0;
    this.candidateSpeechStart = 0;

    // Adaptive thresholds — set after calibration
    this.baselineRMS = 0.003;       // Default until calibrated
    this.speechThreshold = 0.008;   // Will be baselineRMS * SPEECH_MULTIPLIER
    this.silenceThreshold = 0.004;  // Will be baselineRMS * SILENCE_MULTIPLIER
    this.calibrationSamples = [];

    this.listeners = {};
    this.currentRMS = 0;
  }

  on(event, fn) {
    if (!this.listeners[event]) this.listeners[event] = [];
    this.listeners[event].push(fn);
    return this;
  }

  emit(event, data) {
    (this.listeners[event] || []).forEach(fn => fn(data));
  }

  async start() {
    if (this.isListening) return;

    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        sampleRate: SAMPLE_RATE,
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });

    this.audioContext = new AudioContext({ sampleRate: SAMPLE_RATE });
    this.source = this.audioContext.createMediaStreamSource(this.stream);

    // Analyser for waveform visualization
    this.analyser = this.audioContext.createAnalyser();
    this.analyser.fftSize = 2048;
    this.source.connect(this.analyser);

    // Processor for raw PCM + VAD
    this.processor = this.audioContext.createScriptProcessor(CHUNK_SIZE, 1, 1);
    this.processor.onaudioprocess = (e) => this._processChunk(e);
    this.source.connect(this.processor);
    this.processor.connect(this.audioContext.destination);

    this.isListening = true;
    this.isSpeaking = false;
    this.speechBuffer = [];

    // Start calibration phase
    this.isCalibrating = true;
    this.isCalibrated = false;
    this.calibrationSamples = [];
    this.calibrationStart = Date.now();
    this.emit('calibrating', true);
    this.emit('listening', true);
  }

  stop() {
    this.isListening = false;
    this.isSpeaking = false;
    this.stream?.getTracks().forEach(t => t.stop());
    this.processor?.disconnect();
    this.source?.disconnect();
    if (this.audioContext) {
      this.audioContext.close().catch(() => {});
      this.audioContext = null;
    }
    this.analyser = null;
    this.speechBuffer = [];
    this.emit('listening', false);
  }

  _processChunk(e) {
    if (!this.isListening) return;

    const float32 = e.inputBuffer.getChannelData(0);
    const now = Date.now();

    // Calculate RMS energy
    let sumSq = 0;
    for (let i = 0; i < float32.length; i++) {
      sumSq += float32[i] * float32[i];
    }
    this.currentRMS = Math.sqrt(sumSq / float32.length);

    // Convert to int16 for buffering
    const int16 = new Int16Array(float32.length);
    for (let i = 0; i < float32.length; i++) {
      int16[i] = Math.max(-32768, Math.min(32767, float32[i] * 32768));
    }

    // ── Use LiteRT neural VAD if available, else adaptive energy-based ──
    let isSpeechDetected = false;
    if (this.vad && this.vad.ready && this.vad.mode === 'litert') {
      const result = this.vad.detect(float32);
      isSpeechDetected = result.isSpeech;
      this.emit('vad', result);
    } else {
      isSpeechDetected = this.currentRMS > this.speechThreshold;
    }

    // For silence: always use raw RMS against adaptive threshold
    const isSilent = this.currentRMS < this.silenceThreshold;

    // ── Calibration phase: measure room noise ──
    if (this.isCalibrating) {
      this.calibrationSamples.push(this.currentRMS);
      if (now - this.calibrationStart >= CALIBRATION_MS) {
        // Calculate baseline from median (not mean — avoids spike bias)
        const sorted = [...this.calibrationSamples].sort((a, b) => a - b);
        this.baselineRMS = sorted[Math.floor(sorted.length / 2)];
        this.speechThreshold = Math.max(this.baselineRMS * SPEECH_MULTIPLIER, 0.003);
        this.silenceThreshold = Math.max(this.baselineRMS * SILENCE_MULTIPLIER, 0.002);

        this.isCalibrating = false;
        this.isCalibrated = true;
        this.calibrationSamples = [];

        console.log(`[VAD] Calibrated — room baseline: ${this.baselineRMS.toFixed(5)}, speech threshold: ${this.speechThreshold.toFixed(5)}, silence threshold: ${this.silenceThreshold.toFixed(5)}`);
        this.emit('calibrated', {
          baseline: this.baselineRMS,
          speechThreshold: this.speechThreshold,
          silenceThreshold: this.silenceThreshold,
        });
      }
      return; // Don't process speech during calibration
    }

    if (!this.isSpeaking) {
      // ── Waiting for speech ──
      if (isSpeechDetected) {
        if (!this.candidateSpeechStart) {
          this.candidateSpeechStart = now;
        }
        if (now - this.candidateSpeechStart >= SPEECH_START_MS) {
          this.isSpeaking = true;
          this.speechStartTime = this.candidateSpeechStart;
          this.silenceStartTime = 0;
          this.speechBuffer = [];
          this.emit('speechstart');
        }
      } else {
        this.candidateSpeechStart = 0;
      }

      // Always buffer a small lookback (500ms) so we don't clip the start
      this.speechBuffer.push(int16);
      if (this.speechBuffer.length > 8) {
        this.speechBuffer.shift(); // Keep ~500ms lookback
      }

    } else {
      // ── Currently in speech ──
      this.speechBuffer.push(int16);

      if (isSilent) {
        if (!this.silenceStartTime) {
          this.silenceStartTime = now;
        }
        // End of turn after sustained silence
        if (now - this.silenceStartTime >= SILENCE_END_MS) {
          const duration = now - this.speechStartTime;
          if (duration >= MIN_SPEECH_MS) {
            const audio = this._mergeBuffers();
            this.emit('speechend', { audio, durationMs: duration });
          }
          this.isSpeaking = false;
          this.speechBuffer = [];
          this.silenceStartTime = 0;
          this.candidateSpeechStart = 0;
        }
      } else {
        this.silenceStartTime = 0; // Reset silence timer if speech resumes
      }

      // Safety timeout: force-send if speaking for too long (noisy room fallback)
      const elapsed = now - this.speechStartTime;
      if (elapsed >= MAX_SPEECH_MS) {
        console.log(`[VAD] Max speech timeout (${MAX_SPEECH_MS / 1000}s) — force sending`);
        const audio = this._mergeBuffers();
        this.emit('speechend', { audio, durationMs: elapsed });
        this.isSpeaking = false;
        this.speechBuffer = [];
        this.silenceStartTime = 0;
        this.candidateSpeechStart = 0;
      }
    }

    // Emit level for visualization
    this.emit('level', this.currentRMS);

    // Debug: log RMS every 500ms (check browser console)
    if (!this._lastLog || now - this._lastLog > 500) {
      this._lastLog = now;
      console.log(`[MIC] RMS: ${this.currentRMS.toFixed(5)} | speaking: ${this.isSpeaking} | speech: ${isSpeechDetected} | silent: ${isSilent}`);
    }
  }

  _mergeBuffers() {
    const totalLen = this.speechBuffer.reduce((a, c) => a + c.length, 0);
    const merged = new Int16Array(totalLen);
    let offset = 0;
    for (const chunk of this.speechBuffer) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    return merged;
  }

  /** Get waveform data for canvas */
  getWaveformData() {
    if (!this.analyser) return null;
    const data = new Uint8Array(this.analyser.frequencyBinCount);
    this.analyser.getByteTimeDomainData(data);
    return data;
  }
}

/** Convert Int16Array to base64 */
export function int16ToBase64(int16Array) {
  const bytes = new Uint8Array(int16Array.buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/** Play base64 audio (WAV or MP3), returns a controller to stop playback */
export function playBase64Audio(base64Audio) {
  const bytes = Uint8Array.from(atob(base64Audio), c => c.charCodeAt(0));
  // Detect format: WAV starts with "RIFF", otherwise assume MP3
  const isWav = bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46;
  const mime = isWav ? 'audio/wav' : 'audio/mpeg';
  const blob = new Blob([bytes], { type: mime });
  const url = URL.createObjectURL(blob);
  const audio = new Audio(url);

  const controller = {
    audio,
    playing: true,
    stop() {
      this.playing = false;
      audio.pause();
      audio.currentTime = 0;
      URL.revokeObjectURL(url);
    },
    onEnd: null,
  };

  audio.onended = () => {
    controller.playing = false;
    URL.revokeObjectURL(url);
    if (controller.onEnd) controller.onEnd();
  };

  audio.play().catch(() => { controller.playing = false; });
  return controller;
}


/**
 * Hold-to-speak Recorder — simple, reliable, works in any environment.
 * Hold mic button → speak → release → audio sent.
 */
export class HoldToSpeakRecorder {
  constructor() {
    this.stream = null;
    this.audioContext = null;
    this.analyser = null;
    this.processor = null;
    this.source = null;
    this.chunks = [];
    this.isRecording = false;
  }

  async start() {
    this.chunks = [];
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { sampleRate: 16000, channelCount: 1, echoCancellation: true, noiseSuppression: true },
    });
    this.audioContext = new AudioContext({ sampleRate: 16000 });
    this.source = this.audioContext.createMediaStreamSource(this.stream);
    this.analyser = this.audioContext.createAnalyser();
    this.analyser.fftSize = 2048;
    this.source.connect(this.analyser);

    this.processor = this.audioContext.createScriptProcessor(4096, 1, 1);
    this.processor.onaudioprocess = (e) => {
      if (!this.isRecording) return;
      const f32 = e.inputBuffer.getChannelData(0);
      const i16 = new Int16Array(f32.length);
      for (let i = 0; i < f32.length; i++) i16[i] = Math.max(-32768, Math.min(32767, f32[i] * 32768));
      this.chunks.push(i16);
    };
    this.source.connect(this.processor);
    this.processor.connect(this.audioContext.destination);
    this.isRecording = true;
  }

  stop() {
    this.isRecording = false;
    this.stream?.getTracks().forEach(t => t.stop());
    this.processor?.disconnect();
    this.source?.disconnect();

    let result = null;
    if (this.chunks.length > 0) {
      const total = this.chunks.reduce((a, c) => a + c.length, 0);
      const merged = new Int16Array(total);
      let off = 0;
      for (const c of this.chunks) { merged.set(c, off); off += c.length; }
      result = merged;
    }
    this.chunks = [];
    if (this.audioContext) { this.audioContext.close().catch(() => {}); this.audioContext = null; }
    this.analyser = null;
    return result;
  }

  getWaveformData() {
    if (!this.analyser) return null;
    const d = new Uint8Array(this.analyser.frequencyBinCount);
    this.analyser.getByteTimeDomainData(d);
    return d;
  }
}
