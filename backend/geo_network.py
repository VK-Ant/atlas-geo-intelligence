"""
Atlas reach analysis: "how far can you get from here?"

Isochrones (the area you can reach within N minutes on foot or by road) and a
plain read of how connected the local streets are. This is real network GIS:
Atlas builds a graph of the streets and measures travel across it.

  Engine    city2graph (BSD-3) builds the street graph and the isochrone;
            networkx underneath. No PyTorch, so the install stays light.
  Data      OpenStreetMap roads via Overpass (ODbL), fetched server-side.
  Method    Fetch the roads around the point, give each segment a travel time
            from its length and a walking/driving speed, build the graph, and
            flood out from the centre to the time budget.
  Output    One reachable-area polygon per time budget, the area in km2, a few
            network stats, a plain sentence, the steps, and the limits.
"""

import math
from typing import Callable, List, Optional

OVERPASS = "https://overpass-api.de/api/interpreter"

SPEED_KMH = {"walk": 4.8, "drive": 28.0}        # typical urban speeds
WALK_OK = {"footway", "path", "pedestrian", "living_street", "residential", "service",
           "unclassified", "tertiary", "tertiary_link", "secondary", "secondary_link",
           "primary", "primary_link", "track", "steps", "cycleway", "road"}
DRIVE_OK = {"motorway", "motorway_link", "trunk", "trunk_link", "primary", "primary_link",
            "secondary", "secondary_link", "tertiary", "tertiary_link", "unclassified",
            "residential", "living_street", "service", "road"}

LIMITS = [
    "It uses the roads mapped in OpenStreetMap, so a missing lane or a new road can change the result.",
    "Travel time is a flat speed. It does not know traffic, slopes, signals or one-way rules.",
    "The reachable shape is drawn around the streets you can reach, so open ground with no roads is left out.",
]


class ReachError(Exception):
    """A problem worth showing the user in plain words."""


# The main Overpass server is often overloaded (502/504/429). Try mirrors in
# turn, with a short retry, before giving up.
OVERPASS_ENDPOINTS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
    "https://overpass.osm.ch/api/interpreter",
]
_BUSY_CODES = (429, 502, 503, 504)


def _overpass(query, timeout=90):
    """Run an Overpass query, rotating mirrors and retrying on a busy server."""
    import time
    import requests

    last = "no response"
    for url in OVERPASS_ENDPOINTS:
        for attempt in range(2):
            try:
                r = requests.post(url, data={"data": query},
                                  headers={"User-Agent": "Atlas-Geo-Intelligence-Demo"}, timeout=timeout)
                if r.status_code in _BUSY_CODES:
                    last = f"{r.status_code} from {url.split('//')[1].split('/')[0]}"
                    time.sleep(1.2 * (attempt + 1))
                    continue
                r.raise_for_status()
                return r.json().get("elements", [])
            except requests.exceptions.RequestException as e:
                last = f"{type(e).__name__} from {url.split('//')[1].split('/')[0]}"
                time.sleep(0.8)
                continue
    raise ReachError("OpenStreetMap's Overpass service is busy right now; I tried "
                     f"{len(OVERPASS_ENDPOINTS)} mirrors. Please try again in a minute. (last: {last})")


def _fetch_roads(lat, lon, radius_m, mode, fetcher=None):
    """Return a GeoDataFrame of road LineStrings (EPSG:4326) around the point."""
    import geopandas as gpd
    from shapely.geometry import LineString

    ok = WALK_OK if mode == "walk" else DRIVE_OK
    if fetcher is None:
        q = f'[out:json][timeout:90];way["highway"](around:{int(radius_m)},{lat},{lon});out geom;'
        elements = _overpass(q)
    else:
        elements = fetcher(lat, lon, radius_m, mode)

    lines = []
    for el in elements:
        if (el.get("tags") or {}).get("highway") not in ok:
            continue
        g = el.get("geometry")
        if not g or len(g) < 2:
            continue
        lines.append(LineString([(p["lon"], p["lat"]) for p in g]))
    return gpd.GeoDataFrame(geometry=lines, crs="EPSG:4326")


def _node_network(roads):
    """Split every road where another road crosses it, so intersections become
    shared junctions. unary_union nodes the lines; without this a long road that
    passes several crossings would have only its two ends as graph nodes."""
    import geopandas as gpd
    from shapely.ops import unary_union
    merged = unary_union(list(roads.geometry))
    parts = list(merged.geoms) if merged.geom_type == "MultiLineString" else [merged]
    parts = [g for g in parts if g.geom_type == "LineString" and g.length > 0]
    return gpd.GeoDataFrame(geometry=parts, crs=roads.crs)


def _area_km2(poly):
    """Geodesic area of a lon/lat polygon in km2."""
    from pyproj import Geod
    try:
        a, _ = Geod(ellps="WGS84").geometry_area_perimeter(poly)
        return abs(a) / 1e6
    except Exception:
        return 0.0


def _outer_ring(poly):
    geom = poly
    if geom.geom_type == "MultiPolygon":
        geom = max(geom.geoms, key=lambda p: p.area)
    return [[round(x, 6), round(y, 6)] for x, y in geom.exterior.coords]


def analyze_reach(lat: float, lon: float, minutes: Optional[List[int]] = None, mode: str = "walk",
                  place: str = "", fetcher: Callable = None) -> dict:
    try:
        import geopandas as gpd
        from shapely.geometry import Point
        import city2graph as c2g
    except ImportError:
        raise
    except Exception as e:   # non-ImportError load failure (common on Windows GDAL/pyproj)
        raise ReachError("The reach libraries did not load. Reinstall with: "
                         f"pip install city2graph geopandas. ({type(e).__name__}: {str(e)[:120]})") from e

    mode = "drive" if str(mode).lower().startswith("d") else "walk"
    minutes = sorted({int(m) for m in (minutes or [5, 10, 15]) if 1 <= int(m) <= 60}) or [5, 10, 15]
    speed = SPEED_KMH[mode]
    where = place or f"{lat:.3f}, {lon:.3f}"
    verb = "on foot" if mode == "walk" else "by road"
    steps = [f"Understood the question: how far you can get {verb} from {where} in {', '.join(str(m) for m in minutes)} minutes."]

    # Fetch a radius a little larger than the furthest budget can reach.
    fetch_km = min((speed / 60.0) * max(minutes) * 1.4, 25.0)
    try:
        roads = _fetch_roads(lat, lon, fetch_km * 1000, mode, fetcher=fetcher)
    except ReachError:
        raise
    except Exception as e:
        raise ReachError(f"Could not fetch the streets from OpenStreetMap, it may be busy. ({type(e).__name__}: {str(e)[:120]})") from e
    if len(roads) == 0:
        raise ReachError("No roads are mapped around this place in OpenStreetMap, so I cannot work out the reach.")
    steps.append(f"Fetched the streets around {where} from OpenStreetMap ({len(roads):,} road segments).")

    try:
        roads = _node_network(roads)   # split at every crossing so junctions are real
        seg = roads.to_crs(3857)
        seg["length_m"] = seg.length
        seg = seg[seg["length_m"] > 0].copy()
        seg["travel_time"] = seg["length_m"] / (speed * 1000.0 / 3600.0)   # seconds
        total_km = float(seg["length_m"].sum()) / 1000.0
        # multigraph=True keeps parallel roads (two ways between the same two junctions),
        # which real OpenStreetMap data has; create_isochrone handles a multigraph.
        nodes, edges = c2g.segments_to_graph(seg, directed=False, multigraph=True)
    except Exception as e:
        raise ReachError(f"Could not build the street graph here. ({type(e).__name__}: {str(e)[:140]})") from e
    steps.append(f"Built the street graph with city2graph: {len(nodes):,} junctions and {len(edges):,} connections.")

    center = gpd.GeoSeries([Point(lon, lat)], crs="EPSG:4326").to_crs(3857)
    bands = []
    iso_err = None
    for m in minutes:
        try:
            iso = c2g.create_isochrone(nodes=nodes, edges=edges, center_point=center,
                                       threshold=m * 60, edge_attr="travel_time")
        except Exception as e:
            iso_err = f"{type(e).__name__}: {str(e)[:140]}"
            continue
        if iso is None or len(iso) == 0 or iso.geometry.iloc[0] is None or iso.geometry.iloc[0].is_empty:
            continue
        poly = iso.to_crs("EPSG:4326").geometry.iloc[0]
        bands.append({"minutes": m, "area_km2": round(_area_km2(poly), 3), "ring": _outer_ring(poly)})
    if not bands:
        msg = "The streets here do not connect out from the centre, so I could not measure the reach."
        if iso_err:
            msg += f" ({iso_err})"
        raise ReachError(msg)

    biggest = bands[-1]
    steps.append(f"Flooded out from the centre over the graph to each time budget (city2graph isochrones).")

    # A plain connectivity read from junction density within the largest band.
    dens = len(nodes) / biggest["area_km2"] if biggest["area_km2"] > 0.05 else 0
    if dens >= 120:
        connect = "very well connected, a dense street grid"
    elif dens >= 50:
        connect = "well connected"
    elif dens >= 20:
        connect = "moderately connected"
    else:
        connect = "sparsely connected, with few through-streets"

    sentence = (f"{verb.capitalize()} from {place or 'this point'}, in {biggest['minutes']} minutes you can reach "
                f"about {biggest['area_km2']:.1f} km2. The streets here are {connect}.")
    steps.append("Result: " + sentence)

    return {
        "ok": True, "place": place, "lat": lat, "lon": lon, "mode": mode,
        "bands": bands, "total_road_km": round(total_km, 1), "junctions": int(len(nodes)),
        "connectivity": connect, "sentence": sentence, "steps": steps, "limits": LIMITS,
        "source": "Streets: OpenStreetMap (ODbL). Network and isochrone: city2graph (BSD-3).",
    }


def register(app):
    """Attach GET /api/reach to the FastAPI app."""

    @app.get("/api/reach")
    def api_reach(lat: float, lon: float, minutes: str = "5,10,15", mode: str = "walk", place: str = ""):
        try:
            mins = [int(x) for x in str(minutes).split(",") if x.strip().isdigit()]
            return analyze_reach(lat, lon, mins, mode, place)
        except ReachError as e:
            return {"ok": False, "message": str(e)}
        except ImportError:
            return {"ok": False, "message": "Reach analysis needs city2graph. Run: pip install city2graph geopandas"}
        except Exception as e:
            return {"ok": False, "message": "Could not work out the reach just now. Try again in a moment.",
                    "detail": str(e)[:200]}
