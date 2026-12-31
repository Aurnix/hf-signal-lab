import assert from "node:assert/strict";
import test from "node:test";
import { bulletinBody, filterBulletins, updateBulletinCache } from "../src/bulletin.ts";

const marine = { id: "H1", title: "High seas", region: "Pacific", category: "High Seas", summary: "Wind and waves" };
const space = { id: "S2", title: "Solar", region: "Global", category: "Space WX", summary: "Forecast" };
const items = [marine, space];

test("catalog matches all terms across fields and respects the selected category", () => {
  assert.deepEqual(filterBulletins(items, "ALL", "  h1  WAVE pacific "), [marine]);
  assert.deepEqual(filterBulletins(items, "SPACE WX", "wind"), []);
  assert.deepEqual(filterBulletins(items, "HIGH SEAS", ""), [marine]);
});

test("only a selected bulletin can supply copy and pop-out text, including a cached copy", () => {
  const product = { ok: true, id: "H1", body: "  Forecast\n  Wind\n", stale: true };
  assert.equal(bulletinBody("H1", product), product.body);
  assert.equal(bulletinBody("S2", product), "");
  assert.equal(bulletinBody("H1", { ...product, ok: false, error: "Offline" }), "");
  assert.equal(bulletinBody("H1", { ...product, body: " " }), "");
  assert.equal(bulletinBody("H1", null), "");
});

test("a live result without a disk copy does not create a cache badge", () => {
  const [live, other] = updateBulletinCache(items, { id: "H1", ok: true, cached: false });
  assert.equal(live.cached, false);
  assert.equal(live.cached_at, null);
  assert.equal(other, space);
  const [saved] = updateBulletinCache(items, { id: "H1", from_cache: true, fetched_at: "2026-12-31T01:00Z" });
  assert.equal(saved.cached_at, "2026-12-31T01:00Z");
});
