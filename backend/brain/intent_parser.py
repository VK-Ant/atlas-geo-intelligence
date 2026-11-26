"""
Intent parser. Transcript -> Intent.

This is the single point of failure for the whole product, so it is built
defensively:
  1. A deterministic pre-filter catches obvious chit-chat without touching the
     LLM. Fast, and it stops a small model from misreading "hello" as a task.
  2. The LLM is asked for strict JSON at temperature 0, with few-shot examples
     to stabilise a small model.
  3. JSON is extracted leniently and validated. On failure we retry once.
  4. If parsing still fails, or confidence is low, we fall back to is_task=False
     (passthrough to normal chat). The safe default is always "just talk".

The LLM is injected as a callable so this module is testable without Ollama:
    llm_complete(messages: list[dict], temperature: float) -> str
"""

import json
import re

from .models import Intent, TASK_TYPES, MODALITIES

# Deterministic passthrough. Short greetings and chit-chat never reach the LLM.
_CHITCHAT = {
    "hi", "hey", "hello", "yo", "sup", "hiya",
    "thanks", "thank you", "thankyou", "ok", "okay", "cool", "nice",
    "bye", "goodbye", "good morning", "good evening", "good night",
    "how are you", "how are you doing", "whats up", "what's up",
    "who are you", "what can you do", "what is your name",
}

# Deterministic place catcher. Runs when the model does not return a place,
# so "show me X" / "I need to see X" reliably flies the globe regardless of
# model quality. Guarded against data tasks so it never fires on a document.
_PLACE_TRIGGER = re.compile(
    r"\b(?:see|show me|show|take me to|go to|fly to|visit|view|"
    r"navigate to|where is|look at|i want to see|i need to see)\b\s+(.+)",
    re.IGNORECASE,
)
_PLACE_NON_PLACE = (
    "invoice", "report", "pdf", "file", "files", "document", "data", "csv",
    "video", "footage", "audio", "recording", "spreadsheet", "chart",
)


def _heuristic_place(text: str, is_task: bool):
    if is_task:
        return None
    # If the sentence is about data anywhere, it is not a place request.
    if any(w in text.lower() for w in _PLACE_NON_PLACE):
        return None
    m = _PLACE_TRIGGER.search(text)
    if not m:
        return None
    tail = m.group(1).strip()
    tail = re.sub(r"^(the|a|an)\s+", "", tail, flags=re.IGNORECASE)
    # Drop trailing filler so "New York city right now buddy" -> "New York city".
    tail = re.sub(
        r"\b(right now|please|for me|now|today|buddy|thanks|thank you)\b.*$",
        "", tail, flags=re.IGNORECASE,
    )
    tail = tail.strip(" ?.!,")
    if len(tail) < 2 or len(tail.split()) > 8:
        return None
    if any(w in tail.lower() for w in _PLACE_NON_PLACE):
        return None
    return tail


def _looks_like_chitchat(text: str) -> bool:
    """Only the cheap, unambiguous greetings. Everything else goes to the LLM,
    which classifies more accurately than a length heuristic. A vague task like
    'can you check this' must reach the LLM, not be guessed as chat here."""
    t = text.strip().lower().rstrip(".!?")
    if not t:
        return True
    return t in _CHITCHAT


_SYSTEM = """You are the intent router for a local, offline voice assistant that can work with a user's own data: documents, video, audio, and time-series.

Classify the user's message into one of two cases:
(a) casual conversation, a greeting, or a general question you could just answer in words -> is_task = false
(b) a request to DO something with their data (read a file, analyse a video, forecast numbers, check a recording) -> is_task = true

When is_task = true, also fill:
- task_type: one of extract, detect, forecast, analyze, monitor, audit, compare
- modalities: a subset of vision, document, audio, timeseries
- summary: one short sentence restating the request
- missing: list the critical things you must ask before acting (for example which file, what to extract). Empty list if the request is already clear enough to act.
- confidence: a number 0.0 to 1.0, how sure you are of this classification

When is_task = false, set task_type to null, modalities and missing to empty lists, summary to a short restatement, and confidence to how sure you are.

Separately, ALWAYS set:
- place: if the user names a real geographic location (a city, country, landmark, temple, building, address, region), return it exactly as the user named it, as a short search string good for a map. Do NOT expand a city into a specific landmark. If they say "Madurai", return "Madurai". If they say "the Meenakshi temple in Madurai", return "Meenakshi Amman Temple, Madurai". If they say "New York", return "New York". This applies even to plain questions like "tell me about Paris". If no geographic place is named, set place to null.

Reply with ONLY a JSON object, no prose and no code fences, with exactly these keys:
is_task, task_type, modalities, summary, missing, confidence, place"""

# Few-shot examples keep a small model on the rails.
_FEWSHOT = [
    (
        "hey how's it going",
        {"is_task": False, "task_type": None, "modalities": [],
         "summary": "greeting", "missing": [], "confidence": 0.97, "place": None},
    ),
    (
        "read these invoices and pull out every vendor name and amount",
        {"is_task": True, "task_type": "extract", "modalities": ["document"],
         "summary": "extract vendor names and amounts from the invoices",
         "missing": [], "confidence": 0.95, "place": None},
    ),
    (
        "can you check this",
        {"is_task": True, "task_type": "analyze", "modalities": [],
         "summary": "check something, unspecified",
         "missing": ["which data or file to check", "what to look for"],
         "confidence": 0.5, "place": None},
    ),
    (
        "tell me about the Meenakshi temple in Madurai",
        {"is_task": False, "task_type": None, "modalities": [],
         "summary": "information about the Meenakshi temple",
         "missing": [], "confidence": 0.95,
         "place": "Meenakshi Amman Temple, Madurai"},
    ),
    (
        "show me Mount Fuji",
        {"is_task": False, "task_type": None, "modalities": [],
         "summary": "show Mount Fuji on the map",
         "missing": [], "confidence": 0.9, "place": "Mount Fuji, Japan"},
    ),
    (
        "forecast next quarter from this sales csv",
        {"is_task": True, "task_type": "forecast", "modalities": ["timeseries"],
         "summary": "forecast next quarter from the sales CSV",
         "missing": [], "confidence": 0.92, "place": None},
    ),
]


def _build_messages(text: str) -> list[dict]:
    msgs = [{"role": "system", "content": _SYSTEM}]
    for user, obj in _FEWSHOT:
        msgs.append({"role": "user", "content": user})
        msgs.append({"role": "assistant", "content": json.dumps(obj)})
    msgs.append({"role": "user", "content": text})
    return msgs


def _extract_json(raw: str) -> dict | None:
    """Pull the first JSON object out of a model response, tolerantly."""
    if not raw:
        return None
    raw = raw.strip()
    # Strip code fences if the model added them despite instructions.
    raw = re.sub(r"^```(?:json)?", "", raw).strip()
    raw = re.sub(r"```$", "", raw).strip()
    # Fast path.
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        pass
    # Find the first balanced-looking {...} span.
    start = raw.find("{")
    end = raw.rfind("}")
    if start != -1 and end != -1 and end > start:
        try:
            return json.loads(raw[start:end + 1])
        except json.JSONDecodeError:
            return None
    return None


def _coerce(obj: dict) -> Intent:
    """Validate and normalise a parsed dict into an Intent."""
    is_task = bool(obj.get("is_task", False))

    task_type = obj.get("task_type")
    if task_type not in TASK_TYPES:
        task_type = None

    mods = obj.get("modalities") or []
    if not isinstance(mods, list):
        mods = []
    mods = [m for m in mods if m in MODALITIES]

    summary = str(obj.get("summary", "") or "")

    missing = obj.get("missing") or []
    if not isinstance(missing, list):
        missing = []
    missing = [str(m) for m in missing if str(m).strip()]

    try:
        conf = float(obj.get("confidence", 0.0))
    except (TypeError, ValueError):
        conf = 0.0
    conf = max(0.0, min(1.0, conf))

    place = obj.get("place")
    if place is not None:
        place = str(place).strip() or None

    # A task with no modality and no missing info is suspect. Make it clarify.
    if is_task and not mods and not missing:
        missing = ["which data or file to use"]

    return Intent(
        is_task=is_task,
        task_type=task_type,
        modalities=mods,
        summary=summary,
        missing=missing,
        confidence=conf,
        place=place,
        raw=obj,
    )


class IntentParser:
    def __init__(self, llm_complete, min_confidence: float = 0.55):
        """
        llm_complete: callable(messages, temperature) -> str
        min_confidence: below this, a 'task' is downgraded to chat (safe default)
        """
        self.llm_complete = llm_complete
        self.min_confidence = min_confidence

    def parse(self, text: str) -> Intent:
        text = (text or "").strip()
        if not text:
            return Intent(is_task=False, summary="", confidence=1.0)

        # 1. Deterministic chit-chat shortcut.
        if _looks_like_chitchat(text):
            return Intent(is_task=False, summary=text, confidence=0.95,
                          raw={"source": "prefilter"})

        # 2 + 3. LLM with one retry.
        messages = _build_messages(text)
        obj = None
        for _ in range(2):
            try:
                raw = self.llm_complete(messages, 0.0)
            except Exception:
                raw = ""
            obj = _extract_json(raw)
            if obj is not None:
                break

        if obj is None:
            # 4. Parsing failed. Safe default: treat as chat.
            return Intent(is_task=False, summary=text, confidence=0.0,
                          raw={"source": "parse_failed"})

        intent = _coerce(obj)

        # 4. Confidence floor. A low-confidence 'task' becomes chat.
        if intent.is_task and intent.confidence < self.min_confidence:
            intent.is_task = False
            intent.raw["downgraded_low_confidence"] = True

        # 5. Deterministic place fallback if the model gave none.
        if not intent.place:
            hp = _heuristic_place(text, intent.is_task)
            if hp:
                intent.place = hp
                intent.raw["place_source"] = "heuristic"

        return intent
