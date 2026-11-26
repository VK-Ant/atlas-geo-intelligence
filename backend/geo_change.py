"""
Atlas change analysis: "what changed here between two years?"

Real spatial analysis on open satellite data, run locally.

  Data      Sentinel-2 L2A (Copernicus, open licence), 10 m pixels, found through
            the free, keyless Earth Search STAC API and read as cloud-optimised
            GeoTIFFs. Only the small window around the place is downloaded.
  Method    Per-pixel segmentation from spectral indices, no model training:
              water        NDWI = (green - nir) / (green + nir)  > 0.0
              green cover  NDVI = (nir - red)   / (nir + red)    > 0.4
            Clouds, cloud shadow and snow are masked with the scene
            classification (SCL) band. The same season is compared in both years.
  Output    Areas in km2 for each year, the change, a plain sentence, the steps
            the tool took, its limits, and a transparent PNG overlay with its
            lon/lat bounds for the globe.

Google imagery is never analysed here; its terms allow visualisation only.
"""

import base64
import io
from typing import Callable, Optional

import numpy as np

STAC_URL = "https://earth-search.aws.element84.com/v1/search"
COLLECTION = "sentinel-2-l2a"

LAYERS = {
    "water": {
        "label": "water", "a": "green", "b": "nir", "threshold": 0.0, "index": "NDWI",
        "stable": (58, 155, 217, 110), "gained": (0, 229, 255, 150), "lost": (255, 94, 58, 150),
    },
    "green": {
        "label": "green cover", "a": "nir", "b": "red", "threshold": 0.4, "index": "NDVI",
        "stable": (89, 179, 89, 80), "gained": (118, 255, 3, 150), "lost": (255, 94, 58, 150),
    },
}

# SCL classes that hide the ground: 0 no data, 1 saturated, 3 cloud shadow,
# 8/9 cloud, 10 thin cirrus, 11 snow.
SCL_BAD = (0, 1, 3, 8, 9, 10, 11)

SEASONS = {
    "dry": (1, 3, "January to March"),
    "post-monsoon": (11, 12, "November to December"),
}

LIMITS = [
    "Each pixel is 10 m wide, so it sees fields, lakes and neighbourhoods, not single houses.",
    "It compares one clear image per year from the same season, so a single unusual week can shift the result.",
    "Cloud and cloud shadow are removed; cloudy areas are left out of the totals.",
]


class ChangeError(Exception):
    """A problem worth showing the user in plain words."""


# ── STAC search ───────────────────────────────────────────────────────

def stac_search(lat: float, lon: float, year: int, months: tuple, grid: Optional[str] = None,
                max_cloud: int = 30) -> Optional[dict]:
    """Clearest Sentinel-2 scene over the point in the given months, or None."""
    import requests

    m0, m1 = months
    last_day = 31 if m1 in (1, 3, 5, 7, 8, 10, 12) else 30 if m1 != 2 else 28
    query = {"eo:cloud_cover": {"lt": max_cloud}}
    if grid:
        query["grid:code"] = {"eq": grid}
    body = {
        "collections": [COLLECTION],
        "intersects": {"type": "Point", "coordinates": [lon, lat]},
        "datetime": f"{year}-{m0:02d}-01T00:00:00Z/{year}-{m1:02d}-{last_day}T23:59:59Z",
        "query": query,
        "sortby": [{"field": "properties.eo:cloud_cover", "direction": "asc"}],
        "limit": 3,
    }
    r = requests.post(STAC_URL, json=body, timeout=40)
    r.raise_for_status()
    feats = r.json().get("features") or []
    return feats[0] if feats else None


def _find_scene(search, lat, lon, year, months, grid=None):
    item = search(lat, lon, year, months, grid, 30)
    if item is None:
        item = search(lat, lon, year, months, grid, 70)
    return item


# ── Reading bands ─────────────────────────────────────────────────────

def _utm_window(ds, lat, lon, radius_km):
    """Window of the dataset covering a square of +-radius around the point."""
    from rasterio.warp import transform
    from rasterio.windows import from_bounds

    xs, ys = transform("EPSG:4326", ds.crs, [lon], [lat])
    r = radius_km * 1000.0
    win = from_bounds(xs[0] - r, ys[0] - r, xs[0] + r, ys[0] + r, transform=ds.transform)
    return win.round_offsets().round_lengths()


def _boa_offset(asset, props):
    """Reflectance offset to add for this scene.

    Newer Sentinel-2 processing (baseline 04.00 and later) stores values shifted
    by 1000 (an offset of -0.1). Some archive copies already have that shift
    removed, and say so in 'earthsearch:boa_offset_applied'. Subtracting it a
    second time turns dark water negative and hides it, so the explicit flag
    wins over the per-band metadata.
    """
    applied = (props or {}).get("earthsearch:boa_offset_applied")
    if applied is True:
        return 0.0
    if applied is False:
        try:
            return -0.1 if float((props or {}).get("s2:processing_baseline", "0")) >= 4.0 else 0.0
        except (TypeError, ValueError):
            pass
    return float(((asset.get("raster:bands") or [{}])[0]).get("offset", 0.0))


def _read_band(opener, asset, lat, lon, radius_km, shape=None):
    """Read one band window as scaled values, before any offset.
    Returns (values, valid, transform, crs)."""
    from rasterio.enums import Resampling

    with opener(asset["href"]) as ds:
        win = _utm_window(ds, lat, lon, radius_km)
        kw = {"window": win, "boundless": True, "fill_value": 0}
        if shape is not None:
            kw.update(out_shape=shape, resampling=Resampling.bilinear)
        dn = ds.read(1, **kw).astype("float32")
        tf = ds.window_transform(win)
        crs = ds.crs
    scale = ((asset.get("raster:bands") or [{}])[0]).get("scale", 0.0001)
    return dn * scale, dn > 0, tf, crs


def _read_scl_ok(opener, asset, lat, lon, radius_km, shape):
    """True where the ground is visible (no cloud, shadow or snow)."""
    from rasterio.enums import Resampling

    with opener(asset["href"]) as ds:
        win = _utm_window(ds, lat, lon, radius_km)
        scl = ds.read(1, window=win, boundless=True, fill_value=0,
                      out_shape=shape, resampling=Resampling.nearest)
    return ~np.isin(scl, SCL_BAD)


def _mask_for_year(opener, item, layer, lat, lon, radius_km):
    """Segment the layer for one scene. Returns (present, valid, transform, crs)."""
    cfg = LAYERS[layer]
    assets = item["assets"]
    props = item.get("properties") or {}
    a, va, tf, crs = _read_band(opener, assets[cfg["a"]], lat, lon, radius_km)
    b, vb, _, _ = _read_band(opener, assets[cfg["b"]], lat, lon, radius_km, shape=a.shape)

    # One offset for the whole scene. Safety net: the visible band (green or
    # red) is never mostly at or below zero in a correctly scaled image. If it
    # is, the offset was already removed in the file, so do not remove it again.
    offset = _boa_offset(assets[cfg["a"]], props)
    visible, vvalid = (a, va) if cfg["a"] in ("green", "red") else (b, vb)
    if offset < 0 and vvalid.any() and float(((visible + offset) <= 0)[vvalid].mean()) > 0.10:
        offset = 0.0
    # Clip to a small positive value so dark water cannot flip the sign of an index.
    a = np.clip(a + offset, 1e-4, None)
    b = np.clip(b + offset, 1e-4, None)
    valid = va & vb
    if "scl" in assets:
        try:
            valid &= _read_scl_ok(opener, assets["scl"], lat, lon, radius_km, a.shape)
        except Exception:
            pass  # no cloud mask available: carry on with the nodata mask only
    denom = a + b
    with np.errstate(divide="ignore", invalid="ignore"):
        index = np.where(denom != 0, (a - b) / denom, 0.0)
    return (index > cfg["threshold"]) & valid, valid, tf, crs


# ── Overlay ───────────────────────────────────────────────────────────

def _overlay_png(classes, tf, crs, layer):
    """Reproject the class map to lon/lat and render a transparent PNG."""
    from PIL import Image
    from rasterio.transform import array_bounds
    from rasterio.warp import Resampling, calculate_default_transform, reproject

    h, w = classes.shape
    west, south, east, north = array_bounds(h, w, tf)
    dst_tf, dw, dh = calculate_default_transform(crs, "EPSG:4326", w, h, west, south, east, north)
    dst = np.zeros((dh, dw), dtype="uint8")
    reproject(classes, dst, src_transform=tf, src_crs=crs, dst_transform=dst_tf,
              dst_crs="EPSG:4326", resampling=Resampling.nearest)

    cfg = LAYERS[layer]
    rgba = np.zeros((dh, dw, 4), dtype="uint8")
    rgba[dst == 1] = cfg["stable"]
    rgba[dst == 2] = cfg["gained"]
    rgba[dst == 3] = cfg["lost"]
    buf = io.BytesIO()
    Image.fromarray(rgba, "RGBA").save(buf, format="PNG", optimize=True)
    return {
        "png": "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii"),
        "west": dst_tf.c, "north": dst_tf.f,
        "east": dst_tf.c + dst_tf.a * dw, "south": dst_tf.f + dst_tf.e * dh,
    }


def _side_of(mask):
    """Which side of the area a set of pixels mostly sits on, or None if spread out."""
    n = int(mask.sum())
    if n < 200:
        return None
    rows, cols = np.nonzero(mask)
    h, w = mask.shape
    dy = (h / 2.0 - rows.mean()) / (h / 2.0)   # +north
    dx = (cols.mean() - w / 2.0) / (w / 2.0)   # +east
    if max(abs(dx), abs(dy)) < 0.15:
        return None
    if abs(dy) >= abs(dx):
        return "north" if dy > 0 else "south"
    return "east" if dx > 0 else "west"


def _fmt_km2(v):
    return f"{v:.2f}" if v < 10 else f"{v:.1f}" if v < 100 else f"{v:.0f}"


# ── Main entry ────────────────────────────────────────────────────────

def analyze_change(lat: float, lon: float, layer: str = "water", year_a: int = 2021,
                   year_b: int = 2026, radius_km: float = 5.0, season: str = "dry",
                   place: str = "", search: Callable = stac_search, opener: Callable = None) -> dict:
    """Compare a layer between two years around a point. See module docstring."""
    if layer not in LAYERS:
        raise ChangeError("I can compare water or green cover.")
    if year_a == year_b:
        raise ChangeError("Pick two different years to compare.")
    if year_a > year_b:
        year_a, year_b = year_b, year_a
    if year_a < 2017:
        raise ChangeError("Sentinel-2 images start in 2017. Pick 2017 or later.")
    radius_km = max(1.0, min(float(radius_km), 12.0))
    m0, m1, season_words = SEASONS.get(season, SEASONS["dry"])
    if opener is None:
        import rasterio
        opener = rasterio.open

    cfg = LAYERS[layer]
    where = place or f"{lat:.3f}, {lon:.3f}"
    steps = [f"Understood the question: {cfg['label']} change around {where}, {year_a} against {year_b}."]

    item_a = _find_scene(search, lat, lon, year_a, (m0, m1))
    if item_a is None:
        raise ChangeError(f"No clear satellite image for {season_words} {year_a} here. Try another year.")
    grid = item_a["properties"].get("grid:code")
    item_b = _find_scene(search, lat, lon, year_b, (m0, m1), grid)
    if item_b is None:
        raise ChangeError(f"No clear satellite image for {season_words} {year_b} here. Try another year.")

    def meta(it):
        p = it["properties"]
        return (p.get("datetime") or "")[:10], round(float(p.get("eo:cloud_cover", 0)))
    date_a, cloud_a = meta(item_a)
    date_b, cloud_b = meta(item_b)
    steps.append(f"Chose the data: Sentinel-2 satellite, clearest image in {season_words} of each year "
                 f"({date_a}, {cloud_a}% cloud and {date_b}, {cloud_b}% cloud).")

    pres_a, valid_a, tf, crs = _mask_for_year(opener, item_a, layer, lat, lon, radius_km)
    pres_b, valid_b, _, _ = _mask_for_year(opener, item_b, layer, lat, lon, radius_km)
    h = min(pres_a.shape[0], pres_b.shape[0]); w = min(pres_a.shape[1], pres_b.shape[1])
    pres_a, valid_a, pres_b, valid_b = (x[:h, :w] for x in (pres_a, valid_a, pres_b, valid_b))
    steps.append(f"Ran the analysis: marked every 10 m pixel as {cfg['label']} or not using the "
                 f"{cfg['index']} index, after removing cloud and shadow, within {radius_km:g} km.")

    both = valid_a & valid_b
    valid_share = float(both.mean()) if both.size else 0.0
    if valid_share < 0.2:
        raise ChangeError("Too much cloud over this place in those images. Try other years.")

    px_km2 = abs(tf.a * tf.e) / 1e6
    a_on, b_on = pres_a & both, pres_b & both
    gained, lost, stable = b_on & ~a_on, a_on & ~b_on, a_on & b_on
    area_a = float(a_on.sum()) * px_km2
    area_b = float(b_on.sum()) * px_km2
    change = area_b - area_a
    pct = (change / area_a * 100.0) if area_a > 0.01 else None

    classes = np.zeros((h, w), dtype="uint8")
    classes[stable] = 1; classes[gained] = 2; classes[lost] = 3

    # Plain sentence
    name = place or "This area"
    if area_a < 0.01 and area_b < 0.01:
        sentence = f"There is almost no {cfg['label']} within {radius_km:g} km of {where} in either year."
    elif pct is None:
        sentence = f"{name} had almost no {cfg['label']} in {year_a} and has {_fmt_km2(area_b)} km2 in {year_b}."
    elif abs(pct) < 3:
        sentence = (f"{name} has about the same {cfg['label']} in {year_b} as in {year_a} "
                    f"({_fmt_km2(area_b)} km2, within 3%).")
    else:
        verb = "gained" if change > 0 else "lost"
        sentence = (f"{name} {verb} about {abs(pct):.0f}% of its {cfg['label']} between {year_a} and {year_b} "
                    f"({_fmt_km2(area_a)} km2 to {_fmt_km2(area_b)} km2).")
        side = _side_of(lost if change < 0 else gained)
        if side:
            sentence += f" The {'loss' if change < 0 else 'gain'} is mostly on the {side} side."
    steps.append("Result: " + sentence)

    limits = list(LIMITS)
    if pct is not None and abs(pct) >= 80 and area_a >= 0.5:
        limits.insert(0, "This is a very large change. Check it against a second pair of years before relying on it.")
    if valid_share < 0.85:
        limits.insert(0, f"Only {valid_share * 100:.0f}% of the area was cloud-free in both images.")

    return {
        "ok": True, "layer": layer, "label": cfg["label"], "place": place,
        "year_a": year_a, "year_b": year_b, "date_a": date_a, "date_b": date_b,
        "radius_km": radius_km, "season": season_words,
        "area_a_km2": round(area_a, 3), "area_b_km2": round(area_b, 3),
        "change_km2": round(change, 3), "change_pct": None if pct is None else round(pct, 1),
        "gained_km2": round(float(gained.sum()) * px_km2, 3),
        "lost_km2": round(float(lost.sum()) * px_km2, 3),
        "valid_share": round(valid_share, 2),
        "sentence": sentence, "steps": steps, "limits": limits,
        "overlay": _overlay_png(classes, tf, crs, layer),
        "source": "Sentinel-2 L2A (Copernicus), via Earth Search",
    }


# ── FastAPI route ─────────────────────────────────────────────────────

def register(app):
    """Attach GET /api/change to the FastAPI app."""

    @app.get("/api/change")
    def api_change(lat: float, lon: float, layer: str = "water", year_a: int = 2021,
                   year_b: int = 2026, radius_km: float = 5.0, season: str = "dry", place: str = ""):
        try:
            return analyze_change(lat, lon, layer, year_a, year_b, radius_km, season, place)
        except ChangeError as e:
            return {"ok": False, "message": str(e)}
        except ImportError:
            return {"ok": False, "message": "Change analysis needs two packages. Run: pip install rasterio pillow"}
        except Exception as e:  # network, missing band, unreadable file
            return {"ok": False, "message": "Could not read the satellite images just now. Check the internet "
                                            "connection and try again.", "detail": str(e)[:200]}
