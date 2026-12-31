import assert from "node:assert/strict";
import test from "node:test";
import { arrivalStats, batteryLabel, stationState, surfaceFields } from "../src/pwsHealth.ts";

test("sensor age includes the observation cutoff and future clock tolerance", () => {
  const received_at = "2026-12-31T18:00:00Z";
  const now = Date.parse(received_at);
  assert.equal(stationState(null, now), "No report");
  assert.equal(stationState({ received_at }, now + 599999), "Recent");
  assert.equal(stationState({ received_at }, now + 600000), "Stale");
  assert.equal(stationState({ received_at, observed_at: "2026-12-31T17:45:00Z" }, now), "Stale");
  assert.equal(stationState({ received_at }, now - 301000), "Check clock");
});

test("zero readings and raw battery codes are preserved", () => {
  assert.deepEqual(surfaceFields({ temp_c: 0, humidity: 0, wind_kt: 0 }).map(f => f.present),
    [true, true, false, true]);
  assert.equal(batteryLabel({}), "Not reported");
  assert.equal(batteryLabel({ battery: { battout: 0, battery_v: 3.4 } }), "battout 0 · 3.4 V");
});

test("arrival gaps exclude unknown minutes and current partial minute", () => {
  assert.deepEqual(arrivalStats([null, null, null, 2, 0, 0, 3, 0, 0, 0]), { count: 5, longest: 2 });
});
