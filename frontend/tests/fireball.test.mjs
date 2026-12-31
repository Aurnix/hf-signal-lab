import assert from "node:assert/strict";
import test from "node:test";
import { burstTiming, codecLabel, controlLabel, directBaseline, fastFor, importTrial, labelFrame, packetPlan, standardFor,
  finalSlotFit, suggestedBurst, toSample, trialModes, trialsCsv } from "../src/fireball.ts";
import { airtimeBudget } from "../src/airtime.ts";

test("variable preview covers minimum, last-block and next-slot boundaries", () => {
  assert.deepEqual(finalSlotFit(190,20), {blocks:4, spare:10, previous:0, stepMs:0});
  assert.deepEqual(finalSlotFit(938,20), {blocks:19, spare:49, previous:935, stepMs:50});
  assert.deepEqual(finalSlotFit(988,20), {blocks:4, spare:199, previous:987, stepMs:200});
  assert.deepEqual(finalSlotFit(938,10), {blocks:5, spare:5, previous:920, stepMs:50});
  assert.equal(finalSlotFit(4096,20).spare, 0);
  assert.equal(finalSlotFit(4097,20), null);
  assert.equal(finalSlotFit(1146,5), null);
  assert.equal(finalSlotFit(0,15), null);
});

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

const fast = {
  at:"2026-12-31T09:00:00Z", packet:"PRIVATE", source:"local file", crc:"A5B5903E", snr_db:20,
  burst:2, fast_control:true, fast_controls:4, requested_l4:false, use_l4:false, app_bytes:938,
  wire_bytes:938, seconds:6.25, data_s:2, control_s:2.6, turnaround_s:1.65, raw_bps:1200.64,
  effective_bps:1200.64, mcs:[9], bursts:1, controls:2, rx_controls:3
};

test("auto avoids excess padding on short packets and responds to SNR", () => {
  assert.equal(suggestedBurst(938,10,true,false), 3);
  assert.equal(suggestedBurst(938,20,false,false), 2);
  assert.equal(suggestedBurst(987,20,false,false,10), 1);
  assert.equal(suggestedBurst(988,20,false,false,10), 2);
  assert.equal(suggestedBurst(987,20,true,false,10), 2);
  assert.equal(suggestedBurst(938,10,true,false,10), 3);
  assert.equal(suggestedBurst(190,10,true,false), 1);
  assert.ok(suggestedBurst(4096,5,false,true) <= 5);
});

test("direct selects the smallest legal burst and rejects oversize WX2 frames", () => {
  for (const [snr,mcs,slot] of [[5,4,229], [10,6,420], [15,7,532], [20,10,987]]) {
    const capacity = Math.min(4096,slot * 5);
    assert.deepEqual(packetPlan(slot,snr), {mcs, slots:1, capacity, fits:true});
    assert.equal(packetPlan(slot+1,snr).slots, 2);
    assert.equal(packetPlan(capacity,snr).fits, true);
    assert.equal(packetPlan(capacity+1,snr).fits, false);
  }
  assert.equal(packetPlan(938,20).slots,1);
  assert.equal(packetPlan(938,10).slots,3);
});

test("Direct compares only with matching raw, fast connected runs and exports receipt status", () => {
  const connected = {...fast, fixed_mcs:10, burst:1, mcs:[10], packet_mode:false};
  const direct = {...connected, packet_mode:true, packet_acked:true, packet_attempts:1,
    fast_controls:2, controls:1, rx_controls:1};
  assert.equal(fastFor(direct,[direct,connected]),connected);
  assert.equal(fastFor({...direct,packet_acked:false},[connected]),undefined);
  assert.equal(standardFor(direct,[{...connected,fast_control:false}]),undefined);
  for (const change of [{packet:"other"}, {snr_db:5}, {fixed_mcs:null}, {burst:2}, {fast_controls:0},
    {requested_l4:true}, {use_l4:true}, {wire_bytes:944}, {fast_control:false}, {packet_mode:true}]) {
    assert.equal(fastFor(direct,[{...connected,...change}]), undefined);
  }
  assert.match(trialsCsv([direct]), /,direct,true,1,/);
  assert.match(toSample(direct).source, /Direct · Full slots · Raw · Fixed MCS 10/);
});

test("variable burst comparison uses full Direct as the baseline and keeps demo results out of planning", () => {
  const settings = {direct:true, variable:true, combined:false, fast:true};
  assert.deepEqual(trialModes(settings, true), ["Direct","Variable"]);
  assert.deepEqual(trialModes(settings, false), ["Variable"]);
  assert.deepEqual(trialModes({...settings,variable:false}, true), ["Fast","Direct"]);
  assert.deepEqual(trialModes({...settings,direct:false}, true), ["Standard","Fast"]);
  assert.deepEqual(trialModes({...settings,direct:false}, false), ["Fast"]);
  const full = {...fast, packet_mode:true, packet_acked:true, fixed_mcs:10, burst:1, mcs:[10],
    app_bytes:52, wire_bytes:52, packet_attempts:1, synthetic:true};
  const variable = {...full, variable_burst:true, packet_block_history:[4], packet_full_blocks:19, packet_saved_s:0.75};
  assert.equal(directBaseline(variable,[variable,full]),full);
  assert.equal(fastFor(variable,[{...full,packet_mode:false}]),undefined);
  assert.equal(toSample(variable),null);
  assert.equal(toSample(full),null);
  assert.match(toSample({...variable,synthetic:false}).source,/Direct · Variable · Raw/);
  assert.match(trialsCsv([variable]),/,direct,true,1,true,4,19,0\.75,true,/);
  for (const change of [{packet:"other"}, {snr_db:5}, {fixed_mcs:null}, {burst:2}, {use_l4:true},
    {packet_acked:false}, {packet_mode:false}, {variable_burst:true}, {synthetic:false}, {at:"2030-01-01"}]) {
    assert.equal(directBaseline(variable,[{...full,...change}]),undefined);
  }
});

test("Combined compares only against a matching Variable transfer and tracks separate header costs", () => {
  const settings = {direct:true, variable:true, combined:true, fast:false};
  assert.deepEqual(trialModes(settings, true), ["Variable","Combined"]);
  assert.deepEqual(trialModes(settings, false), ["Combined"]);
  assert.deepEqual(trialModes({...settings,variable:false}, false), ["Direct"]);
  assert.deepEqual(trialModes({...settings,direct:false}, false), ["Standard"]);
  const regular = {...fast, packet_mode:true, packet_acked:true, fixed_mcs:10, burst:1, mcs:[10],
    variable_burst:true, packet_attempts:1, packet_block_history:[19], packet_full_blocks:19, packet_saved_s:0};
  const combined = {...regular, combined_burst:true, packet_combined_attempts:1,
    packet_header_saved_s:.38-13/120, packet_receipts_sent:1, controls:0, fast_controls:1};
  assert.equal(directBaseline(combined,[combined,regular]), regular);
  for (const change of [{variable_burst:false}, {packet:"other"}, {synthetic:true}, {fixed_mcs:null},
    {packet_acked:false}, {snr_db:10}, {burst:2}, {combined_burst:true}]) {
    assert.equal(directBaseline(combined,[{...regular,...change}]),undefined);
  }
  assert.match(toSample(combined).source,/Direct · Combined/);
  const [heading, row] = trialsCsv([combined]).trim().split("\r\n").map(line=>line.split(","));
  assert.equal(row[heading.indexOf("combined_burst")],"true");
  assert.equal(row[heading.indexOf("packet_combined_attempts")],"1");
  assert.equal(row[heading.indexOf("packet_header_saved_s")],String(.38-13/120));
  assert.equal(row[heading.indexOf("packet_saved_s")],"0");
});

test("modem counters supersede estimates and the planner keeps full session time", () => {
  assert.deepEqual(burstTiming(fast), {data:2,controls:2.6,turns:1.65});
  assert.equal(burstTiming({...fast,data_s:undefined}), null);
  assert.equal(toSample(fast).elapsed, "6.25");
  assert.match(toSample(fast).source, /burst 2 · Fast · Raw/);
  assert.equal(controlLabel({...fast,fast_controls:0}), "Fallback");
  assert.equal(codecLabel({...fast,requested_l4:true}), "Raw fallback");
  assert.equal(codecLabel({...fast,requested_l4:true,use_l4:null}), "L4 unconfirmed");
});

test("control comparisons require identical bytes and matching trial settings", () => {
  const standard = {...fast,fast_control:false,fast_controls:0};
  assert.equal(standardFor(fast,[standard]), standard);
  assert.equal(standardFor({...fast,fast_controls:0},[standard]), undefined);
  for (const change of [{packet:"other"}, {snr_db:5}, {burst:1}, {wire_bytes:944},
    {use_l4:true}, {data_s:undefined}, {fast_control:true}, {fixed_mcs:10}]) {
    assert.equal(standardFor(fast,[{...standard,...change}]), undefined);
  }
});

test("CSV distinguishes data and session rates without exporting files or imported logs", () => {
  const csv = trialsCsv([fast, {...fast,packet:undefined}]);
  const [head,line] = csv.trim().split("\r\n");
  assert.equal(csv.trim().split("\r\n").length,2);
  assert.equal(head.split(",").length,line.split(",").length);
  assert.match(line, /A5B5903E,20,2,fast,4,Raw,938,938,6.25,1200.64,1200.64,modem,2,2.6,1.65,3752,/);
  assert.doesNotMatch(csv,/PRIVATE|local file/);
  const fixed = {...fast, fixed_mcs:10, mcs:[10]};
  assert.match(trialsCsv([fixed]), /,10,Fixed MCS 10\r\n$/);
  assert.match(trialsCsv([{...fixed, elapsed_s: 2.4312}]), /,2\.431,10,Fixed MCS 10\r\n$/);
  assert.match(toSample(fixed).source, /Fixed MCS 10/);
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
