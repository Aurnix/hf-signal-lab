import assert from "node:assert/strict";
import test from "node:test";
import { practiceGrids, practiceReply, viewHint } from "../src/firstRun.ts";

test("quick start keeps a same-grid WX2 distinct from Home and a simulated sensor", () => {
  for (const source of ["LOCAL WX", "LOCAL GFS", "IMPORTED", "HF-RX", "SIMULATED"]) {
    const hint = viewHint(true, source, "CM96bo", "CM96bo");
    assert.match(hint, /paused/);
    assert.equal(hint.includes("simulated"), source === "SIMULATED");
  }
  assert.match(viewHint(false, "PWS SIM", "CM96bo", "CM96bo"), /personal weather station/);
  assert.match(viewHint(false, "STALE", "CM96bo", "FN42"), /another grid/);
  assert.match(viewHint(false, "INIT", "CM96bo", "CM96bo"), /loading/);
});

test("one-minute practice request fits only on the coarse grid after reserving ten seconds", () => {
  const replies = practiceGrids.map(practiceReply);
  assert.deepEqual(replies.map(r => r.fits), [false, false, true]);
  assert.deepEqual(replies.map(r => r.seconds), [146, 62, 40]);
  assert.ok(replies[1].seconds - replies[1].reserve < replies[1].limit);
});
