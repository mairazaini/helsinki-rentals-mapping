# Vuokrakartta: Helsinki rent map

**What does a flat in Helsinki actually cost to rent, and where?** Vuokrakartta puts the answer on a map.
It shows official rents for every postal code area since 2015, rents that renters share themselves,
and, on your own computer, the flats for rent right now, each linked to its listing.

*Vuokrakartta* is Finnish for "rent map".

- **Area rents.** The official average rent per m² for every Helsinki postal code area, every quarter from 2015 Q1 to 2025 Q4,
  for studios, 2-room flats and flats with 3 or more rooms. Press play on the time bar to watch rents change.
- **Newest figures.** A card with the latest official quarter, which the server checks for once a day.
- **Pinned rents.** Renters pin what they pay or paid, anonymously and with dates, in the spirit of other cities' crowdsourced rent maps.
- **Listings,** for personal use on your own computer. Flats for rent now from six landlords and rental services, the ads that have
  been taken down, price changes, and a link to every listing.
- **Links out** to Vuokraovi, Oikotie, Tori, Airbnb and landlords' own sites for each area, so you can look further yourself.

The design follows Apple's Human Interface Guidelines. On desktop the panel sits beside the map; on a phone it's a bottom sheet
you can drag. It works in light and dark mode, and every text colour passes a contrast check.

---

## Contents

- [Quick start](#quick-start)
- [What you can do](#what-you-can-do)
- [Where the data comes from](#where-the-data-comes-from)
- [Listings: personal use only](#listings-personal-use-only)
- [Privacy](#privacy)
- [What is never committed](#what-is-never-committed)
- [Project layout](#project-layout)
- [How it works](#how-it-works)
- [Limits](#limits)
- [Ideas for later](#ideas-for-later)
- [Credits and licences](#credits-and-licences)

## Quick start

You need Python 3.10 or newer. Nothing else to install: the server uses only Python's standard library.

```bash
git clone <this repo>
cd finland-rentals-mapping
python3 server.py
```

Open **http://localhost:8000**. Area rents and pinned rents work straight away, because the official data is included.

| Command | What it does |
|---|---|
| `python3 server.py` | Starts the map at http://localhost:8000 |
| `python3 server.py --listings` | Also collects and shows current listings, on this computer only ([LISTINGS.md](LISTINGS.md)) |
| `python3 server.py --listings --listings-every 0` | Shows the listings you already have without collecting new ones |
| `python3 server.py --demo` | Adds 48 sample pins, clearly marked as samples |
| `python3 server.py --clear-demo` | Removes the sample pins |
| `python3 server.py --no-updates` | Skips the daily check for new official figures |
| `python3 scripts/build_data.py` | Rebuilds the official area data from Statistics Finland |
| `python3 scripts/listings.py --stats` | Shows how many listings each source has and when it last updated |

On Windows, use `python` in place of `python3` if that's how Python is installed.

## What you can do

### Area Rents
- See every postal code area coloured by its average rent per m², from light (cheaper) to dark (more expensive).
- Switch between studios, 2-room and 3+ room flats.
- Scrub or play the time bar from 2015 to 2025.
- Open an area for its trend chart against the Helsinki average, typical monthly rent, the number of contracts, and links to
  search that neighbourhood on the rental sites.
- Areas with too few contracts to publish are hatched, not left blank.

### Listings (with `--listings`)
- **For Rent, Taken Down, All.** Filter by status, and by source.
- **One point per building.** Listings at the same address are one map point showing the price range ("€838–1,298 · 7").
  Click it to see every flat there.
- **Identical flats shown once.** Landlords often advertise many identical flats in one building separately: SATO has 53 identical
  17.8 m² studios in one Haaga building. They show as one entry, "53 flats", with a link to each one.
- **Each flat's page** shows rent, €/m² against the area average, rooms, size, availability date, first seen, date taken down,
  price changes, and an **Open Listing** button.
- **Save a flat you found elsewhere.** For sites that aren't collected, like Oikotie or Vuokraovi, open the ad in your browser,
  then save its link, rent and size from the Listings tab. You can update its rent later and mark it taken down.
- **Past listings build up over time.** When an ad disappears, it stays on the map as taken down, with the date.

### Pinned Rents
- Pin your own rent: where, rooms, size, rent, and when you moved in (and out).
- Pin a flat for rent, then mark it rented; it stays on the map with the date.
- No account and no personal details. Edit rights stay in the browser that made the pin.

### Getting around
- **Back works everywhere.** The back bar at the top of the panel, your browser's Back button, a phone's back gesture and Escape all
  go back one step.
- **You return to where you were.** Lists remember how far you scrolled, so going back from a flat lands you on the same row.
- **Search** by area name or postal code.

## Where the data comes from

| Data | Source | Licence |
|---|---|---|
| Rent per m² and number of contracts by postal code, 2015 Q1–2025 Q4 | Statistics Finland, table 13eb | CC BY 4.0 |
| Helsinki average and quality-adjusted rent index | Statistics Finland, table 11x4 | CC BY 4.0 |
| Newest quarter, Helsinki and its 4 rent zones | Statistics Finland, table 15fa | CC BY 4.0 |
| Postal code area boundaries | Statistics Finland Paavo (geo.stat.fi) | CC BY 4.0 |
| Base map | OpenFreeMap, OpenMapTiles, © OpenStreetMap contributors | ODbL and others, credited on the map |
| Pinned rents | Renters, anonymously | – |
| Listings | Collected on your own computer; not in this repository | Each site's own terms |

[SOURCES.md](SOURCES.md) lists every rental website in Helsinki we looked at and what each one's rules allow.

## Listings: personal use only

The listings layer is built to stay on the computer that runs it.

- **Collected from:** Lumo, SATO, M2-Kodit, Avara, Juli Living and Flatta. Their crawler rules allow it, and their terms allow
  personal, non-commercial use.
- **Not collected, linked to instead:** Vuokraovi, Oikotie, Etuovi and Airbnb, whose crawler rules block automated collection,
  TA, whose terms need written permission, and Facebook, which needs a login.
- **Polite collection.** The collector obeys each site's `robots.txt`, waits 3 seconds between requests, identifies itself honestly,
  and refreshes every 6 hours by default.
- **Personal details are never stored:** no names, phone numbers, street addresses or photos. Just rent, size, rooms, position, dates and the link.
- **Locked to your own computer.** The server refuses to start the listings layer on a public address, and the collected data is never committed.

**Don't publish the listings, or host a version of the site that shows them.** The landlords' terms forbid putting their
content on other websites. Full details are in [LISTINGS.md](LISTINGS.md).

## Privacy

For pinned rents:
- No names, contact details, addresses or free text. The server refuses any field it doesn't expect.
- Pin positions are rounded to about 110 m before they are stored.
- IP addresses are only kept as a salted hash, to limit each network to 5 pins an hour, and never written to the log.
- Three reports hide a pin.

## What is never committed

`.gitignore` keeps everything local and personal out of the repository:

| Ignored | Why |
|---|---|
| `/data/` (`listings.sqlite3`, `pins.sqlite3`, `.salt`) | Collected listings (personal use only), your saved flats, crowdsourced pins with hashed IP addresses, and the secret used for hashing |
| `*.sqlite3`, `*.db` anywhere | In case a database ends up somewhere else |
| `.env`, `*.pem`, `*.key` | For any secrets you might add later |
| `*.png`, `*.log` | Screenshots and logs can show listings |
| `__pycache__/`, editor and OS files | Clutter |

Before each push, run `git status` and check that nothing under `data/` is listed.

## Project layout

```
server.py                    Web server, JSON API and SQLite storage (standard library only)
scripts/build_data.py        Downloads rents and boundaries -> web/data/helsinki.geojson
scripts/update_official.py   Daily check for a new official quarter -> web/data/helsinki_latest.json
scripts/listings.py          Personal listings collector and saved listings (data/listings.sqlite3)
web/index.html               The page
web/style.css                Design tokens and components, light and dark
web/app.js                   Map (MapLibre GL), lists, charts, navigation, forms
web/data/                    Official data the map loads (public, committed)
LISTINGS.md                  The listings layer in detail
SOURCES.md                   Rental sites in Helsinki and what each allows
```

## How it works

- **Front end.** One HTML page, one stylesheet and one script, without a build step. The map is [MapLibre GL](https://maplibre.org)
  with [OpenFreeMap](https://openfreemap.org) tiles; neither needs an API key.
- **Server.** `server.py` serves the page and a small JSON API: pins always, and listings and saved flats when started with
  `--listings`. Data lives in SQLite files under `data/`, which are created on first run.
- **Official data.** `build_data.py` reads Statistics Finland's open PxWeb API and the Paavo boundary service, and writes one
  GeoJSON file holding every area's quarterly series. `update_official.py` checks table 15fa daily and only rewrites its file when
  Statistics Finland has published something new.
- **Listings.** `listings.py` has one small reader per source. A full first run takes about 25 minutes; later runs take a minute
  or two, because only new listings, and those not checked in 3 days, are re-read. An ad missing from its site's list is marked
  taken down, never deleted.

## Limits

- **Postal code detail stops at 2025 Q4.** From 2026, Statistics Finland publishes Helsinki in only 4 rent zones.
- **Area averages aren't adjusted for flat quality or age,** so treat changes over time as a rough guide. The Helsinki line uses the
  official quality-adjusted index.
- **Listings show asking rents, not signed rents.** The area figures come from signed contracts.
- **"Taken down" usually means rented, but not always.** An ad can also be withdrawn.
- **Listing history starts when you start collecting.** None of these sites publish their old ads.
- **Some positions are approximate.** A few Avara flats sit in the middle of their district, and Flatta positions are rounded to
  about 100 m, since its flats belong to private people.
- **Pinned rents are self-reported,** one person's report each, and not checked against contracts.

## Ideas for later

- **More cities.** The same Statistics Finland table covers 580 postal codes across Finland:
  `python3 scripts/build_data.py --city 049 --city-name Espoo-Kauniainen --name espoo`, then add a city picker.
- **Hosting the public parts.** Area rents and pinned rents can be hosted. Put them behind HTTPS and add a CAPTCHA to the pin form.
  Never host with `--listings`.
- **Listings on the time bar,** so you can see what was for rent in a given month.

## Credits and licences

- Rent data and postal code boundaries: **Statistics Finland**, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- Map: **OpenFreeMap**, **OpenMapTiles**, © **OpenStreetMap** contributors.
- Map library: **MapLibre GL JS** (BSD-3-Clause).
- Listing links lead to each site's own pages; their content belongs to them.
