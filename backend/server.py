"""
Voice Agent Backend — Production API Server
FastAPI + WebSocket | ASR + LLM + TTS Pipeline
Optimized for Indian English conversational AI.

Endpoints:
    GET  /health          → Health check + GPU status
    GET  /config          → Current model configuration
    GET  /voices          → Available TTS voices
    WS   /ws              → Voice agent WebSocket
    POST /api/transcribe  → REST endpoint for ASR only
    POST /api/chat        → REST endpoint for LLM only

Run:
    python server.py
    python server.py --port 8000 --voice male
    python server.py --model qwen3:8b --asr-model small
"""

# ─── CUDA DLL Fix (MUST be first) ───────────────────────────────────
import os
import sys
import importlib


def _fix_cuda_dll_paths():
    libs = [
        "nvidia.cublas", "nvidia.cudnn", "nvidia.cufft",
        "nvidia.cusolver", "nvidia.cusparse", "nvidia.nvjitlink",
    ]
    count = 0
    for name in libs:
        try:
            mod = importlib.import_module(name)
            for base in mod.__path__:
                for sub in ["lib", "bin"]:
                    d = os.path.join(base, sub)
                    if os.path.isdir(d) and d not in os.environ.get("PATH", ""):
                        os.environ["PATH"] = d + os.pathsep + os.environ["PATH"]
                        count += 1
        except ImportError:
            pass
    return count


_cuda_paths = _fix_cuda_dll_paths()
# ─────────────────────────────────────────────────────────────────────

import argparse
import asyncio
import base64
import json
import logging
import re
import tempfile
import time
from dataclasses import dataclass, field

import numpy as np
from fastapi import FastAPI, WebSocket, WebSocketDisconnect, HTTPException, UploadFile, File
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

# ─── Logging ─────────────────────────────────────────────────────────

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%H:%M:%S",
)
log = logging.getLogger("voice-agent")

# Optional Tamil TTS. Falls back to Kokoro if transformers/model are missing.
try:
    from tamil_tts import TamilTTS, has_tamil
    _tamil_tts_ok = TamilTTS.available()
except Exception:
    _tamil_tts_ok = False

    def has_tamil(_text):
        return False


# ─── LLM Model Presets ───────────────────────────────────────────────

LLM_PRESETS = {
    "nemotron-mini": {
        "id": "nemotron-mini",
        "label": "Nemotron Mini 4B (NVIDIA)",
        "vram": "~4.2GB",
        "desc": "Conversational, concise responses",
    },
    "gemma3:4b": {
        "id": "gemma3:4b",
        "label": "Gemma 3 4B (Google)",
        "vram": "~3.5GB",
        "desc": "Reasoning, multilingual, fast",
    },
    "gemma4:12b": {
        "id": "gemma4:12b",
        "label": "Gemma 4 12B (Google)",
        "vram": "~7.5GB",
        "desc": "Highest quality, tight on 8GB",
    },
    "qwen3:8b": {
        "id": "qwen3:8b",
        "label": "Qwen 3 8B (Alibaba)",
        "vram": "~5.5GB",
        "desc": "Strong all-rounder",
    },
    "llama3.2:3b": {
        "id": "llama3.2:3b",
        "label": "Llama 3.2 3B (Meta)",
        "vram": "~2.5GB",
        "desc": "Lightweight, fast",
    },
}


# ─── Kokoro TTS Voices (local, 82M model, CPU-only, fully offline) ───

TTS_VOICES = {
    "male_us":    {"id": "am_adam",    "lang": "a", "label": "Adam (Male, US English)"},
    "female_us":  {"id": "af_heart",   "lang": "a", "label": "Heart (Female, US English)"},
    "male_uk":    {"id": "bm_daniel",  "lang": "b", "label": "Daniel (Male, UK English)"},
    "female_uk":  {"id": "bf_emma",    "lang": "b", "label": "Emma (Female, UK English)"},
    "female_bella": {"id": "af_bella", "lang": "a", "label": "Bella (Female, US English)"},
    "female_sarah": {"id": "af_sarah", "lang": "a", "label": "Sarah (Female, US English)"},
}

# Whisper hallucination phrases — filter these out
WHISPER_HALLUCINATIONS = {
    "thank you.", "thanks for watching.", "bye.", "you", "the", ".",
    "thank you for watching.", "subscribe", "thanks.", "thank you",
    "please subscribe.", "like and subscribe.", "see you next time.",
    "bye bye.", "music",
}


# ─── Configuration ───────────────────────────────────────────────────

@dataclass
class AppConfig:
    host: str = "0.0.0.0"
    port: int = 8000
    model: str = "nemotron-mini"
    ollama_url: str = os.getenv(
        "OLLAMA_URL",
        "http://localhost:11434/v1")
    
    asr_model: str = "small"   # better for Indian English accents and Tamil
    asr_device: str = "cuda"
    tts_voice_key: str = "female_us"
    max_tokens: int = 512
    temperature: float = 0.7
    max_history: int = 30
    cors_origins: list[str] = None

    def __post_init__(self):
        if self.cors_origins is None:
            self.cors_origins = [
                "http://localhost:5173",
                "http://localhost:5174",
                "http://localhost:3000",
                "http://127.0.0.1:5173",
                "http://127.0.0.1:5174",
                "http://127.0.0.1:3000",
                "http://localhost:8080",
                "http://127.0.0.1:8080",
            ]

    @property
    def tts_voice(self) -> str:
        return TTS_VOICES.get(self.tts_voice_key, TTS_VOICES["female_us"])["id"]

    @property
    def tts_lang(self) -> str:
        return TTS_VOICES.get(self.tts_voice_key, TTS_VOICES["female_us"])["lang"]

    @property
    def system_prompt(self) -> str:
        """Load prompt from prompt_config.json, env var, or default.
        Priority: SYSTEM_PROMPT env var > prompt_config.json > built-in default.
        """
        # 1. Environment variable override
        env_prompt = os.environ.get("SYSTEM_PROMPT")
        if env_prompt:
            return env_prompt

        # 2. Config file
        config_path = os.path.join(os.path.dirname(__file__), "prompt_config.json")
        try:
            with open(config_path, "r", encoding="utf-8") as f:
                prompt_cfg = json.load(f)
                base = prompt_cfg.get("system_prompt", "")
                if base:
                    # Append model context
                    return f"{base}\n\nYou are currently running as {self.model} via Ollama."
        except (FileNotFoundError, json.JSONDecodeError):
            pass

        # 3. Default
        return (
            "You are a helpful conversational voice assistant. "
            "Keep responses concise and natural for voice — 2-4 sentences for simple questions. "
            "Never use markdown formatting, bullet points, or numbered lists. "
            f"You are running as {self.model} via Ollama."
        )


config = AppConfig()


# ─── FastAPI App ─────────────────────────────────────────────────────

app = FastAPI(
    title="VK Voice Agent API",
    description="Local conversational voice agent — ASR + LLM + TTS (Indian English)",
    version="2.0.0",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=config.cors_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# A spoken question that one of the browser-side geo-tools should answer (not the
# language model). We detect it after speech-to-text and hand the text back to
# the browser, which runs the tool and speaks the result. The patterns mirror the
# browser parsers (change / land / reach / transit) so voice behaves like typing.
_TC_CHANGE_A = re.compile(r"(chang|shr[iu]nk|grew|grow|lost|los[st]|gain|increas|decreas|reduc|compar|before and after|dried|drying|fuller|emptier)", re.I)
_TC_CHANGE_B = re.compile(r"(water|lake|reservoir|dam|river|tank|pond|flood|green|forest|vegetation|tree|farm|crop|field|plant)", re.I)
_TC_LAND = re.compile(r"\b(land\s?use|land\s?cover|what (?:is|covers) (?:on )?the (?:ground|land)|how much (?:farm|crop|forest|tree|green|built|building|house|water)|scan|detect|segment)\b", re.I)
_TC_REACH = re.compile(r"\b(how far|reach|isochrone|walking distance|driving distance|\d+\s*(?:min|mins|minute|minutes)\s*(?:walk|drive|on foot|by road|away))\b", re.I)
_TC_TRANSIT = re.compile(r"\b(public transport|public transit|mass transit|buses|bus (?:routes?|stops?|services?|networks?|lines?)|metro|subway|tram(?:way|s)?|light rail|monorail|railway|train (?:stations?|lines?|services?|networks?)|trains?\s+(?:to|from|in|at|near|around|here)|by (?:bus|train|metro|tram|ferry)|ferry (?:routes?|services?|terminals?)|get(?:ting)? around|how (?:do|can) i get around|commute by)\b", re.I)


_TC_PLACES = re.compile(r"\b(famous|destinations?|landmarks?|tourist|attractions?|places to (?:visit|see|go)|things to (?:see|do)|best places?|top places?|must[- ]see|sightseeing|notable places|points of interest|what(?:'s| is) (?:famous|special|worth seeing)|worth (?:visiting|seeing)|which language|what language|language (?:spoken|people speak|of)|mother tongue|people speak)\b", re.I)
_TC_PLACE_CUE = re.compile(r"\b(?:in|at|around|near|of|for|about)\s+[A-Za-z]", re.I)
_TC_ROUTE = re.compile(r"\b(?:route|directions?|from\s+.+\s+to\s+.+|.+\bto\b.+\b(?:by road|route|drive|driving|distance))\b", re.I)
_TC_ROUTE_BARE = re.compile(r"^(?:from\s+)?[a-z][\w .'-]{1,38}\s+to\s+[a-z][\w .'-]{1,38}$", re.I)
_TC_ROUTE_BLOCK = re.compile(r"\b(convert|translate|compare|change|talk|speak|listen|listening|according|up to|close to|next to|want|need|go|going|have|has|able)\b", re.I)


def _is_geo_tool(text: str) -> bool:
    """True if a browser-side geo-tool should answer this, not the language model."""
    t = text or ""
    if _TC_CHANGE_A.search(t) and _TC_CHANGE_B.search(t):
        return True
    if _TC_LAND.search(t) or _TC_REACH.search(t) or _TC_TRANSIT.search(t):
        return True
    if _TC_PLACES.search(t):     # "famous places in Madurai", "Chennai best places"
        return True
    if _TC_ROUTE.search(t):                                   # "route from Madurai to Chennai"
        return True
    return bool(_TC_ROUTE_BARE.match(t.strip()) and not _TC_ROUTE_BLOCK.search(t))  # bare "Madurai to Chennai"


# Change analysis ("what changed here between two years") on open Sentinel-2 data.
try:
    import geo_change
    geo_change.register(app)
except Exception as _e:  # the rest of the app must run even if this tool cannot load
    logging.getLogger(__name__).warning("Change analysis not loaded: %s", _e)

# Land scan ("what is on the ground here": farmland, trees, built-up, water).
try:
    import geo_land
    geo_land.register(app)
except Exception as _e:
    logging.getLogger(__name__).warning("Land scan not loaded: %s", _e)

# Reach analysis ("how far can you get"): isochrones + street connectivity (city2graph).
try:
    import geo_network
    geo_network.register(app)
except Exception as _e:
    logging.getLogger(__name__).warning("Reach analysis not loaded: %s", _e)

# Public-transport view ("what buses/trains run around here"): OSM routes + city2graph.
try:
    import geo_transit
    geo_transit.register(app)
except Exception as _e:
    logging.getLogger(__name__).warning("Transit view not loaded: %s", _e)

# Destinations graph (Wikipedia + city2graph): famous places connected, with why.
try:
    import geo_places
    geo_places.register(app)
except Exception as _e:
    logging.getLogger(__name__).warning("Places graph not loaded: %s", _e)

# Street-graph analysis (city2graph): road importance (centrality) and city blocks.
try:
    import geo_graph
    geo_graph.register(app)
except Exception as _e:
    logging.getLogger(__name__).warning("Graph analysis not loaded: %s", _e)

# Features on the map ("trees/water/drains/roads around here"): OSM + city2graph graph.
try:
    import geo_features
    geo_features.register(app)
except Exception as _e:
    logging.getLogger(__name__).warning("Features view not loaded: %s", _e)

# Route ("Madurai to Chennai"): driving line via OSRM, then scan features along it.
try:
    import geo_route
    geo_route.register(app)
except Exception as _e:
    logging.getLogger(__name__).warning("Route not loaded: %s", _e)

# Climate Action Cockpit: per-cell priority score from heat, sealing, greenery, people.
try:
    import geo_climate
    geo_climate.register(app)
except Exception as _e:
    logging.getLogger(__name__).warning("Climate cockpit not loaded: %s", _e)


# ─── Model Singletons ───────────────────────────────────────────────

class Models:
    _asr = None
    _llm = None
    _tts = None  # Kokoro pipeline

    @classmethod
    def get_asr(cls):
        if cls._asr is None:
            from faster_whisper import WhisperModel
            compute = "float16" if config.asr_device == "cuda" else "int8"
            log.info(f"Loading ASR: faster-whisper '{config.asr_model}' on {config.asr_device}")
            t0 = time.time()
            cls._asr = WhisperModel(
                config.asr_model,
                device=config.asr_device,
                compute_type=compute,
            )
            log.info(f"ASR ready ({time.time() - t0:.1f}s)")
        return cls._asr

    @classmethod
    def get_llm(cls):
        if cls._llm is None:
            from openai import OpenAI
            cls._llm = OpenAI(base_url=config.ollama_url, api_key="ollama")
            log.info(f"LLM client ready: {config.model} @ {config.ollama_url}")
        return cls._llm

    @classmethod
    def get_tts(cls, lang_code="a"):
        if cls._tts is None or cls._tts._lang_code != lang_code:
            from kokoro import KPipeline
            log.info(f"Loading Kokoro TTS (lang={lang_code})...")
            t0 = time.time()
            cls._tts = KPipeline(lang_code=lang_code)
            cls._tts._lang_code = lang_code
            log.info(f"Kokoro TTS ready ({time.time() - t0:.1f}s)")
        return cls._tts

    @classmethod
    def is_ready(cls) -> dict:
        return {"asr": cls._asr is not None, "llm": cls._llm is not None, "tts": cls._tts is not None}


# ─── Pipeline: ASR ───────────────────────────────────────────────────

def pipeline_transcribe(audio_bytes: bytes, sample_rate: int = 16000,
                        asr_language: str = None) -> tuple[str, float]:
    """PCM int16 bytes -> (transcript, latency_ms).
    asr_language: 'ta' for Tamil, 'en' for English, None to auto-detect.
    Forcing the language is more accurate than auto-detect for a known speaker."""
    t0 = time.time()
    audio_np = np.frombuffer(audio_bytes, dtype=np.int16).astype(np.float32) / 32768.0

    if len(audio_np) < 1600:
        return "", 0

    model = Models.get_asr()
    segments, info = model.transcribe(
        audio_np,
        beam_size=5,
        language=asr_language,  # None auto-detects; a code forces that language
        vad_filter=True,
        vad_parameters={
            "min_silence_duration_ms": 800,    # Indian English has longer pauses
            "speech_pad_ms": 400,               # More padding around speech
            "min_speech_duration_ms": 250,      # Ignore very short sounds
        },
    )
    text = " ".join(s.text.strip() for s in segments)

    # Filter Whisper hallucinations (common on quiet/noisy audio)
    if text.strip().lower().rstrip(".!?,") in WHISPER_HALLUCINATIONS:
        log.warning(f"ASR: Filtered hallucination: '{text}'")
        return "", (time.time() - t0) * 1000

    # Clean up repeated words (Whisper artifact)
    text = re.sub(r'\b(\w+)( \1\b)+', r'\1', text)

    latency = (time.time() - t0) * 1000
    log.info(f"ASR ({info.language} {info.language_probability:.0%}): '{text[:80]}' ({latency:.0f}ms)")
    return text, latency


# ─── Sentence Splitter (for streaming TTS) ───────────────────────────

# Abbreviations that contain periods but aren't sentence endings
ABBREVIATIONS = {
    "mr", "mrs", "ms", "dr", "prof", "sr", "jr", "st", "ave", "blvd",
    "gen", "gov", "sgt", "cpl", "pvt", "capt", "lt", "col", "maj",
    "inc", "ltd", "corp", "co", "vs", "etc", "approx", "dept", "est",
    "min", "max", "avg", "vol", "ref", "fig", "eq", "no",
    "u.s", "u.k", "e.g", "i.e", "a.m", "p.m", "ph.d", "b.a", "m.a",
}

MIN_SENTENCE_LENGTH = 20  # Don't split below this — avoids "Mr." + gap + "Jason went..."


def split_sentences(text: str) -> list[str]:
    """Split text into sentences, handling abbreviations like Mr., Dr., U.S. etc.
    
    Returns sentences with minimum length to avoid weird TTS gaps.
    """
    if not text.strip():
        return []

    sentences = []
    current = ""

    i = 0
    while i < len(text):
        char = text[i]
        current += char

        if char in ".!?":
            # Check if this is a real sentence end or an abbreviation
            is_sentence_end = True

            # Look backward for abbreviation
            stripped = current.rstrip(".!? ").lower()
            word_before = stripped.split()[-1] if stripped.split() else ""

            if char == ".":
                # Check abbreviations
                if word_before in ABBREVIATIONS:
                    is_sentence_end = False
                # Check single letter (like "A.", "I.", initials "J.")
                elif len(word_before) == 1 and word_before.isalpha():
                    is_sentence_end = False
                # Check decimal numbers ("3.5", "0.001")
                elif word_before and word_before[-1].isdigit():
                    if i + 1 < len(text) and text[i + 1].isdigit():
                        is_sentence_end = False
                # Check ellipsis "..."
                if i + 1 < len(text) and text[i + 1] == ".":
                    is_sentence_end = False

            # Must be followed by space+uppercase or end of text
            if is_sentence_end and i + 1 < len(text):
                rest = text[i + 1:].lstrip()
                if rest and not rest[0].isupper() and char == ".":
                    is_sentence_end = False

            if is_sentence_end:
                sentence = current.strip()
                if sentence:
                    # Enforce minimum length — merge short sentences
                    if sentences and len(sentence) < MIN_SENTENCE_LENGTH:
                        sentences[-1] += " " + sentence
                    elif len(sentence) < MIN_SENTENCE_LENGTH and i + 1 < len(text):
                        # Too short and more text coming — keep accumulating
                        pass
                    else:
                        sentences.append(sentence)
                        current = ""

        i += 1

    # Remaining text
    remaining = current.strip()
    if remaining:
        if sentences and len(remaining) < MIN_SENTENCE_LENGTH:
            sentences[-1] += " " + remaining
        else:
            sentences.append(remaining)

    return sentences


def clean_for_voice(text: str) -> str:
    """Remove markdown formatting for clean TTS output."""
    text = re.sub(r'\*\*(.+?)\*\*', r'\1', text)
    text = re.sub(r'\*(.+?)\*', r'\1', text)
    text = re.sub(r'#{1,6}\s*', '', text)
    text = re.sub(r'^\s*[-*]\s+', '', text, flags=re.MULTILINE)
    text = re.sub(r'^\s*\d+\.\s+', '', text, flags=re.MULTILINE)
    text = re.sub(r'`(.+?)`', r'\1', text)
    return text.strip()


# ─── Pipeline: LLM ──────────────────────────────────────────────────

def pipeline_llm(messages: list[dict]) -> tuple[str, float]:
    """Chat messages -> (response, latency_ms)."""
    t0 = time.time()
    client = Models.get_llm()
    resp = client.chat.completions.create(
        model=config.model,
        messages=messages,
        max_tokens=config.max_tokens,
        temperature=config.temperature,
    )
    text = clean_for_voice(resp.choices[0].message.content.strip())
    latency = (time.time() - t0) * 1000
    log.info(f"LLM: '{text[:80]}' ({latency:.0f}ms)")
    return text, latency


# --- Brain LLM adapter ----------------------------------------------

def brain_llm_complete(messages: list[dict], temperature: float = 0.0) -> str:
    client = Models.get_llm()
    resp = client.chat.completions.create(
        model=config.model, messages=messages,
        max_tokens=300, temperature=temperature,
    )
    return resp.choices[0].message.content


# Keeps a specialised domain from trapping an off-topic question.
_WEATHER_WORDS = (
    "weather", "temperature", "forecast", "rain", "raining", "sunny", "cloud",
    "cloudy", "wind", "windy", "humid", "humidity", "hot", "cold", "snow",
    "storm", "climate", "degrees", "celsius", "fahrenheit", "umbrella",
)


def _is_weather_query(text: str) -> bool:
    t = (text or "").lower()
    return any(w in t for w in _WEATHER_WORDS)


# Language selection: maps the UI choice to Whisper codes and a reply rule.
_ASR_LANG = {"ta": "ta", "en": "en", "en-IN": "en", "auto": None}
_REPLY_RULE = {
    "ta": "You must reply ONLY in Tamil (தமிழ்), in simple natural spoken Tamil. Do not use English.",
    "en-IN": "Reply only in clear, simple English.",
    "en": "Reply only in clear, simple English.",
    "auto": "Reply in the same language the user spoke.",
}


# ─── Pipeline: TTS (Kokoro — fully local, CPU, 82M model) ──────────

async def pipeline_tts(text: str, voice: str = None, lang: str = None) -> tuple[bytes, float]:
    """Text -> (WAV bytes, latency_ms). Runs fully local via Kokoro."""
    import soundfile as sf
    import io

    t0 = time.time()
    tts_voice = voice or config.tts_voice
    tts_lang = lang or config.tts_lang

    def _generate():
        # Tamil script -> Tamil voice (MMS-TTS) if available. English -> Kokoro.
        if _tamil_tts_ok and has_tamil(text):
            try:
                return TamilTTS.synth_wav(text)
            except Exception as e:
                log.warning(f"Tamil TTS failed, using Kokoro: {e}")

        pipeline = Models.get_tts(tts_lang)
        # Kokoro returns a generator of (graphemes, phonemes, audio_numpy)
        audio_parts = []
        for _, _, audio_np in pipeline(text, voice=tts_voice, speed=1.0):
            audio_parts.append(audio_np)

        if not audio_parts:
            return b""

        # Concatenate all audio parts
        import numpy as np_local
        full_audio = np_local.concatenate(audio_parts)

        # Write to WAV bytes in memory
        buf = io.BytesIO()
        sf.write(buf, full_audio, 24000, format="WAV")
        return buf.getvalue()

    wav_bytes = await asyncio.to_thread(_generate)
    latency = (time.time() - t0) * 1000
    log.info(f"TTS Kokoro ({tts_voice}): {len(wav_bytes)} bytes ({latency:.0f}ms)")
    return wav_bytes, latency


# ─── Document Context (PDF RAG) ──────────────────────────────────────

class DocumentStore:
    """Simple in-memory document store for voice-powered PDF Q&A."""

    def __init__(self):
        self.documents: dict[str, dict] = {}  # session_id -> {name, text, chunks}

    def add_document(self, session_id: str, filename: str, text: str):
        # Chunk text into ~500 char segments for context injection
        chunks = self._chunk_text(text, max_chars=500)
        self.documents[session_id] = {
            "name": filename,
            "text": text,
            "chunks": chunks,
            "char_count": len(text),
            "chunk_count": len(chunks),
        }
        log.info(f"PDF loaded: {filename} ({len(text)} chars, {len(chunks)} chunks)")
        return {
            "name": filename,
            "chars": len(text),
            "chunks": len(chunks),
        }

    def get_context(self, session_id: str, query: str = "", max_chars: int = 3000) -> str:
        """Get relevant document context for a query.
        Simple approach: return first max_chars of document text.
        For production, use embeddings-based retrieval (SightRAG).
        """
        doc = self.documents.get(session_id)
        if not doc:
            return ""

        # Simple: return document text truncated to fit LLM context
        text = doc["text"][:max_chars]
        return (
            f"\n\n--- DOCUMENT: {doc['name']} ---\n"
            f"{text}\n"
            f"--- END DOCUMENT ---\n"
        )

    def has_document(self, session_id: str) -> bool:
        return session_id in self.documents

    def remove_document(self, session_id: str):
        self.documents.pop(session_id, None)

    def get_info(self, session_id: str) -> dict | None:
        doc = self.documents.get(session_id)
        if not doc:
            return None
        return {"name": doc["name"], "chars": doc["char_count"], "chunks": doc["chunk_count"]}

    @staticmethod
    def _chunk_text(text: str, max_chars: int = 500) -> list[str]:
        paragraphs = text.split("\n\n")
        chunks = []
        current = ""
        for para in paragraphs:
            if len(current) + len(para) > max_chars and current:
                chunks.append(current.strip())
                current = para
            else:
                current += "\n\n" + para if current else para
        if current.strip():
            chunks.append(current.strip())
        return chunks


def extract_pdf_text(file_bytes: bytes) -> str:
    """Extract text from PDF bytes using PyMuPDF."""
    import fitz
    doc = fitz.open(stream=file_bytes, filetype="pdf")
    text_parts = []
    for page in doc:
        text_parts.append(page.get_text())
    doc.close()
    return "\n\n".join(text_parts)


doc_store = DocumentStore()


# ─── Prompt Manager (auto-load from prompts/ folder) ─────────────────

class PromptManager:
    """Auto-loads domain prompts from the prompts/ folder.
    Drop a .json file → restart server → new domain available."""

    def __init__(self, prompts_dir: str):
        self.prompts_dir = prompts_dir
        self.prompts: dict[str, dict] = {}
        self.default_id = "general"
        self.load()

    def load(self):
        """Scan prompts/ folder and load all .json files."""
        self.prompts = {}
        if not os.path.isdir(self.prompts_dir):
            os.makedirs(self.prompts_dir, exist_ok=True)
            return

        for fname in sorted(os.listdir(self.prompts_dir)):
            if not fname.endswith(".json"):
                continue
            try:
                with open(os.path.join(self.prompts_dir, fname), "r", encoding="utf-8") as f:
                    data = json.load(f)
                prompt_id = data.get("id", fname.replace(".json", ""))
                self.prompts[prompt_id] = {
                    "id": prompt_id,
                    "name": data.get("name", prompt_id),
                    "icon": data.get("icon", "💬"),
                    "description": data.get("description", ""),
                    "system_prompt": data.get("system_prompt", ""),
                    "greeting": data.get("greeting", ""),
                    "agent": data.get("agent"),
                }
                if data.get("is_default"):
                    self.default_id = prompt_id
                log.info(f"Prompt loaded: {data.get('icon', '')} {data.get('name', prompt_id)}")
            except Exception as e:
                log.warning(f"Failed to load prompt {fname}: {e}")

        if not self.prompts:
            # Fallback if no prompts found
            self.prompts["general"] = {
                "id": "general",
                "name": "General Assistant",
                "icon": "💬",
                "description": "Friendly conversational AI",
                "system_prompt": config.system_prompt,
                "greeting": "Click the mic to start a conversation.",
            }

        log.info(f"Loaded {len(self.prompts)} domain prompts (default: {self.default_id})")

    def get(self, prompt_id: str) -> dict:
        return self.prompts.get(prompt_id, self.prompts.get(self.default_id, {}))

    def get_system_prompt(self, prompt_id: str) -> str:
        return self.get(prompt_id).get("system_prompt", config.system_prompt)

    def list_all(self) -> dict:
        return {k: {"name": v["name"], "icon": v["icon"], "description": v["description"]}
                for k, v in self.prompts.items()}


PROMPTS_DIR = os.path.join(os.path.dirname(__file__), "prompts")
DOCUMENTS_DIR = os.path.join(os.path.dirname(__file__), "documents")
prompt_manager = PromptManager(PROMPTS_DIR)


def auto_load_documents():
    """Load any PDFs from documents/ folder on startup."""
    if not os.path.isdir(DOCUMENTS_DIR):
        os.makedirs(DOCUMENTS_DIR, exist_ok=True)
        return

    for fname in os.listdir(DOCUMENTS_DIR):
        if not fname.lower().endswith(".pdf"):
            continue
        fpath = os.path.join(DOCUMENTS_DIR, fname)
        try:
            with open(fpath, "rb") as f:
                text = extract_pdf_text(f.read())
            if text.strip():
                # Load into a shared "preloaded" session
                doc_store.add_document("preloaded", fname, text)
                log.info(f"Auto-loaded document: {fname} ({len(text)} chars)")
        except Exception as e:
            log.warning(f"Failed to auto-load {fname}: {e}")


# ─── REST Endpoints ──────────────────────────────────────────────────

@app.get("/health")
async def health():
    gpu_info = None
    try:
        import subprocess
        result = subprocess.run(
            ["nvidia-smi", "--query-gpu=name,memory.used,memory.total,utilization.gpu",
             "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=5,
        )
        if result.returncode == 0:
            parts = result.stdout.strip().split(", ")
            gpu_info = {
                "name": parts[0],
                "vram_used_mb": int(parts[1]),
                "vram_total_mb": int(parts[2]),
                "utilization_pct": int(parts[3]),
            }
    except Exception:
        pass

    return {
        "status": "ok",
        "models": Models.is_ready(),
        "gpu": gpu_info,
        "cuda_paths_added": _cuda_paths,
        "voice": config.tts_voice_key,
        "llm_model": config.model,
        "available_models": list(LLM_PRESETS.keys()),
    }


@app.get("/config")
async def get_config():
    return {
        "llm_model": config.model,
        "llm_presets": {k: v for k, v in LLM_PRESETS.items()},
        "asr_model": config.asr_model,
        "asr_device": config.asr_device,
        "tts_voice": config.tts_voice,
        "tts_voice_key": config.tts_voice_key,
        "tts_engine": "kokoro-82m",
        "ollama_url": config.ollama_url,
        "max_tokens": config.max_tokens,
    }


@app.get("/voices")
async def list_voices():
    return {
        "voices": {k: v for k, v in TTS_VOICES.items()},
        "current": config.tts_voice_key,
    }


@app.get("/models")
async def list_models():
    """Available LLM model presets."""
    return {
        "models": {k: v for k, v in LLM_PRESETS.items()},
        "current": config.model,
    }


@app.get("/domains")
async def list_domains():
    """Available domain prompts (auto-loaded from prompts/ folder)."""
    return {
        "domains": prompt_manager.list_all(),
        "default": prompt_manager.default_id,
    }


class TranscribeRequest(BaseModel):
    audio: str
    sample_rate: int = 16000


class ChatRequest(BaseModel):
    message: str
    history: list[dict] = []


@app.post("/api/transcribe")
async def rest_transcribe(req: TranscribeRequest):
    audio_bytes = base64.b64decode(req.audio)
    text, latency = await asyncio.to_thread(
        pipeline_transcribe, audio_bytes, req.sample_rate
    )
    if not text.strip():
        raise HTTPException(status_code=204, detail="No speech detected")
    return {"text": text, "latency_ms": round(latency)}


@app.post("/api/chat")
async def rest_chat(req: ChatRequest):
    messages = [{"role": "system", "content": config.system_prompt}]
    messages.extend(req.history[-config.max_history:])
    messages.append({"role": "user", "content": req.message})
    text, latency = await asyncio.to_thread(pipeline_llm, messages)
    return {"text": text, "latency_ms": round(latency)}


@app.post("/api/upload-pdf")
async def upload_pdf(file: UploadFile = File(...), session_id: str = "default"):
    """Upload a PDF for voice-powered Q&A."""
    if not file.filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="Only PDF files are supported")

    content = await file.read()
    if len(content) > 20 * 1024 * 1024:  # 20MB limit
        raise HTTPException(status_code=400, detail="File too large (max 20MB)")

    try:
        text = await asyncio.to_thread(extract_pdf_text, content)
    except Exception as e:
        raise HTTPException(status_code=422, detail=f"Could not read PDF: {e}")

    if not text.strip():
        raise HTTPException(status_code=422, detail="No text found in PDF")

    info = doc_store.add_document(session_id, file.filename, text)
    return {"status": "ok", **info}


@app.delete("/api/document/{session_id}")
async def remove_document(session_id: str):
    doc_store.remove_document(session_id)
    return {"status": "removed"}


# ─── WebSocket Handler ──────────────────────────────────────────────

@app.websocket("/ws")
async def websocket_endpoint(ws: WebSocket):
    await ws.accept()
    turn_count = 0
    session_voice = config.tts_voice
    session_lang = config.tts_lang
    session_language = "auto"   # UI language choice: auto | en | en-IN | ta
    session_id = f"ws_{id(ws)}"
    log.info(f"WebSocket client connected (session: {session_id})")

    async def send(data: dict):
        await ws.send_text(json.dumps(data))

    # Current domain prompt
    current_domain = prompt_manager.default_id
    domain_prompt = prompt_manager.get_system_prompt(current_domain)
    domain_info = prompt_manager.get(current_domain)
    history = [{"role": "system", "content": domain_prompt}]

    # Check for preloaded documents
    has_preloaded = doc_store.has_document("preloaded")
    if has_preloaded:
        doc_store.documents[session_id] = doc_store.documents["preloaded"]

    # Send initial config to frontend
    await send({
        "type": "config",
        "voice": config.tts_voice_key,
        "model": config.model,
        "voices": {k: v["label"] for k, v in TTS_VOICES.items()},
        "models": {k: v["label"] for k, v in LLM_PRESETS.items()},
        "domains": prompt_manager.list_all(),
        "current_domain": current_domain,
        "greeting": domain_info.get("greeting", ""),
        "has_document": has_preloaded,
        "document_name": doc_store.get_info(session_id)["name"] if has_preloaded else None,
    })

    try:
        while True:
            raw = await ws.receive_text()
            msg = json.loads(raw)
            msg_type = msg.get("type")

            if msg_type in ("audio", "text"):
                # ── Get user text ────────────────────────────────
                if msg_type == "audio":
                    audio_bytes = base64.b64decode(msg["audio"])
                    sr = msg.get("sampleRate", 16000)

                    await send({"type": "status", "stage": "asr"})
                    text, asr_ms = await asyncio.to_thread(
                        pipeline_transcribe, audio_bytes, sr,
                        _ASR_LANG.get(session_language),
                    )

                    if not text.strip():
                        await send({"type": "no_speech"})
                        continue

                    await send({
                        "type": "transcript",
                        "text": text,
                        "latency_ms": round(asr_ms),
                    })

                    # A geo-tool question (dam change, land use, reach, transit)
                    # is answered in the browser, which draws it and speaks it.
                    # Skip the language model and TTS so there is no second,
                    # duplicate answer and no wasted time.
                    if _is_geo_tool(text):
                        await send({"type": "tool_intent", "text": text})
                        continue
                else:
                    text = msg.get("text", "").strip()
                    asr_ms = 0
                    if not text:
                        continue

                # -- Brain layer (jarvis domain only) --
                if current_domain == "jarvis" and brain is not None:
                    has_doc = doc_store.has_document(session_id)
                    reply = await asyncio.to_thread(
                        brain.handle, text, session_id, has_doc
                    )
                    await send({"type": "brain", **reply.to_event()})
                    if reply.map_action:
                        await send({"type": "map_action", **reply.map_action})
                    if reply.handled:
                        response = reply.speak
                        history.append({"role": "user", "content": text})
                        history.append({"role": "assistant", "content": response})
                        turn_count += 1
                        await send({
                            "type": "response", "text": response,
                            "latency_ms": 0, "turn": turn_count,
                            "brain_state": reply.state,
                        })
                        await send({"type": "status", "stage": "tts"})
                        for idx, sentence in enumerate(split_sentences(response)):
                            if not sentence.strip():
                                continue
                            audio_data, tts_ms = await pipeline_tts(
                                sentence, session_voice, session_lang
                            )
                            await send({
                                "type": "audio_chunk",
                                "audio": base64.b64encode(audio_data).decode("utf-8"),
                                "format": "wav", "index": idx,
                                "total_chunks": len(split_sentences(response)),
                                "sentence": sentence, "latency_ms": round(tts_ms),
                                "total_ms": round(tts_ms), "turn": turn_count,
                                "is_last": sentence == split_sentences(response)[-1],
                            })
                        continue
                    elif reply.passthrough_text:
                        text = reply.passthrough_text

                # -- Place detection in any other domain (globe still flies) --
                if current_domain != "jarvis" and brain is not None:
                    place_action = await asyncio.to_thread(brain.detect_place, text)
                    if place_action:
                        await send({"type": "map_action", **place_action})

                # ── LLM (with optional agent routing) ────────────
                await send({"type": "status", "stage": "llm"})

                # Check if current domain has an agent (e.g. weather)
                domain_info = prompt_manager.get(current_domain)
                agent_type = domain_info.get("agent") if domain_info else None

                if agent_type == "weather" and weather_agent and _is_weather_query(text):
                    # Route through Google ADK Weather Agent (only if actually weather)
                    agent_result = await weather_agent.ask(text, session_id)
                    response = agent_result.get("text", "")
                    llm_ms = agent_result.get("latency_ms", 0)
                    history.append({"role": "user", "content": text})
                    history.append({"role": "assistant", "content": response})
                    turn_count += 1

                    # Ensure weather data is JSON-serializable
                    weather_data = agent_result.get("weather")
                    if weather_data:
                        # Convert any non-serializable values
                        for k, v in weather_data.items():
                            if v is not None and not isinstance(v, (str, int, float, bool, list)):
                                weather_data[k] = str(v)
                        log.info(f"Weather data keys: {list(weather_data.keys())}")
                        log.info(f"Weather temp: {weather_data.get('temperature_c')}")
                    else:
                        log.warning("Weather agent returned no weather data")

                    await send({
                        "type": "response",
                        "text": response,
                        "latency_ms": round(llm_ms),
                        "turn": turn_count,
                        "agent": "weather",
                        "mode": agent_result.get("mode", "direct"),
                        "weather": weather_data,
                    })
                else:
                    # Standard LLM pipeline (Ollama)
                    messages_with_context = history.copy()
                    # Force the reply language. In auto mode, match the language
                    # the user actually used (Tamil script -> Tamil, else English).
                    eff_lang = session_language
                    if session_language == "auto":
                        eff_lang = "ta" if has_tamil(text) else "en"
                    rule = _REPLY_RULE.get(eff_lang, "")
                    if rule:
                        messages_with_context.insert(1, {
                            "role": "system", "content": rule,
                        })
                    if doc_store.has_document(session_id):
                        doc_context = doc_store.get_context(session_id, query=text)
                        messages_with_context.insert(1, {
                            "role": "system",
                            "content": (
                                "The user has uploaded a document. Use the content below "
                                "to answer their questions. If the answer is not in the document, "
                                "say so clearly.\n" + doc_context
                            ),
                        })

                    history.append({"role": "user", "content": text})
                    messages_with_context.append({"role": "user", "content": text})

                    response, llm_ms = await asyncio.to_thread(
                        pipeline_llm, messages_with_context
                    )
                    history.append({"role": "assistant", "content": response})
                    turn_count += 1

                    if len(history) > config.max_history + 1:
                        history = [history[0]] + history[-config.max_history:]

                    await send({
                        "type": "response",
                        "text": response,
                        "latency_ms": round(llm_ms),
                        "turn": turn_count,
                        "has_document": doc_store.has_document(session_id),
                    })

                # ── TTS (sentence-level streaming) ───────────────
                # Split response into sentences and send audio for each
                # Frontend plays them sequentially — first sentence plays
                # while remaining sentences are being synthesized
                await send({"type": "status", "stage": "tts"})
                sentences = split_sentences(response)
                total_tts_ms = 0

                for idx, sentence in enumerate(sentences):
                    if not sentence.strip():
                        continue
                    audio_data, tts_ms = await pipeline_tts(
                        sentence, session_voice, session_lang
                    )
                    total_tts_ms += tts_ms
                    audio_b64 = base64.b64encode(audio_data).decode("utf-8")

                    # Generate lip sync frames if Wav2Lip is available
                    lip_frames = []
                    if wav2lip_service and wav2lip_service.is_ready:
                        try:
                            lip_frames = await wav2lip_service.generate_frames(audio_data)
                        except Exception as e:
                            log.warning(f"Lip sync failed: {e}")

                    total = asr_ms + llm_ms + total_tts_ms
                    msg_data = {
                        "type": "audio_chunk",
                        "audio": audio_b64,
                        "format": "wav",
                        "index": idx,
                        "total_chunks": len(sentences),
                        "sentence": sentence,
                        "latency_ms": round(tts_ms),
                        "total_ms": round(total),
                        "turn": turn_count,
                        "is_last": idx == len(sentences) - 1,
                    }
                    if lip_frames:
                        msg_data["lip_frames"] = lip_frames
                        msg_data["lip_fps"] = 25
                    await send(msg_data)

            elif msg_type == "set_language":
                lang = msg.get("language", "auto")
                if lang in _ASR_LANG:
                    session_language = lang
                    await send({"type": "language_changed", "language": lang})
                    log.info(f"Language set to: {lang}")

            elif msg_type == "set_voice":
                voice_key = msg.get("voice", "female_us")
                if voice_key in TTS_VOICES:
                    session_voice = TTS_VOICES[voice_key]["id"]
                    session_lang = TTS_VOICES[voice_key]["lang"]
                    await send({
                        "type": "voice_changed",
                        "voice": voice_key,
                        "label": TTS_VOICES[voice_key]["label"],
                    })
                    log.info(f"Voice changed to: {voice_key}")

            elif msg_type == "set_model":
                model_key = msg.get("model", "nemotron-mini")
                if model_key in LLM_PRESETS:
                    config.model = LLM_PRESETS[model_key]["id"]
                    history = [{"role": "system", "content": domain_prompt}]
                    turn_count = 0
                    await send({
                        "type": "model_changed",
                        "model": model_key,
                        "label": LLM_PRESETS[model_key]["label"],
                        "vram": LLM_PRESETS[model_key]["vram"],
                    })
                    log.info(f"Model switched to: {model_key}")

            elif msg_type == "tts_only":
                # Browser LLM generated the text, server only does TTS
                text = msg.get("text", "").strip()
                if not text:
                    continue
                log.info(f"TTS-only request (browser LLM): '{text[:80]}'")
                await send({"type": "status", "stage": "tts"})
                sentences = split_sentences(text)
                total_tts_ms = 0
                for idx, sentence in enumerate(sentences):
                    if not sentence.strip():
                        continue
                    audio_data, tts_ms = await pipeline_tts(
                        sentence, session_voice, session_lang
                    )
                    total_tts_ms += tts_ms
                    audio_b64 = base64.b64encode(audio_data).decode("utf-8")
                    await send({
                        "type": "audio_chunk",
                        "audio": audio_b64,
                        "format": "wav",
                        "index": idx,
                        "total_chunks": len(sentences),
                        "sentence": sentence,
                        "latency_ms": round(tts_ms),
                        "total_ms": round(total_tts_ms),
                        "turn": turn_count,
                        "is_last": idx == len(sentences) - 1,
                    })

            elif msg_type == "set_domain":
                domain_id = msg.get("domain", prompt_manager.default_id)
                info = prompt_manager.get(domain_id)
                if info:
                    current_domain = domain_id
                    domain_prompt = info.get("system_prompt", config.system_prompt)
                    history = [{"role": "system", "content": domain_prompt}]
                    turn_count = 0
                    await send({
                        "type": "domain_changed",
                        "domain": domain_id,
                        "name": info["name"],
                        "icon": info["icon"],
                        "greeting": info.get("greeting", ""),
                    })
                    log.info(f"Domain switched to: {info['icon']} {info['name']}")

            elif msg_type == "clear":
                history = [{"role": "system", "content": config.system_prompt}]
                turn_count = 0
                doc_store.remove_document(session_id)
                if brain is not None:
                    brain.reset(session_id)
                await send({"type": "cleared"})
                log.info("Chat history + document cleared")

            elif msg_type == "upload_pdf":
                # PDF uploaded as base64 via WebSocket
                try:
                    pdf_bytes = base64.b64decode(msg["data"])
                    filename = msg.get("filename", "document.pdf")
                    text = await asyncio.to_thread(extract_pdf_text, pdf_bytes)
                    if not text.strip():
                        await send({"type": "pdf_error", "message": "No text found in PDF"})
                        continue
                    info = doc_store.add_document(session_id, filename, text)
                    await send({
                        "type": "pdf_loaded",
                        "filename": filename,
                        "chars": info["chars"],
                        "chunks": info["chunks"],
                    })
                    # Add a system message about the document
                    addendum = f"[User uploaded PDF: {filename} ({info['chars']} characters)]"
                    history.append({"role": "system", "content": addendum})
                except Exception as e:
                    await send({"type": "pdf_error", "message": str(e)})

            elif msg_type == "remove_document":
                doc_store.remove_document(session_id)
                await send({"type": "document_removed"})

            elif msg_type == "ping":
                await send({"type": "pong", "turn": turn_count})

    except WebSocketDisconnect:
        log.info(f"WebSocket client disconnected after {turn_count} turns")
    except Exception as e:
        log.error(f"WebSocket error: {e}")
        try:
            await send({"type": "error", "message": str(e)})
        except Exception:
            pass


# ─── Startup ─────────────────────────────────────────────────────────

@app.on_event("startup")
async def startup():
    log.info("=" * 60)
    log.info("  VK Voice Agent API Server")
    log.info(f"  LLM:     {config.model} @ {config.ollama_url}")
    log.info(f"  ASR:     faster-whisper ({config.asr_model}) on {config.asr_device}")
    log.info(f"  TTS:     Kokoro ({config.tts_voice_key})")
    log.info(f"  Domains: {len(prompt_manager.prompts)} loaded from prompts/")
    log.info(f"  CUDA:    {_cuda_paths} library paths added")
    log.info("=" * 60)
    asyncio.create_task(asyncio.to_thread(Models.get_asr))
    asyncio.create_task(asyncio.to_thread(Models.get_llm))
    auto_load_documents()

    # Initialize Weather Agent (Google ADK + Nominatim + Open-Meteo)
    global weather_agent
    weather_agent = None
    try:
        from agents.weather_agent import create_weather_agent
        weather_agent = create_weather_agent(
            ollama_url=config.ollama_url.replace("/v1", ""),
            model=config.model,
        )
        log.info(f"Weather Agent ready (ADK: {'yes' if weather_agent.agent else 'direct mode'})")
    except Exception as e:
        log.warning(f"Weather Agent not available: {e}")
        log.warning("Install: pip install google-adk litellm geopy httpx")

    # Initialize Brain layer (intent + conversation + place extraction)
    global brain
    brain = None
    try:
        from brain import Brain
        brain = Brain(brain_llm_complete)
        log.info("Brain layer ready (jarvis domain)")
    except Exception as e:
        log.warning(f"Brain layer not available: {e}")

    # Initialize Wav2Lip lip sync (CPU-based, optional)
    global wav2lip_service
    wav2lip_service = None
    try:
        from wav2lip_service import Wav2LipService
        faces_dir = os.path.join(os.path.dirname(__file__), "faces")
        os.makedirs(faces_dir, exist_ok=True)
        face_files = [f for f in os.listdir(faces_dir) if f.lower().endswith(('.jpg', '.png', '.webp'))]
        if face_files:
            face_path = os.path.join(faces_dir, face_files[0])
            wav2lip_service = Wav2LipService(face_path)
            if wav2lip_service.init_model():
                log.info(f"Wav2Lip lip sync ready (CPU) — face: {face_files[0]}")
            else:
                wav2lip_service = None
                log.info("Wav2Lip models not found — lip sync disabled (run: python wav2lip_service.py --download)")
        else:
            log.info("No reference face in faces/ folder — lip sync disabled")
    except ImportError:
        log.info("Wav2Lip not installed — lip sync disabled")


# ─── CLI ─────────────────────────────────────────────────────────────

def parse_args():
    p = argparse.ArgumentParser(description="VK Voice Agent API Server")
    p.add_argument("--host", default="0.0.0.0")
    p.add_argument("--port", type=int, default=8000)
    p.add_argument("--model", default="nemotron-mini")
    p.add_argument("--asr-model", default="small",
                   choices=["tiny", "base", "small", "medium"],
                   help="small is a good balance for Indian accents; medium is "
                        "more accurate for Tamil but heavier on VRAM")
    p.add_argument("--asr-device", default="cuda", choices=["cuda", "cpu"])
    p.add_argument("--voice", default="female_us", choices=list(TTS_VOICES.keys()),
                   help="TTS voice (default: female_us Heart)")
    return p.parse_args()


if __name__ == "__main__":
    args = parse_args()
    config.host = args.host
    config.port = args.port
    config.model = args.model
    config.asr_model = args.asr_model
    config.asr_device = args.asr_device
    config.tts_voice_key = args.voice

    import uvicorn
    uvicorn.run("server:app", host=config.host, port=config.port, reload=False)
