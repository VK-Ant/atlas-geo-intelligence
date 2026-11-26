"""
Data models for the brain layer. Deliberately small. One intent, one reply.
"""

from dataclasses import dataclass, field

# Allowed task types the intent parser may emit.
TASK_TYPES = ("extract", "detect", "forecast", "analyze", "monitor", "audit", "compare")

# Allowed data modalities. Maps later to libraries (document -> DocQWise, etc).
MODALITIES = ("vision", "document", "audio", "timeseries")


@dataclass
class Intent:
    """Structured read of what the user wants.

    is_task is the single most important field. False means casual
    conversation or a general question that the normal chat path should
    answer. True means a request to do something with the user's data.
    """
    is_task: bool = False
    task_type: str | None = None
    modalities: list = field(default_factory=list)
    summary: str = ""
    missing: list = field(default_factory=list)
    confidence: float = 0.0
    # A geographic place the user named, if any, to show on the globe.
    # Set for questions too, not only tasks ("tell me about Madurai").
    place: str | None = None
    raw: dict = field(default_factory=dict)

    def to_dict(self) -> dict:
        return {
            "is_task": self.is_task,
            "task_type": self.task_type,
            "modalities": self.modalities,
            "summary": self.summary,
            "missing": self.missing,
            "confidence": round(self.confidence, 2),
            "place": self.place,
        }


@dataclass
class BrainReply:
    """Result of one brain turn.

    handled=True  : the brain answered. Server speaks `speak`, skips normal LLM.
    handled=False : the brain stepped aside. Server runs its normal chat path.
                    If passthrough_text is set, server should use that as the
                    user message instead of the raw transcript (used to replay
                    a confirmed task on the turn the user says "yes").
    """
    speak: str = ""
    handled: bool = False
    passthrough_text: str | None = None
    state: str = "idle"
    intent: Intent | None = None
    # When set, the server sends this to the frontend globe. Example:
    # {"action": "flyToPlace", "place": "Meenakshi Amman Temple, Madurai"}
    map_action: dict | None = None

    def to_event(self) -> dict:
        """Compact dict for sending to the frontend for debug or UI display."""
        return {
            "state": self.state,
            "handled": self.handled,
            "intent": self.intent.to_dict() if self.intent else None,
            "map_action": self.map_action,
        }
