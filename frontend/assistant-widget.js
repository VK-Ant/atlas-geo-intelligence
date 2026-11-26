/* Atlas shared assistant widget.
 * A compact, fully free, keyless assistant for the tool pages.
 * - Ask any place or question (type, or mic via the browser's free speech API).
 * - Flies the page's globe to the place (when a Cesium viewer is provided).
 * - Shows location details: name, latitude, longitude, country/region, weather,
 *   and a short description.
 * - Click anywhere on the globe to identify that spot (reverse geocoding).
 * - Speaks the answer with the browser's free voice.
 *
 * No backend, no API keys. Data: OpenStreetMap (Nominatim + Photon), Open-Meteo,
 * Wikipedia. Voice: the browser Web Speech API (free).
 *
 * Usage on a page:
 *   <script src="assistant-widget.js"></script>
 *   AtlasAssistant.init({ Cesium: window.Cesium, viewer: viewer });   // viewer optional
 */
(function () {
  const geoCache = new Map();
  // Optional free upgrade: paste a Cesium ion token (ion.cesium.com, free tier)
  // to turn on 3D terrain so hills and valleys get real height. Leave blank to
  // keep the flat globe. One token covers every page.
  window.ATLAS_ION_TOKEN = window.ATLAS_ION_TOKEN || '';

  async function fetchJson(url, tries = 2) {
    for (let i = 0; i < tries; i++) {
      try { const r = await fetch(url); if (r.ok) return await r.json(); } catch (e) {}
      await new Promise(res => setTimeout(res, 350));
    }
    return null;
  }

  async function geocode(q) {
    const key = q.toLowerCase().trim();
    if (geoCache.has(key)) return geoCache.get(key);
    // Primary: Nominatim
    let d = await fetchJson('https://nominatim.openstreetmap.org/search?format=json&limit=1&addressdetails=1&q=' + encodeURIComponent(q));
    let out = null;
    if (d && d.length) {
      const h = d[0];
      out = { lat: +h.lat, lon: +h.lon, bbox: h.boundingbox, name: h.display_name, address: h.address || {} };
    } else {
      // Backup: Photon
      const p = await fetchJson('https://photon.komoot.io/api/?q=' + encodeURIComponent(q) + '&limit=1');
      if (p && p.features && p.features.length) {
        const f = p.features[0], c = f.geometry.coordinates, pr = f.properties || {};
        out = { lat: c[1], lon: c[0], bbox: null,
          name: [pr.name, pr.city, pr.state, pr.country].filter(Boolean).join(', '),
          address: { country: pr.country, state: pr.state, city: pr.city } };
      }
    }
    if (out) geoCache.set(key, out);
    return out;
  }

  async function reverseGeocode(lat, lon) {
    const d = await fetchJson('https://nominatim.openstreetmap.org/reverse?format=json&addressdetails=1&lat=' + lat + '&lon=' + lon);
    if (d && d.display_name) return { name: d.display_name, address: d.address || {} };
    return null;
  }

  async function getWeather(lat, lon) {
    const d = await fetchJson('https://api.open-meteo.com/v1/forecast?latitude=' + lat + '&longitude=' + lon +
      '&current=temperature_2m,relative_humidity_2m,wind_speed_10m,weather_code');
    if (!d || !d.current) return null;
    return d.current;
  }

  const WMO = { 0:'Clear', 1:'Mainly clear', 2:'Partly cloudy', 3:'Overcast', 45:'Fog', 48:'Fog',
    51:'Light drizzle', 53:'Drizzle', 55:'Heavy drizzle', 61:'Light rain', 63:'Rain', 65:'Heavy rain',
    71:'Light snow', 73:'Snow', 75:'Heavy snow', 80:'Showers', 81:'Showers', 82:'Heavy showers',
    95:'Thunderstorm', 96:'Thunderstorm', 99:'Thunderstorm' };

  async function getInfo(q) {
    const d = await fetchJson('https://en.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=' +
      encodeURIComponent(q) + '&gsrlimit=1&prop=pageimages|extracts&piprop=thumbnail&pithumbsize=360&exintro&explaintext&exsentences=2&format=json&origin=*');
    try {
      const pages = d.query.pages, pg = pages[Object.keys(pages)[0]];
      return { extract: pg.extract || '', thumb: pg.thumbnail ? pg.thumbnail.source : '' };
    } catch (e) { return { extract: '', thumb: '' }; }
  }

  function heightFromBbox(bbox, lat) {
    try {
      const s = +bbox[0], n = +bbox[1], w = +bbox[2], e = +bbox[3];
      const latM = Math.abs(n - s) * 111000;
      const lonM = Math.abs(e - w) * 111000 * Math.cos(lat * Math.PI / 180);
      let span = Math.max(latM, lonM, 200), h = span * 0.85;
      if (span < 55000) h = Math.min(h, 14000);
      return Math.min(Math.max(h, 450), 6000000);
    } catch (e) { return 60000; }
  }

  const W = {
    Cesium: null, viewer: null, marker: null, lang: 'en-IN',
    speaking: false, amp: 0, canvas: null, ctx: null,

    init(opts) {
      opts = opts || {};
      this.Cesium = opts.Cesium || window.Cesium || null;
      this.viewer = opts.viewer || null;
      this.side = opts.side === 'right' ? 'right' : 'left';
      this.onRealistic = opts.onRealistic || null;
      this.buildUI();
      this.startAvatar();
      if (this.viewer && this.Cesium) {
        this.hookGlobeClick();
        if (window.ATLAS_ION_TOKEN) this.enableTerrain();
        // Pages with no flat overlays can start in realistic 3D.
        if (opts.realistic && window.ATLAS_ION_TOKEN) this.toggleRealistic();
      }
    },

    async enableTerrain() {
      try {
        const C = this.Cesium;
        C.Ion.defaultAccessToken = window.ATLAS_ION_TOKEN;
        this.viewer.terrainProvider = await C.createWorldTerrainAsync({ requestVertexNormals: true });
      } catch (e) { console.warn('[Atlas] 3D terrain unavailable:', e.message); }
    },

    buildUI() {
      const el = document.createElement('div');
      el.id = 'atlas-assistant';
      el.innerHTML =
        '<div class="aa-av"><canvas id="aa-canvas" width="128" height="128"></canvas></div>' +
        '<div class="aa-body">' +
          '<div class="aa-row">' +
            '<input id="aa-in" placeholder="Ask a place, e.g. Madurai Meenakshi temple" autocomplete="off"/>' +
            '<select id="aa-lang" title="Voice language"><option value="en-IN">EN</option><option value="ta-IN">தமிழ்</option></select>' +
            '<button id="aa-mic" title="Speak">\u{1F3A4}</button>' +
            '<button id="aa-go">Go</button>' +
          '</div>' +
          '<div class="aa-row2"><button id="aa-real">Realistic 3D: off</button></div>' +
          '<div class="aa-row2"><button id="aa-bld">Show 3D buildings</button>' +
            '<select id="aa-layer" title="Identify areas in the current view">' +
              '<option value="">Identify...</option>' +
              '<option value="farmland">Farming land</option>' +
              '<option value="college">Colleges</option>' +
              '<option value="aerospace">Aerospace</option>' +
            '</select></div>' +
          '<div class="aa-row2" id="aa-chg">' +
            '<select id="aa-chg-layer" title="What to compare"><option value="water">Water</option><option value="green">Green cover</option></select>' +
            '<select id="aa-chg-a" title="Earlier year"></select>' +
            '<select id="aa-chg-b" title="Later year"></select>' +
            '<button id="aa-chg-go">What changed?</button>' +
          '</div>' +
          '<div id="aa-card" class="aa-card"></div>' +
          '<div class="aa-hint">Tip: click anywhere on the map to identify that place.</div>' +
        '</div>';
      document.body.appendChild(el);
      if (this.side === 'right') { el.style.left = 'auto'; el.style.right = '12px'; }
      if (!this.viewer) el.style.width = '300px';   // compact on pages without a globe

      const css = document.createElement('style');
      css.textContent =
        '#atlas-assistant{position:fixed;left:12px;bottom:12px;z-index:70;width:360px;max-width:calc(100vw - 24px);' +
          'background:rgba(10,14,10,.94);border:1px solid #2a3024;border-radius:14px;padding:10px;display:flex;gap:10px;' +
          'font-family:system-ui,sans-serif;color:#e7efe7;box-shadow:0 8px 30px rgba(0,0,0,.45);}' +
        '#atlas-assistant .aa-av{flex:0 0 58px;}' +
        '#aa-canvas{width:58px;height:58px;}' +
        '#atlas-assistant .aa-body{flex:1;min-width:0;}' +
        '#atlas-assistant .aa-row{display:flex;gap:5px;align-items:center;}' +
        '#aa-in{flex:1;min-width:0;background:#0a0c08;border:1px solid #2a3024;color:#fff;border-radius:8px;padding:7px 9px;font-size:13px;outline:none;}' +
        '#aa-in:focus{border-color:#76b900;}' +
        '#aa-lang{background:#0a0c08;color:#9ab07a;border:1px solid #2a3024;border-radius:8px;padding:6px 4px;font-size:12px;}' +
        '#aa-mic,#aa-go{border:none;border-radius:8px;cursor:pointer;font-weight:700;font-size:13px;padding:7px 10px;}' +
        '#aa-mic{background:#0e120e;border:1px solid #2a3024;}' +
        '#aa-mic.rec{background:#e8402f;}' +
        '#aa-go{background:#76b900;color:#0a0c08;}' +
        '#atlas-assistant .aa-card{margin-top:8px;font-size:12.5px;line-height:1.45;display:none;max-height:44vh;overflow:auto;}' +
        '#aa-chg select{background:#0e120e;border:1px solid #2a3024;color:#9ab07a;border-radius:8px;padding:6px 3px;font-size:11.5px;min-width:0;}' +
        '#aa-chg-go{background:#3a9bd9;color:#06121c;border:none;border-radius:8px;padding:6px 9px;font-size:12px;font-weight:700;cursor:pointer;flex:1;white-space:nowrap;}' +
        '#atlas-assistant .aa-card.show{display:block;}' +
        '#atlas-assistant .aa-card img{width:100%;max-height:120px;object-fit:cover;border-radius:8px;margin-bottom:6px;}' +
        '#atlas-assistant .aa-name{font-weight:700;font-size:13.5px;color:#fff;}' +
        '#atlas-assistant .aa-ll{color:#9ab07a;font-size:11.5px;margin:3px 0;}' +
        '#atlas-assistant .aa-w{color:#cfe8b0;font-size:12px;margin:3px 0;}' +
        '#atlas-assistant .aa-desc{color:#c3cdbb;margin-top:4px;}' +
        '#atlas-assistant .aa-row2{margin-top:6px;display:flex;gap:5px;}' +
        '#aa-bld{background:#0e120e;border:1px solid #2a3024;color:#9ab07a;border-radius:8px;padding:6px 11px;font-size:12px;cursor:pointer;flex:1;}' +
        '#aa-bld:hover{border-color:#76b900;}' +
        '#aa-real{background:#0e120e;border:1px solid #2a3024;color:#9ab07a;border-radius:8px;padding:6px 11px;font-size:12px;cursor:pointer;flex:1;}' +
        '#aa-real:hover{border-color:#76b900;}' +
        '#aa-layer{background:#0e120e;border:1px solid #2a3024;color:#9ab07a;border-radius:8px;padding:6px 6px;font-size:12px;cursor:pointer;}' +
        '#atlas-assistant .aa-hint{color:#6f8456;font-size:10.5px;margin-top:7px;}';
      document.head.appendChild(css);

      this.canvas = document.getElementById('aa-canvas');
      this.ctx = this.canvas.getContext('2d');
      const go = () => this.ask(document.getElementById('aa-in').value);
      document.getElementById('aa-go').onclick = go;
      document.getElementById('aa-in').addEventListener('keydown', e => { if (e.key === 'Enter') go(); });
      document.getElementById('aa-lang').onchange = e => { this.lang = e.target.value; };
      document.getElementById('aa-mic').onclick = () => this.listen();
      const bld = document.getElementById('aa-bld');
      const lay = document.getElementById('aa-layer');
      // "What changed?" controls (needs change-tool.js and the local backend).
      const chg = document.getElementById('aa-chg');
      if (!window.AtlasChange) chg.style.display = 'none';
      else {
        const ya = document.getElementById('aa-chg-a'), yb = document.getElementById('aa-chg-b');
        for (let y = AtlasChange.THIS_YEAR; y >= AtlasChange.FIRST_YEAR; y--) {
          ya.add(new Option(y, y)); yb.add(new Option(y, y));
        }
        ya.value = AtlasChange.THIS_YEAR - 5; yb.value = AtlasChange.THIS_YEAR;
        document.getElementById('aa-chg-go').onclick = () => this.askChange({
          layer: document.getElementById('aa-chg-layer').value, yearA: +ya.value, yearB: +yb.value, place: null });
      }
      const real = document.getElementById('aa-real');
      if (!this.viewer || !window.ATLAS_ION_TOKEN) real.style.display = 'none';
      else real.onclick = () => this.toggleRealistic();
      if (!this.viewer) { bld.style.display = 'none'; lay.style.display = 'none'; }
      else {
        bld.onclick = () => this.toggleBuildings();
        lay.onchange = (e) => { if (e.target.value) this.showLayer(e.target.value); };
      }
    },

    // ---- Identify areas from OpenStreetMap in the current view (free, keyless).
    // Farmland is drawn as green fields; colleges and aerospace sites as pins.
    // It covers the current view, not all of India at once (Overpass refuses
    // huge areas), so zoom to a district, then pick a layer. ----
    async showLayer(cat) {
      this.clearOverlays();
      this.card('<div class="aa-desc">Finding ' + cat + ' in this area...</div>');
      let n = await this.loadOverlay(cat);
      // If the view is too wide, zoom to the last place (or the view centre)
      // at district level and try again, so the user does not have to zoom by hand.
      if (n === -1) {
        this.card('<div class="aa-desc">Zooming in to scan for ' + cat + '...</div>');
        this.zoomToDistrict();
        await new Promise(r => setTimeout(r, 300));
        n = await this.loadOverlay(cat);
      }
      if (n === -1) this.card('<div class="aa-desc">Zoom into a city first, then pick the layer again.</div>');
      else if (n === 0) this.card('<div class="aa-desc">No ' + cat + ' mapped in this area yet. Try a nearby town.</div>');
      else this.card('<div class="aa-name">' + n + ' ' + cat + ' found</div><div class="aa-desc">Highlighted on the map. Click any one to see what it is.</div>');
    },

    // Jump (instantly) to a district-level top-down view, centred on the last
    // place searched, or the current view centre, so an area scan can run.
    zoomToDistrict() {
      const C = this.Cesium, v = this.viewer;
      if (!v || !C) return;
      let lat, lon;
      if (this._lastLatLon) { lat = this._lastLatLon.lat; lon = this._lastLatLon.lon; }
      else {
        const r = v.camera.computeViewRectangle(v.scene.globe.ellipsoid);
        if (!r) return;
        lat = C.Math.toDegrees((r.north + r.south) / 2);
        lon = C.Math.toDegrees((r.east + r.west) / 2);
      }
      v.camera.setView({
        destination: C.Cartesian3.fromDegrees(lon, lat, 22000),
        orientation: { heading: 0, pitch: C.Math.toRadians(-90), roll: 0 },
      });
    },

    clearOverlays() {
      if (this._overlays) this._overlays.forEach(e => this.viewer.entities.remove(e));
      this._overlays = [];
    },

    // Show a clear card for a clicked identified item, so people can tell at a
    // glance what it is. Named places also get a short Wikipedia description.
    async showEntityInfo(meta) {
      const LABELS = { farmland: 'Farming land', college: 'College / University', aerospace: 'Aerospace / Space site', building: 'Building' };
      const label = LABELS[meta.category] || 'Place';
      const coord = (meta.lat != null) ? 'Lat ' + meta.lat.toFixed(4) + ', Lon ' + meta.lon.toFixed(4) : '';
      let html = '<div class="aa-name">' + (meta.name || label) + '</div>' +
        '<div class="aa-ll">' + label + (coord ? ' &middot; ' + coord : '') + '</div>';
      if (meta.extra) html += '<div class="aa-w">' + meta.extra + '</div>';
      this.card(html);
      this.speak(meta.name || label);
      // Enrich named colleges and aerospace sites with a photo and description.
      if (meta.name && (meta.category === 'college' || meta.category === 'aerospace')) {
        const info = await getInfo(meta.name);
        if (info && (info.extract || info.thumb)) {
          let e = '';
          if (info.thumb) e += '<img src="' + info.thumb + '" alt=""/>';
          e += '<div class="aa-name">' + meta.name + '</div>' +
            '<div class="aa-ll">' + label + (coord ? ' &middot; ' + coord : '') + '</div>';
          if (info.extract) e += '<div class="aa-desc">' + info.extract + '</div>';
          this.card(e);
        }
      }
    },

    async loadOverlay(cat) {
      const C = this.Cesium, v = this.viewer;
      if (!v || !C) return -1;
      const rect = v.camera.computeViewRectangle(v.scene.globe.ellipsoid);
      if (!rect) return -1;
      const s = C.Math.toDegrees(rect.south), w = C.Math.toDegrees(rect.west);
      const n = C.Math.toDegrees(rect.north), e = C.Math.toDegrees(rect.east);
      if ((n - s) > 0.6 || (e - w) > 0.6) return -1;
      const bbox = s + ',' + w + ',' + n + ',' + e;
      let q, isPoly = false;
      if (cat === 'farmland') {
        isPoly = true;
        q = '[out:json][timeout:25];(way["landuse"="farmland"](' + bbox + ');relation["landuse"="farmland"](' + bbox + '););out geom;';
      } else if (cat === 'college') {
        q = '[out:json][timeout:25];(node["amenity"~"college|university"](' + bbox + ');way["amenity"~"college|university"](' + bbox + '););out center;';
      } else { // aerospace: name-based (ISRO, aeronautics, space) plus airfields
        q = '[out:json][timeout:25];(node["name"~"aerospace|aeronautic|ISRO|space centre|space center|space station",i](' + bbox + ');' +
          'way["name"~"aerospace|aeronautic|ISRO|space centre|space center",i](' + bbox + ');' +
          'way["aeroway"="aerodrome"](' + bbox + '););out center;';
      }
      const d = await fetchJson('https://overpass-api.de/api/interpreter?data=' + encodeURIComponent(q), 1);
      if (!d || !d.elements) return 0;
      this._overlays = this._overlays || [];
      let count = 0;
      d.elements.forEach(el => {
        if (isPoly) {
          if (!el.geometry || el.geometry.length < 3) return;
          const positions = el.geometry.map(p => C.Cartesian3.fromDegrees(p.lon, p.lat));
          let clat = 0, clon = 0;
          el.geometry.forEach(p => { clat += p.lat; clon += p.lon; });
          clat /= el.geometry.length; clon /= el.geometry.length;
          const ent = v.entities.add({
            polygon: {
              hierarchy: positions,
              material: C.Color.fromCssColorString('#7ac943').withAlpha(0.35),
              outline: true, outlineColor: C.Color.fromCssColorString('#4e8b1e'),
            },
          });
          ent._atlas = { category: 'farmland', name: (el.tags && el.tags.name) || null, lat: clat, lon: clon };
          this._overlays.push(ent);
          count++;
        } else {
          const lat = el.lat != null ? el.lat : (el.center && el.center.lat);
          const lon = el.lon != null ? el.lon : (el.center && el.center.lon);
          if (lat == null || lon == null) return;
          const nm = (el.tags && el.tags.name) || cat;
          const col = cat === 'college' ? '#3a9bd9' : '#e86f2f';
          const ent = v.entities.add({
            position: C.Cartesian3.fromDegrees(lon, lat),
            point: { pixelSize: 9, color: C.Color.fromCssColorString(col), outlineColor: C.Color.WHITE, outlineWidth: 1, heightReference: C.HeightReference.CLAMP_TO_GROUND },
            label: {
              text: nm, font: '11px sans-serif', fillColor: C.Color.WHITE, showBackground: true,
              backgroundColor: C.Color.fromCssColorString('rgba(10,14,10,.75)'),
              pixelOffset: new C.Cartesian2(0, -14), scale: 0.85,
              heightReference: C.HeightReference.CLAMP_TO_GROUND,
              distanceDisplayCondition: new C.DistanceDisplayCondition(0, 8.0e6),
            },
          });
          ent._atlas = { category: cat, name: (el.tags && el.tags.name) || null, lat, lon };
          this._overlays.push(ent);
          count++;
        }
      });
      return count;
    },

    // ---- Realistic 3D: Google Photorealistic 3D Tiles through the free
    // Cesium ion token (asset 2275207, non-commercial). Off by default on the
    // tool pages because flat overlays (rain radar, farmland, grey buildings)
    // are drawn on the plain globe, which is hidden while this is on. ----
    async toggleRealistic() {
      const C = this.Cesium, v = this.viewer, btn = document.getElementById('aa-real');
      if (this._real) {
        v.scene.primitives.remove(this._real); this._real = null;
        v.scene.globe.show = true; btn.textContent = 'Realistic 3D: off'; btn.style.color = '#9ab07a';
        if (this.onRealistic) this.onRealistic(false);
        return;
      }
      btn.textContent = 'Realistic 3D: loading...';
      try {
        C.Ion.defaultAccessToken = window.ATLAS_ION_TOKEN;
        this._real = await C.Cesium3DTileset.fromIonAssetId(2275207);
        v.scene.primitives.add(this._real);
        v.scene.globe.show = false;
        btn.textContent = 'Realistic 3D: on'; btn.style.color = '#76b900';
        if (this.onRealistic) this.onRealistic(true);
      } catch (e) {
        this._real = null;
        btn.textContent = 'Realistic 3D: unavailable';
        console.warn('[Atlas] Realistic 3D unavailable:', e.message);
      }
    },

    // ---- OSM 3D buildings: free, keyless. Queries Overpass for buildings in
    // the current view and extrudes their footprints into grey blocks. Works
    // best zoomed into a town or neighbourhood (Overpass limits large areas). ----
    async toggleBuildings() {
      const btn = document.getElementById('aa-bld');
      if (this._buildings && this._buildings.length) { this.clearBuildings(); btn.textContent = 'Show 3D buildings'; return; }
      btn.textContent = 'Loading buildings...';
      const n = await this.loadBuildings();
      if (n === -1) btn.textContent = 'Too far out. Zoom into a city, then click';
      else if (n === 0) btn.textContent = 'No OSM buildings found here';
      else btn.textContent = 'Hide 3D buildings (' + n + ')';
    },

    clearBuildings() {
      if (this._buildings) this._buildings.forEach(e => this.viewer.entities.remove(e));
      this._buildings = [];
    },

    async loadBuildings() {
      const C = this.Cesium, v = this.viewer;
      if (!v || !C) return 0;
      const rect = v.camera.computeViewRectangle(v.scene.globe.ellipsoid);
      if (!rect) return -1;
      const s = C.Math.toDegrees(rect.south), w = C.Math.toDegrees(rect.west);
      const n = C.Math.toDegrees(rect.north), e = C.Math.toDegrees(rect.east);
      // Guard: Overpass refuses very large areas, and extruding thousands of
      // buildings is slow. Only load when zoomed in to roughly town scale.
      // -1 means "too far out" so the UI can tell the user to zoom in.
      if ((n - s) > 0.15 || (e - w) > 0.15) return -1;
      const q = '[out:json][timeout:25];(way["building"](' + s + ',' + w + ',' + n + ',' + e + ');' +
        'relation["building"](' + s + ',' + w + ',' + n + ',' + e + '););out geom;';
      const d = await fetchJson('https://overpass-api.de/api/interpreter?data=' + encodeURIComponent(q), 1);
      if (!d || !d.elements) return 0;
      this._buildings = this._buildings || [];
      let count = 0;
      d.elements.forEach(el => {
        const g = el.geometry;
        if (!g || g.length < 3) return;
        const positions = g.map(p => C.Cartesian3.fromDegrees(p.lon, p.lat));
        const tags = el.tags || {};
        let h = parseFloat(tags.height);
        if ((!h || isNaN(h)) && tags['building:levels']) h = parseFloat(tags['building:levels']) * 3;
        if (!h || isNaN(h)) h = 8;   // default storey height when untagged
        let clat = 0, clon = 0;
        g.forEach(p => { clat += p.lat; clon += p.lon; });
        clat /= g.length; clon /= g.length;
        const ent = v.entities.add({
          polygon: {
            hierarchy: positions, extrudedHeight: h, closeTop: true,
            material: C.Color.fromCssColorString('#aab4bd').withAlpha(0.92),
            outline: true, outlineColor: C.Color.fromCssColorString('#39404a'),
          },
        });
        ent._atlas = { category: 'building', name: tags.name || null, lat: clat, lon: clon, extra: 'About ' + Math.round(h) + ' m tall' };
        this._buildings.push(ent); count++;
      });
      return count;
    },

    // ---- compact glow avatar ----
    startAvatar() {
      const c = this.ctx, cv = this.canvas, cx = 64, cy = 64;
      const draw = () => {
        this.amp += ((this.speaking ? 1 : 0.18) - this.amp) * 0.08;
        const t = Date.now() / 1000;
        c.clearRect(0, 0, cv.width, cv.height);
        for (let i = 3; i >= 0; i--) {
          const r = 20 + i * 8 + Math.sin(t * 2 + i) * 4 * (0.4 + this.amp);
          const a = (0.10 + this.amp * 0.22) * (1 - i * 0.18);
          const g = c.createRadialGradient(cx, cy, r * 0.3, cx, cy, r);
          g.addColorStop(0, 'rgba(118,185,0,' + a + ')');
          g.addColorStop(1, 'rgba(118,185,0,0)');
          c.fillStyle = g; c.beginPath(); c.arc(cx, cy, r, 0, 7); c.fill();
        }
        c.fillStyle = 'rgba(180,230,90,' + (0.7 + this.amp * 0.3) + ')';
        c.beginPath(); c.arc(cx, cy, 11 + this.amp * 5, 0, 7); c.fill();
        requestAnimationFrame(draw);
      };
      draw();
    },

    speak(text) {
      try {
        window.speechSynthesis.cancel();
        const u = new SpeechSynthesisUtterance(text);
        u.lang = this.lang;
        u.onstart = () => { this.speaking = true; };
        u.onend = () => { this.speaking = false; };
        window.speechSynthesis.speak(u);
      } catch (e) {}
    },

    listen() {
      const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      const mic = document.getElementById('aa-mic');
      if (!SR) { this.card('<div class="aa-desc">Voice input is not supported in this browser. Please type instead.</div>'); return; }
      const rec = new SR();
      rec.lang = this.lang; rec.interimResults = false; rec.maxAlternatives = 1;
      mic.classList.add('rec');
      rec.onresult = e => {
        const txt = e.results[0][0].transcript;
        document.getElementById('aa-in').value = txt;
        this.ask(txt);
      };
      rec.onend = () => mic.classList.remove('rec');
      rec.onerror = () => mic.classList.remove('rec');
      rec.start();
    },

    card(html) {
      const el = document.getElementById('aa-card');
      el.className = 'aa-card show'; el.innerHTML = html;
    },

    // Detect "lat, lon" (or "lat lon") so a user can jump to exact coordinates.
    parseCoords(q) {
      const m = q.match(/^\s*(-?\d{1,2}(?:\.\d+)?)\s*[,\s]\s*(-?\d{1,3}(?:\.\d+)?)\s*$/);
      if (!m) return null;
      const lat = parseFloat(m[1]), lon = parseFloat(m[2]);
      if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
      return { lat, lon };
    },

    async goToCoords(lat, lon) {
      this.card('<div class="aa-ll">Lat ' + lat.toFixed(4) + ', Lon ' + lon.toFixed(4) + '</div><div class="aa-desc">Going to these coordinates...</div>');
      this._lastLatLon = { lat, lon };
      if (this.viewer && this.Cesium) {
        this.dropPin(lat, lon, '');
        this.viewer.camera.flyTo({
          destination: this.Cesium.Cartesian3.fromDegrees(lon, lat, 12000),
          orientation: { heading: 0, pitch: this.Cesium.Math.toRadians(-55), roll: 0 }, duration: 2.2,
        });
      }
      const r = await reverseGeocode(lat, lon);
      const name = r ? r.name.split(',').slice(0, 3).join(', ') : 'That location';
      const region = r ? this.placeLine(r.address) : '';
      const w = await getWeather(lat, lon);
      let html = '<div class="aa-name">' + name + '</div>' +
        '<div class="aa-ll">Lat ' + lat.toFixed(4) + ', Lon ' + lon.toFixed(4) + (region ? ' &middot; ' + region : '') + '</div>';
      if (w) html += '<div class="aa-w">' + Math.round(w.temperature_2m) + '°C, ' + (WMO[w.weather_code] || '') +
        ' &middot; humidity ' + w.relative_humidity_2m + '% &middot; wind ' + Math.round(w.wind_speed_10m) + ' km/h</div>';
      this.card(html);
      this.speak(r ? name.split(',')[0] : 'Here are your coordinates.');
    },

    // Agentic step: resolve the place, run the satellite comparison on the
    // backend, drape the result on the globe and explain it.
    async askChange(ch) {
      let lat, lon, name = ch.place || '';
      if (ch.place) {
        this.card('<div class="aa-desc">Finding ' + ch.place + '...</div>');
        const g = await geocode(ch.place);
        if (!g) { this.card('<div class="aa-desc">I could not find "' + ch.place + '". Try a nearby town.</div>'); return; }
        lat = g.lat; lon = g.lon; name = (g.name || ch.place).split(',')[0];
        this._lastLatLon = { lat, lon };
      } else if (this._lastLatLon) {
        lat = this._lastLatLon.lat; lon = this._lastLatLon.lon;
      } else if (this.viewer && this.Cesium) {
        const r = this.viewer.camera.computeViewRectangle(this.viewer.scene.globe.ellipsoid);
        if (r && (r.north - r.south) < 0.05) {   // only trust the view centre when zoomed in
          lat = this.Cesium.Math.toDegrees((r.north + r.south) / 2); lon = this.Cesium.Math.toDegrees((r.east + r.west) / 2);
        }
      }
      if (lat == null) { this.card('<div class="aa-desc">Search a place first, then ask what changed there.</div>'); return; }
      const what = ch.layer === 'water' ? 'water' : 'green cover';
      this.card('<div class="aa-desc">Comparing ' + what + ' in ' + ch.yearA + ' and ' + ch.yearB +
        ' from satellite images. This takes about 20 seconds...</div>');
      const res = await AtlasChange.run({ lat, lon, layer: ch.layer, yearA: ch.yearA, yearB: ch.yearB, place: name });
      this.card(AtlasChange.html(res));
      if (res.ok) { AtlasChange.draw(this.viewer, this.Cesium, res); this.speak(res.sentence); }
    },

    // "What is the land use around X?": measure farmland, trees, built-up and
    // water around the place and colour the globe.
    // "How far can I walk from here in 10 minutes?": street graph + reachable area.
    async askReach(q) {
      let lat, lon, name = q.place || '';
      if (q.place) {
        this.card('<div class="aa-desc">Finding ' + q.place + '...</div>');
        const g = await geocode(q.place);
        if (!g) { this.card('<div class="aa-desc">I could not find "' + q.place + '". Try a nearby town.</div>'); return; }
        lat = g.lat; lon = g.lon; name = (g.name || q.place).split(',')[0]; this._lastLatLon = { lat, lon }; this._lastLabel = name;
      } else if (this._lastLatLon) { lat = this._lastLatLon.lat; lon = this._lastLatLon.lon; }
      if (lat == null) { this.card('<div class="aa-desc">Search a place first, then ask how far you can get from there.</div>'); return; }
      this.card('<div class="aa-desc">Building the street graph and measuring the reach ' + (q.mode === 'drive' ? 'by road' : 'on foot') + '...</div>');
      const res = await AtlasReach.run({ lat, lon, minutes: q.minutes, mode: q.mode, place: name });
      this.card(AtlasReach.html(res));
      if (res.ok) { AtlasReach.draw(this.viewer, this.Cesium, res, true); this.speak(res.sentence); }
    },

    // "What public transport is there here?": buses, trams, trains and metro.
    // "Famous places in X": the destinations graph (Wikipedia + city2graph).
    async askPlaces(q) {
      let lat, lon, name = q.place || '';
      if (q.place) {
        this.card('<div class="aa-desc">Finding ' + q.place + '...</div>');
        const g = await geocode(q.place);
        if (!g) { this.card('<div class="aa-desc">I could not find "' + q.place + '". Try a nearby town.</div>'); return; }
        lat = g.lat; lon = g.lon; name = (g.name || q.place).split(',')[0]; this._lastLatLon = { lat, lon }; this._lastLabel = name;
      } else if (this._lastLatLon) { lat = this._lastLatLon.lat; lon = this._lastLatLon.lon; }
      if (lat == null) { this.card('<div class="aa-desc">Search a place first.</div>'); return; }
      this.card('<div class="aa-desc">Finding the famous places around ' + name + ' and connecting them...</div>');
      const res = await AtlasPlaces.run({ lat, lon, radius_m: q.radius_m || 10000, place: name });
      this.card(AtlasPlaces.html(res));
      if (res.ok) { if (window.AtlasClearAll) AtlasClearAll(this.viewer, 'places'); AtlasPlaces.draw(this.viewer, this.Cesium, res, true); this.speak(res.sentence); }
      else { this.speak(res.message || 'I could not load the places here.'); }
    },

    async askTransit(q) {
      let lat, lon, name = q.place || '';
      if (q.place) {
        this.card('<div class="aa-desc">Finding ' + q.place + '...</div>');
        const g = await geocode(q.place);
        if (!g) { this.card('<div class="aa-desc">I could not find "' + q.place + '". Try a nearby town.</div>'); return; }
        lat = g.lat; lon = g.lon; name = (g.name || q.place).split(',')[0]; this._lastLatLon = { lat, lon }; this._lastLabel = name;
      } else if (this._lastLatLon) { lat = this._lastLatLon.lat; lon = this._lastLatLon.lon; }
      if (lat == null) { this.card('<div class="aa-desc">Search a place first, then ask what public transport runs there.</div>'); return; }
      this.card('<div class="aa-desc">Pulling the buses, trams and trains around ' + name + ' from OpenStreetMap...</div>');
      const res = await AtlasTransit.run({ lat, lon, radius_m: q.radius_m || 3000, place: name });
      this.card(AtlasTransit.html(res));
      if (res.ok) { AtlasTransit.draw(this.viewer, this.Cesium, res, true); this.speak(res.sentence); }
      else { this.speak(res.message || 'I could not load the public transport here.'); }
    },

    async askLand(q) {
      // Whole-district scan: the backend resolves the boundary from the name.
      if (q.district) {
        const where = q.place || (this._lastLabel || '');
        if (!where) { this.card('<div class="aa-desc">Tell me which district, e.g. "land use in Madurai district".</div>'); return; }
        this.card('<div class="aa-desc">Reading the whole ' + where + ' district from satellite. This takes longer...</div>');
        const dres = await AtlasLand.run({ place: where, district: true });
        this.card(AtlasLand.html(dres));
        if (dres.ok) {
          AtlasLand.draw(this.viewer, this.Cesium, dres);
          AtlasLand.bind(document.getElementById('aa-card'), this.viewer, this.Cesium, dres);
          this.speak(dres.sentence);
        }
        return;
      }
      let lat, lon, name = q.place || '';
      if (q.place) {
        this.card('<div class="aa-desc">Finding ' + q.place + '...</div>');
        const g = await geocode(q.place);
        if (!g) { this.card('<div class="aa-desc">I could not find "' + q.place + '". Try a nearby town.</div>'); return; }
        lat = g.lat; lon = g.lon; name = (g.name || q.place).split(',')[0];
        this._lastLatLon = { lat, lon }; this._lastLabel = name;
      } else if (this._lastLatLon) { lat = this._lastLatLon.lat; lon = this._lastLatLon.lon; }
      if (lat == null) { this.card('<div class="aa-desc">Search a place first, then ask what is on the ground there.</div>'); return; }
      this.card('<div class="aa-desc">Scanning the ground within ' + q.radiusKm + ' km...</div>');
      const res = await AtlasLand.run({ lat, lon, radiusKm: q.radiusKm, place: name });
      this.card(AtlasLand.html(res));
      if (res.ok) {
        AtlasLand.draw(this.viewer, this.Cesium, res);
        AtlasLand.bind(document.getElementById('aa-card'), this.viewer, this.Cesium, res);
        this.speak(res.sentence);
      }
    },

    async ask(q) {
      q = (q || '').trim();
      if (!q) return;
      const coords = this.parseCoords(q);
      if (coords) return this.goToCoords(coords.lat, coords.lon);
      // A change question ("has the water in Vaigai dam shrunk?") goes to the
      // analysis tool instead of a plain place lookup.
      const ch = window.AtlasChange && AtlasChange.parse(q);
      if (ch) return this.askChange(ch);
      const reach = window.AtlasReach && AtlasReach.parse(q);
      if (reach) return this.askReach(reach);
      const transit = window.AtlasTransit && AtlasTransit.parse(q);
      if (transit) return this.askTransit(transit);
      const land = window.AtlasLand && AtlasLand.parse(q);
      if (land) return this.askLand(land);
      const places = window.AtlasPlaces && AtlasPlaces.parse(q);
      if (places) return this.askPlaces(places);
      this.card('<div class="aa-desc">Looking up "' + q + '"...</div>');
      const g = await geocode(q);
      if (!g) {
        this.card('<div class="aa-desc">I could not find that place. Try a nearby town or a more specific name.</div>');
        this.speak("I could not find that place.");
        return;
      }
      this.flyTo(g);
      const [w, info] = await Promise.all([getWeather(g.lat, g.lon), getInfo(q)]);
      this.showPlace(g, w, info);
    },

    flyTo(g) {
      if (!this.viewer || !this.Cesium) return;
      const C = this.Cesium, h = g.bbox ? heightFromBbox(g.bbox, g.lat) : 40000;
      this._lastLatLon = { lat: g.lat, lon: g.lon };
      this.dropPin(g.lat, g.lon, (g.name || '').split(',')[0]);
      this.viewer.camera.flyTo({
        destination: C.Cartesian3.fromDegrees(g.lon, g.lat, h),
        orientation: { heading: 0, pitch: C.Math.toRadians(-55), roll: 0 }, duration: 2.2,
      });
    },

    dropPin(lat, lon, label) {
      const C = this.Cesium; if (!this.viewer || !C) return;
      if (this.marker) { this.viewer.entities.remove(this.marker); this.marker = null; }
      const pin = new C.PinBuilder().fromColor(C.Color.fromCssColorString('#76b900'), 44);
      this.marker = this.viewer.entities.add({
        position: C.Cartesian3.fromDegrees(lon, lat, 0),
        billboard: { image: pin.toDataURL(), verticalOrigin: C.VerticalOrigin.BOTTOM,
          heightReference: C.HeightReference.CLAMP_TO_GROUND, disableDepthTestDistance: Number.POSITIVE_INFINITY },
        label: label ? { text: label, font: '600 13px sans-serif', fillColor: C.Color.WHITE, showBackground: true,
          backgroundColor: C.Color.fromCssColorString('rgba(0,0,0,.65)'), verticalOrigin: C.VerticalOrigin.BOTTOM,
          pixelOffset: new C.Cartesian2(0, -48), disableDepthTestDistance: Number.POSITIVE_INFINITY } : undefined,
      });
    },

    placeLine(addr) {
      if (!addr) return '';
      const parts = [addr.state || addr.region, addr.country].filter(Boolean);
      return parts.join(', ');
    },

    showPlace(g, w, info) {
      const short = (g.name || '').split(',').slice(0, 2).join(', ');
      const region = this.placeLine(g.address);
      let html = '';
      if (info && info.thumb) html += '<img src="' + info.thumb + '" alt=""/>';
      html += '<div class="aa-name">' + short + '</div>';
      html += '<div class="aa-ll">Lat ' + g.lat.toFixed(4) + ', Lon ' + g.lon.toFixed(4) + (region ? ' &middot; ' + region : '') + '</div>';
      let spoken = short + '. ';
      if (w) {
        const desc = WMO[w.weather_code] || '';
        html += '<div class="aa-w">' + Math.round(w.temperature_2m) + '°C, ' + desc +
          ' &middot; humidity ' + w.relative_humidity_2m + '% &middot; wind ' + Math.round(w.wind_speed_10m) + ' km/h</div>';
        spoken += Math.round(w.temperature_2m) + ' degrees, ' + desc + '. ';
      }
      if (info && info.extract) html += '<div class="aa-desc">' + info.extract + '</div>';
      this.card(html);
      this.speak(spoken);
    },

    hookGlobeClick() {
      const C = this.Cesium, v = this.viewer;
      const handler = new C.ScreenSpaceEventHandler(v.scene.canvas);
      handler.setInputAction(async (click) => {
        // If an identified item (farmland, college, aerospace, building) was
        // clicked, show what it is instead of a bare coordinate.
        const picked = v.scene.pick(click.position);
        if (picked && picked.id && picked.id._atlas) { this.showEntityInfo(picked.id._atlas); return; }
        // Robust pick: try the globe surface, then fall back to the ellipsoid
        // so a click registers even where terrain has not streamed in.
        let cart = null;
        const ray = v.camera.getPickRay(click.position);
        if (ray) cart = v.scene.globe.pick(ray, v.scene);
        if (!cart) cart = v.camera.pickEllipsoid(click.position, v.scene.globe.ellipsoid);
        if (!cart) return;
        const cc = C.Cartographic.fromCartesian(cart);
        const lat = C.Math.toDegrees(cc.latitude), lon = C.Math.toDegrees(cc.longitude);
        this.card('<div class="aa-ll">Lat ' + lat.toFixed(4) + ', Lon ' + lon.toFixed(4) + '</div><div class="aa-desc">Identifying this place...</div>');
        this.dropPin(lat, lon, '');
        const r = await reverseGeocode(lat, lon);
        const name = r ? r.name.split(',').slice(0, 3).join(', ') : 'Unknown location';
        const region = r ? this.placeLine(r.address) : '';
        this.card('<div class="aa-name">' + name + '</div>' +
          '<div class="aa-ll">Lat ' + lat.toFixed(4) + ', Lon ' + lon.toFixed(4) + (region ? ' &middot; ' + region : '') + '</div>');
        this.speak(r ? name.split(',')[0] : 'Unknown location');
      }, C.ScreenSpaceEventType.LEFT_CLICK);
    },
  };

  window.AtlasAssistant = W;
})();
