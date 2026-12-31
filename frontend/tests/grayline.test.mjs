import test from "node:test";
import assert from "node:assert/strict";
import { compareLight, DAY, estSolarElevDeg, intervals, light, MINUTE, utcLabel } from "../src/grayline.ts";

test("civil twilight thresholds include the horizon and -6 degrees", () => {
  assert.deepEqual([-6.01, -6, 0, 0.01].map(light), ["Night", "Twilight", "Twilight", "Day"]);
  assert.deepEqual(intervals([true, false, true, true]), [{start: 0, end: 1}, {start: 2, end: 4}]);
});

test("each endpoint uses the same minute across UTC midnight and year change", () => {
  const start = Date.parse("2026-12-31T22:16Z");
  const a = { lat: 36.62, lon: -121.92 }, b = { lat: 38.07, lon: -122.95 };
  const { local, dx, shared } = compareLight(start, a, b);
  assert.equal(utcLabel(start + 104 * MINUTE), "01-01 00:00Z");
  assert.equal(utcLabel(start + DAY * MINUTE), "01-01 22:16Z");
  assert.equal(local.length, DAY + 1);
  assert.equal(dx.length, DAY + 1);
  assert.equal(shared.length, 2);
  for (let i = 0; i < DAY; i++) {
    const time = new Date(start + i * MINUTE);
    assert.equal(local[i], estSolarElevDeg(a.lat, a.lon, time));
    assert.equal(dx[i], estSolarElevDeg(b.lat, b.lon, time));
    assert.equal(shared.some(w => w.start <= i && i < w.end),
      light(local[i]) === "Twilight" && light(dx[i]) === "Twilight");
  }
});

test("opposite seasons at high latitude need no fabricated sunrise", () => {
  const result = compareLight(Date.parse("2026-06-21T00:00Z"), {lat: 85, lon: 179}, {lat: -85, lon: -179});
  assert.ok(result.local.every(v => v > 0));
  assert.ok(result.dx.every(v => v < -6));
  assert.deepEqual(result.shared, []);
  assert.deepEqual(result.localWindows, []);
  assert.deepEqual(result.dxWindows, []);
});
