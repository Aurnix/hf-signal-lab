import type { DashboardPayload, FeedHealth, HfRxMeta } from "./types";

export const packetLabel = (meta: Pick<HfRxMeta, "origin">) =>
  meta.origin === "local_weather" ? "LOCAL WX" : meta.origin === "local_gfs" ? "LOCAL GFS" : meta.origin === "simulation" ? "SIMULATED" :
  meta.origin === "import" ? "IMPORTED" : "HF-RX";

export function effectiveState(h: FeedHealth | undefined, now = Date.now()) {
  if (!h) return "unavailable";
  if (h.state !== "fresh") return h.state;
  const deadline = Date.parse(h.expires_at ?? "");
  return Number.isFinite(deadline) && deadline > now ? "fresh" : "stale";
}

// This indicator is computed from model MSLP. It cannot issue a weather watch.
export function modelPressureDrop(d: DashboardPayload | null, now = Date.now()) {
  if (!d || d.hf_rx_meta?.active || effectiveState(d.weather.health?.model, now) !== "fresh") return null;
  const change = d.weather.current.baro_trend_3h;
  if (change == null || !Number.isFinite(change) || change > -3) return null;
  return { change, rapid: change <= -6 };
}

export function feedRows(d: DashboardPayload) {
  const waves = d.marine?.available && d.marine.wave_health;
  return Object.entries({ ...d.weather.health, ...d.space_weather.health, ...(waves ? { waves } : {}) });
}

// The PWS simulator can be running even when METAR/model values are preferred.
// Mark the weather simulated only when the test reading actually contributed.
export function simulatedPws(d: DashboardPayload | null) {
  return !d?.hf_rx_meta?.active && d?.weather.pws?.source === "simulation"
    && Object.values(d.weather.current.sources).some(source => source?.startsWith("PWS:"));
}

// Older backends can still supply the model value alongside local observations.
export function localComfortInputs(current: DashboardPayload["weather"]["current"] | undefined) {
  return ["temp", "wind", "humidity", "dewp"].some(k => current?.sources?.[k]?.startsWith("PWS:"));
}

export type ReturnIssue = "simulation" | "unavailable" | null;

export function afterStationUpdate(issue: ReturnIssue, enabled: boolean, preferred: boolean) {
  return issue === "simulation" && (!enabled || !preferred) ? null : issue;
}

export function feedSummary(d: DashboardPayload | null, failed = false, now = Date.now()) {
  if (d?.hf_rx_meta?.active) return packetLabel(d.hf_rx_meta);
  if (failed) return "SYNC FAILED";
  if (!d) return "INIT";
  if (simulatedPws(d)) return "PWS SIM";
  const state = effectiveState(d.weather.health?.surface, now);
  if (state === "unavailable") return "NO SURFACE";
  if (state !== "fresh") return "STALE";
  const partial = feedRows(d).some(([, h]) => !["fresh", "unsupported"].includes(effectiveState(h, now)));
  return partial || !d.synoptic || (d.synoptic.grid_state && d.synoptic.grid_state !== "fresh")
    ? "PARTIAL" : "LIVE";
}

export function alertStatus(d: DashboardPayload | null, now = Date.now(), failed = false) {
  const packet = d?.hf_rx_meta?.active;
  const state = effectiveState(d?.weather.health?.alerts, now);
  const count = d?.weather.alerts.length ?? 0;
  if (!packet && state === "fresh" && (failed ||
      d?.weather.alerts.some(a => a.expires && Date.parse(a.expires) <= now))) {
    return { clear: false, label: "RECHECK", text: "Current alert status unknown. Refresh to check." };
  }
  const clear = !packet && state === "fresh" && count === 0;
  const label = packet ? "PACKET" : state === "unsupported" ? "REGIONAL" :
    state === "stale" ? "STALE" : state !== "fresh" ? "UNKNOWN" : count ? count + " ACTIVE" : "CLEAR";
  const text = packet ? "No alerts included in this packet" : state === "unsupported"
    ? "NWS coverage unavailable for this location" : state === "stale" ? "Alert feed stale. Current status unknown."
    : clear ? "No active NWS advisories for " + d?.location.name : "Alert feed unavailable";
  return { clear, label, text };
}

export function marineSafety(d: DashboardPayload | null, now = Date.now()) {
  const safety = d?.marine?.safety;
  if (!safety || safety.rating !== "GO") return safety;
  const sources = [d?.weather.health?.surface, d?.weather.health?.alerts, d?.marine?.wave_health];
  if (!d?.hf_rx_meta?.active && !simulatedPws(d) && sources.every(h => effectiveState(h, now) === "fresh")) return safety;
  return { rating: "INSUFFICIENT DATA", tone: "warn" as const,
    summary: "Current waves, surface wind and advisory coverage required.", reasons: [] };
}
