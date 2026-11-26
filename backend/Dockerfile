# ─── Voice Agent Backend — NVIDIA GPU + Kokoro TTS ───────────────────
# ASR: faster-whisper (GPU) | TTS: Kokoro-82M (CPU) | LLM: Ollama (host)
#
# Build:  docker build -t voice-agent-backend .
# Run:    docker run --gpus all -p 8000:8000 voice-agent-backend
# ─────────────────────────────────────────────────────────────────────

FROM nvidia/cuda:12.6.3-cudnn-runtime-ubuntu24.04

ENV DEBIAN_FRONTEND=noninteractive
ENV PYTHONUNBUFFERED=1

# System deps + espeak-ng (required by Kokoro TTS)
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 python3-pip python3-venv \
    espeak-ng \
    libsndfile1 \
    ffmpeg \
    curl \
    && rm -rf /var/lib/apt/lists/*

# Allow pip to install system-wide (PEP 668 workaround for Docker)
RUN rm -f /usr/lib/python*/EXTERNALLY-MANAGED && \
    mkdir -p /etc/pip && \
    printf "[global]\nbreak-system-packages = true\n" > /etc/pip/pip.conf

WORKDIR /app

# Python deps
COPY requirements.txt .
RUN pip3 install --no-cache-dir --timeout=300 --retries=5 -r requirements.txt

# Copy application
COPY server.py .
COPY convert_vad_model.py .
COPY wav2lip_service.py .
COPY wav2lip_setup.py .

# Copy agents module
COPY agents/ agents/

# Create directories
RUN mkdir -p faces wav2lip_models prompts documents

# Copy prompts (includes weather.json)
COPY prompts/ prompts/

# Verify weather agent dependencies work
RUN python3 -c "import httpx; import pydantic; print('Weather agent deps OK')"
RUN python3 -c "from agents.weather_tools import geocode, get_weather; print('Weather tools OK')"

# Pre-download ASR model (cached in image)
RUN python3 -c "from faster_whisper import WhisperModel; WhisperModel('base', device='cpu', compute_type='int8')" \
    && echo "ASR model cached"

# Pre-download Kokoro TTS model (cached in image, ~350MB)
RUN python3 -c "from kokoro import KPipeline; p = KPipeline(lang_code='a'); print('Kokoro TTS cached')" \
    && echo "TTS model cached"

# Download Wav2Lip models (cached in image, ~240MB total)
RUN python3 wav2lip_setup.py || echo "Wav2Lip setup completed (models may need manual download)"

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
    CMD curl -f http://localhost:8000/health || exit 1

ENV OLLAMA_URL=http://host.docker.internal:11434/v1
ENV OLLAMA_MODEL=nemotron-mini:latest
ENV ASR_MODEL=base
ENV ASR_DEVICE=cuda

CMD ["python3", "server.py", "--host", "0.0.0.0", "--port", "8000"]
