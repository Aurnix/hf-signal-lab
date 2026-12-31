import assert from "node:assert/strict";
import test from "node:test";
import { importTrial, labelFrame, toSample } from "../src/fireball.ts";
import { airtimeBudget } from "../src/airtime.ts";

test("loopback sample uses the report payload, not the larger L4 wire frame", () => {
  const measured = toSample({ app_bytes: 190, wire_bytes: 196, seconds: 10.41, crc:"16008F37", snr_db:10 });
  assert.equal(measured.active, true);
  assert.match(measured.source, /16008F37/);
  const budget = airtimeBudget(120, 10, 2400, {bytes: +measured.bytes, elapsed: +measured.elapsed});
  assert.equal(Math.round(budget.bps), 146);
  assert.equal(budget.available, 110);
  assert.equal(toSample({app_bytes: 23, seconds: 0}), null);
});
test("WX2 file label uses wrapper length and trailing big-endian CRC", () => {
  const packet = btoa("WX2Z" + String.fromCharCode(0,20,0,2,1,2,0x16,0,0x8f,0x37));
  assert.deepEqual(labelFrame(packet), {bytes:14,crc:"16008F37"});
  assert.throws(() => labelFrame(btoa("wrong")));
  assert.throws(() => labelFrame(btoa(atob(packet)+"x")));
});

test("import accepts a consistent CLI pass without claiming it matches the current file", () => {
  const log = "Loopback PASS | AWGN SNR=+10.0 dB (CFO=+0.0 Hz, SFO=+0 ppm)\n  Payload: 190 B app -> 196 B wire (0.97x L4) | MCS path: [5] | Bursts TX=1 (ctrl=2)\n  Simulated on-air session time (incl. connect/ACK/disc/turnaround): 10.41 s\n  Whole-session net: 150.6 bps RAW | 146.0 bps EFFECTIVE (L4)";
  const trial = importTrial(log);
  assert.equal(trial.crc, "");
  assert.match(toSample(trial).source, /Imported loopback/);
  for (const bad of [log.replace("PASS", "FAIL"),log.replace("146.0", "895.0"),log+log,log.slice(0,50)]) {
    assert.throws(() => importTrial(bad));
  }
});
