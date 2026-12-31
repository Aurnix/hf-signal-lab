import assert from "node:assert/strict";
import test from "node:test";
import { HOUR, defaultHours } from "../src/mapForecast.ts";
import { currentReview, homeKey, inspectRun, newReview, restoreReview, stagesRegional } from "../src/mission.ts";

const cycle = "2026-12-31T18:00:00Z";
const start = Date.parse(cycle);
function inventory(cached = defaultHours) {
  return {
    gfs_runs: [{ cycle_utc: cycle, cached_fhrs: cached }],
    gfs_cycle_utc: cycle,
    hrrr_runs: [{ cycle_utc: cycle, cached_fhrs: [0, 6] }],
    hrrr_cycle_utc: cycle,
  };
}

test("departure windows include run age and the first frame through the end, including across midnight", () => {
  const exact = inspectRun("gfs", inventory(), start + 6 * HOUR, 12);
  assert.deepEqual(exact.lead, [0, 6, 12, 18]);
  assert.equal(exact.end, Date.parse("2027-01-01T12:00:00Z"));
  const after = inspectRun("gfs", inventory(), start + 6 * HOUR + 1, 12);
  assert.deepEqual(after.lead, [0, 6, 12, 18, 24]);
  assert.equal(after.state, "Frames on disk");
  assert.equal(inspectRun("gfs", inventory(), start + HOUR, 48).end, start + 72 * HOUR);
});

test("a gap or missing cold-start frame stays missing regardless of previous runs and coverage score", () => {
  const partial = inventory([6, 18, 24]);
  partial.gfs_runs.push({ cycle_utc: "2026-12-31T12:00:00Z", cached_fhrs: defaultHours });
  partial.ready_score_pct = 100;
  partial.gfs_cached_fhrs = defaultHours;
  const result = inspectRun("gfs", partial, start + 2 * HOUR, 12);
  assert.equal(result.state, "Missing frames");
  assert.deepEqual(result.missing, [0, 12]);
});

test("old, future, missing, mismatched or legacy runs cannot read as covered", () => {
  const read = (data, age) => inspectRun("gfs", data, start + age * HOUR, 24).state;
  assert.equal(read(null, 0), "Unknown run");
  assert.equal(read({ gfs_cached_fhrs: defaultHours }, 0), "Unknown run");
  assert.equal(read({ gfs_runs: [] }, 0), "No run");
  assert.equal(read({ ...inventory(), gfs_cycle_utc: "bad" }, 1), "Unknown run");
  assert.equal(read(inventory(), -1), "Future run");
  assert.equal(read(inventory(), 12), "Stale run");
  assert.equal(read(inventory(), 49), "Window too long");
});

test("HRRR is a regional supplement with its own age limit and two staging leads", () => {
  assert.equal(stagesRegional({ lat: 36.6, lon: -121.9 }), true);
  assert.equal(stagesRegional({ lat: 21.3, lon: -157.8 }), false);
  assert.equal(stagesRegional({ lat: 23.05, lon: -106 }), false);
  const result = inspectRun("hrrr", inventory(), start + 6 * HOUR, 48);
  assert.deepEqual(result.lead, [0,6]);
  assert.equal(result.state, "Stale run");
});

test("checks are local to one Home and file set and expire even if the tab remains open", () => {
  const location = { id: "a", grid: "CM96bo", lat: 36.62, lon: -121.92 };
  const id = homeKey(location);
  const stored = { ...newReview(id, 24), checked: [0,2], run: cycle, started: start };
  const restored = restoreReview(JSON.stringify(stored), id);
  assert.deepEqual(currentReview(restored, cycle, start + HOUR).checked, [0,2]);
  assert.deepEqual(currentReview(restored, cycle, start + 6 * HOUR).checked, []);
  assert.deepEqual(currentReview(restored, cycle, start - 1).checked, []);
  assert.deepEqual(currentReview(restored, "changed", start).checked, []);
  assert.deepEqual(restoreReview(JSON.stringify(stored), homeKey({ ...location, lat: 36.621 })).checked, []);
  assert.deepEqual(restoreReview("broken", id), newReview(id));
  assert.deepEqual(restoreReview(JSON.stringify({ ...stored, checked: [99] }), id), newReview(id));
});
