#!/usr/bin/env python3
"""Fetch the newest official Helsinki rents from Statistics Finland (table 15fa, CC BY 4.0).

Writes web/data/helsinki_latest.json. Since 2026 Statistics Finland publishes Helsinki as
the whole city plus 4 rent zones, not per postal code, so this sits beside the postal-code
history built by build_data.py instead of replacing it.

Exits without rewriting the file when the table hasn't changed since the last run,
unless --force is given. server.py runs this once a day.
"""
import argparse
import json
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEST = ROOT / "web" / "data" / "helsinki_latest.json"
BASE = "https://pxdata.stat.fi/PxWeb/api/v1/en/StatFin/asvu/"
TABLE = "15fa.px"
AREAS = ["091", "091_1", "091_2", "091_3", "091_4"]
MEASURES = {  # Statistics Finland code -> our key
    "asvu_keskineliovuokra": "rent",          # average €/m², all contracts in force
    "asvu_keskineliovuokra_lkm": "n",
    "asvu_keskineliovuokra_u": "new",         # average €/m², new contracts
    "asvu_keskineliovuokra_u_lkm": "new_n",
    "asvu2025_vm": "yoy",                     # annual change of the quality-adjusted index, %
}


def get(url, body=None):
    req = urllib.request.Request(url, data=json.dumps(body).encode() if body else None,
                                 headers={"Content-Type": "application/json",
                                          "User-Agent": "vuokrakartta-data-update"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.load(r)


def table_updated():
    for t in get(BASE):
        if t["id"] == TABLE:
            return t["updated"]
    raise SystemExit(f"table {TABLE} not found at {BASE}")


def fetch(updated):
    meta = get(BASE + TABLE)
    codes = {v["text"]: v["code"] for v in meta["variables"]}
    area_var, fund_var, rooms_var = codes["Area"], codes["Type of funding"], codes["Number of rooms"]
    area_names = dict(zip(*[next(v for v in meta["variables"] if v["code"] == area_var)[k]
                             for k in ("values", "valueTexts")]))
    q = {"query": [
        {"code": area_var, "selection": {"filter": "item", "values": AREAS}},
        {"code": fund_var, "selection": {"filter": "item", "values": ["1"]}},  # non-subsidised
        {"code": rooms_var, "selection": {"filter": "item", "values": ["1", "2", "3"]}},
        {"code": "contentscode", "selection": {"filter": "item", "values": list(MEASURES)}},
    ], "response": {"format": "json-stat2"}}
    d = get(BASE + TABLE, q)
    dims, size, vals = d["id"], d["size"], d["value"]
    idx = {dim: d["dimension"][dim]["category"]["index"] for dim in dims}
    quarters = sorted(idx["timeperiod_q"], key=idx["timeperiod_q"].get)

    def at(**pos):
        i = 0
        for dim, n in zip(dims, size):
            i = i * n + idx[dim][pos[dim]]
        return vals[i]

    out = {}
    for a in AREAS:
        out[a] = {"name": area_names[a], "rooms": {}}
        for r in ("1", "2", "3"):
            out[a]["rooms"][r] = [
                {key: at(**{area_var: a, fund_var: "1", rooms_var: r, "timeperiod_q": qq, "contentscode": c})
                 for c, key in MEASURES.items()}
                for qq in quarters]
    return {"table": "Statistics Finland, table 15fa (CC BY 4.0)", "updated": updated,
            "quarters": quarters, "areas": out}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--force", action="store_true")
    args = ap.parse_args()
    updated = table_updated()
    if not args.force and DEST.exists():
        if json.loads(DEST.read_text(encoding="utf-8")).get("updated") == updated:
            print(f"unchanged ({updated})")
            return 0
    data = fetch(updated)
    tmp = DEST.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, separators=(",", ":")), encoding="utf-8")
    tmp.replace(DEST)
    print(f"updated: {data['quarters'][-1]} (table changed {updated})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
