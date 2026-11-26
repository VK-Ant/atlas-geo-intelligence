/**
 * WebSocket client for Voice Agent backend.
 * Handles connection, reconnection, and message routing.
 */

const WS_RECONNECT_MS = 3000;
const WS_PING_MS = 25000;

export class AgentSocket {
  constructor(url) {
    this.url = url;
    this.ws = null;
    this.listeners = new Map();
    this.pingTimer = null;
    this.reconnectTimer = null;
    this.intentionalClose = false;
  }

  /** Register event handler. Events: open, close, message, error, status, transcript, response, audio_response, no_speech, cleared, pong */
  on(event, fn) {
    if (!this.listeners.has(event)) this.listeners.set(event, []);
    this.listeners.get(event).push(fn);
    return this;
  }

  emit(event, data) {
    const fns = this.listeners.get(event) || [];
    for (const fn of fns) fn(data);
  }

  connect() {
    this.intentionalClose = false;
    try {
      this.ws = new WebSocket(this.url);
    } catch (e) {
      this.emit('error', e);
      this.scheduleReconnect();
      return;
    }

    this.ws.onopen = () => {
      this.emit('open');
      this.startPing();
    };

    this.ws.onmessage = (e) => {
      try {
        const msg = JSON.parse(e.data);
        this.emit('message', msg);
        this.emit(msg.type, msg);
      } catch (err) {
        console.error('[WS] Parse error:', err);
      }
    };

    this.ws.onclose = () => {
      this.stopPing();
      this.emit('close');
      if (!this.intentionalClose) this.scheduleReconnect();
    };

    this.ws.onerror = (e) => {
      this.emit('error', e);
    };
  }

  send(data) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(data));
    }
  }

  sendAudio(base64Audio, sampleRate = 16000) {
    this.send({ type: 'audio', audio: base64Audio, sampleRate });
  }

  sendText(text) {
    this.send({ type: 'text', text });
  }

  clearHistory() {
    this.send({ type: 'clear' });
  }

  disconnect() {
    this.intentionalClose = true;
    this.stopPing();
    clearTimeout(this.reconnectTimer);
    this.ws?.close();
  }

  get isConnected() {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  // ── Internal ──

  startPing() {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      this.send({ type: 'ping' });
    }, WS_PING_MS);
  }

  stopPing() {
    clearInterval(this.pingTimer);
  }

  scheduleReconnect() {
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), WS_RECONNECT_MS);
  }
}
