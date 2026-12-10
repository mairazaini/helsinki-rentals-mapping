# Vuokrakartta: Helsinki rent map

A map of what Helsinki pays in rent. It combines three kinds of data:

- **Area rents**: official average rents per m² for every postal code area, every quarter from 2015 Q1 to 2025 Q4, by flat size (Statistics Finland). Scrub or play the time bar to watch rents change.
- **Pinned rents**: crowdsourced and anonymous, in the spirit of the Bengaluru and Guwahati rent maps. Renters pin what they pay now or paid in the past, with move-in and move-out dates. Anyone can pin a flat that is for rent now. When the person who pinned it marks it rented, it stays on the map as a rented flat with the date.

- **Listings** (personal use, on your own computer only): flats for rent now and listings since taken down, collected from Lumo, SATO, M2-Kodit, Avara, Juli Living and Flatta, each with a link to the original listing. See [LISTINGS.md](LISTINGS.md).

Pin states, each with its own shape on the map and a text label:

| State | Meaning | Map |
|---|---|---|
| For rent | A flat for rent now; hidden after 45 days unless marked rented | Large green dot |
| Rented now / Rented | Someone lives there, or a listing was marked rented | Filled dark dot |
| Past rental | The renter has moved out (shows the dates) | Hollow ring |

## Run it

Needs Python 3.10+, no packages.

```bash
python3 scripts/build_data.py     # refresh the Statistics Finland data (already included)
python3 server.py                 # http://localhost:8000
python3 server.py --demo          # add 48 sample pins, marked as samples in the UI
python3 server.py --clear-demo    # remove the sample pins
python3 server.py --listings      # personal use: also collect and show current listings (localhost only)
```

The site also opens as static files (`web/`), but then pins are read-only and pinning is off.

## Project layout

```
server.py              Static files + JSON API + SQLite (data/pins.sqlite3)
scripts/build_data.py  Downloads rents and boundaries → web/data/helsinki.geojson
web/index.html         Page
web/style.css          Apple-style tokens, light and dark
web/app.js             Map (MapLibre), lists, charts, pin flow
SOURCES.md             Rental websites in Helsinki and what each allows
```

## Privacy rules

- No names, contact details, addresses or free text. The API refuses unknown fields.
- Pin locations are rounded to 3 decimals (about 110 m) on the server.
- IP addresses are stored only as a salted hash, for rate limiting (5 pins an hour).
- Each pin gets a secret edit token, kept in the browser that added it, for marking it rented or removing it.
- Three reports hide a pin.

## Design

The design follows Apple's Human Interface Guidelines through the `apple-design` skill:

- **Layout.** On wide screens, a sidebar sits beside the map. On narrow screens it becomes a bottom sheet with a grabber and three heights (`sheets.md › Mobile`).
- **Glass.** Only the floating controls use blur, such as the time bar and the pin placement bar. The panel is solid because it holds text (`materials.md`).
- **Contrast.** Every text pair is 4.5:1 or better in both light and dark mode.
- **Colour.** Nothing is shown by colour alone: pin states differ in shape and carry text labels (`accessibility.md`).
- **Selection.** A selected area gets an outline (`maps.md › Best practices`).
- **Map colours.** The area colour scale is a single blue that goes from light to dark. It is reversed in dark mode so that low rents fade into the dark map.

## Updates and links

- **Daily official update.** `server.py` runs `scripts/update_official.py` when it starts and then once a day. The script checks whether Statistics Finland has changed table 15fa. If it has, the script rewrites `web/data/helsinki_latest.json`, which feeds the "Newest official figures" card: Helsinki and its 4 rent zones, all contracts and new contracts. Run the script by hand with `--force`, or turn the check off with `server.py --no-updates`.
- **Links to listing sites.** Each area links to Oikotie's search for its neighbourhoods, Vuokraovi's Helsinki search and Tori.fi. The panel also links to the portals and landlords' own sites. The links only open those sites; no listing is copied or stored.
- **Pins are crowdsourced.** The pins view says so at the top. `--demo` adds made-up sample pins, and the panel says when they are showing.

## Data notes

- From 2026, Statistics Finland publishes only 4 rent zones for Helsinki (table 15fa), so 2025 Q4 is the latest quarter by postal code.
- Area averages are not adjusted for flat quality or age, so read changes over time as a rough guide. The Helsinki line uses the official city figure and its quality-adjusted index.
- Areas with too few contracts are not published; the map hatches them.

## Next steps

- **Other cities.** Run `python3 scripts/build_data.py --city 049 --city-name Espoo-Kauniainen --name espoo` (Espoo) or `--city 092` (Vantaa), and add a city picker. Table 13eb covers 580 postal codes across Finland.
- **Listings before hosting.** Never deploy with `--listings`: the server refuses to run it on a public address, because the landlords' terms allow personal use only.
- **Hosting.** For production, deploy behind HTTPS and add a CAPTCHA such as Cloudflare Turnstile to `POST /api/pins`.
