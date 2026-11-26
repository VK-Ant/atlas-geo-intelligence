/* Atlas change tool (frontend half).
 * "What changed here between two years?" for water and green cover.
 * The analysis itself runs on the local backend (backend/geo_change.py) on
 * open Sentinel-2 satellite data. This file understands the question, calls
 * the backend, drapes the result on the globe and explains it.
 *
 *   AtlasChange.parse(text)            -> { layer, yearA, yearB, place } or null
 *   AtlasChange.run({lat, lon, ...})   -> result object from the backend
 *   AtlasChange.draw(viewer, C, res)   -> overlay on the globe
 *   AtlasChange.clear(viewer)
 *   AtlasChange.html(res)              -> card markup (answer, steps, limits)
 */
(function () {
  const THIS_YEAR = new Date().getFullYear();
  const FIRST_YEAR = 2017;   // Sentinel-2 archive start

  // Backend address: same origin under the Vite dev server (it proxies /api),
  // otherwise the local backend port.
  function apiBase() {
    if (window.ATLAS_API != null) return window.ATLAS_API;
    return (location.port === '5173' || location.port === '5174' || location.port === '8000') ? '' : 'http://localhost:8000';
  }

  const CHANGE_WORDS = /\b(chang\w*|shr[iu]nk\w*|grew|grow\w*|lost|los[st]\w*|gain\w*|increas\w*|decreas\w*|reduc\w*|compar\w*|before and after|dried|drying|fuller|emptier)\b/i;
  const WATER_WORDS = /\b(water|lake|reservoir|dam|river|tank|pond|flood\w*)\b/i;
  const GREEN_WORDS = /\b(green\w*|forest\w*|vegetation|trees?|farm\w*|crop\w*|fields?|plant\w*)\b/i;

  // Pull the place out of a question: drop the time and distance clauses, take
  // the words after the LAST preposition, trim change verbs off the end.
  function extractPlace(t) {
    let place = null;
    const core = t.replace(/[?.!]+$/, '')
      .replace(/\s*\bwithin\s+\d+(?:\.\d+)?\s*(?:km|kilometers?|kilometres?)(?:\s+of)?\b/i, '')
      .replace(/\s*\b\d+(?:\.\d+)?\s*(?:km|kilometers?|kilometres?)\b/i, '')
      .replace(/\s+(?:between|from|since|over|during|in\s+the\s+(?:last|past)|vs\.?|versus|compared|in\s+20\d\d|20\d\d)\b.*$/i, '');
    const TRIM = /\s+(?:has|have|had|is|was|been|got|gotten|chang\w*|shr[iu]nk\w*|grew|grow\w*|lost|gain\w*|increas\w*|decreas\w*|reduc\w*|dried|drying)$/i;
    const m = core.match(/^.*\b(?:in|at|near|around|of|for)\s+(.+)$/i);
    if (m) {
      place = m[1];
      while (TRIM.test(place)) place = place.replace(TRIM, '');
      place = place.replace(/^(?:the)\s+/i, '').trim();
    } else {
      // No preposition: use a capitalised name that is not the first word.
      const cap = core.match(/\s([A-Z][a-z]+(?:\s[A-Z][a-z]+)*)/);
      if (cap) place = cap[1];
    }
    if (place && (place.length < 3 || /^(water|green cover|greenery|forest|vegetation|land|ground|area|here|this place)$/i.test(place))) place = null;
    return place;
  }

  function parse(text) {
    const t = (text || '').trim();
    if (!t || !CHANGE_WORDS.test(t)) return null;
    const layer = WATER_WORDS.test(t) ? 'water' : GREEN_WORDS.test(t) ? 'green' : null;
    if (!layer) return null;

    const years = (t.match(/\b20[1-3]\d\b/g) || []).map(Number).filter(y => y >= FIRST_YEAR && y <= THIS_YEAR);
    let yearA, yearB;
    if (years.length >= 2) { yearA = Math.min(years[0], years[1]); yearB = Math.max(years[0], years[1]); }
    else if (years.length === 1 && years[0] < THIS_YEAR) { yearA = years[0]; yearB = THIS_YEAR; }
    else { yearB = THIS_YEAR; yearA = THIS_YEAR - 5; }
    if (yearA === yearB) yearA = yearB - 5;

    const place = extractPlace(t);
    return { layer, yearA, yearB, place };
  }

  async function run(opts) {
    const q = new URLSearchParams({
      lat: opts.lat, lon: opts.lon, layer: opts.layer || 'water',
      year_a: opts.yearA, year_b: opts.yearB,
      radius_km: opts.radiusKm || 5, place: opts.place || '',
    });
    try {
      const r = await fetch(apiBase() + '/api/change?' + q.toString());
      if (!r.ok) return { ok: false, message: 'The analysis service answered with an error (' + r.status + ').' };
      return await r.json();
    } catch (e) {
      return { ok: false, message: 'The change analysis runs on the Atlas backend. Start it with "python server.py" and try again.' };
    }
  }

  function clear(viewer) {
    if (viewer && viewer._atlasChange) { viewer.entities.remove(viewer._atlasChange); viewer._atlasChange = null; }
  }

  function draw(viewer, C, res) {
    if (!viewer || !C || !res || !res.ok || !res.overlay) return;
    clear(viewer);
    const o = res.overlay;
    viewer._atlasChange = viewer.entities.add({
      rectangle: {
        coordinates: C.Rectangle.fromDegrees(o.west, o.south, o.east, o.north),
        material: new C.ImageMaterialProperty({ image: o.png, transparent: true }),
        // Drape on both the plain globe and the realistic 3D tiles.
        classificationType: C.ClassificationType.BOTH,
      },
    });
    const padLon = (o.east - o.west) * 0.35, padLat = (o.north - o.south) * 0.35;
    viewer.camera.flyTo({
      destination: C.Rectangle.fromDegrees(o.west - padLon, o.south - padLat, o.east + padLon, o.north + padLat),
      duration: 2,
    });
  }

  function html(res) {
    if (!res) return '';
    if (!res.ok) return '<div class="ac-msg">' + (res.message || 'The analysis did not finish.') + '</div>';
    const up = res.change_km2 > 0;
    const flat = res.change_pct != null && Math.abs(res.change_pct) < 3;
    const col = flat ? '#9ab07a' : up ? '#59b359' : '#ff5e3a';
    const pct = res.change_pct == null ? '' : (res.change_pct > 0 ? '+' : '') + Math.round(res.change_pct) + '%';
    const gainCol = res.layer === 'water' ? '#00e5ff' : '#76ff03';
    return '' +
      '<div class="ac-sentence">' + res.sentence + '</div>' +
      '<div class="ac-nums">' +
        '<div><span>' + res.year_a + '</span><b>' + res.area_a_km2.toFixed(2) + ' km2</b></div>' +
        '<div><span>' + res.year_b + '</span><b>' + res.area_b_km2.toFixed(2) + ' km2</b></div>' +
        '<div><span>Change</span><b style="color:' + col + '">' + (pct || '--') + '</b></div>' +
      '</div>' +
      '<div class="ac-legend">' +
        '<i style="background:' + gainCol + '"></i>gained &nbsp; ' +
        '<i style="background:#ff5e3a"></i>lost &nbsp; ' +
        '<i style="background:' + (res.layer === 'water' ? '#3a9bd9' : '#59b359') + '"></i>unchanged' +
      '</div>' +
      '<details class="ac-how"><summary>How Atlas worked this out</summary><ol>' +
        res.steps.map(s => '<li>' + s + '</li>').join('') + '</ol></details>' +
      '<details class="ac-how"><summary>What to keep in mind</summary><ul>' +
        res.limits.map(s => '<li>' + s + '</li>').join('') + '</ul></details>' +
      '<div class="ac-src">' + res.source + ' &middot; images from ' + res.date_a + ' and ' + res.date_b + '</div>';
  }

  // Shared styles for the result card, wherever it is shown.
  const css = document.createElement('style');
  css.textContent =
    '.ac-sentence{font-size:13.5px;font-weight:600;color:#fff;line-height:1.45;}' +
    '.ac-msg{font-size:12.5px;color:#c3cdbb;line-height:1.45;}' +
    '.ac-nums{display:flex;gap:6px;margin-top:8px;}' +
    '.ac-nums div{flex:1;background:rgba(118,185,0,.07);border-radius:8px;padding:6px 8px;}' +
    '.ac-nums span{display:block;font-size:10.5px;color:#9ab07a;}' +
    '.ac-nums b{font-size:13px;color:#fff;}' +
    '.ac-legend{font-size:11px;color:#9ab07a;margin-top:8px;}' +
    '.ac-legend i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:4px;vertical-align:-1px;}' +
    '.ac-how{margin-top:7px;font-size:11.5px;color:#b9cda3;}' +
    '.ac-how summary{cursor:pointer;color:#76b900;font-weight:700;}' +
    '.ac-how ol,.ac-how ul{margin:5px 0 0;padding-left:17px;} .ac-how li{margin:3px 0;line-height:1.4;}' +
    '.ac-src{font-size:10px;color:#6f8456;margin-top:7px;}';
  document.head.appendChild(css);

  window.AtlasChange = { parse, run, draw, clear, html, THIS_YEAR, FIRST_YEAR };

  // ─────────────────────────────────────────────────────────────────────
  // AtlasLand: "what is on the ground around this place?"
  // Farmland, trees, built-up and water from the open ESA WorldCover map,
  // measured on the backend (backend/geo_land.py).
  // ─────────────────────────────────────────────────────────────────────
  const LAND_WORDS = /\b(land\s?use|land\s?cover|what\s+(?:is|covers)\s+(?:on\s+)?the\s+(?:ground|land)|how\s+much\s+(?:farm\w*|crop\w*|forest|trees?|green\w*|built[- ]?up|buildings?|houses?|water)|scan|detect|segment)\b/i;

  function landParse(text) {
    const t = (text || '').trim();
    if (!t || !LAND_WORDS.test(t)) return null;
    const km = t.match(/(\d+(?:\.\d+)?)\s*(?:km|kilometers?|kilometres?)\b/i);
    const districtAsked = /\b(?:whole|full|entire|complete)\s+district\b|\bdistrict\b/i.test(t);
    let place = extractPlace(t);
    if (!place) {   // "scan kodaikanal": whatever is left after the command words
      const rest = t.replace(LAND_WORDS, ' ').replace(/\d+(?:\.\d+)?\s*km/i, ' ')
        .replace(/\b(the|of|in|around|near|at|for|what|is|there|please|me|show|here|this|place|ground|whole|full|entire|complete|district)\b/gi, ' ')
        .replace(/[?.!,]/g, ' ').replace(/\s+/g, ' ').trim();
      if (rest.length >= 3) place = rest;
    }
    if (place) place = place.replace(/\s+district\b/i, '').trim();   // "Madurai district" -> "Madurai"
    if (districtAsked) return { place, district: true };
    // needArea: no size was given, so a conversational assistant can ask for one.
    return { place, radiusKm: km ? Math.max(0.5, Math.min(parseFloat(km[1]), 10)) : 2, needArea: !km };
  }

  async function landRun(opts) {
    const q = new URLSearchParams(opts.district
      ? { district: 'true', place: opts.place || '' }
      : { lat: opts.lat, lon: opts.lon, radius_km: opts.radiusKm || 2, place: opts.place || '' });
    try {
      const r = await fetch(apiBase() + '/api/landcover?' + q.toString());
      if (!r.ok) return { ok: false, message: 'The land scan service answered with an error (' + r.status + ').' };
      return await r.json();
    } catch (e) {
      return { ok: false, message: 'The land scan runs on the Atlas backend. Start it with "python server.py" and try again.' };
    }
  }

  // Keep only one category's colour in the overlay image (for "show only").
  function onlyColour(png, hex) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        const cv = document.createElement('canvas'); cv.width = img.width; cv.height = img.height;
        const cx = cv.getContext('2d'); cx.drawImage(img, 0, 0);
        const d = cx.getImageData(0, 0, cv.width, cv.height), a = d.data;
        const R = parseInt(hex.slice(1, 3), 16), G = parseInt(hex.slice(3, 5), 16), B = parseInt(hex.slice(5, 7), 16);
        for (let i = 0; i < a.length; i += 4) {
          if (Math.abs(a[i] - R) > 3 || Math.abs(a[i + 1] - G) > 3 || Math.abs(a[i + 2] - B) > 3) a[i + 3] = 0;
          else a[i + 3] = 210;
        }
        cx.putImageData(d, 0, 0); resolve(cv.toDataURL('image/png'));
      };
      img.onerror = () => resolve(png);
      img.src = png;
    });
  }

  function landClear(viewer) {
    if (viewer && viewer._atlasLand) { viewer.entities.remove(viewer._atlasLand); viewer._atlasLand = null; }
    if (viewer && viewer._atlasLandBound) { viewer.entities.remove(viewer._atlasLandBound); viewer._atlasLandBound = null; }
  }

  // Draw the overlay. onlyKey (optional) isolates one category.
  async function landDraw(viewer, C, res, onlyKey, fly) {
    if (!viewer || !C || !res || !res.ok || !res.overlay) return;
    const o = res.overlay;
    let png = o.png;
    if (onlyKey) {
      const cat = res.categories.find(c => c.key === onlyKey);
      if (cat) png = await onlyColour(o.png, cat.colour);
    }
    landClear(viewer);
    viewer._atlasLand = viewer.entities.add({
      rectangle: {
        coordinates: C.Rectangle.fromDegrees(o.west, o.south, o.east, o.north),
        material: new C.ImageMaterialProperty({ image: png, transparent: true }),
        classificationType: C.ClassificationType.BOTH,
      },
    });
    if (res.boundary && res.boundary.length > 2) {   // district outline, kept across filters
      const flat = [];
      res.boundary.forEach(p => { flat.push(p[0], p[1]); });
      viewer._atlasLandBound = viewer.entities.add({
        polyline: { positions: C.Cartesian3.fromDegreesArray(flat), width: 3,
          material: C.Color.fromCssColorString('#ffffff').withAlpha(0.9), clampToGround: true },
      });
    }
    if (fly !== false) {
      const padLon = (o.east - o.west) * 0.3, padLat = (o.north - o.south) * 0.3;
      viewer.camera.flyTo({ destination: C.Rectangle.fromDegrees(o.west - padLon, o.south - padLat, o.east + padLon, o.north + padLat), duration: 2 });
    }
  }

  function landHtml(res) {
    if (!res) return '';
    if (!res.ok) return '<div class="ac-msg">' + (res.message || 'The scan did not finish.') + (res.detail ? '<br><span style="color:#8aa06a;font-size:11px">Detail: ' + res.detail + '</span>' : '') + '</div>';
    const rows = res.categories.filter(c => c.share >= 0.1).map(c =>
      '<div class="al-row" data-key="' + c.key + '" title="Click to show only this on the map">' +
        '<i style="background:' + c.colour + '"></i>' +
        '<div class="al-t"><b>' + c.label + '</b><span>' + c.meaning + '</span>' +
          '<div class="al-bar"><u style="width:' + Math.max(2, c.share) + '%;background:' + c.colour + '"></u></div></div>' +
        '<div class="al-n"><b>' + Math.round(c.share) + '%</b><span>' + c.area_km2.toFixed(2) + ' km2</span></div>' +
      '</div>').join('');
    return '' +
      '<div class="ac-sentence">' + res.sentence + '</div>' +
      '<div class="al-rows">' + rows + '</div>' +
      '<div class="ac-legend">Click a row to show only that on the map. Click it again to show all.</div>' +
      '<details class="ac-how"><summary>How Atlas worked this out</summary><ol>' +
        res.steps.map(s => '<li>' + s + '</li>').join('') + '</ol></details>' +
      '<details class="ac-how"><summary>What to keep in mind</summary><ul>' +
        res.limits.map(s => '<li>' + s + '</li>').join('') + '</ul></details>' +
      '<div class="ac-src">' + res.source + '</div>';
  }

  // Make the rows of a rendered card isolate their category on the map.
  function landBind(container, viewer, C, res) {
    if (!container || !res || !res.ok) return;
    let active = null;
    container.querySelectorAll('.al-row').forEach(row => {
      row.onclick = async () => {
        active = (active === row.dataset.key) ? null : row.dataset.key;
        container.querySelectorAll('.al-row').forEach(r => r.classList.toggle('on', r.dataset.key === active));
        await landDraw(viewer, C, res, active, false);
      };
    });
  }

  const css2 = document.createElement('style');
  css2.textContent =
    '.al-rows{margin-top:9px;}' +
    '.al-row{display:flex;gap:9px;align-items:center;padding:7px 8px;border:1px solid rgba(118,185,0,.14);border-radius:9px;margin-bottom:5px;cursor:pointer;}' +
    '.al-row:hover,.al-row.on{border-color:#76b900;background:rgba(118,185,0,.07);}' +
    '.al-row>i{flex:0 0 14px;height:14px;border-radius:3px;}' +
    '.al-t{flex:1;min-width:0;} .al-t b{font-size:13px;color:#fff;} .al-t span{display:block;font-size:10.5px;color:#8aa06a;}' +
    '.al-bar{height:4px;background:rgba(255,255,255,.07);border-radius:3px;margin-top:4px;} .al-bar u{display:block;height:4px;border-radius:3px;}' +
    '.al-n{text-align:right;} .al-n b{font-size:14px;color:#fff;} .al-n span{display:block;font-size:10.5px;color:#9ab07a;}';
  document.head.appendChild(css2);

  window.AtlasLand = { parse: landParse, run: landRun, draw: landDraw, clear: landClear, html: landHtml, bind: landBind };

  // ─────────────────────────────────────────────────────────────────────
  // AtlasReach: "how far can you get from here?" (city2graph isochrones)
  // Street graph + reachable area, measured on the backend (geo_network.py).
  // ─────────────────────────────────────────────────────────────────────
  const REACH_WORDS = /\b(how far|reach|isochrone|walking distance|driving distance|minutes?\s+(?:walk|drive|on foot|by road|away)|\d+\s*(?:min|mins|minute|minutes)\s*(?:walk|drive|cycl|on foot|by road|away))\b/i;
  const BAND_COLOURS = { 0: '#76ff03', 1: '#ffd23f', 2: '#ff7a3c', 3: '#ff4d4d' };

  function reachParse(text) {
    const t = (text || '').trim();
    if (!t || !REACH_WORDS.test(t)) return null;
    const mode = /driv|by road|by car|\bcar\b|vehicle|motor/i.test(t) ? 'drive' : 'walk';
    let minutes = (t.match(/(\d+)\s*(?:min|mins|minute|minutes)\b/gi) || [])
      .map(x => parseInt(x, 10)).filter(m => m >= 1 && m <= 60);
    minutes = minutes.length ? Array.from(new Set(minutes)).sort((a, b) => a - b) : [5, 10, 15];
    let place = extractPlace(t);
    if (!place) {   // "...from Madurai in 10 minutes"
      const fm = t.match(/\bfrom\s+([A-Za-z][A-Za-z .'-]+?)(?=\s+(?:in|within|for|to)\b|\s+\d|[?.!,]|$)/i);
      if (fm) place = fm[1].replace(/\b(the|here|me)\b/gi, '').trim() || null;
    }
    return { place, mode, minutes };
  }

  async function reachRun(opts) {
    const q = new URLSearchParams({ lat: opts.lat, lon: opts.lon,
      minutes: (opts.minutes || [5, 10, 15]).join(','), mode: opts.mode || 'walk', place: opts.place || '' });
    try {
      const r = await fetch(apiBase() + '/api/reach?' + q.toString());
      if (!r.ok) return { ok: false, message: 'The reach service answered with an error (' + r.status + ').' };
      return await r.json();
    } catch (e) {
      return { ok: false, message: 'Reach analysis runs on the Atlas backend. Start it with "python server.py" and try again.' };
    }
  }

  function reachClear(viewer) {
    if (viewer && viewer._atlasReach) { viewer._atlasReach.forEach(e => viewer.entities.remove(e)); }
    viewer._atlasReach = [];
  }

  function reachDraw(viewer, C, res, fly) {
    if (!viewer || !C || !res || !res.ok || !res.bands) return;
    reachClear(viewer);
    // Largest band first so smaller (shorter-time) areas sit on top.
    const bands = res.bands.slice().sort((a, b) => b.minutes - a.minutes);
    bands.forEach((b, idx) => {
      if (!b.ring || b.ring.length < 3) return;
      const flat = [];
      b.ring.forEach(p => { flat.push(p[0], p[1]); });
      const colIdx = res.bands.length - 1 - res.bands.findIndex(x => x.minutes === b.minutes);
      const col = C.Color.fromCssColorString(BAND_COLOURS[Math.min(colIdx, 3)]);
      const ent = viewer.entities.add({
        polygon: {
          hierarchy: C.Cartesian3.fromDegreesArray(flat),
          material: col.withAlpha(0.28), outline: true, outlineColor: col.withAlpha(0.9),
          classificationType: C.ClassificationType.BOTH,
        },
      });
      viewer._atlasReach.push(ent);
    });
    if (fly !== false && res.bands.length) {
      const big = res.bands[res.bands.length - 1].ring;
      let w = 180, s = 90, e = -180, n = -90;
      big.forEach(p => { w = Math.min(w, p[0]); e = Math.max(e, p[0]); s = Math.min(s, p[1]); n = Math.max(n, p[1]); });
      const padLon = (e - w) * 0.35 + 0.002, padLat = (n - s) * 0.35 + 0.002;
      viewer.camera.flyTo({ destination: C.Rectangle.fromDegrees(w - padLon, s - padLat, e + padLon, n + padLat), duration: 2 });
    }
  }

  function reachHtml(res) {
    if (!res) return '';
    if (!res.ok) return '<div class="ac-msg">' + (res.message || 'The reach check did not finish.') + (res.detail ? '<br><span style="color:#8aa06a;font-size:11px">Detail: ' + res.detail + '</span>' : '') + '</div>';
    const rows = res.bands.map((b, i) =>
      '<div class="rc-row"><i style="background:' + (BAND_COLOURS[Math.min(i, 3)]) + '"></i>' +
      '<b>' + b.minutes + ' min</b><span>' + b.area_km2.toFixed(2) + ' km2 reachable</span></div>').join('');
    return '' +
      '<div class="ac-sentence">' + res.sentence + '</div>' +
      '<div class="rc-rows">' + rows + '</div>' +
      '<div class="ac-nums"><div><span>Streets</span><b>' + res.total_road_km + ' km</b></div>' +
      '<div><span>Junctions</span><b>' + res.junctions + '</b></div>' +
      '<div><span>Mode</span><b>' + (res.mode === 'walk' ? 'On foot' : 'By road') + '</b></div></div>' +
      '<details class="ac-how"><summary>How Atlas worked this out</summary><ol>' +
      res.steps.map(s => '<li>' + s + '</li>').join('') + '</ol></details>' +
      '<details class="ac-how"><summary>What to keep in mind</summary><ul>' +
      res.limits.map(s => '<li>' + s + '</li>').join('') + '</ul></details>' +
      '<div class="ac-src">' + res.source + '</div>';
  }

  const css3 = document.createElement('style');
  css3.textContent =
    '.rc-rows{margin-top:9px;}' +
    '.rc-row{display:flex;gap:9px;align-items:center;padding:6px 8px;border:1px solid rgba(118,185,0,.14);border-radius:9px;margin-bottom:5px;}' +
    '.rc-row>i{flex:0 0 14px;height:14px;border-radius:3px;}' +
    '.rc-row b{font-size:13px;color:#fff;min-width:52px;} .rc-row span{font-size:12px;color:#b9cda3;}';
  document.head.appendChild(css3);

  window.AtlasReach = { parse: reachParse, run: reachRun, draw: reachDraw, clear: reachClear, html: reachHtml };

  // ─── Public transport: buses, trams, trains and metro mapped around a place ──
  const TRANSIT_WORDS = /\b(public transport|public transit|mass transit|buses|bus (?:routes?|stops?|services?|networks?|lines?)|metro|subway|tram(?:way|s)?|light rail|monorail|railway|train (?:stations?|lines?|services?|networks?)|trains?\s+(?:to|from|in|at|near|around|here)|by (?:bus|train|metro|tram|ferry)|ferry (?:routes?|services?|terminals?)|get(?:ting)? around|how (?:do|can) i get around|commute by)\b/i;
  const TRANSIT_COLOUR = { metro: '#9b51e0', train: '#eb5757', 'light rail': '#f2994a', tram: '#f2994a',
    bus: '#2f80ed', 'shared taxi': '#56ccf2', monorail: '#219653', ferry: '#2d9cdb' };

  function transitParse(text) {
    const t = (text || '').trim();
    if (!t || !TRANSIT_WORDS.test(t)) return null;
    // Do not steal a reach question ("how far can I drive/walk...").
    if (/\b(how far|isochrone|\d+\s*(?:min|mins|minute|minutes)\s*(?:walk|drive))\b/i.test(t)) return null;
    let place = extractPlace(t);
    if (!place) {
      const fm = t.match(/\b(?:in|at|around|near|for)\s+([A-Za-z][A-Za-z .'-]+?)(?=[?.!,]|$)/i);
      if (fm) place = fm[1].trim() || null;
    }
    return { place, radius_m: 3000 };
  }

  async function transitRun(opts) {
    const q = new URLSearchParams({ lat: opts.lat, lon: opts.lon,
      radius_m: opts.radius_m || 3000, place: opts.place || '' });
    try {
      const r = await fetch(apiBase() + '/api/transit?' + q.toString());
      if (!r.ok) return { ok: false, message: 'The transit service answered with an error (' + r.status + ').' };
      return await r.json();
    } catch (e) {
      return { ok: false, message: 'The public-transport view runs on the Atlas backend. Start it with "python server.py" and try again.' };
    }
  }

  function transitClear(viewer) {
    if (viewer && viewer._atlasTransit) { viewer._atlasTransit.forEach(e => viewer.entities.remove(e)); }
    if (viewer) viewer._atlasTransit = [];
  }

  function transitDraw(viewer, C, res, fly) {
    if (!viewer || !C || !res || !res.ok) return;
    transitClear(viewer);
    let w = 180, s = 90, e = -180, n = -90, any = false;
    (res.routes || []).forEach(rt => {
      const col = C.Color.fromCssColorString(rt.colour || '#2f80ed');
      (rt.segments || []).forEach(seg => {
        const flat = [];
        seg.forEach(p => { flat.push(p[0], p[1]); w = Math.min(w, p[0]); e = Math.max(e, p[0]); s = Math.min(s, p[1]); n = Math.max(n, p[1]); any = true; });
        if (flat.length >= 4) {
          viewer._atlasTransit.push(viewer.entities.add({
            polyline: { positions: C.Cartesian3.fromDegreesArray(flat), width: 3,
              material: col.withAlpha(0.92), clampToGround: true } }));
        }
      });
    });
    (res.stops || []).slice(0, 700).forEach(st => {
      viewer._atlasTransit.push(viewer.entities.add({
        position: C.Cartesian3.fromDegrees(st[0], st[1]),
        point: { pixelSize: 5, color: C.Color.WHITE.withAlpha(0.95),
          outlineColor: C.Color.fromCssColorString('#0a0c08'), outlineWidth: 1,
          heightReference: C.HeightReference.CLAMP_TO_GROUND,
          disableDepthTestDistance: Number.POSITIVE_INFINITY } }));
    });
    if (fly !== false && any) {
      const padLon = (e - w) * 0.25 + 0.003, padLat = (n - s) * 0.25 + 0.003;
      viewer.camera.flyTo({ destination: C.Rectangle.fromDegrees(w - padLon, s - padLat, e + padLon, n + padLat), duration: 2 });
    }
  }

  function transitHtml(res) {
    if (!res) return '';
    if (!res.ok) return '<div class="ac-msg">' + (res.message || 'The transit view did not finish.') +
      (res.detail ? '<br><span style="color:#8aa06a;font-size:11px">Detail: ' + res.detail + '</span>' : '') + '</div>';
    const order = ['metro', 'train', 'light rail', 'tram', 'bus', 'shared taxi', 'monorail', 'ferry'];
    const legend = order.filter(m => res.mode_count && res.mode_count[m]).map(m =>
      '<div class="tr-leg"><i style="background:' + (TRANSIT_COLOUR[m] || '#2f80ed') + '"></i>' +
      '<b>' + res.mode_count[m] + '</b> ' + m + (res.mode_count[m] !== 1 ? (m.endsWith('rail') || m === 'bus' || m === 'metro' || m === 'train' || m === 'tram' || m === 'monorail' || m === 'ferry' ? ' lines' : 's') : '') + '</div>').join('');
    const jn = res.junctions != null ? '<div><span>Interchanges</span><b>' + res.junctions + '</b></div>' : '';
    return '' +
      '<div class="ac-sentence">' + res.sentence + '</div>' +
      '<div class="tr-legend">' + legend + '</div>' +
      '<div class="ac-nums"><div><span>Routes</span><b>' + res.route_total + '</b></div>' +
      '<div><span>Stops</span><b>' + res.stop_total + '</b></div>' +
      '<div><span>Line length</span><b>' + Math.round(res.total_km) + ' km</b></div>' + jn + '</div>' +
      '<details class="ac-how"><summary>How Atlas worked this out</summary><ol>' +
      res.steps.map(x => '<li>' + x + '</li>').join('') + '</ol></details>' +
      '<details class="ac-how"><summary>What to keep in mind</summary><ul>' +
      res.limits.map(x => '<li>' + x + '</li>').join('') + '</ul></details>' +
      '<div class="ac-src">' + res.source + '</div>';
  }

  const css4 = document.createElement('style');
  css4.textContent =
    '.tr-legend{display:flex;flex-wrap:wrap;gap:6px;margin-top:9px;}' +
    '.tr-leg{display:flex;align-items:center;gap:5px;font-size:12px;color:#cfe8b0;background:#141811;border:1px solid #2a3024;border-radius:16px;padding:4px 10px;}' +
    '.tr-leg>i{width:16px;height:4px;border-radius:2px;display:inline-block;} .tr-leg b{color:#fff;}';
  document.head.appendChild(css4);

  window.AtlasTransit = { parse: transitParse, run: transitRun, draw: transitDraw, clear: transitClear, html: transitHtml };

  // ─── Shared geocoder (Nominatim, then Photon) ───────────────────────────────
  async function geocodeName(q) {
    try {
      const r = await fetch('https://nominatim.openstreetmap.org/search?format=json&limit=1&q=' + encodeURIComponent(q));
      if (r.ok) { const d = await r.json(); if (Array.isArray(d) && d.length) return { lat: +d[0].lat, lon: +d[0].lon, label: d[0].display_name }; }
    } catch (e) {}
    try {
      const r = await fetch('https://photon.komoot.io/api/?q=' + encodeURIComponent(q) + '&limit=1');
      if (r.ok) { const p = await r.json(); const f = p && p.features && p.features[0];
        if (f && f.geometry) { const pr = f.properties || {}; return { lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0], label: [pr.name, pr.state, pr.country].filter(Boolean).join(', ') || q }; } }
    } catch (e) {}
    return null;
  }

  // ─── Features on the map: trees, water, drains, pipelines, roads, parks ──────
  const FEATURE_TYPES = [
    [/\b(trees?|forest|woods?|greenery)\b/i, 'trees'],
    [/\b(water|lakes?|rivers?|tanks?|canals?|reservoirs?)\b/i, 'water'],
    [/\b(drainage|drains?|ditch(?:es)?|sewers?)\b/i, 'drains'],
    [/\b(pipelines?|pipes?)\b/i, 'pipelines'],
    [/\b(roads?|streets?)\b/i, 'roads'],
    [/\b(parks?|gardens?|green\s?space)\b/i, 'parks'],
  ];
  const FEATURE_INTENT = /\b(show|map|where|find|locate|detect|all the|the)\b/i;

  function featuresParse(text) {
    const t = (text || '').trim();
    if (!t) return null;
    let type = null;
    for (const [re, name] of FEATURE_TYPES) { if (re.test(t)) { type = name; break; } }
    if (!type) return null;
    // Avoid stealing change/reach questions that happen to mention water/roads.
    if (/\b(chang\w*|shr[iu]nk\w*|grew|grow\w*|since \d{4}|how far|isochrone|\d+\s*min)\b/i.test(t)) return null;
    let place = extractPlace(t);
    if (!place) {
      const fm = t.match(/\b(?:in|at|around|near|of|for)\s+([A-Za-z][A-Za-z .'-]+?)(?=[?.!,]|$)/i);
      if (fm) place = fm[1].trim() || null;
    }
    // Need a place, otherwise a stray "water" in normal chat would hijack.
    if (!place) return null;
    return { type, place, radius_m: 3000 };
  }

  async function featuresRun(opts) {
    let { lat, lon, place } = opts;
    if ((lat == null || lon == null) && place) { const g = await geocodeName(place); if (g) { lat = g.lat; lon = g.lon; place = (g.label || place).split(',')[0]; } }
    if (lat == null || lon == null) return { ok: false, message: 'Tell me the place too, e.g. "trees in Madurai".' };
    const q = new URLSearchParams({ type: opts.type, lat, lon, radius_m: opts.radius_m || 3000, place: place || '' });
    try {
      const r = await fetch(apiBase() + '/api/features?' + q.toString());
      if (!r.ok) return { ok: false, message: 'The features service answered with an error (' + r.status + ').' };
      const res = await r.json(); res._loc = { lat, lon, place }; return res;
    } catch (e) {
      return { ok: false, message: 'The features view runs on the Atlas backend. Start it with "python server.py" and try again.' };
    }
  }

  function featuresClear(viewer) {
    if (viewer && viewer._atlasFeat) viewer._atlasFeat.forEach(e => viewer.entities.remove(e));
    if (viewer) viewer._atlasFeat = [];
  }

  function featuresDraw(viewer, C, res, fly) {
    if (!viewer || !C || !res || !res.ok) return;
    featuresClear(viewer);
    const col = C.Color.fromCssColorString(res.colour || '#76b900');
    let w = 180, s = 90, e = -180, n = -90, any = false;
    const ext = (lo, la) => { w = Math.min(w, lo); e = Math.max(e, lo); s = Math.min(s, la); n = Math.max(n, la); any = true; };
    (res.polys || []).forEach(poly => {
      const flat = []; poly.forEach(p => { flat.push(p[0], p[1]); ext(p[0], p[1]); });
      if (flat.length >= 6) viewer._atlasFeat.push(viewer.entities.add({ polygon: {
        hierarchy: C.Cartesian3.fromDegreesArray(flat), material: col.withAlpha(0.32),
        outline: true, outlineColor: col.withAlpha(0.9), classificationType: C.ClassificationType.BOTH } }));
    });
    const edges = (res.graph && res.graph.edges) || [];
    edges.forEach(ed => {
      viewer._atlasFeat.push(viewer.entities.add({ polyline: {
        positions: C.Cartesian3.fromDegreesArray([ed[0][0], ed[0][1], ed[1][0], ed[1][1]]),
        width: 2, material: col.withAlpha(0.9), clampToGround: true } }));
      ext(ed[0][0], ed[0][1]); ext(ed[1][0], ed[1][1]);
    });
    ((res.graph && res.graph.nodes) || []).slice(0, 2500).forEach(nd => {
      viewer._atlasFeat.push(viewer.entities.add({ position: C.Cartesian3.fromDegrees(nd[0], nd[1]),
        point: { pixelSize: 4, color: col, outlineColor: C.Color.BLACK.withAlpha(0.4), outlineWidth: 1,
          heightReference: C.HeightReference.CLAMP_TO_GROUND, disableDepthTestDistance: Number.POSITIVE_INFINITY } }));
    });
    (res.points || []).slice(0, 4000).forEach(p => {
      viewer._atlasFeat.push(viewer.entities.add({ position: C.Cartesian3.fromDegrees(p[0], p[1]),
        point: { pixelSize: 5, color: col.withAlpha(0.95),
          heightReference: C.HeightReference.CLAMP_TO_GROUND, disableDepthTestDistance: Number.POSITIVE_INFINITY } }));
      ext(p[0], p[1]);
    });
    if (fly !== false && any) {
      const padLon = (e - w) * 0.2 + 0.004, padLat = (n - s) * 0.2 + 0.004;
      viewer.camera.flyTo({ destination: C.Rectangle.fromDegrees(w - padLon, s - padLat, e + padLon, n + padLat), duration: 2 });
    }
  }

  function featuresHtml(res) {
    if (!res) return '';
    if (!res.ok) return '<div class="ac-msg">' + (res.message || 'The features view did not finish.') +
      (res.detail ? '<br><span style="color:#8aa06a;font-size:11px">Detail: ' + res.detail + '</span>' : '') + '</div>';
    const c = res.counts || {};
    const nums = [];
    if (c.points) nums.push('<div><span>Points</span><b>' + c.points + '</b></div>');
    if (c.areas) nums.push('<div><span>Areas</span><b>' + c.areas + '</b></div>');
    if (c.edges) nums.push('<div><span>Segments</span><b>' + c.edges + '</b></div>');
    if (res.junctions) nums.push('<div><span>Junctions</span><b>' + res.junctions + '</b></div>');
    return '' +
      '<div class="ac-sentence"><i style="display:inline-block;width:11px;height:11px;border-radius:3px;background:' + (res.colour || '#76b900') + ';margin-right:6px;vertical-align:middle"></i>' + res.sentence + '</div>' +
      (nums.length ? '<div class="ac-nums">' + nums.join('') + '</div>' : '') +
      '<details class="ac-how"><summary>How Atlas worked this out</summary><ol>' +
      (res.steps || []).map(x => '<li>' + x + '</li>').join('') + '</ol></details>' +
      '<details class="ac-how"><summary>What to keep in mind</summary><ul>' +
      (res.limits || []).map(x => '<li>' + x + '</li>').join('') + '</ul></details>' +
      '<div class="ac-src">' + (res.source || '') + '</div>';
  }

  window.AtlasFeatures = { parse: featuresParse, run: featuresRun, draw: featuresDraw, clear: featuresClear, html: featuresHtml, geocode: geocodeName };

  // ─── Route: the driving line between two places (Madurai to Chennai) ─────────
  const ROUTE_BLOCK = /\b(convert|translate|compare|change|talk|speak|listen|according|up to|close to|next to|want|need)\b/i;

  function routeParse(text) {
    const t = (text || '').replace(/[?.!]+$/, '').trim();
    if (!t) return null;
    let m = t.match(/^(?:route|directions?|drive|driving|navigate|path|way)\s+(?:from\s+)?(.+?)\s+to\s+(.+?)$/i);
    if (!m) m = t.match(/^(?:how (?:do|can) i get|how to get)\s+(?:from\s+)?(.+?)\s+to\s+(.+?)$/i);
    if (!m) m = t.match(/^(?:from\s+)?(.+?)\s+to\s+(.+?)\s+(?:route|by road|road|drive|driving|directions?|trip|distance)$/i);
    if (!m) {   // bare "A to B" (two place-like sides, no stray verbs)
      if (ROUTE_BLOCK.test(t)) return null;
      m = t.match(/^(?:from\s+)?([A-Za-z][A-Za-z .'-]{1,38}?)\s+to\s+([A-Za-z][A-Za-z .'-]{1,38}?)$/i);
    }
    if (!m) return null;
    const from = m[1].trim(), to = m[2].trim();
    if (from.length < 2 || to.length < 2 || ROUTE_BLOCK.test(from) || ROUTE_BLOCK.test(to)) return null;
    return { from, to };
  }

  async function routeRun(opts) {
    let a = opts.fromLat != null ? { lat: opts.fromLat, lon: opts.fromLon, label: opts.from } : null;
    let b = opts.toLat != null ? { lat: opts.toLat, lon: opts.toLon, label: opts.to } : null;
    if (!a && opts.from) a = await geocodeName(opts.from);
    if (!b && opts.to) b = await geocodeName(opts.to);
    if (!a) return { ok: false, message: 'I could not find "' + (opts.from || '') + '". Try a nearby town.' };
    if (!b) return { ok: false, message: 'I could not find "' + (opts.to || '') + '". Try a nearby town.' };
    const q = new URLSearchParams({ from_lat: a.lat, from_lon: a.lon, to_lat: b.lat, to_lon: b.lon,
      from_name: (a.label || opts.from || '').split(',')[0], to_name: (b.label || opts.to || '').split(',')[0] });
    try {
      const r = await fetch(apiBase() + '/api/route?' + q.toString());
      if (!r.ok) return { ok: false, message: 'The routing service answered with an error (' + r.status + ').' };
      const res = await r.json();
      res._from = a; res._to = b; return res;
    } catch (e) {
      return { ok: false, message: 'Routing runs on the Atlas backend. Start it with "python server.py" and try again.' };
    }
  }

  function routeClear(viewer) {
    if (viewer && viewer._atlasRoute) viewer._atlasRoute.forEach(e => viewer.entities.remove(e));
    if (viewer) viewer._atlasRoute = [];
  }

  function routeDraw(viewer, C, res, fly) {
    if (!viewer || !C || !res || !res.ok || !res.line) return;
    routeClear(viewer);
    const flat = []; res.line.forEach(p => flat.push(p[0], p[1]));
    viewer._atlasRoute.push(viewer.entities.add({ polyline: {
      positions: C.Cartesian3.fromDegreesArray(flat), width: 5, clampToGround: true,
      material: new C.PolylineGlowMaterialProperty({ glowPower: 0.22, color: C.Color.fromCssColorString('#76b900') }) } }));
    [[res.line[0], '#76ff03'], [res.line[res.line.length - 1], '#ff4d4d']].forEach(([p, c]) => {
      const pin = new C.PinBuilder().fromColor(C.Color.fromCssColorString(c), 36);
      viewer._atlasRoute.push(viewer.entities.add({ position: C.Cartesian3.fromDegrees(p[0], p[1], 0),
        billboard: { image: pin.toDataURL(), verticalOrigin: C.VerticalOrigin.BOTTOM,
          heightReference: C.HeightReference.CLAMP_TO_GROUND, disableDepthTestDistance: Number.POSITIVE_INFINITY } }));
    });
    if (fly !== false) {
      let w = 180, s = 90, e = -180, n = -90;
      res.line.forEach(p => { w = Math.min(w, p[0]); e = Math.max(e, p[0]); s = Math.min(s, p[1]); n = Math.max(n, p[1]); });
      const padLon = (e - w) * 0.15 + 0.02, padLat = (n - s) * 0.15 + 0.02;
      viewer.camera.flyTo({ destination: C.Rectangle.fromDegrees(w - padLon, s - padLat, e + padLon, n + padLat), duration: 2 });
    }
  }

  function routeHtml(res) {
    if (!res) return '';
    if (!res.ok) return '<div class="ac-msg">' + (res.message || 'The route did not finish.') +
      (res.detail ? '<br><span style="color:#8aa06a;font-size:11px">Detail: ' + res.detail + '</span>' : '') + '</div>';
    return '' +
      '<div class="ac-sentence">' + res.sentence + '</div>' +
      '<div class="ac-nums"><div><span>Distance</span><b>' + res.distance_km + ' km</b></div>' +
      '<div><span>Drive time</span><b>' + res.duration_min + ' min</b></div>' +
      '<div><span>From</span><b>' + (res.from || '').split(',')[0] + '</b></div>' +
      '<div><span>To</span><b>' + (res.to || '').split(',')[0] + '</b></div></div>' +
      '<details class="ac-how"><summary>How Atlas worked this out</summary><ol>' +
      (res.steps || []).map(x => '<li>' + x + '</li>').join('') + '</ol></details>' +
      '<details class="ac-how"><summary>What to keep in mind</summary><ul>' +
      (res.limits || []).map(x => '<li>' + x + '</li>').join('') + '</ul></details>' +
      '<div class="ac-src">' + (res.source || '') + '</div>';
  }

  window.AtlasRoute = { parse: routeParse, run: routeRun, draw: routeDraw, clear: routeClear, html: routeHtml, geocode: geocodeName };

  // ─── Graph analysis: road importance (centrality) and city blocks ───────────
  const IMPORTANCE_WORDS = /\b(important roads?|road importance|backbone|main roads?|busiest roads?|central roads?|which roads?\s+(?:matter|are important)|centrality|key roads?|arterial|major roads?)\b/i;
  const BLOCKS_WORDS = /\b(city blocks?|street blocks?|urban blocks?|blocks?|enclosures?)\b/i;

  function graphParse(text) {
    const t = (text || '').trim();
    if (!t) return null;
    let mode = null;
    if (IMPORTANCE_WORDS.test(t)) mode = 'importance';
    else if (BLOCKS_WORDS.test(t)) mode = 'blocks';
    if (!mode) return null;
    let place = extractPlace(t);
    if (!place) { const fm = t.match(/\b(?:in|at|around|near|of|for)\s+([A-Za-z][A-Za-z .'-]+?)(?=[?.!,]|$)/i); if (fm) place = fm[1].trim() || null; }
    if (!place) return null;
    return { mode, place, radius_m: 2500 };
  }

  async function graphRun(opts) {
    let { lat, lon, place } = opts;
    if ((lat == null || lon == null) && place) { const g = await geocodeName(place); if (g) { lat = g.lat; lon = g.lon; place = (g.label || place).split(',')[0]; } }
    if (lat == null || lon == null) return { ok: false, message: 'Tell me the place too, e.g. "important roads in Madurai".' };
    const ep = opts.mode === 'blocks' ? '/api/blocks' : '/api/importance';
    const q = new URLSearchParams({ lat, lon, radius_m: opts.radius_m || 2500, place: place || '' });
    try {
      const r = await fetch(apiBase() + ep + '?' + q.toString());
      if (!r.ok) return { ok: false, message: 'The graph service answered with an error (' + r.status + ').' };
      const res = await r.json(); res._loc = { lat, lon, place }; return res;
    } catch (e) {
      return { ok: false, message: 'The graph analysis runs on the Atlas backend. Start it with "python server.py" and try again.' };
    }
  }

  function graphClear(viewer) {
    if (viewer && viewer._atlasGraph) viewer._atlasGraph.forEach(e => viewer.entities.remove(e));
    if (viewer) viewer._atlasGraph = [];
  }

  // Dim olive (quiet) -> bright lime -> near-white (busiest).
  function rampColor(C, c) {
    const lerp = (a, b, t) => a + (b - a) * t;
    let r, g, b;
    if (c < 0.6) { const t = c / 0.6; r = lerp(70, 118, t); g = lerp(90, 185, t); b = lerp(45, 0, t); }
    else { const t = (c - 0.6) / 0.4; r = lerp(118, 235, t); g = lerp(185, 255, t); b = lerp(0, 150, t); }
    return C.Color.fromBytes(Math.round(r), Math.round(g), Math.round(b), 255);
  }

  function graphDraw(viewer, C, res, fly) {
    if (!viewer || !C || !res || !res.ok) return;
    graphClear(viewer);
    let w = 180, s = 90, e = -180, n = -90, any = false;
    const ext = (lo, la) => { w = Math.min(w, lo); e = Math.max(e, lo); s = Math.min(s, la); n = Math.max(n, la); any = true; };
    if (res.mode === 'blocks') {
      (res.blocks || []).forEach(bk => {
        const flat = []; bk.ring.forEach(p => { flat.push(p[0], p[1]); ext(p[0], p[1]); });
        if (flat.length >= 6) viewer._atlasGraph.push(viewer.entities.add({ polygon: {
          hierarchy: C.Cartesian3.fromDegreesArray(flat), material: C.Color.fromCssColorString('#76b900').withAlpha(0.12),
          outline: true, outlineColor: C.Color.fromCssColorString('#9eea3c').withAlpha(0.85), classificationType: C.ClassificationType.BOTH } }));
      });
    } else {
      (res.edges || []).forEach(ed => {
        const flat = []; ed.coords.forEach(p => { flat.push(p[0], p[1]); ext(p[0], p[1]); });
        if (flat.length >= 4) viewer._atlasGraph.push(viewer.entities.add({ polyline: {
          positions: C.Cartesian3.fromDegreesArray(flat), width: 1.2 + ed.c * 4,
          material: rampColor(C, ed.c).withAlpha(0.35 + ed.c * 0.6), clampToGround: true } }));
      });
    }
    if (fly !== false && any) {
      const padLon = (e - w) * 0.15 + 0.003, padLat = (n - s) * 0.15 + 0.003;
      viewer.camera.flyTo({ destination: C.Rectangle.fromDegrees(w - padLon, s - padLat, e + padLon, n + padLat), duration: 2 });
    }
  }

  function graphHtml(res) {
    if (!res) return '';
    if (!res.ok) return '<div class="ac-msg">' + (res.message || 'The graph analysis did not finish.') +
      (res.detail ? '<br><span style="color:#8aa06a;font-size:11px">Detail: ' + res.detail + '</span>' : '') + '</div>';
    let legend = '', nums = '';
    if (res.mode === 'blocks') {
      nums = '<div class="ac-nums"><div><span>Blocks</span><b>' + res.block_count + '</b></div>' +
        '<div><span>Typical size</span><b>' + res.median_ha + ' ha</b></div></div>';
    } else {
      legend = '<div class="gr-legend"><span>Quiet</span><i class="gr-ramp"></i><span>Backbone</span></div>';
      nums = '<div class="ac-nums"><div><span>Roads</span><b>' + res.road_count + '</b></div>' +
        '<div><span>Junctions</span><b>' + res.junctions + '</b></div>' +
        '<div><span>Street length</span><b>' + Math.round(res.total_km) + ' km</b></div></div>';
    }
    return '<div class="ac-sentence">' + res.sentence + '</div>' + legend + nums +
      '<details class="ac-how"><summary>How Atlas worked this out</summary><ol>' +
      (res.steps || []).map(x => '<li>' + x + '</li>').join('') + '</ol></details>' +
      '<details class="ac-how"><summary>What to keep in mind</summary><ul>' +
      (res.limits || []).map(x => '<li>' + x + '</li>').join('') + '</ul></details>' +
      '<div class="ac-src">' + (res.source || '') + '</div>';
  }

  const css5 = document.createElement('style');
  css5.textContent =
    '.gr-legend{display:flex;align-items:center;gap:8px;margin-top:9px;font-size:11.5px;color:#8aa06a;}' +
    '.gr-ramp{flex:1;height:7px;border-radius:4px;background:linear-gradient(90deg,#465a2d,#76b900,#ebff96);}';
  document.head.appendChild(css5);

  window.AtlasGraph = { parse: graphParse, run: graphRun, draw: graphDraw, clear: graphClear, html: graphHtml };

  // ─── Destinations graph: famous places connected, with why each is known ────
  const PLACES_WORDS = /\b(famous|destinations?|landmarks?|tourist|attractions?|places to (?:visit|see|go)|things to (?:see|do)|best places?|top places?|must[- ]see|sightseeing|notable places|points of interest|what(?:'s| is) (?:famous|special|worth seeing)|worth (?:visiting|seeing)|which language|what language|language (?:spoken|people speak|of)|mother tongue|people speak)\b/i;
  const PLACES_NOUN = /\b(?:best|famous|top|tourist|notable)\s+(?:places?|destinations?|spots?|attractions?)\b/i;

  function placesParse(text) {
    const t = (text || '').trim();
    if (!t || !PLACES_WORDS.test(t)) return null;
    let place = extractPlace(t);
    // "in/around/near X"
    if (!place) { const fm = t.match(/\b(?:in|at|around|near|of|about|to|for)\s+([A-Za-z][A-Za-z .'-]+?)(?=[?.!,]|$)/i); if (fm) place = fm[1].trim() || null; }
    // "X best places", "X famous places" (place before the keyword)
    if (!place) { const lm = t.match(/^([A-Za-z][A-Za-z .'-]+?)\s+(?:best|famous|top|tourist|notable)\s+(?:places?|destinations?|spots?|attractions?)/i); if (lm) place = lm[1].trim() || null; }
    // "best places X" (place right after the noun)
    if (!place) { const rm = t.match(new RegExp(PLACES_NOUN.source + "\\s+([A-Za-z][A-Za-z .'-]+?)(?=[?.!,]|$)", 'i')); if (rm) place = rm[1].trim() || null; }
    if (!place) return null;
    return { place, radius_m: 10000 };
  }

  async function placesRun(opts) {
    let { lat, lon, place } = opts;
    if ((lat == null || lon == null) && place) { const g = await geocodeName(place); if (g) { lat = g.lat; lon = g.lon; place = (g.label || place).split(',')[0]; } }
    if (lat == null || lon == null) return { ok: false, message: 'Tell me the place too, e.g. "famous places in Madurai".' };
    const q = new URLSearchParams({ lat, lon, radius_m: opts.radius_m || 10000, place: place || '' });
    try {
      const r = await fetch(apiBase() + '/api/places?' + q.toString());
      if (!r.ok) return { ok: false, message: 'The places service answered with an error (' + r.status + ').' };
      const res = await r.json(); res._loc = { lat, lon, place }; return res;
    } catch (e) {
      return { ok: false, message: 'The destinations graph runs on the Atlas backend. Start it with "python server.py" and try again.' };
    }
  }

  function placesClear(viewer) {
    if (viewer && viewer._atlasPlaces) viewer._atlasPlaces.forEach(e => viewer.entities.remove(e));
    if (viewer) viewer._atlasPlaces = [];
    if (viewer && viewer._placesHandler) { try { viewer._placesHandler.destroy(); } catch (e) {} viewer._placesHandler = null; }
    hidePlaceCard(viewer);
  }

  // A small card over the globe with the place's name and its story, so people
  // learn what a place is without leaving Atlas for Wikipedia.
  function showPlaceCard(viewer, nd) {
    const host = viewer.container || (viewer.cesiumWidget && viewer.cesiumWidget.container);
    if (!host) return;
    let card = viewer._placesCard;
    if (!card) {
      card = document.createElement('div'); card.className = 'pl-card';
      if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
      host.appendChild(card); viewer._placesCard = card;
    }
    const langs = viewer._placesLangs || [];
    const langTag = langs.length ? ('<span class="pl-card-tag">Spoken here: ' + langs.join(', ') + '</span>') : '';
    card.innerHTML = '<button class="pl-card-x" aria-label="close">&times;</button>' +
      '<h4>' + nd.title + '</h4>' + langTag +
      '<p>' + (nd.why || 'No description is written for this place yet.') + '</p>';
    card.querySelector('.pl-card-x').onclick = () => hidePlaceCard(viewer);
    card.style.display = 'block';
  }
  function hidePlaceCard(viewer) {
    if (viewer && viewer._placesCard) viewer._placesCard.style.display = 'none';
  }

  function placesDraw(viewer, C, res, fly) {
    if (!viewer || !C || !res || !res.ok) return;
    placesClear(viewer);
    viewer._placesLangs = res.languages || [];
    viewer._placesRegion = res.region || '';
    const N = res.nodes || [];
    let w = 180, s = 90, e = -180, n = -90, any = false;
    const ext = (lo, la) => { w = Math.min(w, lo); e = Math.max(e, lo); s = Math.min(s, la); n = Math.max(n, la); any = true; };
    // connecting lines first (under the nodes): red and glowing, easy to see
    (res.edges || []).forEach(([i, j]) => {
      const a = N[i], b = N[j]; if (!a || !b) return;
      viewer._atlasPlaces.push(viewer.entities.add({ polyline: {
        positions: C.Cartesian3.fromDegreesArray([a.lon, a.lat, b.lon, b.lat]),
        width: 6, clampToGround: true,
        material: new C.PolylineGlowMaterialProperty({ glowPower: 0.22, taperPower: 1.0,
          color: C.Color.fromCssColorString('#ff2d20') }) } }));
    });
    // styling by priority: first = big gold, second = lime, third = small, dim.
    const STYLE = {
      1: { color: '#ffd23f', size: 16, font: '700 14px system-ui', labelFar: 300000 },  // top 10: always labelled
      2: { color: '#9eea3c', size: 9, font: '600 12px system-ui', labelFar: 26000 },     // rest: label on zoom-in
      3: { color: '#6fae2e', size: 6, font: '500 11px system-ui', labelFar: 20000 },
    };
    // Draw third priority first, first priority last, so gold sits on top.
    [3, 2, 1].forEach(pr => N.forEach((nd, idx) => {
      if ((nd.priority || 3) !== pr) return;
      ext(nd.lon, nd.lat);
      const st = STYLE[pr];
      const ent = viewer.entities.add({
        position: C.Cartesian3.fromDegrees(nd.lon, nd.lat),
        point: { pixelSize: st.size, color: C.Color.fromCssColorString(st.color),
          outlineColor: C.Color.fromCssColorString('#1b2410'), outlineWidth: pr === 1 ? 3 : 2,
          heightReference: C.HeightReference.CLAMP_TO_GROUND, disableDepthTestDistance: Number.POSITIVE_INFINITY },
        label: { text: nd.title, font: st.font, fillColor: C.Color.fromCssColorString(pr === 1 ? '#fff6d8' : '#eef7df'),
          style: C.LabelStyle.FILL_AND_OUTLINE, outlineColor: C.Color.fromCssColorString('#0a0c08'), outlineWidth: 3,
          verticalOrigin: C.VerticalOrigin.BOTTOM, pixelOffset: new C.Cartesian2(0, -(st.size - 1)),
          heightReference: C.HeightReference.CLAMP_TO_GROUND, disableDepthTestDistance: Number.POSITIVE_INFINITY,
          scaleByDistance: new C.NearFarScalar(2000, 1.0, 80000, 0.5),
          // third-priority labels fade out when zoomed away, so the map stays clean
          translucencyByDistance: new C.NearFarScalar(st.labelFar * 0.6, 1.0, st.labelFar, 0.0) } });
      ent._place = nd;
      viewer._atlasPlaces.push(ent);
    }));
    // click a node to show its story right here on the map (no leaving the app)
    const h = new C.ScreenSpaceEventHandler(viewer.scene.canvas);
    h.setInputAction((ev) => {
      const picked = viewer.scene.pick(ev.position);
      if (picked && picked.id && picked.id._place) showPlaceCard(viewer, picked.id._place);
      else hidePlaceCard(viewer);
    }, C.ScreenSpaceEventType.LEFT_CLICK);
    viewer._placesHandler = h;
    if (fly !== false && any) {
      const padLon = (e - w) * 0.16 + 0.01, padLat = (n - s) * 0.16 + 0.01;
      viewer.camera.flyTo({ destination: C.Rectangle.fromDegrees(w - padLon, s - padLat, e + padLon, n + padLat), duration: 2 });
    }
  }

  function placesHtml(res) {
    if (!res) return '';
    if (!res.ok) return '<div class="ac-msg">' + (res.message || 'The destinations graph did not finish.') +
      (res.detail ? '<br><span style="color:#8aa06a;font-size:11px">Detail: ' + res.detail + '</span>' : '') + '</div>';
    const dot = { 1: '#ffd23f', 2: '#9eea3c', 3: '#6fae2e' };
    const heading = { 1: 'First priority', 2: 'Second priority', 3: 'Third priority' };
    let list = '';
    [1, 2, 3].forEach(pr => {
      const group = (res.nodes || []).filter(nd => (nd.priority || 3) === pr);
      if (!group.length) return;
      list += '<div class="pl-head"><i style="background:' + dot[pr] + '"></i>' + heading[pr] + ' <b>' + group.length + '</b></div>';
      list += group.map(nd => '<div class="pl-item"><b>' + nd.title + '</b>' +
        (nd.why ? '<span>' + nd.why + '</span>' : '') + '</div>').join('');
    });
    const langBox = (res.languages && res.languages.length)
      ? '<div class="pl-langbox"><span>Language</span><b>' + res.languages.join(', ') + '</b></div>' : '';
    return '<div class="ac-sentence">' + res.sentence + '</div>' +
      '<div class="ac-nums"><div><span>Places</span><b>' + res.count + '</b></div>' +
      '<div><span>Links</span><b>' + (res.edges || []).length + '</b></div>' + langBox + '</div>' +
      '<div class="pl-list">' + list + '</div>' +
      '<details class="ac-how"><summary>How Atlas worked this out</summary><ol>' +
      (res.steps || []).map(x => '<li>' + x + '</li>').join('') + '</ol></details>' +
      '<details class="ac-how"><summary>What to keep in mind</summary><ul>' +
      (res.limits || []).map(x => '<li>' + x + '</li>').join('') + '</ul></details>' +
      '<div class="ac-src">' + (res.source || '') + '</div>';
  }

  const css6 = document.createElement('style');
  css6.textContent =
    '.pl-list{margin-top:10px;display:flex;flex-direction:column;gap:6px;}' +
    '.pl-head{display:flex;align-items:center;gap:7px;font-size:12px;color:#cfe8b0;font-weight:700;margin:8px 0 2px;text-transform:uppercase;letter-spacing:.4px;}' +
    '.pl-head i{width:11px;height:11px;border-radius:50%;display:inline-block;} .pl-head b{color:#8aa06a;font-weight:600;}' +
    '.pl-lang{margin-top:9px;font-size:12.5px;color:#9ab07a;background:rgba(118,185,0,.07);border:1px solid rgba(118,185,0,.22);border-radius:9px;padding:7px 11px;}' +
    '.pl-lang b{color:#ebff96;} .pl-lang span{color:#8aa06a;}' +
    '.pl-langbox b{font-size:14px !important;line-height:1.3;color:#ebff96;}' +
    '.pl-item{background:#141811;border:1px solid #2a3024;border-radius:9px;padding:8px 11px;font-size:12.5px;}' +
    '.pl-item b{color:#9eea3c;font-weight:700;display:block;margin-bottom:2px;}' +
    '.pl-item span{color:#b9cda3;line-height:1.4;}' +
    '.pl-card{position:absolute;left:50%;bottom:22px;transform:translateX(-50%);z-index:50;display:none;' +
      'max-width:360px;width:calc(100% - 32px);background:rgba(10,14,8,.96);border:1px solid #3a4a2a;' +
      'border-radius:12px;padding:13px 15px;box-shadow:0 10px 30px rgba(0,0,0,.5);color:#e7efe7;}' +
    '.pl-card h4{font-size:15px;margin:0 22px 3px 0;color:#ffd23f;}' +
    '.pl-card p{font-size:12.5px;line-height:1.5;color:#cfe0bd;margin-top:5px;}' +
    '.pl-card-tag{font-size:11px;color:#8aa06a;}' +
    '.pl-card-x{position:absolute;top:8px;right:10px;background:none;border:none;color:#9ab07a;font-size:20px;cursor:pointer;line-height:1;}' +
    '.pl-card-x:hover{color:#fff;}';
  document.head.appendChild(css6);

  // The spoken language of a place, worked out in the browser from the place's
  // state/country, so it never depends on the backend. Reliable for known places.
  const IN_STATE_LANG = {
    'Tamil Nadu': 'Tamil', 'Kerala': 'Malayalam', 'Karnataka': 'Kannada',
    'Andhra Pradesh': 'Telugu', 'Telangana': 'Telugu', 'Maharashtra': 'Marathi',
    'Gujarat': 'Gujarati', 'West Bengal': 'Bengali', 'Punjab': 'Punjabi',
    'Odisha': 'Odia', 'Assam': 'Assamese', 'Bihar': 'Hindi', 'Uttar Pradesh': 'Hindi',
    'Madhya Pradesh': 'Hindi', 'Rajasthan': 'Hindi', 'Haryana': 'Hindi',
    'Jharkhand': 'Hindi', 'Chhattisgarh': 'Hindi', 'Uttarakhand': 'Hindi',
    'Himachal Pradesh': 'Hindi', 'Delhi': 'Hindi', 'Goa': 'Konkani',
    'Manipur': 'Meitei', 'Tripura': 'Bengali', 'Sikkim': 'Nepali',
    'Jammu and Kashmir': 'Urdu', 'Puducherry': 'Tamil',
  };
  const CC_LANG = {
    in: ['Hindi', 'English'], us: ['English'], gb: ['English'], fr: ['French'],
    de: ['German'], jp: ['Japanese'], cn: ['Chinese'], it: ['Italian'], es: ['Spanish'],
    pt: ['Portuguese'], br: ['Portuguese'], ru: ['Russian'], kr: ['Korean'], th: ['Thai'],
    ae: ['Arabic'], sa: ['Arabic'], eg: ['Arabic'], tr: ['Turkish'], nl: ['Dutch'],
    lk: ['Sinhala', 'Tamil'], np: ['Nepali'], bd: ['Bengali'], pk: ['Urdu', 'English'],
    my: ['Malay'], sg: ['English'], ph: ['Filipino', 'English'], au: ['English'],
    ca: ['English', 'French'], mx: ['Spanish'], id: ['Indonesian'], vn: ['Vietnamese'],
  };

  async function placesLanguage(place, lat, lon) {
    try {
      const r = await fetch('https://nominatim.openstreetmap.org/search?format=json&limit=1&addressdetails=1&extratags=1&q=' + encodeURIComponent(place || ''));
      if (r.ok) {
        const d = await r.json();
        if (Array.isArray(d) && d[0]) {
          const a = d[0].address || {};
          const cc = (a.country_code || '').toLowerCase();
          const district = a.state_district || a.county || a.city_district;
          const region = [district, a.state, a.country].filter(Boolean).join(', ') || null;
          let langs = [];
          if (cc === 'in') { const sl = IN_STATE_LANG[(a.state || '').trim()]; if (sl) langs = [sl].concat(sl !== 'English' ? ['English'] : []); }
          if (!langs.length) langs = CC_LANG[cc] || [];
          return { languages: langs.slice(0, 3), region };
        }
      }
    } catch (e) {}
    // Fall back to the backend if the browser lookup failed.
    try { const r = await fetch(apiBase() + '/api/language?place=' + encodeURIComponent(place || '')); if (r.ok) return await r.json(); } catch (e) {}
    return { languages: [], region: null };
  }

  window.AtlasPlaces = { parse: placesParse, run: placesRun, draw: placesDraw, clear: placesClear, html: placesHtml, language: placesLanguage };

  // Wipe every Atlas overlay from the globe. Call this before a new query draws
  // so one question shows one clean layer, with no leftover lines from before.
  // Pass a name to keep that one layer (e.g. keep 'route' while scanning along it).
  function clearAll(viewer, keep) {
    if (!viewer) return;
    const layers = { change: window.AtlasChange, land: window.AtlasLand, reach: window.AtlasReach,
      transit: window.AtlasTransit, features: window.AtlasFeatures, route: window.AtlasRoute,
      graph: window.AtlasGraph, places: window.AtlasPlaces };
    Object.keys(layers).forEach(k => {
      if (k !== keep && layers[k] && layers[k].clear) { try { layers[k].clear(viewer); } catch (e) {} }
    });
  }
  window.AtlasClearAll = clearAll;
})();
