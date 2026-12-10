#!/usr/bin/env python3
"""Personal, local-only listing importer for Vuokrakartta.

Collects flats for rent in Helsinki from landlords and services whose robots.txt and terms
allow it for personal use, and keeps a local history of them in data/listings.sqlite3.
See LISTINGS.md for which sites are included, which are not, and why.

Rules this script keeps:
  * Only on your own computer. server.py serves the results only on localhost.
  * Obeys each site's robots.txt, checked at run time, for every URL it fetches.
  * One request every few seconds per site, with an honest User-Agent.
  * Stores no names, phone numbers, emails, street addresses or photos: only rent, size,
    rooms, rounded coordinates, dates and the link to the listing.
  * A listing that disappears from its site is kept and marked gone with the date, which is
    how the past listings build up. "Gone" means the ad was taken down, usually because
    the flat was rented.

Usage:
    python3 scripts/listings.py                 # update every source once
    python3 scripts/listings.py --source lumo   # one source
    python3 scripts/listings.py --stats         # print what is stored

Listings you find yourself on sites that aren't collected (Oikotie, Vuokraovi and others) can be
saved by hand in the Listings tab: you type in what you read, and this file only stores it.
"""
import argparse
import datetime as dt
import hashlib
import html
import json
import re
import sqlite3
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import urllib.robotparser
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DB_PATH = ROOT / "data" / "listings.sqlite3"
GEO_PATH = ROOT / "web" / "data" / "helsinki.geojson"
UA = "Vuokrakartta-personal/1.0 (private, non-commercial rent map run on one computer; slow, robots.txt-aware)"
DELAY_S = 3.0           # between requests to the same host
REFRESH_DAYS = 3        # re-read a still-listed flat's page this often, to catch price changes
REFRESH_PER_RUN = 60    # at most this many re-reads per source per run

SCHEMA = """
CREATE TABLE IF NOT EXISTS listings (
    source TEXT NOT NULL, sid TEXT NOT NULL, url TEXT NOT NULL,
    in_city INTEGER NOT NULL DEFAULT 1,       -- 0: outside Helsinki, kept only so it isn't fetched again
    area TEXT, lat REAL, lng REAL, approx INTEGER NOT NULL DEFAULT 0,
    rooms INTEGER, size_m2 REAL, rent_eur REAL, kind TEXT NOT NULL DEFAULT 'flat',
    available TEXT,
    first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, gone_at TEXT, fetched_at TEXT,
    PRIMARY KEY (source, sid)
);
CREATE TABLE IF NOT EXISTS prices (
    source TEXT NOT NULL, sid TEXT NOT NULL, day TEXT NOT NULL, rent_eur REAL NOT NULL,
    PRIMARY KEY (source, sid, day)
);
CREATE TABLE IF NOT EXISTS runs (
    source TEXT NOT NULL, started TEXT NOT NULL, finished TEXT, ok INTEGER, active INTEGER, message TEXT
);
CREATE TABLE IF NOT EXISTS geo_cache (key TEXT PRIMARY KEY, lat REAL, lng REAL);
"""

DB_LOCK = threading.Lock()


def now():
    return dt.datetime.now().replace(microsecond=0).isoformat()


def today():
    return dt.date.today().isoformat()


def db():
    DB_PATH.parent.mkdir(exist_ok=True)
    conn = sqlite3.connect(DB_PATH, timeout=30)
    conn.row_factory = sqlite3.Row
    return conn


def init_db():
    with DB_LOCK, db() as conn:
        conn.executescript(SCHEMA)


# ---------------------------------------------------------------- polite HTTP

class Fetcher:
    """One per source: robots.txt-aware, rate-limited per host."""

    def __init__(self, log):
        self.log = log
        self.robots = {}
        self.last = {}
        self.count = 0

    def allowed(self, url):
        p = urllib.parse.urlsplit(url)
        host = f"{p.scheme}://{p.netloc}"
        if host not in self.robots:
            rp = urllib.robotparser.RobotFileParser()
            try:
                body = self._get(host + "/robots.txt", check=False)
                rp.parse(body.splitlines())
            except urllib.error.HTTPError as e:
                rp.parse([]) if e.code in (404, 410) else rp.parse(["User-agent: *", "Disallow: /"])
            except Exception:
                rp.parse(["User-agent: *", "Disallow: /"])   # can't read the rules: don't fetch
            self.robots[host] = rp
        return self.robots[host].can_fetch(UA, url)

    def _get(self, url, check=True, accept="text/html,application/xml,application/json"):
        if check and not self.allowed(url):
            raise PermissionError(f"robots.txt disallows {url}")
        host = urllib.parse.urlsplit(url).netloc
        wait = self.last.get(host, 0) + DELAY_S - time.monotonic()
        if wait > 0:
            time.sleep(wait)
        req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": accept, "Accept-Language": "fi,en"})
        try:
            with urllib.request.urlopen(req, timeout=45) as r:
                return r.read().decode("utf-8", "replace")
        finally:
            self.last[host] = time.monotonic()
            self.count += 1

    def text(self, url):
        return self._get(url)

    def json(self, url):
        return json.loads(self._get(url, accept="application/json"))


def sitemap_locs(xml):
    return [html.unescape(u) for u in re.findall(r"<loc>\s*([^<\s]+)\s*</loc>", xml)]


def num(s):
    if s is None:
        return None
    s = str(s).replace(" ", "").replace(" ", "").replace(",", ".")
    try:
        return float(s)
    except ValueError:
        return None


def rooms_from(text):
    m = re.match(r"\s*(\d+)", text or "")
    return int(m.group(1)) if m else None


def first(pattern, s, flags=0):
    m = re.search(pattern, s, flags)
    return m.group(1) if m else None


# ---------------------------------------------------------------- map areas

class Areas:
    def __init__(self):
        d = json.loads(GEO_PATH.read_text(encoding="utf-8"))
        self.polys = []
        self.by_code = {}
        self.by_name = {}
        for f in d["features"]:
            code = f["properties"]["code"]
            g = f["geometry"]
            polys = g["coordinates"] if g["type"] == "MultiPolygon" else [g["coordinates"]]
            self.polys.append((code, polys))
            ring = max((p[0] for p in polys), key=len)
            xs, ys = [c[0] for c in ring], [c[1] for c in ring]
            self.by_code[code] = (sum(ys) / len(ys), sum(xs) / len(xs))
            name = f["properties"]["name"].replace("Helsinki keskusta", "Keskusta")
            for part in re.split(r"\s+-\s+|\s+ja\s+", name):
                part = part.strip().lower()
                if part.endswith("-"):           # "Itä- ja Keski-Pasila": "itä-" -> "itä-pasila"
                    part = part + name.rsplit("-", 1)[-1].strip().lower()
                self.by_name.setdefault(part, code)

    @staticmethod
    def _in_ring(x, y, ring):
        inside = False
        j = len(ring) - 1
        for i in range(len(ring)):
            xi, yi = ring[i]
            xj, yj = ring[j]
            if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / (yj - yi) + xi:
                inside = not inside
            j = i
        return inside

    def at(self, lat, lng):
        for code, polys in self.polys:
            for poly in polys:
                if self._in_ring(lng, lat, poly[0]) and not any(self._in_ring(lng, lat, h) for h in poly[1:]):
                    return code
        return None

    def place(self, lat, lng, postal, district=None):
        """Return (area, lat, lng, approx). Without coordinates, uses the middle of the postal
        area, or of the area named like the district, and marks the position approximate."""
        if lat is not None and lng is not None:
            return self.at(lat, lng), round(lat, 4), round(lng, 4), 0
        if postal not in self.by_code and district:
            postal = self.by_name.get(district.strip().lower())
        if postal in self.by_code:
            la, ln = self.by_code[postal]
            return postal, round(la, 4), round(ln, 4), 1
        return None, None, None, 0


# ---------------------------------------------------------------- sources
# Each source returns (complete, items). `complete` says the list covers every current listing,
# so anything missing from it can be marked gone. Items are dicts with sid, url and either the
# parsed fields or "detail": a function that fetches and parses the listing page.

def src_lumo(f, known):
    locs = sitemap_locs(f.text("https://lumo.fi/sitemap-apartments.xml"))
    urls = [u for u in locs if u.startswith("https://lumo.fi/vuokra-asunnot/Helsinki/")]

    def detail(url):
        s = f.text(url)
        i = s.find('"areaInSqm"')
        if i < 0:
            return None
        w = s[max(0, i - 1500): i + 2500]
        return {
            "rent_eur": num(first(r'"rent":([\d.]+)', w)),
            "size_m2": num(first(r'"areaInSqm":([\d.]+)', w)),
            "rooms": int(first(r'"roomCount":(\d+)', w) or 0) or None,
            "available": (first(r'"availableFrom":"([\d-]{10})', w)),
            "lat": num(first(r'"latitude":([\d.]+)', s)),
            "lng": num(first(r'"longitude":([\d.]+)', s)),
            "postal": first(r'"postalCode":"(\d{5})"', s),
        }
    return True, [{"sid": u.split("/vuokra-asunnot/", 1)[1], "url": u, "detail": detail} for u in urls]


def src_sato(f, known):
    locs = sitemap_locs(f.text("https://www.sato.fi/api/v1/sitemaps/fi-apartment-sitemap.xml"))
    urls = [u for u in locs if "/fi/vuokra-asunnot/helsinki/" in u.lower()]

    def detail(url):
        s = f.text(url)
        sid = url.rstrip("/").rsplit("/", 1)[1]
        i = s.find(f'"id":"{sid}"')
        if i < 0:
            return None
        w = s[i: i + 4000]
        return {
            "rent_eur": num(first(r'"rent":\{"normal":\{"currency":"\w+","value":([\d.]+)', w)),
            "size_m2": num(first(r'"livingArea":\{"unit":"M2","value":([\d.]+)', w)),
            "rooms": int(first(r'"rooms":\{[^}]*"total":(\d+)', w) or 0) or None,
            "available": first(r'"available":"([\d-]{10})', w),
            "lat": num(first(r'"latitude":([\d.]+)', s)),
            "lng": num(first(r'"longitude":([\d.]+)', s)),
            "postal": first(r'"postalCode":"(\d{5})"', s),
        }
    return True, [{"sid": u.rstrip("/").rsplit("/", 1)[1], "url": u, "detail": detail} for u in urls]


def src_m2kodit(f, known):
    locs = sitemap_locs(f.text("https://m2kodit.fi/asuntokohteet_sitemap.xml"))
    urls = [u for u in locs if "/asunnot/helsinki/" in u]

    def detail(url):
        s = f.text(url)
        t = re.sub(r"(?is)<(script|style).*?</\1>", " ", s)
        t = html.unescape(re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", t)))
        # A tag can sit between the address and the rent, such as "Senioriasunto" (a senior flat).
        m = re.search(r"(\d{5}) HELSINKI (?:[^€]{1,40}? )?Vuokra ([\d\s]+) €/kk Asunto (\S+), Pinta-ala ([\d,]+) m² Vapautuminen (.{1,40}?) Vuokravakuus", t)
        if not m:
            return None
        avail = m.group(5).strip()
        d = re.match(r"(\d{1,2})\.(\d{1,2})\.(\d{4})", avail)
        coords = re.findall(r'(?:lat|lng|latitude|longitude)["\']?\s*[:=]\s*["\']?(\d+\.\d+)', s)
        return {
            "rent_eur": num(m.group(2)), "size_m2": num(m.group(4)), "rooms": rooms_from(m.group(3)),
            "available": f"{d.group(3)}-{int(d.group(2)):02d}-{int(d.group(1)):02d}" if d else (today() if avail.lower().startswith("vapaa") else None),
            "lat": num(coords[0]) if len(coords) >= 2 else None, "lng": num(coords[1]) if len(coords) >= 2 else None,
            "postal": m.group(1),
        }
    return True, [{"sid": u.split("/asunnot/", 1)[1].strip("/"), "url": u, "detail": detail} for u in urls]


def src_avara(f, known):
    base = "https://oma.avara.fi/api"
    items, offset = [], 0
    while True:
        d = f.json(f"{base}/apartments/free?locations=helsinki&offset={offset}&pageSize=100")
        page = d.get("consumerApartments") or []
        items += page
        offset += len(page)
        if not page or offset >= d.get("totalListItemCount", 0) or offset > 2000:
            break
    coords = {}
    for b in f.json(f"{base}/ApartmentMap/list?locations=helsinki"):
        for aid in b.get("apartmentIds") or []:
            coords[aid] = (b.get("latitude"), b.get("longitude"))
    out = []
    for a in items:
        if (a.get("city") or "").lower() != "helsinki":
            continue
        lat, lng = coords.get(a["id"], (a.get("latitude"), a.get("longitude")))
        out.append({"sid": a["id"], "url": f"https://oma.avara.fi/listing/{a['id']}", "fields": {
            "rent_eur": num(a.get("rentEur")), "size_m2": num(a.get("areaSqm")), "rooms": a.get("roomCount"),
            "available": (a.get("availableDate") or "")[:10] or today(), "lat": lat, "lng": lng, "postal": None,
            "district": a.get("district")}})
    return True, out


def src_juli(f, known):
    s = f.text("https://juliliving.com/vuokra-asunnot/helsinki")
    data = json.loads(first(r'<script id="__NEXT_DATA__"[^>]*>(.*?)</script>', s, re.S))
    apollo = data["props"]["pageProps"]["apolloState"]
    out = []
    for k, a in apollo.items():
        if not k.startswith("Apartment:"):
            continue
        prop = a.get("property") or {}
        if (prop.get("city") or "").lower() != "helsinki":
            continue
        slug = prop.get("slug")
        lat, lng = geo_cached(f"juli:{slug}", lambda: juli_coords(f, slug))
        out.append({"sid": a["id"], "url": f"https://juliliving.com/properties/{slug}/apartments/{a.get('apartmentNumberSlug')}",
                    "fields": {"rent_eur": (a.get("rent") or {}).get("cents", 0) / 100 or None,
                               "size_m2": num(a.get("floorArea")), "rooms": rooms_from(a.get("roomDescription")),
                               "available": a.get("earliestPossibleNewContractDate"), "lat": lat, "lng": lng, "postal": None}})
    return True, out


def juli_coords(f, slug):
    s = f.text(f"https://juliliving.com/properties/{slug}")
    m = re.search(r'"location":\{"__typename":"Location","lon":([\d.]+),"lat":([\d.]+)', s)
    return (float(m.group(2)), float(m.group(1))) if m else (None, None)


def src_flatta(f, known):
    locs = sitemap_locs(f.text("https://flatta.fi/sitemap.xml"))
    urls = [u for u in locs if re.match(r"https://flatta\.fi/fi-FI/listing/\d+/view$", u)]

    def detail(url):
        s = f.text(url)
        t = re.sub(r"(?is)<(script|style).*?</\1>", " ", s)
        t = html.unescape(re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", t)))
        postal, city = (first(r"(\d{5}) (\w+), Finland", t), first(r"\d{5} (\w+), Finland", t))
        if (city or "").lower() != "helsinki":
            return {"in_city": 0}
        kind_text = first(r"Tyyppi: (.{1,30}?) Asukasmäärä", t) or ""
        kind = "room" if re.search(r"jaettu|huone|room|shared", kind_text, re.I) else "flat"
        coords = re.findall(r'(?:lat|lng|latitude|longitude)\W{1,4}(\d+\.\d+)', s)
        return {
            "rent_eur": num(first(r"Kuukausivuokra ([\d\s]+) €", t)), "size_m2": num(first(r"Pinta-ala: ([\d,.]+) ?m²", t)),
            # Flatta gives bedrooms, not Finnish room counts ("2h" = living room + bedroom), and
            # its studios often say 1 bedroom, so don't guess a room count.
            "rooms": None,
            "kind": kind, "available": None, "postal": postal,
            # Private landlords list here: round to about 100 m, like the crowdsourced pins.
            "lat": round(num(coords[0]), 3) if len(coords) >= 2 else None,
            "lng": round(num(coords[1]), 3) if len(coords) >= 2 else None,
        }
    return True, [{"sid": u.split("/listing/")[1].split("/")[0], "url": u, "detail": detail} for u in urls]


SOURCES = {
    "lumo": ("Lumo", src_lumo),
    "sato": ("SATO", src_sato),
    "m2kodit": ("M2-Kodit", src_m2kodit),
    "avara": ("Avara", src_avara),
    "juli": ("Juli Living", src_juli),
    "flatta": ("Flatta", src_flatta),
}


# Listings you save yourself from the Listings tab ("Save a Listing"). You read them on the site in
# your own browser and type in the rent and size; nothing here fetches those sites. The site is
# worked out from the link. They are never marked gone automatically: you mark them yourself.
SAVED_SITES = {
    "oikotie": ("Oikotie", "oikotie.fi"),
    "vuokraovi": ("Vuokraovi", "vuokraovi.com"),
    "etuovi": ("Etuovi", "etuovi.com"),
    "tori": ("Tori", "tori.fi"),
    "airbnb": ("Airbnb", "airbnb."),
    "ta": ("TA", "ta.fi"),
    "noli": ("Noli Studios", "nolistudios."),
    "other": ("Other site", ""),
}


def site_of(url):
    host = (urllib.parse.urlsplit(url).hostname or "").lower()
    for k, (_, dom) in SAVED_SITES.items():
        if dom and (host == dom or host.endswith("." + dom) or (dom.endswith(".") and (host.startswith(dom) or ("." + dom) in host))):
            return k
    return "other"


def saved_check(body, areas):
    """Validate a saved listing. Raises ValueError with a message meant for the person."""
    url = str(body.get("url") or "").strip()
    parts = urllib.parse.urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.hostname or len(url) > 1000:
        raise ValueError("Paste the full link to the listing, starting with https://")

    def number(k, lo, hi, label, required):
        v = body.get(k)
        if v in (None, ""):
            if required:
                raise ValueError(f"Add the {label}.")
            return None
        try:
            v = float(v)
        except (TypeError, ValueError):
            raise ValueError(f"The {label} should be a number.")
        if not lo <= v <= hi:
            raise ValueError(f"The {label} should be between {lo:g} and {hi:g}.")
        return v

    rent = number("rent_eur", 100, 15000, "monthly rent", True)
    size = number("size_m2", 8, 400, "size", False)
    kind = body.get("kind") if body.get("kind") in ("flat", "room") else "flat"
    rooms = body.get("rooms")
    rooms = int(rooms) if kind == "flat" and rooms in (1, 2, 3, 4, "1", "2", "3", "4") else None
    try:
        lat, lng = float(body["lat"]), float(body["lng"])
    except (KeyError, TypeError, ValueError):
        raise ValueError("Place the pin on the map first.")
    area = areas.at(lat, lng)
    if not area:
        raise ValueError("The pin is outside the Helsinki areas on the map. Move it onto the flat's street.")
    available = body.get("available") or None
    if available is not None:
        try:
            available = dt.date.fromisoformat(str(available)).isoformat()
        except ValueError:
            raise ValueError("The available-from date isn't a valid date.")
    return {"url": url, "rent_eur": rent, "size_m2": size, "kind": kind, "rooms": rooms,
            "lat": round(lat, 5), "lng": round(lng, 5), "area": area, "available": available}


def saved_add(body, areas):
    """Save a listing you found. Saving the same link again updates it (and its price history)."""
    v = saved_check(body, areas)
    site = site_of(v["url"])
    sid = "s" + hashlib.sha1(v["url"].split("#")[0].rstrip("/").encode()).hexdigest()[:12]
    t = now()
    with DB_LOCK, db() as conn:
        old = conn.execute("SELECT 1 FROM listings WHERE source = ? AND sid = ?", (site, sid)).fetchone()
        if old:
            conn.execute("""UPDATE listings SET url=?, area=?, lat=?, lng=?, approx=0, rooms=?, size_m2=?, rent_eur=?, kind=?,
                            available=?, last_seen=?, gone_at=NULL, fetched_at=? WHERE source=? AND sid=?""",
                         (v["url"], v["area"], v["lat"], v["lng"], v["rooms"], v["size_m2"], v["rent_eur"], v["kind"],
                          v["available"], t, t, site, sid))
        else:
            conn.execute("""INSERT INTO listings (source, sid, url, in_city, area, lat, lng, approx, rooms, size_m2, rent_eur,
                            kind, available, first_seen, last_seen, fetched_at) VALUES (?,?,?,1,?,?,?,0,?,?,?,?,?,?,?,?)""",
                         (site, sid, v["url"], v["area"], v["lat"], v["lng"], v["rooms"], v["size_m2"], v["rent_eur"],
                          v["kind"], v["available"], t, t, t))
        _price(conn, site, sid, v["rent_eur"])
    return f"{site}:{sid}", bool(old)


def _price(conn, source, sid, rent):
    last = conn.execute("SELECT rent_eur FROM prices WHERE source=? AND sid=? ORDER BY day DESC LIMIT 1",
                        (source, sid)).fetchone()
    if not last or last[0] != rent:
        conn.execute("INSERT OR REPLACE INTO prices VALUES (?,?,?,?)", (source, sid, today(), rent))


def saved_action(lid, act, body):
    """act: rent (new monthly rent), gone, relist, delete. Only for listings saved by hand."""
    source, _, sid = str(lid).partition(":")
    if source not in SAVED_SITES or not sid.startswith("s"):
        raise ValueError("Only listings you saved yourself can be changed here.")
    with DB_LOCK, db() as conn:
        if not conn.execute("SELECT 1 FROM listings WHERE source=? AND sid=?", (source, sid)).fetchone():
            raise LookupError
        if act == "rent":
            try:
                rent = float(body.get("rent_eur"))
            except (TypeError, ValueError):
                raise ValueError("The monthly rent should be a number.")
            if not 100 <= rent <= 15000:
                raise ValueError("The monthly rent should be between 100 and 15000.")
            conn.execute("UPDATE listings SET rent_eur=?, last_seen=? WHERE source=? AND sid=?", (rent, now(), source, sid))
            _price(conn, source, sid, rent)
        elif act == "gone":
            conn.execute("UPDATE listings SET gone_at=? WHERE source=? AND sid=?", (now(), source, sid))
        elif act == "relist":
            conn.execute("UPDATE listings SET gone_at=NULL, last_seen=? WHERE source=? AND sid=?", (now(), source, sid))
        elif act == "delete":
            conn.execute("DELETE FROM listings WHERE source=? AND sid=?", (source, sid))
            conn.execute("DELETE FROM prices WHERE source=? AND sid=?", (source, sid))
        else:
            raise LookupError


def geo_cached(key, compute):
    with DB_LOCK, db() as conn:
        r = conn.execute("SELECT lat, lng FROM geo_cache WHERE key = ?", (key,)).fetchone()
    if r:
        return r["lat"], r["lng"]
    lat, lng = compute()
    with DB_LOCK, db() as conn:
        conn.execute("INSERT OR REPLACE INTO geo_cache VALUES (?,?,?)", (key, lat, lng))
    return lat, lng


# ---------------------------------------------------------------- one run

def sane(v):
    """Reject parses that can't be a monthly rent or flat size."""
    r, a = v.get("rent_eur"), v.get("size_m2")
    if r is not None and not 100 <= r <= 15000:
        v["rent_eur"] = None
    if a is not None and not 8 <= a <= 400:
        v["size_m2"] = None
    return v


def run_source(key, areas, log=print):
    name, fn = SOURCES[key]
    f = Fetcher(log)
    started = now()
    with DB_LOCK, db() as conn:
        rows = {r["sid"]: dict(r) for r in conn.execute("SELECT * FROM listings WHERE source = ?", (key,))}
    try:
        complete, items = fn(f, rows)
    except Exception as e:
        msg = f"list failed: {type(e).__name__}: {e}"
        log(f"[{key}] {msg}")
        with DB_LOCK, db() as conn:
            conn.execute("INSERT INTO runs VALUES (?,?,?,?,?,?)", (key, started, now(), 0, None, msg))
        return
    seen, fetched, failed, refreshed = set(), 0, 0, 0
    stale_before = (dt.datetime.now() - dt.timedelta(days=REFRESH_DAYS)).isoformat()
    for it in items:
        sid = it["sid"]
        seen.add(sid)
        old = rows.get(sid)
        if old and not old["in_city"]:
            continue
        fields = it.get("fields")
        if fields is None:
            need = old is None or old["gone_at"] is not None or (
                (old["fetched_at"] or "") < stale_before and refreshed < REFRESH_PER_RUN)
            if not need:
                with DB_LOCK, db() as conn:
                    conn.execute("UPDATE listings SET last_seen = ? WHERE source = ? AND sid = ?", (now(), key, sid))
                continue
            if old:
                refreshed += 1
            try:
                fields = it["detail"](it["url"])
                fetched += 1
            except PermissionError as e:
                log(f"[{key}] skipped: {e}")
                continue
            except urllib.error.HTTPError as e:
                failed += 1
                if e.code in (404, 410):     # listed in the sitemap but the page is gone: don't ask again
                    fields = {"in_city": 0}
                else:
                    log(f"[{key}] {it['url']}: HTTP {e.code}")
                    continue
            except Exception as e:
                failed += 1
                log(f"[{key}] {it['url']}: {type(e).__name__}: {e}")
                continue
            if fields is None:
                failed += 1
                continue
        save(conn_key=key, sid=sid, url=it["url"], v=sane(dict(fields)), old=old, areas=areas)
    gone = 0
    if complete:
        with DB_LOCK, db() as conn:
            for sid, r in rows.items():
                if sid not in seen and r["gone_at"] is None and r["in_city"]:
                    conn.execute("UPDATE listings SET gone_at = ? WHERE source = ? AND sid = ?", (now(), key, sid))
                    gone += 1
    with DB_LOCK, db() as conn:
        active = conn.execute("SELECT COUNT(*) FROM listings WHERE source = ? AND gone_at IS NULL AND in_city = 1 AND area IS NOT NULL",
                              (key,)).fetchone()[0]
        msg = f"{len(items)} listed, {fetched} pages read, {failed} failed, {gone} gone, {f.count} requests"
        conn.execute("INSERT INTO runs VALUES (?,?,?,?,?,?)", (key, started, now(), 1, active, msg))
    log(f"[{key}] {msg}; {active} active in Helsinki")


def save(conn_key, sid, url, v, old, areas):
    t = now()
    if v.get("in_city") == 0:
        with DB_LOCK, db() as conn:
            conn.execute("""INSERT OR REPLACE INTO listings (source, sid, url, in_city, first_seen, last_seen, fetched_at)
                            VALUES (?,?,?,0,?,?,?)""", (conn_key, sid, url, t, t, t))
        return
    area, lat, lng, approx = areas.place(v.get("lat"), v.get("lng"), v.get("postal"), v.get("district"))
    with DB_LOCK, db() as conn:
        if old:
            conn.execute("""UPDATE listings SET url=?, area=?, lat=?, lng=?, approx=?, rooms=?, size_m2=?, rent_eur=?,
                            kind=?, available=?, last_seen=?, gone_at=NULL, fetched_at=? WHERE source=? AND sid=?""",
                         (url, area, lat, lng, approx, v.get("rooms"), v.get("size_m2"), v.get("rent_eur"),
                          v.get("kind", "flat"), v.get("available"), t, t, conn_key, sid))
        else:
            conn.execute("""INSERT INTO listings (source, sid, url, in_city, area, lat, lng, approx, rooms, size_m2, rent_eur,
                            kind, available, first_seen, last_seen, fetched_at) VALUES (?,?,?,1,?,?,?,?,?,?,?,?,?,?,?,?)""",
                         (conn_key, sid, url, area, lat, lng, approx, v.get("rooms"), v.get("size_m2"), v.get("rent_eur"),
                          v.get("kind", "flat"), v.get("available"), t, t, t))
        if v.get("rent_eur"):
            _price(conn, conn_key, sid, v["rent_eur"])


def run_all(keys=None, log=print):
    """Update sources in parallel (each source is rate-limited on its own host)."""
    init_db()
    areas = Areas()
    threads = [threading.Thread(target=run_source, args=(k, areas, log), daemon=True) for k in (keys or SOURCES)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()


# ---------------------------------------------------------------- read side, used by server.py

def unit_label(source, sid, url):
    """A short flat number from the link when the site gives one (Juli "A 51", Lumo "E72")."""
    if source == "juli":
        m = re.search(r"/apartments/([a-z]+)-?(\d+)$", url)
        return f"{m.group(1).upper()} {m.group(2)}" if m else None
    if source == "lumo":
        last = sid.rsplit("/", 1)[-1]
        return last if re.fullmatch(r"[A-Z]{1,2}\d{1,4}", last) else None
    return None


def export():
    """Listings for the map. Flats that are the same in every detail (same building, rent, size
    and rooms) are shown once, with a link to each: landlords often advertise identical flats in
    one building one by one, and a flat listed on two sites with the same details is one flat.
    The database keeps every listing separately, so each keeps its own history."""
    init_db()
    with DB_LOCK, db() as conn:
        rows = conn.execute("""SELECT * FROM listings WHERE in_city = 1 AND area IS NOT NULL AND rent_eur IS NOT NULL
                               ORDER BY source, sid""").fetchall()
        prices = {}
        for p in conn.execute("SELECT source, sid, day, rent_eur FROM prices ORDER BY day"):
            prices.setdefault((p["source"], p["sid"]), []).append([p["day"], p["rent_eur"]])
        runs = {}
        for r in conn.execute("SELECT * FROM runs ORDER BY started"):
            runs[r["source"]] = dict(r)
    groups = {}
    for r in rows:
        saved = r["source"] in SAVED_SITES
        lid = f"{r['source']}:{r['sid']}"
        if saved:
            key = ("saved", lid)                      # never merge what you saved yourself
        else:
            key = (round(r["lat"], 4), round(r["lng"], 4), r["rent_eur"],
                   round(r["size_m2"], 1) if r["size_m2"] else None, r["rooms"], r["kind"],
                   r["gone_at"] is None, r["source"] if r["approx"] else "")
        unit = {"id": lid, "source": r["source"], "url": r["url"], "label": unit_label(r["source"], r["sid"], r["url"])}
        g = groups.get(key)
        if g is None:
            groups[key] = {
                "id": lid, "source": r["source"], "url": r["url"], "area": r["area"],
                "lat": r["lat"], "lng": r["lng"], "approx": bool(r["approx"]), "rooms": r["rooms"], "size_m2": r["size_m2"],
                "rent_eur": r["rent_eur"], "kind": r["kind"], "available": r["available"],
                "first_seen": r["first_seen"], "gone_at": r["gone_at"], "prices": prices.get((r["source"], r["sid"]), []),
                "saved": saved, "units": [unit], "sources": [r["source"]],
            }
        else:
            g["units"].append(unit)
            if r["source"] not in g["sources"]:
                g["sources"].append(r["source"])
            g["first_seen"] = min(g["first_seen"], r["first_seen"])
            if r["gone_at"] and (g["gone_at"] or "") < r["gone_at"]:
                g["gone_at"] = r["gone_at"]
            if r["available"] and (not g["available"] or r["available"] < g["available"]):
                g["available"] = r["available"]   # the soonest any of them is free
    out = list(groups.values())
    for g in out:
        g["count"] = len(g["units"])
        g["units"].sort(key=lambda u: (u["label"] is None, u["label"] or "", u["id"]))
    return {
        "sources": {k: {"name": n, "last_run": runs.get(k)} for k, (n, _) in SOURCES.items()},
        "saved_sites": {k: {"name": n, "domain": d} for k, (n, d) in SAVED_SITES.items()},
        "flats": len(rows),
        "listings": out,
    }


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--source", choices=list(SOURCES), action="append")
    ap.add_argument("--stats", action="store_true")
    args = ap.parse_args()
    if args.stats:
        d = export()
        for k, s in d["sources"].items():
            mine = [x for x in d["listings"] if k in x["sources"]]
            print(f"{s['name']:12} active {sum(x['count'] for x in mine if not x['gone_at']):4}  gone {sum(x['count'] for x in mine if x['gone_at']):4}  "
                  f"last run: {(s['last_run'] or {}).get('finished')} {(s['last_run'] or {}).get('message')}")
        return 0
    run_all(args.source)
    return 0


if __name__ == "__main__":
    sys.exit(main())
