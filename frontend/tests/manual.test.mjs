import assert from "node:assert/strict";
import test from "node:test";
import { manual, matchingTopics, helpFor } from "../src/manual.ts";

test("every related page resolves and all manual entries have unique IDs", () => {
  const ids = new Set(manual.map(t => t.id));
  assert.equal(ids.size, manual.length);
  for (const t of manual) {
    assert.ok(t.steps.length >= 2);
    for (const id of t.related) assert.ok(ids.has(id), t.title + " → " + id);
  }
});

test("search favors the control name, supports multiple terms and clears", () => {
  assert.equal(matchingTopics("  WINLINK ")[0].id, "mail");
  assert.equal(matchingTopics("battery gaps")[0].id, "health");
  assert.equal(matchingTopics("fireball")[0].id, "fireball");
  assert.equal(matchingTopics("7,500 bytes")[0].id, "sample");
  assert.equal(matchingTopics("xyzzy").length, 0);
  assert.deepEqual(matchingTopics(""), manual);
});

test("specific controls take precedence over the surrounding panel", () => {
  const panel = { getAttribute: () => "request", parentElement: null };
  const input = { getAttribute: () => null, matches: sel => sel === ".airtime", parentElement: panel };
  assert.equal(helpFor(input), "air");
  assert.equal(helpFor(panel), "request");
  assert.equal(helpFor(null), "");
});
