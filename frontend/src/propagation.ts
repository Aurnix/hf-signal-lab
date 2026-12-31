import { estSolarElevDeg, MINUTE, type Coordinates } from "./grayline.ts";
import { effectiveState, packetLabel } from "./feeds.ts";
import type { HfRxMeta, SpaceWeatherPayload } from "./types";
import type { Site } from "./notebook";

const DEG = Math.PI / 180;
const RAD = 180 / Math.PI;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

interface DxPreset {
  id: string;
  label: string;
  short: string;
  lat: number;
  lon: number;
}

export const DX_PRESETS: DxPreset[] = [
  { id: "nmf", label: "NMF Boston", short: "NMF", lat: 42.36, lon: -71.06 },
  { id: "nmc", label: "NMC Pt. Reyes", short: "NMC", lat: 38.07, lon: -122.95 },
  { id: "dwd", label: "DWD Hamburg", short: "DWD", lat: 53.55, lon: 9.99 },
  { id: "axm", label: "AXM Canberra", short: "AXM", lat: -35.28, lon: 149.13 },
  { id: "jmh", label: "JMH Tokyo", short: "JMH", lat: 35.68, lon: 139.65 },
  { id: "wwv", label: "WWV Ft. Collins", short: "WWV", lat: 40.68, lon: -105.04 },
];

export function latLonToMaidenhead(lat: number, lon: number): string {
  const adjLon = clamp(lon, -180, 179.9999) + 180;
  const adjLat = clamp(lat, -90, 89.9999) + 90;
  const fLon = Math.floor(adjLon / 20);
  const fLat = Math.floor(adjLat / 10);
  const sLon = Math.floor((adjLon % 20) / 2);
  const sLat = Math.floor(adjLat % 10);
  const subLon = Math.floor(((adjLon % 2) / 2) * 24);
  const subLat = Math.floor((adjLat % 1) * 24);
  return (
    String.fromCharCode(65 + fLon) +
    String.fromCharCode(65 + fLat) +
    String(sLon) +
    String(sLat) +
    String.fromCharCode(97 + subLon) +
    String.fromCharCode(97 + subLat)
  );
}

export function maidenheadToLatLon(raw: string): { lat: number; lon: number; grid: string } | null {
  const s = raw.trim();
  const m = /^([A-Ra-r]{2})(\d{2})([A-Xa-x]{2})?$/.exec(s);
  if (!m) return null;
  const fLon = m[1][0].toUpperCase().charCodeAt(0) - 65;
  const fLat = m[1][1].toUpperCase().charCodeAt(0) - 65;
  const sqLon = parseInt(m[2][0], 10);
  const sqLat = parseInt(m[2][1], 10);
  let lon = fLon * 20 - 180 + sqLon * 2;
  let lat = fLat * 10 - 90 + sqLat * 1;
  let norm = m[1].toUpperCase() + m[2];
  if (m[3]) {
    const subLon = m[3][0].toLowerCase().charCodeAt(0) - 97;
    const subLat = m[3][1].toLowerCase().charCodeAt(0) - 97;
    lon += subLon * (2 / 24) + 1 / 24;
    lat += subLat * (1 / 24) + 1 / 48;
    norm += m[3].toLowerCase();
  } else {
    lon += 1.0;
    lat += 0.5;
  }
  return { lat, lon, grid: norm };
}

function latLonToVec(lat: number, lon: number): [number, number, number] {
  const phi = lat * DEG;
  const lam = lon * DEG;
  return [Math.cos(phi) * Math.cos(lam), Math.cos(phi) * Math.sin(lam), Math.sin(phi)];
}

function vecToLatLon(v: [number, number, number]): [number, number] {
  const [x, y, z] = v;
  const lat = Math.asin(clamp(z, -1, 1)) * RAD;
  const lon = Math.atan2(y, x) * RAD;
  return [lon, lat];
}


export function dxSite(presetId: string, grid: string): Site | null {
  if (grid.trim()) {
    const point = maidenheadToLatLon(grid);
    return point && { ...point, name: point.grid };
  }
  const p = DX_PRESETS.find(entry => entry.id === presetId) ?? DX_PRESETS[0];
  return { lat: p.lat, lon: p.lon, name: p.label, grid: latLonToMaidenhead(p.lat, p.lon) };
}

// The map and the planner sample the same great circle. Coordinates on the
// antimeridian are converted back from unit vectors after interpolation.
export function routeFor(from: Coordinates, to: Coordinates, long = false) {
  const a = latLonToVec(from.lat, from.lon);
  const b = latLonToVec(to.lat, to.lon);
  const dot = clamp(a[0] * b[0] + a[1] * b[1] + a[2] * b[2], -1, 1);
  const separation = Math.acos(dot);
  const angle = long ? Math.PI * 2 - separation : separation;
  const sign = long ? -1 : 1;
  const tangent = b.map((n, i) => n - dot * a[i]);
  const length = Math.hypot(...tangent);
  const point = (fraction: number) => {
    if (length < 1e-7) return { lat: from.lat, lon: from.lon };
    const cos = Math.cos(fraction * angle);
    const s = sign * Math.sin(fraction * angle) / length;
    const [lon, lat] = vecToLatLon([
      cos * a[0] + s * tangent[0], cos * a[1] + s * tangent[1], cos * a[2] + s * tangent[2],
    ]);
    return { lat, lon };
  };
  const delta = (to.lon - from.lon) * DEG;
  const phi = from.lat * DEG;
  const psi = to.lat * DEG;
  const y = Math.sin(delta) * Math.cos(psi);
  const x = Math.cos(phi) * Math.sin(psi) - Math.sin(phi) * Math.cos(psi) * Math.cos(delta);
  const spDeg = (Math.atan2(y, x) * RAD + 360) % 360;
  const distKm = 6371 * angle;
  const hops = Math.max(1, Math.ceil(distKm / 3500));
  const issue = separation * 6371 < 60 ? "Choose a destination at least 60 km away. Local ground wave is outside this model."
    : length < 1e-7 ? "These stations are antipodal. Pick a nearby grid for an unambiguous path." : null;
  const centers = Array.from({length: hops}, (_, i) => point((i + 0.5) / hops));
  return { from, to, long, issue, distKm, hops, centers, point,
    bearing: (spDeg + (long ? 180 : 0)) % 360,
    hopLabel: distKm < 60 ? "Local" : distKm < 550 ? "1 NVIS" : hops + " F2" };
}

export type Route = ReturnType<typeof routeFor>;

// Same representative frequencies as the SWPC panel, including offline.
export const HF_BANDS = [
  {band: "10m", mhz: 28.4}, {band: "12m", mhz: 24.92}, {band: "15m", mhz: 21.1},
  {band: "17m", mhz: 18.1}, {band: "20m", mhz: 14.1}, {band: "30m", mhz: 10.12},
  {band: "40m", mhz: 7.1}, {band: "60m", mhz: 5.35}, {band: "80m", mhz: 3.6},
  {band: "160m", mhz: 1.85},
];

export type Conditions = { sfi: number; kp: number; flare: boolean };
export function plannerInputs(space: SpaceWeatherPayload | undefined, packet: HfRxMeta | null | undefined, now: number) {
  const { sfi, kp, xray_flux: flux } = space ?? {};
  const fresh = (key: string) => effectiveState(space?.health?.[key], now) === "fresh";
  const usable = sfi != null && Number.isFinite(sfi) && sfi > 0 &&
    kp != null && Number.isFinite(kp) && kp >= 0 && kp <= 9;
  const origin = packet?.active ? packetLabel(packet) + " packet" : "SWPC";
  if (!usable) return { values: null, label: origin + " inputs incomplete" };
  if (!packet?.active && (!fresh("sfi") || !fresh("kp")))
    return { values: null, label: "SFI or Kp stale or unverified" };
  const hasXray = !packet?.active && fresh("xray") && flux != null && Number.isFinite(flux) && flux > 0;
  const label = origin + (hasXray ? " snapshot" : " · X-rays excluded");
  return { values: {sfi, kp, flare: hasXray && flux >= 1e-5}, label };
}

export const fitLabels = ["Above MUF", "Marginal", "Possible", "Favored"];
// Skywave's existing empirical foF2 curve, also used in space_weather.py.
// Use the lowest ceiling across hop centers rather than a single point over
// the middle of a multi-hop path. Scores order bands, never give probabilities.
export function pathHour(route: Route, time: number, conditions: Conditions) {
  const when = new Date(time);
  const elevation = (p: Coordinates) => estSolarElevDeg(p.lat, p.lon, when);
  const {sfi, kp, flare} = conditions;
  const factor = kp >= 4 ? Math.max(0.55, 1 - 0.08 * (kp - 3)) : 1;
  const obliquity = route.distKm < 500 ? 1.15 : Math.min(3.15, 1.15 + route.distKm / route.hops / 3500 * 1.9);
  const elevations = route.centers.map(elevation);
  const critical = elevations.map(el => {
    const light = Math.max(0.08, Math.sin(Math.max(4, el + 8) * DEG));
    return (2.8 + 0.048 * clamp(sfi, 65, 280)) * (0.58 + 0.42 * Math.sqrt(light)) * factor;
  });
  const weakest = Math.min(...critical);
  const muf = Math.round(Math.min(46, weakest * obliquity) * 10) / 10;
  const daylight = elevations.filter(el => el > -4).length;
  const sunlit = daylight / route.hops;
  const bands = HF_BANDS.map(({band, mhz}) => {
    const ratio = mhz / muf;
    const above = ratio > 1;
    const low = (mhz <= 5.5 ? 1.9 : mhz < 10 ? 0.65 : 0) * sunlit;
    const storm = Math.max(0, kp - 3) * 0.33;
    const loss = Math.min(1.6, 0.17 * (route.hops - 1));
    // Penalize the upper edge and the low, sunlit end independently.
    const margin = ratio > 0.82 ? (ratio - 0.82) * 12 : (0.82 - ratio) * 4;
    const blackout = flare && daylight ? (mhz < 10 ? 2.2 : 1.1) : 0;
    const score = above || route.issue ? -Infinity : 5 - margin - low - storm - loss - blackout;
    const fit = above ? 0 : score >= 3.6 ? 3 : score >= 2.2 ? 2 : 1;
    const reason = above ? "Above the estimated path ceiling."
      : blackout ? "Elevated X-rays may affect the sunlit path."
      : ratio > 0.9 ? "Little margin below the estimated ceiling."
      : low > 0 ? "Daylight reduces the low-band ranking."
      : kp >= 5 ? "Elevated Kp reduces the ranking."
      : route.hops > 4 ? "Many hops reduce the ranking."
      : ratio < 0.5 ? "Well below the model’s preferred frequency."
      : "Below the ceiling with room for variation.";
    return { band, mhz, fit, score, reason };
  });
  return { time, muf, daylight, bands, local: elevation(route.from), remote: elevation(route.to),
    limitingHop: critical.indexOf(weakest) + 1, best: strongest(bands) };
}

export type PathHour = ReturnType<typeof pathHour>;
function strongest(cells: {fit: number; score: number}[]) {
  return cells.reduce((prev, cell, i) =>
    cell.fit >= 2 && (prev < 0 || cell.score > cells[prev].score) ? i : prev, -1);
}

export const HOUR = 60 * MINUTE;
export function bandDay(route: Route, start: number, conditions: Conditions) {
  if (route.issue) return [];
  const base = Math.floor(start / HOUR) * HOUR;
  return Array.from({length: 24}, (_, i) => pathHour(route, i ? base + i * HOUR : start,
    { ...conditions, flare: i === 0 && conditions.flare }));
}
export function bestTime(hours: PathHour[], band: number) {
  return strongest(hours.map(h => h.bands[band]));
}
