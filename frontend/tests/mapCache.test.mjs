import assert from "node:assert/strict";
import test from "node:test";
import { RecentViews, cacheableGrid } from "../src/mapCache.ts";

test("instant view reuse is bounded and expires even on repeated hits", () => {
  const views = new RecentViews();
  for (let i = 0; i < 16; i++) views.set(String(i), i, 0);
  assert.equal(views.get("0", 110000), 0);
  views.set("16", 16, 110000);
  assert.equal(views.get("1", 110000), undefined);
  assert.equal(views.get("0", 120000), undefined);
  assert.equal(views.get("16", 120000), 16);
  views.clear();
  assert.equal(views.get("16", 120001), undefined);
});

test("do not pin temporary fallbacks or regional warmup results", () => {
  assert.ok(cacheableGrid({model: "rrfs"}, "rrfs"));
  assert.ok(cacheableGrid({model: "hrrr"}, "auto"));
  assert.ok(!cacheableGrid({model: "gfs"}, "hrrr"));
  assert.ok(!cacheableGrid({model: "gfs", hrrr_warming: true}, "auto"));
  assert.ok(!cacheableGrid({model_tier: "Open-Meteo"}, "auto"));
});
