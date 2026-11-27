<p align="center">
  <img src="assets/atlas-hero.png" alt="Atlas - Geo Intelligence" width="100%">
</p>

<h1 align="center">Atlas - Geo Intelligence</h1>

<p align="center"><strong>Explore · Discover · Understand</strong></p>

<p align="center">
  A local-first, free, keyless geo-intelligence assistant: a 3D globe, a voice-and-text assistant,
  and a set of geospatial tools that answer real questions about any place on Earth.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Free-no%20API%20key-76b900">
  <img src="https://img.shields.io/badge/Local--first-on%20device-2e9d3a">
  <img src="https://img.shields.io/badge/CesiumJS-3D%20Globe-2d9cdb">
  <img src="https://img.shields.io/badge/FastAPI-Backend-009688">
  <img src="https://img.shields.io/badge/city2graph-BSD--3-9b51e0">
  <img src="https://img.shields.io/badge/License-Apache%202.0-red">
</p>

---

**Ask about anywhere in plain language, by voice or text, and get the answer on the globe and aloud.**
Every data source is open and needs no paid key. The backend runs on your own machine.

---

## What Atlas does

| Page | What it answers |
|---|---|
| **Assistant** | Ask anything by voice or text; the globe flies there and the answer is drawn and spoken |
| **Discover** | A traveller's view of a city: famous places ranked by real popularity and connected into one graph (why each is known, the local language), how far you can get on foot or by road, and the public transport around it |
| **Detect** | What covers the ground: farmland, trees, built-up, water, around a point or a whole district |
| **Dams / Change** | How water or green cover changed between two years, from satellite |
| **Climate** | Climate Lens: a realistic 3D map where every cell of an area (state, district, city or locality) is scored for climate-action priority, with heat, sealing, greenery and people as drivers; click a cell to highlight it and zoom into the real ground |
| **About** | An in-app page describing Atlas and every feature, with each one's data sources |

Plus Hazards, Farming and Crops dashboards, and a Globe view with optional photorealistic 3D.

---

## Newest feature

### Climate — Climate Lens

A realistic 3D map (CesiumJS: satellite imagery, with world terrain and 3D buildings when a free Cesium
ion token is present). Type a place at any level and Atlas covers the whole of it: a state gets coarse
cells across every district, a district gets cells across the district, a city or locality gets fine
cells. Each cell is scored 0–100 for climate-action priority and draped on the ground as a coloured tile.

Switch the layer (priority, heat, sealed ground, greenery, people) from the top. Pick a **square** or
**circle** footprint, and set the coverage to **5 km**, **10 km**, or the **full** district/admin area.
**Click a cell** and three things happen: a readout shows its score, its five drivers (heat exposure,
impervious surface, vegetation deficit, population exposure, social vulnerability), key statistics and
the cell's real place name (reverse-geocoded); the camera frames that patch from above; and the patch
is marked with a glowing border while its colour fill is lifted, so you see the real ground inside it. The spread across the whole area sits in the bottom
ribbon, and the headline names the place and the data sources.

**Data, all free and keyless:**
- Greenery, tree canopy and sealed ground: **ESA WorldCover 10 m** (CC BY 4.0) — measured.
- Surface temperature (heat): the **Landsat Collection 2 Level-2** surface-temperature product, read from **Microsoft Planetary Computer** (open, keyless, no AWS). USGS already applies the full LST workflow and atmospheric correction to make this product, so it is more accurate than a manual single-channel LST. Falls back to a transparent estimate. The panel tags which was used (measured / estimated). The raw single-channel workflow needs Landsat Level-1 (AWS-only); its code is kept in `backend/geo_lst.py` for reference.
- Population: a transparent estimate from built-up density (a free population grid can be wired later).
- Place names and extent: **Nominatim** (OpenStreetMap).

No paid data is used. The panel marks each driver as **measured** or **estimated**.

---

## The principle

- **Free.** No feature needs a paid API key. The only token is an optional free Cesium ion one, which
  adds 3D terrain and buildings to the globe and the Climate map. Everything else is keyless.
- **Local-first.** Speech, language and voice run on your own machine.
- **People easily understand.** Every answer is one plain sentence, a few figures, and a clear picture
  on the globe, plus honest limits stated in the product.

---

## Run it

```bash
# Backend
cd backend
pip install -r requirements.txt
python server.py            # REST + WebSocket

# Frontend
cd frontend
npm install
npm run dev                 # Vite dev server, or: npm run build
```

Or: `docker-compose up` from the project root.

Notes:
- After changing a backend module, restart `server.py`.
- After changing a static script (e.g. `change-tool.js`) or a tool page, hard-refresh the browser.

---

## Keys (optional)

**Atlas runs with no API key.** The globe and the Climate map use a keyless Esri satellite base, and
every data source is free and keyless. You can clone and run it as-is.

The only optional token is a free **Cesium ion** one. It adds 3D terrain and buildings to the globe and
the Climate map. Without it, those still work as a satellite view. To add it:

1. Create a free account at [ion.cesium.com](https://ion.cesium.com).
2. Open **Access Tokens** and copy the default token (or make a new one).
3. In the `frontend/` folder, copy the template and paste your token:
   ```bash
   cd frontend
   cp config.example.js config.js
   ```
   Then edit `config.js`:
   ```javascript
   window.ATLAS_ION_TOKEN = 'paste-your-cesium-ion-token-here';
   ```
4. Hard-refresh the browser. The globe and Climate map now show 3D terrain and buildings.

`config.js` is gitignored, so your token is never committed. `config.example.js` is the committed
template. Nothing else needs a key.

---

## Data sources (all free)

OpenStreetMap / Overpass · Nominatim · Wikipedia (geosearch, pageviews, extracts) · Wikidata ·
ESA WorldCover · Sentinel-2 (Earth Search STAC) · Landsat Collection 2 (L1 + L2) · Microsoft Planetary Computer · OSRM ·
Esri World Imagery basemap · Open-Meteo · USGS. Full detail is in the docs/ folder (kept local, not published).

---

<p align="center">
  Part of the <strong>Ant Intelligence</strong> ecosystem · built as independent applied AI research and engineering through <strong>Arikizui Lab</strong>.
</p>
