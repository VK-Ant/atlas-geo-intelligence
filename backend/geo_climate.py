"""
Atlas Climate Intelligence — a climate-action priority map for any area.

Type a place at any level and Atlas covers the whole of it:
  - a state      -> coarse cells across every district
  - a district   -> cells across the whole district
  - a city / town-> cells across the built-up area
  - a locality   -> fine cells on that neighbourhood

For every cell Atlas works out five drivers and blends them into one
Climate Action Priority Score (0-100), so you can see which parts need
cooling, greening or protection first.

  Drivers (each normalised 0-100 across the area)
    Heat exposure        how hot the surface runs (Landsat land-surface
                         temperature; a proxy from built-up minus greenery if the
                         satellite read is unavailable)
    Impervious surface   share of sealed, paved ground (ESA WorldCover built-up)
    Vegetation deficit   how little greenery there is (ESA WorldCover trees/grass)
    Population exposure   how many people are there (estimate from built-up density)
    Social vulnerability  a simple proxy from density and vegetation deficit

  Priority = weighted mix of the five. 0-40 very low ... 71-100 very high.

  Data     ESA WorldCover 10 m (CC BY 4.0) for land; Landsat C2 L2 surface
           temperature where reachable; Nominatim for the area's real extent.
           All free, no key.

Honesty: WorldCover land metrics are measured. Heat uses the real satellite
read when the fetch succeeds and a clearly-flagged estimate when it does not.
Population is an estimate. The response marks each driver 'measured' or 'estimated'.
"""

import math
from typing import Optional

import numpy as np

# Reuse the land tool's ESA WorldCover readers (they already downsample large areas).
from geo_land import _read_bbox, LandError

# WorldCover class codes
C_TREE, C_SHRUB, C_GRASS, C_CROP, C_BUILT, C_BARE, C_WATER, C_WET = 10, 20, 30, 40, 50, 60, 80, 90

DRIVER_WEIGHTS = {"heat": 0.25, "impervious": 0.20, "veg_deficit": 0.25,
                  "population": 0.20, "social": 0.10}

TIERS = [(40, "Very low", "#2f3b63"), (50, "Low", "#3f7a8c"), (60, "Moderate", "#c9a84a"),
         (70, "High", "#d97a35"), (101, "Very high", "#b5362f")]

# How many cells to draw across the longer side of the area. Fixed, so the grid
# stays readable whether the area is a locality or a whole state.
CELLS_ACROSS = 24
CELL_KM_MIN = 0.2            # locality floor
CELL_KM_MAX = 45.0           # state ceiling
MAX_CELLS = 760              # hard cap on total cells

# A clean, centred square around the searched place. The radius is picked from
# the admin level so the covered area is predictable and easy to read: you
# searched X, here is the area around X. Capped to the place's own extent so a
# small town does not pull in a huge radius of empty land.
RADIUS_KM = {"country": 320.0, "state": 170.0, "district": 28.0, "city": 9.0,
             "town": 6.0, "village": 4.0, "locality": 2.5, "area": 6.0}

LIMITS = [
    "The priority score is a transparent weighted mix of open-data drivers, not an official municipal index.",
    "Land metrics (greenery, impervious) are measured from ESA WorldCover 10 m. Heat uses real Landsat where the fetch succeeds, a labelled estimate otherwise. Population is an estimate.",
    "Cells are a regular grid; they do not follow real ward or neighbourhood boundaries. Coarser cells over large areas average more ground together.",
]


_HEAT_SRC = {
    "computed": "Landsat Level-1, full single-channel LST (computed)",
    "measured": "Landsat C2 L2 surface temperature (measured)",
    "estimated": "estimated",
}


class ClimateError(Exception):
    pass


# ── place extent (Nominatim), aware of admin level ────────────────────

# addresstype / type -> friendly level label, from broad to fine
_LEVEL = [
    ("country", "country"), ("state", "state"), ("region", "state"),
    ("state_district", "district"), ("county", "district"), ("district", "district"),
    ("city", "city"), ("town", "town"), ("municipality", "city"),
    ("village", "village"), ("suburb", "locality"), ("neighbourhood", "locality"),
    ("quarter", "locality"), ("hamlet", "village"),
]


def _level_of(item) -> str:
    at = (item.get("addresstype") or item.get("type") or "").lower()
    for key, label in _LEVEL:
        if at == key:
            return label
    # fall back on place_rank: lower rank = larger area
    try:
        pr = int(item.get("place_rank", 30))
    except Exception:
        pr = 30
    if pr <= 8:
        return "country"
    if pr <= 12:
        return "state"
    if pr <= 16:
        return "district"
    if pr <= 19:
        return "city"
    return "locality"


def _square_around(lat, lon, half_km):
    """A square bbox of the given half-size (km), centred on the point."""
    dlat = half_km / 110.57
    dlon = half_km / (111.32 * max(math.cos(math.radians(lat)), 0.05))
    return (lon - dlon, lat - dlat, lon + dlon, lat + dlat)


def _place_extent(place, lat, lon):
    """Return (lat, lon, (w,s,e,n), level, display_name).

    The covered area is a clean square centred on the place. Its radius comes
    from the admin level (locality small, city medium, district large, state
    largest) but is capped to the place's own extent, so it is always a
    predictable, easy-to-read area around what you searched."""
    import requests
    if place:
        try:
            r = requests.get(
                "https://nominatim.openstreetmap.org/search",
                params={"q": place, "format": "json", "limit": 5, "addressdetails": 1},
                headers={"User-Agent": "Atlas-Geo-Intelligence-Demo (contact: via app)"},
                timeout=25,
            )
            r.raise_for_status()
            items = r.json()
        except Exception:
            items = []
        items = [it for it in items if it.get("boundingbox")]
        items.sort(key=lambda it: float(it.get("importance", 0)), reverse=True)
        if items:
            it = items[0]
            lat, lon = float(it["lat"]), float(it["lon"])
            level = _level_of(it)
            target = RADIUS_KM.get(level, 8.0)
            # the place's own half-extent, from its boundary box
            s, n, w, e = (float(x) for x in it["boundingbox"])
            own_half = max((e - w) / 2 * 111.32 * max(math.cos(math.radians(lat)), 0.05),
                           (n - s) / 2 * 110.57)
            # cover the place, but never less than 40% of the level radius (context)
            # and never more than the level radius (stays readable)
            half_km = max(min(own_half if own_half > 0 else target, target), 0.4 * target)
            return lat, lon, _square_around(lat, lon, half_km), level, it.get("display_name", place), own_half
    # No place text: a ~6 km square around the point.
    return lat, lon, _square_around(lat, lon, 6.0), "area", f"{lat:.3f}, {lon:.3f}", 6.0


# ── square grid, resolution scaled to the area ────────────────────────

def _cell_km_for(bbox, lat):
    w, s, e, n = bbox
    span_x = (e - w) * 111.32 * max(math.cos(math.radians(lat)), 0.05)
    span_y = (n - s) * 110.57
    longer = max(span_x, span_y, 0.1)
    cell = longer / CELLS_ACROSS
    return max(CELL_KM_MIN, min(cell, CELL_KM_MAX))


def _square_grid(bbox, lat, cell_km):
    """Square cells of side ~cell_km covering the bbox. Each cell carries a ring
    (closed square) and a bbox for slicing the raster."""
    w, s, e, n = bbox
    dlat = cell_km / 110.57
    dlon = cell_km / (111.32 * max(math.cos(math.radians(lat)), 0.05))
    # keep total cells bounded
    nx = int(math.ceil((e - w) / dlon))
    ny = int(math.ceil((n - s) / dlat))
    while nx * ny > MAX_CELLS:
        cell_km *= 1.12
        dlat = cell_km / 110.57
        dlon = cell_km / (111.32 * max(math.cos(math.radians(lat)), 0.05))
        nx = int(math.ceil((e - w) / dlon))
        ny = int(math.ceil((n - s) / dlat))
    cells = []
    for j in range(ny):
        y0 = s + j * dlat
        y1 = y0 + dlat
        cy = (y0 + y1) / 2
        for i in range(nx):
            x0 = w + i * dlon
            x1 = x0 + dlon
            cx = (x0 + x1) / 2
            ring = [[round(x0, 6), round(y0, 6)], [round(x1, 6), round(y0, 6)],
                    [round(x1, 6), round(y1, 6)], [round(x0, 6), round(y1, 6)],
                    [round(x0, 6), round(y0, 6)]]
            cells.append({"c": (cx, cy), "ring": ring,
                          "bbox": (x0, y0, x1, y1), "ij": (i, j)})
    for k, c in enumerate(cells):
        c["id"] = f"C-{k:03d}"
    return cells, round(cell_km, 3)


def _slice(classes, tf, bbox):
    """Pixels of the WorldCover array inside a cell's bbox."""
    w, s, e, n = bbox
    a = tf.a
    c, res = tf.c, abs(a)
    f = tf.f
    col0 = int((w - c) / res); col1 = int((e - c) / res)
    row0 = int((f - n) / res); row1 = int((f - s) / res)
    col0, col1 = max(0, min(col0, col1)), min(classes.shape[1], max(col0, col1))
    row0, row1 = max(0, min(row0, row1)), min(classes.shape[0], max(row0, row1))
    if col1 <= col0 or row1 <= row0:
        return None
    return classes[row0:row1, col0:col1]


def _land_fractions(px):
    tot = px.size
    if not tot:
        return None
    tree = np.count_nonzero(px == C_TREE)
    veg = tree + np.count_nonzero((px == C_GRASS) | (px == C_SHRUB) | (px == C_CROP))
    built = np.count_nonzero(px == C_BUILT)
    water = np.count_nonzero((px == C_WATER) | (px == C_WET))
    valid = np.count_nonzero(px > 0) or tot
    return {"tree": tree / valid, "veg": veg / valid, "built": built / valid, "water": water / valid}


def _try_lst(bbox):
    """Best-effort Landsat C2 L2 land-surface temperature (deg C) over the bbox.
    Returns (array, transform, crs) or None. Fully guarded."""
    try:
        import rasterio
        from rasterio.warp import transform_bounds
        from rasterio.windows import from_bounds
        import requests
        w, s, e, n = bbox
        body = {"collections": ["landsat-c2-l2"],
                "bbox": [w, s, e, n],
                "query": {"eo:cloud_cover": {"lt": 25}, "platform": {"in": ["landsat-8", "landsat-9"]}},
                "sortby": [{"field": "properties.eo:cloud_cover", "direction": "asc"}],
                "limit": 1}
        r = requests.post("https://earth-search.aws.element84.com/v1/search", json=body, timeout=30)
        feats = r.json().get("features", [])
        if not feats:
            return None
        assets = feats[0].get("assets", {})
        st = assets.get("lwir11") or assets.get("ST_B10") or assets.get("st_b10")
        href = (st or {}).get("href")
        if not href:
            return None
        with rasterio.open(href) as ds:
            bnds = transform_bounds("EPSG:4326", ds.crs, w, s, e, n)
            win = from_bounds(*bnds, transform=ds.transform).round_offsets().round_lengths()
            arr = ds.read(1, window=win, out_shape=(1, 160, 160), boundless=True, fill_value=0).astype("float32")
            tf = ds.window_transform(win)
            crs = ds.crs
        celsius = np.where(arr > 0, arr * 0.00341802 + 149.0 - 273.15, np.nan)
        return celsius, tf, crs
    except Exception:
        return None


def _norm(vals):
    a = np.array(vals, dtype="float32")
    lo, hi = np.nanmin(a), np.nanmax(a)
    if not np.isfinite(lo) or hi - lo < 1e-6:
        return [50.0 for _ in vals]
    return [float(round((v - lo) / (hi - lo) * 100, 1)) for v in a]


def analyze_climate(place: str = "", lat: float = 0.0, lon: float = 0.0,
                    opener=None, extent_fn=None, radius_km: float = 0.0,
                    shape: str = "square", full: bool = False) -> dict:
    try:
        import rasterio
        if opener is None:
            opener = rasterio.open
    except Exception:
        raise ClimateError("The climate map needs rasterio and numpy. Run: pip install rasterio numpy")

    ext = (extent_fn or _place_extent)(place, lat, lon)
    lat, lon, bbox, level, display_name = ext[:5]
    own_half = ext[5] if len(ext) > 5 else (bbox[3] - bbox[1]) / 2 * 110.57
    # "Full area" covers the whole district/admin extent (capped for safety).
    # Otherwise an explicit radius (km) overrides the level default.
    if full:
        half = max(2.0, min(own_half, 160.0))
        bbox = _square_around(lat, lon, half)
    elif radius_km and radius_km > 0:
        half = max(0.5, min(radius_km, 400.0))
        bbox = _square_around(lat, lon, half)
    shape = "circle" if str(shape).lower().startswith("circ") else "square"
    half_km = (bbox[3] - bbox[1]) / 2 * 110.57          # circle radius for masking
    where = place or display_name or f"{lat:.3f}, {lon:.3f}"
    steps = [f"Took a {shape} of about {half_km:.1f} km around {where} ({level}) and set out to score it for climate priority."]

    # 1) Land cover over the whole area (measured; large areas are downsampled).
    try:
        classes, tf, res, year = _read_bbox(opener, *bbox)
    except LandError as e:
        raise ClimateError(str(e))
    steps.append(f"Read ESA WorldCover {year} over the {level} and measured greenery and sealed ground per cell.")

    cell_km = _cell_km_for(bbox, lat)
    cells, cell_km = _square_grid(bbox, lat, cell_km)

    # 2) Per-cell land fractions.
    for c in cells:
        px = _slice(classes, tf, c["bbox"])
        c["land"] = _land_fractions(px) if px is not None else None
    cells = [c for c in cells if c["land"]]
    # Circle shape: keep only cells whose centre falls inside the radius.
    if shape == "circle":
        clat = (bbox[1] + bbox[3]) / 2
        clon = (bbox[0] + bbox[2]) / 2
        kx = 111.32 * max(math.cos(math.radians(clat)), 0.05)
        kept = []
        for c in cells:
            dx = (c["c"][0] - clon) * kx
            dy = (c["c"][1] - clat) * 110.57
            if math.hypot(dx, dy) <= half_km:
                kept.append(c)
        if kept:
            cells = kept
    if not cells:
        raise ClimateError("No land data fell inside the area. Try a place name.")

    # 3) Heat. Preference order:
    #    computed  = full single-channel LST from raw Landsat Level-1 bands (geo_lst)
    #    measured  = the Landsat Collection 2 Level-2 surface-temperature product
    #    estimated = a transparent proxy from built-up and low greenery
    lst = None
    heat_method = "estimated"
    try:
        import geo_lst
        got = geo_lst.fetch_lst(bbox)
        if got:
            lst = got; heat_method = "computed"
            steps.append("Computed land-surface temperature from raw Landsat Level-1 bands "
                         "(radiance, brightness temperature, NDVI emissivity, correction).")
    except Exception:
        lst = None
    if lst is None:
        got = _try_lst(bbox)
        if got:
            lst = got; heat_method = "measured"
            steps.append("Read the Landsat Collection 2 Level-2 surface-temperature product for heat.")

    heat_measured = False
    if lst:
        try:
            from rasterio.warp import transform as warp_xy
            arr, ltf, lcrs = lst
            for c in cells:
                cx, cy = c["c"]
                xs, ys = warp_xy("EPSG:4326", lcrs, [cx], [cy])
                col = int((xs[0] - ltf.c) / ltf.a); row = int((ys[0] - ltf.f) / ltf.e)
                if 0 <= row < arr.shape[0] and 0 <= col < arr.shape[1] and np.isfinite(arr[row, col]):
                    c["lst"] = float(arr[row, col])
                else:
                    c["lst"] = np.nan
            vals = [c["lst"] for c in cells if np.isfinite(c.get("lst", np.nan))]
            if len(vals) > len(cells) * 0.3:
                heat_measured = True
                mean_lst = float(np.nanmean(vals))
                for c in cells:
                    if not np.isfinite(c.get("lst", np.nan)):
                        c["lst"] = mean_lst
        except Exception:
            heat_measured = False
    if not heat_measured:
        heat_method = "estimated"
        for c in cells:
            L = c["land"]
            hot = L["built"] * 1.0 + (1 - L["veg"] - L["water"]) * 0.4 - L["water"] * 0.5
            c["lst"] = round(26 + max(0.0, min(hot, 1.0)) * 16, 1)
        steps.append("Estimated the heat driver from sealed ground and missing greenery (Landsat read unavailable).")

    # 4) Population: transparent proxy from built-up density, scaled by cell area.
    cell_area_km2 = cell_km * cell_km
    for c in cells:
        c["pop"] = int(round(c["land"]["built"] * 18000 * cell_area_km2))
    pop_measured = False
    steps.append("Estimated population per cell from built-up density (transparent proxy).")

    # 5) Drivers, normalised 0-100 across the area.
    heat = _norm([c["lst"] for c in cells])
    imp = _norm([c["land"]["built"] for c in cells])
    vdef = _norm([1 - c["land"]["veg"] for c in cells])
    popn = _norm([c["pop"] for c in cells])
    social = [round((p * 0.5 + v * 0.5), 1) for p, v in zip(popn, vdef)]

    for i, c in enumerate(cells):
        d = {"heat": heat[i], "impervious": imp[i], "veg_deficit": vdef[i],
             "population": popn[i], "social": social[i]}
        score = sum(d[k] * w for k, w in DRIVER_WEIGHTS.items())
        c["drivers"] = {k: round(v, 0) for k, v in d.items()}
        c["score"] = int(round(score))
        for lim, label, colour in TIERS:
            if c["score"] < lim:
                c["tier"] = label; c["colour"] = colour; break
        c["stats"] = {"lst": round(c["lst"], 1), "impervious": round(c["land"]["built"] * 100),
                      "tree": round(c["land"]["tree"] * 100), "veg": round(c["land"]["veg"] * 100),
                      "water": round(c["land"]["water"] * 100), "pop": c["pop"]}

    # 6) Whole-area stats and distribution.
    dist = {label: 0 for _, label, _ in TIERS}
    for c in cells:
        dist[c["tier"]] += 1
    tot_pop = sum(c["pop"] for c in cells)
    mean_lst = round(float(np.mean([c["lst"] for c in cells])), 1)
    mean_imp = round(float(np.mean([c["land"]["built"] for c in cells])) * 100)
    mean_tree = round(float(np.mean([c["land"]["tree"] for c in cells])) * 100)
    worst = max(cells, key=lambda c: c["score"])

    steps.append(f"Blended the five drivers into a 0-100 priority score for each of {len(cells)} cells "
                 f"(each about {cell_km:.1f} km across).")
    sentence = (f"Across {where}, Atlas scored {len(cells)} cells for climate-action priority. "
                f"The hottest, most sealed, least green and most populated cells score highest. "
                f"The top cell, {worst['id']}, scores {worst['score']}/100 ({worst['tier'].lower()} priority). "
                f"Area-wide: about {mean_tree}% tree cover, {mean_imp}% sealed ground, "
                f"mean surface temperature {mean_lst} C.")

    out_cells = [{"id": c["id"], "ring": c["ring"], "center": [round(c["c"][0], 6), round(c["c"][1], 6)],
                  "score": c["score"], "tier": c["tier"], "colour": c["colour"],
                  "drivers": c["drivers"], "stats": c["stats"]} for c in cells]

    return {
        "ok": True, "place": place, "display_name": display_name, "level": level,
        "lat": lat, "lon": lon, "bbox": list(bbox),
        "shape": shape, "radius_km": round(half_km, 2), "full_extent_km": round(own_half, 1),
        "cells": out_cells, "count": len(out_cells),
        "grid": {"cell_km": cell_km, "cells_across": CELLS_ACROSS},
        "distribution": dist,
        "legend": [{"max": m if m <= 100 else 100, "label": l, "colour": c} for m, l, c in TIERS],
        "whole_area": {"population": tot_pop, "mean_lst": mean_lst, "impervious": mean_imp, "tree": mean_tree},
        "measured": {"land": True, "heat": heat_measured, "population": pop_measured},
        "heat_method": heat_method,
        "weights": DRIVER_WEIGHTS, "sentence": sentence, "steps": steps, "limits": LIMITS,
        "source": f"Land: ESA WorldCover (CC BY 4.0). Heat: {_HEAT_SRC[heat_method]}. "
                  "Population: estimated. Extent: Nominatim (OpenStreetMap).",
    }


def register(app):
    @app.get("/api/climate")
    def api_climate(place: str = "", lat: float = 0.0, lon: float = 0.0,
                    radius_km: float = 0.0, shape: str = "square", full: bool = False):
        try:
            return analyze_climate(place, lat, lon, radius_km=radius_km, shape=shape, full=full)
        except ClimateError as e:
            return {"ok": False, "message": str(e)}
        except Exception as e:
            return {"ok": False, "message": "Could not build the climate map just now. Try again in a moment.",
                    "detail": str(e)[:200]}
