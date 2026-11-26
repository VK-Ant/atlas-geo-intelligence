"""
Land-surface temperature (LST) from Landsat 8/9, the full single-channel workflow.

This implements the method taught for urban heat-island studies, from raw
Collection 2 Level-1 bands (not the pre-computed Level-2 ST product):

  1. Thermal Band 10 DN  ->  top-of-atmosphere radiance   (L = ML*DN + AL)
  2. Radiance            ->  brightness temperature (K)    (BT = K2 / ln(K1/L + 1))
  3. NDVI (red, NIR)     ->  surface emissivity            (NDVI-threshold method)
  4. Emissivity-correct BT  ->  LST, then Kelvin -> Celsius

     LST = BT / (1 + (lambda * BT / rho) * ln(emissivity))

Data: Landsat Collection 2 Level-1 via Microsoft Planetary Computer (free,
keyless; asset URLs are signed through PC's anonymous SAS endpoint).

Note on accuracy: this single-channel method does not apply the atmospheric
correction that USGS applies when it produces the Level-2 surface-temperature
product. It is faithful to the classic workflow, not necessarily more accurate
than Level-2. geo_climate falls back to the Level-2 product, then to an estimate.
"""

import math
import numpy as np

# Per-satellite thermal constants (Band 10), used when the scene metadata (MTL)
# is not read. These are stable per platform.
L8 = {"K1": 774.8853, "K2": 1321.0789, "ML": 3.3420e-04, "AL": 0.10000}
L9 = {"K1": 799.0284, "K2": 1329.2405, "ML": 3.8000e-04, "AL": 0.10000}

LAMBDA_B10 = 10.895e-6     # Band 10 central wavelength, metres
RHO = 1.438e-2             # h*c/sigma, metre-kelvin

# NDVI thresholds and emissivities (Sobrino NDVI-threshold method)
NDVI_SOIL, NDVI_VEG = 0.2, 0.5
EMIS_SOIL, EMIS_VEG, EMIS_WATER = 0.973, 0.986, 0.991


def emissivity_from_ndvi(ndvi):
    """Surface emissivity from NDVI, by the threshold method."""
    pv = np.clip((ndvi - NDVI_SOIL) / (NDVI_VEG - NDVI_SOIL), 0.0, 1.0) ** 2
    emis = EMIS_SOIL + (EMIS_VEG - EMIS_SOIL) * pv          # mixed pixels
    emis = np.where(ndvi < NDVI_SOIL, EMIS_SOIL, emis)       # bare soil / built
    emis = np.where(ndvi > NDVI_VEG, EMIS_VEG, emis)         # full vegetation
    emis = np.where(ndvi < 0.0, EMIS_WATER, emis)            # water
    return emis


def compute_lst_celsius(b10_dn, red_dn, nir_dn, k):
    """Full single-channel LST (degrees C) from raw Level-1 DN arrays."""
    b10 = b10_dn.astype("float64")
    radiance = k["ML"] * b10 + k["AL"]                       # step 1
    radiance = np.where(radiance > 0, radiance, np.nan)
    bt = k["K2"] / np.log(k["K1"] / radiance + 1.0)         # step 2 (Kelvin)
    red = red_dn.astype("float64"); nir = nir_dn.astype("float64")
    ndvi = (nir - red) / (nir + red + 1e-6)                  # step 3
    emis = emissivity_from_ndvi(ndvi)
    lst_k = bt / (1.0 + (LAMBDA_B10 * bt / RHO) * np.log(emis))   # step 4
    return lst_k - 273.15


def _pc_sign(href):
    import requests
    try:
        r = requests.get("https://planetarycomputer.microsoft.com/api/sas/v1/sign",
                          params={"href": href}, timeout=20)
        return r.json().get("href", href)
    except Exception:
        return href


def _constants_from_mtl(assets, platform):
    """Read the real Band-10 constants from the scene MTL when available,
    else fall back to the per-platform defaults."""
    k = dict(L9 if "9" in str(platform) else L8)
    mtl = assets.get("mtl.json") or assets.get("MTL.json") or assets.get("mtl")
    href = (mtl or {}).get("href")
    if not href:
        return k
    try:
        import requests
        j = requests.get(_pc_sign(href), timeout=20).json()
        lm = j["LANDSAT_METADATA_FILE"]
        rad = lm["LEVEL1_RADIOMETRIC_RESCALING"]
        tc = lm["LEVEL1_THERMAL_CONSTANTS"]
        k["ML"] = float(rad["RADIANCE_MULT_BAND_10"])
        k["AL"] = float(rad["RADIANCE_ADD_BAND_10"])
        k["K1"] = float(tc["K1_CONSTANT_BAND_10"])
        k["K2"] = float(tc["K2_CONSTANT_BAND_10"])
    except Exception:
        pass
    return k


def fetch_lst(bbox, out=200):
    """Best-effort full-workflow LST over the bbox. Returns (celsius, transform,
    crs) or None. Fully guarded so geo_climate can fall back cleanly."""
    try:
        import requests, rasterio
        from rasterio.warp import transform_bounds
        from rasterio.windows import from_bounds
        w, s, e, n = bbox
        body = {
            "collections": ["landsat-c2-l1"],
            "bbox": [w, s, e, n],
            "query": {"eo:cloud_cover": {"lt": 30}, "platform": {"in": ["landsat-8", "landsat-9"]}},
            "sortby": [{"field": "properties.eo:cloud_cover", "direction": "asc"}],
            "limit": 1,
        }
        r = requests.post("https://planetarycomputer.microsoft.com/api/stac/v1/search",
                          json=body, timeout=40)
        feats = r.json().get("features", [])
        if not feats:
            return None
        ft = feats[0]
        assets = ft.get("assets", {})
        platform = ft.get("properties", {}).get("platform", "landsat-8")
        k = _constants_from_mtl(assets, platform)

        def pick(keys):
            for key in keys:
                a = assets.get(key)
                if a and a.get("href"):
                    return a["href"]
            return None
        href_t = pick(["lwir11", "B10", "thermal", "lwir"])
        href_r = pick(["red", "B4"])
        href_n = pick(["nir08", "nir", "B5"])
        if not (href_t and href_r and href_n):
            return None

        def read(href):
            with rasterio.open(_pc_sign(href)) as ds:
                bnds = transform_bounds("EPSG:4326", ds.crs, w, s, e, n)
                win = from_bounds(*bnds, transform=ds.transform)
                arr = ds.read(1, window=win, out_shape=(1, out, out),
                              boundless=True, fill_value=0).astype("float32")
                return arr, ds.window_transform(win), ds.crs
        b10, tf, crs = read(href_t)          # thermal grid defines the output
        red, _, _ = read(href_r)
        nir, _, _ = read(href_n)
        cel = compute_lst_celsius(b10, red, nir, k)
        # guard against all-NaN / unreasonable results
        finite = np.isfinite(cel)
        if finite.sum() < cel.size * 0.2:
            return None
        med = float(np.nanmedian(cel[finite]))
        if med < -30 or med > 80:
            return None
        return cel, tf, crs
    except Exception:
        return None
