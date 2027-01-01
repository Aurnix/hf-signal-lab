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
