import assert from "node:assert/strict";
import test from "node:test";
import { dayCaption, forecastSymbol, stationDate } from "../src/weatherSymbol.ts";

test("daily provider codes map to symbols, including ice, rime, hail and mixed sky", () => {
  for (const [kind, codes] of Object.entries({
    sun: [0], mostlyClear: [1], partlyCloudy: [2], cloud: [3],
    fog: [45], rime: [48], drizzle: [51, 53, 55], ice: [56, 57, 66, 67],
    rain: [61, 63, 65], snow: [71, 73, 75, 77], showers: [80, 81, 82],
    snowShowers: [85, 86], storm: [95], hail: [96, 99],
  })) {
    for (const code of codes) {
      const symbol = forecastSymbol(code);
      assert.equal(symbol.kind, kind);
      assert.equal(forecastSymbol(null, symbol.abbr), symbol);
      assert.ok(symbol.label && symbol.compact);
    }
  }
  assert.equal(forecastSymbol(65, "CLR").label, "Heavy rain");
  assert.equal(forecastSymbol(undefined, " fzra+ ").label, "Heavy freezing rain");
});

test("missing and unknown conditions do not imply clear skies", () => {
  for (const code of [null, undefined, -1, 999, NaN, "", "0"]) {
    assert.equal(forecastSymbol(code, "UNK").kind, "unknown");
  }
  assert.equal(forecastSymbol(-1, "CLR").kind, "unknown");
  assert.equal(forecastSymbol(0).kind, "sun");
});

test("a cached week can cross midnight before the browser or after it", () => {
  const instant = Date.parse("2027-01-01T06:00Z");
  const west = stationDate(instant, "America/Los_Angeles", 0);
  const east = stationDate(instant, "America/New_York");
  assert.equal(west, "2026-12-31");
  assert.equal(east, "2027-01-01");
  assert.equal(dayCaption("2026-12-31", west), "Today");
  assert.equal(dayCaption("2026-12-31", east), "Thu");
  assert.equal(dayCaption("2027-01-01", east), "Today");
});

test("unknown station dates fall back to weekdays and valid provided offsets", () => {
  const instant = Date.parse("2026-12-31T18:30Z");
  assert.equal(stationDate(instant, "auto", 19800), "2027-01-01");
  assert.equal(stationDate(instant, null, 0), "2026-12-31");
  assert.equal(stationDate(instant, "auto"), null);
  assert.equal(dayCaption("2026-12-31", null), "Thu");
  assert.equal(dayCaption("2026-02-30", null), "—");
});
