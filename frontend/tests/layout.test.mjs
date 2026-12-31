import assert from "node:assert/strict";
import test from "node:test";
import { geometry, presets, restoreLayout, standard, weatherLayout } from "../src/layout.ts";

test("Easy mode and temporary dividers leave the full layout and waterfall intact", () => {
  const saved = Object.freeze({ ...presets.Radio, split: 67, left: 325 });
  const sizes = { right: 355, split: 44 };
  assert.deepEqual(weatherLayout(saved, true, {}), presets.Forecast);
  const easy = weatherLayout(saved, true, sizes);
  assert.equal(easy.dock, "hidden");
  assert.equal(easy.split, 44);
  for (const width of [1180, 1280, 1560]) {
    const desk = geometry(easy, width, false);
    assert.equal(desk.directory, false);
    assert.equal(desk.conditions, true);
    assert.equal(desk.right, 355);
    assert.equal(geometry(easy, width, true).right, 0);
  }
  assert.equal(weatherLayout(saved, false, sizes), saved);
  assert.equal(saved.dock, "expanded");
});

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
