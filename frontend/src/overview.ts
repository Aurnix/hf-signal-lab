import type { DashboardPayload, FeedHealth, HourlyPoint, UnitSystem } from "./types";
import { effectiveState, simulatedPws } from "./feeds.ts";
import { fmtTemp, fmtSpeed } from "./units.ts";
import { hasPoint } from "./readingStatus.ts";

export type RunHours = 12 | 24;
export type Slot = Pick<HourlyPoint, "offset_h" | "time" | "temp_f" | "temp_c" | "precip_prob" | "wind_kt"
  | "wind_dir_card" | "condition" | "condition_abbr"> & { gust_kt?: number | null };

const valid = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
export const chance = (p: Slot) => valid(p.precip_prob) && p.precip_prob >= 0 && p.precip_prob <= 100 ? p.precip_prob : null;
export const temperature = (p: Slot) => valid(p.temp_c) ? p.temp_c : valid(p.temp_f) ? (p.temp_f - 32) / 1.8 : null;
export const degrees = (p: Slot, u: UnitSystem) => fmtTemp(null, temperature(p), u);
export const percent = (p: Slot) => chance(p) === null ? "—" : Math.round(chance(p)!) + "%";

// Model timestamps are station-local strings. Avoid converting them to the computer's timezone.
export function stamp(p: Slot, full = false) {
  const parsed = /^(\d{4}-\d\d-\d\d)T(\d\d:\d\d)/.exec(p.time);
  return parsed ? (full ? parsed[1] + " " : "") + parsed[2] : "+" + p.offset_h + "h";
}

export function slots(d: DashboardPayload, horizon: RunHours) {
  // Stored reports may include interpolated hourly values. Select only the original samples.
  const packet = d.hf_rx_meta?.active;
  const rows: Slot[] = packet
    ? d.weather.grid_48h.map(p => ({ ...p, offset_h: Number(/^\+(\d+)h$/.exec(p.label)?.[1]) }))
    : d.weather.hourly;
  const byLead = new Map<number, Slot>();
  for (const p of rows) {
    const n = p.offset_h;
    if (Number.isInteger(n) && n > 0 && n <= horizon && !byLead.has(n) && hasPoint(p,false)) byLead.set(n, p);
  }
  return Array.from({length: horizon / (packet ? 6 : 1)}, (_,i) => byLead.get((i+1)*(packet ? 6 : 1)) ?? null);
}

export function highlights(rows: (Slot | null)[], units: UnitSystem) {
  const available = rows.filter((p): p is Slot => p !== null);
  // A missing gust at a windy hour must not hide the strongest sustained wind.
  const strongest = (key: "wind_kt" | "gust_kt") => available
    .filter(p => valid(p[key]) && p[key] >= 0)
    .sort((a,b) => b[key]! - a[key]!)[0];
  const wind = strongest("wind_kt"), gust = strongest("gust_kt");
  const showGust = gust && (!wind || gust.gust_kt! >= wind.wind_kt!);
  const peak = showGust ? gust : wind;
  const wet = available.filter(p => chance(p) !== null).sort((a,b) => chance(b)! - chance(a)!)[0];
  const cold = available.filter(p => temperature(p) !== null).sort((a,b) => temperature(a)! - temperature(b)!)[0];
  return [
    { label: "Peak precip. chance", row: wet, value: wet ? percent(wet) : "—" },
    { label: showGust ? "Peak gust" : "Peak wind", row: peak, value: fmtSpeed(showGust ? gust.gust_kt : wind?.wind_kt, units) },
    { label: "Lowest temperature", row: cold, value: cold ? degrees(cold, units) : "—" },
  ];
}

export function relative(t: string | null | undefined, now: number) {
  const mins = Math.floor((now - Date.parse(t ?? "")) / 60000);
  if (!Number.isFinite(mins)) return "time unknown";
  if (mins < -1) return "check clock";
  if (mins < 1) return "just now";
  if (mins < 60) return mins + " min ago";
  if (mins < 1440) return Math.floor(mins / 60) + " h ago";
  return Math.floor(mins / 1440) + " d ago";
}

export function sourceState(h: FeedHealth | undefined, now: number, failed: boolean) {
  const state = effectiveState(h, now);
  if (state === "unsupported") return "No coverage";
  if (state === "unavailable") return "Unavailable";
  if (failed) return "Last known";
  return state === "fresh" ? "Current" : "Stale";
}

export function alertLine(d: DashboardPayload | null, now: number, failed: boolean) {
  if (d?.hf_rx_meta?.active) return "Saved report · current alerts unknown";
  const health = d?.weather.health?.alerts;
  const state = effectiveState(health, now);
  const alerts = d?.weather.alerts ?? [];
  if (state === "unsupported") return alerts.length
    ? alerts.length + (alerts.length === 1 ? " model advisory" : " model advisories") + " · outside NWS coverage"
    : "Outside NWS coverage · check local advisories";
  if (failed || state !== "fresh") return "Current alerts unknown · check official sources";
  if (alerts.some(a => a.expires && Date.parse(a.expires) <= now)) return "Alert list has expired items · refresh to check";
  if (alerts.length) return alerts.length + " NWS alert" + (alerts.length === 1 ? "" : "s") + " at last check";
  return simulatedPws(d) ? "No NWS alerts at last check · simulated surface" : "No NWS alerts at last check";
}
