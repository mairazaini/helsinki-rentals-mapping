"""Build web/data/<city>.geojson from Statistics Finland open data.

Sources (both CC BY 4.0, Statistics Finland):
  * Rents: StatFin archive table 13eb, "Average rents per square meter for
    non-subsidised rental dwellings by postal code area, 2015Q1-2025Q4".
  * City average: StatFin archive table 11x4, "Rent index (2015=100) and average
    rents per square meter, 2015Q1-2025Q4" (official city figure, non-subsidised).
  * Boundaries: Paavo postal code areas, geo.stat.fi WFS layer postialue:pno_2026.

Standard library only. Usage:
    python3 scripts/build_data.py              # Helsinki (default)
    python3 scripts/build_data.py --city 049 --city-name Espoo-Kauniainen --name espoo
"""

import argparse
import json
import pathlib
import urllib.parse
import urllib.request

RENT_TABLE = (
    "https://pxdata.stat.fi/PxWeb/api/v1/en/StatFin_Passiivi/asvu/"
    "statfinpas_asvu_pxt_13eb_2025q4.px"
)
CITY_TABLE = (
    "https://pxdata.stat.fi/PxWeb/api/v1/en/StatFin_Passiivi/asvu/"
    "statfinpas_asvu_pxt_11x4_2025q4.px"
)
WFS = "https://geo.stat.fi/geoserver/wfs"
ROOT = pathlib.Path(__file__).resolve().parent.parent
ROOMS = {"1": "1", "2": "2", "3": "3"}  # one-room, two-room, three-room+


def get_json(url, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data, {"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.load(r)


def round_coords(coords, dp=5):
    if isinstance(coords[0], (int, float)):
        return [round(coords[0], dp), round(coords[1], dp)]
    return [round_coords(c, dp) for c in coords]


def city_series(city_name, quarters):
    """{rooms: [[eur_per_m2, observations, annual_index_change_pct], ...]} per quarter."""
    meta = get_json(CITY_TABLE)
    var = {v["code"]: v for v in meta["variables"]}

    def code(dim, text):
        v = var[dim]
        return v["values"][v["valueTexts"].index(text)]

    room_texts = {"1": "One-room flat", "2": "Two-room flat", "3": "Three-room flat+"}
    stat = get_json(CITY_TABLE, {
        "query": [
            {"code": "Vuosineljännes", "selection": {"filter": "item", "values": quarters}},
            {"code": "Alue", "selection": {"filter": "item", "values": [code("Alue", city_name)]}},
            {"code": "Huoneluku", "selection": {"filter": "item",
                                                "values": [code("Huoneluku", t) for t in room_texts.values()]}},
            {"code": "Rahoitusmuoto", "selection": {"filter": "item",
                                                    "values": [code("Rahoitusmuoto", "Non subsidised")]}},
        ],
        "response": {"format": "json-stat2"},
    })
    # all contracts' EUR/m2, number of contracts, annual change of the quality-adjusted index
    want = {"rent": "keskivuokra", "n": "lkm", "yoy": "vmuut"}
    idx = {d: stat["dimension"][d]["category"]["index"] for d in stat["id"]}
    size = stat["size"]
    room_codes = sorted(idx["Huoneluku"], key=idx["Huoneluku"].get)

    def value(pos_by_dim):
        flat = 0
        for d, s in zip(stat["id"], size):
            flat = flat * s + idx[d].get(pos_by_dim.get(d), 0)
        return stat["value"][flat]

    out = {}
    for rc, key in zip(room_codes, room_texts):
        out[key] = [[value({"Vuosineljännes": q, "Huoneluku": rc, "Tiedot": want[k]}) for k in ("rent", "n", "yoy")]
                    for q in quarters]
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--city", default="091", help="municipality code (091 = Helsinki)")
    ap.add_argument("--city-name", default="Helsinki", help="area name in table 11x4")
    ap.add_argument("--name", default="helsinki", help="output file name")
    args = ap.parse_args()

    # 1. Boundaries
    q = urllib.parse.urlencode({
        "service": "WFS", "version": "2.0.0", "request": "GetFeature",
        "typeNames": "postialue:pno_2026", "outputFormat": "application/json",
        "srsName": "EPSG:4326", "CQL_FILTER": f"kunta='{args.city}'",
    })
    geo = get_json(f"{WFS}?{q}")
    codes = sorted(f["properties"]["posti_alue"] for f in geo["features"])

    # 2. Rents for the postal codes the table has
    meta = get_json(RENT_TABLE)
    var = {v["code"]: v for v in meta["variables"]}
    table_codes = set(var["Postinumero"]["values"])
    wanted = [c for c in codes if c in table_codes]
    stat = get_json(RENT_TABLE, {
        "query": [{"code": "Postinumero", "selection": {"filter": "item", "values": wanted}}],
        "response": {"format": "json-stat2"},
    })
    dims = stat["id"]
    size = stat["size"]
    idx = {d: stat["dimension"][d]["category"]["index"] for d in dims}
    quarters = sorted(idx["Vuosineljännes"], key=idx["Vuosineljännes"].get)
    count_code, rent_code = "lkm_ptno", "keskivuokra"  # observations, EUR/m2

    def value(qtr, pc, room, code):
        pos = [idx["Vuosineljännes"][qtr], idx["Postinumero"][pc],
               idx["Huoneluku"][room], idx["Tiedot"][code]]
        flat = 0
        for p, s in zip(pos, size):
            flat = flat * s + p
        return stat["value"][flat]

    room_codes = sorted(idx["Huoneluku"], key=idx["Huoneluku"].get)
    series = {}
    for pc in wanted:
        s = {}
        for rc, key in zip(room_codes, ROOMS):
            s[key] = [[value(qt, pc, rc, rent_code), value(qt, pc, rc, count_code)]
                      for qt in quarters]
        series[pc] = s

    # 3. Official city average (not a mean of the published postal codes: areas with
    #    too few contracts are suppressed there, which skews any average built from them)
    city = city_series(args.city_name, quarters)

    features = []
    for f in geo["features"]:
        p = f["properties"]
        features.append({
            "type": "Feature",
            "id": int(p["posti_alue"]),
            "properties": {"code": p["posti_alue"], "name": p["nimi"], "name_sv": p["namn"],
                           "area_km2": round(p["pinta_ala"] / 1e6, 2)},
            "geometry": {"type": f["geometry"]["type"],
                         "coordinates": round_coords(f["geometry"]["coordinates"])},
        })

    out = {
        "type": "FeatureCollection",
        "features": features,
        "meta": {
            "quarters": quarters,
            "rooms": {"1": "One-room flat", "2": "Two-room flat", "3": "Three rooms or more"},
            "series_format": "series[postal_code][rooms] = [[eur_per_m2, observations], ...] per quarter",
            "series": series,
            "city": city,
            "city_format": "city[rooms] = [[eur_per_m2, observations, annual_change_of_rent_index_pct], ...]",
            "source": "Statistics Finland: rents of dwellings, tables 13eb and 11x4 (2015Q1-2025Q4); "
                      "Paavo postal code areas 2026. CC BY 4.0.",
        },
    }
    dest = ROOT / "web" / "data" / f"{args.name}.geojson"
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    with_data = sum(1 for pc in wanted if any(v[0] for v in series[pc]["2"]))
    print(f"{dest}: {len(features)} areas, {with_data} with rent data, "
          f"{quarters[0]}..{quarters[-1]}, {dest.stat().st_size // 1024} KB")


if __name__ == "__main__":
    main()
