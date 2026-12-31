import test from "node:test";
import assert from "node:assert/strict";
import { choices, display, presetFor, presets, fmtWind, fmtSpeed, fmtBaro, fmtTemp, fmtDepth, fmtCeiling, fmtVis, fmtDistance, normalizeUnits, windValue } from "../src/units.ts";

const mixed = {
  temperature: "°F", pressure: "inHg", wind: "m/s", visibility: "sm",
  height: "m", ceiling: "ft", distance: "km", rain: "in", snow: "cm",
};

test("all original presets round trip and an individual choice leaves the others alone", () => {
  for (const [name, bundle] of Object.entries(presets)) {
    assert.equal(presetFor(display(name)), name);
    assert.equal(normalizeUnits(name), name);
    assert.deepEqual(normalizeUnits(bundle), bundle);
  }
  assert.equal(presetFor(mixed), undefined);
  assert.deepEqual(normalizeUnits(mixed), mixed);
  assert.deepEqual(normalizeUnits({ wind: "mph", rain: "xyz" }), { ...presets.imperial, wind: "mph" });
  assert.equal(normalizeUnits("unknown"), "imperial");
});

test("mixed units convert single-source packets and preserve missing and zero readings", () => {
  assert.equal(fmtTemp(null, 0, mixed), "32°F");
  assert.equal(fmtTemp(14, null, "metric"), "-10.0°C");
  assert.equal(fmtBaro(1013.25, null, mixed), "29.92 inHg");
  assert.equal(fmtVis(null, 1.609344, mixed), "1.0 sm");
  assert.equal(fmtVis(null, 1.852, { ...mixed, visibility: "nm" }), "1.0 nm");
  assert.equal(fmtDistance(1.852, mixed), "1.9 km");
  assert.equal(fmtDistance(1.852, "aviation"), "1.0 nm");
  assert.equal(fmtDistance(1.609344, { ...mixed, distance: "mi" }), "1.0 mi");
  assert.equal(fmtCeiling(100, mixed), "100 ft");
  assert.equal(fmtCeiling(100, "metric"), "30 m");
  assert.equal(fmtDepth(25.4, "rain", mixed), "1.00 in");
  assert.equal(fmtDepth(2.54, "snow", mixed), "2.5 cm");
  assert.equal(fmtDepth(2.54, "snow", { ...mixed, snow: "in" }), "1.00 in");
  assert.equal(fmtDepth(0, "rain", mixed), "0.00 in");
  assert.equal(fmtDepth(null, "snow", mixed), "—");
  assert.equal(fmtTemp(null, null, mixed), "—");
  assert.equal(fmtSpeed(NaN, mixed), "—");
});

test("wind and gusts use the selected rate and a consistent physical gust threshold", () => {
  assert.equal(fmtWind("NE", 10, 15, null, null, mixed), "NE 5.1 G7.7 m/s");
  assert.equal(fmtWind("NE", null, null, 18.52, null, { ...mixed, wind: "mph" }), "NE 12 mph");
  assert.equal(fmtWind("", 0, null, null, null, mixed), "0.0 m/s");
  for (const wind of choices.wind) {
    const units = { ...mixed, wind };
    assert.match(fmtWind("N", 5, 9, null, null, units), / G/);
    assert.doesNotMatch(fmtWind("N", 5, 7, null, null, units), / G/);
    assert.equal(windValue(0, units), 0);
  }
});
