import test from "node:test";
import assert from "node:assert/strict";
import { startTimer, finishTimer, timingReport, replySeconds } from "../src/hfBench/timer.ts";
import { frameBytes } from "../src/hfBench/payload.ts";
import {
  aggregate, appendEntries, emptyLog, importLog, logReport, readEntry, stoppedRun, maxEntries,
} from "../src/hfBench/fieldLog.ts";

function run(mode="ofdm256",file=false) {
  const frames=32;
  const payload_bytes=frameBytes[mode]*frames;
  return startTimer({mode,frames,seed:42,tag:"a123456789abcdef",payload_bytes,
    seconds:1+frames*(mode.startsWith("ofdm")?12188:11040)/9600,
    ...file ? {file_bytes:payload_bytes-482,file_tag:"c".repeat(32)} : {}}, 1234);
}
function complete(start,elapsed=60,clean=false) {
  const t=start.target;
  const now=start.started+elapsed*1000;
  return finishTimer(start,{...t,confirmed_bytes:t.payload_bytes,confirmed_frames:t.frames,missing:[],complete:true},
    now,now,clean);
}
const report=timingReport(complete(run()));

test("operator reports from every waveform count only the actual file bytes",()=>{
  for(const mode of Object.keys(frameBytes)) for(const file of [true,false]) {
    const timer=run(mode,file);
    const saved=timingReport(complete(timer));
    const e=readEntry(JSON.parse(JSON.stringify(saved)));
    assert.equal(e.confirmed_bytes,timer.target.file_bytes??timer.target.payload_bytes);
    assert.equal(e.confirmed_bps,e.confirmed_bytes*8/60);
    assert.equal(e.route_verified,false);
    assert.ok(Math.abs(e.minimum_s-timer.target.seconds-replySeconds)<1e-8);
  }
});

test("failed exchanges count all time with zero user bytes in the aggregate",()=>{
  const failed=stoppedRun(run("sc256",true),16234);
  assert.equal(failed.reason,"stopped");
  assert.throws(()=>stoppedRun(complete(run()),123000));
  const entries=appendEntries(emptyLog,[report,{...failed,tag:"0123456789abcdef"}]).entries;
  assert.deepEqual(aggregate(entries),{attempts:2,delivered:1,failed:1,seconds:75,bytes:61600,
    confirmed_bps:8*61600/75,at_target:0});
  assert.equal(aggregate([]).confirmed_bps,0);
  const fast=readEntry(timingReport(complete(run(),48)));
  assert.equal(aggregate([fast]).at_target,1);
  assert.throws(()=>readEntry({...failed,confirmed_bytes:1}));
});

test("field logs reject local clean loopbacks, impossible timestamps, simulation and inconsistent metadata",()=>{
  for (const bad of [null,[],true,{},timingReport(complete(run(),2)),timingReport(complete(run(),60,true)),
    ...[{route_verified:true},{source:"simulation"},{reason:"clean_reply"},{file_bytes:1,file_tag:"a".repeat(32)},
      {mode:"constructor"},{confirmed_bps:1e9},{confirmed_bytes:1},{elapsed_s:Infinity},{elapsed_s:1},
      {frames:1},{seed:-1},{data_wav_s:99},{minimum_s:0},{tag:"SAVED"},{file_tag:"a".repeat(32)},
      {framed_bytes:"61600"}].map(o=>({...report,...o}))]) assert.throws(()=>readEntry(bad));
  const noAudio=readEntry({...report,wav_b64:"raw bytes",filename:"a.txt"});
  assert.ok(!("wav_b64" in noAudio || "filename" in noAudio));
});

test("imports are atomic and duplicate IDs cannot inflate the totals",()=>{
  assert.throws(()=>importLog(emptyLog,[report,report]),/Duplicate/);
  const log=importLog({...emptyLog,notes:"Cable A"},[report]);
  const json=JSON.parse(JSON.stringify(logReport(log)));
  json.summary.confirmed_bps=45000;
  const restored=importLog(emptyLog,[json]);
  assert.deepEqual(restored,log);
  assert.equal(logReport(restored).summary.confirmed_bps,report.confirmed_bps);
  assert.throws(()=>importLog(log,[json]),/empty/);
  assert.throws(()=>importLog(log,[report]),/Duplicate/);
  assert.throws(()=>importLog(emptyLog,[{...json,notes:"x".repeat(2001)}]));
  assert.throws(()=>importLog(emptyLog,[{...json,entries:Array(maxEntries+1).fill(report)}]));
  assert.equal(log.entries.length,1);
  assert.equal(emptyLog.entries.length,0);
});
