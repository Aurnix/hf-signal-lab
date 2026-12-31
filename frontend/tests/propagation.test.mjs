import assert from "node:assert/strict";
import test from "node:test";
import { bandDay, bestTime, dxSite, HF_BANDS, HOUR, latLonToMaidenhead, pathHour, plannerInputs, routeFor } from "../src/propagation.ts";

const start = Date.parse("2026-12-31T19:37Z");
const home = dxSite("", "FN10bt");
const japan = dxSite("jmh", "");
const quiet = {sfi: 120, kp: 2, flare: false};

test("DX presets retain precise coordinates and grid entries use Maidenhead centers", () => {
  assert.equal(japan.lon, 139.65);
  assert.equal(dxSite("nmf", "pm95UQ").grid, "PM95uq");
  assert.equal(dxSite("nmf", "FN42").lat, 42.5);
  assert.equal(dxSite("nmf", "PN7"), null);
  for (const point of [home, japan, {lat: 89.999,lon:-179.999}]) {
    const grid = latLonToMaidenhead(point.lat, point.lon);
    const roundtrip = dxSite("", grid);
    assert.ok(Math.abs(roundtrip.lat - point.lat) <= 1/48);
    assert.ok(Math.abs(roundtrip.lon - point.lon) <= 1/24);
  }
});

test("short and long paths follow complementary arcs across the dateline", () => {
  const a = {lat:0, lon:170}, b = {lat:0, lon:-170};
  const sp = routeFor(a,b), lp = routeFor(a,b,true);
  assert.ok(Math.abs(Math.abs(sp.point(0.5).lon) - 180) < 1e-6);
  assert.ok(Math.abs(lp.point(0.5).lon) < 1e-6);
  assert.ok(Math.abs(sp.distKm + lp.distKm - 6371 * 2 * Math.PI) < 1e-6);
  assert.equal(sp.bearing, 90);
  assert.equal(lp.bearing, 270);
  for (const r of [sp, lp]) {
    assert.ok(Math.abs(r.point(1).lon - b.lon) < 1e-6);
    assert.equal(r.centers.length, r.hops);
    assert.ok(r.distKm / r.hops <= 3500);
  }
});

test("no ranking for local or antipodal paths", () => {
  const startPoint = {lat:90, lon:0};
  for (const to of [{lat:89.9, lon:0}, {lat:-90, lon:0}, startPoint]) {
    const route = routeFor(startPoint, to);
    assert.ok(route.issue);
    assert.deepEqual(bandDay(route, start, quiet), []);
  }
});

test("UTC matrix crosses year boundaries and offers only in-range picks", () => {
  const route = routeFor(home, dxSite("wwv", ""));
  const hours = bandDay(route, start, quiet);
  assert.equal(hours.length, 24);
  assert.equal(hours[1].time, Date.parse("2026-12-31T20:00Z"));
  assert.equal(hours[23].time, Date.parse("2027-01-01T18:00Z"));
  assert.deepEqual(hours[0], pathHour(route,start,quiet));
  assert.ok(new Set(hours.map(h => h.best)).size > 1);
  for (const h of hours) {
    assert.equal(h.bands.length, 10);
    for (const cell of h.bands) {
      assert.equal(cell.fit === 0, cell.mhz > h.muf);
    }
    if (h.best >= 0) assert.ok(h.bands[h.best].fit >= 2);
  }
  for (const [row] of HF_BANDS.entries()) {
    const peak = bestTime(hours, row);
    if (peak < 0) assert.ok(hours.every(h => h.bands[row].fit < 2));
    else assert.equal(hours[peak].bands[row].score, Math.max(...hours.map(h => h.bands[row].score)));
  }
  assert.equal(bestTime(hours,0), -1);
});

test("each hop limits the path and a storm reduces estimated ceiling", () => {
  const route = routeFor(home,japan);
  const reverse = routeFor(japan,home);
  const daylight = bandDay(route,start,quiet);
  assert.ok(route.hops > 1);
  assert.ok(new Set(daylight.map(h => h.limitingHop)).size > 1);
  for (const h of daylight) {
    assert.equal(h.muf, pathHour(reverse,h.time,quiet).muf);
    assert.ok(h.muf > pathHour(route,h.time,{...quiet,kp:7}).muf);
    assert.ok(h.muf < pathHour(route,h.time,{...quiet,sfi:150}).muf);
  }
});

test("an elevated X-ray sample is never projected into future hours", () => {
  const route = routeFor(home, dxSite("wwv", ""));
  const normal = bandDay(route, start, quiet);
  const elevated = bandDay(route, start, {...quiet,flare:true});
  assert.notDeepEqual(normal[0], elevated[0]);
  assert.deepEqual(normal.slice(1),elevated.slice(1));
});

test("SWPC freshness, zero Kp, packet origin and missing inputs stay distinct", () => {
  const health = {state:"fresh", expires_at:new Date(start + HOUR).toISOString()};
  const swx = {sfi:120,kp:0,xray_flux:1e-4,health:{sfi:health,kp:health,xray:health}};
  assert.deepEqual(plannerInputs(swx,null,start).values, {sfi:120,kp:0,flare:true});
  assert.equal(plannerInputs(swx,null,start+HOUR).values, null);
  assert.equal(plannerInputs(undefined,null,start).values, null);
  for (const invalid of [{sfi:0},{kp:null},{kp:10},{kp:NaN}])
    assert.equal(plannerInputs({...swx,...invalid},null,start).values,null);
  const packet = plannerInputs(swx,{active:true,origin:"simulation"},start);
  assert.match(packet.label, /SIMULATED/);
  assert.equal(packet.values.flare,false);
  assert.equal(plannerInputs({...swx, xray_flux:null},null,start).values.flare,false);
});
