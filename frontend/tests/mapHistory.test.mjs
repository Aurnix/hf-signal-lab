import assert from "node:assert/strict";
import test from "node:test";
import { historyFrames, historyStations, historyHours, labelLocations, readArchive, replayHours } from "../src/mapHistory.ts";

const now = Date.parse("2027-01-01T00:30Z");
test("replay steps from 07Z observations to the 12Z forecast on a 00Z cycle", () => {
  const leads = [0,6,12,18,24,36,48,72];
  const cycle = Date.parse("2026-12-31T00:00Z");
  const opened = Date.parse("2026-12-31T08:40Z");
  assert.deepEqual(replayHours(leads, cycle, opened), [...historyHours,12,18,24,36,48,72]);
  assert.deepEqual(replayHours(leads, NaN, opened), historyHours);
  assert.deepEqual(replayHours(leads, cycle, cycle + 72 * 3600000), historyHours);
  assert.equal(replayHours(leads, cycle, cycle + 6 * 3600000)[24], 12);
});
test("clustered airport labels have no overlaps and offscreen airports have no labels", () => {
  const points = [0,1,2,3,4,-500].map(dx => ({x: 300 + dx, y: 135}));
  const boxes = labelLocations(points, 600, 270, 42);
  assert.equal(boxes.at(-1), null);
  assert.ok(boxes.filter(Boolean).length >= 4);
  for (const box of boxes.filter(Boolean)) {
    assert.equal(boxes.filter(b => b && Math.abs(b.x-box.x) < 114 && Math.abs(b.y-box.y) < 40).length, 1);
  }
});
const anchor = (now - 1800000) / 1000;
const report = (minutes, icao = "KUNV") => ({
  time: anchor + minutes * 60, icao, temp_c: 0, wind_kt: null, slp_hpa: null, lat: 40, lon: -77,
});

test("hourly replay keeps only the latest observation at each station and leaves missing hours empty", () => {
  const a = { fetched_at: now/1000, reports: [report(-16), report(-60), report(-10,"KBOS"),
    report(-1440), report(-1441), report(0), report(2)] };
  const frames = historyFrames(a);
  assert.equal(frames.length, 24);
  assert.equal(frames[0].start, Date.parse("2026-12-31T00:00Z"));
  assert.deepEqual(frames[0].reports, [report(-1440)]);
  assert.deepEqual(frames.at(-1).reports, [report(-16), report(-10,"KBOS")]);
  assert.ok(frames.slice(1,-1).every(f => f.reports.length === 0));
});

test("a saved archive retains its original time axis offline and rejects malformed stored values", () => {
  const a = { fetched_at: now/1000, reports: [report(-15), report(31), {...report(-15), lat: 100}, null] };
  const old = readArchive(a, now + 7 * 86400000);
  assert.deepEqual(historyFrames(old).at(-1).reports, [report(-15)]);
  assert.equal(readArchive(a, now - 3600000), null);
  assert.equal(readArchive({ ...a, reports: [null] }, now), null);
  assert.equal(readArchive(null, now), null);
});

test("history uses up to five nearby airports across the date line, with the chosen station first", () => {
  const location = { lat: 10, lon: 179.9, icao: "ABCD" };
  const pins = [[11,-179],[9,179],[11,179],[9,-179],[11.5,-179],[11,0]]
    .map(([lat,lon], i) => ({lat, lon, icao:"AAA"+i}));
  const ids = historyStations(location, pins);
  assert.equal(ids[0], "ABCD");
  assert.deepEqual(ids.slice(1).sort(), ["AAA0","AAA1","AAA2","AAA3"]);
  assert.deepEqual(historyStations({ ...location, icao:null }, [], "KUNV"), ["KUNV"]);
});
