"""
Brain layer for the VK Voice Agent.

Sits between ASR transcript and the LLM response. Turns messy speech into a
structured intent, decides whether to just chat, clarify, confirm, or execute.

Public entry point: Brain.handle(text, session_id) -> BrainReply
"""

from .models import Intent, BrainReply
from .brain import Brain

__all__ = ["Brain", "Intent", "BrainReply"]
