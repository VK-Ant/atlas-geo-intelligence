"""
Atlas public-transport view: the buses, trams, trains and metro lines mapped
around a place, drawn on the globe with a plain-language summary.

  Engine    city2graph (BSD-3) measures the transit network (route length and
            how the lines connect); networkx underneath. No PyTorch.
  Data      OpenStreetMap public-transport route relations via Overpass (ODbL),
            fetched server-side through the same mirror rotation as Reach.
  Method    Pull the route relations around the point, read each line's shape
            and its stops, group them by mode, and total it up.
  Output    One coloured line per route, the stops, counts per mode, a plain
            sentence, the steps taken, and the limits.

Why not city2graph's load_osm_transport directly: that builds a full GTFS feed
from a single Overpass endpoint, which is heavy and fails when that one server
is busy. For a map view we only need the lines and stops, so we fetch them
robustly ourselves and then hand the lines to city2graph for the network stats.
"""

from typing import List, Optional

# Reuse Reach's robust Overpass caller (mirror rotation + retry) and helpers.
from geo_network import _overpass, _area_km2, ReachError

# OSM route tag -> (plain mode name, colour). Everything people actually ride.
MODE_MAP = {
    "bus": ("bus", "#2f80ed"),
    "trolleybus": ("bus", "#2f80ed"),
    "share_taxi": ("shared taxi", "#56ccf2"),
    "minibus": ("bus", "#2f80ed"),
    "tram": ("tram", "#f2994a"),
    "light_rail": ("light rail", "#f2994a"),
    "train": ("train", "#eb5757"),
    "railway": ("train", "#eb5757"),
    "subway": ("metro", "#9b51e0"),
    "monorail": ("monorail", "#219653"),
    "ferry": ("ferry", "#2d9cdb"),
}
ROUTE_FILTER = "bus|trolleybus|minibus|share_taxi|tram|light_rail|train|subway|monorail|ferry"

LIMITS = [
    "It shows only what volunteers have mapped in OpenStreetMap. In small towns that can be very little, or nothing.",
    "A line on the map is the route's path, not a live timetable. It does not know when the next bus comes.",
    "One real road may carry several routes; their lines are drawn on top of each other.",
]


def _simplify(coords, step_m=25):
    """Thin a lon/lat path so the payload stays small, keeping the shape."""
    if len(coords) <= 2:
        return coords
    out = [coords[0]]
    for p in coords[1:-1]:
        lx, ly = out[-1]
        # rough metres between points; keep a point only if it moved enough
        dx = (p[0] - lx) * 111320 * math_cos(ly)
        dy = (p[1] - ly) * 110540
        if (dx * dx + dy * dy) ** 0.5 >= step_m:
            out.append(p)
    out.append(coords[-1])
    return out


def math_cos(deg):
    import math
    return abs(math.cos(math.radians(deg))) or 0.01


def _line_km(coords):
    """Geodesic length of a lon/lat path in km."""
    from pyproj import Geod
    if len(coords) < 2:
        return 0.0
    g = Geod(ellps="WGS84")
    lons = [c[0] for c in coords]
    lats = [c[1] for c in coords]
    try:
        return g.line_length(lons, lats) / 1000.0
    except Exception:
        return 0.0


def analyze_transit(lat: float, lon: float, radius_m: int = 3000, place: str = "",
                    fetcher=None) -> dict:
    radius_m = max(500, min(int(radius_m), 20000))
    where = place or f"{lat:.3f}, {lon:.3f}"
    steps = [f"Understood the question: what public transport is mapped around {where}."]

    if fetcher is None:
        q = (f'[out:json][timeout:120];'
             f'relation["route"~"{ROUTE_FILTER}"](around:{radius_m},{lat},{lon});'
             f'out geom;')
        elements = _overpass(q, timeout=120)
    else:
        elements = fetcher(lat, lon, radius_m)
    steps.append(f"Fetched the transport routes around {where} from OpenStreetMap ({len(elements):,} relations).")

    routes = []
    stop_set = {}
    mode_count = {}
    all_lines = []   # for the city2graph network stat
    for el in elements:
        if el.get("type") != "relation":
            continue
        tags = el.get("tags") or {}
        raw = (tags.get("route") or tags.get("route_master") or "").lower()
        mode, colour = MODE_MAP.get(raw, (None, None))
        if not mode:
            continue
        osm_colour = tags.get("colour") or tags.get("color")
        if osm_colour and osm_colour.startswith("#") and len(osm_colour) in (4, 7):
            colour = osm_colour
        segments = []
        for m in el.get("members", []):
            if m.get("type") == "way" and m.get("geometry"):
                pts = [[round(p["lon"], 5), round(p["lat"], 5)] for p in m["geometry"] if "lon" in p]
                pts = _simplify(pts)
                if len(pts) >= 2:
                    segments.append(pts)
                    all_lines.append(pts)
            elif m.get("type") == "node" and "lat" in m:
                role = (m.get("role") or "")
                if "stop" in role or "platform" in role or role == "":
                    key = (round(m["lon"], 4), round(m["lat"], 4))
                    stop_set.setdefault(key, None)
        if not segments:
            continue
        name = tags.get("name") or tags.get("ref") or f"{mode.title()} route"
        ref = tags.get("ref") or ""
        km = round(sum(_line_km(s) for s in segments), 1)
        routes.append({"mode": mode, "name": name[:60], "ref": ref[:12],
                       "colour": colour, "km": km, "segments": segments})
        mode_count[mode] = mode_count.get(mode, 0) + 1

    if not routes:
        raise ReachError(f"OpenStreetMap has no public-transport routes mapped around {where}. "
                         "In many towns the buses simply are not mapped yet. Try a bigger city.")

    # Keep the payload sane: the longest routes first, cap the count.
    routes.sort(key=lambda r: r["km"], reverse=True)
    routes = routes[:140]
    stops = [[k[0], k[1]] for k in stop_set]
    total_km = round(sum(r["km"] for r in routes), 1)
    steps.append(f"Grouped them into {len(routes):,} routes and {len(stops):,} stops.")

    # Use city2graph to read the transit network: total line length and how the
    # routes knit together (shared junctions = interchanges, roughly).
    junctions = None
    try:
        import geopandas as gpd, city2graph as c2g
        from shapely.geometry import LineString
        from shapely.ops import unary_union
        lines = [LineString(s) for s in all_lines if len(s) >= 2]
        if lines:
            merged = unary_union(lines)
            parts = list(merged.geoms) if merged.geom_type == "MultiLineString" else [merged]
            parts = [g for g in parts if g.geom_type == "LineString" and g.length > 0]
            gdf = gpd.GeoDataFrame(geometry=parts, crs="EPSG:4326").to_crs(3857)
            gdf["length_m"] = gdf.length
            nodes, edges = c2g.segments_to_graph(gdf[gdf["length_m"] > 0], directed=False, multigraph=True)
            junctions = int(len(nodes))
            steps.append(f"Built the transit network with city2graph: {junctions:,} junctions where lines meet.")
    except Exception as e:
        steps.append(f"(Network stat skipped: {type(e).__name__}.)")

    # Plain-language summary, grouped by mode.
    order = ["metro", "train", "light rail", "tram", "bus", "shared taxi", "monorail", "ferry"]
    parts_txt = []
    for mode in order:
        n = mode_count.get(mode, 0)
        if n:
            parts_txt.append(f"{n} {mode}{'s' if n != 1 and not mode.endswith('rail') else ''} line{'s' if n != 1 else ''}"
                             if mode in ("metro", "train", "monorail", "ferry", "light rail", "tram")
                             else f"{n} {mode} route{'s' if n != 1 else ''}")
    listing = ", ".join(parts_txt[:-1]) + (" and " + parts_txt[-1] if len(parts_txt) > 1 else (parts_txt[0] if parts_txt else ""))
    sentence = (f"Around {where}, OpenStreetMap has {listing}, with about {len(stops):,} stops. "
                f"That is roughly {total_km:,.0f} km of lines in all.")

    return {
        "ok": True, "place": place, "lat": lat, "lon": lon, "radius_m": radius_m,
        "routes": routes, "stops": stops, "mode_count": mode_count,
        "route_total": len(routes), "stop_total": len(stops), "total_km": total_km,
        "junctions": junctions, "sentence": sentence, "steps": steps, "limits": LIMITS,
        "source": "Routes and stops: OpenStreetMap (ODbL). Network measure: city2graph (BSD-3).",
    }


def register(app):
    """Attach GET /api/transit to the FastAPI app."""

    @app.get("/api/transit")
    def api_transit(lat: float, lon: float, radius_m: int = 3000, place: str = ""):
        try:
            return analyze_transit(lat, lon, radius_m, place)
        except ReachError as e:
            return {"ok": False, "message": str(e)}
        except Exception as e:
            return {"ok": False, "message": "Could not load the public transport just now. Try again in a moment.",
                    "detail": str(e)[:200]}
