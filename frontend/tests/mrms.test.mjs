import test from "node:test";
import assert from "node:assert/strict";
import { colorTable, palettes, inMrms, radarTimes, sampleMrms, grid, savedPalette, savePalette } from "../src/mrms.ts";

test("MRMS uses north-to-south rows and accepts wrapped MapLibre longitudes", () => {
  assert.equal(inMrms(40, -78), true);
  assert.equal(inMrms(40, 282), true);
  assert.equal(inMrms(64, -148), false);
  assert.equal(inMrms(35, -60), false);
  const scan = { bytes: new Uint8Array(grid.width * grid.height) };
  scan.bytes[1] = 1;
  scan.bytes[grid.width] = 135;
  scan.bytes[scan.bytes.length - 1] = 164;
  assert.equal(sampleMrms(scan, 54.995, -129.995), "No coverage");
  assert.equal(sampleMrms(scan, 54.995, -129.985), "No echo");
  assert.equal(sampleMrms(scan, 54.985, 230.005), "35.5 dBZ");
  assert.equal(sampleMrms(scan, 20.005, -60.005), "50 dBZ");
  assert.equal(sampleMrms(scan, 19.99, -60.005), "Outside grid");
});

test("legends match WebGL lookup tables including half dBZ transitions", () => {
  for (const [name, bands] of Object.entries(palettes)) {
    const table = colorTable(name);
    assert.equal(table.length, 1024);
    for (let code = 0; code < 256; code++) {
      const band = bands.findLast(([low]) => (code - 64) / 2 >= low);
      const rgba = table.slice(code * 4, code * 4 + 4);
      if (band) {
        assert.equal("#" + Buffer.from(rgba.slice(0, 3)).toString("hex"), band[1]);
        assert.ok(rgba[3] > 0);
      } else assert.equal(rgba[3], 0);
    }
  }
});

test("empty, future and stale radar fall back, while past scans remain playable on a live feed", () => {
  const now = 10000;
  const index = { times: [6300, 6400, 8800, 9400], max_age_s: 600 };
  assert.deepEqual(radarTimes(index, now), [6400, 8800, 9400]);
  assert.deepEqual(radarTimes(index, now + 1), []);
  assert.deepEqual(radarTimes({ ...index, times: [now + 61] }, now), []);
  assert.deepEqual(radarTimes(null, now), []);
});

test("aviation is the default and palette preferences survive reloading", () => {
  let value = "invalid";
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem() { return value; }, setItem(_, v) { value = v; },
  } });
  try {
    assert.equal(savedPalette(), "Aviation");
    savePalette("Spectrum");
    assert.equal(savedPalette(), "Spectrum");
  } finally {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else delete globalThis.localStorage;
  }
});
