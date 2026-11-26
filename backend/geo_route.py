"""
Atlas route: the driving line between two places (e.g. Madurai to Chennai).

  Data    OpenStreetMap roads, routed by the public OSRM demo server (BSD-2).
  Method  Ask OSRM for the driving route between the two points and return its
          shape, distance and time. Features (trees, water, drains) are then
          scanned at any point along it with /api/features.
  Output  The route polyline (lon/lat), distance in km, time in minutes, a plain
          sentence, and the limits.
"""

OSRM = "https://router.project-osrm.org"

LIMITS = [
    "The route is from the public OSRM demo server on OpenStreetMap roads; it is for display, not live navigation.",
    "No live traffic, tolls or road closures. Times are a rough free-flow estimate.",
]


class RouteError(Exception):
    pass


def _simplify(coords, keep_every=1):
    if len(coords) <= 400:
        return coords
    step = max(1, len(coords) // 400)
    out = coords[::step]
    if out[-1] != coords[-1]:
        out.append(coords[-1])
    return out


def route(from_lat, from_lon, to_lat, to_lon, mode="driving", from_name="", to_name=""):
    import requests
    mode = mode if mode in ("driving", "walking", "cycling") else "driving"
    url = f"{OSRM}/route/v1/{mode}/{from_lon},{from_lat};{to_lon},{to_lat}"
    try:
        r = requests.get(url, params={"overview": "full", "geometries": "geojson"},
                         headers={"User-Agent": "Atlas-Geo-Intelligence-Demo"}, timeout=40)
        r.raise_for_status()
        data = r.json()
    except Exception as e:
        raise RouteError(f"Could not reach the routing server ({type(e).__name__}). Try again in a moment.") from e
    if data.get("code") != "Ok" or not data.get("routes"):
        raise RouteError("No road route was found between those two places.")
    rt = data["routes"][0]
    coords = [[round(c[0], 5), round(c[1], 5)] for c in rt["geometry"]["coordinates"]]
    coords = _simplify(coords)
    km = rt["distance"] / 1000.0
    mins = rt["duration"] / 60.0
    a = from_name or f"{from_lat:.3f}, {from_lon:.3f}"
    b = to_name or f"{to_lat:.3f}, {to_lon:.3f}"
    hrs = int(mins // 60)
    time_txt = (f"{hrs} h {int(mins % 60)} min" if hrs else f"{int(mins)} min")
    sentence = f"{a} to {b} by road is about {km:,.0f} km and roughly {time_txt} of driving."
    return {
        "ok": True, "from": a, "to": b, "mode": mode,
        "distance_km": round(km, 1), "duration_min": round(mins),
        "line": coords, "sentence": sentence,
        "steps": [f"Asked OSRM for the {mode} route from {a} to {b}.",
                  f"Route found: {km:,.0f} km, about {time_txt}."],
        "limits": LIMITS, "source": "Route: OSRM demo server on OpenStreetMap (ODbL).",
    }


def register(app):
    @app.get("/api/route")
    def api_route(from_lat: float, from_lon: float, to_lat: float, to_lon: float,
                  mode: str = "driving", from_name: str = "", to_name: str = ""):
        try:
            return route(from_lat, from_lon, to_lat, to_lon, mode, from_name, to_name)
        except RouteError as e:
            return {"ok": False, "message": str(e)}
        except Exception as e:
            return {"ok": False, "message": "Could not work out the route just now.", "detail": str(e)[:200]}
