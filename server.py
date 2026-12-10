"""Vuokrakartta server: serves web/ and a small JSON API backed by SQLite.

Standard library only (Python 3.10+).

    python3 server.py                 # http://localhost:8000
    python3 server.py --port 8080
    python3 server.py --demo          # adds clearly marked sample pins (demo=1)

API
    GET  /api/pins                    public pins (no tokens, no IP data)
    POST /api/pins                    {kind, lat, lng, rooms, size_m2, rent_eur, start_date, end_date?}
                                      -> {id, edit_token}
    POST /api/pins/<id>/rented        {edit_token, rented_on}   mark a listing as rented
    POST /api/pins/<id>/delete        {edit_token}              remove your own pin
    POST /api/pins/<id>/report        {reason}                  flag a pin as wrong or spam

  With --listings (this computer only):
    GET  /api/listings                listings collected by scripts/listings.py, plus your saved ones
    POST /api/saved                   {url, rent_eur, size_m2?, rooms?, kind, lat, lng, available?}
    POST /api/saved/<rent|gone|relist|delete>   {id, rent_eur?}   change a listing you saved

Privacy rules (never break them):
    * No names, phone numbers, emails or free text are accepted.
    * Coordinates are rounded to 3 decimals (about 110 m) before they are stored.
    * IP addresses are only stored as a salted hash, used for rate limiting.
"""

import argparse
import datetime as dt
import hashlib
import http.server
import json
import os
import pathlib
import random
import re
import secrets
import sqlite3
import subprocess
import sys
import threading
import time

ROOT = pathlib.Path(__file__).resolve().parent
WEB = ROOT / "web"
DB_PATH = ROOT / "data" / "pins.sqlite3"
SALT_PATH = ROOT / "data" / ".salt"
LISTING_TTL_DAYS = 45          # an "available" listing hides itself after this
RATE_LIMIT = (5, 3600)         # 5 new pins per hour per IP hash
REPORTS_TO_HIDE = 3            # a pin with this many reports stops being public
# Rough bounding box of Finland
BBOX = (59.5, 70.2, 19.0, 31.7)  # lat_min, lat_max, lng_min, lng_max

LOCK = threading.Lock()

SCHEMA = """
CREATE TABLE IF NOT EXISTS pins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('listing', 'tenant')),
  lat REAL NOT NULL, lng REAL NOT NULL,
  rooms INTEGER NOT NULL CHECK (rooms BETWEEN 1 AND 3),
  size_m2 REAL NOT NULL, rent_eur REAL NOT NULL,
  start_date TEXT NOT NULL,       -- listing: available from; tenant: moved in
  end_date TEXT,                  -- tenant: moved out (NULL = still renting)
  rented_on TEXT,                 -- listing: date it was rented
  created_at TEXT NOT NULL,
  edit_token_hash TEXT NOT NULL,
  ip_hash TEXT NOT NULL,
  reports INTEGER NOT NULL DEFAULT 0,
  demo INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS pins_ip ON pins (ip_hash, created_at);
"""


def db():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def salt():
    if not SALT_PATH.exists():
        SALT_PATH.write_text(secrets.token_hex(32))
    return SALT_PATH.read_text().strip()


def sha(s):
    return hashlib.sha256(s.encode()).hexdigest()


def today():
    return dt.date.today()


def parse_date(v, field, required=True):
    if v in (None, ""):
        if required:
            raise ValueError(f"{field} is required")
        return None
    if not isinstance(v, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", v):
        raise ValueError(f"{field} must be YYYY-MM-DD")
    d = dt.date.fromisoformat(v)
    if d < dt.date(2000, 1, 1) or d > today() + dt.timedelta(days=365):
        raise ValueError(f"{field} is out of range")
    return d


def number(v, field, lo, hi):
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        raise ValueError(f"{field} must be a number")
    if not lo <= v <= hi:
        raise ValueError(f"{field} must be between {lo} and {hi}")
    return float(v)


def validate(body):
    allowed = {"kind", "lat", "lng", "rooms", "size_m2", "rent_eur", "start_date", "end_date"}
    extra = set(body) - allowed
    if extra:
        raise ValueError("unexpected fields: " + ", ".join(sorted(extra)))
    kind = body.get("kind")
    if kind not in ("listing", "tenant"):
        raise ValueError("kind must be listing or tenant")
    lat = number(body.get("lat"), "lat", BBOX[0], BBOX[1])
    lng = number(body.get("lng"), "lng", BBOX[2], BBOX[3])
    rooms = int(number(body.get("rooms"), "rooms", 1, 3))
    size = number(body.get("size_m2"), "size_m2", 8, 400)
    rent = number(body.get("rent_eur"), "rent_eur", 100, 10000)
    if not 5 <= rent / size <= 100:
        raise ValueError("rent per square metre looks wrong; check rent and size")
    start = parse_date(body.get("start_date"), "start_date")
    end = parse_date(body.get("end_date"), "end_date", required=False)
    if kind == "listing" and end:
        raise ValueError("a listing has no end_date; mark it rented instead")
    if end and end < start:
        raise ValueError("end_date is before start_date")
    if kind == "tenant" and start > today():
        raise ValueError("move-in date is in the future; add it as a listing instead")
    return {"kind": kind, "lat": round(lat, 3), "lng": round(lng, 3), "rooms": rooms,
            "size_m2": round(size, 1), "rent_eur": round(rent), "start_date": start.isoformat(),
            "end_date": end.isoformat() if end else None}


def status(row):
    """available | rented | renting (tenant now) | past (tenant moved out) | expired"""
    if row["kind"] == "listing":
        if row["rented_on"]:
            return "rented"
        created = dt.date.fromisoformat(row["created_at"][:10])
        if today() - created > dt.timedelta(days=LISTING_TTL_DAYS):
            return "expired"
        return "available"
    return "past" if row["end_date"] else "renting"


def public(row):
    return {
        "id": row["id"], "kind": row["kind"], "status": status(row),
        "lat": row["lat"], "lng": row["lng"], "rooms": row["rooms"],
        "size_m2": row["size_m2"], "rent_eur": row["rent_eur"],
        "start_date": row["start_date"], "end_date": row["end_date"],
        "rented_on": row["rented_on"], "created_at": row["created_at"][:10],
        "demo": bool(row["demo"]),
    }


def seed_demo(conn):
    """Sample pins so the UI can be seen before real data exists. Marked demo=1."""
    if conn.execute("SELECT 1 FROM pins WHERE demo = 1 LIMIT 1").fetchone():
        return
    rnd = random.Random(7)
    spots = [(60.168, 24.94), (60.186, 24.951), (60.17, 24.93), (60.199, 24.935),
             (60.21, 24.98), (60.187, 24.97), (60.229, 25.01), (60.236, 24.88),
             (60.163, 24.952), (60.21, 25.08), (60.19, 25.03), (60.177, 24.914)]
    now = today()
    for i in range(48):
        lat, lng = rnd.choice(spots)
        lat += rnd.uniform(-0.008, 0.008)
        lng += rnd.uniform(-0.015, 0.015)
        rooms = rnd.choice([1, 1, 2, 2, 3])
        size = {1: rnd.uniform(22, 36), 2: rnd.uniform(38, 58), 3: rnd.uniform(60, 90)}[rooms]
        rent = size * rnd.uniform(17, 27)
        kind = "listing" if i % 3 == 0 else "tenant"
        start = now - dt.timedelta(days=rnd.randint(5, 1500))
        end = rented = None
        created = now - dt.timedelta(days=rnd.randint(0, 30))
        if kind == "tenant" and rnd.random() < 0.45:
            end = start + dt.timedelta(days=rnd.randint(120, 900))
            end = min(end, now)
        if kind == "listing":
            start = now + dt.timedelta(days=rnd.randint(-10, 40))
            if rnd.random() < 0.4:
                rented = (created + dt.timedelta(days=rnd.randint(1, 20))).isoformat()
        conn.execute(
            "INSERT INTO pins (kind, lat, lng, rooms, size_m2, rent_eur, start_date, end_date,"
            " rented_on, created_at, edit_token_hash, ip_hash, demo) VALUES"
            " (?,?,?,?,?,?,?,?,?,?,?,?,1)",
            (kind, round(lat, 3), round(lng, 3), rooms, round(size, 1), round(rent),
             start.isoformat(), end.isoformat() if end else None, rented,
             created.isoformat() + "T12:00:00", sha(secrets.token_hex(8)), "demo"))
    conn.commit()


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(WEB), **kw)

    def end_headers(self):
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        super().end_headers()

    def send_json(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def read_body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n > 4096:
            raise ValueError("request too large")
        body = json.loads(self.rfile.read(n) or b"{}")
        if not isinstance(body, dict):
            raise ValueError("body must be a JSON object")
        return body

    def ip_hash(self):
        ip = self.headers.get("X-Forwarded-For", self.client_address[0]).split(",")[0].strip()
        return sha(salt() + ip)

    def do_GET(self):
        if self.path.split("?")[0] == "/api/pins":
            with LOCK, db() as conn:
                rows = conn.execute(
                    "SELECT * FROM pins WHERE reports < ? ORDER BY id", (REPORTS_TO_HIDE,)
                ).fetchall()
            pins = [p for p in map(public, rows) if p["status"] != "expired"]
            return self.send_json(200, {"pins": pins})
        if self.path.split("?")[0] == "/api/listings" and LISTINGS["on"]:
            data = LISTINGS["module"].export()
            data["running"] = LISTINGS["running"]
            return self.send_json(200, data)
        if self.path.startswith("/api/"):
            return self.send_json(404, {"error": "not found"})
        return super().do_GET()

    def do_POST(self):
        try:
            body = self.read_body()
        except (ValueError, json.JSONDecodeError) as e:
            return self.send_json(400, {"error": str(e)})
        path = self.path.split("?")[0]
        try:
            if path == "/api/pins":
                return self.create(body)
            m = re.fullmatch(r"/api/pins/(\d+)/(rented|delete|report)", path)
            if m:
                return getattr(self, "pin_" + m.group(2))(int(m.group(1)), body)
            if path.startswith("/api/saved") and LISTINGS["on"]:
                return self.saved(path, body)
        except ValueError as e:
            return self.send_json(400, {"error": str(e)})
        return self.send_json(404, {"error": "not found"})

    def create(self, body):
        pin = validate(body)
        iph = self.ip_hash()
        since = (dt.datetime.now() - dt.timedelta(seconds=RATE_LIMIT[1])).isoformat()
        token = secrets.token_urlsafe(24)
        with LOCK, db() as conn:
            (recent,) = conn.execute(
                "SELECT COUNT(*) FROM pins WHERE ip_hash = ? AND created_at > ?", (iph, since)
            ).fetchone()
            if recent >= RATE_LIMIT[0]:
                return self.send_json(429, {"error": "Too many pins from this network. Try again in an hour."})
            cur = conn.execute(
                "INSERT INTO pins (kind, lat, lng, rooms, size_m2, rent_eur, start_date, end_date,"
                " created_at, edit_token_hash, ip_hash) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                (pin["kind"], pin["lat"], pin["lng"], pin["rooms"], pin["size_m2"], pin["rent_eur"],
                 pin["start_date"], pin["end_date"], dt.datetime.now().isoformat(timespec="seconds"),
                 sha(token), iph))
            row = conn.execute("SELECT * FROM pins WHERE id = ?", (cur.lastrowid,)).fetchone()
        return self.send_json(201, {"pin": public(row), "edit_token": token})

    def owned(self, conn, pin_id, body):
        token = body.get("edit_token")
        row = conn.execute("SELECT * FROM pins WHERE id = ?", (pin_id,)).fetchone()
        if not row or not isinstance(token, str) or not secrets.compare_digest(
                row["edit_token_hash"], sha(token)):
            raise PermissionError
        return row

    def pin_rented(self, pin_id, body):
        rented_on = parse_date(body.get("rented_on") or today().isoformat(), "rented_on")
        with LOCK, db() as conn:
            try:
                row = self.owned(conn, pin_id, body)
            except PermissionError:
                return self.send_json(403, {"error": "You can only change pins you added."})
            if row["kind"] != "listing":
                raise ValueError("only listings can be marked rented")
            conn.execute("UPDATE pins SET rented_on = ? WHERE id = ?", (rented_on.isoformat(), pin_id))
            row = conn.execute("SELECT * FROM pins WHERE id = ?", (pin_id,)).fetchone()
        return self.send_json(200, {"pin": public(row)})

    def pin_delete(self, pin_id, body):
        with LOCK, db() as conn:
            try:
                self.owned(conn, pin_id, body)
            except PermissionError:
                return self.send_json(403, {"error": "You can only remove pins you added."})
            conn.execute("DELETE FROM pins WHERE id = ?", (pin_id,))
        return self.send_json(200, {"deleted": pin_id})

    def pin_report(self, pin_id, body):
        with LOCK, db() as conn:
            cur = conn.execute("UPDATE pins SET reports = reports + 1 WHERE id = ?", (pin_id,))
        if not cur.rowcount:
            return self.send_json(404, {"error": "not found"})
        return self.send_json(200, {"reported": pin_id})

    def saved(self, path, body):
        """Listings saved by hand in the Listings tab (only with --listings, so only on this computer)."""
        mod = LISTINGS["module"]
        if path == "/api/saved":
            lid, updated = mod.saved_add(body, mod_areas())
            return self.send_json(200 if updated else 201, {"id": lid, "updated": updated})
        m = re.fullmatch(r"/api/saved/(rent|gone|relist|delete)", path)
        if not m:
            return self.send_json(404, {"error": "not found"})
        try:
            mod.saved_action(body.get("id"), m.group(1), body)
        except LookupError:
            return self.send_json(404, {"error": "That listing is no longer saved."})
        return self.send_json(200, {"ok": True})

    def log_message(self, fmt, *args):  # keep IPs out of the console log
        print(time.strftime("%H:%M:%S"), fmt % args)


# Personal listings layer (scripts/listings.py). Off unless --listings is given, and then
# only served on this computer.
LISTINGS = {"on": False, "module": None, "running": False}
LOCAL_HOSTS = {"127.0.0.1", "localhost", "::1"}
_AREAS = []


def mod_areas():
    if not _AREAS:
        _AREAS.append(LISTINGS["module"].Areas())
    return _AREAS[0]


def listing_updates(every_s):
    while True:
        LISTINGS["running"] = True
        try:
            LISTINGS["module"].run_all(log=lambda m: print(time.strftime("%H:%M:%S"), "listings", m, flush=True))
        except Exception as e:  # never stop the server
            print(time.strftime("%H:%M:%S"), "listings update failed:", e, flush=True)
        finally:
            LISTINGS["running"] = False
        time.sleep(every_s)


def official_updates(every_s):
    """Check Statistics Finland for new figures now, then once every `every_s` seconds."""
    script = ROOT / "scripts" / "update_official.py"
    while True:
        try:
            r = subprocess.run([sys.executable, str(script)], capture_output=True, text=True, timeout=300)
            print(time.strftime("%H:%M:%S"), "official data:", " ".join((r.stdout or r.stderr).strip().splitlines()[-1:]), flush=True)
        except Exception as e:  # a failed check must never stop the server
            print(time.strftime("%H:%M:%S"), "official data check failed:", e, flush=True)
        time.sleep(every_s)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=int(os.environ.get("PORT", 8000)))
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--demo", action="store_true", help="add sample pins marked as demo")
    ap.add_argument("--clear-demo", action="store_true", help="remove sample pins and exit")
    ap.add_argument("--no-updates", action="store_true", help="don't check Statistics Finland for new figures")
    ap.add_argument("--listings", action="store_true",
                    help="personal use: show listings collected by scripts/listings.py (localhost only)")
    ap.add_argument("--listings-every", type=float, default=6, metavar="HOURS",
                    help="with --listings: how often to update them (default 6; 0 = never, just show what is stored)")
    args = ap.parse_args()

    DB_PATH.parent.mkdir(exist_ok=True)
    with db() as conn:
        conn.executescript(SCHEMA)
        if args.clear_demo:
            n = conn.execute("DELETE FROM pins WHERE demo = 1").rowcount
            print(f"removed {n} sample pins")
            return
        if args.demo:
            seed_demo(conn)
    if args.listings:
        if args.host not in LOCAL_HOSTS:
            raise SystemExit("--listings is for personal use and runs only on this computer: "
                             "leave --host at 127.0.0.1.")
        sys.path.insert(0, str(ROOT / "scripts"))
        import listings
        LISTINGS.update(on=True, module=listings)
        listings.init_db()
        if args.listings_every > 0:
            threading.Thread(target=listing_updates, args=(args.listings_every * 3600,), daemon=True).start()
    if not args.no_updates:
        threading.Thread(target=official_updates, args=(24 * 3600,), daemon=True).start()
    srv = http.server.ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"Vuokrakartta on http://{args.host}:{args.port}")
    srv.serve_forever()


if __name__ == "__main__":
    main()
