# Brain + Globe: integration guide

Two things ship here:

1. The **brain** (backend) - understands the request, clarifies, confirms,
   acts, and now also spots any place the user names.
2. The **globe** (frontend) - a minimal Cesium 3D globe the brain can fly to
   any place. Keyless by default, no restricted data, no branding.

The brain only engages for the new `jarvis` domain, so every existing domain
behaves exactly as before.

---

## A. Backend: the brain

### Files

    backend/brain/                 (the whole package)
    backend/prompts/jarvis.json    (the Jarvis domain prompt)

Nothing new to pip install. It reuses the OpenAI client and Ollama you have.

### Four edits to backend/server.py (all additions, no line changes)

**1) After `pipeline_llm` returns (around line 416), add the adapter:**

```python
def brain_llm_complete(messages: list[dict], temperature: float = 0.0) -> str:
    client = Models.get_llm()
    resp = client.chat.completions.create(
        model=config.model, messages=messages,
        max_tokens=300, temperature=temperature,
    )
    return resp.choices[0].message.content
```

**2) In the WebSocket handler, right before:**

```python
                # ── LLM (with optional agent routing) ────────────
                await send({"type": "status", "stage": "llm"})
```

**insert the brain block** (16-space indent, inside `if msg_type in ("audio","text"):`):

```python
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
```

When the brain handles a turn it speaks and `continue`s, so the LLM and TTS
blocks below are skipped. A place question (for example "tell me about
Madurai") is NOT handled: the brain sends `map_action`, then falls through so
the normal LLM answers and the avatar speaks, while the globe flies there.

**3) In `startup()`, before the Wav2Lip init block, add:**

```python
    # Initialize Brain layer (intent + conversation state machine)
    global brain
    brain = None
    try:
        from brain import Brain
        brain = Brain(brain_llm_complete)
        log.info("Brain layer ready (jarvis domain)")
    except Exception as e:
        log.warning(f"Brain layer not available: {e}")
```

**4) In the `clear` handler, add:**

```python
                if brain is not None:
                    brain.reset(session_id)
```

---

## B. Frontend: the globe

### Files

    frontend/src/geoglobe.js       (GlobeEngine)
    frontend/demo-globe.html       (standalone, zero-backend demo)

### Quick look, no backend needed

Serve the frontend folder and open demo-globe.html. Type a place or tap a
chip, the globe flies there with a marker. This proves the map half on its own.

    cd frontend
    npx serve .          # or: python -m http.server
    # open the printed URL + /demo-globe.html

(Opening the file directly with file:// can block the map tile and geocode
requests. Serve it over http, as above.)

### Wire it into the app

1. Load Cesium. Simplest is a script tag in `frontend/index.html` head:

```html
<script>window.CESIUM_BASE_URL='https://cdn.jsdelivr.net/npm/cesium@1.123.0/Build/Cesium/';</script>
<link href="https://cdn.jsdelivr.net/npm/cesium@1.123.0/Build/Cesium/Widgets/widgets.css" rel="stylesheet">
<script src="https://cdn.jsdelivr.net/npm/cesium@1.123.0/Build/Cesium/Cesium.js"></script>
```

(Or `npm i cesium` and a Vite Cesium plugin. The module uses `window.Cesium`
either way.)

2. Add a container div where you want the globe, for example next to the
avatar panel: `<div id="globeContainer" style="width:100%;height:100%"></div>`

3. In your main.js, start the globe and point the socket at it:

```js
import { GlobeEngine } from './geoglobe.js';

const globe = new GlobeEngine('globeContainer');
await globe.init({ googleKey: null, ionToken: null }); // keys optional

// socket is your existing AgentSocket
socket.on('map_action', (msg) => globe.handleMapAction(msg));
```

That is the whole loop: ask about a place, the brain sends `map_action`, the
globe flies there, and the avatar answers in the same turn.

---

## C. Keys, data, and the offline story (read this)

- **Keyless by default.** Esri World Imagery and OSM geocoding need no key, so
  it runs out of the box, same spirit as the voice agent.
- **Google Photorealistic 3D cities** need a Google Maps key, passed as
  `googleKey` to `init`. It is usage-priced and per-customer: each customer
  brings their own key, do not bundle one. Without a key it stays flat 3D.
- **The globe is online.** Map tiles and geocoding hit the network. This is the
  opposite of the offline core. Frame the globe in the product as an optional
  online "power-up," do not blur it into the "nothing leaves your machine"
  message.
- **Geocoding** uses OSM Nominatim, which asks for light use (about 1 request a
  second). Fine for a demo. For production, swap `geocode()` in geoglobe.js for
  a keyed provider (Google, Mapbox) to lift the rate limit.

---

## D. Test the brain on your machine

    cd backend
    python -m brain.test_brain                         # logic, no Ollama
    python -m brain.test_brain --ollama --model nemotron-mini
    python -m brain.test_brain --ollama --model qwen2.5:1.5b

Watch the `is_task` column, and eyeball that places get extracted. If a small
model is shaky, raise the model or `min_confidence` in `Brain(...)`.

## New WebSocket events

    {"type": "brain", "state": "...", "handled": bool, "intent": {...}, "map_action": {...}}
    {"type": "map_action", "action": "flyToPlace", "place": "..."}

Both are additive. Ignore them and everything still works.
