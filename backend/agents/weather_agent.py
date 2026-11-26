"""
Google ADK Weather Agent — Orchestrates geocoding + weather via Gemma 4.

Uses Google ADK (Agent Development Kit) with LiteLLM to connect
to a local Ollama instance running Gemma 4.

Stack (100% free, zero cloud):
  - Google ADK: agent framework (pip install google-adk)
  - LiteLLM: LLM router (connects ADK to Ollama)
  - Ollama + Gemma 4: local LLM
  - Nominatim/geopy: geocoding (OpenStreetMap)
  - Open-Meteo: weather data

Usage:
    agent = WeatherAgent(ollama_url="http://localhost:11434")
    result = await agent.ask("What's the weather in Madurai?")
"""

import asyncio
import logging
import json
from typing import Optional

log = logging.getLogger("weather-agent")

# Try importing Google ADK
try:
    from google.adk.agents import Agent
    from google.adk.runners import Runner
    from google.adk.sessions import InMemorySessionService
    HAS_ADK = True
except ImportError:
    HAS_ADK = False
    log.info("Google ADK not installed — using direct tool calling")

from agents.weather_tools import (
    geocode,
    get_weather,
    get_weather_for_place,
    format_weather_voice,
    WeatherData,
    GeoLocation,
)


class WeatherAgent:
    """
    Weather agent using Google ADK + Gemma 4 via Ollama.
    Falls back to direct tool calling if ADK is not installed.
    """

    def __init__(self, ollama_url: str = "http://localhost:11434", model: str = "gemma3:4b"):
        self.ollama_url = ollama_url
        self.model = model
        self.agent = None
        self.runner = None
        self.session_service = None

        if HAS_ADK:
            self._init_adk()
        else:
            log.info("Running in direct mode (no ADK)")

    def _init_adk(self):
        """Initialize Google ADK agent with tools."""
        try:
            # Configure LiteLLM model string for Ollama
            litellm_model = f"ollama_chat/{self.model}"

            self.agent = Agent(
                name="weather_agent",
                model=litellm_model,
                description="A weather information agent that can look up current weather for any location.",
                instruction="""You are a helpful weather assistant. When the user asks about weather:
1. Use the geocode tool to find the coordinates of the place
2. Use the get_weather tool with those coordinates to get current weather
3. Respond with a natural, conversational summary of the weather

Keep responses concise and voice-friendly (2-3 sentences).
Do not use markdown, bullet points, or numbered lists.
Speak naturally as if talking to someone.""",
                tools=[geocode, get_weather],
            )

            self.session_service = InMemorySessionService()
            self.runner = Runner(
                agent=self.agent,
                app_name="vk-voice-agent-weather",
                session_service=self.session_service,
            )

            log.info(f"ADK Weather Agent initialized (model: {litellm_model})")
        except Exception as e:
            log.error(f"ADK init failed: {e}")
            self.agent = None

    async def ask(self, query: str, session_id: str = "default") -> dict:
        """
        Process a weather query.

        Returns:
            {
                "text": "Natural language response for TTS",
                "weather": WeatherData dict (if weather was found),
                "mode": "adk" | "direct",
                "latency_ms": float,
            }
        """
        import time
        t0 = time.time()

        # Try ADK agent first
        if self.agent and self.runner:
            try:
                result = await self._ask_adk(query, session_id)
                result["latency_ms"] = round((time.time() - t0) * 1000)
                result["mode"] = "adk"
                return result
            except Exception as e:
                log.warning(f"ADK failed, falling back to direct: {e}")

        # Fallback: direct tool calling (no ADK needed)
        result = await self._ask_direct(query)
        result["latency_ms"] = round((time.time() - t0) * 1000)
        result["mode"] = "direct"
        return result

    async def _ask_adk(self, query: str, session_id: str) -> dict:
        """Process query via Google ADK agent."""
        from google.genai import types

        session = await self.session_service.get_session(
            app_name="vk-voice-agent-weather",
            user_id="user",
            session_id=session_id,
        )
        if not session:
            session = await self.session_service.create_session(
                app_name="vk-voice-agent-weather",
                user_id="user",
                session_id=session_id,
            )

        user_msg = types.Content(
            role="user",
            parts=[types.Part.from_text(query)],
        )

        response_text = ""
        async for event in self.runner.run_async(
            user_id="user",
            session_id=session_id,
            new_message=user_msg,
        ):
            if event.is_final_response():
                for part in event.content.parts:
                    if part.text:
                        response_text += part.text

        return {"text": response_text.strip() or "I could not get the weather information."}

    async def _ask_direct(self, query: str) -> dict:
        """
        Direct tool calling — extract place name, geocode, get weather.
        Works without Google ADK. Uses simple keyword extraction.
        """
        # Extract place name from query
        place = self._extract_place(query)
        if not place:
            return {"text": "I need a place name to look up the weather. Which city or location?"}

        try:
            weather = await asyncio.to_thread(get_weather_for_place, place)
            voice_text = format_weather_voice(weather)
            return {
                "text": voice_text,
                "weather": weather.model_dump(),
            }
        except Exception as e:
            return {"text": f"Sorry, I could not get the weather for {place}. {str(e)}"}

    def _extract_place(self, query: str) -> Optional[str]:
        """Extract place name from a weather query. Handles noisy ASR transcription."""
        q = query.lower().strip().rstrip("?!.,")

        # Remove common ASR noise words
        noise_words = [
            "that", "the", "this", "what", "whats", "what's",
            "how", "hows", "how's", "tell", "me", "about",
            "please", "can", "you", "get", "give", "show",
            "check", "find", "look", "up", "is", "are",
            "it", "its", "it's", "like", "right", "now",
        ]

        # Remove common weather question phrases
        remove_phrases = [
            "what's the weather in", "what is the weather in",
            "weather in", "weather for", "weather of", "weather at",
            "how's the weather in", "how is the weather in",
            "tell me the weather in", "tell me weather in",
            "get weather for", "get weather in", "get the weather in",
            "temperature in", "temperature of", "temperature at",
            "how hot is it in", "how cold is it in",
            "what's the temperature in", "what is the temperature in",
            "forecast for", "forecast in",
            "climate in", "climate of",
            "weather", "temperature", "forecast",
        ]

        for phrase in sorted(remove_phrases, key=len, reverse=True):
            if q.startswith(phrase):
                q = q[len(phrase):].strip()
                break

        # Remove remaining noise words from start
        words = q.split()
        while words and words[0] in noise_words:
            words.pop(0)
        # Remove from end too
        while words and words[-1] in noise_words:
            words.pop()

        if not words:
            return None

        place = " ".join(words).strip().rstrip(".,!?")
        if place and len(place) > 1:
            return place.title()

        return None

    @property
    def is_ready(self) -> bool:
        return True  # Direct mode always works


# ─── Init helper ─────────────────────────────────────────────────────

def create_weather_agent(ollama_url: str = "http://localhost:11434",
                          model: str = "gemma3:4b") -> WeatherAgent:
    """Create and return a weather agent instance."""
    return WeatherAgent(ollama_url=ollama_url, model=model)
