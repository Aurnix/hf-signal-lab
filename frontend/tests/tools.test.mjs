import test from "node:test";
import assert from "node:assert/strict";
import { findTools, tools, networkPages } from "../src/tools.ts";

test("tool search finds tasks by intent and requires all terms", () => {
  const ids = query => findTools(query).map(row => row[0]);
  assert.deepEqual(ids("   email   "), ["compose", "mail", "winlink-reader"]);
  assert.deepEqual(ids("dm threads"), ["channels"]);
  assert.deepEqual(ids("mail inbox"), ["mailbox"]);
  assert.deepEqual(ids("HF resume"), ["exchange"]);
  assert.deepEqual(ids("fbn import"), ["transfer"]);
  assert.deepEqual(ids("trusted node"), ["ip-node"]);
  assert.deepEqual(ids("speed bandwidth"), ["speed"]);
  assert.deepEqual(ids("HF WAV"), ["hf-bench"]);
  assert.deepEqual(ids("paced endurance"), ["hf-bench"]);
  assert.deepEqual(ids("calibrate passband"), ["hf-bench"]);
  assert.deepEqual(ids("2.7 kHz bench"), ["hf-bench"]);
  assert.deepEqual(tools.filter(row=>row[2]==="Network").map(row=>row[0]),Object.keys(networkPages));
  assert.deepEqual(ids(" B2F  Reply "), ["winlink-reader"]);
  assert.deepEqual(ids("modem airtime"), ["fireball"]);
  assert.deepEqual(ids("display units"), ["settings"]);
  assert.deepEqual(ids("nothing-like-this"), []);
  assert.equal(new Set(ids("")).size, tools.length);
});

test("Enter favors the visible title and the tool named by a phrase", () => {
  const first = query => findTools(query)[0]?.[0];
  for (const [id, title] of tools) assert.equal(first(title), id, title);
  for (const [query, id] of [
    ["mail", "mailbox"], ["skywave mail", "mailbox"], ["mailbox", "mailbox"],
    ["ip mailbox", "ip-node"], ["compose", "compose"], ["Winlink email", "mail"],
    ["Fireball", "fireball"], ["  FiReBaLl   network  ", "exchange"],
    ["weather", "weather"], ["forecast", "weather"], ["weather briefing", "briefing"],
    ["band", "space"], ["band planner", "space"], ["bandwidth", "speed"],
    ["airtime", "dispatch"], ["modem airtime", "fireball"],
    ["compare bulletins", "bulletins"], ["NOAA catalog", "bulletins"], ["bulletin comparison", "bulletins"],
    ["wx2", "offline"], ["wx2 inbox", "offline"], ["wx2 modem", "fireball"],
  ]) assert.equal(first(query), id, query);
});

test("workspace tasks remain discoverable without adding new navigation actions", () => {
  for (const [query, id] of [
    ["METAR history", "weather"], ["alerts", "weather"], ["layers", "weather"],
    ["route planner", "weather"], ["relay route", "route"], ["GFS", "weather"],
    ["DX notebook", "space"], ["smart fit", "dispatch"], ["off grid", "offline"],
    ["HF RX", "offline"], ["field toolkit", "offline"], ["Maidenhead", "locations"],
    ["personal weather station", "pws"], ["pws", "pws"], ["guide", "guide"],
    ["quick start", "guide"], ["overview", "overview"], ["forecast highlights", "overview"],
  ]) assert.equal(findTools(query)[0]?.[0], id, query);
  assert.deepEqual(findTools("band planner weather alerts"), []);
  assert.deepEqual(findTools("   "), tools);
  assert.deepEqual(findTools("fireball network").filter(row => row[2] === "Network")
    .map(row => networkPages[row[0]]), ["Exchange"]);
});
