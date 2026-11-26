"""
Optional Tamil text-to-speech using Meta MMS-TTS (facebook/mms-tts-tam).

Free, local, no API key. Lazy-loaded. If transformers/torch or the model are
not available, the server silently falls back to Kokoro, so English is never
affected.

Enable it by installing the dependency once:
    pip install transformers
The model (~150MB) downloads automatically on first Tamil reply.
"""

import io
import logging

log = logging.getLogger("voice-agent")


def has_tamil(text: str) -> bool:
    """True if the text contains Tamil script (Unicode block U+0B80..U+0BFF)."""
    return any(0x0B80 <= ord(c) <= 0x0BFF for c in (text or ""))


class TamilTTS:
    _model = None
    _tok = None
    _sr = 16000
    _checked = None  # None = unknown, True/False after availability check

    @classmethod
    def available(cls) -> bool:
        if cls._checked is None:
            try:
                import transformers  # noqa: F401
                import torch  # noqa: F401
                cls._checked = True
            except Exception:
                cls._checked = False
        return cls._checked

    @classmethod
    def _load(cls):
        if cls._model is None:
            from transformers import VitsModel, AutoTokenizer
            log.info("Loading Tamil TTS (facebook/mms-tts-tam)...")
            cls._model = VitsModel.from_pretrained("facebook/mms-tts-tam")
            cls._tok = AutoTokenizer.from_pretrained("facebook/mms-tts-tam")
            cls._sr = int(cls._model.config.sampling_rate)
            log.info("Tamil TTS ready")

    @classmethod
    def synth_wav(cls, text: str) -> bytes:
        """Tamil text -> WAV bytes. Raises if the model cannot run."""
        import torch
        import soundfile as sf

        cls._load()
        inputs = cls._tok(text, return_tensors="pt")
        with torch.no_grad():
            wav = cls._model(**inputs).waveform.squeeze().cpu().numpy()
        buf = io.BytesIO()
        sf.write(buf, wav, cls._sr, format="WAV")
        return buf.getvalue()
