# Vuokrakartta: Helsinki rent map

**What does a flat in Helsinki cost to rent, and where?** Vuokrakartta answers that on one map:
official rents for every postal code area since 2015, rents that renters pin themselves, and the
flats for rent right now, each one linked to its original listing.

*Vuokrakartta* is Finnish for "rent map".

## What's on the map

- **Area Rents:** every Helsinki postal code area is coloured by its average rent per m², quarter by quarter
  from 2015 to 2025, for studios, 2-room and 3+ room flats. Press play to watch rents change over time.
- **Listings:** flats for rent now from Lumo, SATO, M2-Kodit, Avara, Juli Living and Flatta, with the ads
  that have since been taken down and any price changes along the way.
- **Pinned Rents:** what renters pay or paid, added anonymously with move-in and move-out dates.

## How the links work

Every listing links straight to its own page on the landlord's site, and the **Open Listing** button
takes you there. The map stores only a summary for comparing flats: rent, size, rooms, location and dates.
To see photos and details or to apply, you always go to the original page.

- **Several flats in one building** share one point on the map. Click it to see each flat, each with its own link.
- **Identical flats** that a landlord advertises one by one show as a single entry, such as "53 flats",
  with a link to every one.
- **Each area** also links to searches on Vuokraovi, Oikotie, Tori and Airbnb, and to landlords' own sites.
- **A flat you find elsewhere** can be saved to the map with its link, from **Save a Flat You Found Elsewhere**.

## Run it

You need Python 3.10 or newer, and nothing else.

```bash
python3 server.py --listings    # then open http://localhost:8000
```

Leave out `--listings` to show only area rents and pinned rents.

## Personal project

I built Vuokrakartta for my own use, to understand Helsinki's rental market. It runs on my computer
and isn't a commercial service. Listings are read only from sites whose rules allow personal use,
and each one links back to its source. Area rents are from Statistics Finland under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The map is © OpenStreetMap contributors,
via OpenFreeMap.
