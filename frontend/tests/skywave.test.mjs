import test from "node:test";
import assert from "node:assert/strict";
import { optimizeRequest, replyBytes } from "../src/airtime.ts";
import { burstTiming, toSample } from "../src/fireball.ts";

const box = {lat_min:33, lat_max:49, lon_min:-90, lon_max:-66};
const fields = ["PRMSL","WIND","TMP"];
const input = {resolution:0.5, hours:[0,6,12,24,48,72]};

test("smart fit refines the grid with spare capacity and preserves fields", () => {
  const plan = optimizeRequest(box,input,fields,200000,"balanced");
  assert.deepEqual(plan.area,box);
  assert.deepEqual(plan.hours,input.hours);
  assert.equal(plan.resolution,.25);
  assert.equal(plan.bytes,replyBytes(box,.25,6,fields));
});

test("smart fit honors area, detail and lead locks without exceeding budget", () => {
  for (const priority of ["balanced","area","detail","hours"]) {
    const result = optimizeRequest(box,input,fields,3200,priority);
    assert.ok(result.bytes <= 3200);
    assert.equal(result.bytes,replyBytes(result.area,result.resolution,result.hours.length,fields));
    if (priority === "area") assert.deepEqual(result.area,box);
    if (priority === "hours") assert.deepEqual(result.hours,input.hours);
    if (priority === "detail") assert.ok(result.resolution <= input.resolution);
    if (result.hours.length > 1) assert.equal(result.hours.at(-1),72);
    assert.equal(optimizeRequest(box,input,fields,20,priority),null);
  }
});

test("smart fit crops on the Pacific and keeps the center on the date line", () => {
  const pacific = {...box,lon_min:165,lon_max:-165};
  const plan = optimizeRequest(pacific,input,fields,4100,"hours");
  assert.ok(plan.span < 100);
  assert.ok(plan.area.lon_min > 165);
  assert.equal(plan.area.lon_min,-plan.area.lon_max);
  assert.equal(plan.area.lat_min + plan.area.lat_max,82);
  assert.equal(plan.hours.length,6);
});

test("session timing matches traced 2.4 kHz bursts and abstains on ambiguous trials", () => {
  const trial = {burst:1,bursts:3,controls:2,crc:"476D2E30",seconds:16.56,app_bytes:935,snr_db:10,mcs:[5,6,6]};
  const split = burstTiming(trial);
  assert.ok(Math.abs(split.data-3.175)<.001);
  assert.ok(Math.abs(split.controls-10.64)<.001);
  assert.equal(split.turns,2.75);
  assert.match(toSample(trial).source,/burst 1/);
  assert.ok(burstTiming({...trial,burst:3,bursts:1,mcs:[6],seconds:12.31}));
  assert.equal(burstTiming({...trial,seconds:20}),null);
  assert.equal(burstTiming({...trial,crc:""}),null);
  assert.equal(burstTiming({...trial,mcs:[1,2,3]}),null);
});
