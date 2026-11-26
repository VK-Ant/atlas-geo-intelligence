/**
 * GlobeEngine - a minimal 3D globe the assistant can fly around.
 *
 * Built on CesiumJS (Apache 2.0). Keyless by default: Esri World Imagery, no
 * token needed, works out of the box. If a Cesium ion token or a Google Maps
 * key is provided, it upgrades to Google Photorealistic 3D Tiles.
 *
 * Geocoding uses OpenStreetMap Nominatim (keyless). For production or heavy
 * use, swap geocode() for a keyed provider (Google, Mapbox) to respect rate
 * limits.
 *
 * Expects the Cesium global on window (load it via a <script> tag, or
 * `npm i cesium` with a Vite Cesium plugin). No restricted data, no branding.
 *
 * Usage:
 *   const globe = new GlobeEngine('globeContainer');
 *   await globe.init({ googleKey: null, ionToken: null });
 *   await globe.flyToPlace('Meenakshi Amman Temple, Madurai');
 *   globe.handleMapAction({ action: 'flyToPlace', place: 'Paris, France' });
 */

const ESRI_WORLD_IMAGERY =
  'https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';

const NOMINATIM = 'https://nominatim.openstreetmap.org/search';
const PHOTON = 'https://photon.komoot.io/api/';   // keyless backup geocoder
const OPEN_METEO = 'https://api.open-meteo.com/v1/forecast';

// WMO weather codes to short text. Free Open-Meteo returns these.
const WMO = {
  0: 'Clear sky', 1: 'Mainly clear', 2: 'Partly cloudy', 3: 'Overcast',
  45: 'Fog', 48: 'Rime fog', 51: 'Light drizzle', 53: 'Drizzle',
  55: 'Heavy drizzle', 61: 'Light rain', 63: 'Rain', 65: 'Heavy rain',
  66: 'Freezing rain', 67: 'Freezing rain', 71: 'Light snow', 73: 'Snow',
  75: 'Heavy snow', 77: 'Snow grains', 80: 'Light showers', 81: 'Showers',
  82: 'Violent showers', 85: 'Snow showers', 86: 'Snow showers',
  95: 'Thunderstorm', 96: 'Thunderstorm, hail', 99: 'Thunderstorm, hail',
};

export function weatherText(code) {
  return WMO[code] || 'Unknown';
}

export class GlobeEngine {
  constructor(containerId) {
    this.containerId = containerId;
    this.viewer = null;
    this.Cesium = null;
    this._marker = null;
    this._orbitHandler = null;
    this._photoreal = false;
  }

  /**
   * Initialise the globe.
   * opts.googleKey  - Google Maps key for Photorealistic 3D Tiles (optional)
   * opts.ionToken   - Cesium ion token (optional, enables ion assets)
   */
  async init(opts = {}) {
    const Cesium = window.Cesium;
    if (!Cesium) {
      throw new Error(
        'Cesium not found. Load it via a script tag or install the cesium package.'
      );
    }
    this.Cesium = Cesium;

    const ionToken = opts.ionToken || window.ATLAS_ION_TOKEN;
    if (ionToken) {
      Cesium.Ion.defaultAccessToken = ionToken;
    }

    // Keyless base layer: Esri World Imagery. No ion call, no token.
    const baseLayer = new Cesium.ImageryLayer(
      new Cesium.UrlTemplateImageryProvider({
        url: ESRI_WORLD_IMAGERY,
        maximumLevel: 19,
        credit: 'Imagery (c) Esri',
      })
    );

    this.viewer = new Cesium.Viewer(this.containerId, {
      baseLayer,
      baseLayerPicker: false,
      geocoder: false,
      timeline: false,
      animation: false,
      homeButton: false,
      sceneModePicker: false,
      navigationHelpButton: false,
      fullscreenButton: false,
      infoBox: false,
      selectionIndicator: false,
    });

    // Hide the Cesium credit bar overlay clutter but keep attribution visible.
    this.viewer.scene.globe.enableLighting = false;

    // Optional 3D terrain (free Cesium ion token) for realistic hill relief.
    if (ionToken) {
      try {
        this.viewer.terrainProvider = await Cesium.createWorldTerrainAsync({ requestVertexNormals: true });
      } catch (e) {
        console.warn('[Globe] 3D terrain unavailable:', e.message);
      }
    }

    // Click anywhere on the globe to identify that place (reverse geocoding).
    this._enableClickIdentify();

    // Optional upgrade: Google Photorealistic 3D Tiles.
    if (opts.googleKey) {
      try {
        Cesium.GoogleMaps.defaultApiKey = opts.googleKey;
        const tileset = await Cesium.createGooglePhotorealistic3DTileset();
        this.viewer.scene.primitives.add(tileset);
        this._photoreal = true;
      } catch (e) {
        console.warn('[Globe] Google 3D tiles unavailable, staying 2D:', e.message);
      }
    } else if (ionToken) {
      // Free route: the same Google Photorealistic 3D Tiles, streamed through
      // Cesium ion on the free token (asset 2275207, non-commercial use).
      await this.enablePhotoreal();
    }

    // Gentle starting view of the whole globe.
    this.viewer.camera.flyHome(0);
    return true;
  }

  /** Turn on realistic textured 3D (Google Photorealistic 3D Tiles via the
   * free Cesium ion token). The plain globe is hidden while it is on, because
   * the two surfaces overlap and flicker. Returns true when it loaded. */
  async enablePhotoreal() {
    const Cesium = this.Cesium;
    if (this._photorealTileset) return true;
    try {
      const tileset = await Cesium.Cesium3DTileset.fromIonAssetId(2275207);
      this.viewer.scene.primitives.add(tileset);
      this.viewer.scene.globe.show = false;
      this._photorealTileset = tileset;
      this._photoreal = true;
      return true;
    } catch (e) {
      console.warn('[Globe] Realistic 3D unavailable, staying on satellite:', e.message);
      return false;
    }
  }

  disablePhotoreal() {
    if (!this._photorealTileset) return;
    this.viewer.scene.primitives.remove(this._photorealTileset);
    this._photorealTileset = null;
    this._photoreal = false;
    this.viewer.scene.globe.show = true;
  }

  /** Entry point the socket layer calls with a brain map_action. */
  handleMapAction(action) {
    if (!action || !action.action) return;
    if (action.action === 'flyToPlace' && action.place) {
      return this.flyToPlace(action.place);
    }
    if (action.action === 'flyTo' && action.lat != null && action.lon != null) {
      return this.flyTo(action.lat, action.lon, { label: action.label });
    }
  }

  /** Geocode a place name to coordinates, then fly there. */
  async flyToPlace(place) {
    const loc = await this.geocode(place);
    if (!loc) {
      console.warn('[Globe] No geocode result for:', place);
      return null;
    }
    this.flyTo(loc.lat, loc.lon, { label: loc.label || place, bbox: loc.bbox });
    return loc;
  }

  /** Geocode a place name. Cached, retried, with a backup provider so the
   * globe reliably moves instead of silently failing on a rate limit. */
  async geocode(query) {
    const key = (query || '').toLowerCase().trim();
    if (!key) return null;
    if (!this._geoCache) this._geoCache = new Map();
    if (this._geoCache.has(key)) return this._geoCache.get(key);

    let result = await this._geoNominatim(query);
    if (!result) result = await this._geoPhoton(query);
    if (result) this._geoCache.set(key, result);
    else console.warn('[Globe] Could not geocode:', query);
    return result;
  }

  async _fetchJson(url, tries = 2) {
    for (let i = 0; i < tries; i++) {
      try {
        const res = await fetch(url, { headers: { Accept: 'application/json' } });
        if (res.ok) return await res.json();
      } catch (e) { /* retry */ }
      await new Promise((r) => setTimeout(r, 400));
    }
    return null;
  }

  async _geoNominatim(query) {
    const url = `${NOMINATIM}?format=json&limit=1&q=${encodeURIComponent(query)}`;
    const data = await this._fetchJson(url);
    if (!Array.isArray(data) || data.length === 0) return null;
    const hit = data[0];
    return {
      lat: parseFloat(hit.lat),
      lon: parseFloat(hit.lon),
      label: hit.display_name,
      bbox: hit.boundingbox,   // [south, north, west, east]
    };
  }

  async _geoPhoton(query) {
    const url = `${PHOTON}?q=${encodeURIComponent(query)}&limit=1`;
    const data = await this._fetchJson(url);
    const f = data && data.features && data.features[0];
    if (!f || !f.geometry) return null;
    const [lon, lat] = f.geometry.coordinates;
    const p = f.properties || {};
    const label = [p.name, p.city, p.state, p.country].filter(Boolean).join(', ');
    let bbox;
    if (p.extent && p.extent.length === 4) {
      // Photon extent = [west, north, east, south] -> [south, north, west, east]
      bbox = [p.extent[3], p.extent[1], p.extent[0], p.extent[2]];
    }
    return { lat, lon, label: label || query, bbox };
  }

  /** Current weather plus a 4-day forecast for a coordinate via Open-Meteo
   * (free, no key). Returns a structured object (current conditions, feels-like,
   * coordinates, and a forecast array) or null. */
  async getWeather(lat, lon) {
    const url = `${OPEN_METEO}?latitude=${lat}&longitude=${lon}` +
      `&current=temperature_2m,relative_humidity_2m,apparent_temperature,wind_speed_10m,weather_code` +
      `&daily=temperature_2m_max,temperature_2m_min,weather_code,precipitation_probability_max,sunrise,sunset` +
      `&forecast_days=4&timezone=auto`;
    try {
      const res = await fetch(url);
      if (!res.ok) return null;
      const d = await res.json();
      const c = d.current || {};
      const dy = d.daily || {};
      const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
      const forecast = [];
      if (dy.time) {
        for (let i = 0; i < dy.time.length; i++) {
          forecast.push({
            day: i === 0 ? 'Today' : days[new Date(dy.time[i]).getDay()],
            max: dy.temperature_2m_max ? Math.round(dy.temperature_2m_max[i]) : null,
            min: dy.temperature_2m_min ? Math.round(dy.temperature_2m_min[i]) : null,
            code: dy.weather_code ? dy.weather_code[i] : null,
            text: weatherText(dy.weather_code ? dy.weather_code[i] : null),
            rain: dy.precipitation_probability_max ? dy.precipitation_probability_max[i] : null,
          });
        }
      }
      const sr = dy.sunrise && dy.sunrise[0] ? dy.sunrise[0].slice(11, 16) : null;
      const ss = dy.sunset && dy.sunset[0] ? dy.sunset[0].slice(11, 16) : null;
      return {
        lat, lon,
        tempC: c.temperature_2m,
        feelsC: c.apparent_temperature,
        humidity: c.relative_humidity_2m,
        windKph: c.wind_speed_10m,
        code: c.weather_code,
        text: weatherText(c.weather_code),
        sunrise: sr, sunset: ss,
        forecast,
      };
    } catch (e) {
      console.warn('[Globe] Weather failed:', e.message);
      return null;
    }
  }

  /** Camera height that frames a geocoder bounding box. Small landmark ->
   * close, whole city -> far. Keeps the view sensible for any place size. */
  _heightFromBbox(bbox, lat) {
    try {
      const s = parseFloat(bbox[0]), n = parseFloat(bbox[1]);
      const w = parseFloat(bbox[2]), e = parseFloat(bbox[3]);
      const latM = Math.abs(n - s) * 111000;
      const lonM = Math.abs(e - w) * 111000 * Math.cos(lat * Math.PI / 180);
      const span = Math.max(latM, lonM, 200);
      let h = span * (this._photoreal ? 1.0 : 0.85);
      // Towns and hill stations have a large bounding box (the town plus the
      // hills around it), which otherwise parks the camera too far out. Pull
      // place-sized spans in close so you actually see the location.
      if (!this._photoreal && span < 55000) h = Math.min(h, 14000);
      return Math.min(Math.max(h, this._photoreal ? 300 : 450), 6000000);
    } catch (e) {
      return null;
    }
  }

  /** Photo + short description of the place from Wikipedia (free, keyless).
   * Returns { photo, extract }. Note: Wikipedia images carry per-image
   * licenses; fine for a demo, check attribution before commercial use. */
  async getPlaceInfo(name) {
    const q = (name || '').split(',')[0].trim();
    if (!q) return { photo: null, extract: '' };
    const url = 'https://en.wikipedia.org/w/api.php?action=query&generator=search' +
      `&gsrsearch=${encodeURIComponent(q)}&gsrlimit=1&prop=pageimages|extracts` +
      '&piprop=thumbnail&pithumbsize=480&exintro&explaintext&exsentences=2' +
      '&format=json&origin=*';
    const data = await this._fetchJson(url);
    const pages = data && data.query && data.query.pages;
    if (!pages) return { photo: null, extract: '' };
    for (const k in pages) {
      const p = pages[k];
      return {
        photo: (p.thumbnail && p.thumbnail.source) || null,
        extract: (p.extract || '').trim(),
      };
    }
    return { photo: null, extract: '' };
  }

  /** Fly the camera to a coordinate and drop a labelled marker. */
  flyTo(lat, lon, opts = {}) {
    const Cesium = this.Cesium;
    // Frame by the place's real size when we have a bounding box.
    let height = opts.height;
    if (!height && opts.bbox) height = this._heightFromBbox(opts.bbox, lat);
    if (!height) height = this._photoreal ? 600 : 2200;

    this.viewer.camera.flyTo({
      destination: Cesium.Cartesian3.fromDegrees(lon, lat, height),
      orientation: {
        heading: Cesium.Math.toRadians(0),
        // Oblique angle so you arrive looking at the scene from a tilt, not
        // straight down. Drag with the right mouse button to tilt further and
        // scroll to zoom closer (down to a few metres).
        pitch: Cesium.Math.toRadians(this._photoreal ? -30 : -42),
        roll: 0,
      },
      duration: 3,
    });
    this.addMarker(lat, lon, opts.label);
  }

  /** Replace the current marker with a pin at lat/lon. The pin draws on top
   * of the terrain (never hidden behind a hill) and a soft beacon pulses under
   * it so the exact point is easy to find at any zoom level. */
  addMarker(lat, lon, label) {
    const Cesium = this.Cesium;
    const ON_TOP = Number.POSITIVE_INFINITY;   // disableDepthTestDistance
    if (this._marker) { this.viewer.entities.remove(this._marker); this._marker = null; }
    if (this._markerPulse) { this.viewer.entities.remove(this._markerPulse); this._markerPulse = null; }

    const pos = Cesium.Cartesian3.fromDegrees(lon, lat, 0);
    const green = Cesium.Color.fromCssColorString('#76b900');

    // Pulsing beacon (grows and fades) so the location is obvious.
    const t0 = Date.now();
    const phase = () => ((Date.now() - t0) % 1600) / 1600;
    this._markerPulse = this.viewer.entities.add({
      position: pos,
      point: {
        pixelSize: new Cesium.CallbackProperty(() => 10 + 30 * Math.sin(phase() * Math.PI), false),
        color: new Cesium.CallbackProperty(() => green.withAlpha(0.45 * (1 - phase())), false),
        heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
        disableDepthTestDistance: ON_TOP,
      },
    });

    // The pin itself: a real map pin, always on top, kept a sensible size.
    const pin = new Cesium.PinBuilder().fromColor(green, 46);
    this._marker = this.viewer.entities.add({
      position: pos,
      billboard: {
        image: pin.toDataURL(),
        verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
        heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
        disableDepthTestDistance: ON_TOP,
        scaleByDistance: new Cesium.NearFarScalar(5.0e2, 1.0, 3.0e7, 0.35),
      },
      label: label
        ? {
            text: label.length > 40 ? label.slice(0, 40) + '...' : label,
            font: '600 14px sans-serif',
            fillColor: Cesium.Color.WHITE,
            showBackground: true,
            backgroundColor: Cesium.Color.fromCssColorString('rgba(0,0,0,0.65)'),
            verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
            pixelOffset: new Cesium.Cartesian2(0, -52),
            heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
            disableDepthTestDistance: ON_TOP,
            scaleByDistance: new Cesium.NearFarScalar(5.0e2, 1.0, 3.0e7, 0.6),
          }
        : undefined,
    });
  }

  /** Toggle a free, keyless live rain radar layer (RainViewer) over the globe.
   * Returns the new state (true = on). Safe to call repeatedly. */
  async toggleRain() {
    if (this._rainLayer) { this.disableRain(); return false; }
    await this.enableRain();
    return !!this._rainLayer;
  }

  async enableRain() {
    const Cesium = this.Cesium;
    try {
      const meta = await this._fetchJson('https://api.rainviewer.com/public/weather-maps.json');
      const frames = meta && meta.radar && (meta.radar.nowcast || meta.radar.past);
      const host = meta && meta.host;
      if (!host || !frames || !frames.length) return false;
      const frame = frames[frames.length - 1];   // most recent frame
      // RainViewer tiles are standard XYZ. colour scheme 4, smooth on, snow on.
      const url = `${host}${frame.path}/256/{z}/{x}/{y}/4/1_1.png`;
      const provider = new Cesium.UrlTemplateImageryProvider({ url, maximumLevel: 7 });
      this._rainLayer = this.viewer.imageryLayers.addImageryProvider(provider);
      this._rainLayer.alpha = 0.6;
      return true;
    } catch (e) {
      console.warn('[Globe] Rain radar unavailable:', e.message);
      return false;
    }
  }

  disableRain() {
    if (this._rainLayer) {
      this.viewer.imageryLayers.remove(this._rainLayer, true);
      this._rainLayer = null;
    }
  }

  /** Left-click the globe to identify the spot: drops a pin and reverse-geocodes
   * the name. Set globe.onIdentify = ({name,lat,lon}) => ... to react to it. */
  _enableClickIdentify() {
    const C = this.Cesium, v = this.viewer;
    const handler = new C.ScreenSpaceEventHandler(v.scene.canvas);
    handler.setInputAction(async (click) => {
      let cart = null;
      const ray = v.camera.getPickRay(click.position);
      if (ray) cart = v.scene.globe.pick(ray, v.scene);
      if (!cart) cart = v.camera.pickEllipsoid(click.position, v.scene.globe.ellipsoid);
      if (!cart) return;
      const cc = C.Cartographic.fromCartesian(cart);
      const lat = C.Math.toDegrees(cc.latitude), lon = C.Math.toDegrees(cc.longitude);
      const coordLabel = 'Lat ' + lat.toFixed(3) + ', Lon ' + lon.toFixed(3);
      this.addMarker(lat, lon, coordLabel);
      const name = await this._reverseGeocode(lat, lon);
      if (name) this.addMarker(lat, lon, name.split(',').slice(0, 2).join(',') + '  (' + coordLabel + ')');
      if (typeof this.onIdentify === 'function') this.onIdentify({ name, lat, lon });
    }, C.ScreenSpaceEventType.LEFT_CLICK);
    this._clickHandler = handler;
  }

  async _reverseGeocode(lat, lon) {
    const d = await this._fetchJson('https://nominatim.openstreetmap.org/reverse?format=json&lat=' + lat + '&lon=' + lon);
    return d && d.display_name ? d.display_name : null;
  }

  /** Slowly orbit the current marker. Call stopOrbit() to end. */
  startOrbit(degreesPerSecond = 8) {
    if (!this._marker || this._orbitHandler) return;
    const Cesium = this.Cesium;
    const rate = Cesium.Math.toRadians(degreesPerSecond);
    this._orbitHandler = this.viewer.clock.onTick.addEventListener(() => {
      this.viewer.camera.rotate(Cesium.Cartesian3.UNIT_Z, -rate / 60);
    });
  }

  stopOrbit() {
    if (this._orbitHandler) {
      this._orbitHandler();
      this._orbitHandler = null;
    }
  }

  dispose() {
    this.stopOrbit();
    if (this.viewer && !this.viewer.isDestroyed()) {
      this.viewer.destroy();
    }
    this.viewer = null;
  }
}
