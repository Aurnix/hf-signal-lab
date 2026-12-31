import assert from "node:assert/strict";
import test from "node:test";
import { byteLimit, fitOptions, replyBytes, secondsFor } from "../src/airtime.ts";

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
