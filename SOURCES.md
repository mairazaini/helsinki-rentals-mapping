# Rental housing sources in Helsinki

Where flats for rent in Helsinki are advertised, and whether Vuokrakartta may collect data from each one automatically. Checked 10 Dec 2026 against each site's `robots.txt`. Before collecting from any site, read its terms of use as well: robots.txt is only part of the answer.

## What Vuokrakartta uses

| Source | What it gives | Licence | Used for |
|---|---|---|---|
| Statistics Finland, table 13eb (StatFin archive) | Average €/m² rent and number of contracts per postal code, per quarter, by flat size, 2015 Q1–2025 Q4 | CC BY 4.0 | Area colours, area charts, history |
| Statistics Finland, table 11x4 (StatFin archive) | Official Helsinki average €/m² and the quality-adjusted rent index | CC BY 4.0 | Helsinki line and city card |
| Statistics Finland, table 15fa | Same measures from 2025, but only 4 rent zones for Helsinki | CC BY 4.0 | Not yet: no postal-code detail |
| Statistics Finland Paavo, `postialue:pno_2026` (geo.stat.fi WFS) | Postal code area boundaries | CC BY 4.0 | Map areas |
| Renters (crowdsourced) | What people pay now and paid in the past, and flats for rent now | Contributed anonymously | Pins |

## Rental listing portals

| Site | What it is | robots.txt for AI crawlers | Status here |
|---|---|---|---|
| [Vuokraovi](https://www.vuokraovi.com) | Largest rental portal (Alma Media) | **Blocks ClaudeBot and anthropic-ai by name** (`Disallow: /`) | Not collected |
| [Oikotie Asunnot](https://asunnot.oikotie.fi/vuokra-asunnot) | Major sales and rental portal (Sanoma) | **Blocks ClaudeBot and anthropic-ai**; `/api` disallowed for everyone | Not collected |
| [Etuovi](https://www.etuovi.com) | Mainly sales; rentals redirect to Vuokraovi | **Blocks ClaudeBot** except partner pages | Not collected |
| [Tori.fi](https://www.tori.fi) | Classifieds, including private flats for rent | No AI-specific block; map, profile and API paths disallowed | Not collected; check its terms first |
| Facebook groups and Marketplace | Private landlords and sublets | Login required | Not collected |

## Landlords with their own listings

| Landlord | Kind | Notes |
|---|---|---|
| [Lumo (Kojamo)](https://lumo.fi) | Private, largest in Finland | Own listings and applications |
| [SATO](https://www.sato.fi) | Private | robots.txt allows public pages; applications disallowed |
| [Heimstaden](https://heimstaden.com/fi/) | Private | |
| [Avara](https://www.avara.fi) | Private | |
| [M2-Kodit (Y-Säätiö)](https://www.m2kodit.fi) | Non-profit foundation | robots.txt allows everything |
| [Y-Säätiö](https://ysaatio.fi) | Non-profit foundation | |
| [Heka (Helsingin kaupungin asunnot)](https://www.hekaoy.fi) | City of Helsinki, subsidised | Apply through the city's housing application, not per listing. Note: `heka.fi` is an unrelated site |
| [TA](https://ta.fi) | Right-of-occupancy and rental | |
| [Asuntosäätiö](https://www.asuntosaatio.fi) | Right-of-occupancy and rental | |
| [Helsingfors Svenska Bostadsstiftelse](https://bostadsstiftelsen.fi) | Swedish-speaking foundation | |
| [Hoas](https://hoas.fi) | Student housing | Students only |
| [DAS](https://das.fi) | Student housing | Students only |
| [Kodisto](https://kodisto.fi) | Rental marketplace | `/api/` disallowed |
| [Vuokraturva](https://www.vuokraturva.fi) | Letting agency | |

## Personal listings layer

Since 10 Dec 2026, `scripts/listings.py` collects listings from Lumo, SATO, M2-Kodit, Avara, Juli Living and Flatta for **personal use on your own computer only**. Vuokraovi, Etuovi, Oikotie, Airbnb and TA stay out. Details, and the reason for each, are in [LISTINGS.md](LISTINGS.md). The rest of this file is about the public site.

## Why listings are not scraped on the public site

1. The two biggest portals explicitly refuse this crawler.
2. Their listings are their content, and their terms restrict automated copying.
3. Listings name landlords and agents, and often link to people's homes. Copying them would put personal data on a public map.

The pins cover the same need from the other side. Renters and landlords add what they pay or ask, with no personal details. A flat for rent becomes a rented pin when its owner marks it rented, so the map builds up a history of rented flats and the dates.

If you want listings from a landlord, ask for a data feed or written permission. Some larger landlords offer partner feeds. With permission, add an importer that writes `kind = "listing"` pins through the same validation as `server.py`.
