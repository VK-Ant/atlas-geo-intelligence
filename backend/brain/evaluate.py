"""
Demo scorecard. Measures how well the brain understands your demo lines, and
how fast, so you evaluate with numbers instead of a feeling.

    python -m brain.evaluate                               # mock, no Ollama
    python -m brain.evaluate --ollama --model nemotron-mini
    python -m brain.evaluate --ollama --model qwen2.5:1.5b

It scores three things:
  - intent    : did it correctly tell a task from a chat/place question
  - place     : did it extract a place when one was expected (and not when not)
  - latency   : brain parse time per line, avg / p50 / p95

Latency here is the brain's understanding step only. The full spoken round
trip (ASR + brain + LLM + TTS) you read from the server logs while you talk.

Pass bar: intent >= 90%, place >= 90%. Tune with --min-intent / --min-place.
"""

import argparse
import json
import os
import sys
import time

from .brain import Brain
from .test_brain import make_mock_llm, make_ollama_llm


def _pct(n, d):
    return 100.0 * n / d if d else 0.0


def _percentile(values, p):
    if not values:
        return 0.0
    s = sorted(values)
    k = min(len(s) - 1, int(round((p / 100.0) * (len(s) - 1))))
    return s[k]


def run(llm, model_label):
    here = os.path.dirname(__file__)
    with open(os.path.join(here, "demo_script.json"), encoding="utf-8") as f:
        lines = json.load(f)["lines"]

    brain = Brain(llm)
    intent_ok = place_ok = 0
    lats = []

    print(f"\n=== Demo scorecard ({model_label}) ===\n")
    print(f"  {'intent':<7} {'place':<6} {'ms':>6}  line")
    print("  " + "-" * 64)

    for ln in lines:
        t0 = time.time()
        intent = brain.parser.parse(ln["text"])
        dt = (time.time() - t0) * 1000
        lats.append(dt)

        i_ok = intent.is_task == ln["expect_task"]
        has_place = bool(intent.place)
        p_ok = has_place == ln["expect_place"]
        intent_ok += i_ok
        place_ok += p_ok

        print(f"  {'ok ' if i_ok else 'XX '}    "
              f"{'ok ' if p_ok else 'XX '}   "
              f"{dt:6.0f}  {ln['text'][:52]}")

    n = len(lines)
    intent_pct = _pct(intent_ok, n)
    place_pct = _pct(place_ok, n)
    avg = sum(lats) / len(lats) if lats else 0
    p50 = _percentile(lats, 50)
    p95 = _percentile(lats, 95)

    print("\n  " + "-" * 64)
    print(f"  intent accuracy : {intent_ok}/{n}  ({intent_pct:.0f}%)")
    print(f"  place accuracy  : {place_ok}/{n}  ({place_pct:.0f}%)")
    print(f"  parse latency   : avg {avg:.0f} ms   p50 {p50:.0f} ms   p95 {p95:.0f} ms")
    print()
    return intent_pct, place_pct


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--ollama", action="store_true")
    p.add_argument("--model", default="qwen2.5:1.5b")
    p.add_argument("--ollama-url", default=os.getenv("OLLAMA_URL", "http://localhost:11434/v1"))
    p.add_argument("--min-intent", type=float, default=90.0)
    p.add_argument("--min-place", type=float, default=90.0)
    args = p.parse_args()

    if args.ollama:
        llm = make_ollama_llm(args.model, args.ollama_url)
        label = args.model
    else:
        llm = make_mock_llm()
        label = "mock"

    intent_pct, place_pct = run(llm, label)
    passed = intent_pct >= args.min_intent and place_pct >= args.min_place
    print(f"  RESULT: {'PASS' if passed else 'NEEDS WORK'} "
          f"(bar: intent >= {args.min_intent:.0f}%, place >= {args.min_place:.0f}%)\n")
    sys.exit(0 if passed else 1)


if __name__ == "__main__":
    main()
