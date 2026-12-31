import assert from "node:assert/strict";
import test from "node:test";
import { geometry, presets, restoreLayout, standard } from "../src/layout.ts";

test("bad geometry is contained and the previous waterfall preference is honored", () => {
  assert.equal(restoreLayout("broken", "0").dock, "expanded");
  assert.deepEqual(restoreLayout(null, null), standard);
  assert.deepEqual(restoreLayout('{"dock":4,"left":false,"split":100,"right":-2}', null),
    { ...standard, split: 72, right: 280 });
});

test("map focus temporarily hides rails without changing saved choices", () => {
  const p = { ...standard, left: 322 };
  assert.equal(geometry(p, 1560, true).left, 0);
  assert.equal(geometry(p, 1560, true).right, 0);
  assert.equal(geometry(p, 1560, false).left, 322);
  assert.equal(geometry(p, 1180, false).directory, false);
});

test("presets keep a usable map down to the minimum window width", () => {
  for (const width of [1180, 1280, 1320, 1366, 1560, 1920]) {
    for (const p of Object.values(presets)) {
      const { left, right, directory, conditions } = geometry(p, width, false);
      const gaps = 9 * (Number(directory) + Number(conditions));
      assert.ok(width - 16 - gaps - left - right >= 680);
    }
  }
});
