import test from "node:test";
import assert from "node:assert/strict";
import { createLocationSearch, emptyLocationSearch } from "../src/locationSearch.ts";

const east = { grid: "FN10bs", lat: 40.7, lon: -77.9 };
const west = { grid: "CM96bo", lat: 36.6, lon: -121.9 };

function fixture(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const requests = [], writes = [];
  let view = emptyLocationSearch;
  const lookup = query => {
    const request = Promise.withResolvers();
    requests.push({ ...request, query });
    return request.promise;
  };
  const search = createLocationSearch(lookup, next => { view = next; });
  const choose = (snapshot, row) => search.choose(snapshot, row, async item => { writes.push(item); });
  return { ...search, choose, requests, writes, view: () => view };
}

test("editing invalidates rows immediately, Enter starts one lookup, only new matches can set Home", async t => {
  const f = fixture(t);
  f.edit("FN10bs");
  t.mock.timers.tick(349);
  assert.equal(f.requests.length, 0);
  t.mock.timers.tick(1);
  f.requests[0].resolve({ results: [east] });
  await f.requests[0].promise;
  const previous = f.view();
  assert.deepEqual(previous.results, [east]);

  f.edit(" CM96bo ");
  assert.deepEqual(f.view().results, []);
  assert.equal(f.isCurrent(previous), false);
  await f.choose(previous, east);
  const pending = f.search();
  await f.search();
  t.mock.timers.tick(500);
  assert.deepEqual(f.requests.map(r => r.query), ["FN10bs", "CM96bo"]);
  await f.choose(previous, east);
  assert.deepEqual(f.writes, []);
  f.requests[1].resolve({ results: [west] });
  await pending;
  await f.choose(previous, east);
  await f.choose(f.view(), east);
  await f.choose(f.view(), west);
  assert.deepEqual(f.writes, [west]);
});

test("a late result during debounce or after A→B→A cannot replace the current lookup", async t => {
  const f = fixture(t);
  f.edit("FN10bs", true);
  f.edit("CM96bo");
  f.requests[0].resolve({ results: [east] });
  await f.requests[0].promise;
  assert.equal(f.view().phase, "waiting");
  assert.deepEqual(f.view().results, []);

  f.edit("FN10bs", true);
  f.edit("CM96bo", true);
  f.edit("FN10bs", true);
  f.requests[3].resolve({ results: [east] });
  await f.requests[3].promise;
  const latest = f.view();
  f.requests[2].reject(new Error("stale failure"));
  f.requests[1].resolve({ results: [] });
  await Promise.allSettled(f.requests.map(r => r.promise));
  assert.equal(f.view(), latest);
  assert.deepEqual(latest.results, [east]);
  assert.equal(latest.error, null);
});

test("empty and failed refreshes remove stale matches and support deliberate retry", async t => {
  const f = fixture(t);
  f.edit("FN10bs", true);
  f.requests[0].resolve({ results: [east] });
  await f.requests[0].promise;
  const previous = f.view();
  const failure = f.search();
  f.requests[1].reject(new Error("Unavailable"));
  await failure;
  assert.match(f.view().error, /Unavailable/);
  assert.deepEqual(f.view().results, []);
  await f.choose(previous, east);
  const empty = f.search();
  f.requests[2].resolve({ results: [] });
  await empty;
  assert.match(f.view().error, /No matching/);
  assert.deepEqual(f.view().results, []);
  await f.choose(previous, east);
  assert.deepEqual(f.writes, []);
});

test("clear, short input and unmount retire pending timers and responses", async t => {
  const f = fixture(t);
  f.edit("FN10bs");
  f.edit("");
  t.mock.timers.tick(500);
  assert.equal(f.requests.length, 0);
  for (const short of ["", "  x "]) {
    f.edit("CM96bo", true);
    const request = f.requests.at(-1);
    f.edit(short);
    request.resolve({ results: [west] });
    await request.promise;
    assert.deepEqual(f.view(), { ...emptyLocationSearch, query: short });
  }
  f.edit("FN10bs", true);
  const closing = f.view();
  f.cancel();
  f.requests.at(-1).resolve({ results: [east] });
  await f.requests.at(-1).promise;
  assert.equal(f.view(), closing);
  assert.equal(f.isCurrent(closing), false);
});

test("two synchronous activations write once and a failed save allows a fresh retry", async t => {
  const f = fixture(t);
  f.edit("CM96bo", true);
  f.requests[0].resolve({ results: [west] });
  await f.requests[0].promise;
  const ready = f.view();
  const first = f.choose(ready, west);
  const duplicate = f.choose(ready, west);
  await Promise.all([first, duplicate]);
  assert.deepEqual(f.writes, [west]);
  assert.equal(f.view().phase, "saving");
  f.edit("FN10bs");
  assert.equal(f.view().query, "CM96bo");

  let state;
  const retry = createLocationSearch(async () => ({ results: [west] }), next => { state = next; });
  retry.edit("CM96bo");
  await retry.search();
  await retry.choose(state, west, async () => { throw new Error("Save failed"); });
  assert.equal(state.phase, "ready");
  assert.match(state.error, /Save failed/);
  await retry.choose(state, west, async row => { f.writes.push(row); });
  assert.deepEqual(f.writes, [west, west]);
});
