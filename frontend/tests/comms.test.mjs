import assert from "node:assert/strict";
import test from "node:test";
import { crcMismatch, inScope, linkSummary, prepareMessage } from "../src/comms.ts";

test("message preview counts the trimmed UTF-8 payload including embedded newlines", () => {
  const msg = prepareMessage("  WX\n19°C  ");
  assert.equal(msg.text, "WX\n19°C");
  assert.equal(msg.rawBytes, 8);
  assert.equal(msg.seconds, msg.estimatedBytes * 8 / 4070);
  assert.deepEqual(prepareMessage("  \n "), { text: "", rawBytes: 0, estimatedBytes: 0, seconds: 0 });
});

test("peer scope includes both directions for the chosen recipient and excludes global events", () => {
  const log = [
    { dir: "TX", peer: "A" }, { dir: "RX", peer: "A" },
    { dir: "SYS" }, { dir: "TX", peer: "B" },
  ];
  const filter = (peer, dir) => log.filter(f => inScope(f, peer, dir));
  assert.deepEqual(filter("A", "ALL"), log.slice(0, 2));
  assert.deepEqual(filter("B", "TX"), [log[3]]);
  assert.deepEqual(filter(null, "TX"), [log[0], log[3]]);
  assert.deepEqual(filter(null, "ALL"), log);
});

test("link statistics use the retained log without phantom samples", () => {
  const empty = linkSummary([]);
  assert.equal(empty.blerPct, null);
  assert.equal(empty.rv0Pct, 0);
  const s = linkSummary([{ rv: "RV1", ok: false }, { rv: "RV0", ok: true }]);
  assert.equal(s.blerPct, 50);
  assert.equal(s.rv1Count, 1);
  assert.equal(s.rv0Pct, 50);
  assert.equal(s.rv2Count, 0);
});

test("only explicit checksum failures are labeled CRC mismatches", () => {
  assert.ok(crcMismatch("wx_grid_v2 CRC-32 mismatch: expected CAFEBABE, computed DEADBEAF"));
  assert.ok(crcMismatch("Decoder returned crc_ok=false"));
  for (const reason of ["Failed to fetch", "Invalid base64", "File is empty.", null]) {
    assert.equal(crcMismatch(reason), false);
  }
});
