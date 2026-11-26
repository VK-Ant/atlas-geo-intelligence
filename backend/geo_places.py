"""
Atlas destinations graph: the famous places of a city, ranked by real popularity,
connected, with why each one matters.

  Idea     Put a place in (Madurai, New York, anywhere). Atlas pulls the notable
           spots around it, ranks them first / second / third by how famous they
           really are, connects them into one network, and says why each is known.
  Data     Wikipedia: geosearch for geotagged articles near the point, and a
           short intro as the "why" (free, no key).
  Fame     Real Wikipedia pageviews over the last six months: how many people
           worldwide actually look a place up. The Meenakshi temple is viewed far
           more than a local temple tank, so the global landmarks rank first and
           the locally-known spots fall to second or third. Language count is a
           fallback when pageviews cannot be fetched.
  Engine   city2graph (BSD-3) builds the relative-neighbourhood graph linking them.
"""

import datetime
import urllib.parse

WIKI = "https://en.wikipedia.org/w/api.php"
PAGEVIEWS = "https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/en.wikipedia/all-access/all-agents"
HEADERS = {"User-Agent": "Atlas-Geo-Intelligence-Demo (contact: demo@example.com)"}

LIMITS = [
    "Famous is measured by Wikipedia pageviews over the last six months, so it reflects global attention, not local love. A beloved local spot can rank low.",
    "Only places with a Wikipedia article are shown. A real gem with no article is missed.",
    "Wikipedia geosearch reaches about 10 km from the centre, so this is a city view, not a whole state or country.",
]


class PlacesError(Exception):
    pass


def _wiki_get(params):
    import requests
    p = {"format": "json", "origin": "*"}
    p.update(params)
    r = requests.get(WIKI, params=p, headers=HEADERS, timeout=30)
    r.raise_for_status()
    return r.json()


def _chunks(seq, n):
    for i in range(0, len(seq), n):
        yield seq[i:i + n]


def _langlinks(pageids):
    """Language count per page (a cheap, batched fame pre-filter)."""
    out = {pid: 0 for pid in pageids}
    for batch in _chunks(pageids, 50):
        try:
            d = _wiki_get({"action": "query", "prop": "langlinks", "lllimit": 500,
                           "pageids": "|".join(map(str, batch))})
            for pid, pg in d.get("query", {}).get("pages", {}).items():
                out[int(pid)] = len(pg.get("langlinks", []) or [])
        except Exception:
            pass
    return out


def _extracts(pageids):
    """One-line why + thumbnail per page (20 per call with exintro)."""
    out = {pid: {"why": "", "thumb": ""} for pid in pageids}
    for batch in _chunks(pageids, 20):
        try:
            d = _wiki_get({"action": "query", "prop": "extracts|pageimages",
                           "exintro": 1, "explaintext": 1, "exsentences": 3,
                           "piprop": "thumbnail", "pithumbsize": 220,
                           "pageids": "|".join(map(str, batch))})
            for pid, pg in d.get("query", {}).get("pages", {}).items():
                pid = int(pid)
                if pid not in out:
                    continue
                txt = (pg.get("extract") or "").strip().replace("\n", " ")
                if txt:
                    out[pid]["why"] = txt[:280]
                th = (pg.get("thumbnail") or {}).get("source")
                if th:
                    out[pid]["thumb"] = th
        except Exception:
            pass
    return out


def _pageview(title):
    """Total Wikipedia pageviews for a title over the last ~6 months."""
    import requests
    end = datetime.date.today().replace(day=1)
    start = (end - datetime.timedelta(days=185)).replace(day=1)
    t = urllib.parse.quote(title.replace(" ", "_"), safe="")
    url = f"{PAGEVIEWS}/{t}/monthly/{start.strftime('%Y%m%d')}/{end.strftime('%Y%m%d')}"
    try:
        r = requests.get(url, headers=HEADERS, timeout=15)
        if r.status_code != 200:
            return 0
        return sum(i.get("views", 0) for i in r.json().get("items", []))
    except Exception:
        return 0


def _pageviews_bulk(titles):
    """Fetch pageviews for many titles in parallel."""
    from concurrent.futures import ThreadPoolExecutor
    out = {}
    with ThreadPoolExecutor(max_workers=8) as ex:
        for title, views in zip(titles, ex.map(_pageview, titles)):
            out[title] = views
    return out


def _nominatim(place):
    import requests
    r = requests.get("https://nominatim.openstreetmap.org/search",
                     params={"q": place, "format": "json", "limit": 1, "extratags": 1, "addressdetails": 1},
                     headers=HEADERS, timeout=20)
    r.raise_for_status()
    d = r.json()
    return d[0] if d else None


def _geosearch(lat, lon, radius_m, limit=100):
    try:
        d = _wiki_get({"action": "query", "list": "geosearch",
                       "gscoord": f"{lat}|{lon}", "gsradius": min(radius_m, 10000), "gslimit": limit})
        return d.get("query", {}).get("geosearch", [])
    except Exception:
        return []


def _bbox_of(nom):
    """(south, north, west, east) from a Nominatim result, or None."""
    bb = (nom or {}).get("boundingbox")
    if not bb or len(bb) != 4:
        return None
    try:
        s, n, w, e = map(float, bb)
        return (s, n, w, e)
    except Exception:
        return None


def _cover_area(bbox, lat, lon, radius_m):
    """Every notable place across the whole place, not just one radius. If the
    place's bounding box is bigger than one 10 km circle, tile it with a grid of
    searches and merge; otherwise one search covers it."""
    import math
    if not bbox:
        return _geosearch(lat, lon, radius_m, 100)
    s, n, w, e = bbox
    midlat = (s + n) / 2.0
    half_diag_km = 0.5 * math.hypot((n - s) * 111.0, (e - w) * 111.0 * max(math.cos(math.radians(midlat)), 0.2))
    if half_diag_km <= 9:   # fits one circle
        return _geosearch(midlat, (w + e) / 2.0, min(int(half_diag_km * 1000) + 1500, 10000), 120)
    # tile the bbox on a ~14 km grid, capped so we never hammer the API
    step = 14.0
    dlat = step / 111.0
    dlon = step / (111.0 * max(math.cos(math.radians(midlat)), 0.2))
    lats, la = [], s + dlat / 2
    while la < n:
        lats.append(la); la += dlat
    lons, lo = [], w + dlon / 2
    while lo < e:
        lons.append(lo); lo += dlon
    centers = [(a, o) for a in (lats or [midlat]) for o in (lons or [(w + e) / 2])]
    if len(centers) > 16:
        stepk = max(1, len(centers) // 16)
        centers = centers[::stepk][:16]
    merged, seen = [], set()
    for a, o in centers:
        for p in _geosearch(a, o, 10000, 60):
            if p["pageid"] not in seen:
                seen.add(p["pageid"]); merged.append(p)
    return merged or _geosearch(lat, lon, radius_m, 100)


def _wikidata_qid_by_name(place):
    import requests
    r = requests.get("https://www.wikidata.org/w/api.php",
                     params={"action": "wbsearchentities", "search": place, "language": "en",
                             "type": "item", "limit": 1, "format": "json", "origin": "*"},
                     headers=HEADERS, timeout=20)
    r.raise_for_status()
    hits = r.json().get("search", [])
    return hits[0]["id"] if hits else None


def _sparql_languages(qid):
    """Official languages of the place and the admin regions it sits in, ordered
    most-local first (state before country), so Madurai gives Tamil first."""
    import requests
    q = ("SELECT ?lang ?langLabel (COUNT(?mid) AS ?depth) WHERE { "
         "wd:%s wdt:P131* ?admin. ?admin wdt:P37 ?lang. "
         "wd:%s wdt:P131* ?mid. ?mid wdt:P131* ?admin. "
         'SERVICE wikibase:label { bd:serviceParam wikibase:language "en". } '
         "} GROUP BY ?lang ?langLabel ORDER BY ?depth LIMIT 8") % (qid, qid)
    r = requests.get("https://query.wikidata.org/sparql",
                     params={"query": q, "format": "json"}, headers=HEADERS, timeout=25)
    r.raise_for_status()
    out = []
    for row in r.json().get("results", {}).get("bindings", []):
        name = row.get("langLabel", {}).get("value", "")
        if name and name not in out:
            out.append(name)
    return out


def _city_languages(place, nom=None):
    """(languages, region label) for the place, including its district. Each
    network step is isolated so one slow service never wipes out the rest."""
    langs, region, a, cc = [], None, {}, ""
    if nom is None and place:
        try:
            nom = _nominatim(place)
        except Exception:
            nom = None
    if nom:
        try:
            a = nom.get("address") or {}
            cc = (a.get("country_code") or "").lower()
            district = a.get("state_district") or a.get("county") or a.get("city_district")
            region = ", ".join(x for x in [district, a.get("state"), a.get("country")] if x) or None
        except Exception:
            pass

    # India: a reliable state -> language map (Wikidata is often rate-limited).
    if cc == "in":
        sl = INDIA_STATE_LANGS.get((a.get("state") or "").strip())
        if sl:
            langs = [sl] + (["English"] if sl != "English" else [])

    # Otherwise ask Wikidata for the official language, most-local first.
    if not langs:
        qid = (nom.get("extratags") or {}).get("wikidata") if nom else None
        if not qid and place:
            try:
                qid = _wikidata_qid_by_name(place)
            except Exception:
                qid = None
        if qid:
            try:
                langs = _sparql_languages(qid)
            except Exception:
                langs = []

    # Last resort: the national language(s).
    if not langs and cc:
        langs = COUNTRY_LANGS.get(cc, [])
    return langs[:3], region


# The most famous ten are first priority; every other good place is second.
def _tier(rank, n):
    return 1 if rank < 10 else 2


# Fallback national languages when Wikidata gives nothing, so the language line
# is never empty for a well-known place.
COUNTRY_LANGS = {
    "in": ["Hindi", "English"], "us": ["English"], "gb": ["English"], "fr": ["French"],
    "de": ["German"], "jp": ["Japanese"], "cn": ["Chinese"], "it": ["Italian"],
    "es": ["Spanish"], "pt": ["Portuguese"], "br": ["Portuguese"], "ru": ["Russian"],
    "kr": ["Korean"], "th": ["Thai"], "vn": ["Vietnamese"], "id": ["Indonesian"],
    "ae": ["Arabic"], "sa": ["Arabic"], "eg": ["Arabic"], "tr": ["Turkish"],
    "nl": ["Dutch"], "se": ["Swedish"], "no": ["Norwegian"], "pl": ["Polish"],
    "gr": ["Greek"], "mx": ["Spanish"], "ar": ["Spanish"], "ca": ["English", "French"],
    "au": ["English"], "za": ["English"], "ng": ["English"], "ke": ["English"],
    "lk": ["Sinhala", "Tamil"], "np": ["Nepali"], "bd": ["Bengali"], "pk": ["Urdu", "English"],
    "my": ["Malay"], "sg": ["English"], "ph": ["Filipino", "English"], "ir": ["Persian"],
}

# Indian states -> main spoken language (Nominatim gives the state reliably).
INDIA_STATE_LANGS = {
    "Tamil Nadu": "Tamil", "Kerala": "Malayalam", "Karnataka": "Kannada",
    "Andhra Pradesh": "Telugu", "Telangana": "Telugu", "Maharashtra": "Marathi",
    "Gujarat": "Gujarati", "West Bengal": "Bengali", "Punjab": "Punjabi",
    "Odisha": "Odia", "Assam": "Assamese", "Bihar": "Hindi", "Uttar Pradesh": "Hindi",
    "Madhya Pradesh": "Hindi", "Rajasthan": "Hindi", "Haryana": "Hindi",
    "Jharkhand": "Hindi", "Chhattisgarh": "Hindi", "Uttarakhand": "Hindi",
    "Himachal Pradesh": "Hindi", "Delhi": "Hindi", "Goa": "Konkani",
    "Manipur": "Meitei", "Tripura": "Bengali", "Nagaland": "English",
    "Mizoram": "Mizo", "Meghalaya": "English", "Arunachal Pradesh": "English",
    "Sikkim": "Nepali", "Jammu and Kashmir": "Urdu", "Puducherry": "Tamil",
}


def analyze_places(lat, lon, radius_m=10000, place="", candidates=90, shortlist=70, keep=45, fetcher=None):
    radius_m = max(1000, min(int(radius_m), 10000))
    where = place or f"{lat:.3f}, {lon:.3f}"
    steps = [f"Understood the question: the famous places around {where}, best first."]

    if fetcher is not None:
        found = fetcher(lat, lon, radius_m)
        for p in found:
            p.setdefault("score", p.get("views", p.get("fame", 0)))
            p.setdefault("fame", p.get("score", 0))
    else:
        # One Nominatim lookup gives the whole-place bounding box (for coverage)
        # and the address (for region + language), so we don't call it twice.
        nom = None
        try:
            nom = _nominatim(place) if place else None
        except Exception:
            nom = None
        bbox = _bbox_of(nom)
        try:
            found = _cover_area(bbox, lat, lon, radius_m)
        except Exception as e:
            raise PlacesError(f"Could not reach Wikipedia ({type(e).__name__}). Try again in a moment.") from e
        if not found:
            raise PlacesError(f"Wikipedia has no notable places tagged around {where}. Try a bigger town or a landmark name.")
        # Drop the city's own article (it is the centre, not a destination).
        if place:
            found = [p for p in found if p["title"].strip().lower() != place.strip().lower()] or found
        found = found[:220]   # cap before the fame pass
        steps.append(f"Searched the whole of {where} ({'bounded area' if bbox else 'nearby'}): {len(found)} places with a Wikipedia article.")

        # Pre-rank by language count (cheap), shortlist, then rank the shortlist
        # by real pageviews (the honest 'how famous' signal).
        lang = _langlinks([p["pageid"] for p in found])
        for p in found:
            p["fame"] = lang.get(p["pageid"], 0)
        found.sort(key=lambda p: p["fame"], reverse=True)
        short = found[:shortlist]
        views = _pageviews_bulk([p["title"] for p in short])
        any_views = any(views.values())
        for p in short:
            v = views.get(p["title"], 0)
            # pageviews when we have them, else fall back to language count
            p["views"] = v
            p["score"] = v if any_views else p["fame"] * 1000
        found = short
        steps.append("Ranked them by Wikipedia pageviews over the last six months (global attention)."
                     if any_views else "Ranked them by how many languages each article is written in (pageviews were unavailable).")

    found.sort(key=lambda p: p.get("score", 0), reverse=True)
    found = found[:keep]
    n = len(found)

    # 'why' for the ones we keep.
    if fetcher is None:
        ex = _extracts([p["pageid"] for p in found])
        for p in found:
            m = ex.get(p["pageid"], {})
            p["why"] = m.get("why", "")
            p["thumb"] = m.get("thumb", "")

    nodes = []
    for rank, p in enumerate(found):
        nodes.append({
            "title": p["title"], "lat": round(p["lat"], 6), "lon": round(p["lon"], 6),
            "why": p.get("why", ""), "url": f"https://en.wikipedia.org/?curid={p['pageid']}",
            "thumb": p.get("thumb", ""), "views": int(p.get("views", 0)), "fame": int(p.get("fame", 0)),
            "priority": _tier(rank, n),
        })

    edges = []
    try:
        import geopandas as gpd, city2graph as c2g
        from shapely.geometry import Point
        gdf = gpd.GeoDataFrame(geometry=[Point(nd["lon"], nd["lat"]) for nd in nodes],
                               crs="EPSG:4326").to_crs(3857).reset_index(drop=True)
        if len(gdf) >= 3:
            _, e = c2g.relative_neighborhood_graph(gdf)
            for idx in e.index:
                i, j = int(idx[0]), int(idx[1])
                if 0 <= i < len(nodes) and 0 <= j < len(nodes):
                    edges.append([i, j])
            steps.append(f"Connected them into a proximity network with city2graph ({len(edges)} links).")
    except Exception as ex:
        steps.append(f"(Graph step skipped: {type(ex).__name__}; showing places only.)")

    # What language people speak here (region-level, from Wikidata).
    languages, region = ([], None)
    if fetcher is None:
        languages, region = _city_languages(place, nom)
    else:
        languages = (found[0].get("_languages") if found else None) or []
    lang_txt = (f" People here mainly speak {languages[0]}." if languages else "")

    p1 = [nd["title"] for nd in nodes if nd["priority"] == 1]
    counts = {1: sum(1 for nd in nodes if nd["priority"] == 1),
              2: sum(1 for nd in nodes if nd["priority"] == 2),
              3: sum(1 for nd in nodes if nd["priority"] == 3)}
    lang_list = (f" People here speak {', '.join(languages)}." if languages else "")
    sentence = (f"Across {where}, Atlas mapped {n} famous places and ranked them by how much the world looks them up. "
                f"The top ten are the big gold dots, like {', '.join(p1[:4]) if p1 else 'the largest ones'}; "
                f"every other best place is green.{lang_list} "
                f"The red lines connect each to its nearest neighbours. Tap any place to see its story.")

    return {
        "ok": True, "place": place, "lat": lat, "lon": lon, "radius_m": radius_m,
        "nodes": nodes, "edges": edges, "count": n, "tiers": counts,
        "languages": languages, "region": region,
        "sentence": sentence, "steps": steps, "limits": LIMITS,
        "source": "Places, popularity and descriptions: Wikipedia (CC BY-SA). Network: city2graph (BSD-3).",
    }


def register(app):
    @app.get("/api/language")
    def api_language(place: str = "", lat: float = 0.0, lon: float = 0.0):
        try:
            langs, region = _city_languages(place or None)
            return {"ok": True, "languages": langs, "region": region}
        except Exception:
            return {"ok": False, "languages": [], "region": None}

    @app.get("/api/places")
    def api_places(lat: float, lon: float, radius_m: int = 10000, place: str = ""):
        try:
            return analyze_places(lat, lon, radius_m, place)
        except PlacesError as e:
            return {"ok": False, "message": str(e)}
        except Exception as e:
            return {"ok": False, "message": "Could not load the places just now. Try again in a moment.", "detail": str(e)[:200]}
