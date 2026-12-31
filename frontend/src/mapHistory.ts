import { HOUR, normalizeLon } from "./mapForecast.ts";
import type { SavedLocation, SynopticPayload } from "./types";

export interface Report {
  icao: string;
  time: number; // Unix seconds
  lat: number;
  lon: number;
  temp_c: number | null;
  wind_kt: number | null;
  slp_hpa: number | null;
}
export type Archive = { fetched_at: number; reports: Report[] };

const isCode = (s: string) => typeof s === "string" && /^[A-Z0-9]{4}$/.test(s);

// Anchor the set to the viewed station. Use one station in each quadrant
// before filling spare slots, so a dense airport cluster doesn't dominate.
export function historyStations(place: SavedLocation, pins: SynopticPayload["metar_pins"], nearest?: string) {
  const chosen = new Set([place.icao || nearest || ""].filter(isCode));
  const ranked = pins.filter(p => isCode(p.icao)).map(p => {
    const x = normalizeLon(p.lon - place.lon) * Math.cos(place.lat * Math.PI / 180);
    const y = p.lat - place.lat;
    return { code: p.icao, distance: Math.hypot(x, y), sector: (x < 0 ? 2 : 0) + (y < 0 ? 1 : 0) };
  }).filter(p => p.distance <= 8).sort((a,b) => a.distance - b.distance);
  const sectors = new Set<number>();
  for (const p of ranked) {
    if (chosen.has(p.code) || sectors.has(p.sector)) continue;
    chosen.add(p.code);
    sectors.add(p.sector);
  }
  for (const p of ranked) {
    if (chosen.size >= 5) break;
    chosen.add(p.code);
  }
  return [...chosen];
}

export function readArchive(data: unknown, now: number): Archive | null {
  const a = data as Archive;
  if (!a || !Number.isSafeInteger(a.fetched_at) || a.fetched_at < 1 ||
      a.fetched_at * 1000 > now + 300_000 || !Array.isArray(a.reports) || a.reports.length > 400) return null;
  const reports = a.reports.filter(r => r && isCode(r.icao) &&
    Number.isFinite(r.lat) && Math.abs(r.lat) <= 90 && Number.isFinite(r.lon) && Math.abs(r.lon) <= 180 &&
    Number.isSafeInteger(r.time) && r.time <= a.fetched_at && r.time >= a.fetched_at - 25 * 3600 &&
    [r.temp_c, r.wind_kt, r.slp_hpa].every(v => v === null || Number.isFinite(v)) &&
    [r.temp_c, r.wind_kt, r.slp_hpa].some(Number.isFinite));
  return reports.length ? { fetched_at: a.fetched_at, reports } : null;
}

export const historyHours = Array.from({ length: 24 }, (_, i) => i - 24);

// Forecast lead zero is the model issue time, not the present. Keep the
// analysis in the normal map and append only future valid times in replay.
export function replayHours(leads: number[], cycle: number, openedAt: number) {
  return [...historyHours, ...leads.filter(h => h > 0 && Number.isFinite(cycle) &&
    cycle + h * HOUR > openedAt)];
}

// Keep station coordinates exact. Give selected labels first choice of space.
export function labelLocations(points: { x: number; y: number }[], width: number, height: number, top: number) {
  const boxes: { x: number; y: number }[] = [];
  const offsets = [[0, -32], [0, 32], [-68, 0], [68, 0], [65,-32], [-65,-32],
    [65,32], [-65,32], [0,-78], [0,78], [125, -32], [-125, 32]];
  return points.map(p => {
    if (p.x < 0 || p.x > width || p.y < 0 || p.y > height) return null;
    for (const [dx,dy] of offsets) {
      const x = Math.max(60, Math.min(width - 60, p.x + dx));
      const y = Math.max(top + 21, Math.min(height - 23, p.y + dy));
      if (boxes.some(b => Math.abs(b.x - x) < 119 && Math.abs(b.y - y) < 45)) continue;
      if (points.some(q => Math.abs(q.x - x) < 62 && Math.abs(q.y - y) < 24)) continue;
      boxes.push({ x, y });
      return { x, y };
    }
    return null;
  });
}

// Each bin spans one completed UTC hour, never borrowing a report from
// another hour. A saved series stays anchored to its original fetch time.
export function historyFrames(a: Archive) {
  const anchor = Math.floor(a.fetched_at / 3600) * HOUR;
  return historyHours.map(hour => {
    const start = anchor + hour * HOUR;
    const latest = new Map<string, Report>();
    for (const r of a.reports) {
      const observed = r.time * 1000;
      if (observed < start || observed >= start + HOUR) continue;
      if (r.time > (latest.get(r.icao)?.time ?? 0)) latest.set(r.icao, r);
    }
    return { hour, start, reports: [...latest.values()] };
  });
}
