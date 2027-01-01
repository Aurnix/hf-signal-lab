import type { DashboardPayload, Grid48Row, HourlyPoint, UnitSystem } from "./types";
import { effectiveState, packetLabel, simulatedPws } from "./feeds.ts";
import { formatUtc } from "./inbox.ts";
import { inspectRun, type WindowHours } from "./mission.ts";
import { fmtBaro, fmtSpeed, fmtTemp } from "./units.ts";
import { conditionAt, expiredAlert, hasPoint, orderedAlerts, surfaceState } from "./readingStatus.ts";

type Point = Pick<Grid48Row, "time" | "temp_c" | "wind_kt" | "precip_prob" | "condition_abbr">
  & Partial<Pick<HourlyPoint, "pressure_hpa" | "gust_kt" | "weather_code">> & { offset_h: number };
export const metrics = {
  temp_c: "Temperature", wind_kt: "Wind", precip_prob: "Precipitation", pressure_hpa: "Pressure"
};
export type Metric = keyof typeof metrics;
export const fields = Object.keys(metrics) as Metric[];
const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
function valid(k: Metric | "gust_kt", n: unknown): n is number {
  if (!finite(n)) return false;
  if (k === "wind_kt" || k === "gust_kt") return n >= 0;
  return k !== "precip_prob" || (n >= 0 && n <= 100);
}

export function reading(k: Metric, n: number, u: UnitSystem) {
  if (k === "temp_c") return fmtTemp(null, n, u);
  if (k === "wind_kt") return fmtSpeed(n, u);
  if (k === "pressure_hpa") return fmtBaro(n, null, u);
  return Math.round(n) + "%";
}

function at(p: Point) {
  const label = p.time?.match(/^\d{4}-(\d\d-\d\d)T(\d\d:\d\d)/);
  return "+" + p.offset_h + "h" + (label ? " (" + label[1] + " " + label[2] + ")" : "");
}

function forecast(d: DashboardPayload, horizon: WindowHours) {
  // WX2's hourly display includes interpolated points. Only brief the actual slots.
  const values: Point[] = d.hf_rx_meta?.active
    ? d.weather.grid_48h.map(row => ({ ...row, offset_h: Number(/^\+(\d+)h$/.exec(row.label)?.[1]) }))
    : d.weather.hourly;
  return values.filter(row => Number.isInteger(row.offset_h) && row.offset_h > 0 && row.offset_h <= horizon && hasPoint(row))
    .sort((a,b) => a.offset_h - b.offset_h);
}

export function series(rows: Point[], field: Metric | "gust_kt") {
  return rows.flatMap(p => {
    const n = p[field];
    if (!valid(field, n)) return [];
    return [{ n, lead: p.offset_h, at: at(p) }];
  });
}

function peak(rows: Point[], field: Metric | "gust_kt") {
  return series(rows, field).sort((a,b) => b.n - a.n)[0];
}

function pressureChange(delta: number, units: UnitSystem, past = false) {
  if (Math.abs(delta) < 0.05) return past ? "held steady" : "holds steady";
  const direction = past ? (delta < 0 ? "fell" : "rose") : (delta < 0 ? "falls" : "rises");
  return direction + " " + fmtBaro(Math.abs(delta), null, units);
}

function forecastSummary(rows: Point[], u: UnitSystem) {
  const temp = series(rows, "temp_c").sort((a,b) => a.n - b.n);
  const low = temp[0], high = temp.at(-1);
  const wind = peak(rows, "wind_kt"), gust = peak(rows, "gust_kt"), precip = peak(rows, "precip_prob");
  const gustCount = rows.filter(p => valid("gust_kt", p.gust_kt)).length;
  const pressure = series(rows, "pressure_hpa");
  const first = pressure[0], last = pressure.at(-1);
  const storm = rows.find(p => [95,96,99].includes(p.weather_code ?? -1) || /^[-+]?TS/.test(p.condition_abbr));
  const thunder = storm ? "First thunderstorm signal at " + at(storm) + "."
    : "No thunderstorm code in these readings. Storms are still possible.";
  return {
    storm, thunder,
    temp_c: !low || !high ? "No temperature forecast."
      : high.n === low.n ? "Only " + fmtTemp(null, low.n, u) + " in the available readings."
      : "Low of " + fmtTemp(null, low.n, u) + " at " + low.at + ". High of " + fmtTemp(null, high.n, u) + " at " + high.at + ".",
    wind_kt: (wind ? "Strongest wind " + fmtSpeed(wind.n, u) + " at " + wind.at + "." : "No wind forecast.")
      + (gust ? " Gusts peak at " + fmtSpeed(gust.n, u) + " at " + gust.at + "." : " No gust data.")
      + (gust && gustCount < rows.length ? " Gust data at " + gustCount + " of " + rows.length + " points." : ""),
    precip_prob: !precip ? "No precipitation probabilities."
      : precip.n === 0 ? "All available precipitation probabilities are 0%."
      : "Highest precipitation chance " + reading("precip_prob", precip.n, u) + " at " + precip.at + ".",
    pressure_hpa: first && last && first !== last
      ? "Forecast pressure " + pressureChange(last.n - first.n, u) + " between +" + first.lead + "h and +" + last.lead + "h."
      : "Too few forecast pressure readings to establish a trend."
  };
}

function alertSummary(d: DashboardPayload, now: number, failed: boolean) {
  const packet = !!d.hf_rx_meta?.active;
  const state = effectiveState(d.weather.health?.alerts, now);
  const alerts = orderedAlerts(d.weather.alerts,now);
  const label = packet ? "Packet alerts only. Current status unknown."
    : state === "unsupported" ? "No NWS coverage. Any advisories shown are model estimates."
    : failed || state !== "fresh" ? "Current alert status unknown. Check official alerts."
    : !alerts.length ? "No active NWS advisories at last check." : "NWS alerts at last check.";
  const visible = alerts.filter(a => !expiredAlert(a,now));
  const expired = alerts.length - visible.length;
  const names = [...new Set(visible.map(a => a.event))];
  return label + (names.length ? " " + names.join(", ") + "." : "")
    + (expired ? " Expired entries omitted (" + expired + "). Refresh to recheck." : "");
}

export interface CachedPoints {
  cycle_utc: string;
  points: { fhr: number; valid_time: string; temp_c: number; wind_kt: number; pressure_hpa: number }[];
}

export function brief(d: DashboardPayload, units: UnitSystem, horizon: WindowHours, now = Date.now(), failed = false,
                      disk?: CachedPoints) {
  const w = d.weather, c = w.current, packet = d.hf_rx_meta?.active ? d.hf_rx_meta : null;
  const status = failed ? "last known" : surfaceState(d,now);
  const forecastStatus = failed ? "last known" : effectiveState(w.health?.forecast, now);
  const stamp = formatUtc(Date.parse(w.fetched_at ?? ""));
  const origin = packet ? packetLabel(packet) + " · WX2 " + packet.crc32_hex
    : simulatedPws(d) ? "Simulated surface" : "Station · surface " + status;
  const sources = [...new Set(Object.values(c.sources).filter(Boolean).map(s => s.split(":")[0]))];
  const model = w.model?.replaceAll("_", " ") || "unspecified model";
  const source = origin + (failed && !packet ? " · Sync failed" : "") + " · " + stamp;
  const timezone = w.timezone || "unknown time zone";
  const rows = forecast(d, horizon);
  const summary = forecastSummary(rows, units);
  const alerts = alertSummary(d, now, failed);
  const pressure = finite(c.baro_trend_3h)
    ? (packet ? "Packet" : "Model") + " pressure " + pressureChange(c.baro_trend_3h, units, true) + " over the preceding 3h."
    : "No 3h pressure change available.";
  const surface = [
    c.condition && !["Unknown","—","UNK"].includes(c.condition) ? c.condition : "",
    finite(c.temp_c) ? fmtTemp(c.temp_f, c.temp_c, units) : "",
    finite(c.wind_kt) ? "wind " + fmtSpeed(c.wind_kt, units) : "",
    finite(c.gust_kt) ? "gusts " + fmtSpeed(c.gust_kt, units) : "",
    finite(c.baro_hpa) ? fmtBaro(c.baro_hpa, null, units) : "",
    finite(c.humidity) ? c.humidity + "% humidity" : "",
  ].filter(Boolean).join(" · ") || "No surface readings";
  const coverage = packet
    ? rows.length + " forecast points in this packet through +" + horizon + "h. Gaps can hide changes."
    : model + " · forecast " + forecastStatus + ". " + rows.length + "/" + horizon +
      " hourly points. One forecast cannot measure model agreement or the exact timing of a change.";
  const caution = !!packet || failed || simulatedPws(d) || status !== "fresh" || forecastStatus !== "fresh";
  // Scrubbing can cache another lead after dashboard load. Use a fresh disk
  // read for the matching run only, including an empty or incomplete result.
  const inventory = d.offline_readiness;
  const checked = !packet && disk && inventory?.gfs_cycle_utc === disk.cycle_utc ? disk : null;
  const coverageInventory = checked && inventory ? {
    ...inventory,
    gfs_runs: [{cycle_utc:checked.cycle_utc, cached_fhrs:checked.points.map(p => p.fhr)}],
  } : inventory;
  const cache = (["gfs","hrrr"] as const).map(m => {
    const run = inspectRun(m, coverageInventory ?? null, now, horizon);
    return m.toUpperCase() + (m === "hrrr" ? " (regional +0/+6h)" : "") + " · " +
      (finite(run.stamp) ? formatUtc(run.stamp) + " · " : "") + run.state +
      (run.missing.length ? " (" + run.missing.map(h => "+" + h + "h").join(", ") + " missing)" : "");
  }).join(". ");
  const radio = d.space_weather;
  const space = [
    finite(radio.kp) ? "Kp " + radio.kp : "",
    finite(radio.sfi) ? "solar flux " + radio.sfi : "",
    finite(radio.propagation?.muf_mhz) ? "estimated MUF " + radio.propagation.muf_mhz + " MHz" : "",
  ].filter(Boolean).join(" · ");
  const cachedPoints = checked
    ? checked.points.map(p => "f" + String(p.fhr).padStart(3, "0") + " · " + formatUtc(Date.parse(p.valid_time))
        + " · " + fmtTemp(null, p.temp_c, units) + " · " + fmtSpeed(p.wind_kt, units) + " · " + fmtBaro(p.pressure_hpa, null, units))
    : [];
  const facts = {
    source, surface, observations: packet ? "Packet snapshot" : sources.join(", ") || "Sources unknown",
    pressure, alerts, coverage, timezone, outlook: fields.map(k => summary[k]).join(" "),
    thunder: summary.thunder, cache: (checked ? "GFS from disk at last read. HRRR at dashboard load. " : "Local inventory at dashboard load. ") + cache, cachedPoints,
    space: space ? space + " · " + formatUtc(Date.parse(radio.fetched_at ?? "")) : "Space data unavailable.",
  };
  return { facts, summary, rows, caution, packet, horizon, units };
}

export type Briefing = ReturnType<typeof brief>;

// Build the editable text from the reviewed station facts only. No recipient,
// assistant conversation, coordinates beyond the visible grid, or attached files.
export function briefingDraft(b: Briefing, grid: string) {
  const { facts, horizon, summary } = b;
  const place = /^[A-R]{2}\d{2}(?:[A-X]{2}(?:\d{2})?)?$/i.test(grid) ? grid : "Grid unknown";
  const subject = "Weather · " + place + " · " + horizon + "h";
  const body = [
    place + " · " + facts.source,
    facts.surface,
    facts.alerts,
    "",
    "Forecast · " + horizon + "h · " + facts.timezone,
    facts.coverage,
    summary.wind_kt,
    summary.precip_prob,
    summary.temp_c,
    ...(summary.storm ? [summary.thunder] : []),
  ].join("\n");
  return { subject, body };
}

// Keep identity checks local to the preview. Only draft.subject and draft.body go to Mail.
export function draftReview(report: Briefing, location: DashboardPayload["location"], from: string) {
  const { id, name, grid, lat, lon } = location;
  return { from, name, locationKey: JSON.stringify([id, name, grid, lat, lon]), draft: briefingDraft(report, grid) };
}
export type DraftReview = ReturnType<typeof draftReview>;

export function reviewIssue(review: DraftReview, latest: DraftReview | null) {
  if (!review.from || (latest && review.from !== latest.from)) return "profile";
  if (!latest) return "unavailable";
  if (review.locationKey !== latest.locationKey) return "location";
  if (review.draft.subject !== latest.draft.subject || review.draft.body !== latest.draft.body) return "weather";
  return null;
}

// Keep model input small and explicit. Never include config, keys, location coordinates,
// raw packets, alert descriptions, or unrelated messages from the inbox.
export function snapshot(b: Briefing) {
  const leads = b.rows.map(p => {
    const values = fields.flatMap(k => {
      const n = p[k];
      return valid(k,n) ? [reading(k,n,b.units)] : [];
    });
    if (valid("gust_kt",p.gust_kt)) values.push("gusts " + fmtSpeed(p.gust_kt,b.units));
    if (conditionAt(p)) values.push(conditionAt(p));
    return "+" + p.offset_h + "h " + values.join(" ");
  });
  return JSON.stringify({ ...b.facts, leads });
}

export function answerLocally(question: string, b: Briefing) {
  const q = question.toLowerCase();
  const { facts: f, summary: s } = b;
  if (/safe|danger/.test(q)) return "I cannot determine safety. Check current official warnings. " + f.alerts + " " + s.thunder;
  if (/cache|offline|disk|missing|off.grid/.test(q)) {
    return [f.cache, ...f.cachedPoints].join("\n");
  }
  const lead = /\+(\d{1,2})h?\b|\b(?:in|at)\s+(\d{1,2})\s*(?:hours?|hrs?|h)\b/.exec(q);
  if (lead) {
    const h = Number(lead[1] ?? lead[2]);
    const p = b.rows.find(r => r.offset_h === h);
    if (!p) return "No direct reading at +" + h + "h in this window. " + f.coverage;
    const values = fields.flatMap(k => valid(k,p[k]) ? [metrics[k] + " " + reading(k,p[k],b.units)] : []);
    if (valid("gust_kt",p.gust_kt)) values.push("Gusts " + fmtSpeed(p.gust_kt,b.units));
    else if (/gust/.test(q)) values.push("Gusts unknown");
    if (conditionAt(p)) values.push(conditionAt(p));
    else if (/storm|condition|thunder/.test(q)) values.push("Sky condition unknown");
    return at(p) + " " + f.timezone + " · " + (values.join(", ") || "No values available.") +
      ". " + (b.caution ? f.source + ". " : "") + f.coverage;
  }
  const answers = [];
  if (/warning|alert|advis|storm|lightning|thunder/.test(q)) answers.push(f.alerts, s.thunder);
  if (/pressure|barom|trend|falling/.test(q)) answers.push(f.pressure, s.pressure_hpa);
  if (/wind|gust|breez/.test(q)) answers.push(s.wind_kt);
  if (/rain|snow|precip|wet|dry/.test(q)) answers.push(s.precip_prob);
  if (/temp|cold|warm|hot|freeze|cool/.test(q)) answers.push(s.temp_c);
  if (/solar|space|radio|propagation|\bkp\b|\bmuf\b/.test(q)) answers.push(f.space);
  if (/station|surface|now|current|humidity|pws/.test(q)) answers.push(f.surface + ". " + f.observations);
  if (/source|uncert|data|trust|confiden|stale|packet|coverage/.test(q)) answers.push(f.source, f.coverage);
  if (answers.length) return answers.join(" ");
  if (/forecast|outlook|weather|brief|change|expect/.test(q)) return [s.thunder, f.outlook, f.coverage].join(" ");
  return "Try asking about temperature, wind, rain, pressure, alerts, station data, space weather or cached frames. Use +6h to check a specific forecast point.";
}
