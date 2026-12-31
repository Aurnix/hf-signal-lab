import assert from "node:assert/strict";
import test from "node:test";
import { afterStationUpdate, feedSummary, localComfortInputs, marineSafety, simulatedPws } from "../src/feeds.ts";
import { homeBeacon, stationView } from "../src/station.ts";

const home = Object.freeze({ id: "a", name: "Base", grid: "FN10bs", lat: 40.79, lon: -77.86 });
const remote = { id: "b", name: "Coast", grid: "CM96bo", lat: 36.617, lon: -121.917 };
const packet = { active: true, packet_id: "a", origin: "simulation" };

test("station inputs hide stale model feels-like readings even with an older backend", () => {
  for (const field of ["temp", "wind", "humidity", "dewp"]) {
    assert.equal(localComfortInputs({ sources: { [field]: "PWS:Desk" }, feels_c: 12 }), true);
  }
  assert.equal(localComfortInputs({ sources: { temp: "MODEL", baro: "PWS:Desk" } }), false);
  assert.equal(localComfortInputs(undefined), false);
});

test("clearing or disabling local fusion removes only the simulation blocker", () => {
  assert.equal(afterStationUpdate("simulation", false, true), null);
  assert.equal(afterStationUpdate("simulation", true, false), null);
  assert.equal(afterStationUpdate("simulation", true, true), "simulation");
  assert.equal(afterStationUpdate("unavailable", false, true), "unavailable");
  assert.equal(afterStationUpdate(null, false, false), null);
});

test("beacons retain Home coordinates when a remote packet is viewed", () => {
  const view = stationView(home, remote, packet);
  assert.equal(view.viewLabel, "Viewing");
  assert.equal(view.homeLabel, "Base · FN10bs");
  assert.equal(homeBeacon("TEST", home), "DE TEST QTH FN10bs (40.7900, -77.8600) SIGNAL LAB WX NODE");
  assert.equal(stationView(home, home, null).viewLabel, "Home");
  assert.equal(stationView(home, remote).atHome, false);
});

test("local archives and multiple packets for the same grid remain distinct views", () => {
  const archive = stationView(home, home, { ...packet, origin: "local_weather" });
  assert.equal(archive.atHome, false);
  assert.notEqual(archive.viewKey, stationView(home, home).viewKey);
  assert.notEqual(archive.viewKey, stationView(home, home, { ...packet, packet_id: "b" }).viewKey);
  assert.equal(stationView(home, home, { ...packet, active: false }).atHome, true);
});

test("simulated PWS data only labels the weather when fused, and never qualifies for a GO", () => {
  const now = Date.parse("2026-06-01T00:00:00Z");
  const fresh = { state: "fresh", expires_at: new Date(now + 1000).toISOString() };
  const dashboard = {
    weather: { pws: { source: "simulation" }, current: { sources: { temp: "METAR:KUNV" } },
      health: { alerts: fresh, surface: fresh } },
    space_weather: { health: {} }, synoptic: { grid_state: "fresh" },
    marine: { available: true, wave_health: fresh, safety: { rating: "GO" } },
  };
  assert.equal(simulatedPws(dashboard), false);
  assert.equal(feedSummary(dashboard, false, now), "LIVE");
  dashboard.weather.current.sources.wind = "PWS:Test";
  assert.equal(simulatedPws(dashboard), true);
  assert.equal(feedSummary(dashboard, false, now), "PWS SIM");
  assert.equal(marineSafety(dashboard, now).rating, "INSUFFICIENT DATA");
  assert.equal(feedSummary({ ...dashboard, hf_rx_meta: packet }, false, now), "SIMULATED");
  dashboard.weather.pws.source = "ecowitt_push";
  assert.equal(feedSummary(dashboard, false, now), "LIVE");
});
