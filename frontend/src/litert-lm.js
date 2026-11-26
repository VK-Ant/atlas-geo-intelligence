/**
 * LiteRT-LM.js — Run Gemma 4 LLM directly in the browser via WebGPU.
 *
 * Uses the official @litert-lm/core package from Google.
 * API: https://developers.google.com/edge/litert-lm/js
 *
 * Supported web models (from HuggingFace litert-community):
 *   - gemma-4-E2B-it-web.litertlm (~2.58GB, 2B params, runs on most GPUs)
 *   - gemma-4-E4B-it-web.litertlm (~3.66GB, 4B params, needs decent GPU)
 *
 * Usage:
 *   const llm = new BrowserLLM();
 *   await llm.init('gemma-4-e2b');
 *   const response = await llm.generate('Hello!');
 */

// Web-compatible models from HuggingFace litert-community
const BROWSER_MODELS = {
  'gemma-4-e2b': {
    id: 'gemma-4-e2b',
    label: 'Gemma 4 E2B (2B, WebGPU)',
    url: 'https://huggingface.co/litert-community/gemma-4-E2B-it-litert-lm/resolve/main/gemma-4-E2B-it-web.litertlm',
    size: '~2.58GB',
    params: '2B',
    memory: '~607MB runtime',
  },
  'gemma-4-e4b': {
    id: 'gemma-4-e4b',
    label: 'Gemma 4 E4B (4B, WebGPU)',
    url: 'https://huggingface.co/litert-community/gemma-4-E4B-it-litert-lm/resolve/main/gemma-4-E4B-it-web.litertlm',
    size: '~3.66GB',
    params: '4B',
    memory: '~2.2GB runtime',
  },
};

export class BrowserLLM {
  constructor() {
    this.engine = null;
    this.conversation = null;
    this.ready = false;
    this.loading = false;
    this.modelId = null;
    this.mode = 'not-loaded';
    this.listeners = {};
  }

  on(event, fn) {
    if (!this.listeners[event]) this.listeners[event] = [];
    this.listeners[event].push(fn);
    return this;
  }

  emit(event, data) {
    (this.listeners[event] || []).forEach(fn => fn(data));
  }

  /** Check if WebGPU is available */
  static async checkWebGPU() {
    if (!navigator.gpu) return { supported: false, reason: 'WebGPU not available. Use Chrome 113+.' };
    try {
      const adapter = await navigator.gpu.requestAdapter();
      if (!adapter) return { supported: false, reason: 'No WebGPU adapter found' };
      let adapterDesc = 'GPU';
      try {
        if (adapter.requestAdapterInfo) {
          const info = await adapter.requestAdapterInfo();
          adapterDesc = info.description || info.device || 'GPU';
        } else if (adapter.info) {
          adapterDesc = adapter.info.description || adapter.info.device || 'GPU';
        }
      } catch (e) { /* adapter exists, that's enough */ }
      return { supported: true, adapter: adapterDesc };
    } catch (e) {
      return { supported: false, reason: e.message };
    }
  }

  /** Get available browser models */
  static getModels() {
    return BROWSER_MODELS;
  }

  /**
   * Initialize LiteRT-LM engine with a Gemma 4 web model.
   * Downloads model on first use (~2.5-3.7GB), cached by browser after.
   */
  async init(modelKey = 'gemma-4-e2b') {
    const model = BROWSER_MODELS[modelKey];
    if (!model) throw new Error(`Unknown model: ${modelKey}`);

    // Check WebGPU
    const gpu = await BrowserLLM.checkWebGPU();
    if (!gpu.supported) {
      this.mode = 'no-webgpu';
      this.emit('error', { message: `WebGPU not available: ${gpu.reason}` });
      return { mode: 'no-webgpu', reason: gpu.reason };
    }

    this.loading = true;
    this.mode = 'loading';
    this.modelId = modelKey;
    this.emit('loading', { model: model.label, size: model.size, gpu: gpu.adapter });

    try {
      // Import the official @litert-lm/core package
      const { Engine } = await import('https://cdn.jsdelivr.net/npm/@litert-lm/core/+esm');

      // Create engine with the web-optimized model
      this.engine = await Engine.create({
        model: model.url,
      });

      // Create a conversation session
      this.conversation = await this.engine.createConversation();

      this.ready = true;
      this.loading = false;
      this.mode = 'ready';
      this.emit('ready', { model: model.label, gpu: gpu.adapter, params: model.params });

      console.log(`[LiteRT-LM] ${model.label} loaded via WebGPU on ${gpu.adapter}`);
      return { mode: 'ready', model: model.label };

    } catch (err) {
      this.loading = false;
      this.mode = 'error';
      this.emit('error', { message: err.message });
      console.error('[LiteRT-LM] Load error:', err);
      return { mode: 'error', error: err.message };
    }
  }

  /**
   * Generate a response using browser-side Gemma 4.
   * Supports streaming via onToken callback.
   *
   * @param {string} text - User message
   * @param {object} options - { onToken }
   * @returns {Promise<string>} Full response
   */
  async generate(text, options = {}) {
    if (!this.ready || !this.conversation) {
      throw new Error('Browser LLM not loaded. Select a browser model first.');
    }

    const { onToken } = options;

    try {
      let fullResponse = '';

      // Use the streaming API from @litert-lm/core
      for await (const chunk of this.conversation.sendMessageStreaming(text)) {
        const token = chunk.content?.[0]?.text || '';
        if (token) {
          fullResponse += token;
          if (onToken) onToken(token);
        }
      }

      return fullResponse.trim();
    } catch (err) {
      console.error('[LiteRT-LM] Generate error:', err);
      throw err;
    }
  }

  /**
   * Reset conversation (clear history).
   */
  async resetConversation() {
    if (this.engine) {
      this.conversation = await this.engine.createConversation();
    }
  }

  get isReady() {
    return this.ready && this.mode === 'ready';
  }

  dispose() {
    if (this.engine && this.engine.destroy) this.engine.destroy();
    this.engine = null;
    this.conversation = null;
    this.ready = false;
    this.mode = 'not-loaded';
  }
}
