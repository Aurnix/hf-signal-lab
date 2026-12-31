import test from "node:test";
import assert from "node:assert/strict";
import { findEntries, readBook, samePoint, site, writeBook } from "../src/notebook.ts";

const entry = {
  id: "first", recorded: Date.parse("2026-12-31T14:05Z"),
  station: { name: "Monterey", grid: "CM96bo", lat: 36.62, lon: -121.92 },
  target: { name: "NMC Pt. Reyes", grid: "CM88mb", lat: 38.07, lon: -122.95 },
  kind: "Heard", label: "Local coast", notes: "Weak signal", band: "20m USB",
};
function memory(raw = null) {
  return { getItem: () => raw, setItem: (_, value) => { raw = value; } };
}

test("notebook preserves preset coordinates and UTC time across saves, edits and removal", () => {
  const storage = memory();
  const saved = writeBook(readBook(storage), [entry], storage);
  assert.deepEqual(readBook(storage).entries, [entry]);
  const edited = writeBook(saved, [{ ...entry, notes: "Later attempt" }], storage);
  assert.equal(edited.entries[0].recorded, entry.recorded);
  assert.equal(samePoint(readBook(storage).entries[0].target, entry.target), true);
  assert.equal(samePoint(entry.target, { ...entry.target, lon: -123 }), false);
  assert.deepEqual(site({ ...entry.station, config: "skip" }), entry.station);
  writeBook(edited, [], storage);
  assert.deepEqual(readBook(storage).entries, []);
});

test("search is case-insensitive across both ends, callsign, type, band and notes", () => {
  for (const query of ["cm88MB", " Monterey ", "nmc", "Coast", "heard", "usb", "signal"]) {
    assert.deepEqual(findEntries([entry], query), [entry]);
  }
  assert.deepEqual(findEntries([entry], "other"), []);
});

test("broken data and duplicate ids are isolated without overwriting the original", () => {
  for (const raw of ["[","null","{}",JSON.stringify([entry, null, entry, { ...entry, id: "bad", target: {} }])]) {
    const storage = memory(raw);
    const book = readBook(storage);
    assert.ok(book.error);
    assert.equal(book.entries.length, raw.includes("first") ? 1 : 0);
    assert.throws(() => writeBook(book, [], storage));
    assert.equal(storage.getItem(), raw);
  }
});

test("storage failures and stale tabs cannot report successful writes", () => {
  const denied = { getItem() { throw Error(); } };
  assert.ok(readBook(denied).error);
  const storage = memory();
  const empty = readBook(storage);
  assert.throws(() => writeBook(empty, [entry], { ...storage, setItem() { throw Error(); } }), /Could not save/);
  writeBook(empty, [entry], storage);
  assert.throws(() => writeBook(empty, [], storage), /another tab/);
  assert.deepEqual(readBook(storage).entries, [entry]);
})
