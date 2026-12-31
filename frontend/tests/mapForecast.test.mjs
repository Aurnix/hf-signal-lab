import assert from "node:assert/strict";
import test from "node:test";
import {
  HOUR, acceptsFrame, chartTime, frameHours, imageCurrent, inBounds, layerEnabled,
  layerLock, matchesPoint, modelRun, nearestHour, normalizeLon, presetLayers,
  presets, radarHistory, utc,
} from "../src/mapForecast.ts";

const frame = {
  forecast_hour: 12, valid_time: "2026-12-31T12:00Z",
  available_fhrs: [0, 6, 12, 18, 24, 48], wind_barbs: [{}],
};

test("station and map leads use different origins but match by UTC", () => {
  const run = modelRun(frame);
  const stationStart = chartTime("2026-12-30T22:00", -8 * 3600);
  assert.equal(stationStart, run + 6 * HOUR);
  assert.equal(nearestHour(frameHours(frame), run, stationStart + 6 * HOUR), 12);
  assert.equal(utc(stationStart + 6 * HOUR), "12-31 12:00Z");
  assert.equal(utc(stationStart + 12 * HOUR), "12-31 18:00Z");
});

test("explicit zones override station offsets, including date rollovers", () => {
  const target = chartTime("2027-01-01T01:30", 19800);
  assert.equal(utc(target), "12-31 20:00Z");
  assert.equal(chartTime("2027-01-01T01:30+05:30", -28800), target);
  assert.equal(chartTime("2026-12-31T20:00Z", 19800), target);
  for (const time of [undefined, null, "", "no time", "2026-12-31"]) {
    assert.ok(Number.isNaN(chartTime(time)));
  }
});

test("regional and global steps are sorted, unique, and limited to the model horizon", () => {
  const hours = frameHours({ ...frame, hrrr_available_fhrs: [9, 3, 6, -1, 300, 1.5] });
  assert.deepEqual(hours, [0, 3, 6, 9, 12, 18, 24, 48]);
  const run = modelRun(frame);
  assert.equal(nearestHour(hours, run, run + 15 * HOUR), 12);
  assert.equal(nearestHour(hours, run, run + 16 * HOUR), 18);
  for (const target of [NaN, run - HOUR, run + 49 * HOUR]) {
    assert.equal(nearestHour(hours, run, target), null);
  }
  assert.equal(nearestHour(hours, modelRun(null), run), null);
});

test("a current fallback or an empty response cannot stand in for a future frame", () => {
  assert.ok(acceptsFrame(frame, 12));
  assert.ok(acceptsFrame({ isobars: [{}] }, 0));
  for (const patch of [{ forecast_hour: 0 }, { forecast_hour: undefined },
    { valid_time: "" }, { grid_state: "unavailable" }, { wind_barbs: [] }]) {
    assert.equal(acceptsFrame({ ...frame, ...patch }, 12), false);
  }
});

test("the station sample must match both the lead and the model cycle", () => {
  const pt = { fhr: 12, valid_time: "2026-12-31T12:00:00+00:00" };
  assert.ok(matchesPoint({ ...frame, qth_forecast: pt }));
  assert.equal(matchesPoint({ ...frame, qth_forecast: { ...pt, fhr: 6 } }), false);
  assert.equal(matchesPoint({ ...frame, qth_forecast: { ...pt, valid_time: "2026-12-31T18:00Z" } }), false);
  assert.equal(matchesPoint(null), false);
});

test("packet, offline, and forecast locks preserve a custom layer selection", () => {
  const original = Object.freeze({ radar: true, metar_pins: true, offline_map: true });
  const marine = presetLayers(original, presets.Marine);
  assert.ok(marine.offline_map && marine.buoys && marine.isobars);
  assert.equal(marine.radar, false);
  assert.ok(layerEnabled(original, "hf_rx"));
  assert.ok(layerLock("offline_map", true, false, true));
  assert.ok(layerLock("radar", false, false, true));
  for (const key of ["radar", "sat_ir", "metar_pins", "buoys"]) {
    assert.ok(layerLock(key, true, false, false));
    assert.ok(layerLock(key, false, true, false));
    assert.equal(layerLock(key, false, false, false), "");
  }
  assert.equal(layerLock("grayline", false, true, false), "");
});

test("radar needs a fresh observation before history or nowcasts can be shown", () => {
  const now = modelRun(frame);
  const past = minutes => ({ kind: "past", time: now / 1000 - minutes * 60 });
  const prediction = { ...past(-20), kind: "nowcast" };
  assert.deepEqual(radarHistory([past(40), prediction], now), []);
  assert.deepEqual(radarHistory([prediction, past(5), past(160), past(80)], now),
    [past(80), past(5), prediction]);
  assert.equal(imageCurrent(prediction.time, now, 90), false);
  assert.equal(imageCurrent(past(91).time, now, 90), false);
});

test("arctic grid sampling supports wrapped and unwrapped antimeridian bounds", () => {
  assert.equal(normalizeLon(181), -179);
  for (const lon_max of [-170, 190]) {
    const bounds = { lat_min: 70, lat_max: 86, lon_min: 170, lon_max };
    assert.ok(inBounds(bounds, 84, -179));
    assert.ok(inBounds(bounds, 84, 175));
    assert.equal(inBounds(bounds, 84, 0), false);
    assert.equal(inBounds(bounds, 64, 180), false);
  }
});
