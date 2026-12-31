import assert from "node:assert/strict";
import test from "node:test";
import { airtimeBudget, byteLimit, fitOptions, measuredBps, replyBytes, secondsFor } from "../src/airtime.ts";

const area = Object.freeze({ lat_min: 31, lat_max: 47, lon_min: -90, lon_max: -66 });
const fields = Object.freeze(["PRMSL", "WIND", "TMP"]);
const request = Object.freeze({ resolution: 0.5, hours: Object.freeze([0, 12, 24, 48]) });

test("airtime uses binary bytes and bits per second, never a padded zero for missing data", () => {
  assert.equal(secondsFor(1200, 2400), 4);
  assert.equal(secondsFor(4070, 4070), 8);
  for (const bytes of [undefined, null, 0, NaN, -1, Infinity]) assert.equal(secondsFor(bytes, 1200), null);
  assert.equal(secondsFor(1200, 0), null);
});

test("time ceilings round down to complete bytes", () => {
  assert.equal(byteLimit(1, 4070), 508);
  assert.equal(byteLimit(1, 300), 37);
  assert.equal(byteLimit(120, 2400), 36000);
  assert.equal(byteLimit(30, 0), null);
  for (const limit of [0, NaN, -1, 0.5, Infinity]) assert.equal(byteLimit(limit, 600), null);
});

test("measured payload rate is derived from a transfer including any retries", () => {
  assert.equal(measuredBps({ bytes: 625, elapsed: 12.5 }), 400);
  assert.equal(measuredBps({ bytes: 1, elapsed: 3 }), 8 / 3);
  assert.equal(airtimeBudget(100, 0, 300, { bytes: 29, elapsed: 100 }).capacity, 29);
  assert.equal(airtimeBudget(100, 0, 300, { bytes: 1, elapsed: 3 }).capacity, 33);
});

test("the reserve is subtracted once and suggestions use the adjusted budget", () => {
  const sample = { bytes: 9000, elapsed: 60 };
  const budget = airtimeBudget(120, 14, 2400, sample);
  assert.deepEqual(budget, { nominalCapacity: 36000, capacity: 15900, bps: 1200, available: 106 });
  assert.equal(secondsFor(15900, budget.bps) + 14, 120);
  assert.equal(fitOptions(area, request, fields, budget.nominalCapacity).length, 0);
  assert.deepEqual(fitOptions(area, request, fields, budget.capacity).map(o => o.bytes), [9868, 15900]);
  assert.equal(airtimeBudget(120, 14, 2400).capacity, 31800);
  assert.equal(airtimeBudget(120, 0, 2400).capacity, 36000);
});

test("a reserve that consumes the window never offers a fit", () => {
  for (const reserve of [120, 130]) {
    const budget = airtimeBudget(120, reserve, 2400);
    assert.equal(budget.available, 0);
    assert.equal(budget.capacity, 0);
    assert.deepEqual(fitOptions(area, request, fields, budget.capacity), []);
  }
});

test("invalid measurements or reserves cannot silently fall back to nominal capacity", () => {
  for (const value of [-1, NaN, Infinity, 0]) {
    assert.equal(airtimeBudget(120, 0, 1200, { bytes: value, elapsed: 6 }), null);
    assert.equal(airtimeBudget(120, 0, 1200, { bytes: 100, elapsed: value }), null);
  }
  for (const reserve of [-1, 1.1, NaN, Infinity]) assert.equal(airtimeBudget(60, reserve, 300), null);
  assert.equal(airtimeBudget(120, 0, 1200, { bytes: 0.25, elapsed: 6 }), null);
  assert.equal(airtimeBudget(120, 0, 1200, { bytes: 100, elapsed: 1e-100 }), null);
  assert.equal(airtimeBudget(0, 0, 2400), null);
});

test("alternative sizes match Saildocs provider grid and vector component math", () => {
  assert.equal(replyBytes(area, 0.5, 4, fields), 31801);
  assert.equal(replyBytes(area, 1, 4, fields), 9868);
  assert.equal(replyBytes({ lat_min: 20, lat_max: 30, lon_min: 170, lon_max: -170 },
    0.25, 6, [...fields, "WAVES"]), 118414);
  assert.equal(replyBytes({ lat_min: 0, lat_max: 2.5, lon_min: 5, lon_max: 8.5 },
    1, 2, ["TMP"]), 290);
});

test("fit offers preserve fields and selected leads, keeping the horizon when possible", () => {
  assert.deepEqual(fitOptions(area, request, fields, 15900), [
    { resolution: 1, hours: [0, 12, 24, 48], bytes: 9868 },
    { resolution: 0.5, hours: [0, 48], bytes: 15900 },
  ]);
  assert.deepEqual(fitOptions(area, { resolution: 1, hours: [48, 24] }, fields, 2467),
    [{ resolution: 1, hours: [24], bytes: 2467 }]);
  assert.deepEqual(fitOptions(area, request, fields, 31801), []);
  assert.deepEqual(fitOptions(area, request, fields, 2466), []);
});
