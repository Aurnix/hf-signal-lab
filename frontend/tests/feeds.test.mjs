import assert from "node:assert/strict";
import test from "node:test";
import { alertStatus, feedSummary } from "../src/feeds.ts";

const now = Date.parse("2026-01-01T00:00:00Z");
const fresh = { state: "fresh", expires_at: new Date(now + 1).toISOString() };
const data = () => ({
  location: { name: "Test" },
  weather: { health: { alerts: fresh, surface: fresh }, alerts: [] },
  space_weather: { health: { kp: fresh } },
  synoptic: { grid_state: "fresh" },
});

test("only a verified and unexpired empty alert feed is clear", () => {
  const d = data();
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
