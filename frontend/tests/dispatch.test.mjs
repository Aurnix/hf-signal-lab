import assert from "node:assert/strict";
import test from "node:test";
import { extractErrorMessage, deletionAllowed, packetMatches, reviewRequest } from "../src/dispatch.ts";

test("dispatch staging keeps the operator draft and never inserts the request twice", () => {
  const cmd = "send gfs:10N,20N,40W,30W|0.5,0.5|0,6|WIND";
  assert.equal(reviewRequest("", cmd).merged, cmd);
  for (const draft of ["Grüße", "Grüße\n"]) {
    const result = reviewRequest(draft, cmd);
    assert.equal(result.merged, "Grüße\n" + cmd);
    assert.equal(result.bytes, Buffer.byteLength(cmd));
    assert.equal(reviewRequest(result.merged, cmd).duplicate, true);
    assert.equal(reviewRequest(result.merged, cmd).merged, result.merged);
  }
});

test("inbox search combines station, origin, grid and CRC terms", () => {
  const p = { from_callsign: "NMC-WX", qth: {grid: "CM96bo"}, origin: "local_gfs", crc32_hex: "A732" };
  for (const query of ["", "cm96 NMC", "local GFS a73"]) assert.ok(packetMatches(p, query));
  assert.equal(packetMatches(p, "NMC import"), false);
  assert.ok(packetMatches({}, ""));
});

test("deleting a packet requires the same confirmed, inactive id", () => {
  assert.equal(deletionAllowed("a", "a", "a", false), false);
  assert.equal(deletionAllowed("a", null, "b", false), false);
  assert.equal(deletionAllowed("a", null, null, false), false);
  assert.equal(deletionAllowed("a", null, "a", true), false);
  assert.equal(deletionAllowed("a", "b", "a", false), true);
});

test("invalid frame responses explain the problem without exposing a JSON wrapper", () => {
  assert.equal(extractErrorMessage(new Error('400 Bad Request: {"detail":"Truncated WX2 frame"}')), "Truncated WX2 frame");
  assert.equal(extractErrorMessage(new Error("Offline")), "Offline");
});
