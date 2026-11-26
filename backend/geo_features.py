"""
Atlas features on the map: draw a kind of thing (trees, water, drains, pipelines,
roads, green space) around a place, as points, shapes, or a node-edge graph.

  Engine    city2graph (BSD-3) turns the linear features (roads, rivers, drains,
            pipelines) into a node-and-edge graph; networkx underneath.
  Data      OpenStreetMap via Overpass (ODbL), fetched through the same mirror
            rotation as Reach.
  Method    Pull the matching OSM features around the point, sort them into
            points, areas and lines, and build a graph from the lines.
  Output    Points (lon/lat), area rings, a node-edge graph for the lines, a
            plain sentence, the steps, and the limits.

Honest coverage note: trees, water, parks and roads are usually well mapped.
Water-supply pipelines and storm drains are rarely mapped in OpenStreetMap,
especially in Indian towns, so those often come back nearly empty. That is the
data, not the code; the result says so plainly.
"""

from typing import List, Optional
from geo_network import _overpass, _area_km2, ReachError

# type -> OSM selectors (point / area / line) + a colour and a plain name.
FEATURES = {
    "trees": {
        "points": ['node["natural"="tree"]'],
        "areas": ['way["natural"="wood"]', 'way["landuse"="forest"]', 'way["natural"="scrub"]'],
        "lines": [],
        "colour": "#2e9d3a", "label": "trees",
        "note": "Single trees are only mapped here and there, so this is a sample, not every tree.",
    },
    "water": {
        "points": [],
        "areas": ['way["natural"="water"]', 'relation["natural"="water"]', 'way["landuse"="reservoir"]'],
        "lines": ['way["waterway"~"^(river|stream|canal|tidal_channel)$"]'],
        "colour": "#2d9cdb", "label": "water",
        "note": "Lakes and tanks are the shapes; rivers and canals are the blue lines.",
    },
    "drains": {
        "points": [], "areas": [],
        "lines": ['way["waterway"~"^(drain|ditch)$"]'],
        "colour": "#b07a2d", "label": "drains and ditches",
        "note": "Storm drains are rarely mapped in OpenStreetMap, so expect little or nothing in most towns.",
    },
    "pipelines": {
        "points": [], "areas": [],
        "lines": ['way["man_made"="pipeline"]'],
        "colour": "#9b51e0", "label": "pipelines",
        "note": "Water and utility pipelines are almost never in OpenStreetMap, so this is usually empty. Bring your own data for full coverage.",
    },
    "roads": {
        "points": [], "areas": [],
        "lines": ['way["highway"]'],
        "colour": "#9ab07a", "label": "roads",
        "note": "This is the same street graph Reach uses.",
    },
    "parks": {
        "points": [],
        "areas": ['way["leisure"="park"]', 'way["landuse"="grass"]', 'way["leisure"="garden"]', 'way["landuse"="recreation_ground"]'],
        "lines": [],
        "colour": "#6abf40", "label": "green space",
        "note": "Parks, gardens and grass as mapped in OpenStreetMap.",
    },
}

# Words people use -> canonical type.
ALIASES = {
    "tree": "trees", "trees": "trees", "forest": "trees", "greenery": "trees", "woods": "trees",
    "water": "water", "lake": "water", "lakes": "water", "river": "water", "rivers": "water",
    "tank": "water", "tanks": "water", "canal": "water", "reservoir": "water",
    "drain": "drains", "drains": "drains", "drainage": "drains", "ditch": "drains", "sewer": "drains",
    "pipeline": "pipelines", "pipelines": "pipelines", "pipe": "pipelines", "pipes": "pipelines",
    "road": "roads", "roads": "roads", "street": "roads", "streets": "roads",
    "park": "parks", "parks": "parks", "garden": "parks", "gardens": "parks", "green space": "parks", "green": "parks",
}

LIMITS = [
    "It shows only what volunteers have mapped in OpenStreetMap, so coverage varies a lot by place and by feature.",
    "A single Overpass query is capped; in a dense city the biggest areas are drawn first.",
]


def canonical_type(word: str) -> Optional[str]:
    w = (word or "").strip().lower()
    return ALIASES.get(w) or (w if w in FEATURES else None)


def _simplify(coords, step_m=20):
    import math
    if len(coords) <= 2:
        return coords
    out = [coords[0]]
    for p in coords[1:-1]:
        lx, ly = out[-1]
        dx = (p[0] - lx) * 111320 * max(abs(math.cos(math.radians(ly))), 0.01)
        dy = (p[1] - ly) * 110540
        if (dx * dx + dy * dy) ** 0.5 >= step_m:
            out.append(p)
    out.append(coords[-1])
    return out


def analyze_features(ftype: str, lat: float, lon: float, radius_m: int = 3000,
                     place: str = "", fetcher=None) -> dict:
    spec = FEATURES.get(ftype)
    if not spec:
        raise ReachError(f"I do not know the feature '{ftype}'. Try trees, water, drains, pipelines, roads or parks.")
    radius_m = max(300, min(int(radius_m), 15000))
    where = place or f"{lat:.3f}, {lon:.3f}"
    steps = [f"Understood the question: show {spec['label']} around {where}."]

    selectors = []
    for s in spec.get("points", []) + spec.get("areas", []) + spec.get("lines", []):
        selectors.append(f'{s}(around:{radius_m},{lat},{lon});')
    if fetcher is None:
        q = f'[out:json][timeout:120];({"".join(selectors)});out geom;'
        elements = _overpass(q, timeout=120)
    else:
        elements = fetcher(ftype, lat, lon, radius_m)
    steps.append(f"Fetched {spec['label']} around {where} from OpenStreetMap ({len(elements):,} elements).")

    points, polys, lines = [], [], []
    for el in elements:
        et = el.get("type")
        tags = el.get("tags") or {}
        if et == "node" and "lat" in el:
            points.append([round(el["lon"], 5), round(el["lat"], 5)])
        elif et in ("way", "relation") and el.get("geometry"):
            pts = [[round(p["lon"], 5), round(p["lat"], 5)] for p in el["geometry"] if "lon" in p]
            if len(pts) < 2:
                continue
            closed = len(pts) >= 4 and pts[0] == pts[-1]
            is_area_tag = any(k in tags for k in ("natural", "landuse", "leisure")) and "highway" not in tags and "waterway" not in tags
            if closed and is_area_tag:
                polys.append(_simplify(pts, 15))
            else:
                lines.append(_simplify(pts))
        elif et == "way" and el.get("nodes") and not el.get("geometry"):
            continue

    # Build the node-edge graph from the line features (city2graph).
    graph = {"nodes": [], "edges": []}
    total_line_km = 0.0
    junctions = None
    if lines:
        try:
            import geopandas as gpd, city2graph as c2g
            from shapely.geometry import LineString
            from shapely.ops import unary_union
            from pyproj import Geod
            geod = Geod(ellps="WGS84")
            shp = [LineString(l) for l in lines if len(l) >= 2]
            merged = unary_union(shp)
            parts = list(merged.geoms) if merged.geom_type == "MultiLineString" else [merged]
            parts = [g for g in parts if g.geom_type == "LineString" and g.length > 0]
            gdf = gpd.GeoDataFrame(geometry=parts, crs="EPSG:4326")
            seg = gdf.to_crs(3857)
            seg["length_m"] = seg.length
            seg = seg[seg["length_m"] > 0].copy()
            nodes, edges = c2g.segments_to_graph(seg, directed=False, multigraph=True)
            junctions = int(len(nodes))
            # node coordinates (back to lon/lat)
            npts = nodes.to_crs("EPSG:4326")
            graph["nodes"] = [[round(g.x, 5), round(g.y, 5)] for g in npts.geometry][:6000]
            # edges as [[lon,lat],[lon,lat]] endpoints
            epts = edges.to_crs("EPSG:4326")
            for g in epts.geometry[:8000]:
                if g is None or g.is_empty:
                    continue
                cs = list(g.coords)
                graph["edges"].append([[round(cs[0][0], 5), round(cs[0][1], 5)],
                                       [round(cs[-1][0], 5), round(cs[-1][1], 5)]])
                total_line_km += abs(geod.geometry_length(g)) / 1000.0
            steps.append(f"Built the node-edge graph with city2graph: {junctions:,} junctions, {len(graph['edges']):,} edges.")
        except Exception as e:
            # Fall back to raw lines if the graph build fails.
            graph["edges"] = [[l[0], l[-1]] for l in lines][:8000]
            steps.append(f"(Graph build skipped: {type(e).__name__}; showing raw lines.)")

    # Cap points for payload.
    if len(points) > 4000:
        points = points[:4000]
    polys.sort(key=len, reverse=True)
    polys = polys[:400]

    counts = {"points": len(points), "areas": len(polys), "lines": len(lines),
              "nodes": len(graph["nodes"]), "edges": len(graph["edges"])}
    total = counts["points"] + counts["areas"] + counts["lines"]

    if total == 0:
        return {
            "ok": True, "empty": True, "type": ftype, "label": spec["label"], "colour": spec["colour"],
            "place": place, "lat": lat, "lon": lon, "radius_m": radius_m,
            "counts": counts, "points": [], "polys": [], "graph": graph,
            "sentence": f"OpenStreetMap has no {spec['label']} mapped around {where}. {spec['note']}",
            "steps": steps, "limits": LIMITS,
            "source": "OpenStreetMap (ODbL). Graph: city2graph (BSD-3).",
        }

    bits = []
    if counts["points"]:
        bits.append(f"{counts['points']:,} point{'s' if counts['points'] != 1 else ''}")
    if counts["areas"]:
        bits.append(f"{counts['areas']:,} area{'s' if counts['areas'] != 1 else ''}")
    if counts["edges"]:
        bits.append(f"{counts['edges']:,} segment{'s' if counts['edges'] != 1 else ''}"
                    + (f" over {junctions:,} junctions" if junctions else ""))
    listing = ", ".join(bits)
    km_txt = f" About {total_line_km:,.0f} km of lines." if total_line_km >= 0.1 else ""
    sentence = f"Around {where}, OpenStreetMap has {spec['label']}: {listing}.{km_txt} {spec['note']}"

    return {
        "ok": True, "empty": False, "type": ftype, "label": spec["label"], "colour": spec["colour"],
        "place": place, "lat": lat, "lon": lon, "radius_m": radius_m,
        "counts": counts, "points": points, "polys": polys, "graph": graph,
        "junctions": junctions, "total_km": round(total_line_km, 1),
        "sentence": sentence, "steps": steps, "limits": LIMITS,
        "source": "OpenStreetMap (ODbL). Graph: city2graph (BSD-3).",
    }


def register(app):
    @app.get("/api/features")
    def api_features(type: str, lat: float, lon: float, radius_m: int = 3000, place: str = ""):
        try:
            ft = canonical_type(type)
            if not ft:
                return {"ok": False, "message": f"I can map trees, water, drains, pipelines, roads or parks, not '{type}'."}
            return analyze_features(ft, lat, lon, radius_m, place)
        except ReachError as e:
            return {"ok": False, "message": str(e)}
        except Exception as e:
            return {"ok": False, "message": "Could not load those features just now. Try again in a moment.",
                    "detail": str(e)[:200]}
