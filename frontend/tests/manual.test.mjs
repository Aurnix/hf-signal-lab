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
  assert.equal(matchingTopics("fireball network")[0].id, "exchange");
  assert.equal(matchingTopics("Skywave Mail")[0].id, "native-mail");
  assert.equal(matchingTopics("Station overview")[0].id, "overview");
  assert.equal(matchingTopics("record attempt")[0].id, "book");
  assert.equal(matchingTopics("Record   attempt")[0].id, "book");
  assert.equal(matchingTopics("HF bench")[0].id, "hf-bench");
  assert.equal(matchingTopics("Inspect WAV")[0].id, "hf-bench");
  assert.equal(matchingTopics("route planner")[0].id, "route");
  assert.equal(matchingTopics("bulletin reader")[0].id, "catalog");
  assert.equal(matchingTopics("star section")[0].id, "catalog");
  assert.equal(matchingTopics("draft from briefing")[0].id, "briefing");
  assert.equal(matchingTopics("HF resume")[0].id, "sync-files");
  assert.equal(matchingTopics("IP node")[0].id, "ip-node");
  assert.equal(matchingTopics("wideband speed")[0].id, "speed");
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
