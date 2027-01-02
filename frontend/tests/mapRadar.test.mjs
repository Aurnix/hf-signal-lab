import assert from "node:assert/strict";
import test from "node:test";
import { hdLayer, historyLayer, radarPaint, watchRadar } from "../src/mapRadar.ts";

function fixture() {
  const listeners = new Map();
  const opacity = { [hdLayer]: 0, [historyLayer]: 0 };
  const reports = [];
  const visible = { hd: ["a", "b"], rv: ["coarse"] };
  const tiles = { coarse: "loaded", a: "loaded", b: "loading" };
  const source = name => ({
    getSource: () => name,
    getTile: key => tiles[key] && { state: tiles[key], hasData: () => tiles[key] === "loaded" },
  });
  const sourceCaches = { [hdLayer]: source("hd"), [historyLayer]: source("rv") };
  const stop = watchRadar({
    style: { sourceCaches },
    transform: { coveringTiles: id => visible[id] },
    getLayer: id => sourceCaches[id],
    setPaintProperty(id, prop, value) {
      assert.equal(prop, "raster-opacity");
      opacity[id] = value;
    },
    on: (name, fn) => listeners.set(name, fn),
    off(name, fn) {
      assert.equal(listeners.get(name), fn);
      listeners.delete(name);
    },
  }, display => reports.push(display));
  return {
    tiles, visible, reports, opacity, sourceCaches, listeners, stop,
    fire: (event, sourceId = hdLayer) => listeners.get(event)({ sourceId }),
  };
}

test("one HD tile cannot replace a complete radar image, even after a failed request", () => {
  const { tiles, opacity, reports, fire, stop, listeners } = fixture();
  assert.equal(radarPaint["raster-fade-duration"], 0);
  assert.equal(radarPaint["raster-opacity-transition"].duration, 0);
  assert.deepEqual(opacity, { [hdLayer]: 0, [historyLayer]: 0.62 });
  tiles.b = "errored";
  fire("idle");
  assert.deepEqual(reports, ["rainviewer"]);
  tiles.b = "loaded";
  fire("sourcedata", "esri-dark-base");
  assert.deepEqual(reports, ["rainviewer"]);
  fire("sourcedata");
  assert.deepEqual(opacity, { [hdLayer]: 0.68, [historyLayer]: 0 });
  assert.deepEqual(reports, ["rainviewer", "nexrad"]);
  stop();
  assert.equal(listeners.size, 0);
});

test("zoom and resize recheck the exact visible tiles, including cache hits", () => {
  const { tiles, visible, reports, opacity, fire } = fixture();
  tiles.b = "loaded";
  fire("sourcedata");
  visible.hd = ["b", "c"];
  fire("move");
  assert.deepEqual(opacity, { [hdLayer]: 0, [historyLayer]: 0.62 });
  visible.rv.push("outside");
  fire("resize");
  assert.deepEqual(opacity, { [hdLayer]: 0, [historyLayer]: 0 });
  tiles.c = "loaded";
  fire("idle");
  assert.deepEqual(reports, ["rainviewer", "nexrad", "rainviewer", "loading", "nexrad"]);
});

test("an incomplete frame with no fallback never leaves an isolated radar square", () => {
  const { sourceCaches, tiles, reports, opacity, fire } = fixture();
  delete sourceCaches[historyLayer];
  fire("move");
  assert.equal(reports.at(-1), "loading");
  tiles.b = "errored";
  fire("idle");
  assert.equal(reports.at(-1), "unavailable");
  assert.equal(opacity[hdLayer], 0);
  tiles.b = "loaded";
  fire("sourcedata");
  assert.equal(reports.at(-1), "nexrad");
});
