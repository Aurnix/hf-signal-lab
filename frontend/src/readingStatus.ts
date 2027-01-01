import type { DashboardPayload, HourlyPoint, WeatherAlert, WeatherPayload } from "./types";
import { effectiveState } from "./feeds.ts";
import { forecastSymbol } from "./weatherSymbol.ts";

type Point = Partial<HourlyPoint>;
export function conditionAt(p: Point) {
  const label = forecastSymbol(p.weather_code, p.condition_abbr);
  if (label.kind !== "unknown") return label.label;
  return /^[-+]?TS/.test(p.condition_abbr || "") ? "Thunderstorm" : "";
}

export function hasPoint(p: Point, pressure = true) {
  return [p.temp_c,p.temp_f,p.wind_kt,p.gust_kt,pressure ? p.pressure_hpa : null].some(Number.isFinite)
    || (p.precip_prob != null && p.precip_prob >= 0 && p.precip_prob <= 100)
    || !!conditionAt(p);
}

export function hasSurface(c: WeatherPayload["current"]) {
  return [c.temp_c, c.temp_f, c.wind_kt, c.gust_kt, c.baro_hpa, c.baro_inhg, c.humidity].some(Number.isFinite)
    || !!conditionAt({condition_abbr:c.condition_abbr});
}

// Include every source contributing a displayed metric, even a single humidity reading.
export function surfaceState(d: DashboardPayload | null, now: number) {
  const health = d?.weather.health;
  const base = effectiveState(health?.surface,now);
  if (!d || base !== "fresh" || d.hf_rx_meta?.active) return base;
  const c = d.weather.current;
  const used: Record<string,boolean> = {
    temp: c.temp_c != null || c.temp_f != null, baro: c.baro_hpa != null,
    wind: c.wind_kt != null || c.gust_kt != null, humidity: c.humidity != null,
    sky: !!c.condition && !["Unknown","UNK","—"].includes(c.condition),
  };
  for (const [k,present] of Object.entries(used)) {
    if (!present) continue;
    const src = c.sources?.[k]?.split(":")[0];
    const key = src === "METAR" ? "aviation" : src === "PWS" ? "pws" : src === "MODEL" ? "model" : "";
    if (key && health?.[key] && effectiveState(health[key],now) !== "fresh") return "mixed";
  }
  return base;
}

export const expiredAlert = (a: WeatherAlert, now: number) => !!a.expires && Date.parse(a.expires) <= now;

export function orderedAlerts(input: WeatherAlert[], now: number) {
  const rank = ["unknown","minor","moderate","severe","extreme"];
  const order = (a: WeatherAlert) => rank.indexOf(a.severity?.toLowerCase());
  return [...input].sort((a,b) => Number(expiredAlert(a,now)) - Number(expiredAlert(b,now)) || order(b) - order(a));
}
