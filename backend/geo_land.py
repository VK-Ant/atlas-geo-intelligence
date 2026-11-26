"""
Atlas land scan: "what is on the ground around this place?"

Farmland, trees, built-up land and water, measured either inside a circle
around a place or inside a whole administrative district. This is detection
and segmentation delivered as open data: ESA already ran its models over
Sentinel-1 and Sentinel-2 imagery for the whole planet and published the
result, every 10 m square labelled with what covers it.

  Data      ESA WorldCover 10 m (v200 2021). Licence CC BY 4.0. Public bucket
            s3://esa-worldcover (no account needed), cloud-optimised GeoTIFF in
            3 x 3 degree tiles. Only the window around the place is downloaded.
            District boundaries from OpenStreetMap (Nominatim), ODbL.
  Method    Read the window, keep pixels inside the circle or the district
            boundary, group the classes into plain categories, count each.
  Output    Area and share per category, a plain sentence, the steps taken, the
            limits, and a coloured transparent PNG overlay with lon/lat bounds.
            For a district, also the boundary outline to draw on the globe.

Google imagery is never analysed here; its terms allow visualisation only.
"""

import base64
import io
import math
from typing import Callable, Optional, Tuple

import numpy as np

BUCKET = "https://esa-worldcover.s3.eu-central-1.amazonaws.com"
VERSIONS = [("v200", 2021), ("v100", 2020)]   # newest first; older is the fallback
NATIVE_RES = 1.0 / 12000.0                     # WorldCover pixel size in degrees (~10 m)
DISTRICT_MAX_PX = 1700                          # cap the district raster; downsample beyond this

CATEGORIES = [
    ("farmland", "Farmland",        (40,),         (240, 200, 60),  "Fields that are sown and harvested"),
    ("trees",    "Trees",           (10, 95),      (34, 139, 60),   "Forest, groves and plantations"),
    ("built",    "Built-up",        (50,),         (230, 70, 60),   "Buildings, roads and paved ground"),
    ("water",    "Water",           (80, 90),      (58, 155, 217),  "Lakes, rivers, tanks and wetland"),
    ("scrub",    "Scrub and grass", (20, 30),      (170, 190, 110), "Shrubs, grass and fallow land"),
    ("bare",     "Bare ground",     (60, 70, 100), (180, 160, 140), "Rock, sand and open soil"),
]

LIMITS = [
    "The map is from 2021, so anything built or cleared since then is not shown.",
    "Each square is 10 m wide. A single house, a narrow road or one tree can be missed.",
    "Built-up means buildings, roads and paved ground together, not a count of houses.",
    "It is a model's best label for each square and can be wrong, most often between farmland, scrub and bare ground.",
]
DISTRICT_LIMIT = "A whole district is large, so it is read at a coarser resolution and takes longer."


class LandError(Exception):
    """A problem worth showing the user in plain words."""


# ── tiles ─────────────────────────────────────────────────────────────

def tile_name(lat: float, lon: float) -> str:
    la = int(math.floor(lat / 3.0) * 3)
    lo = int(math.floor(lon / 3.0) * 3)
    return f"{'N' if la >= 0 else 'S'}{abs(la):02d}{'E' if lo >= 0 else 'W'}{abs(lo):03d}"


def tile_url(lat: float, lon: float, version: str, year: int) -> str:
    return f"{BUCKET}/{version}/{year}/map/ESA_WorldCover_10m_{year}_{version}_{tile_name(lat, lon)}_Map.tif"


def _tiles_for_bbox(west, south, east, north):
    la0 = int(math.floor(south / 3) * 3); la1 = int(math.floor(north / 3) * 3)
    lo0 = int(math.floor(west / 3) * 3);  lo1 = int(math.floor(east / 3) * 3)
    return [(la, lo) for la in range(la0, la1 + 1, 3) for lo in range(lo0, lo1 + 1, 3)]


# ── reading ───────────────────────────────────────────────────────────

def _read_window(opener, lat, lon, radius_km):
    """Native-resolution grid for the box around a point (circle scans)."""
    from rasterio.windows import from_bounds

    dlat = radius_km / 110.57
    dlon = radius_km / (111.32 * max(math.cos(math.radians(lat)), 0.05))
    west, east, south, north = lon - dlon, lon + dlon, lat - dlat, lat + dlat
    corners = {(south, west), (south, east), (north, west), (north, east)}

    last_err = None
    for version, year in VERSIONS:
        try:
            out = None
            for la, lo in sorted({(int(math.floor(a / 3) * 3), int(math.floor(o / 3) * 3)) for a, o in corners}):
                with opener(tile_url(la, lo, version, year)) as ds:
                    win = from_bounds(west, south, east, north, transform=ds.transform).round_offsets().round_lengths()
                    part = ds.read(1, window=win, boundless=True, fill_value=0)
                    if out is None:
                        tf = ds.window_transform(win)
                        out, res, x0, y0 = part, abs(ds.transform.a), tf.c, tf.f
                    else:
                        h, w = min(out.shape[0], part.shape[0]), min(out.shape[1], part.shape[1])
                        out = np.maximum(out[:h, :w], part[:h, :w])
            return out, x0, y0, res, year
        except Exception as e:
            last_err = e
    raise LandError("Could not read the land cover map just now. Check the internet connection and try again.") from last_err


def _read_bbox(opener, west, south, east, north):
    """Mosaic the tiles covering a bbox, downsampled if the area is large.
    Returns (classes, transform, res_deg, year)."""
    from rasterio.merge import merge

    wpx = (east - west) / NATIVE_RES
    hpx = (north - south) / NATIVE_RES
    scale = max(1.0, max(wpx, hpx) / DISTRICT_MAX_PX)
    res = NATIVE_RES * scale

    last_err = None
    for version, year in VERSIONS:
        dss = []
        try:
            for la, lo in _tiles_for_bbox(west, south, east, north):
                dss.append(opener(tile_url(la, lo, version, year)))
            mosaic, tf = merge(dss, bounds=(west, south, east, north), res=(res, res))
            return mosaic[0], tf, res, year
        except Exception as e:
            last_err = e
        finally:
            for d in dss:
                try:
                    d.close()
                except Exception:
                    pass
    raise LandError("Could not read the land cover map for this district just now. Try again in a moment.") from last_err


# ── district boundary (OpenStreetMap) ─────────────────────────────────

def _district_boundary(place: str) -> Tuple[Optional[dict], Optional[str], Optional[tuple]]:
    """Admin boundary polygon for a place, from Nominatim. Returns
    (geojson geometry, display name, (west, south, east, north)) or (None, ...)."""
    import requests

    for query in (f"{place} district", place):
        try:
            r = requests.get(
                "https://nominatim.openstreetmap.org/search",
                params={"q": query, "format": "json", "polygon_geojson": 1, "limit": 8, "addressdetails": 1},
                headers={"User-Agent": "Atlas-Geo-Intelligence-Demo (contact: via app)"},
                timeout=45,
            )
            r.raise_for_status()
            items = r.json()
        except Exception:
            continue
        # Prefer an administrative boundary polygon.
        def rank(it):
            geo = (it.get("geojson") or {}).get("type")
            is_poly = geo in ("Polygon", "MultiPolygon")
            is_admin = it.get("class") == "boundary" or it.get("addresstype") in ("county", "state_district", "district")
            return (is_poly, is_admin, float(it.get("importance", 0)))
        for it in sorted(items, key=rank, reverse=True):
            geo = it.get("geojson") or {}
            if geo.get("type") in ("Polygon", "MultiPolygon") and it.get("boundingbox"):
                s, n, w, e = (float(x) for x in it["boundingbox"])
                return geo, it.get("display_name", place), (w, s, e, n)
    return None, None, None


def _outer_ring(geom: dict):
    """One representative outer ring [[lon,lat],...] for drawing."""
    if geom["type"] == "Polygon":
        return geom["coordinates"][0]
    # MultiPolygon: the largest part by point count
    best = max(geom["coordinates"], key=lambda poly: len(poly[0]))
    return best[0]


# ── shared scoring ────────────────────────────────────────────────────

def _score(classes, keep, px_km2, place, where_phrase):
    total = int(keep.sum())
    if total == 0:
        raise LandError("There is no land cover data at this place. It may be open sea.")
    h, w = classes.shape
    rgba = np.zeros((h, w, 4), dtype="uint8")
    cats = []
    for key, label, codes, colour, meaning in CATEGORIES:
        m = keep & np.isin(classes, codes)
        n = int(m.sum())
        rgba[m] = (*colour, 150)
        cats.append({"key": key, "label": label, "meaning": meaning,
                     "colour": "#%02x%02x%02x" % colour,
                     "area_km2": round(n * px_km2, 3), "share": round(n / total * 100.0, 1)})
    cats.sort(key=lambda c: -c["share"])
    top = [c for c in cats if c["share"] >= 1.0][:3]
    parts = [f"{c['share']:.0f}% {c['label'].lower()}" for c in top]
    listing = parts[0] if len(parts) == 1 else ", ".join(parts[:-1]) + " and " + parts[-1]
    sentence = f"{where_phrase}, the ground is {listing}."
    return cats, rgba, sentence, total, total * px_km2


def _png(rgba):
    from PIL import Image
    buf = io.BytesIO()
    Image.fromarray(rgba, "RGBA").save(buf, format="PNG", optimize=True)
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


# ── circle scan ───────────────────────────────────────────────────────

def analyze_land(lat: float, lon: float, radius_km: float = 2.0, place: str = "",
                 opener: Callable = None) -> dict:
    radius_km = max(0.5, float(radius_km))
    if opener is None:
        import rasterio
        opener = rasterio.open

    where = place or f"{lat:.3f}, {lon:.3f}"
    steps = [f"Understood the question: what covers the ground within {radius_km:g} km of {where}."]
    classes, x0, y0, res, year = _read_window(opener, lat, lon, radius_km)
    h, w = classes.shape
    steps.append(f"Chose the data: ESA WorldCover {year}, a global map where every 10 m square is already labelled from satellite images.")

    px_km2 = (res * 111.32 * math.cos(math.radians(lat))) * (res * 110.57)
    rows, cols = np.mgrid[0:h, 0:w]
    dx = (x0 + (cols + 0.5) * res - lon) * 111.32 * math.cos(math.radians(lat))
    dy = (y0 - (rows + 0.5) * res - lat) * 110.57
    keep = ((dx * dx + dy * dy) <= radius_km * radius_km) & (classes > 0)

    where_phrase = f"Within {radius_km:g} km of {place or 'this point'}"
    cats, rgba, sentence, total, area = _score(classes, keep, px_km2, place, where_phrase)
    steps.append(f"Ran the analysis: counted the squares of each type inside the {radius_km:g} km circle ({total:,} squares, {area:.1f} km2).")
    steps.append("Result: " + sentence)

    return {
        "ok": True, "mode": "circle", "place": place, "lat": lat, "lon": lon,
        "radius_km": radius_km, "year": year, "total_km2": round(area, 2), "categories": cats,
        "sentence": sentence, "steps": steps, "limits": LIMITS,
        "overlay": {"png": _png(rgba), "west": x0, "north": y0, "east": x0 + w * res, "south": y0 - h * res},
        "source": f"ESA WorldCover 10 m {year} (CC BY 4.0)",
    }


# ── district scan ─────────────────────────────────────────────────────

def analyze_district(place: str, opener: Callable = None, boundary_fn: Callable = None) -> dict:
    if opener is None:
        import rasterio
        opener = rasterio.open
    boundary_fn = boundary_fn or _district_boundary

    steps = [f"Understood the question: what covers the ground across {place} district."]
    geom, name, bounds = boundary_fn(place)
    if geom is None:
        raise LandError(f'I could not find the boundary of "{place}" district. Try the district name, '
                        f'or ask for a radius such as "{place} 10 km" instead.')
    west, south, east, north = bounds
    lat_c = (south + north) / 2.0
    steps.append(f"Found the district boundary for {name.split(',')[0]} from OpenStreetMap.")

    classes, tf, res, year = _read_bbox(opener, west, south, east, north)
    h, w = classes.shape
    steps.append(f"Chose the data: ESA WorldCover {year}, read across the whole district and masked to its boundary.")

    from rasterio.features import rasterize
    inside = rasterize([(geom, 1)], out_shape=(h, w), transform=tf, fill=0, dtype="uint8") == 1
    keep = inside & (classes > 0)

    px_km2 = (res * 111.32 * math.cos(math.radians(lat_c))) * (res * 110.57)
    short = name.split(",")[0]
    where_phrase = f"Across {short}"
    cats, rgba, sentence, total, area = _score(classes, keep, px_km2, place, where_phrase)
    steps.append(f"Ran the analysis: counted every square inside the district ({total:,} squares, {area:.0f} km2).")
    steps.append("Result: " + sentence)

    x0, y0 = tf.c, tf.f
    return {
        "ok": True, "mode": "district", "place": short, "district_name": name,
        "lat": lat_c, "lon": (west + east) / 2.0, "year": year, "total_km2": round(area, 1),
        "categories": cats, "sentence": sentence, "steps": steps, "limits": [DISTRICT_LIMIT] + LIMITS,
        "overlay": {"png": _png(rgba), "west": x0, "north": y0, "east": x0 + w * res, "south": y0 - h * res},
        "boundary": _outer_ring(geom),
        "source": f"ESA WorldCover 10 m {year} (CC BY 4.0); boundary OpenStreetMap (ODbL)",
    }


# ── FastAPI route ─────────────────────────────────────────────────────

def register(app):
    """Attach GET /api/landcover to the FastAPI app."""

    @app.get("/api/landcover")
    def api_landcover(lat: float = 0.0, lon: float = 0.0, radius_km: float = 2.0,
                      place: str = "", district: bool = False):
        try:
            if district:
                if not place:
                    return {"ok": False, "message": "Tell me which district, for example: land use in Madurai district."}
                return analyze_district(place)
            return analyze_land(lat, lon, radius_km, place)
        except LandError as e:
            return {"ok": False, "message": str(e)}
        except ImportError:
            return {"ok": False, "message": "The land scan needs two packages. Run: pip install rasterio pillow"}
        except Exception as e:
            return {"ok": False, "message": "The land scan did not finish. Try again in a moment.",
                    "detail": str(e)[:200]}
