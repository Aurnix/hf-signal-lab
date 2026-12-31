import test from "node:test";
import assert from "node:assert/strict";
import { findTools, tools } from "../src/tools.ts";

test("tool search finds tasks by intent and requires all terms", () => {
  const ids = query => findTools(query).map(row => row[0]);
  assert.deepEqual(ids("   email   "), ["mail", "winlink-reader"]);
  assert.deepEqual(ids(" B2F  Reply "), ["winlink-reader"]);
  assert.deepEqual(ids("modem airtime"), ["fireball"]);
  assert.deepEqual(ids("display units"), ["settings"]);
  assert.deepEqual(ids("nothing-like-this"), []);
  assert.equal(new Set(ids("")).size, tools.length);
});
