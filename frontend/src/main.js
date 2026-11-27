/**
 * Atlas — Conversational AI
 * Always-on listening with auto turn-taking and barge-in interruption.
 */

import { AgentSocket } from './socket.js';
import { ConversationalAudio, HoldToSpeakRecorder, int16ToBase64, playBase64Audio } from './audio.js';
import { LiteRTVad } from './litert.js';
import { BrowserLLM } from './litert-lm.js';
import { AvatarEngine } from './avatar.js';
import { GlobeEngine } from './geoglobe.js';
import { VoiceOrb } from './voiceorb.js';
import { AnimatedFace } from './face2d.js';
import { AVATARS } from './avatars.js';

const WS_URL = `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws`;

// ─── State ──────────────────────────────────────────────────────────

const socket = new AgentSocket(WS_URL);
const vad = new LiteRTVad();
const convoAudio = new ConversationalAudio(vad);
const holdRecorder = new HoldToSpeakRecorder();
const browserLLM = new BrowserLLM();

let micMode = 'hold';
let llmMode = 'server';
let avatar = null;  // Will be AvatarEngine or AnimatedFace
let avatarMode = 'loading'; // '3d' | '2d' | 'loading'
let currentPlayback = null;    // TTS playback controller
let isAgentSpeaking = false;
let isConversing = false;      // Conversation mode active
let turnCount = 0;
let waveformRAF = null;
let audioQueue = [];
let agentName = 'Atlas';           // Queued audio chunks for sentence streaming

// ─── Audio Queue (sentence-level TTS streaming) ─────────────────────

function playNextChunk() {
  if (audioQueue.length === 0) {
    isAgentSpeaking = false;
    currentPlayback = null;
    if (avatar && avatar.isLoaded) {
      avatar.isSpeaking = false;
      avatar.setEmotion('neutral');
    }
    if (isConversing) {
      setStatus('Listening... speak naturally', 'listening');
      setPipe('listen');
    } else {
      resetPipe();
    }
    return;
  }

  isAgentSpeaking = true;
  setPipe('play');
  const chunk = audioQueue.shift();

  $('pStats').textContent = `${(chunk.total_ms / 1000).toFixed(1)}s`;
  setStatus('Agent speaking...', 'agent-speaking');

  // Play audio with avatar lip sync
  if (avatar && avatar.isLoaded) {
    const { audio, url, cleanup } = avatar.createSyncedAudio(chunk.audio);
    avatar.connectAudio(audio);

    currentPlayback = {
      audio, playing: true,
      stop() { this.playing = false; audio.pause(); cleanup(); },
    };
    audio.onended = () => { currentPlayback.playing = false; cleanup(); playNextChunk(); };
    audio.onerror = () => { currentPlayback.playing = false; cleanup(); playNextChunk(); };
    audio.play().catch(() => { cleanup(); playNextChunk(); });
  } else {
    currentPlayback = playBase64Audio(chunk.audio);
    currentPlayback.onEnd = () => { playNextChunk(); };
  }
}

function clearAudioQueue() {
  audioQueue = [];
  if (currentPlayback && currentPlayback.playing) {
    currentPlayback.stop();
  }
  currentPlayback = null;
  isAgentSpeaking = false;
}

// ─── Render ─────────────────────────────────────────────────────────

function render() {
  document.getElementById('app').innerHTML = `
    <div class="header">
      <div class="header-left">
        <div class="logo-mark">VK</div>
        <div>
          <div class="header-title" id="headerTitle"><span>Atlas</span> Geo Intelligence</div>
          <div class="header-sub" id="headerSub">nemotron-mini · kokoro tts · litert.js</div>
          <nav class="tool-nav">
            <a href="/" class="active">Assistant</a>
            <a href="hazards-dashboard.html">Hazards</a>
            <a href="farming-advisory.html">Farming</a>
            <a href="dam-analysis.html">Dams</a>
            <a href="crop-explorer.html">Crops</a>
            <a href="land-scan.html">Detect</a>
            <a href="city-reach.html">Discover</a>
            <a href="climate.html">Climate</a>
            <a href="floodwatch.html">Flood</a>
            <a href="about.html">About</a>
          </nav>
        </div>
      </div>
      <div class="header-right">
        <select class="voice-select" id="languageSelect" title="Language (speak and reply)">
          <option value="auto">Auto language</option>
          <option value="en">English</option>
          <option value="en-IN">Indian English</option>
          <option value="ta">Tamil</option>
        </select>
        <select class="voice-select" id="avatarSelect" title="Avatar"></select>
        <select class="voice-select domain-select" id="domainSelect" title="Domain">
          <option value="general">💬 General</option>
        </select>
        <select class="voice-select" id="modelSelect" title="LLM Model">
          <optgroup label="Server (Ollama)">
            <option value="nemotron-mini">Nemotron Mini 4B</option>
            <option value="gemma3:4b">Gemma 3 4B</option>
            <option value="gemma4:12b">Gemma 4 12B</option>
            <option value="qwen3:8b">Qwen 3 8B</option>
            <option value="llama3.2:3b">Llama 3.2 3B</option>
          </optgroup>
          <optgroup label="Browser (LiteRT-LM.js)">
            <option value="browser:gemma-4-e2b">Gemma 4 E2B 2B (WebGPU)</option>
            <option value="browser:gemma-4-e4b">Gemma 4 E4B 4B (WebGPU)</option>
          </optgroup>
        </select>
        <select class="voice-select" id="voiceSelect" title="TTS Voice">
          <option value="female_us">Heart (Female US)</option>
          <option value="male_us">Adam (Male US)</option>
          <option value="female_bella">Bella (Female US)</option>
          <option value="female_sarah">Sarah (Female US)</option>
          <option value="male_uk">Daniel (Male UK)</option>
          <option value="female_uk">Emma (Female UK)</option>
        </select>
        <div class="gpu-badge" id="gpuBadge">GPU: --</div>
        <div class="turn-badge" id="turnBadge">0 turns</div>
        <div class="connection-badge">
          <div class="connection-dot" id="connDot"></div>
          <span id="connText">Connecting...</span>
        </div>
      </div>
    </div>

    <div class="pipeline">
      <div class="pipe-node" id="pListen">LISTEN</div>
      <span class="pipe-sep">&rarr;</span>
      <div class="pipe-node" id="pAsr">ASR</div>
      <span class="pipe-sep">&rarr;</span>
      <div class="pipe-node" id="pLlm">LLM</div>
      <span class="pipe-sep">&rarr;</span>
      <div class="pipe-node" id="pTts">TTS</div>
      <span class="pipe-sep">&rarr;</span>
      <div class="pipe-node" id="pPlay">SPEAK</div>
      <div class="pipe-stats" id="pStats"></div>
    </div>

    <div class="main-content">
      <div class="avatar-panel" id="avatarPanel">
        <div class="avatar-canvas-wrap" id="avatarCanvas"></div>
        <div class="avatar-status" id="avatarStatus"></div>
      </div>
      <div class="globe-panel" id="globePanel">
        <div id="globeContainer"></div>
        <div class="place-card" id="placeCard">
          <img id="placePhoto" class="place-photo" alt="" />
          <div class="place-info" id="placeInfo"></div>
        </div>
        <div class="globe-wx" id="globeWx">
          <div class="gwx-place" id="gwxPlace"></div>
          <div class="gwx-coords" id="gwxCoords"></div>
          <div class="gwx-temp" id="gwxTemp">--</div>
          <div class="gwx-cond" id="gwxCond"></div>
          <div class="gwx-row"><span>Feels like</span><span id="gwxFeels">--</span></div>
          <div class="gwx-row"><span>Humidity</span><span id="gwxHum">--</span></div>
          <div class="gwx-row"><span>Wind</span><span id="gwxWind">--</span></div>
          <div class="gwx-row"><span>Sun</span><span id="gwxSun">--</span></div>
          <div class="gwx-fc" id="gwxForecast"></div>
        </div>
      </div>
      <div class="chat-panel">
        <div class="chat" id="chat">
      <div class="welcome" id="welcomeBlock">
        <div class="welcome-title" id="welcomeTitle">Atlas</div>
        <p class="welcome-desc" id="welcomeDesc">
          Ask for the famous places of any city and Atlas maps and ranks them, with why each is known
          and the local language. Or ask how far you can get, the public transport, land use, or dam change.
          Speak with the mic, or type below.
        </p>
        <div class="welcome-modes">
          <div class="mode-card">
            <div class="mode-icon">🎤</div>
            <div class="mode-label">Voice Mode</div>
            <div class="mode-desc">Click mic, speak naturally</div>
          </div>
          <div class="mode-card">
            <div class="mode-icon">⌨</div>
            <div class="mode-label">Text Mode</div>
            <div class="mode-desc">Type and press Enter</div>
          </div>
        </div>
        <div class="tech-chips">
          <span class="chip">LiteRT.js VAD</span>
          <span class="chip">Nemotron / Gemma</span>
          <span class="chip">Kokoro TTS</span>
          <span class="chip">faster-whisper</span>
          <span class="chip">WebSocket</span>
        </div>
      </div>
    </div>
    </div>
    </div>

    <div class="controls">
      <div class="waveform-wrap" id="waveWrap">
        <canvas id="waveCanvas"></canvas>
      </div>

      <div class="convo-status" id="convoStatus"></div>

      <div class="starter-chips" id="starterChips">
        <span class="s-chip">Famous places in Madurai</span>
        <span class="s-chip">Chennai best places</span>
        <span class="s-chip">Famous places in New York</span>
        <span class="s-chip">What language do people speak in Madurai</span>
        <span class="s-chip">How far can I walk from Madurai in 10 minutes?</span>
        <span class="s-chip">Public transport in Chennai</span>
        <span class="s-chip">Has the water in Vaigai Dam changed since 2020?</span>
        <span class="s-chip">What is the land use around Thanjavur?</span>
        <span class="s-chip">What is the weather in Chennai</span>
        <span class="s-chip">Show me Madurai Meenakshi temple</span>
      </div>

      <div class="input-row">
        <button class="btn btn-clear" id="btnClear" title="Clear chat">&#x2715;</button>
        <label class="btn btn-upload" id="btnUpload" title="Upload PDF for Q&A">
          <svg class="icon" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8l-6-6zm-1 2l5 5h-5V4zM6 20V4h5v7h7v9H6z"/></svg>
          <input type="file" id="pdfInput" accept=".pdf" hidden />
        </label>
        <div class="doc-badge" id="docBadge" style="display:none">
          <span id="docName"></span>
          <button class="doc-remove" id="docRemove" title="Remove document">&#x2715;</button>
        </div>
        <input type="text" class="input-field" id="inputField"
               placeholder="Type here, hold the mic to talk, or tap Call..."
               autocomplete="off" />
        <button class="btn btn-icon btn-send" id="btnSend" disabled title="Send typed message">
          <svg class="icon" viewBox="0 0 24 24"><path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z"/></svg>
        </button>
        <button class="btn btn-icon btn-mic" id="btnMic" title="Hold to talk">
          <svg class="icon" viewBox="0 0 24 24"><path d="M12 14c1.66 0 3-1.34 3-3V5c0-1.66-1.34-3-3-3S9 3.34 9 5v6c0 1.66 1.34 3 3 3zm-1-9c0-.55.45-1 1-1s1 .45 1 1v6c0 .55-.45 1-1 1s-1-.45-1-1V5zm6 6c0 2.76-2.24 5-5 5s-5-2.24-5-5H5c0 3.53 2.61 6.43 6 6.92V21h2v-3.08c3.39-.49 6-3.39 6-6.92h-2z"/></svg>
        </button>
        <button class="btn btn-icon btn-call" id="btnCall" title="Call: continuous hands-free conversation">
          <svg class="icon" viewBox="0 0 24 24"><path d="M6.6 10.8c1.4 2.8 3.8 5.1 6.6 6.6l2.2-2.2c.3-.3.7-.4 1-.2 1.1.4 2.3.6 3.6.6.6 0 1 .4 1 1V20c0 .6-.4 1-1 1C10.6 21 3 13.4 3 4c0-.6.4-1 1-1h3.5c.6 0 1 .4 1 1 0 1.2.2 2.4.6 3.6.1.4 0 .7-.2 1l-2.3 2.2z"/></svg>
        </button>
      </div>
    </div>

    <div class="footer">
      Built by <a href="https://github.com/VK-Ant" target="_blank">VK-Ant</a> &middot;
      ASR: faster-whisper &middot; LLM: Ollama/Nemotron &middot; TTS: edge-tts
    </div>

    <div class="lightbox" id="lightbox"><img id="lightboxImg" alt="" /></div>
  `;
}

// ─── DOM Helpers ────────────────────────────────────────────────────

const $ = (id) => document.getElementById(id);

function escapeHtml(s) {
  const d = document.createElement('div');
  d.textContent = s;
  return d.innerHTML;
}

function scrollChat() {
  const c = $('chat');
  c.scrollTop = c.scrollHeight;
}

// ─── Chat Messages ──────────────────────────────────────────────────

function clearWelcome() {
  const w = $('chat')?.querySelector('.welcome');
  if (w) w.remove();
}

function addMessage(role, text, meta = '') {
  clearWelcome();
  const div = document.createElement('div');
  div.className = `message ${role}`;
  div.innerHTML = `
    <div class="msg-role">${role === 'user' ? 'You' : agentName}</div>
    <div class="msg-text">${escapeHtml(text)}</div>
    ${meta ? `<div class="msg-meta">${meta}</div>` : ''}
  `;
  $('chat').appendChild(div);
  scrollChat();
}

function addWeatherMessage(text, weather, meta = '') {
  clearWelcome();
  const div = document.createElement('div');
  div.className = 'message agent weather-msg';
  const mapId = 'map-' + Date.now();
  const chartId = 'chart-' + Date.now();

  // Weather emoji from WMO code
  const weatherEmoji = (code) => {
    if (code <= 1) return '☀️';
    if (code <= 3) return '⛅';
    if (code <= 48) return '🌫️';
    if (code <= 55) return '🌧️';
    if (code <= 65) return '🌧️';
    if (code <= 77) return '❄️';
    if (code <= 82) return '🌦️';
    if (code >= 95) return '⛈️';
    return '☁️';
  };

  let weatherCard = '';
  if (weather) {
    const w = weather;
    const emoji = weatherEmoji(w.weather_code || 0);

    // Daily forecast HTML
    let forecastHtml = '';
    if (w.daily_days && w.daily_max) {
      forecastHtml = '<div class="weather-forecast">';
      for (let i = 0; i < Math.min(w.daily_days.length, 7); i++) {
        const dayEmoji = weatherEmoji(w.daily_codes?.[i] || 0);
        forecastHtml += `
          <div class="forecast-day">
            <div class="forecast-name">${w.daily_days[i]}</div>
            <div class="forecast-icon">${dayEmoji}</div>
            <div class="forecast-temps">
              <span class="temp-hi">${Math.round(w.daily_max[i])}°</span>
              <span class="temp-lo">${Math.round(w.daily_min[i])}°</span>
            </div>
          </div>`;
      }
      forecastHtml += '</div>';
    }

    weatherCard = `
      <div class="weather-card">
        <div class="weather-location">${w.place?.split(',')[0] || ''}</div>
        <div class="weather-current">
          <div class="weather-icon-big">${emoji}</div>
          <div class="weather-temp-big">${Math.round(w.temperature_c)}°C</div>
          <div class="weather-right">
            <div class="weather-desc">${w.description || ''}</div>
            <div class="weather-details">
              ${w.precipitation_mm != null ? `<span>💧 ${w.precipitation_mm}mm</span>` : ''}
              ${w.humidity_pct != null ? `<span>💦 ${w.humidity_pct}%</span>` : ''}
              ${w.wind_speed_kmh != null ? `<span>💨 ${w.wind_speed_kmh} km/h</span>` : ''}
              ${w.uv_index != null ? `<span>☀️ UV ${w.uv_index}</span>` : ''}
            </div>
          </div>
        </div>
        <div class="weather-sun-row">
          ${w.sunrise ? `<span class="sun-item">🌅 Sunrise ${w.sunrise}</span>` : ''}
          ${w.sunset ? `<span class="sun-item">🌇 Sunset ${w.sunset}</span>` : ''}
          ${w.uv_index != null ? `<span class="sun-item uv-${w.uv_index >= 8 ? 'high' : w.uv_index >= 5 ? 'mid' : 'low'}">UV Index: ${w.uv_index}</span>` : ''}
        </div>
        ${w.suggestion ? `<div class="weather-suggestion">💡 ${w.suggestion}</div>` : ''}
        <div class="weather-chart-wrap">
          <canvas id="${chartId}" height="80"></canvas>
        </div>
        ${forecastHtml}
        <div class="weather-map" id="${mapId}"></div>
      </div>
    `;
  }

  div.innerHTML = `
    <div class="msg-role">${agentName}</div>
    <div class="msg-text">${escapeHtml(text)}</div>
    ${weatherCard}
    ${meta ? `<div class="msg-meta">${meta}</div>` : ''}
  `;
  $('chat').appendChild(div);
  scrollChat();

  // Draw temperature chart
  if (weather?.hourly_temps?.length > 0) {
    setTimeout(() => {
      const canvas = document.getElementById(chartId);
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      const temps = weather.hourly_temps;
      const times = weather.hourly_times || [];
      const w = canvas.parentElement.offsetWidth;
      canvas.width = w * 2;
      canvas.height = 160;
      ctx.scale(2, 2);
      const cw = w, ch = 80;

      const minT = Math.min(...temps) - 2;
      const maxT = Math.max(...temps) + 2;
      const range = maxT - minT || 1;

      // Fill area
      ctx.beginPath();
      ctx.moveTo(0, ch);
      for (let i = 0; i < temps.length; i++) {
        const x = (i / (temps.length - 1)) * cw;
        const y = ch - ((temps[i] - minT) / range) * (ch - 20);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.lineTo(cw, ch);
      ctx.lineTo(0, ch);
      ctx.fillStyle = 'rgba(118,185,0,0.15)';
      ctx.fill();

      // Line
      ctx.beginPath();
      for (let i = 0; i < temps.length; i++) {
        const x = (i / (temps.length - 1)) * cw;
        const y = ch - ((temps[i] - minT) / range) * (ch - 20);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = '#e8a030';
      ctx.lineWidth = 2;
      ctx.stroke();

      // Labels (every 3 hours)
      ctx.fillStyle = '#888';
      ctx.font = '9px monospace';
      ctx.textAlign = 'center';
      for (let i = 0; i < temps.length; i += 3) {
        const x = (i / (temps.length - 1)) * cw;
        const y = ch - ((temps[i] - minT) / range) * (ch - 20);
        ctx.fillStyle = '#ccc';
        ctx.fillText(`${Math.round(temps[i])}`, x, y - 6);
        ctx.fillStyle = '#666';
        ctx.fillText(times[i] || '', x, ch + 10);
      }
    }, 100);
  }

  // Initialize Leaflet map
  if (weather?.latitude && weather?.longitude) {
    setTimeout(() => {
      try {
        const map = L.map(mapId, { zoomControl: false, attributionControl: false }).setView(
          [weather.latitude, weather.longitude], 11
        );
        L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 18 }).addTo(map);
        L.marker([weather.latitude, weather.longitude])
          .addTo(map)
          .bindPopup(`<b>${weather.place?.split(',')[0] || ''}</b><br>${weather.temperature_c}°C — ${weather.description || ''}`)
          .openPopup();
      } catch (e) { console.warn('[Map]', e.message); }
    }, 200);
  }
}

function showThinking(text = 'Thinking...') {
  hideThinking();
  const div = document.createElement('div');
  div.className = 'thinking';
  div.id = 'thinking';
  div.innerHTML = `<div class="dots"><span></span><span></span><span></span></div>${text}`;
  $('chat').appendChild(div);
  scrollChat();
}

function hideThinking() {
  $('thinking')?.remove();
}

// ─── Pipeline ───────────────────────────────────────────────────────

const PIPES = ['pListen', 'pAsr', 'pLlm', 'pTts', 'pPlay'];

function setPipe(stage) {
  const map = { listen: 'pListen', asr: 'pAsr', llm: 'pLlm', tts: 'pTts', play: 'pPlay' };
  PIPES.forEach(id => $(id)?.classList.remove('active'));
  if (map[stage]) $(map[stage])?.classList.add('active');
}

function resetPipe() {
  PIPES.forEach(id => $(id)?.classList.remove('active'));
  if (isConversing) setPipe('listen');
}

// ─── Conversation Status ────────────────────────────────────────────

function setStatus(text, type = '') {
  const el = $('convoStatus');
  if (!el) return;
  el.textContent = text;
  el.className = 'convo-status' + (type ? ` status-${type}` : '');
}

// ─── Waveform ───────────────────────────────────────────────────────

function startWaveform() {
  $('waveWrap')?.classList.add('active');

  function draw() {
    if (!isConversing) return;
    waveformRAF = requestAnimationFrame(draw);

    const wrap = $('waveWrap');
    const canvas = $('waveCanvas');
    if (!wrap || !canvas) return;

    const ctx = canvas.getContext('2d');
    canvas.width = wrap.offsetWidth * 2;
    canvas.height = wrap.offsetHeight * 2;
    ctx.scale(2, 2);

    const w = wrap.offsetWidth;
    const h = wrap.offsetHeight;
    const data = convoAudio.getWaveformData();

    ctx.clearRect(0, 0, w, h);
    if (!data) return;

    // Color based on state: green = listening, amber = speaking detected, red = agent speaking
    let color = '#76b900';
    if (convoAudio.isSpeaking) color = '#EF9F27';
    if (isAgentSpeaking) color = '#E24B4A';

    ctx.lineWidth = 1.5;
    ctx.strokeStyle = color;
    ctx.beginPath();

    const slice = w / data.length;
    let x = 0;
    for (let i = 0; i < data.length; i++) {
      const y = (data[i] / 128.0) * (h / 2);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
      x += slice;
    }
    ctx.lineTo(w, h / 2);
    ctx.stroke();
  }

  draw();
}

function stopWaveform() {
  cancelAnimationFrame(waveformRAF);
  $('waveWrap')?.classList.remove('active');
}

// ─── Hold-to-Speak Mode ─────────────────────────────────────────────

let holdWaveRAF = null;

async function startHoldRecording() {
  try {
    await holdRecorder.start();
    $('btnMic')?.classList.add('recording');
    $('waveWrap')?.classList.add('active');
    setPipe('listen');
    setStatus('Listening... release to send', 'speaking');

    // Draw waveform
    function draw() {
      if (!holdRecorder.isRecording) return;
      holdWaveRAF = requestAnimationFrame(draw);
      const wrap = $('waveWrap');
      const canvas = $('waveCanvas');
      if (!wrap || !canvas) return;
      const ctx = canvas.getContext('2d');
      canvas.width = wrap.offsetWidth * 2;
      canvas.height = wrap.offsetHeight * 2;
      ctx.scale(2, 2);
      const w = wrap.offsetWidth, h = wrap.offsetHeight;
      const data = holdRecorder.getWaveformData();
      ctx.clearRect(0, 0, w, h);
      if (!data) return;
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = '#EF9F27';
      ctx.beginPath();
      const slice = w / data.length;
      let x = 0;
      for (let i = 0; i < data.length; i++) {
        const y = (data[i] / 128.0) * (h / 2);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        x += slice;
      }
      ctx.lineTo(w, h / 2);
      ctx.stroke();
    }
    draw();
  } catch (err) {
    addMessage('agent', 'Could not access microphone. Check browser permissions.');
  }
}

function stopHoldRecording() {
  cancelAnimationFrame(holdWaveRAF);
  const pcm = holdRecorder.stop();
  $('btnMic')?.classList.remove('recording');
  $('waveWrap')?.classList.remove('active');

  if (pcm && pcm.length > 1600) {
    const b64 = int16ToBase64(pcm);
    showThinking('Transcribing...');
    setStatus('Processing...', 'processing');
    socket.sendAudio(b64, 16000);
  } else {
    setStatus('', '');
  }
}


// ─── Conversation Mode ──────────────────────────────────────────────

async function startConversation() {
  try {
    await convoAudio.start();
    isConversing = true;
    $('btnCall')?.classList.add('active-convo');
    if ($('btnCall')) $('btnCall').title = 'End call';
    setStatus('Listening... speak naturally', 'listening');
    setPipe('listen');
    startWaveform();
  } catch (err) {
    console.error('Mic error:', err);
    addMessage('agent', 'Could not access microphone. Check browser permissions.');
  }
}

function stopConversation() {
  isConversing = false;
  convoAudio.stop();
  stopPlayback();
  $('btnCall')?.classList.remove('active-convo');
  if ($('btnCall')) $('btnCall').title = 'Call: continuous hands-free conversation';
  setStatus('');
  resetPipe();
  stopWaveform();
}

function stopPlayback() {
  clearAudioQueue();
}

// ─── Audio Events (Conversational) ──────────────────────────────────

convoAudio
  .on('calibrating', () => {
    setStatus('Calibrating room noise... stay quiet for 2 seconds', 'processing');
  })
  .on('calibrated', (data) => {
    setStatus('Calibrated! Speak naturally now.', 'listening');
    console.log(`[VAD] Room calibrated — baseline: ${data.baseline.toFixed(5)}, speech: ${data.speechThreshold.toFixed(5)}, silence: ${data.silenceThreshold.toFixed(5)}`);
  })
  .on('speechstart', () => {
    // User started speaking
    setPipe('listen');
    setStatus('Listening...', 'speaking');

    // BARGE-IN: if agent is speaking, interrupt it
    if (isAgentSpeaking) {
      clearAudioQueue();
      hideThinking();
      setStatus('Interrupted — listening...', 'speaking');
    }
  })
  .on('speechend', ({ audio: pcmData, durationMs }) => {
    // User finished speaking — send to server
    setStatus('Processing your speech...', 'processing');

    const b64 = int16ToBase64(pcmData);
    showThinking('Transcribing...');
    socket.sendAudio(b64, 16000);
  })
  .on('level', (rms) => {
    // Could use for real-time level meter if needed
  })
  .on('listening', (active) => {
    if (active) {
      setStatus('Listening... speak naturally', 'listening');
    }
  });

// ─── Socket Events ──────────────────────────────────────────────────

let latencies = { asr: 0, llm: 0, tts: 0 };

socket
  .on('open', () => {
    $('connDot')?.classList.remove('offline');
    $('connText').textContent = 'Connected';
    fetchGpuInfo();
  })
  .on('close', () => {
    $('connDot')?.classList.add('offline');
    $('connText').textContent = 'Reconnecting...';
  })
  .on('error', () => {
    $('connDot')?.classList.add('offline');
    $('connText').textContent = 'Error';
  })
  .on('status', (msg) => {
    setPipe(msg.stage);
  })
  .on('transcript', (msg) => {
    latencies.asr = msg.latency_ms;
    hideThinking();
    addMessage('user', msg.text, `ASR: ${msg.latency_ms}ms`);
    showThinking('Atlas is thinking...');
    setStatus('Agent is thinking...', 'processing');
  })
  .on('no_speech', () => {
    hideThinking();
    if (isConversing) {
      setStatus('No speech detected — listening...', 'listening');
      setPipe('listen');
    }
  })
  // A spoken question the server recognised as a geo-tool question. The server
  // skips its own language model and TTS and hands us the text; we run the same
  // tool pipeline as a typed question, which draws on the globe and speaks the
  // answer. If, rarely, no tool matches here, fall back to the language model.
  .on('tool_intent', (msg) => {
    hideThinking();
    const text = (msg && msg.text || '').trim();
    if (!text) return;
    if (routeToolQuery(text)) {
      setStatus('', '');
    } else if (socket.isConnected) {
      socket.sendText(text);   // server text branch has no tool check, so no loop
    }
  })
  .on('response', (msg) => {
    latencies.llm = msg.latency_ms;
    if (msg.turn) {
      turnCount = msg.turn;
      const tb = $('turnBadge');
      if (tb) tb.textContent = `${turnCount} turn${turnCount !== 1 ? 's' : ''}`;
    }
    hideThinking();
    console.log('[Response] weather:', msg.weather, 'mode:', msg.mode, 'agent:', msg.agent);
    if (msg.weather && Object.keys(msg.weather).length > 0) {
      addWeatherMessage(msg.text, msg.weather, `${msg.mode === 'adk' ? 'ADK' : 'Direct'}: ${msg.latency_ms}ms`);
    } else {
      addMessage('agent', msg.text, `${msg.agent ? msg.mode || 'Agent' : 'LLM'}: ${msg.latency_ms}ms`);
    }
    setStatus('Agent is speaking...', 'agent-speaking');
    // Detect emotion from response and update avatar
    if (avatar && avatar.isLoaded) {
      avatar.detectEmotion(msg.text);
    }
  })
  .on('audio_response', (msg) => {
    // Legacy single-audio response (backwards compat)
    latencies.tts = msg.latency_ms;
    setPipe('play');
    const total = msg.total_ms || latencies.asr + latencies.llm + latencies.tts;
    $('pStats').textContent = `${(total / 1000).toFixed(1)}s`;
    isAgentSpeaking = true;
    currentPlayback = playBase64Audio(msg.audio);
    currentPlayback.onEnd = () => {
      isAgentSpeaking = false;
      currentPlayback = null;
      if (isConversing) { setStatus('Listening... speak naturally', 'listening'); setPipe('listen'); }
      else { resetPipe(); }
    };
  })
  .on('audio_chunk', (msg) => {
    // Sentence-level streaming — queue chunks for sequential playback
    audioQueue.push(msg);
    if (!isAgentSpeaking) {
      playNextChunk();
    }
  })
  .on('config', (msg) => {
    if (msg.voice) { const s = $('voiceSelect'); if (s) s.value = msg.voice; }
    if (msg.model) { const s = $('modelSelect'); if (s) s.value = msg.model; }
    if (msg.domains) {
      const sel = $('domainSelect');
      if (sel) {
        sel.innerHTML = '';
        for (const [id, info] of Object.entries(msg.domains)) {
          const opt = document.createElement('option');
          opt.value = id;
          opt.textContent = `${info.icon} ${info.name}`;
          sel.appendChild(opt);
        }
        if (msg.current_domain) sel.value = msg.current_domain;
      }
    }
    if (msg.greeting) { clearWelcome(); addMessage('agent', msg.greeting); }
    if (msg.has_document && msg.document_name) {
      $('docBadge').style.display = 'flex';
      $('docName').textContent = msg.document_name;
      $('inputField').placeholder = `Ask about ${msg.document_name}...`;
    }
  })
  .on('voice_changed', () => {})
  .on('model_changed', (msg) => {
    addMessage('agent', `Switched to ${msg.label} (${msg.vram} VRAM). Chat history cleared.`);
    turnCount = 0;
    const tb = $('turnBadge');
    if (tb) tb.textContent = '0 turns';
  })
  .on('domain_changed', (msg) => {
    addMessage('agent', msg.greeting || `Switched to ${msg.icon} ${msg.name} mode.`);
    turnCount = 0;
    const tb = $('turnBadge');
    if (tb) tb.textContent = '0 turns';
  })
  .on('pdf_loaded', (msg) => {
    $('docBadge').style.display = 'flex';
    $('docName').textContent = msg.filename;
    $('inputField').placeholder = `Ask about ${msg.filename}...`;
    addMessage('agent', `PDF loaded: ${msg.filename} (${msg.chars.toLocaleString()} characters). Ask me anything about it.`);
    setStatus('Document loaded — ask questions via voice or text', 'listening');
  })
  .on('pdf_error', (msg) => {
    addMessage('agent', `Could not load PDF: ${msg.message}`);
    setStatus('PDF error', '');
  })
  .on('document_removed', () => {
    $('docBadge').style.display = 'none';
    $('inputField').placeholder = 'Type a message or click mic to start talking...';
  })
  .on('cleared', () => {
    $('chat').innerHTML = '';
    turnCount = 0;
    const tb = $('turnBadge');
    if (tb) tb.textContent = '0 turns';
    const w = document.createElement('div');
    w.className = 'welcome';
    w.innerHTML = `
      <div class="welcome-title">Atlas</div>
      <p class="welcome-desc">Chat cleared. Click mic to start a new conversation.</p>
    `;
    $('chat').appendChild(w);
    resetPipe();
  });

// ─── GPU Info ───────────────────────────────────────────────────────

async function fetchGpuInfo() {
  try {
    const res = await fetch('/health');
    const data = await res.json();
    if (data.gpu) {
      $('gpuBadge').textContent = `${data.gpu.name} ${data.gpu.vram_used_mb}/${data.gpu.vram_total_mb}MB`;
    }
    $('connText').textContent = 'Local inference';
  } catch {}
}

// ─── Event Bindings ─────────────────────────────────────────────────

function bindEvents() {
  // ── Mic button: always hold-to-talk (press and hold, like a walkie-talkie) ──
  const mic = $('btnMic');
  mic.addEventListener('mousedown', (e) => {
    e.preventDefault();
    if (!isAgentSpeaking) startHoldRecording();
  });
  mic.addEventListener('mouseup', () => {
    if (holdRecorder.isRecording) stopHoldRecording();
  });
  mic.addEventListener('mouseleave', () => {
    if (holdRecorder.isRecording) stopHoldRecording();
  });
  mic.addEventListener('touchstart', (e) => {
    e.preventDefault();
    if (!isAgentSpeaking) startHoldRecording();
  });
  mic.addEventListener('touchend', (e) => {
    e.preventDefault();
    if (holdRecorder.isRecording) stopHoldRecording();
  });

  // ── Call button: continuous hands-free conversation (like a phone call) ──
  $('btnCall').addEventListener('click', () => {
    if (isConversing) stopConversation();
    else startConversation();
  });

  // Text send
  const input = $('inputField');
  const send = $('btnSend');

  function doSend() {
    const text = input.value.trim();
    if (!text) return;
    addMessage('user', text);
    input.value = '';
    send.disabled = true;

    // If we just asked how big an area to scan, take this reply as the answer.
    if (pendingLand) {
      const a = parseAreaAnswer(text);
      if (a) {
        const q = Object.assign({ place: pendingLand.place }, a);
        pendingLand = null;
        runLandQuery(q).finally(() => { send.disabled = !input.value.trim(); });
        return;
      }
      pendingLand = null;   // not an area answer; fall through to normal handling
    }
    showThinking('Atlas is thinking...');

    // Geo questions ("has the Vaigai dam shrunk since 2020?", "land use around
    // Thanjavur", "how far can I walk from here", public transport, raw
    // coordinates) are answered by the browser-side tools, which draw on the
    // globe and speak the result. The exact same router runs for spoken input
    // (see the 'tool_intent' handler), so a question behaves the same whether it
    // is typed or said aloud.
    if (routeToolQuery(text)) { hideThinking(); send.disabled = !input.value.trim(); return; }

    if (llmMode === 'browser' || !socket.isConnected) navigateGlobeFor(text);

    if (llmMode === 'browser' && browserLLM.isReady) {
      // Browser-side LLM — no server needed for text
      handleBrowserLLM(text);
    } else {
      // Server-side LLM via WebSocket
      if (!socket.isConnected) return;
      socket.sendText(text);
    }
  }

  input.addEventListener('input', () => { send.disabled = !input.value.trim(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); doSend(); }
  });
  send.addEventListener('click', doSend);

  // Starter question chips: fill and send
  document.querySelectorAll('.s-chip').forEach(c => c.addEventListener('click', () => {
    input.value = c.textContent;
    send.disabled = false;
    doSend();
  }));

  // Clear
  $('btnClear').addEventListener('click', () => { socket.clearHistory(); });

  // Voice selector
  $('voiceSelect')?.addEventListener('change', (e) => {
    socket.send({ type: 'set_voice', voice: e.target.value });
  });

  // Language selector (speak and reply in this language)
  $('languageSelect')?.addEventListener('change', (e) => {
    socket.send({ type: 'set_language', language: e.target.value });
    setStatus('Language set to ' + e.target.options[e.target.selectedIndex].text, '');
  });

  // Click the place photo: enlarge it and zoom the globe in for the 3D view
  $('placePhoto')?.addEventListener('click', () => {
    openLightbox($('placePhoto').src);
    if (lastPlaceLoc && globe) {
      globe.flyTo(lastPlaceLoc.lat, lastPlaceLoc.lon,
                  { label: lastPlaceLoc.label, height: 350 });
    }
  });
  $('lightbox')?.addEventListener('click', () => {
    $('lightbox').classList.remove('show');
  });

  // Model selector
  $('modelSelect')?.addEventListener('change', async (e) => {
    const value = e.target.value;

    if (value.startsWith('browser:')) {
      const modelKey = value.replace('browser:', '');
      const models = BrowserLLM.getModels();
      const model = models[modelKey];

      // Check WebGPU first
      const gpu = await BrowserLLM.checkWebGPU();
      if (!gpu.supported) {
        addMessage('agent', `WebGPU not available: ${gpu.reason}. Staying on server mode.`);
        e.target.value = 'nemotron-mini';
        return;
      }

      llmMode = 'browser';
      const size = model?.size || '~2.5GB';

      addMessage('agent',
        `Downloading Gemma 4 ${modelKey.toUpperCase()} for browser inference (${size}). ` +
        `First time only — cached after download. You can keep chatting in server mode while it downloads.`
      );

      // Fall back to server while downloading
      llmMode = 'server';
      setStatus(`Downloading browser LLM (${size})... 0%`, 'processing');

      // Track progress
      browserLLM.on('progress', (data) => {
        setStatus(`Downloading browser LLM... ${data.percent}%`, 'processing');
      });

      const result = await browserLLM.init(modelKey);

      if (result.mode === 'ready') {
        llmMode = 'browser';
        addMessage('agent',
          `Gemma 4 loaded in browser via WebGPU! ` +
          `LLM now runs entirely in Chrome — no server needed. ` +
          `Next time it loads instantly from cache.`
        );
        setStatus('Browser LLM ready (WebGPU)', 'listening');
        turnCount = 0;
        const tb = $('turnBadge');
        if (tb) tb.textContent = '0 turns';
      } else {
        llmMode = 'server';
        addMessage('agent', `Could not load browser LLM: ${result.reason || result.error}. Using server mode.`);
        setStatus('Server mode', 'listening');
        e.target.value = 'nemotron-mini';
      }
    } else {
      llmMode = 'server';
      browserLLM.dispose();
      socket.send({ type: 'set_model', model: value });
    }
  });

  // Domain selector
  $('domainSelect')?.addEventListener('change', (e) => {
    socket.send({ type: 'set_domain', domain: e.target.value });
  });

  // PDF upload
  $('pdfInput')?.addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;

    setStatus(`Uploading ${file.name}...`, 'processing');

    const reader = new FileReader();
    reader.onload = () => {
      const base64 = reader.result.split(',')[1];
      socket.send({
        type: 'upload_pdf',
        data: base64,
        filename: file.name,
      });
    };
    reader.readAsDataURL(file);
    e.target.value = ''; // Reset file input
  });

  // Remove document
  $('docRemove')?.addEventListener('click', () => {
    socket.send({ type: 'remove_document' });
    $('docBadge').style.display = 'none';
    $('inputField').placeholder = 'Type a message or click mic to start talking...';
  });
}

// ─── Browser LLM Handler ────────────────────────────────────────────

async function handleBrowserLLM(text) {
  const t0 = performance.now();
  setPipe('llm');
  setStatus('Browser LLM thinking...', 'processing');

  try {
    let response = '';
    await browserLLM.generate(text, {
      maxTokens: 256,
      temperature: 0.7,
      onToken: (token) => {
        response += token;
        // Could stream to UI here
      },
    });

    const llmMs = Math.round(performance.now() - t0);
    hideThinking();
    addMessage('agent', response, `LLM: ${llmMs}ms (browser, WebGPU)`);
    turnCount++;
    const tb = $('turnBadge');
    if (tb) tb.textContent = `${turnCount} turn${turnCount !== 1 ? 's' : ''}`;

    // Send response text to server for TTS only
    if (socket.isConnected) {
      socket.send({ type: 'tts_only', text: response });
    }
  } catch (err) {
    hideThinking();
    addMessage('agent', `Browser LLM error: ${err.message}. Try server mode.`);
    setStatus('LLM error', '');
  }
}

// Browser LLM events
browserLLM
  .on('loading', (data) => {
    console.log(`[LiteRT-LM] Loading ${data.model} (${data.size}) on ${data.gpu}`);
  })
  .on('progress', (data) => {
    setStatus(`Downloading model: ${data.percent}%`, 'processing');
  })
  .on('ready', (data) => {
    console.log(`[LiteRT-LM] Ready: ${data.model} on ${data.gpu}`);
  })
  .on('error', (data) => {
    console.warn(`[LiteRT-LM] ${data.message}`);
  });


// ─── Init ───────────────────────────────────────────────────────────

render();
bindEvents();
socket.connect();

// --- Globe (Jarvis map + weather) -----------------------------------
let globe = null;
let lastPlaceLoc = null;   // last place flown to, for the click-to-zoom 3D view
let pendingLand = null;    // a land question waiting for the user to pick an area

// Append an agent message to the chat and return its element.
function agentSay(html) {
  hideThinking(); clearWelcome();
  const div = document.createElement('div');
  div.className = 'message agent';
  div.innerHTML = '<div class="msg-role">' + agentName + '</div><div class="msg-text">' + html + '</div>';
  $('chat').appendChild(div); scrollChat();
  return div;
}

// Speak a plain-text result aloud through the browser's own voice. It is free,
// starts instantly (no server round-trip, so no lag), and works offline. Tool
// answers bypass the language model, so this is the only voice they get. The
// avatar's mouth is driven while it talks.
let toolVoiceOn = true;
function speakResult(text) {
  if (!toolVoiceOn || !text) return;
  try {
    const synth = window.speechSynthesis;
    if (!synth) return;
    synth.cancel();
    const u = new SpeechSynthesisUtterance(String(text).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
    const langSel = document.getElementById('languageSelect');
    u.lang = (langSel && langSel.value) || 'en-US';
    u.rate = 1.02; u.pitch = 1.0;
    const voices = synth.getVoices() || [];
    const pref = (u.lang || 'en').slice(0, 2).toLowerCase();
    const v = voices.find(x => x.lang && x.lang.toLowerCase().startsWith(pref));
    if (v) u.voice = v;
    const talk = (on) => { if (avatar && avatar.isLoaded) { try { avatar.isSpeaking = on; avatar.setEmotion(on ? 'happy' : 'neutral'); } catch (e) {} } };
    talk(true);
    u.onend = () => talk(false);
    u.onerror = () => talk(false);
    synth.speak(u);
  } catch (e) { /* speech unsupported; the card still shows */ }
}

// Append a conversational follow-up under a tool result: a short line and a few
// clickable chips, so the user can go deeper by voice or tap. Each chip carries
// a function that re-runs the matching tool.
function toolFollowUp(div, prompt, chips) {
  if (!div || !chips || !chips.length) return;
  const wrap = document.createElement('div');
  wrap.className = 'tool-followup';
  wrap.innerHTML = '<div class="tf-line">' + prompt + '</div>';
  const row = document.createElement('div'); row.className = 'tf-chips';
  chips.forEach(c => {
    const b = document.createElement('button'); b.className = 'tf-chip'; b.textContent = c.label;
    b.onclick = () => { addMessage('user', c.say || c.label); c.fn(); };
    row.appendChild(b);
  });
  wrap.appendChild(row);
  (div.querySelector('.msg-text') || div).appendChild(wrap);
  scrollChat();
}

// Stop whatever the server's voice is currently saying, so a tool's spoken
// answer is not talked over by a half-finished chat reply.
function stopServerSpeech() {
  try {
    audioQueue = [];
    if (currentPlayback && typeof currentPlayback.stop === 'function') currentPlayback.stop();
    isAgentSpeaking = false;
  } catch (e) { /* nothing playing */ }
}

// Append the place's spoken language under a tool result (Reach, Transport...),
// so language shows for the same place in every mode, not just Destinations.
function appendLangLine(div, place, lat, lon) {
  if (!div || !window.AtlasPlaces || !window.AtlasPlaces.language) return;
  window.AtlasPlaces.language(place, lat, lon).then(d => {
    if (d && d.languages && d.languages.length) {
      const l = document.createElement('div'); l.className = 'pl-lang';
      l.innerHTML = 'Spoken here: <b>' + d.languages.join(', ') + '</b>' + (d.region ? ' <span>&middot; ' + d.region + '</span>' : '');
      (div.querySelector('.msg-text') || div).appendChild(l); scrollChat();
    }
  });
}

// Run the right geo-tool for a free-text question. Returns true if a tool took
// it (so the caller skips the language model), false otherwise. Shared by typed
// input (doSend) and spoken input (the server's tool_intent), so a question
// works the same whether it is typed or said aloud.
function routeToolQuery(text) {
  const change = window.AtlasChange && window.AtlasChange.parse(text);
  if (change) { stopServerSpeech(); runChangeQuery(change); return true; }
  const reach = window.AtlasReach && window.AtlasReach.parse(text);
  if (reach) { stopServerSpeech(); runReachQuery(reach); return true; }
  const transit = window.AtlasTransit && window.AtlasTransit.parse(text);
  if (transit) { stopServerSpeech(); runTransitQuery(transit); return true; }
  const land = window.AtlasLand && window.AtlasLand.parse(text);
  if (land) { stopServerSpeech(); runLandQuery(land); return true; }
  const places = window.AtlasPlaces && window.AtlasPlaces.parse(text);
  if (places) { stopServerSpeech(); runPlacesQuery(places); return true; }
  const rt = window.AtlasRoute && window.AtlasRoute.parse(text);
  if (rt) { stopServerSpeech(); runRouteQuery(rt); return true; }
  const coords = parseCoords(text);
  if (coords) { stopServerSpeech(); goToCoords(coords.lat, coords.lon); return true; }
  return false;
}

// Read an area answer the user gives after being asked ("2 km", "district").
function parseAreaAnswer(text) {
  const t = (text || '').trim().toLowerCase();
  if (/\b(district|whole|full|entire)\b/.test(t)) return { district: true };
  const m = t.match(/^\s*(\d+(?:\.\d+)?)\s*(?:km|kilometers?|kilometres?)?\s*$/);
  if (m) return { radiusKm: Math.max(0.5, Math.min(parseFloat(m[1]), 25)) };
  return null;
}

// Ask the user how big an area to scan, with clickable chips.
function askLandArea(land) {
  pendingLand = { place: land.place };
  const where = land.place ? escapeHtml(land.place) : 'there';
  const opts = [['1 km', '1'], ['2 km', '2'], ['5 km', '5'], ['Whole district', 'district']];
  const chips = opts.map(o => '<button class="la-chip" data-v="' + o[1] + '">' + o[0] + '</button>').join('');
  const div = agentSay('Sure. How big an area around <b>' + where + '</b> should I scan?' +
    '<div class="la-chips">' + chips + '</div>' +
    '<div class="la-hint">A district covers everything; it is the fullest answer but takes longer.</div>');
  div.querySelectorAll('.la-chip').forEach(b => b.onclick = () => {
    const v = b.dataset.v;
    const q = v === 'district' ? { place: land.place, district: true } : { place: land.place, radiusKm: +v };
    pendingLand = null;
    addMessage('user', b.textContent);
    runLandQuery(q);
  });
}
(async () => {
  try {
    globe = new GlobeEngine('globeContainer');
    await globe.init({ googleKey: null, ionToken: null });
    console.log('[Globe] ready');
  } catch (e) {
    console.warn('[Globe] init failed:', e.message);
  }
})();

socket.on('map_action', async (msg) => {
  if (!globe) return;
  try {
    const loc = await globe.handleMapAction(msg);
    if (loc) applyGlobeLocation(loc);
    else if (msg.place) setStatus('Could not find "' + msg.place + '" on the map', '');
  } catch (e) { console.warn('[Globe] map_action failed:', e.message); }
});

// Fly the globe and fill the weather + place cards for a geocoded location.
async function applyGlobeLocation(loc) {
  if (!loc || !globe) return;
  lastPlaceLoc = loc;
  const w = await globe.getWeather(loc.lat, loc.lon);
  showGlobeWeather(loc.label, w);        // shows card even if weather is missing
  showPlaceInfo(await globe.getPlaceInfo(loc.label));
}

// Pull a place name out of a free-text query. flyToPlace geocodes it, so a
// non-place (chit-chat) simply returns nothing and the globe stays put.
function extractPlace(text) {
  let cand = (text || '').trim();
  // Strong intent lead-ins: take everything after them.
  let m = cand.match(/\b(?:show me|take me to|go to|fly to|navigate to|zoom to|visit|see)\s+(.+)$/i);
  // Otherwise the LAST preposition (greedy prefix grabs the final one), so
  // "what is the weather in Chennai" yields "Chennai", not the whole sentence.
  if (!m) m = cand.match(/^.*\b(?:in|at|near|of|about|for)\s+(.+)$/i);
  if (m) cand = m[1];
  cand = cand.replace(/[?.!,]+$/, '').replace(/\b(please|now|for me|on the map|map|globe)\b/gi, '').trim();
  if (cand.length < 2) return null;
  if (/^(hi|hello|hey|thanks|thank you|ok|okay|yes|no|bye|how are you|what'?s up)$/i.test(cand)) return null;
  return cand;
}

// Agentic GIS step: resolve the place, run the satellite comparison on the
// backend, drape the result on the globe and explain it in the chat.
async function runChangeQuery(ch) {
  const AC = window.AtlasChange;
  if (globe && globe.viewer && window.AtlasClearAll) window.AtlasClearAll(globe.viewer);
  const say = (html) => {
    hideThinking(); clearWelcome();
    const div = document.createElement('div');
    div.className = 'message agent';
    div.innerHTML = '<div class="msg-role">' + agentName + '</div><div class="msg-text">' + html + '</div>';
    $('chat').appendChild(div); scrollChat();
    return div;
  };
  let loc = null;
  if (ch.place && globe) loc = await globe.geocode(ch.place);
  if (!loc && !ch.place && lastPlaceLoc) loc = lastPlaceLoc;
  if (!loc) {
    const m = ch.place ? 'I could not find "' + escapeHtml(ch.place) + '" on the map. Try a nearby town.'
                 : 'Tell me the place too, for example: "Has the water in Vaigai Dam changed since 2020?"';
    say(m); speakResult(m);
    return;
  }
  const name = (loc.label || ch.place || '').split(',')[0];
  lastPlaceLoc = { lat: loc.lat, lon: loc.lon, label: loc.label || name };
  showThinking('Comparing satellite images of ' + name + ' (' + ch.yearA + ' and ' + ch.yearB + '), about 20 seconds...');
  const res = await AC.run({ lat: loc.lat, lon: loc.lon, layer: ch.layer, yearA: ch.yearA, yearB: ch.yearB, place: name });
  const div = say(AC.html(res));
  if (res.ok && globe && globe.viewer) AC.draw(globe.viewer, globe.Cesium, res);
  if (res.ok) {
    speakResult(res.sentence);
    const other = ch.layer === 'water' ? 'green' : 'water';
    toolFollowUp(div, 'Want me to go further?', [
      { label: 'Check ' + (other === 'green' ? 'green cover' : 'water') + ' here', say: 'And the ' + other + '?',
        fn: () => runChangeQuery(Object.assign({}, ch, { layer: other, place: name })) },
      { label: 'Land use around here', say: 'What is the land use around ' + name + '?',
        fn: () => runLandQuery({ place: name, radiusKm: 2 }) },
    ]);
  } else { speakResult(res.message || 'That comparison did not finish. Please try again in a moment.'); }
}

// Agentic GIS step: resolve the place, measure what covers the ground around
// it on the backend, colour the globe and explain the result in the chat.
async function runLandQuery(q) {
  const AL = window.AtlasLand;
  if (globe && globe.viewer && window.AtlasClearAll) window.AtlasClearAll(globe.viewer);
  const say = (html) => {
    hideThinking(); clearWelcome();
    const div = document.createElement('div');
    div.className = 'message agent';
    div.innerHTML = '<div class="msg-role">' + agentName + '</div><div class="msg-text">' + html + '</div>';
    $('chat').appendChild(div); scrollChat();
    return div;
  };
  // Whole-district scan: the backend resolves the boundary from the name.
  if (q.district) {
    const where = q.place || (lastPlaceLoc && lastPlaceLoc.label);
    if (!where) { const m = 'Tell me which district, e.g. "land use in Madurai district".'; say(m); speakResult(m); return; }
    showThinking('Reading the whole ' + escapeHtml(where) + ' district from satellite. This takes longer...');
    const dres = await AL.run({ place: where, district: true });
    const ddiv = say(AL.html(dres));
    if (dres.ok && globe && globe.viewer) { AL.draw(globe.viewer, globe.Cesium, dres); AL.bind(ddiv, globe.viewer, globe.Cesium, dres); }
    if (dres.ok) {
      speakResult(dres.sentence);
      const place = dres.place || where;
      toolFollowUp(ddiv, 'Want a closer look, or something else?', [
        { label: 'Just 2 km around', say: 'Only 2 km around ' + place, fn: () => runLandQuery({ place, radiusKm: 2 }) },
        { label: 'How far can I travel?', say: 'How far can I drive from ' + place + ' in 10 minutes?',
          fn: () => runReachQuery({ place, minutes: [5, 10, 15], mode: 'drive' }) },
      ]);
    } else { speakResult(dres.message || 'I could not read that district. Try a nearby town or a smaller area.'); }
    return;
  }
  let loc = null;
  if (q.place && globe) loc = await globe.geocode(q.place);
  if (!loc && !q.place && lastPlaceLoc) loc = lastPlaceLoc;
  if (!loc) {
    const m = q.place ? 'I could not find "' + escapeHtml(q.place) + '" on the map. Try a nearby town.'
                : 'Tell me the place too, for example: "What is the land use around Thanjavur?"';
    say(m); speakResult(m);
    return;
  }
  const name = (loc.label || q.place || '').split(',')[0];
  lastPlaceLoc = { lat: loc.lat, lon: loc.lon, label: loc.label || name };
  const r = q.radiusKm || 2;
  showThinking('Scanning the ground within ' + r + ' km of ' + name + '...');
  const res = await AL.run({ lat: loc.lat, lon: loc.lon, radiusKm: r, place: name });
  const div = say(AL.html(res));
  if (res.ok && globe && globe.viewer) {
    AL.draw(globe.viewer, globe.Cesium, res);
    AL.bind(div, globe.viewer, globe.Cesium, res);
  }
  if (res.ok) {
    speakResult(res.sentence);
    const chips = [{ label: 'Whole district', say: 'The whole district', fn: () => runLandQuery({ place: name, district: true }) }];
    if (r < 5) chips.push({ label: 'Wider — 5 km', say: 'Make it 5 km', fn: () => runLandQuery({ place: name, radiusKm: 5 }) });
    chips.push({ label: 'How far can I travel?', say: 'How far can I walk from ' + name + ' in 10 minutes?',
      fn: () => runReachQuery({ place: name, minutes: [5, 10, 15], mode: 'walk' }) });
    toolFollowUp(div, 'That is ' + r + ' km around ' + name + '. Want the fuller picture, or anything else?', chips);
  } else { speakResult(res.message || 'The scan did not finish. Please try again in a moment.'); }
}

// Reach: resolve the place, build the street graph on the backend, draw the
// reachable area on the globe and explain it.
async function runReachQuery(q) {
  const AR = window.AtlasReach;
  if (globe && globe.viewer && window.AtlasClearAll) window.AtlasClearAll(globe.viewer);
  let loc = null;
  if (q.place && globe) loc = await globe.geocode(q.place);
  if (!loc && !q.place && lastPlaceLoc) loc = lastPlaceLoc;
  if (!loc) { const m = 'Tell me the place too, e.g. "how far can I walk from Madurai in 10 minutes?"'; agentSay(m); speakResult(m); return; }
  const name = (loc.label || q.place || '').split(',')[0];
  lastPlaceLoc = { lat: loc.lat, lon: loc.lon, label: loc.label || name };
  showThinking('Building the street graph around ' + escapeHtml(name) + ' and measuring the reach...');
  const res = await AR.run({ lat: loc.lat, lon: loc.lon, minutes: q.minutes, mode: q.mode, place: name });
  const div = agentSay(AR.html(res));
  if (res.ok && globe && globe.viewer) AR.draw(globe.viewer, globe.Cesium, res, true);
  if (res.ok) appendLangLine(div, name, loc.lat, loc.lon);
  if (res.ok) {
    speakResult(res.sentence);
    const other = q.mode === 'drive' ? 'walk' : 'drive';
    toolFollowUp(div, 'Want to see it another way?', [
      { label: other === 'drive' ? 'By road instead' : 'On foot instead', say: 'What about ' + (other === 'drive' ? 'by road' : 'on foot') + '?',
        fn: () => runReachQuery({ place: name, minutes: q.minutes, mode: other }) },
      { label: 'Land use around here', say: 'What is the land use around ' + name + '?',
        fn: () => runLandQuery({ place: name, radiusKm: 2 }) },
    ]);
  } else { speakResult(res.message || 'I could not work out the reach. OpenStreetMap may be busy; try again in a minute.'); }
}

// Transit: resolve the place, pull the public-transport lines and stops on the
// backend, draw them on the globe and say the summary aloud.
async function runTransitQuery(q) {
  const AT = window.AtlasTransit;
  if (globe && globe.viewer && window.AtlasClearAll) window.AtlasClearAll(globe.viewer);
  let loc = null;
  if (q.place && globe) loc = await globe.geocode(q.place);
  if (!loc && !q.place && lastPlaceLoc) loc = lastPlaceLoc;
  if (!loc) { const m = 'Tell me the place too, e.g. "what public transport is there in Chennai?"'; agentSay(m); speakResult(m); return; }
  const name = (loc.label || q.place || '').split(',')[0];
  lastPlaceLoc = { lat: loc.lat, lon: loc.lon, label: loc.label || name };
  showThinking('Pulling the buses, trams and trains around ' + escapeHtml(name) + ' from OpenStreetMap...');
  const res = await AT.run({ lat: loc.lat, lon: loc.lon, radius_m: q.radius_m || 3000, place: name });
  const div = agentSay(AT.html(res));
  if (res.ok && globe && globe.viewer) AT.draw(globe.viewer, globe.Cesium, res, true);
  if (res.ok) appendLangLine(div, name, loc.lat, loc.lon);
  if (res.ok) {
    speakResult(res.sentence);
    toolFollowUp(div, 'Want to go further?', [
      { label: 'How far can I travel?', say: 'How far can I travel from ' + name + ' in 15 minutes by road?',
        fn: () => runReachQuery({ place: name, minutes: [5, 10, 15], mode: 'drive' }) },
      { label: 'Land use around here', say: 'What is the land use around ' + name + '?',
        fn: () => runLandQuery({ place: name, radiusKm: 2 }) },
    ]);
  } else { speakResult(res.message || 'I could not load the public transport. OpenStreetMap may be busy; try again in a minute.'); }
}

// Destinations graph: the famous places around a city, connected into one
// network (city2graph) with why each is known (Wikipedia), drawn and spoken.
async function runPlacesQuery(q) {
  const AP = window.AtlasPlaces;
  if (globe && globe.viewer && window.AtlasClearAll) window.AtlasClearAll(globe.viewer);
  let loc = null;
  if (q.place && globe) loc = await globe.geocode(q.place);
  if (!loc && !q.place && lastPlaceLoc) loc = lastPlaceLoc;
  if (!loc) { const m = 'Tell me the place too, e.g. "famous places in Madurai".'; agentSay(m); speakResult(m); return; }
  const name = (loc.label || q.place || '').split(',')[0];
  lastPlaceLoc = { lat: loc.lat, lon: loc.lon, label: loc.label || name };
  showThinking('Finding the famous places around ' + escapeHtml(name) + ' and connecting them...');
  const res = await AP.run({ lat: loc.lat, lon: loc.lon, radius_m: q.radius_m || 10000, place: name });
  const div = agentSay(AP.html(res));
  if (res.ok && globe && globe.viewer) AP.draw(globe.viewer, globe.Cesium, res, true);
  // Add the Language box in the browser, so it shows even when the backend
  // response has no language (same as the Places page does).
  if (res.ok && window.AtlasPlaces && window.AtlasPlaces.language) {
    window.AtlasPlaces.language(name, loc.lat, loc.lon).then(d => {
      if (!d.languages || !d.languages.length) return;
      const nums = div.querySelector('.ac-nums');
      if (nums && !nums.querySelector('.pl-langbox')) {
        const box = document.createElement('div'); box.className = 'pl-langbox';
        box.innerHTML = '<span>Language</span><b>' + d.languages.join(', ') + '</b>';
        nums.appendChild(box); scrollChat();
      }
    });
  }
  if (res.ok) {
    speakResult(res.sentence);
    toolFollowUp(div, 'More about ' + name + '?', [
      { label: 'How far can I travel?', say: 'How far can I drive from ' + name + ' in 10 minutes?',
        fn: () => runReachQuery({ place: name, minutes: [5, 10, 15], mode: 'drive' }) },
      { label: 'Public transport', say: 'public transport in ' + name, fn: () => runTransitQuery({ place: name }) },
    ]);
  } else { speakResult(res.message || 'I could not load the places. Wikipedia may be busy; try again in a moment.'); }
}

// Route: the driving line between two places, drawn on the globe, spoken.
async function runRouteQuery(q) {
  const AR = window.AtlasRoute;
  if (globe && globe.viewer && window.AtlasClearAll) window.AtlasClearAll(globe.viewer);
  showThinking('Working out the road route from ' + escapeHtml(q.from) + ' to ' + escapeHtml(q.to) + '...');
  const res = await AR.run({ from: q.from, to: q.to });
  const div = agentSay(AR.html(res));
  if (res.ok && globe && globe.viewer) AR.draw(globe.viewer, globe.Cesium, res, true);
  if (res.ok) {
    speakResult(res.sentence);
    const dest = (res.to || q.to).split(',')[0];
    lastPlaceLoc = res._to ? { lat: res._to.lat, lon: res._to.lon, label: dest } : lastPlaceLoc;
    toolFollowUp(div, 'Look at ' + dest + '?', [
      { label: 'Famous places', say: 'famous places in ' + dest, fn: () => runPlacesQuery({ place: dest }) },
      { label: 'How far can I get?', say: 'how far can I drive from ' + dest + ' in 10 minutes?', fn: () => runReachQuery({ place: dest, minutes: [5, 10, 15], mode: 'drive' }) },
      { label: 'Land use', say: 'land use around ' + dest, fn: () => runLandQuery({ place: dest, radiusKm: 2 }) },
    ]);
  } else { speakResult(res.message || 'I could not work out that route. Try nearby towns.'); }
}

// Detect "lat, lon" (or "lat lon") so a raw coordinate flies there directly.
function parseCoords(text) {
  const m = (text || '').match(/^\s*(-?\d{1,2}(?:\.\d+)?)\s*[,\s]\s*(-?\d{1,3}(?:\.\d+)?)\s*$/);
  if (!m) return null;
  const lat = parseFloat(m[1]), lon = parseFloat(m[2]);
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  return { lat, lon };
}

// Fly to exact coordinates, name them by reverse geocoding, fill the cards.
async function goToCoords(lat, lon) {
  if (!globe) return;
  globe.flyTo(lat, lon, { label: lat.toFixed(4) + ', ' + lon.toFixed(4), height: 12000 });
  let name = null;
  try { name = await globe._reverseGeocode(lat, lon); } catch (e) { /* offline */ }
  const label = name ? name.split(',').slice(0, 2).join(',') : (lat.toFixed(4) + ', ' + lon.toFixed(4));
  lastPlaceLoc = { lat, lon, label };
  const w = await globe.getWeather(lat, lon);
  showGlobeWeather(label, w);
  if (name) showPlaceInfo(await globe.getPlaceInfo(name.split(',')[0]));
}

// Navigate the globe straight from the user's text. Used for the in-browser
// LLM and when offline, so navigation works the same for every model.
async function navigateGlobeFor(text) {
  if (!globe) return;
  const place = extractPlace(text);
  if (!place) return;
  try {
    const loc = await globe.flyToPlace(place);
    if (loc) applyGlobeLocation(loc);
  } catch (e) { console.warn('[Globe] client navigation failed:', e.message); }
}

function showGlobeWeather(place, w) {
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
  const html = (id, v) => { const el = document.getElementById(id); if (el) el.innerHTML = v; };
  set('gwxPlace', (place || '').split(',')[0]);
  const coordEl = document.getElementById('gwxCoords');
  if (w) {
    set('gwxTemp', (w.tempC != null ? Math.round(w.tempC) : '--') + '\u00B0C');
    set('gwxCond', w.text || '');
    set('gwxFeels', w.feelsC != null ? Math.round(w.feelsC) + '\u00B0C' : '--');
    set('gwxHum', w.humidity != null ? w.humidity + '%' : '--');
    set('gwxWind', w.windKph != null ? Math.round(w.windKph) + ' km/h' : '--');
    set('gwxSun', (w.sunrise && w.sunset) ? (w.sunrise + ' / ' + w.sunset) : '--');
    if (coordEl) coordEl.textContent = (w.lat != null && w.lon != null)
      ? ('Lat ' + w.lat.toFixed(4) + ', Lon ' + w.lon.toFixed(4)) : '';
    // Forecast strip
    if (w.forecast && w.forecast.length) {
      html('gwxForecast', w.forecast.map(f =>
        '<div class="fc-day">' +
          '<div class="fc-d">' + f.day + '</div>' +
          '<div class="fc-hi">' + (f.max != null ? f.max + '\u00B0' : '--') + '</div>' +
          '<div class="fc-lo">' + (f.min != null ? f.min + '\u00B0' : '') + '</div>' +
          (f.rain != null ? '<div class="fc-r">' + f.rain + '%</div>' : '<div class="fc-r">&nbsp;</div>') +
        '</div>').join(''));
    } else {
      html('gwxForecast', '');
    }
  } else {
    set('gwxTemp', '--');
    set('gwxCond', 'Weather unavailable');
    set('gwxFeels', '--'); set('gwxHum', '--'); set('gwxWind', '--'); set('gwxSun', '--');
    if (coordEl) coordEl.textContent = '';
    html('gwxForecast', '');
  }
  const card = document.getElementById('globeWx');
  if (card) card.classList.add('show');
}

function showPlaceInfo(info) {
  const card = document.getElementById('placeCard');
  const img = document.getElementById('placePhoto');
  const txt = document.getElementById('placeInfo');
  const photo = info && info.photo;
  const extract = info && info.extract;
  if (img) {
    if (photo) { img.src = photo; img.style.display = 'block'; }
    else { img.style.display = 'none'; img.removeAttribute('src'); }
  }
  if (txt) txt.textContent = extract || '';
  if (card) {
    if (photo || extract) card.classList.add('show');
    else card.classList.remove('show');
  }
}

function openLightbox(src) {
  const lb = document.getElementById('lightbox');
  const im = document.getElementById('lightboxImg');
  if (!lb || !im || !src) return;
  im.src = src;
  lb.classList.add('show');
}

// ─── Initialize Avatar (3D first, 2D fallback) ─────────────────────
(async () => {
  const status = document.getElementById('avatarStatus');
  const sel = document.getElementById('avatarSelect');

  // Populate dropdown from scanned GLB files
  const glbAvatars = AVATARS || [];
  if (sel) {
    sel.innerHTML = '';
    const glowOpt = document.createElement('option');
    glowOpt.value = 'glow';
    glowOpt.textContent = 'Glow (Jarvis)';
    glowOpt.selected = true;
    sel.appendChild(glowOpt);
    glbAvatars.forEach((a) => {
      const opt = document.createElement('option');
      opt.value = a.path;
      opt.textContent = a.name;
      sel.appendChild(opt);
    });
    // Add 2D character options
    const chars = AnimatedFace.getCharacters();
    for (const [key, ch] of Object.entries(chars)) {
      const opt = document.createElement('option');
      opt.value = `2d:${key}`;
      opt.textContent = `2D ${ch.name}`;
      sel.appendChild(opt);
    }
  }

  // Default presence: the Jarvis glow orb (Siri-style, audio reactive)
  try {
    const orb = new VoiceOrb('avatarCanvas');
    await orb.init();
    avatar = orb;
    avatarMode = 'glow';
    if (status) status.textContent = 'Glow';
  } catch (e) {
    console.warn('[Glow] init failed:', e.message);
  }

  // Try loading first 3D avatar only if the glow failed
  if (!avatar && glbAvatars.length > 0) {
    await new Promise(r => setTimeout(r, 500));
    const engine = new AvatarEngine('avatarCanvas');
    try {
      const loaded = await engine.init(glbAvatars[0].path);
      if (loaded) {
        avatar = engine;
        avatarMode = '3d';
        if (status) status.textContent = glbAvatars[0].name;
        console.log(`[Avatar] 3D loaded: ${glbAvatars[0].name}`);
      } else {
        throw new Error('GLB loaded but no morph targets');
      }
    } catch (e) {
      console.log('[Avatar] 3D partial load, keeping it:', e.message);
      avatar = engine;
      avatarMode = '3d';
      if (status) status.textContent = glbAvatars[0].name;
    }
  }

  // Fallback to 2D face if no 3D
  if (!avatar) {
    const face2d = new AnimatedFace('avatarCanvas');
    face2d.init();
    avatar = face2d;
    avatarMode = '2d';
    if (status) status.textContent = '2D Face';
    console.log('[Avatar] Using 2D animated face');
  }

  // Avatar selector handler
  if (sel) {
    sel.addEventListener('change', async (e) => {
      const value = e.target.value;
      if (status) status.textContent = 'Loading...';

      // Dispose current
      if (avatar && avatar.dispose) avatar.dispose();
      avatar = null;

      // Clear canvas container
      const container = document.getElementById('avatarCanvas');
      if (container) container.innerHTML = '';

      await new Promise(r => setTimeout(r, 300));

      if (value === 'glow') {
        const orb = new VoiceOrb('avatarCanvas');
        await orb.init();
        avatar = orb;
        avatarMode = 'glow';
        if (status) status.textContent = 'Glow';
      } else if (value.startsWith('2d:')) {
        const charType = value.replace('2d:', '');
        const face2d = new AnimatedFace('avatarCanvas', charType);
        face2d.init();
        avatar = face2d;
        avatarMode = '2d';
        if (status) status.textContent = `2D ${charType}`;
      } else {
        const engine = new AvatarEngine('avatarCanvas');
        try {
          await engine.init(value);
          avatar = engine;
          avatarMode = '3d';
          if (status) status.textContent = sel.options[sel.selectedIndex].text;
        } catch (err) {
          // Fallback to 2D
          const face2d = new AnimatedFace('avatarCanvas', 'monkey');
          face2d.init();
          avatar = face2d;
          avatarMode = '2d';
          if (status) status.textContent = '2D Monkey (fallback)';
        }
      }
    });
  }
})();

// Initialize LiteRT VAD
(async () => {
  const result = await vad.init();
  console.log(`[LiteRT] VAD: ${result.mode}`, result);

  // Update pipeline label
  const pListen = document.getElementById('pListen');
  if (pListen) {
    pListen.textContent = result.mode === 'litert' ? 'LiteRT' : 'LISTEN';
    pListen.title = result.mode === 'litert'
      ? 'LiteRT.js neural VAD — speech detection in browser'
      : `Energy-based VAD (${result.error || 'model not found'})`;
  }

  // Update connection text
  const connText = document.getElementById('connText');
  if (connText && result.mode === 'litert') {
    connText.textContent = 'Local + LiteRT.js VAD';
  }
})();
