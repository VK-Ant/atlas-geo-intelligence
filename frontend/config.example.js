// Copy this file to config.js and (optionally) fill in your token.
// config.js is gitignored, so your key never gets committed.
//
//     cp config.example.js config.js
//
// Atlas runs fully WITHOUT any key: the globe and the Climate map use the
// keyless Esri satellite base, and every data source is free. The token below
// is optional and only adds 3D terrain and buildings to the globe and Climate.

// Cesium ion free-tier token — OPTIONAL.
// Get one free at https://ion.cesium.com  ->  Access Tokens  ->  copy the default token.
// Leave it as '' to run keyless.
window.ATLAS_ION_TOKEN = '';

// Google Photorealistic 3D Tiles (the Google Earth style photoreal 3D on the Flood page) — OPTIONAL.
// Two ways to switch it on (it is NOT keyless):
//   A) In your Cesium ion account, add/enable "Google Photorealistic 3D Tiles" (free tier). The
//      ATLAS_ION_TOKEN above is then enough — leave the key below as ''.
//   B) Or paste a Google Maps Platform API key with the "Map Tiles API" enabled (needs billing).
// Without either, the map falls back to flat Esri satellite.
window.ATLAS_GOOGLE_KEY = '';
