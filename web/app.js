/* Vuokrakartta: Helsinki rent map.
   Area rents come from web/data/helsinki.geojson (Statistics Finland).
   Pinned rents come from the server's /api/pins (crowdsourced, anonymous). */
"use strict";

const CITY = { name: "Helsinki", file: "data/helsinki.geojson", center: [24.95, 60.19], zoom: 10.6 };
const TYPICAL_M2 = { 1: 30, 2: 48, 3: 72 };           // suggestion: typical flat size per room count
const ROOM_WORDS = { 1: "studios", 2: "2-room flats", 3: "flats with 3+ rooms" };
const TOKENS_KEY = "vuokrakartta.tokens";
// Sequential blue ramp (dataviz reference palette, steps 100..700). Dark mode runs it in reverse,
// so low values recede toward the dark surface.
const RAMP = ["#cce3fd", "#9dc8f7", "#6aabf1", "#338ced", "#2370cd", "#1757ac", "#0e3d7e"];

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const dark = matchMedia("(prefers-color-scheme: dark)");
const narrow = matchMedia("(max-width: 899px)");
const eur0 = new Intl.NumberFormat("en-GB", { style: "currency", currency: "EUR", maximumFractionDigits: 0 });
const eur2 = new Intl.NumberFormat("en-GB", { style: "currency", currency: "EUR", minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pct = new Intl.NumberFormat("en-GB", { style: "percent", maximumFractionDigits: 1, signDisplay: "exceptZero" });
const pctAbs = new Intl.NumberFormat("en-GB", { style: "percent", maximumFractionDigits: 1 });
const fmtMonth = new Intl.DateTimeFormat("en-GB", { month: "short", year: "numeric" });
const fmtDay = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric" });
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const state = {
  mode: "areas", rooms: "2", q: 43, status: "all", search: "",
  data: null, quarters: [], series: {}, cityAvg: {}, breaks: {},
  pins: [], api: true, selArea: null, selPin: null, placing: null,
  listings: [], lsources: {}, lsaved: {}, lrunning: false, lstatus: "active", lsource: "all", selListing: null,
  selSpot: null, spotFrom: null,   // several listings at one map position (one building): their ids
  placeFor: "pin",   // what the map crosshair is placing: "pin" (Pin Your Rent) or "save" (Save a Listing)
};

let map;

/* ---------------- Data helpers ---------------- */

const qLabel = (i) => state.quarters[i].replace("Q", " Q");
const areaOf = (code) => state.data.features.find((f) => f.properties.code === code);
const valueAt = (code, rooms, q) => state.series[code]?.[rooms]?.[q] ?? [null, 0];

function latestQ(code, rooms, from = state.q) {
  for (let i = from; i >= 0; i--) if (valueAt(code, rooms, i)[0] != null) return i;
  return -1;
}

function computeBreaks() {
  for (const r of ["1", "2", "3"]) {
    const vals = [];
    for (const code in state.series) for (const [v] of state.series[code][r]) if (v != null) vals.push(v);
    vals.sort((a, b) => a - b);
    const b = [];
    for (let k = 1; k < 7; k++) {
      let v = Math.round(vals[Math.floor((vals.length * k) / 7)] * 2) / 2;
      if (b.length && v <= b[b.length - 1]) v = b[b.length - 1] + 0.5;
      b.push(v);
    }
    state.breaks[r] = b;
  }
}

const ramp = () => (dark.matches ? [...RAMP].reverse() : RAMP);

function colorFor(v) {
  if (v == null) return null;
  const b = state.breaks[state.rooms];
  let i = 0;
  while (i < b.length && v >= b[i]) i++;
  return ramp()[i];
}

function pointInRing(x, y, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function areaAt(lng, lat) {
  for (const f of state.data.features) {
    const g = f.geometry;
    const polys = g.type === "Polygon" ? [g.coordinates] : g.coordinates;
    for (const p of polys) {
      if (pointInRing(lng, lat, p[0]) && !p.slice(1).some((h) => pointInRing(lng, lat, h))) return f.properties.code;
    }
  }
  return null;
}

function bboxOf(f) {
  let [x0, y0, x1, y1] = [180, 90, -180, -90];
  const walk = (c) => (typeof c[0] === "number"
    ? ([x0, y0, x1, y1] = [Math.min(x0, c[0]), Math.min(y0, c[1]), Math.max(x1, c[0]), Math.max(y1, c[1])])
    : c.forEach(walk));
  walk(f.geometry.coordinates);
  return [[x0, y0], [x1, y1]];
}

function pinStatusGroup(p) { return p.status === "available" ? "available" : p.status === "past" ? "past" : "renting"; }

function pinWhen(p) {
  const d = (s) => (s ? new Date(s + "T00:00:00") : null);
  if (p.status === "available") {
    const from = d(p.start_date);
    return from <= new Date() ? "Available now" : `Available from ${fmtDay.format(from)}`;
  }
  if (p.status === "rented") return `Rented ${fmtDay.format(d(p.rented_on))}`;
  if (p.status === "renting") return `Rented since ${fmtMonth.format(d(p.start_date))}`;
  return `${fmtMonth.format(d(p.start_date))} – ${fmtMonth.format(d(p.end_date))}`;
}

const pinLabel = { available: "For rent", rented: "Rented", renting: "Rented now", past: "Past rental" };
const roomsText = (r) => (r === 3 ? "3+ rooms" : r === 1 ? "1 room" : "2 rooms");

function tokens() { try { return JSON.parse(localStorage.getItem(TOKENS_KEY)) || {}; } catch { return {}; } }
function saveToken(id, t) { const all = tokens(); all[id] = t; localStorage.setItem(TOKENS_KEY, JSON.stringify(all)); }
function dropToken(id) { const all = tokens(); delete all[id]; localStorage.setItem(TOKENS_KEY, JSON.stringify(all)); }

function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toast.t);
  toast.t = setTimeout(() => t.classList.remove("show"), 2600);
}

/* ---------------- Map ---------------- */

const styleUrl = () => `https://tiles.openfreemap.org/styles/${dark.matches ? "dark" : "positron"}`;

function areasGeoJSON() {
  return {
    type: "FeatureCollection",
    features: state.data.features.map((f) => {
      const [v, n] = valueAt(f.properties.code, state.rooms, state.q);
      return { ...f, properties: { ...f.properties, v: v ?? -1, n, c: colorFor(v) || "#000" } };
    }),
  };
}

function pinsGeoJSON() {
  return {
    type: "FeatureCollection",
    features: visiblePins().map((p) => ({
      type: "Feature", id: p.id,
      geometry: { type: "Point", coordinates: [p.lng, p.lat] },
      properties: { id: p.id, g: pinStatusGroup(p), label: eur0.format(p.rent_eur) },
    })),
  };
}

function hatchImage() {
  const s = 8, c = document.createElement("canvas");
  c.width = c.height = s;
  const x = c.getContext("2d");
  x.strokeStyle = dark.matches ? "rgba(235,235,245,0.35)" : "rgba(60,60,67,0.35)";
  x.lineWidth = 1.5;
  x.beginPath();
  x.moveTo(0, s); x.lineTo(s, 0); x.moveTo(-s / 2, s / 2); x.lineTo(s / 2, -s / 2); x.moveTo(s / 2, s + s / 2); x.lineTo(s + s / 2, s / 2);
  x.stroke();
  return x.getImageData(0, 0, s, s);
}

/* ---------------- Listings (personal, local: server.py --listings) ---------------- */

const median = (xs) => { const a = xs.filter((x) => x != null).sort((p, q) => p - q); return a.length ? (a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2) : null; };
const perM2 = (l) => (l.kind === "flat" && l.size_m2 ? l.rent_eur / l.size_m2 : null);
const srcName = (k) => state.lsources[k]?.name || state.lsaved[k]?.name || k;
const srcNames = (l) => (l.sources || [l.source]).map(srcName).join(" · ");
const nFlats = (rows) => rows.reduce((n, l) => n + (l.count || 1), 0);
// One value per flat, so a building with 12 identical flats weighs as 12 in a median.
const perFlat = (rows, f) => rows.flatMap((l) => Array(l.count || 1).fill(f(l)));
const plural = (n, one, many) => `${n.toLocaleString("en-GB")} ${n === 1 ? one : many}`;
const lRooms = (l) => l.kind === "room" ? "Room in a shared flat" : l.rooms ? `${l.rooms} room${l.rooms > 1 ? "s" : ""}` : "Rooms not given";
const lSize = (l) => (!l.size_m2 ? "" : l.kind === "room" ? ` · flat ${l.size_m2} m²` : ` · ${l.size_m2} m²`);
const dayOf = (iso) => (iso ? new Date(iso.length > 10 ? iso : iso + "T00:00:00") : null);

function visibleListings() {
  return state.listings.filter((l) => {
    if (state.lstatus === "active" && l.gone_at) return false;
    if (state.lstatus === "gone" && !l.gone_at) return false;
    if (state.lsource === "saved" ? !l.saved : state.lsource !== "all" && !(l.sources || [l.source]).includes(state.lsource)) return false;
    if (state.search.trim()) { const a = areaOf(l.area); return a && matchesSearch(a); }
    return true;
  });
}
// Listings at the same position (usually one building) become ONE map point. Separate points
// stacked on one spot showed one price label while hover and click picked another listing.
const spotKey = (l) => `${l.lng},${l.lat}`;
function listingSpots() {
  const spots = new Map();
  for (const l of visibleListings()) {
    const k = spotKey(l);
    if (!spots.has(k)) spots.set(k, []);
    spots.get(k).push(l);
  }
  return [...spots.values()].map((ls) => ls.sort((a, b) => a.rent_eur - b.rent_eur));
}
function spotLabel(ls) {
  const n = nFlats(ls), lo = ls[0].rent_eur, hi = ls[ls.length - 1].rent_eur;
  const price = lo === hi ? eur0.format(lo) : `${eur0.format(lo)}–${eur0.format(hi).replace("€", "")}`;
  return n > 1 ? `${price} · ${n}` : price;
}
function listingsGeoJSON() {
  return {
    type: "FeatureCollection",
    features: listingSpots().map((ls, i) => ({
      type: "Feature", id: i,
      geometry: { type: "Point", coordinates: [ls[0].lng, ls[0].lat] },
      properties: {
        id: ls[0].id, ids: "|" + ls.map((l) => l.id).join("|") + "|", n: nFlats(ls),
        g: ls.some((l) => !l.gone_at) ? "available" : "past", label: spotLabel(ls),
      },
    })),
  };
}
const listingSel = () => ["in", "|" + (state.selListing || state.selSpot?.[0] || "none") + "|", ["get", "ids"]];
function addPointLayers(src, data, prefix, visible, sel) {
  const css = getComputedStyle(document.documentElement);
  const v = (n) => css.getPropertyValue(n).trim();
  const ring = dark.matches ? "#1c1c1e" : "#ffffff";
  const vis = visible ? "visible" : "none";
  // Clusters count flats, not map points: a pin can stand for several identical flats.
  map.addSource(src, { type: "geojson", data, cluster: true, clusterMaxZoom: 13, clusterRadius: 44,
    clusterProperties: { flats: ["+", ["coalesce", ["get", "n"], 1]] } });
  map.addLayer({
    id: prefix + "clusters", type: "circle", source: src, filter: ["has", "point_count"], layout: { visibility: vis },
    paint: {
      "circle-color": v("--accent-fill"),
      "circle-radius": ["step", ["get", "flats"], 15, 10, 19, 50, 24],
      "circle-stroke-color": ring, "circle-stroke-width": 2,
    },
  });
  map.addLayer({
    id: prefix + "cluster-count", type: "symbol", source: src, filter: ["has", "point_count"],
    layout: { visibility: vis, "text-field": ["to-string", ["get", "flats"]], "text-font": ["Noto Sans Bold"], "text-size": 13, "text-allow-overlap": true },
    paint: { "text-color": "#ffffff" },
  });
  map.addLayer({
    id: prefix + "pins", type: "circle", source: src, filter: ["!", ["has", "point_count"]], layout: { visibility: vis },
    paint: {
      "circle-radius": ["match", ["get", "g"], "available", 9, 7],
      "circle-color": ["match", ["get", "g"], "available", v("--pin-available"), "renting", v("--pin-renting"), ring],
      "circle-stroke-color": ["match", ["get", "g"], "past", v("--pin-past"), ring],
      "circle-stroke-width": ["match", ["get", "g"], "past", 3, 2.5],
    },
  });
  map.addLayer({
    id: prefix + "pins-selected", type: "circle", source: src, filter: prefix === "l-" ? listingSel() : ["==", ["get", "id"], sel ?? -1], layout: { visibility: vis },
    paint: { "circle-radius": 14, "circle-color": "rgba(0,0,0,0)", "circle-stroke-color": v("--label"), "circle-stroke-width": 2.5 },
  });
  map.addLayer({
    id: prefix + "pin-labels", type: "symbol", source: src, filter: ["!", ["has", "point_count"]], minzoom: 14,
    layout: { visibility: vis, "text-field": ["get", "label"], "text-font": ["Noto Sans Regular"], "text-size": 12, "text-offset": [0, -1.5], "text-anchor": "bottom" },
    paint: { "text-color": v("--label"), "text-halo-color": ring, "text-halo-width": 1.5 },
  });
}
const POINT_LAYERS = ["clusters", "cluster-count", "pins", "pins-selected", "pin-labels"];
function refreshListings() {
  map?.getSource("listings")?.setData(listingsGeoJSON());
  if (map?.getLayer("l-pins-selected")) map.setFilter("l-pins-selected", listingSel());
}

// Light mode: lift the grey base map to near-white with soft green parks, so the rent colours and
// pins carry the colour. Water stays the style's own neutral so it can't be read as a rent level.
// The base map's place names, set the way Apple's maps set them: neighbourhoods in small, tracked,
// upright capitals in the secondary label grey; towns and cities in normal case, near-black, cities
// bold. Every label gets a crisp outline instead of a blurred one, so it reads over the rent colours.
// Contrast: #6e6e73 on white 5.1:1 and #98989d on black 7.3:1 (secondary label colours).
function appleLabels() {
  const d = dark.matches;
  const halo = d ? "#000000" : "#ffffff";
  const set = (id, kind, prop, v) => { try { map[kind](id, prop, v); } catch { /* not in this style */ } };
  for (const l of map.getStyle().layers) {
    if (l.type !== "symbol") continue;
    const id = l.id;
    const district = ["label_other", "place_other", "place_suburb"].includes(id);
    const place = /^(label_(village|town|city|city_capital)|place_(village|town|city|city_large))$/.test(id);
    const water = /water_name/.test(id);
    if (!district && !place && !water) continue;
    set(id, "setPaintProperty", "text-halo-color", halo);
    set(id, "setPaintProperty", "text-halo-width", 1.5);
    set(id, "setPaintProperty", "text-halo-blur", 0);
    if (district) {
      set(id, "setLayoutProperty", "text-font", ["Noto Sans Bold"]);
      set(id, "setLayoutProperty", "text-transform", "uppercase");
      set(id, "setLayoutProperty", "text-letter-spacing", 0.08);
      set(id, "setLayoutProperty", "text-size", ["interpolate", ["linear"], ["zoom"], 10, 10, 13, 11.5, 16, 13]);
      set(id, "setPaintProperty", "text-color", d ? "#98989d" : "#6e6e73");
    } else if (place) {
      const big = /city/.test(id);
      set(id, "setLayoutProperty", "text-font", [big ? "Noto Sans Bold" : "Noto Sans Regular"]);
      set(id, "setLayoutProperty", "text-transform", "none");
      set(id, "setLayoutProperty", "text-letter-spacing", 0);
      set(id, "setPaintProperty", "text-color", d ? "#f2f2f7" : "#1c1c1e");
    } else {
      set(id, "setPaintProperty", "text-color", d ? "#64a8ff" : "#2c6bb5");   // water: blue, as in Apple's maps
    }
  }
}

function brightenBasemap() {
  appleLabels();
  if (dark.matches) return;
  for (const l of map.getStyle().layers) {
    try {
      if (l.type === "background") map.setPaintProperty(l.id, "background-color", "#fafafa");
      else if (l.type === "fill" && /park|wood|grass|forest/.test(l.id)) map.setPaintProperty(l.id, "fill-color", "#e4f1dc");
    } catch { /* a layer this style doesn't paint that way */ }
  }
}

function addLayers() {
  brightenBasemap();
  const css = getComputedStyle(document.documentElement);
  const v = (n) => css.getPropertyValue(n).trim();
  const firstLabel = map.getStyle().layers.find((l) => l.type === "symbol")?.id;
  if (!map.hasImage("hatch")) map.addImage("hatch", hatchImage(), { pixelRatio: 2 });

  map.addSource("areas", { type: "geojson", data: areasGeoJSON(), promoteId: "code" });
  map.addLayer({
    id: "areas-fill", type: "fill", source: "areas",
    filter: [">=", ["get", "v"], 0],
    paint: {
      "fill-color": ["get", "c"],
      "fill-opacity": ["case", ["boolean", ["feature-state", "hover"], false], state.mode === "areas" ? 0.92 : 0.3, state.mode === "areas" ? 0.78 : 0.12],
      "fill-opacity-transition": { duration: 300 },
    },
  }, firstLabel);
  map.addLayer({
    id: "areas-nodata", type: "fill", source: "areas",
    filter: ["<", ["get", "v"], 0],
    paint: { "fill-pattern": "hatch", "fill-opacity": state.mode === "areas" ? 1 : 0 },
  }, firstLabel);
  map.addLayer({
    id: "areas-line", type: "line", source: "areas",
    paint: { "line-color": dark.matches ? "rgba(0,0,0,0.6)" : "rgba(255,255,255,0.85)", "line-width": 1 },
  }, firstLabel);
  map.addLayer({
    id: "areas-selected", type: "line", source: "areas",
    paint: {
      "line-color": v("--label"),
      "line-width": ["case", ["boolean", ["feature-state", "selected"], false], 3, 0],
    },
  });

  addPointLayers("pins", pinsGeoJSON(), "", state.mode === "pins", state.selPin);
  addPointLayers("listings", listingsGeoJSON(), "l-", state.mode === "listings", state.selListing);

  if (state.selArea) map.setFeatureState({ source: "areas", id: state.selArea }, { selected: true });
}

function setMapMode() {
  if (!map?.getLayer("pins")) return;
  for (const id of POINT_LAYERS) {
    map.setLayoutProperty(id, "visibility", state.mode === "pins" ? "visible" : "none");
    map.setLayoutProperty("l-" + id, "visibility", state.mode === "listings" ? "visible" : "none");
  }
  map.setPaintProperty("areas-fill", "fill-opacity",
    ["case", ["boolean", ["feature-state", "hover"], false], state.mode === "areas" ? 0.92 : 0.3, state.mode === "areas" ? 0.78 : 0.12]);
  map.setPaintProperty("areas-nodata", "fill-opacity", state.mode === "areas" ? 1 : 0);
}

function refreshAreas() { map?.getSource("areas")?.setData(areasGeoJSON()); }
function refreshPins() {
  map?.getSource("pins")?.setData(pinsGeoJSON());
  if (map?.getLayer("pins-selected")) map.setFilter("pins-selected", ["==", ["get", "id"], state.selPin ?? -1]);
}

function mapPadding() {
  if (narrow.matches) return { top: 70, left: 30, right: 30, bottom: sheetHeight() + 30 };
  return { top: 80, bottom: 100, right: 60, left: $("#panel").offsetWidth + 60 };
}

let hoverId = null;
function initMap() {
  map = new maplibregl.Map({
    container: "map", style: styleUrl(), center: CITY.center, zoom: CITY.zoom,
    minZoom: 8, maxZoom: 17.5, attributionControl: { compact: true }, dragRotate: false, pitchWithRotate: false,
  });
  map.touchZoomRotate.disableRotation();
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
  map.addControl(new maplibregl.GeolocateControl({ positionOptions: { enableHighAccuracy: false } }), "top-right");
  map.on("style.load", addLayers);
  map.once("load", () => {
    const all = state.data.features.map(bboxOf);
    const b = [[Math.min(...all.map((x) => x[0][0])), Math.min(...all.map((x) => x[0][1]))],
               [Math.max(...all.map((x) => x[1][0])), Math.max(...all.map((x) => x[1][1]))]];
    map.fitBounds(b, { padding: mapPadding(), duration: 0 });
  });

  const tip = $("#map-tip");
  map.on("mousemove", (e) => {
    if (state.placing) return;
    const layers = state.mode === "pins" ? ["pins", "clusters", "areas-fill", "areas-nodata"]
      : state.mode === "listings" ? ["l-pins", "l-clusters", "areas-fill", "areas-nodata"] : ["areas-fill", "areas-nodata"];
    const f = map.queryRenderedFeatures(e.point, { layers: layers.filter((l) => map.getLayer(l)) })[0];
    if (hoverId != null) map.setFeatureState({ source: "areas", id: hoverId }, { hover: false });
    hoverId = null;
    map.getCanvas().style.cursor = f ? "pointer" : "";
    if (!f || matchMedia("(hover: none)").matches) { tip.hidden = true; return; }
    if (f.layer.id === "pins") {
      const p = state.pins.find((x) => x.id === f.properties.id);
      tip.innerHTML = `<b>${eur0.format(p.rent_eur)}</b> a month<br><span class="m">${roomsText(p.rooms)} · ${p.size_m2} m² · ${pinLabel[p.status]}</span>`;
    } else if (f.layer.id === "l-pins") {
      const ls = spotListings(f.properties.ids);
      if (ls.length === 1) {
        const l = ls[0];
        tip.innerHTML = `<b>${eur0.format(l.rent_eur)}</b> a month${l.count > 1 ? ` · ${l.count} flats` : ""}<br><span class="m">${lRooms(l)}${lSize(l)} · ${esc(srcNames(l))}${l.gone_at ? " · taken down" : ""}</span>`;
      } else {
        tip.innerHTML = `<b>${plural(nFlats(ls), "flat", "flats")} here</b> · ${esc(spotLabel(ls).split(" · ")[0])} a month<br>` +
          `<span class="m">${ls.slice(0, 4).map((l) => `${eur0.format(l.rent_eur)}: ${lRooms(l)}${lSize(l)}`).join("<br>")}${ls.length > 4 ? `<br>and ${ls.length - 4} more. Click to see all.` : ""}</span>`;
      }
    } else if (f.layer.id === "clusters") {
      tip.innerHTML = `<b>${plural(f.properties.flats, "pin", "pins")}</b><br><span class="m">Click to zoom in</span>`;
    } else if (f.layer.id === "l-clusters") {
      tip.innerHTML = `<b>${plural(f.properties.flats, "flat", "flats")}</b><br><span class="m">Click to zoom in</span>`;
    } else if (state.mode === "listings") {
      // On the Listings tab an area shows the same asking-rent figures as the sidebar.
      hoverId = f.properties.code;
      map.setFeatureState({ source: "areas", id: hoverId }, { hover: true });
      const here = visibleListings().filter((l) => l.area === hoverId);
      const med = median(perFlat(here, perM2));
      tip.innerHTML = `<b>${esc(f.properties.name)}</b> <span class="m">${f.properties.code}</span><br>` +
        (here.length ? `${plural(nFlats(here), "flat", "flats")} · median ${med != null ? eur2.format(med) + "/m²" : "–"}<br><span class="m">Asking rents, ${state.lstatus === "gone" ? "taken down" : state.lstatus === "all" ? "all listings" : "for rent now"}</span>`
          : `<span class="m">No listings here</span>`);
    } else {
      hoverId = f.properties.code;
      map.setFeatureState({ source: "areas", id: hoverId }, { hover: true });
      const [val, n] = valueAt(hoverId, state.rooms, state.q);
      tip.innerHTML = `<b>${esc(f.properties.name)}</b> <span class="m">${f.properties.code}</span><br>` +
        (val != null ? `${eur2.format(val)}/m² · ${ROOM_WORDS[state.rooms]}<br><span class="m">${n} rentals, ${qLabel(state.q)}</span>`
          : `<span class="m">Too few rentals to publish in ${qLabel(state.q)}</span>`);
    }
    tip.style.left = e.originalEvent.clientX + "px";
    tip.style.top = e.originalEvent.clientY + "px";
    tip.hidden = false;
  });
  map.on("mouseout", () => { tip.hidden = true; });

  map.on("click", (e) => {
    if (state.placing) return;
    if (state.mode === "pins") {
      const c = map.queryRenderedFeatures(e.point, { layers: ["clusters"] })[0];
      if (c) {
        map.getSource("pins").getClusterExpansionZoom(c.properties.cluster_id).then((z) =>
          map.easeTo({ center: c.geometry.coordinates, zoom: z + 0.5, padding: mapPadding() }));
        return;
      }
      const p = map.queryRenderedFeatures(e.point, { layers: ["pins"] })[0];
      if (p) return openPin(p.properties.id);
    }
    if (state.mode === "listings") {
      const c = map.queryRenderedFeatures(e.point, { layers: ["l-clusters"] })[0];
      if (c) {
        map.getSource("listings").getClusterExpansionZoom(c.properties.cluster_id).then((z) =>
          map.easeTo({ center: c.geometry.coordinates, zoom: z + 0.5, padding: mapPadding() }));
        return;
      }
      const l = map.queryRenderedFeatures(e.point, { layers: ["l-pins"] })[0];
      if (l) {
        const ls = spotListings(l.properties.ids);
        return ls.length === 1 ? openListing(ls[0].id) : openSpot(ls.map((x) => x.id));
      }
    }
    const a = map.queryRenderedFeatures(e.point, { layers: ["areas-fill", "areas-nodata"] })[0];
    if (a) openArea(a.properties.code, { fly: false });
  });

  dark.addEventListener("change", () => { map.setStyle(styleUrl(), { diff: false }); renderAll(); });
}

/* ---------------- Rendering ---------------- */

// ---------- Look it up: links out to the sites that list flats (nothing is copied from them) ----------
const EXT_ICON = `<svg class="ext" viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>`;
const PORTALS = [
  { name: "Vuokraovi", url: "https://www.vuokraovi.com/vuokra-asunnot/Helsinki", meta: "Largest rental portal. Etuovi's rentals are here too" },
  { name: "Oikotie Asunnot", url: "https://asunnot.oikotie.fi/vuokra-asunnot/helsinki", meta: "Rental portal" },
  { name: "Tori.fi", url: "https://www.tori.fi/", meta: "Classifieds, often private landlords" },
  { name: "Flatta", url: "https://flatta.fi/fi-FI/city/helsinki", meta: "Furnished flats and rooms, private landlords" },
  { name: "Airbnb", url: "https://www.airbnb.fi/", meta: "Monthly stays. Search Helsinki and pick monthly" },
];
const LANDLORDS = [
  { name: "Lumo", url: "https://lumo.fi", meta: "Private landlord, the largest in Finland" },
  { name: "SATO", url: "https://www.sato.fi", meta: "Private landlord" },
  { name: "Heimstaden", url: "https://heimstaden.com/fi/", meta: "Private landlord" },
  { name: "Avara", url: "https://www.avara.fi/vuokra-asunnot/helsinki", meta: "Private landlord" },
  { name: "Juli Living", url: "https://juliliving.com/vuokra-asunnot/helsinki", meta: "Private landlord, new buildings" },
  { name: "Noli Studios", url: "https://nolistudios.com/fi/kohteet/helsinki/noli-sornainen/", meta: "Furnished studios, stays up to a year. Prices only when booking" },
  { name: "M2-Kodit", url: "https://www.m2kodit.fi", meta: "Non-profit foundation" },
  { name: "Heka", url: "https://www.hekaoy.fi", meta: "City of Helsinki homes, apply through the city" },
  { name: "TA", url: "https://ta.fi", meta: "Rental and right-of-occupancy homes" },
  { name: "Asuntosäätiö", url: "https://www.asuntosaatio.fi", meta: "Rental and right-of-occupancy homes" },
  { name: "Bostadsstiftelsen", url: "https://bostadsstiftelsen.fi", meta: "Swedish-speaking foundation" },
  { name: "Kodisto", url: "https://kodisto.fi", meta: "Rental marketplace" },
  { name: "Hoas", url: "https://hoas.fi", meta: "Student housing" },
];
// Neighbourhood names inside a postal area name, e.g. "Kaivopuisto - Ullanlinna" -> both.
function districtsOf(name) {
  return name.replace(/^Helsinki keskusta/i, "Keskusta").split(/\s+-\s+/)
    .filter((d) => !/postikeskus|sairaala|yritysalue/i.test(d));
}
const oikotieDistrict = (d) => `https://asunnot.oikotie.fi/vuokra-asunnot/helsinki/${encodeURIComponent(d.toLowerCase().replace(/\s+/g, "+"))}`;
const linkRow = ({ name, url, meta }) => `
  <li><a class="row" href="${esc(url)}" target="_blank" rel="noopener noreferrer">
    <div class="main"><div class="title">${esc(name)}</div><div class="meta">${esc(meta)}</div></div>
    ${EXT_ICON}<span class="visually-hidden">(opens in a new tab)</span></a></li>`;
function areaLookup(p) {
  const rows = districtsOf(p.name).map((d) => ({ name: `Oikotie: ${d}`, url: oikotieDistrict(d), meta: "Flats for rent in this neighbourhood" }));
  rows.push({ ...PORTALS[0], meta: `Helsinki search. Add postcode ${p.code} on the page` });
  rows.push({ ...PORTALS[2], meta: `Search for “vuokra ${districtsOf(p.name)[0] || p.name}”` });
  return rows.map(linkRow).join("");
}
function renderSites() {
  $("#site-list").innerHTML = PORTALS.map(linkRow).join("");
  $("#landlord-list").innerHTML = LANDLORDS.map(linkRow).join("");
}

function renderLegend() {
  const b = state.breaks[state.rooms], r = ramp();
  $("#legend-scale").innerHTML = r.map((c, i) =>
    `<div class="step"><div class="bar" style="background:${c}"></div><div class="tick">${i === 0 ? "" : b[i - 1]}</div></div>`).join("");
}

function renderCityCard() {
  const [v, n, yoy] = state.cityAvg[state.rooms][state.q];
  const ch = yoy != null && state.q >= 4 ? yoy / 100 : null;   // official, quality-adjusted index
  $("#city-card").innerHTML = `
    <div class="eyebrow">${CITY.name} average, ${ROOM_WORDS[state.rooms]}, ${qLabel(state.q)}</div>
    <div class="big">${v ? eur2.format(v) : "–"}<small> /m²</small></div>
    <div class="line">≈ ${v ? eur0.format(v * TYPICAL_M2[state.rooms]) : "–"} a month for ${TYPICAL_M2[state.rooms]} m²${ch != null
      ? `</div><div class="line">Rent index ${ch === 0 ? "unchanged" : `<span class="delta ${ch > 0 ? "up" : "down"}">${ch > 0 ? "▲" : "▼"} ${pctAbs.format(Math.abs(ch))}</span>`} in a year, quality-adjusted` : ""}</div>
    <div class="line">${n.toLocaleString("en-GB")} rental contracts in the sample</div>`;
  if (state.latest) renderLatest();
}

async function loadListings() {
  try {
    const r = await fetch("/api/listings", { cache: "no-store" });
    if (!r.ok) return;
    const d = await r.json();
    state.listings = d.listings.filter((l) => l.lat != null && areaOf(l.area));
    state.lsources = d.sources;
    state.lsaved = d.saved_sites || {};
    state.lrunning = d.running;
    $('#mode-seg [data-mode="listings"]').hidden = false;
    renderListings();
    refreshListings();
    if (state.selArea && !$("#view-area").hidden) renderArea();
    if (state.selListing && !$("#view-listing").hidden) renderListing();
    if (state.selSpot && !$("#view-spot").hidden) renderSpot();
  } catch { /* no listings on this server: the tab stays hidden */ }
}

// Newest official figures (table 15fa), refreshed by server.py once a day.
async function loadLatest() {
  try {
    const r = await fetch("data/helsinki_latest.json", { cache: "no-store" });
    if (!r.ok) throw 0;
    state.latest = await r.json();
  } catch { state.latest = null; }
  renderLatest();
}
function renderLatest() {
  const el = $("#latest-card"), L = state.latest;
  if (!L) { el.hidden = true; return; }
  const i = L.quarters.length - 1, q = L.quarters[i].replace("Q", " Q");
  const row = (code) => L.areas[code]?.rooms[state.rooms]?.[i] || {};
  const city = row("091");
  const zones = ["091_1", "091_2", "091_3", "091_4"].map((c) => {
    const z = row(c);
    return `<tr><th scope="row">Zone ${c.slice(-1)}</th><td>${z.rent != null ? eur2.format(z.rent) : "–"}</td><td>${z.new != null ? eur2.format(z.new) : "–"}</td></tr>`;
  }).join("");
  el.hidden = false;
  el.innerHTML = `
    <div class="eyebrow">Newest official figures, ${ROOM_WORDS[state.rooms]}, ${q}</div>
    <div class="big">${city.rent != null ? eur2.format(city.rent) : "–"}<small> /m²</small></div>
    <div class="line">New contracts signed: ${city.new != null ? eur2.format(city.new) + "/m²" : "–"}${city.new_n ? ` (${city.new_n.toLocaleString("en-GB")} contracts)` : ""}</div>
    ${city.yoy != null ? `<div class="line">Rent index ${city.yoy === 0 ? "unchanged" : `<span class="delta ${city.yoy > 0 ? "up" : "down"}">${city.yoy > 0 ? "▲" : "▼"} ${Math.abs(city.yoy).toLocaleString("en-GB")}%</span>`} in a year</div>` : ""}
    <table class="zones"><thead><tr><th scope="col">€/m² a month</th><th scope="col">All</th><th scope="col">New</th></tr></thead><tbody>${zones}</tbody></table>
    <p class="caveat">Since 2026, Statistics Finland publishes Helsinki in 4 zones, not per postal code, and with a new method. The map doesn't show where the zones are, because the list of postal codes in each zone isn't in the data table. These figures don't line up exactly with the map's 2025 figures. Checked daily; last changed ${fmtDay.format(new Date(L.updated))}.</p>`;
}

function matchesSearch(f) {
  const s = state.search.trim().toLowerCase();
  if (!s) return true;
  const p = f.properties;
  return p.code.startsWith(s) || p.name.toLowerCase().includes(s) || p.name_sv.toLowerCase().includes(s);
}

function renderAreaList() {
  const rows = state.data.features.filter(matchesSearch).map((f) => {
    const [v, n] = valueAt(f.properties.code, state.rooms, state.q);
    return { f, v, n };
  }).sort((a, b) => (b.v ?? -1) - (a.v ?? -1) || a.f.properties.code.localeCompare(b.f.properties.code));
  $("#area-list").innerHTML = rows.length ? rows.map(({ f, v, n }) => `
    <li><button class="row" data-code="${f.properties.code}">
      <span class="chip ${v == null ? "swatch hatched" : ""}" style="${v != null ? `background:${colorFor(v)}` : ""}"></span>
      <span class="main"><div class="title">${esc(f.properties.name)}</div><div class="meta">${f.properties.code}${v != null ? ` · ${n} rentals` : ""}</div></span>
      <span class="value">${v != null ? `${eur2.format(v)}<div class="meta">per m²</div>` : `<div class="meta">No data</div>`}</span>
    </button></li>`).join("") : `<li class="empty">No area matches “${esc(state.search)}”.</li>`;
}

function visiblePins() {
  const s = state.search.trim().toLowerCase();
  return state.pins.filter((p) => {
    if (state.status === "available" && p.status !== "available") return false;
    if (state.status === "rented" && p.status === "available") return false;
    if (!s) return true;
    const a = p.area && areaOf(p.area);
    return a && matchesSearch(a);
  });
}

function pinRow(p) {
  const a = p.area && areaOf(p.area);
  const g = pinStatusGroup(p);
  return `<li><button class="row" data-pin="${p.id}">
    <span class="pin-key ${g}" aria-hidden="true"></span>
    <span class="main"><div class="title">${eur0.format(p.rent_eur)} <span class="meta">a month</span></div>
      <div class="meta">${roomsText(p.rooms)} · ${p.size_m2} m² · ${a ? esc(a.properties.name) : "Outside Helsinki"}</div></span>
    <span class="value"><span class="badge ${g === "available" ? "available" : ""}">${pinLabel[p.status]}</span><div class="meta">${pinWhen(p)}</div></span>
  </button></li>`;
}

function renderPinList() {
  const order = { available: 0, rented: 1, renting: 1, past: 2 };
  const pins = visiblePins().sort((a, b) => order[a.status] - order[b.status] ||
    (b.rented_on || b.end_date || b.start_date).localeCompare(a.rented_on || a.end_date || a.start_date));
  const el = $("#pin-list");
  el.innerHTML = pins.map(pinRow).join("");
  $("#demo-note").hidden = !state.pins.some((p) => p.demo);
  if (!pins.length) {
    const msg = !state.api ? "Pinned rents need the Vuokrakartta server. Start it with: python3 server.py"
      : state.pins.length ? "No pins match. Try another filter or search." : "No rents pinned yet. Be the first: tap Pin Your Rent.";
    el.insertAdjacentHTML("beforeend", `<li class="empty">${esc(msg)}</li>`);
  }
}

function lineChart(code) {
  const W = 340, H = 168, L = 34, R = 74, T = 10, B = 24;
  const a = state.series[code][state.rooms].map((x) => x[0]);
  const c = state.cityAvg[state.rooms].map((x) => x[0]);
  const all = [...a, ...c].filter((x) => x != null);
  if (!all.length) return `<p class="empty">No published rents for ${ROOM_WORDS[state.rooms]} in this area.</p>`;
  let lo = Math.floor(Math.min(...all) - 0.5), hi = Math.ceil(Math.max(...all) + 0.5);
  const step = hi - lo > 12 ? 4 : hi - lo > 6 ? 2 : 1;
  lo = Math.floor(lo / step) * step; hi = Math.ceil(hi / step) * step;
  const n = a.length;
  const x = (i) => L + (i / (n - 1)) * (W - L - R);
  const y = (v) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
  const path = (s) => s.reduce((d, v, i) => (v == null ? d + " " : d + (d.endsWith(" ") || !d ? "M" : "L") + x(i).toFixed(1) + "," + y(v).toFixed(1)), "").replace(/\s+/g, " ");
  let grid = "";
  for (let v = lo; v <= hi; v += step) grid += `<line class="grid" x1="${L}" x2="${W - R + 6}" y1="${y(v)}" y2="${y(v)}"/><text class="axis" x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${v}</text>`;
  for (let i = 0; i < n; i += 8) grid += `<text class="axis" x="${x(i)}" y="${H - 6}" text-anchor="middle">${state.quarters[i].slice(0, 4)}</text>`;
  const lastA = a.findLastIndex((v) => v != null), lastC = c.findLastIndex((v) => v != null);
  let ya = lastA >= 0 ? y(a[lastA]) : null, yc = y(c[lastC]);
  if (ya != null && Math.abs(ya - yc) < 13) { if (ya < yc) { ya -= (13 - (yc - ya)) / 2; yc = ya + 13; } else { yc -= (13 - (ya - yc)) / 2; ya = yc + 13; } }
  const name = areaOf(code).properties.name.split(" - ")[0];
  return `<div class="chart">
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Average rent per square metre for ${esc(name)} and ${CITY.name}, ${state.quarters[0]} to ${state.quarters[n - 1]}">
      ${grid}
      <line class="now" x1="${x(state.q)}" x2="${x(state.q)}" y1="${T}" y2="${H - B}"/>
      <path class="l-city" d="${path(c)}"/>
      <path class="l-area" d="${path(a)}"/>
      ${ya != null ? `<text class="end-label" x="${x(lastA) + 6}" y="${ya + 4}">${esc(name.length > 11 ? name.slice(0, 10) + "…" : name)}</text>` : ""}
      <text class="end-label" x="${x(lastC) + 6}" y="${yc + 4}">${CITY.name}</text>
      <g class="hover" hidden><line class="cross" y1="${T}" y2="${H - B}"/><circle class="dot da" r="4.5" fill="var(--accent)"/><circle class="dot dc" r="4.5" fill="var(--pin-past)"/></g>
      <rect x="${L}" y="${T}" width="${W - L - R}" height="${H - T - B}" fill="transparent" class="hit"/>
    </svg><div class="chart-tip" hidden></div></div>`;
}

function bindChart(code) {
  const box = $(".chart"); if (!box) return;
  const svg = $("svg", box), tip = $(".chart-tip", box), g = $(".hover", svg);
  const W = 340, H = 168, L = 34, R = 74, T = 10, B = 24;
  const a = state.series[code][state.rooms].map((v) => v[0]), c = state.cityAvg[state.rooms].map((v) => v[0]);
  const all = [...a, ...c].filter((v) => v != null);
  let lo = Math.floor(Math.min(...all) - 0.5), hi = Math.ceil(Math.max(...all) + 0.5);
  const step = hi - lo > 12 ? 4 : hi - lo > 6 ? 2 : 1;
  lo = Math.floor(lo / step) * step; hi = Math.ceil(hi / step) * step;
  const n = a.length, x = (i) => L + (i / (n - 1)) * (W - L - R), y = (v) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
  const move = (ev) => {
    const r = svg.getBoundingClientRect();
    const px = ((ev.clientX - r.left) / r.width) * W;
    const i = Math.max(0, Math.min(n - 1, Math.round(((px - L) / (W - L - R)) * (n - 1))));
    g.hidden = false;
    $(".cross", g).setAttribute("x1", x(i)); $(".cross", g).setAttribute("x2", x(i));
    const da = $(".da", g), dc = $(".dc", g);
    da.style.display = a[i] == null ? "none" : ""; if (a[i] != null) { da.setAttribute("cx", x(i)); da.setAttribute("cy", y(a[i])); }
    dc.style.display = c[i] == null ? "none" : ""; if (c[i] != null) { dc.setAttribute("cx", x(i)); dc.setAttribute("cy", y(c[i])); }
    tip.innerHTML = `<b>${qLabel(i)}</b><br>This area: ${a[i] != null ? eur2.format(a[i]) : "no data"}<br>${CITY.name}: ${c[i] != null ? eur2.format(c[i]) : "–"}`;
    tip.hidden = false;
    const left = (x(i) / W) * r.width;
    tip.style.left = Math.min(Math.max(0, left - tip.offsetWidth / 2), r.width - tip.offsetWidth) + "px";
    tip.style.top = -tip.offsetHeight - 6 + "px";
  };
  svg.addEventListener("pointermove", move);
  svg.addEventListener("pointerdown", move);
  svg.addEventListener("pointerleave", () => { g.hidden = true; tip.hidden = true; });
}

function renderArea() {
  const code = state.selArea, f = areaOf(code), p = f.properties;
  const [v, n] = valueAt(code, state.rooms, state.q);
  const lq = latestQ(code, state.rooms);
  const [lv] = lq >= 0 ? valueAt(code, state.rooms, lq) : [null];
  const yearAgo = lq >= 4 ? valueAt(code, state.rooms, lq - 4)[0] : null;
  const ch = lv && yearAgo ? lv / yearAgo - 1 : null;
  const city = state.cityAvg[state.rooms][lq >= 0 ? lq : state.q][0];
  const vsCity = lv && city ? lv / city - 1 : null;
  const pins = state.pins.filter((x) => x.area === code);
  const a = state.series[code][state.rooms];
  const shown = lq >= 0 && lq !== state.q ? ` (latest: ${qLabel(lq)})` : "";

  $("#view-area").innerHTML = `
    ${navBar(MODE_NAMES[state.mode])}
    <div class="card-head"><h2>${esc(p.name)}</h2><p>${p.code} · ${esc(p.name_sv)} · ${p.area_km2} km²</p></div>
    <div class="stats">
      <div class="stat"><div class="k">Average rent, ${qLabel(lq >= 0 ? lq : state.q)}</div>
        <div class="v">${lv ? eur2.format(lv) + "/m²" : "No data"}</div><div class="s">${ROOM_WORDS[state.rooms]}${v == null && lv ? shown : ""}</div></div>
      <div class="stat"><div class="k">Typical monthly rent</div>
        <div class="v">${lv ? "≈ " + eur0.format(lv * TYPICAL_M2[state.rooms]) : "–"}</div><div class="s">for ${TYPICAL_M2[state.rooms]} m², an estimate</div></div>
      <div class="stat"><div class="k">Change in a year</div>
        <div class="v">${ch != null ? `<span class="delta ${ch > 0 ? "up" : "down"}">${ch > 0 ? "▲" : "▼"} ${pctAbs.format(Math.abs(ch))}</span>` : "–"}</div><div class="s">${lq >= 4 ? `vs ${qLabel(lq - 4)}, raw average` : ""}</div></div>
      <div class="stat"><div class="k">Compared with ${CITY.name}</div>
        <div class="v">${vsCity != null ? pct.format(vsCity) : "–"}</div><div class="s">${n ? `${n} rentals in the sample` : "too few rentals"}</div></div>
    </div>
    <div class="chart-card">
      <h3>Average rent, €/m² per month</h3>
      ${lineChart(code)}
      <p class="caveat">Not adjusted for flat quality or age, so read changes as a rough guide. Dashed line: the quarter on the map.</p>
      <details class="table"><summary>Show as Table</summary>
        <table><thead><tr><th>Quarter</th><th>This area</th><th>Rentals</th><th>${CITY.name}</th></tr></thead><tbody>
        ${a.map(([av, an], i) => `<tr><td>${qLabel(i)}</td><td>${av != null ? eur2.format(av) : "–"}</td><td>${an || "–"}</td><td>${eur2.format(state.cityAvg[state.rooms][i][0])}</td></tr>`).reverse().join("")}
        </tbody></table></details>
    </div>
    ${areaListings(code)}
    <h2 class="section-label">Find flats for rent here</h2>
    <ul class="list links">${areaLookup(p)}</ul>
    <p class="footnote">Opens the listing site. Vuokrakartta doesn't copy or store their listings.</p>
    <h2 class="section-label">Pinned rents here</h2>
    ${pins.length ? `<ul class="list">${pins.map(pinRow).join("")}</ul>` : `<p class="empty">No rents pinned in ${esc(p.name)} yet.</p>`}
    <div class="actions"><button class="btn block" data-add-here>Pin Your Rent Here</button></div>`;
  bindChart(code);
}

function renderPin() {
  const p = state.pins.find((x) => x.id === state.selPin);
  if (!p) { state.selPin = null; return showView(); }
  const a = p.area && areaOf(p.area);
  const perM2 = p.rent_eur / p.size_m2;
  const lq = a ? latestQ(p.area, String(p.rooms), state.quarters.length - 1) : -1;
  const avg = lq >= 0 ? valueAt(p.area, String(p.rooms), lq)[0] : null;
  const diff = avg ? perM2 / avg - 1 : null;
  const own = tokens()[p.id];
  const g = pinStatusGroup(p);
  const dates = p.kind === "listing"
    ? [["Available from", fmtDay.format(new Date(p.start_date))], ["Rented on", p.rented_on ? fmtDay.format(new Date(p.rented_on)) : "Not yet"]]
    : [["Moved in", fmtMonth.format(new Date(p.start_date))], ["Moved out", p.end_date ? fmtMonth.format(new Date(p.end_date)) : "Still lives here"]];

  $("#view-pin").innerHTML = `
    ${navBar(state.from === "area" ? "Area" : "Pinned Rents")}
    <div class="card-head"><h2>${eur0.format(p.rent_eur)} a month</h2>
      <p>${roomsText(p.rooms)} · ${p.size_m2} m² · ${a ? esc(a.properties.name) : "Outside Helsinki"}</p></div>
    <p><span class="badge ${g === "available" ? "available" : ""}">${pinLabel[p.status]}</span> ${p.demo ? '<span class="badge">Sample pin</span>' : ""}</p>
    <div class="stats">
      <div class="stat"><div class="k">Rent per m²</div><div class="v">${eur2.format(perM2)}</div>
        <div class="s">${diff != null ? `${pct.format(diff)} vs area average, ${qLabel(lq)}` : "no area average to compare"}</div></div>
      ${dates.map(([k, v]) => `<div class="stat"><div class="k">${k}</div><div class="v" style="font-size:var(--text-body)">${v}</div></div>`).join("")}
      <div class="stat"><div class="k">Pinned</div><div class="v" style="font-size:var(--text-body)">${fmtDay.format(new Date(p.created_at))}</div></div>
    </div>
    <div class="actions">
      ${own && p.status === "available" ? `<button class="btn prominent block" data-act="rented">Mark as Rented</button>` : ""}
      ${own ? `<button class="btn block destructive" data-act="delete">Remove My Pin</button>`
            : `<button class="btn block" data-act="report">Report Wrong Pin</button>`}
    </div>`;
}

function listingRow(l) {
  const a = areaOf(l.area), m2 = perM2(l);
  const when = l.gone_at ? `Taken down ${fmtDay.format(dayOf(l.gone_at))}`
    : l.available && dayOf(l.available) > new Date() ? `Available from ${fmtDay.format(dayOf(l.available))}` : "Available now";
  return `<li><button class="row" data-listing="${esc(l.id)}">
    <span class="pin-key ${l.gone_at ? "past" : "available"}" aria-hidden="true"></span>
    <span class="main"><div class="title">${eur0.format(l.rent_eur)}<span class="per"> /month</span></div>
      <div class="meta">${lRooms(l)}${lSize(l)}${m2 ? ` · ${eur2.format(m2)}/m²` : ""}</div>
      <div class="meta">${state.selArea || !a ? "" : esc(a.properties.name) + " · "}${when}</div></span>
    <span class="side"><span class="badge">${esc(srcNames(l))}</span>${l.count > 1 ? `<span class="badge count">${l.count} flats</span>` : ""}</span>
    <svg class="chev" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg>
  </button></li>`;
}

function renderListings() {
  if (!state.listings.length && !Object.keys(state.lsources).length) return;
  const names = Object.values(state.lsources).map((x) => x.name);
  $("#listing-sources").textContent = names.join(", ");
  const finished = Object.values(state.lsources).map((x) => x.last_run?.finished).filter(Boolean).sort().pop();
  $("#listing-updated").textContent = state.lrunning ? "Updating now." : finished ? `Last updated ${fmtDay.format(dayOf(finished))}, ${dayOf(finished).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}.` : "Not updated yet.";
  const sel = $("#lsource");
  if (sel.options.length === 2) {
    for (const [k, x] of Object.entries(state.lsources)) sel.lastElementChild.insertAdjacentHTML("beforebegin", `<option value="${esc(k)}">${esc(x.name)}</option>`);
  }
  const rows = visibleListings();
  const m2s = perFlat(rows, perM2), rents = perFlat(rows, (l) => l.rent_eur);
  const words = { active: "for rent now", gone: "taken down", all: "listed" }[state.lstatus];
  $("#listing-summary").innerHTML = `
    <div class="eyebrow">${plural(nFlats(rows), "flat", "flats")} ${words}${state.lsource === "saved" ? ", saved by you" : state.lsource !== "all" ? ` on ${esc(srcName(state.lsource))}` : ""}</div>
    <div class="big">${median(m2s) != null ? eur2.format(median(m2s)) : "–"}<small> /m² median</small></div>
    <div class="line">Median rent ${median(rents) != null ? eur0.format(median(rents)) : "–"} a month. Asking rents, not signed contracts.</div>`;
  const order = (l) => l.gone_at || l.first_seen;
  const list = rows.sort((a, b) => (state.lstatus === "gone" ? order(b).localeCompare(order(a)) : a.rent_eur - b.rent_eur));
  $("#listing-order").textContent = state.lstatus === "gone" ? "Most recently taken down" : "Cheapest first";
  const shown = list.slice(0, 300);
  $("#listing-list").innerHTML = shown.map(listingRow).join("") +
    (list.length > shown.length ? `<li class="empty">Showing the first 300. Search for an area or pick a source to see the rest.</li>` : "") +
    (!list.length ? `<li class="empty">${state.lsource === "saved" && !state.listings.some((l) => l.saved)
      ? "Nothing saved yet. Find a flat on Oikotie, Vuokraovi or another site, then use Save a Listing You Found."
      : state.lrunning ? "Collecting listings. The first run takes up to half an hour." : "No listings match."}</li>` : "");
}

function renderListing() {
  const l = state.listings.find((x) => x.id === state.selListing);
  if (!l) { state.selListing = null; return showView(); }
  const a = areaOf(l.area), m2 = perM2(l);
  const rk = l.rooms ? String(Math.min(l.rooms, 3)) : null;
  const lq0 = a && rk ? latestQ(l.area, rk, state.quarters.length - 1) : -1;
  const lq = lq0 >= state.quarters.length - 4 ? lq0 : -1;   // only compare with a recent area average
  const avg = lq >= 0 ? valueAt(l.area, rk, lq)[0] : null;
  const diff = avg && m2 ? m2 / avg - 1 : null;
  const hist = l.prices.length > 1 ? `<h2 class="section-label">Price changes</h2><ul class="list">${l.prices.map(([d, r]) =>
    `<li><div class="row"><span class="main"><div class="title">${eur0.format(r)}</div></span><span class="value"><div class="meta">${fmtDay.format(dayOf(d))}</div></span></div></li>`).reverse().join("")}</ul>` : "";
  const units = l.count > 1 ? `
    <h2 class="section-label">${l.count} Flats Like This Here</h2>
    <p class="footnote" style="margin:0 4px 8px">Same building, rent, size and rooms, advertised one by one. Each link opens one flat.</p>
    <ul class="list links">${l.units.slice(0, 8).map(unitRow).join("")}</ul>
    ${l.count > 8 ? `<details class="more"><summary>Show All ${l.count} Flats</summary>
      <ul class="list links">${l.units.slice(8).map((u, i) => unitRow(u, i + 8)).join("")}</ul></details>` : ""}` : "";
  $("#view-listing").innerHTML = `
    ${navBar(state.from === "spot" ? "Flats Here" : state.from === "area" ? "Area" : "Listings")}
    <div class="card-head"><h2>${eur0.format(l.rent_eur)} a month</h2>
      <p>${lRooms(l)}${lSize(l)} · ${a ? esc(a.properties.name) : ""}</p></div>
    <p class="badges"><span class="badge ${l.gone_at ? "" : "available"}">${l.gone_at ? "Taken down" : "For rent"}</span> <span class="badge">${esc(srcNames(l))}</span>${l.count > 1 ? ` <span class="badge count">${l.count} flats</span>` : ""}${l.saved ? ' <span class="badge">Saved by you</span>' : ""}${l.approx ? ' <span class="badge">Position approximate</span>' : ""}</p>
    <div class="stats">
      <div class="stat"><div class="k">Rent per m²</div><div class="v">${m2 ? eur2.format(m2) : "–"}</div>
        <div class="s">${diff != null ? `${pct.format(diff)} vs area average, ${qLabel(lq)}` : l.kind === "room" ? "a room, so not comparable per m²" : "no recent area average to compare"}</div></div>
      <div class="stat"><div class="k">Available</div><div class="v" style="font-size:var(--text-body)">${l.available ? (dayOf(l.available) > new Date() ? fmtDay.format(dayOf(l.available)) : "Now") : "Not given"}</div></div>
      <div class="stat"><div class="k">First seen</div><div class="v" style="font-size:var(--text-body)">${fmtDay.format(dayOf(l.first_seen))}</div></div>
      <div class="stat"><div class="k">Taken down</div><div class="v" style="font-size:var(--text-body)">${l.gone_at ? fmtDay.format(dayOf(l.gone_at)) : "Still listed"}</div>
        ${l.gone_at ? `<div class="s">${l.saved ? "marked by you" : "usually means it was rented"}</div>` : ""}</div>
    </div>
    ${hist}
    <div class="actions">
      <a class="btn prominent block" href="${esc(l.url)}" target="_blank" rel="noopener noreferrer">${l.gone_at ? "Try the Listing" : l.count > 1 ? "Open First Flat" : "Open Listing"} on ${esc(srcName(l.source))}<span class="visually-hidden"> (opens in a new tab)</span></a>
    </div>
    ${units}
    ${l.gone_at ? `<p class="footnote">The ad has been taken down, so the link may no longer work.</p>` : ""}
    ${l.saved ? savedControls(l) : ""}`;
}

const unitRow = (u, i) => `<li><a class="row" href="${esc(u.url)}" target="_blank" rel="noopener noreferrer">
  <span class="main"><div class="title">${u.label ? `Flat ${esc(u.label)}` : `Flat ${i + 1}`}</div><div class="meta">${esc(srcName(u.source))}</div></span>
  ${EXT_ICON}<span class="visually-hidden"> (opens in a new tab)</span></a></li>`;

// Controls for a listing you saved yourself: nothing checks those sites, so you keep it current.
function savedControls(l) {
  return `
    <h2 class="section-label">Keep It Up to Date</h2>
    <form class="group" id="rent-update" novalidate>
      <label class="cell">
        <span class="cell-label">New monthly rent</span>
        <span class="cell-input"><input name="rent_eur" type="number" inputmode="numeric" min="100" max="15000" step="1" required value="${l.rent_eur}"><span class="unit">€</span></span>
      </label>
    </form>
    <div class="actions">
      <button class="btn block" type="submit" form="rent-update">Update Rent</button>
      <button class="btn block" data-sact="${l.gone_at ? "relist" : "gone"}">${l.gone_at ? "Mark as Listed Again" : "Mark as Taken Down"}</button>
      <button class="btn block destructive" data-sact="delete">Remove from Map</button>
    </div>
    <p class="footnote">Check the ad now and then: saved listings aren't checked automatically, so they stay "For rent" until you mark them taken down.</p>`;
}

async function savedAction(act, extra = {}) {
  const id = state.selListing;
  if (act === "delete" && !confirm("Remove this saved listing and its price history? This can't be undone.")) return;
  try {
    await api(`/api/saved/${act}`, { id, ...extra });
    toast({ rent: "Rent updated", gone: "Marked as taken down", relist: "Marked as listed again", delete: "Listing removed" }[act]);
    if (act === "delete") goBack();          // back to where you were, scrolled as you left it
    await loadListings();
    refreshListings();
    if (act !== "delete") showView();
  } catch (x) { toast(x.message); }
}

function spotListings(ids) {
  const want = new Set(String(ids).split("|").filter(Boolean));
  return state.listings.filter((l) => want.has(l.id)).sort((a, b) => a.rent_eur - b.rent_eur);
}

function renderSpot() {
  const ls = spotListings("|" + state.selSpot.join("|") + "|");
  if (!ls.length) { state.selSpot = null; return showView(); }
  const a = areaOf(ls[0].area), med = median(perFlat(ls.filter((l) => !l.gone_at), perM2));
  const fuzzy = ls.some((l) => l.approx || l.source === "flatta");
  $("#view-spot").innerHTML = `
    ${navBar(state.spotFrom === "area" ? "Area" : "Listings")}
    <div class="card-head"><h2>${plural(nFlats(ls), "Flat", "Flats")} Here</h2>
      <p>${a ? esc(a.properties.name) + " · " : ""}${esc([...new Set(ls.flatMap((l) => l.sources || [l.source]))].map(srcName).join(" · "))}</p></div>
    <div class="stats">
      <div class="stat"><div class="k">Rents</div><div class="v">${esc(spotLabel(ls).split(" · ")[0])}</div><div class="s">a month</div></div>
      <div class="stat"><div class="k">Median per m²</div><div class="v">${med != null ? eur2.format(med) : "–"}</div><div class="s">flats for rent now</div></div>
    </div>
    <p class="footnote" style="margin:0 4px 8px">${fuzzy ? "Listings at the same map position. Some positions are approximate, so they may be nearby buildings rather than one." : "Listings at the same map position, usually one building."}</p>
    <ul class="list">${ls.map(listingRow).join("")}</ul>`;
}

function openSpot(ids) {
  step(!!(state.selSpot || state.selListing || state.selPin));
  if (!state.selSpot && !state.selListing) state.spotFrom = state.selArea ? "area" : null;
  state.selListing = null; state.selSpot = ids;
  refreshListings();
  showView();
  const l = state.listings.find((x) => x.id === ids[0]);
  if (l) map.easeTo({ center: [l.lng, l.lat], zoom: Math.max(map.getZoom(), 15), padding: mapPadding(), duration: 500 });
  if (narrow.matches && $("#panel").dataset.detent === "small") setDetent("medium");
}

function areaListings(code) {
  const here = state.listings.filter((l) => l.area === code);
  if (!state.lsources || !Object.keys(state.lsources).length) return "";
  const act = here.filter((l) => !l.gone_at).sort((a, b) => a.rent_eur - b.rent_eur);
  const gone = here.filter((l) => l.gone_at).sort((a, b) => b.gone_at.localeCompare(a.gone_at));
  const med = median(perFlat(act, perM2));
  return `
    <h2 class="section-label">Listed for rent here now${act.length ? ` (${nFlats(act)})` : ""}</h2>
    ${act.length ? `<p class="footnote" style="margin:0 4px 8px">Median asking rent ${med != null ? eur2.format(med) + "/m²" : "–"}.</p><ul class="list">${act.slice(0, 20).map(listingRow).join("")}</ul>`
      : `<p class="empty">No listings from the collected sites right now.</p>`}
    <h2 class="section-label">Past listings here${gone.length ? ` (${nFlats(gone)})` : ""}</h2>
    ${gone.length ? `<ul class="list">${gone.slice(0, 20).map(listingRow).join("")}</ul>`
      : `<p class="empty">None yet. Past listings build up as ads are taken down.</p>`}`;
}

/* ---------------- Navigation ----------------
   Opening an area, pin or listing is a step in the browser history, so the browser's back
   button, a phone's back gesture, Escape and the in-panel back button all go back one step.
   Each list remembers how far it was scrolled and returns there. */

const MODE_NAMES = { areas: "Areas", listings: "Listings", pins: "Pinned Rents" };
const nav = { depth: 0, skip: false, scroll: {} };
const navBar = (label) => `<div class="navbar"><button class="btn plain back" data-back>
  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 5-7 7 7 7"/></svg>${esc(label)}</button></div>`;
function viewKey() {
  return state.selListing ? "listing" : state.selPin ? "pin" : state.selSpot ? "spot:" + state.selSpot[0]
    : state.selArea ? "area:" + state.selArea : state.mode;
}
function remember() { nav.scroll[viewKey()] = $("#panel-body").scrollTop; }
// A step deeper (list -> area -> listing), or a swap at the same depth (another listing).
function step(replace) {
  if (replace && nav.depth > 0) history.replaceState({ vk: nav.depth }, "");
  else { remember(); nav.depth++; history.pushState({ vk: nav.depth }, ""); }
}
function goBack() {
  if (nav.depth > 0) history.back();   // popstate does the work
  else back();
}
addEventListener("popstate", () => {
  if (nav.skip) { nav.skip = false; return; }
  if (nav.depth > 0) { nav.depth--; back(); }
});
// Leaving every open detail at once (switching tabs): drop their history steps quietly.
function unwind() {
  if (nav.depth > 0) { nav.skip = true; history.go(-nav.depth); nav.depth = 0; }
}

function showView(restore = false) {
  const v = state.selListing ? "listing" : state.selPin ? "pin" : state.selSpot ? "spot" : state.selArea ? "area" : state.mode;
  $("#view-areas").hidden = v !== "areas";
  $("#view-pins").hidden = v !== "pins";
  $("#view-area").hidden = v !== "area";
  $("#view-pin").hidden = v !== "pin";
  $("#view-listings").hidden = v !== "listings";
  $("#view-listing").hidden = v !== "listing";
  $("#view-spot").hidden = v !== "spot";
  $("#panel").classList.toggle("detail", ["area", "pin", "listing", "spot"].includes(v));
  if (v === "spot") renderSpot();
  if (v === "area") renderArea();
  if (v === "pin") renderPin();
  if (v === "listing") renderListing();
  $("#timebar").hidden = state.mode !== "areas" || !!state.selPin || !!state.selListing;
  const top = restore ? nav.scroll[viewKey()] || 0 : 0;
  $("#panel-body").scrollTop = top;
  requestAnimationFrame(() => { $("#panel-body").scrollTop = top; });   // after layout settles
}

function renderAll() {
  renderLegend();
  renderCityCard();
  renderAreaList();
  renderPinList();
  renderListings();
  $("#quarter-label").textContent = qLabel(state.q);
  $("#quarter").setAttribute("aria-valuetext", qLabel(state.q));
  if (state.selArea && !$("#view-area").hidden) renderArea();
}

/* ---------------- Selection ---------------- */

function selectArea(code) {
  if (state.selArea && map.getSource("areas")) map.setFeatureState({ source: "areas", id: state.selArea }, { selected: false });
  state.selArea = code;
  if (code && map.getSource("areas")) map.setFeatureState({ source: "areas", id: code }, { selected: true });
}

function openArea(code, { fly = true } = {}) {
  step(!!(state.selArea || state.selPin || state.selListing || state.selSpot));
  state.selPin = null; state.selListing = null; state.selSpot = null; state.from = null;
  refreshPins(); refreshListings();
  selectArea(code);
  showView();
  if (fly) map.fitBounds(bboxOf(areaOf(code)), { padding: mapPadding(), maxZoom: 13.5, duration: matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 700 });
  if (narrow.matches && $("#panel").dataset.detent === "small") setDetent("medium");
}

function openPin(id) {
  step(!!state.selPin || !!state.selListing);
  if (!state.selPin) state.from = state.selArea ? "area" : null;
  state.selPin = id;
  refreshPins();
  showView();
  const p = state.pins.find((x) => x.id === id);
  if (p) map.easeTo({ center: [p.lng, p.lat], zoom: Math.max(map.getZoom(), 14), padding: mapPadding(), duration: 500 });
  if (narrow.matches && $("#panel").dataset.detent === "small") setDetent("medium");
}

function openListing(id) {
  step(!!state.selListing || !!state.selPin);
  if (!state.selListing) state.from = state.selSpot ? "spot" : state.selArea ? "area" : null;
  state.selListing = id;
  refreshListings();
  showView();
  const l = state.listings.find((x) => x.id === id);
  if (l) map.easeTo({ center: [l.lng, l.lat], zoom: Math.max(map.getZoom(), 14), padding: mapPadding(), duration: 500 });
  if (narrow.matches && $("#panel").dataset.detent === "small") setDetent("medium");
}

function back() {
  if (state.selListing) { state.selListing = null; refreshListings(); }
  else if (state.selPin) { state.selPin = null; refreshPins(); }
  else if (state.selSpot) { state.selSpot = null; refreshListings(); }
  else selectArea(null);
  state.from = null;
  showView(true);
}

function setMode(mode) {
  if (!state.selArea && !state.selPin && !state.selListing && !state.selSpot) remember();
  unwind();
  state.mode = mode; state.selPin = null; state.selListing = null; state.selSpot = null; selectArea(null);
  $$("#mode-seg button").forEach((b) => b.setAttribute("aria-selected", b.dataset.mode === mode));
  refreshPins(); refreshListings();
  setMapMode();
  showView(true);
}

/* ---------------- Bottom sheet (narrow) ---------------- */

function sheetHeight() { const r = $("#panel").getBoundingClientRect(); return Math.max(0, innerHeight - r.top); }
function syncSheet() { document.documentElement.style.setProperty("--sheet-h-px", sheetHeight() + "px"); }
function setDetent(d) { $("#panel").dataset.detent = d; setTimeout(syncSheet, 380); syncSheet(); }

function initSheet() {
  const panel = $("#panel"), grab = $("#grabber");
  const order = ["small", "medium", "large"];
  let startY = 0, startTop = 0, moved = false;
  grab.addEventListener("pointerdown", (e) => {
    if (!narrow.matches) return;
    startY = e.clientY; startTop = panel.getBoundingClientRect().top; moved = false;
    grab.setPointerCapture(e.pointerId); panel.classList.add("dragging");
  });
  grab.addEventListener("pointermove", (e) => {
    if (!panel.classList.contains("dragging")) return;
    const dy = e.clientY - startY;
    if (Math.abs(dy) > 4) moved = true;
    const top = Math.max(56, startTop + dy);
    panel.style.transform = `translateY(${top - (innerHeight - panel.offsetHeight)}px)`;
    syncSheet();
  });
  grab.addEventListener("pointerup", (e) => {
    if (!panel.classList.contains("dragging")) return;
    panel.classList.remove("dragging");
    panel.style.transform = "";
    if (!moved) { setDetent(order[(order.indexOf(panel.dataset.detent) + 1) % 3]); return; }
    const visible = innerHeight - e.clientY;
    const targets = { small: 168, medium: innerHeight * 0.5, large: innerHeight - 56 };
    const d = Object.entries(targets).sort((a, b) => Math.abs(a[1] - visible) - Math.abs(b[1] - visible))[0][0];
    setDetent(d);
  });
  grab.addEventListener("keydown", (e) => {
    if (e.key === "ArrowUp") setDetent(order[Math.min(2, order.indexOf(panel.dataset.detent) + 1)]);
    if (e.key === "ArrowDown") setDetent(order[Math.max(0, order.indexOf(panel.dataset.detent) - 1)]);
  });
  addEventListener("resize", syncSheet);
  syncSheet();
}

/* ---------------- Adding a pin ---------------- */

function startPlacing(center, purpose = "pin") {
  if (!state.api) { toast("Pinning needs the server: run python3 server.py"); return; }
  state.placeFor = purpose;
  $("#place-text").innerHTML = purpose === "save"
    ? "<strong>Move the map</strong> so the pin sits on the flat's street, as shown in the ad."
    : "<strong>Move the map</strong> so the pin sits on your street. We round it to about 100 m.";
  $("#place-bar").setAttribute("aria-label", purpose === "save" ? "Place the listing" : "Place your pin");
  state.placing = true;
  document.body.classList.add("placing");
  $("#crosshair").hidden = false; $("#place-bar").hidden = false;
  $("#map-tip").hidden = true;
  const opts = { padding: { top: 0, bottom: 0, left: 0, right: 0 }, duration: 600 };
  if (center) map.easeTo({ ...opts, center, zoom: Math.max(map.getZoom(), 14.5) });
  else map.easeTo({ ...opts, zoom: Math.max(map.getZoom(), 14) });
  $("#place-next").focus();
}

function stopPlacing() {
  state.placing = null;
  document.body.classList.remove("placing");
  $("#crosshair").hidden = true; $("#place-bar").hidden = true;
}

const form = () => $("#add-form");
const formKind = () => $("#kind-seg [aria-checked=true]").dataset.kind;
const formRooms = () => Number($("#f-rooms [aria-checked=true]").dataset.v);

function updateHint() {
  const f = form(), size = Number(f.size_m2.value), rent = Number(f.rent_eur.value);
  const hint = $("#per-m2-hint");
  if (!(size > 0 && rent > 0)) { hint.innerHTML = "&nbsp;"; return; }
  const per = rent / size;
  const code = state.placing && state.placing.area;
  const lq = code ? latestQ(code, String(formRooms()), state.quarters.length - 1) : -1;
  const avg = lq >= 0 ? valueAt(code, String(formRooms()), lq)[0] : null;
  hint.textContent = `${eur2.format(per)}/m²` + (avg ? `, ${pct.format(per / avg - 1)} vs the ${qLabel(lq)} average in ${areaOf(code).properties.name}` : "");
}

function openForm() {
  const c = map.getCenter();
  state.placing = { lng: c.lng, lat: c.lat, area: areaAt(c.lng, c.lat) };
  document.body.classList.remove("placing");
  $("#crosshair").hidden = true; $("#place-bar").hidden = true;
  const f = form(); f.reset();
  $("#add-error").textContent = "";
  $("#still-here").checked = true; $("#moved-out-cell").hidden = true;
  const today = new Date().toISOString().slice(0, 10);
  f.start_date.max = today; f.end_date.max = today;
  updateHint();
  $("#add-dialog").showModal();
}

function closeForm() { $("#add-dialog").close(); stopPlacing(); }

/* ---------------- Saving a listing you found ---------------- */

const saveForm = () => $("#save-form");
const saveKind = () => $("#save-kind [aria-checked=true]").dataset.kind;
const saveRooms = () => Number($("#s-rooms [aria-checked=true]").dataset.v);

function siteFromUrl(u) {
  let host = "";
  try { host = new URL(u).hostname.toLowerCase(); } catch { return null; }
  for (const x of Object.values(state.lsaved)) {   // same matching as site_of() in scripts/listings.py
    const dom = x.domain;
    if (dom && (host === dom || host.endsWith("." + dom) || (dom.endsWith(".") && (host.startsWith(dom) || host.includes("." + dom))))) return x.name;
  }
  return host ? "Other site" : null;
}

function updateSaveHint() {
  const f = saveForm(), size = Number(f.size_m2.value), rent = Number(f.rent_eur.value);
  const site = f.url.value.trim() ? siteFromUrl(f.url.value.trim()) : null;
  $("#save-site").textContent = site ? `Listing on ${site}` : f.url.value.trim() ? "Paste the full link, starting with https://" : "\u00a0";
  const hint = $("#save-hint");
  if (!(size > 0 && rent > 0) || saveKind() === "room") { hint.innerHTML = "&nbsp;"; return; }
  const per = rent / size, code = state.placing && state.placing.area, rk = String(Math.min(saveRooms(), 3));
  const lq = code ? latestQ(code, rk, state.quarters.length - 1) : -1;
  const avg = lq >= state.quarters.length - 4 ? valueAt(code, rk, lq)[0] : null;
  hint.textContent = `${eur2.format(per)}/m²` + (avg ? `, ${pct.format(per / avg - 1)} vs the ${qLabel(lq)} average in ${areaOf(code).properties.name}` : "");
}

function openSaveForm() {
  const c = map.getCenter();
  state.placing = { lng: c.lng, lat: c.lat, area: areaAt(c.lng, c.lat) };
  document.body.classList.remove("placing");
  $("#crosshair").hidden = true; $("#place-bar").hidden = true;
  if (!state.placing.area) {
    stopPlacing();
    toast("That spot is outside Helsinki. Move the map onto the flat's street.");
    return startPlacing(undefined, "save");
  }
  saveForm().reset();
  $("#save-error").textContent = "";
  $("#save-rooms-cell").hidden = false;
  updateSaveHint();
  $("#save-dialog").showModal();
}

function closeSaveForm() { $("#save-dialog").close(); stopPlacing(); }

async function submitSaveForm(e) {
  e.preventDefault();
  const f = saveForm(), err = $("#save-error"), kind = saveKind();
  const body = {
    url: f.url.value.trim(), rent_eur: f.rent_eur.value, size_m2: f.size_m2.value, kind,
    rooms: kind === "flat" ? saveRooms() : null, available: f.available.value || null,
    lat: state.placing.lat, lng: state.placing.lng,
  };
  if (!/^https?:\/\/\S+\.\S+/.test(body.url)) return (err.textContent = "Paste the full link to the listing, starting with https://");
  if (!Number(body.rent_eur)) return (err.textContent = "Add the monthly rent in euros.");
  $("#save-submit").disabled = true;
  try {
    const { id, updated } = await api("/api/saved", body);
    closeSaveForm();
    await loadListings();
    openListing(id);
    toast(updated ? "Listing updated" : "Listing saved");
  } catch (x) {
    err.textContent = x.message;
  } finally {
    $("#save-submit").disabled = false;
  }
}

async function api(path, body) {
  const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `Request failed (${r.status})`);
  return j;
}

async function submitForm(e) {
  e.preventDefault();
  const f = form(), kind = formKind(), err = $("#add-error");
  const body = {
    kind, lat: state.placing.lat, lng: state.placing.lng, rooms: formRooms(),
    size_m2: Number(f.size_m2.value), rent_eur: Number(f.rent_eur.value),
    start_date: kind === "tenant" ? f.start_date.value : (f.available_date.value || new Date().toISOString().slice(0, 10)),
  };
  if (kind === "tenant" && !$("#still-here").checked) body.end_date = f.end_date.value;
  if (!body.size_m2) return (err.textContent = "Add the flat's size in square metres.");
  if (!body.rent_eur) return (err.textContent = "Add the monthly rent in euros.");
  if (!body.start_date) return (err.textContent = "Add the date you moved in.");
  if (kind === "tenant" && !$("#still-here").checked && !body.end_date) return (err.textContent = "Add the date you moved out, or turn on I still live here.");
  $("#add-submit").disabled = true;
  try {
    const { pin, edit_token } = await api("/api/pins", body);
    saveToken(pin.id, edit_token);
    pin.area = areaAt(pin.lng, pin.lat);
    state.pins.push(pin);
    closeForm();
    setMode("pins");
    renderPinList(); refreshPins();
    openPin(pin.id);
    toast("Pin added. Thank you!");
  } catch (x) {
    err.textContent = x.message;
  } finally {
    $("#add-submit").disabled = false;
  }
}

async function pinAction(act) {
  const id = state.selPin, token = tokens()[id];
  try {
    if (act === "rented") {
      const { pin } = await api(`/api/pins/${id}/rented`, { edit_token: token, rented_on: new Date().toISOString().slice(0, 10) });
      Object.assign(state.pins.find((p) => p.id === id), pin);
      toast("Marked as rented");
    } else if (act === "delete") {
      if (!confirm("Remove your pin? This can't be undone.")) return;
      await api(`/api/pins/${id}/delete`, { edit_token: token });
      state.pins = state.pins.filter((p) => p.id !== id); dropToken(id);
      toast("Pin removed"); renderPinList(); refreshPins();
      return goBack();
    } else if (act === "report") {
      if (!confirm("Report this pin as wrong or spam? Pins with three reports are hidden.")) return;
      await api(`/api/pins/${id}/report`, {});
      toast("Thanks, the pin was reported");
    }
  } catch (x) { toast(x.message); }
  renderPinList(); refreshPins(); showView();
}

/* ---------------- Events ---------------- */

function radio(groupSel, attr, onChange) {
  $(groupSel).addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    $$(`${groupSel} button`).forEach((x) => x.setAttribute(attr, x === b));
    onChange(b);
  });
}

function bind() {
  $("#mode-seg").addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) setMode(b.dataset.mode); });
  radio("#rooms-seg", "aria-checked", (b) => { state.rooms = b.dataset.rooms; refreshAreas(); renderAll(); });
  radio("#status-seg", "aria-checked", (b) => { state.status = b.dataset.status; renderPinList(); refreshPins(); });
  radio("#lstatus-seg", "aria-checked", (b) => { state.lstatus = b.dataset.lstatus; renderListings(); refreshListings(); });
  $("#lsource").addEventListener("change", (e) => { state.lsource = e.target.value; renderListings(); refreshListings(); });
  radio("#kind-seg", "aria-checked", (b) => {
    const listing = b.dataset.kind === "listing";
    $("#tenant-dates").hidden = listing; $("#listing-dates").hidden = !listing;
  });
  radio("#f-rooms", "aria-checked", updateHint);
  $("#still-here").addEventListener("change", (e) => { $("#moved-out-cell").hidden = e.target.checked; });
  form().addEventListener("input", updateHint);
  form().addEventListener("submit", submitForm);
  $("#add-cancel").addEventListener("click", closeForm);
  $("#add-dialog").addEventListener("close", stopPlacing);

  $("#search").addEventListener("input", (e) => {
    state.search = e.target.value;
    renderAreaList(); renderPinList(); refreshPins(); renderListings(); refreshListings();
    if (state.selArea || state.selPin || state.selListing || state.selSpot) { unwind(); state.selPin = null; state.selListing = null; state.selSpot = null; selectArea(null); showView(); }
  });
  $("#search").addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    const first = state.mode === "areas" ? $("#area-list [data-code]")
      : state.mode === "listings" ? $("#listing-list [data-listing]") : $("#pin-list [data-pin]");
    first?.click();
  });

  $("#panel-body").addEventListener("click", (e) => {
    const t = e.target.closest("[data-code],[data-pin],[data-listing],[data-back],[data-act],[data-sact],[data-add-here]");
    if (!t) return;
    if (t.dataset.listing) openListing(t.dataset.listing);
    else if (t.dataset.code) openArea(t.dataset.code);
    else if (t.dataset.pin) openPin(Number(t.dataset.pin));
    else if (t.hasAttribute("data-back")) goBack();
    else if (t.dataset.act) pinAction(t.dataset.act);
    else if (t.dataset.sact) savedAction(t.dataset.sact);
    else if (t.hasAttribute("data-add-here")) {
      const b = bboxOf(areaOf(state.selArea));
      startPlacing([(b[0][0] + b[1][0]) / 2, (b[0][1] + b[1][1]) / 2]);
    }
  });

  const slider = $("#quarter");
  slider.addEventListener("input", () => { state.q = Number(slider.value); refreshAreas(); renderAll(); });
  let timer = null;
  const stop = () => { clearInterval(timer); timer = null; $("#timebar").classList.remove("playing"); $("#play-btn").setAttribute("aria-label", "Play rents over time"); };
  $("#play-btn").addEventListener("click", () => {
    if (timer) return stop();
    if (state.q >= state.quarters.length - 1) state.q = 0;
    $("#timebar").classList.add("playing");
    $("#play-btn").setAttribute("aria-label", "Pause");
    timer = setInterval(() => {
      slider.value = state.q; refreshAreas(); renderAll();
      if (++state.q > state.quarters.length - 1) { state.q = state.quarters.length - 1; stop(); }
    }, 450);
  });

  $("#add-btn").addEventListener("click", () => startPlacing());
  $("#place-cancel").addEventListener("click", stopPlacing);
  $("#place-next").addEventListener("click", () => (state.placeFor === "save" ? openSaveForm() : openForm()));
  $("#save-listing-btn").addEventListener("click", () => startPlacing(undefined, "save"));
  radio("#save-kind", "aria-checked", (b) => { $("#save-rooms-cell").hidden = b.dataset.kind === "room"; updateSaveHint(); });
  radio("#s-rooms", "aria-checked", updateSaveHint);
  saveForm().addEventListener("input", updateSaveHint);
  saveForm().addEventListener("submit", submitSaveForm);
  $("#save-cancel").addEventListener("click", closeSaveForm);
  $("#save-dialog").addEventListener("close", stopPlacing);
  $("#panel-body").addEventListener("submit", (e) => {
    if (e.target.id !== "rent-update") return;
    e.preventDefault();
    const v = Number(e.target.rent_eur.value);
    if (!v) return toast("Add the new monthly rent in euros.");
    savedAction("rent", { rent_eur: v });
  });
  $("#about-btn").addEventListener("click", () => $("#about-dialog").showModal());
  addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !state.placing && !document.querySelector("dialog[open]") && nav.depth > 0
        && !e.target.closest?.("input, select, textarea")) goBack();
  });
  addEventListener("keydown", (e) => { if (e.key === "Escape" && state.placing && !$("#add-dialog").open && !$("#save-dialog").open) stopPlacing(); });
}

/* ---------------- Start ---------------- */

async function main() {
  const data = await fetch(CITY.file).then((r) => r.json());
  state.data = data;
  state.quarters = data.meta.quarters;
  state.series = data.meta.series;
  state.cityAvg = data.meta.city;
  state.q = state.quarters.length - 1;
  $("#quarter").max = state.q; $("#quarter").value = state.q;
  computeBreaks();
  $$("#rooms-seg button").forEach((b) => b.setAttribute("aria-checked", b.dataset.rooms === state.rooms));

  try {
    const r = await fetch("/api/pins");
    if (!r.ok) throw 0;
    state.pins = (await r.json()).pins;
    for (const p of state.pins) p.area = areaAt(p.lng, p.lat);
  } catch {
    state.api = false;
  }

  bind();
  initSheet();
  initMap();
  renderAll();
  renderSites();
  loadLatest();
  setInterval(loadLatest, 6 * 3600 * 1000);
  await loadListings();
  setInterval(loadListings, 5 * 60 * 1000);
  showView();
}

main().catch((e) => { console.error(e); toast("Could not load the rent data"); });
