"""
Brain orchestrator. The public entry point for the server.

    brain = Brain(llm_complete)
    reply = brain.handle(text, session_id, has_document=False)

Flow per turn:
  - casual chat or low confidence  -> step aside, let normal chat answer
  - a task with missing info        -> ask one clarifying question
  - a clear task                    -> show a one-line plan, ask to confirm
  - user confirms                   -> execute
        document task + a loaded doc -> hand back to the normal PDF chat path
        anything else                -> honest "that part isn't wired yet"

Only the document path actually executes today. That is deliberate. It reuses
the PDF Q&A the server already has, so there is a real end-to-end result now,
and the other modalities get wired in later slices behind the same flow.
"""

from .models import Intent, BrainReply
from .intent_parser import IntentParser
from .conversation import (
    Conversation, IDLE, CLARIFYING, AWAITING_CONFIRM, read_confirmation,
)

# Friendlier phrasings for common missing items. Falls back to the raw text.
_MISSING_PHRASING = {
    "which file": "Which file should I work with?",
    "which data or file to use": "Which file or data should I use?",
    "which data or file to check": "Which file or data should I check?",
    "what to look for": "What should I look for?",
    "what to extract": "What should I pull out?",
    "time range": "What time range should I cover?",
}

_MODALITY_WIRED = {"document"}  # the only modality that executes today


def _ask_for(missing_item: str) -> str:
    key = missing_item.strip().lower()
    return _MISSING_PHRASING.get(key, f"Can you tell me {missing_item}?")


def _map_action_for(intent) -> dict | None:
    """Build a globe fly-to action if the intent named a place."""
    if intent and intent.place:
        return {"action": "flyToPlace", "place": intent.place}
    return None


class Brain:
    def __init__(self, llm_complete, min_confidence: float = 0.55):
        self.parser = IntentParser(llm_complete, min_confidence=min_confidence)
        self._sessions: dict[str, Conversation] = {}

    def session(self, session_id: str) -> Conversation:
        if session_id not in self._sessions:
            self._sessions[session_id] = Conversation()
        return self._sessions[session_id]

    def reset(self, session_id: str):
        self.session(session_id).reset()

    def detect_place(self, text: str):
        """Globe action only, for any domain. One parse, no conversation state.
        Lets the map fly to a place even outside the Jarvis domain."""
        text = (text or "").strip()
        if not text:
            return None
        intent = self.parser.parse(text)
        return _map_action_for(intent)

    def handle(self, text: str, session_id: str = "default",
               has_document: bool = False) -> BrainReply:
        conv = self.session(session_id)
        text = (text or "").strip()
        if not text:
            return BrainReply(handled=False, state=conv.state)

        if conv.state == AWAITING_CONFIRM:
            return self._handle_confirm(conv, text, has_document)
        if conv.state == CLARIFYING:
            return self._handle_clarify(conv, text, has_document)
        return self._handle_fresh(conv, text, has_document)

    # ── fresh request ────────────────────────────────────────────────

    def _handle_fresh(self, conv, text, has_document) -> BrainReply:
        intent = self.parser.parse(text)
        map_action = _map_action_for(intent)

        if not intent.is_task:
            # Casual conversation or a place question. Step aside so the normal
            # chat path answers and the avatar speaks, but still fly the globe
            # if a place was named.
            conv.reset()
            return BrainReply(handled=False, state=IDLE, intent=intent,
                              map_action=map_action)

        conv.intent = intent
        conv.pending_text = text

        if intent.missing:
            return self._enter_clarify(conv)
        return self._enter_confirm(conv)

    # ── clarifying ───────────────────────────────────────────────────

    def _handle_clarify(self, conv, text, has_document) -> BrainReply:
        # Treat the message as the answer. Re-parse the combined request.
        conv.pending_text = f"{conv.pending_text}. {text}".strip()
        intent = self.parser.parse(conv.pending_text)

        # If re-reading now looks like plain chat, drop the task gracefully.
        if not intent.is_task:
            conv.reset()
            return BrainReply(
                speak="Okay, let's leave that. What would you like to do?",
                handled=True, state=IDLE, intent=intent,
            )

        conv.intent = intent
        if intent.missing and conv.clarify_count < conv.max_clarify:
            return self._enter_clarify(conv)
        # Out of clarify rounds, or nothing missing: move to confirm with
        # whatever we have.
        return self._enter_confirm(conv)

    def _enter_clarify(self, conv) -> BrainReply:
        conv.state = CLARIFYING
        conv.clarify_count += 1
        question = _ask_for(conv.intent.missing[0])
        return BrainReply(
            speak=question, handled=True, state=CLARIFYING, intent=conv.intent,
            map_action=_map_action_for(conv.intent),
        )

    # ── confirming ───────────────────────────────────────────────────

    def _enter_confirm(self, conv) -> BrainReply:
        conv.state = AWAITING_CONFIRM
        summary = conv.intent.summary or conv.pending_text
        return BrainReply(
            speak=f"Here's what I'll do: {summary}. Shall I go ahead?",
            handled=True, state=AWAITING_CONFIRM, intent=conv.intent,
            map_action=_map_action_for(conv.intent),
        )

    def _handle_confirm(self, conv, text, has_document) -> BrainReply:
        answer = read_confirmation(text)

        if answer is False:
            conv.reset()
            return BrainReply(
                speak="Okay, cancelled. What next?",
                handled=True, state=IDLE,
            )

        if answer is None:
            # Not a yes or no. Treat it as a revised request.
            conv.reset()
            return self._handle_fresh(conv, text, has_document)

        # Confirmed. Execute.
        return self._execute(conv, has_document)

    # ── executing ────────────────────────────────────────────────────

    def _execute(self, conv, has_document) -> BrainReply:
        intent = conv.intent
        mods = intent.modalities
        task_text = conv.pending_text
        conv.reset()

        # Document path is wired today, through the server's existing PDF chat.
        if "document" in mods:
            if has_document:
                return BrainReply(
                    handled=False,            # let normal LLM + PDF answer
                    passthrough_text=task_text,
                    state=IDLE, intent=intent,
                )
            return BrainReply(
                speak=("I can do that once you load the document. "
                       "Upload the PDF and ask me again."),
                handled=True, state=IDLE, intent=intent,
            )

        # Other modalities are not wired yet. Be honest, name what's coming.
        wired = _MODALITY_WIRED
        asked = ", ".join(mods) if mods else "that"
        return BrainReply(
            speak=(f"I understand you want to {intent.summary}. "
                   f"Right now I can act on documents. "
                   f"The {asked} part is next on the build. "
                   f"For now, ask me anything about a document you load."),
            handled=True, state=IDLE, intent=intent,
        )
