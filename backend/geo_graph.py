"""
Atlas street-graph analysis: the real city2graph work, on one page.

  importance  Build the street graph (city2graph) and measure each road's
              betweenness centrality with networkx: how many of the shortest
              routes across town run along it. The backbone roads light up.
  blocks      The roads cut the city into blocks; polygonise the street network
              to get those blocks and their sizes.

Both start from the same graph Reach uses, so Reach, Transport, Importance and
Blocks are four readings of one city2graph street network, not four tools.

  Data   OpenStreetMap roads via Overpass (ODbL), through Reach's mirror rotation.
  Engine city2graph (BSD-3) builds the graph; networkx computes the centrality.
"""

from typing import Optional
from geo_network import _fetch_roads, _node_network, _area_km2, ReachError

LIMITS_IMPORTANCE = [
    "Importance is betweenness centrality on the mapped streets: how many shortest routes pass along each road.",
    "It uses the roads in OpenStreetMap, so a missing road changes the picture. It knows nothing about traffic or signals.",
    "On a big area the centrality is estimated from a sample of start points, for speed.",
]
LIMITS_BLOCKS = [
    "A block is an area fully enclosed by roads. It depends on the roads mapped in OpenStreetMap.",
    "Open land with no roads around it, and the outer edge of the area, are not closed blocks and are left out.",
]


def _simplify(coords, step_m=18):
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


def analyze_importance(lat, lon, radius_m=2500, place="", fetcher=None):
    import geopandas as gpd, city2graph as c2g, networkx as nx
    radius_m = max(400, min(int(radius_m), 6000))
    where = place or f"{lat:.3f}, {lon:.3f}"
    steps = [f"Understood the question: which roads matter most around {where}."]

    roads = _fetch_roads(lat, lon, radius_m, "drive", fetcher=fetcher)
    if len(roads) == 0:
        raise ReachError(f"No roads are mapped around {where} in OpenStreetMap, so there is nothing to rank.")
    roads = _node_network(roads)
    seg = roads.to_crs(3857)
    seg["length_m"] = seg.length
    seg = seg[seg["length_m"] > 0].copy()
    steps.append(f"Fetched and split the streets around {where} ({len(seg):,} segments).")

    nodes, edges = c2g.segments_to_graph(seg, directed=False, multigraph=True)
    G = nx.Graph(c2g.gdf_to_nx(nodes, edges))
    steps.append(f"Built the street graph with city2graph: {len(nodes):,} junctions, {len(edges):,} roads.")

    # Edge betweenness centrality (sampled on big graphs for speed).
    k = min(G.number_of_nodes(), 350)
    try:
        eb = nx.edge_betweenness_centrality(G, k=k, seed=42) if G.number_of_nodes() > 60 else nx.edge_betweenness_centrality(G)
    except Exception:
        eb = nx.edge_betweenness_centrality(G)
    steps.append("Measured each road's betweenness centrality with networkx (how many cross-town routes use it).")

    emap = {}
    for (u, v), val in eb.items():
        emap[(u, v)] = val
        emap[(v, u)] = val
    mx = max(eb.values()) if eb else 1.0
    mx = mx or 1.0

    edges_ll = edges.to_crs("EPSG:4326")
    out = []
    for idx, row in edges_ll.iterrows():
        u, v = idx[0], idx[1]
        c = emap.get((u, v), 0.0) / mx
        g = row.geometry
        if g is None or g.is_empty:
            continue
        coords = [[round(x, 5), round(y, 5)] for x, y in g.coords]
        out.append({"c": round(c, 3), "coords": _simplify(coords)})
    # Draw the important ones last (on top): sort ascending, cap.
    out.sort(key=lambda e: e["c"])
    if len(out) > 5000:
        out = out[-5000:]
    total_km = float(seg["length_m"].sum()) / 1000.0

    sentence = (f"Around {where}, Atlas ranked {len(edges):,} roads by how many cross-town routes pass along them. "
                f"The bright roads are the backbone: most journeys funnel onto them. The dim ones are quiet side streets.")
    return {
        "ok": True, "mode": "importance", "place": place, "lat": lat, "lon": lon, "radius_m": radius_m,
        "edges": out, "junctions": int(len(nodes)), "road_count": int(len(edges)),
        "total_km": round(total_km, 1), "sentence": sentence, "steps": steps,
        "limits": LIMITS_IMPORTANCE, "source": "Streets: OpenStreetMap (ODbL). Graph: city2graph (BSD-3). Centrality: networkx.",
    }


def analyze_blocks(lat, lon, radius_m=2500, place="", fetcher=None):
    from shapely.ops import unary_union, polygonize
    from shapely.geometry import Point
    from pyproj import Geod
    radius_m = max(400, min(int(radius_m), 6000))
    where = place or f"{lat:.3f}, {lon:.3f}"
    steps = [f"Understood the question: show the city blocks around {where}."]

    roads = _fetch_roads(lat, lon, radius_m, "drive", fetcher=fetcher)
    if len(roads) == 0:
        raise ReachError(f"No roads are mapped around {where}, so there are no blocks to draw.")
    steps.append(f"Fetched the streets around {where} ({len(roads):,} road segments).")

    merged = unary_union(list(roads.geometry))
    blocks = [p for p in polygonize(merged) if p.is_valid and not p.is_empty]
    if not blocks:
        raise ReachError("The streets here do not close into blocks, so there is nothing to draw.")

    geod = Geod(ellps="WGS84")
    feats, areas = [], []
    for b in blocks:
        a = abs(geod.geometry_area_perimeter(b)[0])  # m2
        if a < 300:   # drop slivers
            continue
        areas.append(a)
        ring = [[round(x, 5), round(y, 5)] for x, y in b.exterior.coords]
        feats.append({"ring": _simplify(ring, 12), "ha": round(a / 10000.0, 2)})
    if not feats:
        raise ReachError("Only tiny sliver blocks were found here; try a wider area.")
    feats.sort(key=lambda f: f["ha"], reverse=True)
    feats = feats[:1200]
    areas.sort()
    median_ha = areas[len(areas) // 2] / 10000.0
    steps.append(f"Polygonised the street network into {len(feats):,} blocks.")

    sentence = (f"The roads around {where} enclose {len(feats):,} blocks. "
                f"A typical block is about {median_ha:.1f} hectares. "
                f"Smaller blocks mean a tighter, more walkable street grid.")
    return {
        "ok": True, "mode": "blocks", "place": place, "lat": lat, "lon": lon, "radius_m": radius_m,
        "blocks": feats, "block_count": len(feats), "median_ha": round(median_ha, 2),
        "sentence": sentence, "steps": steps, "limits": LIMITS_BLOCKS,
        "source": "Streets: OpenStreetMap (ODbL). Blocks from the street graph (city2graph / Shapely).",
    }


def register(app):
    @app.get("/api/importance")
    def api_importance(lat: float, lon: float, radius_m: int = 2500, place: str = ""):
        try:
            return analyze_importance(lat, lon, radius_m, place)
        except ReachError as e:
            return {"ok": False, "message": str(e)}
        except Exception as e:
            return {"ok": False, "message": "Could not rank the roads just now. Try again in a moment.", "detail": str(e)[:200]}

    @app.get("/api/blocks")
    def api_blocks(lat: float, lon: float, radius_m: int = 2500, place: str = ""):
        try:
            return analyze_blocks(lat, lon, radius_m, place)
        except ReachError as e:
            return {"ok": False, "message": str(e)}
        except Exception as e:
            return {"ok": False, "message": "Could not work out the blocks just now. Try again in a moment.", "detail": str(e)[:200]}
