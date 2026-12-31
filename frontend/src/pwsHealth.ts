import type { PwsReading, PwsConfig } from "./types";

export type HomeReading = PwsReading & {
  observed_at?: string | null;
  battery?: Record<string, number>;
};

export interface StationReport {
  mode: PwsConfig["mode"];
  enabled: boolean;
  preferred: boolean;
  reading: HomeReading | null;
  as_of: string;
  arrivals: (number | null)[];
}

export function stationState(reading: HomeReading | null, now: number) {
  if (!reading) return "No report";
  const received = Date.parse(reading.received_at);
  const observed = reading.observed_at ? Date.parse(reading.observed_at) : received;
  if (!Number.isFinite(received) || !Number.isFinite(observed)) return "Unknown age";
  if (observed - now > 300_000 || received - now > 300_000) return "Check clock";
  return now - Math.min(received, observed) >= 600_000 ? "Stale" : "Recent";
}

export function surfaceFields(r: HomeReading) {
  return [
    ["Temperature", r.temp_c ?? r.temp_f], ["Humidity", r.humidity],
    ["Pressure", r.baro_hpa ?? r.baro_inhg], ["Wind", r.wind_kt],
  ].map(([label, value]) => ({ label: String(label), present: Number.isFinite(value) }));
}

export function batteryLabel(r: HomeReading) {
  return Object.entries(r.battery ?? {}).map(([key, value]) =>
    key === "battery_pct" ? value + "%" : key === "battery_v" ? value + " V" : key + " " + value
  ).join(" · ") || "Not reported";
}

// The current minute is still open. Pre-session minutes are unknown, not gaps.
export function arrivalStats(bins: (number | null)[]) {
  let count = 0, run = 0, longest = 0;
  bins.forEach((value, i) => {
    count += value ?? 0;
    run = value === 0 && i < bins.length - 1 ? run + 1 : 0;
    longest = Math.max(longest, run);
  });
  return { count, longest };
}
