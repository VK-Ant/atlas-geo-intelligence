"""
Per-session conversation state machine.

States:
  IDLE            fresh, waiting for a request
  CLARIFYING      asked the user for missing info, waiting for the answer
  AWAITING_CONFIRM showed a plan, waiting for yes / no

The manager holds only state. The Brain drives it and does the LLM work.
"""

IDLE = "idle"
CLARIFYING = "clarifying"
AWAITING_CONFIRM = "awaiting_confirm"

_AFFIRM = {
    "yes", "yeah", "yep", "yup", "go", "go ahead", "do it", "sure", "ok",
    "okay", "please", "please do", "confirm", "confirmed", "proceed",
    "run it", "run", "start", "go for it", "sounds good", "do that",
}
_DENY = {
    "no", "nope", "nah", "cancel", "stop", "never mind", "nevermind",
    "don't", "dont", "wait", "not now", "forget it",
}


def read_confirmation(text: str):
    """Return True for yes, False for no, None if neither."""
    t = text.strip().lower().rstrip(".!?")
    if t in _AFFIRM:
        return True
    if t in _DENY:
        return False
    # Leading word check for things like "yes please do the extraction".
    first = t.split()[0] if t.split() else ""
    if first in _AFFIRM:
        return True
    if first in _DENY:
        return False
    return None


class Conversation:
    def __init__(self, max_clarify: int = 2):
        self.state = IDLE
        self.intent = None
        self.pending_text = ""      # accumulates original request + clarify answers
        self.clarify_count = 0
        self.max_clarify = max_clarify

    def reset(self):
        self.state = IDLE
        self.intent = None
        self.pending_text = ""
        self.clarify_count = 0
