import { defaultHours, HOUR } from "./mapForecast.ts";
import type { OfflineReadiness, SavedLocation } from "./types";

export const windows = [6, 12, 24, 48] as const;
export type WindowHours = typeof windows[number];
type Model = "gfs" | "hrrr";
type Home = Pick<SavedLocation, "id" | "grid" | "lat" | "lon">;
const reviewAge = { gfs: 12, hrrr: 6 };
export const tasks = [
  "I verified the Home coordinates and device clock.",
  "I opened the area and forecast frames I need using the offline map.",
  "I checked current advisories and saved the reports I need.",
  "I checked power, cables and a backup way to communicate.",
] as const;

// Match the Home viewport passed to is_conus_viewport during pre-staging.
export function stagesRegional({ lat, lon }: Home) {
  return lat - 0.1 >= 23 && lat + 0.1 <= 50.5 && lon - 0.1 >= -128 && lon + 0.1 <= -65;
}

export function inspectRun(model: Model, inventory: OfflineReadiness | null, now: number, hours: WindowHours) {
  const runs = inventory?.[`${model}_runs`];
  const cycle = inventory?.[`${model}_cycle_utc`];
  const first = runs?.[0];
  const unknown = { state: "Unknown run", lead: [] as number[], missing: [] as number[], stamp: NaN, end: NaN, age: NaN };
  if (!Array.isArray(runs)) return unknown;
  if (!first && !cycle) return { ...unknown, state: "No run" };
  if (!first || !cycle || first.cycle_utc !== cycle || !Array.isArray(first.cached_fhrs)) return unknown;
  const stamp = Date.parse(cycle);
  if (!Number.isFinite(stamp) || !Number.isFinite(now)) return unknown;
  const age = (now - stamp) / HOUR;
  if (age < 0) return { ...unknown, state: "Future run", stamp };
  // f000 is needed to discover the GFS run from disk after a cold start.
  // Include the next discrete frame if the end falls between forecast steps.
  const stop = defaultHours.find(h => h >= age + hours);
  const lead = model === "gfs" ? defaultHours.filter(h => stop == null || h <= stop) : [0, 6];
  const missing = lead.filter(h => !first.cached_fhrs.includes(h));
  const end = stamp + lead[lead.length - 1] * HOUR;
  const state = model === "gfs" && stop == null ? "Window too long"
    : age >= reviewAge[model] ? "Stale run" : missing.length ? "Missing frames" : "Frames on disk";
  return { state, lead, missing, stamp, end, age };
}

export interface Review {
  home: string;
  hours: WindowHours;
  started: number;
  run: string;
  checked: number[];
}

export function homeKey(home: Home) {
  return JSON.stringify([home.id, home.grid, home.lat, home.lon]);
}

export function newReview(home: string, hours: WindowHours = 12): Review {
  return { home, hours, started: 0, run: "", checked: [] };
}

export function restoreReview(raw: string | null, home: string) {
  try {
    const r = JSON.parse(raw ?? "null");
    if (r?.home === home && windows.includes(r.hours) && Number.isSafeInteger(r.started) &&
        typeof r.run === "string" && Array.isArray(r.checked) &&
        r.checked.every((v: number) => Number.isInteger(v) && v >= 0 && v < tasks.length))
      return { ...r, checked: [...new Set<number>(r.checked)] } as Review;
  } catch { /* Start empty if storage is damaged. */ }
  return newReview(home);
}

// The field checks describe a single review, never a permanent assurance.
export function currentReview(r: Review, run: string, now: number) {
  if (r.run !== run || now < r.started || now - r.started >= 6 * HOUR) return newReview(r.home, r.hours);
  return r;
}
