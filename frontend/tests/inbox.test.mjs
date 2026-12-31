import assert from "node:assert/strict";
import test from "node:test";
import { createInbox, packetTime } from "../src/inbox.ts";

const a = { id: "a", origin: "import", crc32_hex: "12345678" };
const b = { ...a, id: "b", origin: "local_gfs" };
const snapshot = (...packets) => ({ packets, pins: packets.map(p => ({ packet_id: p.id })) });

test("packet time is never inferred from save time", () => {
  const timestamp = Date.UTC(2027, 0, 1, 3) / 1000;
  assert.equal(packetTime({ ...b, qth: { timestamp } }), "GFS valid 2027-01-01 03:00Z");
  assert.equal(packetTime({ ...a, qth: { timestamp } }), "Packet time 2027-01-01 03:00Z");
  for (const value of [0, undefined, NaN, Infinity, -1]) {
    assert.equal(packetTime({ ...a, qth: { timestamp: value }, received_at: "2026-12-31T10:00Z" }), "Packet time unknown");
  }
});

test("a delayed refresh cannot hide a save after the originating view closes", async () => {
  const old = Promise.withResolvers();
  let reads = 0, notifications = 0;
  const inbox = createInbox({ listHfRxPackets: async () => ++reads === 1 ? old.promise : snapshot(b, a) });
  const unsubscribe = inbox.subscribe(() => notifications++);
  const pending = inbox.refresh();
  const receipt = Promise.withResolvers();
  const saving = inbox.save(receipt.promise);
  unsubscribe();
  receipt.resolve({ packet: b });
  await saving;
  old.resolve(snapshot(a));
  await pending;
  assert.equal(notifications, 1);
  assert.deepEqual(inbox.getSnapshot().packets, [b, a]);
  assert.deepEqual(inbox.getSnapshot().pins, snapshot(b, a).pins);
});

test("record identity uses the packet ID, and blocked deletes never reach the API", async () => {
  const deleted = [];
  const inbox = createInbox({
    listHfRxPackets: async () => deleted.length ? snapshot(b) : snapshot(a, b, a),
    deleteHfRxPacket: async id => { deleted.push(id); return snapshot(b); },
  });
  await inbox.refresh();
  assert.deepEqual(inbox.getSnapshot().packets, [a, b]);
  await inbox.remove("a", "a");
  inbox.setOpening("b");
  await inbox.remove("b", null);
  await inbox.remove("missing", null);
  assert.deepEqual(deleted, []);
  inbox.setOpening("");
  await inbox.remove("a", "b");
  assert.deepEqual(deleted, ["a"]);
  assert.deepEqual(inbox.getSnapshot().packets, [b]);
  assert.deepEqual(inbox.getSnapshot().pins, [{ packet_id: "b" }]);
});

test("stale lists cannot resurrect deleted packets and refresh failures keep last known data", async () => {
  const stale = Promise.withResolvers();
  const responses = [snapshot(a, b), stale.promise, snapshot(b), null];
  const inbox = createInbox({
    listHfRxPackets: async () => responses.shift(),
    deleteHfRxPacket: async () => snapshot(b),
  });
  await inbox.refresh();
  const pending = inbox.refresh();
  await inbox.remove("a", null);
  stale.resolve(snapshot(a, b));
  await pending;
  await inbox.refresh();
  assert.deepEqual(inbox.getSnapshot().packets, [b]);
  assert.match(inbox.getSnapshot().error, /last known/i);
});
