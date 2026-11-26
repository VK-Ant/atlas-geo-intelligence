"""
Weather Agent Tools — Geocoding + Weather Lookup
100% free, zero API keys, no cloud accounts needed.

Geocoding: Nominatim (OpenStreetMap) via geopy
Weather:   Open-Meteo API (free, open-source)
"""

import httpx
import logging
from pydantic import BaseModel, Field
from typing import Optional

log = logging.getLogger("weather-tools")

# ─── Pydantic Models (Structured Response) ───────────────────────────

class GeoLocation(BaseModel):
    place: str = Field(description="Resolved place name")
    latitude: float = Field(description="Latitude coordinate")
    longitude: float = Field(description="Longitude coordinate")
    country: str = Field(default="", description="Country name")


class WeatherData(BaseModel):
    place: str = Field(description="Location name")
    latitude: float
    longitude: float
    timezone: str = Field(default="")
    temperature_c: float = Field(description="Current temperature in Celsius")
    feels_like_c: Optional[float] = Field(default=None, description="Feels-like temperature")
    humidity_pct: Optional[int] = Field(default=None, description="Relative humidity %")
    wind_speed_kmh: Optional[float] = Field(default=None, description="Wind speed km/h")
    wind_direction: Optional[int] = Field(default=None, description="Wind direction degrees")
    precipitation_mm: Optional[float] = Field(default=None, description="Precipitation mm")
    weather_code: Optional[int] = Field(default=None, description="WMO weather code")
    description: str = Field(default="", description="Human-readable weather description")
    is_day: Optional[bool] = Field(default=None, description="Is it daytime")
    hourly_temps: Optional[list] = Field(default=None, description="Next 24h temperatures")
    hourly_times: Optional[list] = Field(default=None, description="Next 24h time labels")
    daily_max: Optional[list] = Field(default=None, description="7-day max temperatures")
    daily_min: Optional[list] = Field(default=None, description="7-day min temperatures")
    daily_codes: Optional[list] = Field(default=None, description="7-day weather codes")
    daily_days: Optional[list] = Field(default=None, description="7-day day names")
    sunrise: Optional[str] = Field(default=None, description="Sunrise time")
    sunset: Optional[str] = Field(default=None, description="Sunset time")
    uv_index: Optional[float] = Field(default=None, description="UV index")
    suggestion: Optional[str] = Field(default=None, description="What to wear/do")


# ─── WMO Weather Code Descriptions ──────────────────────────────────

WMO_CODES = {
    0: "Clear sky", 1: "Mainly clear", 2: "Partly cloudy", 3: "Overcast",
    45: "Fog", 48: "Depositing rime fog",
    51: "Light drizzle", 53: "Moderate drizzle", 55: "Dense drizzle",
    61: "Slight rain", 63: "Moderate rain", 65: "Heavy rain",
    71: "Slight snowfall", 73: "Moderate snowfall", 75: "Heavy snowfall",
    77: "Snow grains", 80: "Slight rain showers", 81: "Moderate rain showers",
    82: "Violent rain showers", 85: "Slight snow showers", 86: "Heavy snow showers",
    95: "Thunderstorm", 96: "Thunderstorm with slight hail", 99: "Thunderstorm with heavy hail",
}


# ─── Tool: Geocoding (Nominatim/OpenStreetMap) ──────────────────────

def geocode(place_name: str) -> GeoLocation:
    """
    Convert a place name to latitude/longitude coordinates.
    Uses Open-Meteo Geocoding API — completely free, no API key needed.
    """
    try:
        url = "https://geocoding-api.open-meteo.com/v1/search"
        params = {
            "name": place_name,
            "count": 1,
            "language": "en",
            "format": "json",
        }

        with httpx.Client(timeout=10) as client:
            response = client.get(url, params=params)
            response.raise_for_status()
            data = response.json()

        results = data.get("results", [])
        if not results:
            raise ValueError(f"Could not find location: {place_name}")

        loc = results[0]
        country = loc.get("country", "")
        display = f"{loc.get('name', place_name)}, {loc.get('admin1', '')}, {country}".strip(", ")

        result = GeoLocation(
            place=display,
            latitude=round(loc["latitude"], 4),
            longitude=round(loc["longitude"], 4),
            country=country,
        )
        log.info(f"Geocoded: '{place_name}' → {result.latitude}, {result.longitude}")
        return result

    except Exception as e:
        log.error(f"Geocoding error for '{place_name}': {e}")
        raise ValueError(f"Geocoding failed for '{place_name}': {e}")


# ─── Tool: Weather Lookup (Open-Meteo) ──────────────────────────────

def _format_time(iso_time):
    """Extract HH:MM from ISO datetime string."""
    if not iso_time:
        return None
    try:
        if "T" in iso_time:
            return iso_time.split("T")[1][:5]
        return iso_time
    except:
        return None


def _generate_suggestion(temp_c, weather_code, precip_mm, wind_kmh, uv_index):
    """Generate a smart 'what to wear/do' suggestion based on weather."""
    parts = []

    # Temperature-based
    if temp_c >= 40:
        parts.append("Extremely hot — stay indoors, drink plenty of water")
    elif temp_c >= 35:
        parts.append("Very hot — wear light clothes, stay hydrated, use sunscreen")
    elif temp_c >= 28:
        parts.append("Warm — light clothing recommended")
    elif temp_c >= 20:
        parts.append("Pleasant — great weather for outdoor activities")
    elif temp_c >= 10:
        parts.append("Cool — bring a jacket or sweater")
    elif temp_c >= 0:
        parts.append("Cold — wear warm layers and a coat")
    else:
        parts.append("Freezing — bundle up with heavy winter clothing")

    # Rain
    if weather_code in [61, 63, 65, 80, 81, 82] or (precip_mm and precip_mm > 0):
        parts.append("Carry an umbrella")
    elif weather_code in [51, 53, 55]:
        parts.append("Light drizzle expected — a rain jacket would help")

    # Snow
    if weather_code in [71, 73, 75, 77, 85, 86]:
        parts.append("Snowfall expected — wear waterproof boots")

    # Wind
    if wind_kmh and wind_kmh > 40:
        parts.append("Strong winds — be cautious outdoors")
    elif wind_kmh and wind_kmh > 25:
        parts.append("Windy conditions")

    # UV
    if uv_index and uv_index >= 8:
        parts.append("Very high UV — sunscreen and sunglasses essential")
    elif uv_index and uv_index >= 5:
        parts.append("Moderate UV — wear sunscreen")

    # Thunderstorm
    if weather_code >= 95:
        parts.append("Thunderstorm — stay indoors if possible")

    return ". ".join(parts) + "." if parts else "Enjoy your day!"

def get_weather(latitude: float, longitude: float, place_name: str = "") -> WeatherData:
    """
    Get current weather data for given coordinates.
    Uses Open-Meteo API — completely free, no API key needed.
    
    Args:
        latitude: Latitude coordinate
        longitude: Longitude coordinate  
        place_name: Optional place name for the response
    
    Returns:
        WeatherData with temperature, humidity, wind, precipitation, description
    """
    try:
        url = "https://api.open-meteo.com/v1/forecast"
        params = {
            "latitude": latitude,
            "longitude": longitude,
            "current": [
                "temperature_2m",
                "relative_humidity_2m",
                "apparent_temperature",
                "precipitation",
                "weather_code",
                "wind_speed_10m",
                "wind_direction_10m",
                "is_day",
            ],
            "hourly": "temperature_2m",
            "daily": [
                "temperature_2m_max",
                "temperature_2m_min",
                "weather_code",
                "sunrise",
                "sunset",
                "uv_index_max",
            ],
            "forecast_hours": 24,
            "forecast_days": 7,
            "timezone": "auto",
        }
        
        with httpx.Client(timeout=10) as client:
            response = client.get(url, params=params)
            response.raise_for_status()
            data = response.json()
        
        current = data.get("current", {})
        weather_code = current.get("weather_code", 0)

        # Parse hourly forecast (next 24 hours)
        hourly = data.get("hourly", {})
        hourly_temps = hourly.get("temperature_2m", [])[:24]
        hourly_times_raw = hourly.get("time", [])[:24]
        hourly_times = [t.split("T")[1][:5] if "T" in t else t for t in hourly_times_raw]

        # Parse daily forecast (7 days)
        daily = data.get("daily", {})
        daily_max = daily.get("temperature_2m_max", [])
        daily_min = daily.get("temperature_2m_min", [])
        daily_codes = daily.get("weather_code", [])
        daily_dates = daily.get("time", [])

        # Convert dates to day names
        from datetime import datetime
        daily_days = []
        for d in daily_dates:
            try:
                dt = datetime.strptime(d, "%Y-%m-%d")
                daily_days.append(dt.strftime("%a"))
            except:
                daily_days.append(d)

        result = WeatherData(
            place=place_name or f"{latitude}, {longitude}",
            latitude=latitude,
            longitude=longitude,
            timezone=data.get("timezone", ""),
            temperature_c=current.get("temperature_2m", 0),
            feels_like_c=current.get("apparent_temperature"),
            humidity_pct=current.get("relative_humidity_2m"),
            wind_speed_kmh=current.get("wind_speed_10m"),
            wind_direction=current.get("wind_direction_10m"),
            precipitation_mm=current.get("precipitation"),
            weather_code=weather_code,
            description=WMO_CODES.get(weather_code, "Unknown"),
            is_day=current.get("is_day") == 1,
            hourly_temps=hourly_temps,
            hourly_times=hourly_times,
            daily_max=daily_max,
            daily_min=daily_min,
            daily_codes=daily_codes,
            daily_days=daily_days,
            sunrise=_format_time(daily.get("sunrise", [None])[0]),
            sunset=_format_time(daily.get("sunset", [None])[0]),
            uv_index=daily.get("uv_index_max", [None])[0],
            suggestion=_generate_suggestion(
                current.get("temperature_2m", 0),
                weather_code,
                current.get("precipitation", 0),
                current.get("wind_speed_10m", 0),
                daily.get("uv_index_max", [0])[0],
            ),
        )
        
        log.info(f"Weather: {result.place} → {result.temperature_c}°C, {result.description}")
        return result
        
    except Exception as e:
        log.error(f"Weather API error: {e}")
        raise ValueError(f"Weather lookup failed: {e}")


# ─── Combined: Place Name → Full Weather ─────────────────────────────

def get_weather_for_place(place_name: str) -> WeatherData:
    """
    Get weather for a place by name. Geocodes first, then fetches weather.
    
    Args:
        place_name: City, address, or landmark (e.g. "Madurai", "Tokyo, Japan")
    
    Returns:
        Complete WeatherData with location + weather information
    """
    geo = geocode(place_name)
    weather = get_weather(geo.latitude, geo.longitude, geo.place)
    return weather


def format_weather_voice(weather: WeatherData) -> str:
    """Format weather data as natural speech for TTS."""
    parts = []
    short_place = weather.place.split(",")[0].strip()
    parts.append(f"The current weather in {short_place}")
    parts.append(f"is {weather.temperature_c} degrees Celsius")
    if weather.feels_like_c is not None and abs(weather.feels_like_c - weather.temperature_c) > 2:
        parts.append(f"but it feels like {weather.feels_like_c} degrees")
    if weather.description:
        parts.append(f"with {weather.description.lower()}")
    if weather.humidity_pct is not None:
        parts.append(f"Humidity is {weather.humidity_pct} percent")
    if weather.wind_speed_kmh is not None and weather.wind_speed_kmh > 0:
        parts.append(f"and wind speed is {weather.wind_speed_kmh} kilometers per hour")
    if weather.precipitation_mm is not None and weather.precipitation_mm > 0:
        parts.append(f"There is {weather.precipitation_mm} millimeters of precipitation")
    if weather.uv_index is not None:
        parts.append(f"The UV index is {weather.uv_index}")
    if weather.sunrise and weather.sunset:
        parts.append(f"Sunrise is at {weather.sunrise} and sunset at {weather.sunset}")
    if weather.suggestion:
        parts.append(weather.suggestion)
    return ". ".join(parts) + "."
