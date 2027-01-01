import test from "node:test";
import assert from "node:assert/strict";
import { attemptCounts, findEntries, readBook, recordAttempt, samePoint, site, writeBook } from "../src/notebook.ts";

const entry = {
  id: "first", recorded: Date.parse("2026-12-31T14:05Z"),
  station: { name: "Monterey", grid: "CM96bo", lat: 36.62, lon: -121.92 },
  target: { name: "NMC Pt. Reyes", grid: "CM88mb", lat: 38.07, lon: -122.95 },
  kind: "Heard", label: "Local coast", notes: "Weak signal", band: "20m USB",
};
const legacyKey = "hf-signal-lab.dx-notebook.v1";
const key = "hf-signal-lab.dx-notebook.v2";
function memory(legacy = null) {
  const data = new Map(legacy === null ? [] : [[legacyKey, legacy]]);
  return {
    getItem: name => data.get(name) ?? null,
    setItem: (name, value) => data.set(name, value),
  };
}

test("notebook preserves preset coordinates and UTC time across saves, edits and removal", () => {
  const storage = memory();
  const saved = writeBook(readBook(storage), [entry], storage);
  assert.deepEqual(readBook(storage).entries, [entry]);
  assert.equal(storage.getItem(legacyKey), null);
  assert.equal(storage.getItem(key), JSON.stringify([entry]));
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
    assert.equal(storage.getItem(legacyKey), raw);
    assert.equal(storage.getItem(key), null);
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

const plan = { ...entry, kind: "Plan", notes: "Estimate · Scenario · 20m" };
const now = Date.parse("2027-01-01T02:30Z");

test("first save copies an older notebook once, preserving both copies through rollback", () => {
  const original = JSON.stringify([plan], null, 2);
  const storage = memory(original);
  const book = readBook(storage);
  assert.deepEqual(book.entries, [plan]);
  assert.equal(storage.getItem(key), null);
  const logged = recordAttempt(plan, "Heard", "2027-01-01T02:00", "Clear", now);
  const saved = writeBook(book, [logged], storage);
  assert.equal(storage.getItem(legacyKey), original);
  assert.equal(storage.getItem(key), JSON.stringify([logged]));

  // A previous build reads and rewrites only v1, with no listening log.
  const olderEdit = JSON.stringify([{ ...plan, label: "Edited in older version" }]);
  storage.setItem(legacyKey, olderEdit);
  assert.deepEqual(readBook(storage).entries, [logged]);
  writeBook(saved, [], storage);
  assert.equal(storage.getItem(legacyKey), olderEdit);
  assert.deepEqual(readBook(storage).entries, []); // Never resurrect deleted entries.
});

test("a stale first save rejects edits from either version, even with identical bytes", () => {
  const original = JSON.stringify([plan]);
  const storage = memory(original);
  const stale = readBook(storage);
  const edit = JSON.stringify([{ ...plan, label: "Changed elsewhere" }]);
  storage.setItem(legacyKey, edit);
  assert.throws(() => writeBook(stale, [], storage), /another tab/);
  assert.equal(storage.getItem(key), null);
  assert.equal(storage.getItem(legacyKey), edit);
  const beforeCopy = readBook(storage);
  writeBook(beforeCopy, beforeCopy.entries, storage);
  assert.throws(() => writeBook(beforeCopy, [], storage), /another tab/);
  assert.equal(storage.getItem(key), edit);
});

test("failed migration leaves the original readable and a damaged current copy never falls back", () => {
  const original = JSON.stringify([plan]);
  const storage = memory(original);
  const blocked = { ...storage, setItem() { throw Error("full"); } };
  assert.throws(() => writeBook(readBook(storage), [], blocked), /Could not save/);
  assert.equal(storage.getItem(key), null);
  assert.deepEqual(readBook(storage).entries, [plan]);
  for (const broken of ["", "[", JSON.stringify([plan, null])]) {
    storage.setItem(key, broken);
    const damaged = readBook(storage);
    assert.ok(damaged.error);
    assert.throws(() => writeBook(damaged, [], storage));
    assert.equal(storage.getItem(key), broken);
    assert.equal(storage.getItem(legacyKey), original);
  }
});

test("results preserve the saved plan, sort by UTC and exclude skipped checks from attempts", () => {
  const original = structuredClone(plan);
  const skipped = recordAttempt(plan, "Skipped", "2027-01-01T02:30", "No time", now);
  assert.deepEqual(attemptCounts(skipped.attempts), { heard: 0, tried: 0, skipped: 1 });
  const heard = recordAttempt(skipped, "Heard", "2026-12-31T23:59", "  Dipole  ", now);
  const updated = recordAttempt(heard, "No reception", "2027-01-01T00:00", "", now);
  const { attempts, ...fields } = updated;
  assert.deepEqual(fields, original);
  assert.deepEqual(plan, original);
  assert.equal(skipped.attempts.length, 1);
  assert.deepEqual(attempts.map(a => a.result), ["Skipped", "No reception", "Heard"]);
  assert.deepEqual(attemptCounts(attempts), { heard: 1, tried: 2, skipped: 1 });
  assert.deepEqual(attempts[2], {
    at: Date.parse("2026-12-31T23:59Z"), band: plan.band, note: "Dipole", result: "Heard",
  });
  assert.deepEqual(findEntries([updated], "dipole"), [updated]);
  assert.deepEqual(findEntries([updated], "NO RECEPTION"), [updated]);
});

test("results belong to one plan in the original notebook and survive plan edits and reload", () => {
  const other = { ...plan, id: "other" };
  const storage = memory(JSON.stringify([plan, other]));
  const book = readBook(storage);
  const logged = recordAttempt(book.entries[0], "Heard", "2027-01-01T02:00", "Clear", now);
  const saved = writeBook(book, [logged, other], storage);
  assert.deepEqual(readBook(storage).entries, [logged, other]);
  const revised = { ...logged, band: "40m", label: "Updated" };
  writeBook(saved, [revised, other], storage);
  const reopened = readBook(storage);
  assert.equal(reopened.entries[0].attempts[0].band, "20m USB");
  assert.deepEqual(reopened.entries[1], other);
  assert.throws(() => writeBook(saved, [logged, other], storage), /another tab/);
  assert.deepEqual(readBook(storage).entries, [revised, other]);
  assert.throws(() => writeBook(reopened, [{ ...logged, kind: "Contact" }], storage));
});

test("recording requires a plan, explicit outcome, nonfuture UTC minute and bounded note", () => {
  const time = "2027-01-01T02:00";
  for (const kind of ["Heard", "Contact"])
    assert.throws(() => recordAttempt({ ...plan, kind }, "Heard", time, "", now), /plan/);
  for (const bad of ["", "2026-02-30T01:15", "2027-01-01T02:31", time + "Z", "2027-01-01T00:00-02:00"])
    assert.throws(() => recordAttempt(plan, "Heard", bad, "", now), /UTC/);
  assert.throws(() => recordAttempt(plan, "Unknown", time, "", now), /outcome/);
  assert.throws(() => recordAttempt(plan, "Heard", time, "x".repeat(281), now), /280/);
  const logged = recordAttempt(plan, "Heard", time, "OK", now);
  assert.throws(() => recordAttempt(logged, "Heard", time, " OK ", now), /already/);
});

test("invalid log data blocks writing over an existing notebook", () => {
  for (const attempts of [null, {}, [null], [{ at: now, result: "Maybe", note: "", band: "" }]]) {
    const storage = memory(JSON.stringify([{ ...plan, attempts }]));
    const original = storage.getItem(legacyKey);
    const book = readBook(storage);
    assert.ok(book.error);
    assert.throws(() => writeBook(book, [], storage));
    assert.equal(storage.getItem(legacyKey), original);
    assert.equal(storage.getItem(key), null);
  }
});
