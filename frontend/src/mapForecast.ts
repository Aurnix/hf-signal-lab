import type { MapLayerFlags, SynopticPayload } from "./types";

export const HOUR = 3_600_000;
export const isobarLimitsHpa = { low: 1004, high: 1024 } as const;
export const defaultHours = [0, 6, 12, 18, 24, 36, 48, 72];
export const normalizeLon = (v: number) => ((v + 180) % 360 + 360) % 360 - 180;

export function chartTime(time?: string, offsetSeconds = 0) {
  if (!time || !/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d/.test(time)) return NaN;
  // Open-Meteo timestamps are local to the station, never the browser.
  return /Z$|[+-]\d\d:?\d\d$/i.test(time)
    ? Date.parse(time) : Date.parse(time + "Z") - offsetSeconds * 1000;
}

export function utc(ms: number, day = true) {
  if (!Number.isFinite(ms)) return "—";
  const iso = new Date(ms).toISOString();
  return (day ? iso.slice(5, 10) + " " : "") + iso.slice(11, 16) + "Z";
}

export function modelRun(grid: SynopticPayload | null) {
  return chartTime(grid?.valid_time) - (grid?.forecast_hour ?? 0) * HOUR;
}

export function frameHours(grid: SynopticPayload | null) {
  // A regional HRRR viewport can also step into the longer GFS forecast.
  const list = grid?.available_fhrs?.length ? grid.available_fhrs : defaultHours;
  return [...new Set([0, ...list, ...(grid?.hrrr_available_fhrs ?? []), ...(grid?.rrfs_available_fhrs ?? [])])]
    .filter(h => Number.isInteger(h) && h >= 0 && h <= 120).sort((a, b) => a - b);
}

export function nearestHour(hours: number[], run: number, target: number) {
  if (!hours.length || !Number.isFinite(run) || !Number.isFinite(target)) return null;
  const offset = (target - run) / HOUR;
  if (offset < hours[0] || offset > hours[hours.length - 1]) return null;
  return hours.reduce((best, h) => Math.abs(h - offset) < Math.abs(best - offset) ? h : best);
}

export function acceptsFrame(grid: SynopticPayload, requested: number) {
  if (grid.grid_state === "unavailable" || (!grid.wind_barbs?.length && !grid.isobars?.length)) return false;
  // The viewport endpoint can fall back to current Open-Meteo data.
  return (grid.forecast_hour ?? 0) === requested &&
    (requested === 0 || Number.isFinite(chartTime(grid.valid_time)));
}

export function matchesPoint(grid: SynopticPayload | null) {
  const pt = grid?.qth_forecast;
  return !!pt && pt.fhr === grid?.forecast_hour &&
    Number.isFinite(chartTime(pt.valid_time)) && chartTime(pt.valid_time) === chartTime(grid?.valid_time);
}

export function inBounds(bounds: SynopticPayload["bounds"], lat: number, lon: number) {
  if (lat < bounds.lat_min || lat > bounds.lat_max) return false;
  const span = bounds.lon_max - bounds.lon_min;
  return span >= 360 || ((lon - bounds.lon_min) % 360 + 360) % 360 <= (span < 0 ? span + 360 : span);
}

export function imageCurrent(seconds: number, now: number, minutes: number, forecast = false) {
  const age = now - seconds * 1000;
  return Number.isFinite(age) && age >= -(forecast ? 60 : 5) * 60_000 && age <= minutes * 60_000;
}

export function radarHistory<T extends { time: number; kind: string }>(frames: T[], now: number) {
  // Keep history for the loop only when we have a recent observation.
  if (!frames.some(f => f.kind === "past" && imageCurrent(f.time, now, 30))) return [];
  return frames.filter(f => imageCurrent(f.time, now, 120, f.kind === "nowcast"))
    .sort((a, b) => a.time - b.time);
}

export const groups = [
  ["Analysis", ["isobars", "wind_barbs", "fronts"]],
  ["Imagery", ["radar", "sat_ir"]],
  ["Observations", ["metar_pins", "buoys"]],
  ["Radio", ["grayline", "hf_rx"]],
  ["Base map", ["offline_map"]],
] as const;
export type Layer = keyof MapLayerFlags;
export const layerNames: Record<Layer, string> = {
  isobars: "Isobars", wind_barbs: "Wind", fronts: "Fronts", radar: "Radar", sat_ir: "Satellite IR",
  metar_pins: "METARs", buoys: "Buoys", grayline: "Grayline", hf_rx: "WX2 pins", offline_map: "Offline base",
};
export const presets: Record<string, Layer[]> = {
  Surface: ["isobars", "fronts", "wind_barbs", "radar"],
  Aviation: ["metar_pins", "radar", "wind_barbs", "sat_ir"],
  Marine: ["buoys", "isobars", "fronts", "wind_barbs"],
  HF: ["grayline", "hf_rx", "isobars"],
};

export function presetLayers(current: MapLayerFlags, keys: Layer[]) {
  const next = { ...current };
  for (const [, group] of groups) {
    for (const key of group) if (key !== "offline_map") next[key] = keys.includes(key);
  }
  return next;
}

export function layerEnabled(layers: MapLayerFlags, key: Layer) {
  return layers[key] ?? (key === "hf_rx" || key === "buoys");
}

export function layerLock(key: Layer, packet: boolean, future: boolean, offlineBase: boolean) {
  if (packet && key === "offline_map") return "Required by packet";
  const image = key === "radar" || key === "sat_ir";
  if (image || key === "metar_pins" || key === "buoys") {
    if (packet) return "Packet mode";
    if (future) return "Analysis only";
    if (image && offlineBase) return "Offline base";
  }
  return "";
}
