# Personal listings layer

Vuokrakartta can show flats listed for rent right now, and listings that have been taken down, collected straight from landlords' and rental services' own websites. This part is **for personal use on your own computer only**. The server serves it only on `localhost` and refuses to start it on a public address.

## Run it

```
python3 server.py --listings          # open http://localhost:8000 and pick the Listings tab
```

The server updates the listings when it starts, then every 6 hours (`--listings-every HOURS`; `0` only shows what is stored). You can also update by hand:

```
python3 scripts/listings.py             # all sources
python3 scripts/listings.py --source sato
python3 scripts/listings.py --stats     # how many are stored, and the last run of each source
```

The first run reads every listing page once, about 1,100 pages at one request every 3 seconds per site, so it takes up to half an hour. Later runs read only new listings, plus up to 60 older ones per site to catch price changes, so they take a few minutes.

Everything is stored in `data/listings.sqlite3`, which git ignores. Delete that file to start over.

## What it shows

* **For rent:** every flat in Helsinki currently listed on the sources below, with rent, size, rooms, €/m², availability date and a button that opens the original listing.
* **Taken down:** a listing that disappears from its site is kept with its last price and the date it went. That usually means the flat was rented, but it can also mean it was withdrawn. History starts on the day you first run the importer: none of these sites publish their old listings.
* **Price changes:** if a listed rent changes, each new price is kept with its date.
* In each area card: the flats listed there now, their median asking rent per m², and past listings.

Asking rents are not the same as signed rents. The official figures on the Area Rents tab are what tenants actually pay.

## Identical flats are shown once

Landlords often advertise identical flats in one building one by one (SATO lists 53 identical
17.8 m² flats in one Haaga building). Listings with the same position, rent, size (to 0.1 m²),
rooms and status are shown as one entry, "53 flats", with a link to each flat. A flat listed on
two sites with exactly the same details is merged the same way. Map clusters and all counts
and medians still count every flat. The database keeps each listing separately, with its own
history; only the display is merged. Flats you saved yourself are never merged.

## Saving listings yourself

Oikotie, Vuokraovi, Etuovi, Tori, Airbnb and TA aren't collected (see below). To keep a flat from
one of them on your map anyway:

1. Open the ad in your own browser.
2. In the Listings tab, choose **Save a Listing You Found**.
3. Move the map so the pin sits on the flat's street, then choose **Use This Spot**.
4. Paste the ad's link and type in the rent, plus the size and rooms if you want €/m².

The site is worked out from the link. The listing then shows on the map and in area cards like
the collected ones, with a **Saved by you** badge. Pick **Saved by you** under Source to see only
yours. Nothing fetches those sites, so keep saved listings current yourself: open one to update its
rent (the old price stays in its history), mark it taken down, or remove it. Saving the same link
again updates it.

## Sources

Checked 10 Dec 2026. Each site's robots.txt is checked again by the importer before every request.

| Source | How | Terms | Notes |
|---|---|---|---|
| Lumo | Sitemap, then each listing page | Personal, non-commercial use allowed | About 300 Helsinki flats |
| SATO | Sitemap, then each listing page | One copy for your own use allowed | About 350 Helsinki flats |
| M2-Kodit | Sitemap, then each listing page | Personal, non-commercial use allowed | About 90 Helsinki flats |
| Avara | The public flat search its own site uses | No terms of use found | Some flats have no coordinates: placed in the middle of their district and marked "Position approximate" |
| Juli Living | Its Helsinki page lists every flat | No terms of use found | |
| Flatta | Sitemap, then each listing page | Its terms allow using it to find a flat | Private landlords: no names stored, positions rounded to about 100 m. Rooms in shared flats are shown, but left out of €/m² figures |

### Linked but not collected

| Site | Why |
|---|---|
| Vuokraovi, Etuovi, Oikotie | Their robots.txt blocks Claude by name. |
| Airbnb | Its robots.txt blocks Claude by name, and its terms forbid scraping. |
| TA | Its terms require written permission to copy content. |
| Noli Studios | Prices appear only inside its booking system, so there is nothing to collect. |

## Rules the importer keeps

* Only on this computer, never on a public website. Lumo's and M2-Kodit's terms forbid putting their content on other web pages.
* Obeys robots.txt, waits 3 seconds between requests to the same site, and names itself in its User-Agent.
* Stores no names, phone numbers, emails, street addresses or photos.
* If a site changes its terms or blocks the importer, remove that source from `SOURCES` in `scripts/listings.py`.

## When a source breaks

Sites change their pages. When a source stops finding listings, `--stats` shows it, for example `0 listed` or many `failed`. The parser for each site is a short function in `scripts/listings.py` (`src_lumo`, `src_sato`, and so on) that reads a few named fields from the page.
