import assert from "node:assert/strict";
import test from "node:test";
import { alertStatus, feedSummary, marineSafety, modelPressureDrop } from "../src/feeds.ts";

const now = Date.parse("2026-01-01T00:00:00Z");
const fresh = { state: "fresh", expires_at: new Date(now + 1).toISOString() };
const data = () => ({
  location: { name: "Test" },
  weather: { health: { alerts: fresh, surface: fresh }, alerts: [] },
  space_weather: { health: { kp: fresh } },
  synoptic: { grid_state: "fresh" },
});

test("pressure changes keep model thresholds separate from official alerts", () => {
  const d = data();
  d.weather.health.model = fresh;
  for (const [change, rapid] of [[-3, false], [-5.9, false], [-6, true]]) {
    d.weather.current = { baro_trend_3h: change };
    assert.deepEqual(modelPressureDrop(d, now), {change, rapid});
    assert.equal(alertStatus(d, now).label, "CLEAR");
  }
  for (const change of [-2.9, 0, 4, null, NaN, -Infinity]) {
    d.weather.current = { baro_trend_3h: change };
    assert.equal(modelPressureDrop(d, now), null);
  }
});

test("pressure signal stops when the model expires or a packet is open", () => {
  const d = data();
  d.weather.current = { baro_trend_3h: -7 };
  assert.equal(modelPressureDrop(d, now), null);
  d.weather.health.model = fresh;
  assert.equal(modelPressureDrop(d, now + 1), null);
  d.hf_rx_meta = { active: true };
  assert.equal(modelPressureDrop(d, now), null);
});

test("only a verified and unexpired empty alert feed is clear", () => {
  const d = data();
  assert.equal(alertStatus(d, now, true).label, "RECHECK");
  d.weather.alerts.push({expires: new Date(now).toISOString()});
  assert.equal(alertStatus(d, now).label, "RECHECK");
  d.weather.alerts = [];
  assert.equal(alertStatus(d, now).clear, true);
  assert.equal(alertStatus(d, now + 1).label, "STALE");
  delete d.weather.health.alerts;
  assert.equal(alertStatus(d, now).label, "UNKNOWN");
  d.weather.health.alerts = { state: "unsupported" };
  assert.equal(alertStatus(d, now).clear, false);
});

test("a single failed source changes the dashboard summary", () => {
  const d = data();
  assert.equal(feedSummary(d, false, now), "LIVE");
  d.space_weather.health.kp = { state: "unavailable" };
  assert.equal(feedSummary(d, false, now), "PARTIAL");
  assert.equal(feedSummary(d, false, now + 1), "STALE");
  assert.equal(feedSummary(d, true, now), "SYNC FAILED");
});

test("packet identity takes precedence over live status", () => {
  for (const [origin, label] of [["simulation", "SIMULATED"], ["local_gfs", "LOCAL GFS"], ["import", "IMPORTED"]]) {
    const d = { ...data(), hf_rx_meta: { active: true, origin } };
    assert.equal(feedSummary(d, false, now), label);
    assert.equal(alertStatus(d, now).clear, false);
  }
});

test("an expired advisory invalidates an earlier favorable marine rating", () => {
  const d = data();
  d.marine = { available: true, wave_health: fresh, safety: { rating: "GO" } };
  assert.equal(marineSafety(d, now).rating, "GO");
  d.weather.health.alerts = { state: "unavailable" };
  assert.equal(marineSafety(d, now).rating, "INSUFFICIENT DATA");
  d.marine.safety.rating = "NO-GO";
  assert.equal(marineSafety(d, now).rating, "NO-GO");
});
