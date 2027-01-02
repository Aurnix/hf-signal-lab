import { normalizeLon } from "./mapForecast.ts";

export const grid = { west: -130, east: -60, north: 55, south: 20, width: 7000, height: 3500 };
export type Scan = { stamp: number; bytes: Uint8Array };
export type RadarIndex = { times: number[]; max_age_s: number; next_check: number | null };

export function inMrms(lat: number, lon: number) {
  const x = normalizeLon(lon);
  return lat <= grid.north && lat > grid.south && x >= grid.west && x < grid.east;
}

export function sampleMrms(scan: Scan, lat: number, lon: number) {
  if (!inMrms(lat, lon)) return "Outside grid";
  const x = Math.floor((normalizeLon(lon) - grid.west) * 100);
  const y = Math.floor((grid.north - lat) * 100);
  const code = scan.bytes[y * grid.width + x];
  return code === 0 ? "No coverage" : code === 1 ? "No echo" : (code - 64) / 2 + " dBZ";
}

// Allow old frames only for explicit playback, and only if this feed is current.
export function radarTimes(index: RadarIndex | null, now: number) {
  if (!index) return [];
  const last = index.times.at(-1);
  return last && last >= now - index.max_age_s && last <= now + 60
    ? index.times.filter(t => t >= now - 3600) : [];
}

export const palettes = {
  Aviation: [[5, "#228943"], [20, "#39e865"], [30, "#ffe82f"], [40, "#ff931e"],
    [45, "#ff3531"], [50, "#d20741"], [55, "#fa54ee"]],
  Spectrum: [[-5, "#58c6fd"], [5, "#3384ff"], [15, "#20be82"], [25, "#71e454"],
    [35, "#ffe433"], [40, "#ff9224"], [45, "#ff3333"], [55, "#ee49d2"], [65, "#f9ebff"]],
  "High contrast": [[5, "#5483dc"], [20, "#58e6ff"], [30, "#ffeb83"], [40, "#ff9022"],
    [50, "#f55096"], [55, "#ffffff"]],
} as const;
export type Palette = keyof typeof palettes;
const setting = "skywave.map.mrms-palette.v1";

export function savedPalette(): Palette {
  try {
    const value = localStorage.getItem(setting);
    if (value && Object.hasOwn(palettes, value)) return value as Palette;
  } catch { /* Storage may be disabled. */ }
  return "Aviation";
}

export function savePalette(value: Palette) {
  try { localStorage.setItem(setting, value); } catch { /* Keep this session's choice. */ }
}

// The shader and legend share inclusive lower boundaries. Both special codes
// and echoes below the first threshold remain transparent.
export function colorTable(palette: Palette) {
  const rgba = new Uint8Array(256 * 4);
  for (const [dbz, hex] of palettes[palette]) {
    const rgb = parseInt(hex.slice(1), 16);
    for (let code = dbz * 2 + 64; code < 256; code++) {
      rgba.set([rgb >> 16, (rgb >> 8) & 255, rgb & 255, dbz < 5 ? 115 : dbz < 20 ? 165 : 215], code * 4);
    }
  }
  return rgba;
}
