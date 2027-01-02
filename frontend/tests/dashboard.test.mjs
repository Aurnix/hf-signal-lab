import assert from "node:assert/strict";
import test from "node:test";
import { readDashboard } from "../src/dashboard.ts";
import { feedSummary } from "../src/feeds.ts";

const location = {id: "home", name: "Tromsø"};
const weather = {health: {surface: {state: "fresh", expires_at: "2099-01-01T00:00:00Z"}}};
const station = {location, weather};
const remaining = {location, wx_bundle: {v2_binary: {wire_b64: "abcd"}}, space_weather: {}, synoptic: {}};
const line = data => JSON.stringify(data) + "\n";
const headers = {"Content-Type": "application/x-ndjson"};

test("station can render before maps and exports, including split UTF-8 characters", async () => {
  let source;
  const response = new Response(new ReadableStream({start(c) {source=c;}}), {headers});
  const preview = Promise.withResolvers();
  const result = readDashboard(response, preview.resolve);
  for (const byte of new TextEncoder().encode(line({station}))) source.enqueue(Uint8Array.of(byte));
  assert.deepEqual(await preview.promise,station);
  assert.equal(feedSummary(station),"PARTIAL");
  source.enqueue(new TextEncoder().encode(line({dashboard:remaining})));
  source.close();
  assert.deepEqual(await result,{...remaining,weather});
});

test("warm, coalesced and legacy dashboard responses preserve the full payload", async () => {
  const dashboard = {...remaining,weather};
  const unexpected = () => assert.fail("unexpected preview");
  assert.deepEqual(await readDashboard(Response.json(dashboard),unexpected),dashboard);
  assert.deepEqual(await readDashboard(new Response(line({dashboard}),{headers}),unexpected),dashboard);
  assert.deepEqual(await readDashboard(new Response(line({station})+line({dashboard:remaining}),{headers}),()=>{}),dashboard);
});

test("incomplete, failed and mismatched reports cannot become live dashboards", async () => {
  for (const text of [line({station}),line({dashboard:remaining}),line({error:"station unavailable"}),
    line({station})+line({dashboard:{...remaining,location:{id:"away"}}})]) {
    await assert.rejects(readDashboard(new Response(text,{headers}),()=>{}));
  }
  await assert.rejects(readDashboard(new Response("missing",{status:404}),()=>{}),/404/);
});
