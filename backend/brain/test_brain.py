"""
Test + eval harness for the brain. No pytest needed.

Two modes:

  Mock (no Ollama, runs anywhere) - checks the state machine logic:
      python -m brain.test_brain

  Ollama (real LLM, run on your machine with Ollama up) - checks the parser
  quality against the sample transcripts:
      python -m brain.test_brain --ollama
      python -m brain.test_brain --ollama --model qwen2.5:1.5b
"""

import argparse
import json
import os
import sys

from .brain import Brain
from .conversation import IDLE, CLARIFYING, AWAITING_CONFIRM


# ── Mock LLM ─────────────────────────────────────────────────────────
# Returns canned JSON based on the user text in the last message. Lets us
# exercise the full state machine with zero dependencies.

def _mock_json(is_task, task_type=None, mods=None, summary="", missing=None,
               conf=0.9, place=None):
    return json.dumps({
        "is_task": is_task,
        "task_type": task_type,
        "modalities": mods or [],
        "summary": summary,
        "missing": missing or [],
        "confidence": conf,
        "place": place,
    })


_MOCK_PLACES = {
    "madurai": "Meenakshi Amman Temple, Madurai",
    "temple": "Meenakshi Amman Temple, Madurai",
    "fuji": "Mount Fuji, Japan",
    "paris": "Paris, France",
    "eiffel": "Eiffel Tower, Paris",
    "singapore": "Marina Bay Sands, Singapore",
    "marina bay": "Marina Bay Sands, Singapore",
    "reykjavik": "Reykjavik, Iceland",
    "grand canyon": "Grand Canyon, USA",
}


def make_mock_llm():
    def llm(messages, temperature):
        text = messages[-1]["content"].lower()
        # Tasks first, so a document task is not mistaken for a place.
        if "invoice" in text and "vendor" in text:
            return _mock_json(True, "extract", ["document"],
                              "extract vendor names and amounts from the invoices",
                              [], 0.95)
        if "check this" in text and "file" not in text and "pdf" not in text:
            return _mock_json(True, "analyze", [],
                              "check something unspecified",
                              ["which data or file to check", "what to look for"], 0.6)
        if any(k in text for k in ("invoice", "report", "pdf", "document",
                                   "vendor", "extract")):
            return _mock_json(True, "extract", ["document"],
                              "work with the document", [], 0.9)
        if "forecast" in text or "csv" in text or "sales" in text:
            return _mock_json(True, "forecast", ["timeseries"],
                              "forecast from the data", [], 0.9)
        if "footage" in text or "video" in text:
            return _mock_json(True, "detect", ["vision"],
                              "analyse the video footage", [], 0.9)
        # Places.
        for tok, label in _MOCK_PLACES.items():
            if tok in text:
                return _mock_json(False, None, [], "about the place",
                                  [], 0.95, place=label)
        # default: chit-chat
        return _mock_json(False, None, [], "general conversation", [], 0.96)
    return llm


# ── Mock scenarios ───────────────────────────────────────────────────

def run_mock():
    print("=== MOCK state-machine tests ===\n")
    brain = Brain(make_mock_llm())
    passed = failed = 0

    def check(label, got, want):
        nonlocal passed, failed
        ok = got == want
        passed += ok
        failed += (not ok)
        mark = "PASS" if ok else "FAIL"
        print(f"  [{mark}] {label}: got={got!r} want={want!r}")

    # 1. Casual chat passes through untouched.
    r = brain.handle("hey how's it going", "s1")
    check("chat is not handled", r.handled, False)
    check("chat stays idle", r.state, IDLE)

    # 2. Clear document task -> confirm.
    r = brain.handle("read these invoices and pull out vendor names", "s2")
    check("task handled", r.handled, True)
    check("task asks to confirm", r.state, AWAITING_CONFIRM)

    # 3. Confirm yes, doc loaded -> passthrough to normal PDF chat.
    r = brain.handle("yes go ahead", "s2", has_document=True)
    check("confirmed passes through", r.handled, False)
    check("passthrough carries the task", bool(r.passthrough_text), True)
    check("back to idle", r.state, IDLE)

    # 4. Confirm yes, no doc loaded -> asks for the file, does not pass through.
    brain.handle("read this invoice pdf", "s3")
    r = brain.handle("yes", "s3", has_document=False)
    check("no doc -> handled", r.handled, True)
    check("no doc -> prompts for upload", "load" in r.speak.lower() or "upload" in r.speak.lower(), True)

    # 5. Vague task -> clarify, then answer -> confirm.
    r = brain.handle("can you check this", "s4")
    check("vague -> clarifying", r.state, CLARIFYING)
    r = brain.handle("the sales report pdf", "s4")
    check("after answer -> confirm", r.state, AWAITING_CONFIRM)

    # 6. Confirm no -> cancels.
    r = brain.handle("no", "s4")
    check("deny cancels", r.state, IDLE)
    check("deny handled", r.handled, True)

    # 7. Non-document modality -> honest not-wired message.
    brain.handle("what's in this warehouse footage", "s5")
    r = brain.handle("go ahead", "s5")
    check("vision executes handled", r.handled, True)
    check("vision says next on build", "next" in r.speak.lower() or "document" in r.speak.lower(), True)

    # 8. Place question -> passes through to chat AND emits a map action.
    r = brain.handle("tell me about the Meenakshi temple in Madurai", "s6")
    check("place question not handled (chat answers)", r.handled, False)
    check("place emits map action", bool(r.map_action), True)
    check("map action is flyToPlace",
          r.map_action and r.map_action.get("action"), "flyToPlace")
    check("map action carries the place",
          r.map_action and "Madurai" in r.map_action.get("place", ""), True)

    print(f"\n  {passed} passed, {failed} failed\n")
    return failed == 0


# ── Ollama eval ──────────────────────────────────────────────────────

def make_ollama_llm(model, ollama_url):
    from openai import OpenAI
    client = OpenAI(base_url=ollama_url, api_key="ollama")

    def llm(messages, temperature):
        resp = client.chat.completions.create(
            model=model, messages=messages,
            temperature=temperature, max_tokens=300,
        )
        return resp.choices[0].message.content
    return llm


def run_ollama(model, ollama_url):
    print(f"=== OLLAMA parser eval (model={model}) ===\n")
    here = os.path.dirname(__file__)
    with open(os.path.join(here, "sample_transcripts.json"), encoding="utf-8") as f:
        data = json.load(f)

    brain = Brain(make_ollama_llm(model, ollama_url))
    correct = 0
    cases = data["cases"]
    for c in cases:
        intent = brain.parser.parse(c["text"])
        ok = intent.is_task == c["expect_task"]
        correct += ok
        mark = "ok " if ok else "XX "
        print(f"  {mark} is_task={intent.is_task!s:<5} conf={intent.confidence:.2f} "
              f"mods={intent.modalities} :: {c['text'][:60]}")
    print(f"\n  {correct}/{len(cases)} intent classifications correct\n")
    return correct == len(cases)


# ── main ─────────────────────────────────────────────────────────────

def main():
    p = argparse.ArgumentParser()
    p.add_argument("--ollama", action="store_true", help="run the real LLM eval")
    p.add_argument("--model", default="qwen2.5:1.5b")
    p.add_argument("--ollama-url", default=os.getenv("OLLAMA_URL", "http://localhost:11434/v1"))
    args = p.parse_args()

    if args.ollama:
        ok = run_ollama(args.model, args.ollama_url)
    else:
        ok = run_mock()
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
