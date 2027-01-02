import assert from "node:assert/strict";
import test from "node:test";
import { benchRequest, watchTurns } from "../src/hfBench/api.ts";
import { defaultPlan, validPlan } from "../src/hfBench/model.ts";
import {
  burst, enduranceDefault as plan, enduranceResult, isTurn, matchesTurn, maxMinutes,
  missingRanges, pacedPlan, passes, reportMatches,
  sizeName, sizes, timeBudget, validEndurance,
} from "../src/hfBench/endurance.ts";

const tag="29bd1cf02334dbf9a0a507cfaae4a3d6";
const report={
  ...plan,schema:"fireball.hfbench.v1",operation:"endurance",complete:true,tag,received_tag:tag,
  payload_bytes:1048576,confirmed_bytes:1048576,frames:616,confirmed_frames:616,missing:[],
  seconds:838.8608,goodput_bps:10000,wall_s:62,wall_bps:null,
};

test("Endurance defaults and job sizes keep paced transfers bounded",()=>{
  assert.deepEqual(plan,{
    mode:"sc256",channel:"skywave",snr_db:32,window:12,turnaround_ms:550,retries:3,
    impulses_per_s:0,kib:1024,seed:42,realtime:false,min_retry_s:8,
  });
  assert.equal(timeBudget(1024),838.8608);
  assert.equal(sizeName(1024),"1 MiB");
  assert.equal(sizeName(128),"128 KiB");
  assert.deepEqual(sizes,[32,128,1024]);
  assert.deepEqual(pacedPlan(plan),{...plan,realtime:true,kib:32});
  assert.equal(pacedPlan({...plan,realtime:true}).kib,1024);
  assert.equal(pacedPlan({...plan,kib:128}).kib,128);
  for(const [realtime,kib,limit] of [[false,32,4],[false,128,4],[false,1024,10],[true,32,4],[true,128,8],[true,1024,40]]) {
    const options={...plan,kib,realtime};
    assert.ok(validEndurance(options));
    assert.equal(maxMinutes(options),limit);
  }
  for(const patch of [{window:0},{realtime:1},{kib:64},{min_retry_s:-1},{min_retry_s:0.5},
    {min_retry_s:31},{window:25},{window:13.5},{retries:4},{mode:"unknown"},{impulses_per_s:51}])
    assert.equal(validEndurance({...plan,...patch}),false);
});

test("Endurance allows 24 frames and accounts for guards and short first turns",()=>{
  assert.ok(validEndurance({...plan,window:1}));
  assert.ok(validEndurance({...plan,window:24}));
  assert.ok(!validPlan({...defaultPlan,window:13},1));
  assert.equal(burst(plan).seconds.toFixed(2),"13.90");
  assert.equal(burst(plan,24).seconds.toFixed(2),"27.70");
  assert.equal(burst({...plan,mode:"ofdm256"},24).seconds.toFixed(2),"30.57");
  assert.equal(burst({...plan,mode:"ofdm64"},12).seconds.toFixed(3),"15.335");
  const small=burst({...plan,kib:32,window:24});
  assert.equal(small.frames,20);
  assert.equal(small.sent,20);
  assert.equal(small.turns,1);
  assert.equal(small.seconds.toFixed(2),"23.10");
  assert.equal(burst({...plan,kib:32,mode:"ofdm256"},24).sent,18);
  assert.equal(burst({...plan,kib:32,mode:"sc64"},24).sent,24);
});

const turn={
  schema:"fireball.hfbench.progress.v1",pass_number:1,turns:1,frames:616,attempts:12,
  retry_frames:0,confirmed_frames:10,payload_bytes:1048576,confirmed_bytes:17050,
  seconds:15,goodput_bps:8*17050/15,
};

test("Live counters check the scheduled rate and active plan, and cannot verify a file",()=>{
  assert.ok(isTurn(turn));
  assert.ok(matchesTurn(plan,turn));
  assert.ok(!matchesTurn({...plan,kib:32},turn));
  assert.ok(!matchesTurn({...plan,mode:"ofdm256"},turn));
  for (const patch of [{turns:0},{turns:"1"},{confirmed_bytes:1048577},{seconds:NaN},
    {seconds:0},{confirmed_frames:13},{retry_frames:1},{schema:"other"},{goodput_bps:12000}])
    assert.ok(!isTurn({...turn,...patch}));
  assert.ok(!isTurn(null));
  assert.ok(!isTurn(report));
});

test("Polling ignores malformed, stale and cross-run snapshots and ends on Stop",async t=>{
  const received=[];
  const id="cfdb2036-27f2-484d-b411-f90b5f30b33e";
  let next,handle,signal,resolveLate;
  t.mock.method(globalThis,"setTimeout",fn=>{next=fn;return ++handle;});
  t.mock.method(globalThis,"clearTimeout",()=>{next=null;});
  let request;
  t.mock.method(globalThis,"fetch",async(url,options)=>{
    request={url,body:JSON.parse(options.body)};
    signal=options.signal;
    return response;
  });
  let response;
  handle=0;
  const stop=watchTurns(plan,id,value=>received.push(value));
  const later={...turn,turns:2,attempts:24,confirmed_bytes:34100,confirmed_frames:20,seconds:30};
  for (const snapshot of [null,turn,later,turn,{...later,frames:20},{...later,seconds:"invalid"}]) {
    response=Response.json({snapshot});
    await next();
    assert.deepEqual(request,{url:"/api/hf-bench/progress",body:{progress_id:id}});
  }
  assert.deepEqual(received,[null,turn,later,null,null,null]);
  response=new Promise(resolve=>{resolveLate=resolve;});
  const pending=next();
  stop();
  assert.ok(signal.aborted);
  resolveLate(Response.json({snapshot:later}));
  await pending;
  assert.equal(received.length,6);
  assert.equal(next,null);
});

test("A fast partial file, mismatched digest or missing piece cannot meet the target",()=>{
  assert.deepEqual(enduranceResult(report),{missing:0,verified:true,seconds:838.8608,bps:10000,hit:true});
  for(const patch of [{complete:false},{confirmed_frames:615},{confirmed_bytes:1048000},
    {missing:[0]},{received_tag:"0".repeat(32)},{tag:"",received_tag:""}]) {
    const result=enduranceResult({...report,goodput_bps:12000,...patch});
    assert.equal(result.hit,false);
    assert.equal(result.verified,false);
  }
  assert.equal(enduranceResult({...report,confirmed_bytes:1048000}).missing,576);
  assert.equal(enduranceResult({...report,goodput_bps:9999.9999}).hit,false);
});

test("Paced tests judge the target on elapsed host time",()=>{
  const paced={...report,realtime:true,wall_s:855.98,wall_bps:9800};
  assert.deepEqual(enduranceResult(paced),{missing:0,verified:true,seconds:855.98,bps:9800,hit:false});
  assert.equal(enduranceResult({...paced,wall_bps:null}).hit,false);
  assert.ok(reportMatches(plan,report));
  for(const patch of [{realtime:true},{kib:128},{min_retry_s:7},{window:4},{seed:43},{mode:"ofdm64"}])
    assert.equal(reportMatches({...plan,...patch},report),false);
});

test("Pass summaries count turns and include each repair wait exactly once",()=>{
  const leg=(pass_number,frames,confirmed_frames,seconds,repair_wait_s=0)=>
    ({pass_number,frames,confirmed_frames,seconds,repair_wait_s});
  assert.deepEqual(passes({window:12,legs:[
    leg(1,60,51,70),leg(1,6,2,7),leg(2,13,12,16,1),leg(3,1,1,2,7),
  ]}),[
    {number:1,sent:66,confirmed:53,seconds:77,wait:0,turns:6},
    {number:2,sent:13,confirmed:12,seconds:17,wait:1,turns:2},
    {number:3,sent:1,confirmed:1,seconds:9,wait:7,turns:1},
  ]);
  const missing=[0,1,2,5,7,8];
  assert.equal(missingRanges(missing),"1–3, 6, 8–9");
  assert.deepEqual(missing,[0,1,2,5,7,8]);
  assert.equal(missingRanges([]),"");
});

test("The local endurance request passes Stop to fetch and rejects the wrong operation",async t=>{
  const controller=new AbortController();
  let result=report;
  t.mock.method(globalThis,"fetch",async (url,options)=>{
    assert.equal(url,"/api/hf-bench/endurance");
    assert.equal(options.method,"POST");
    assert.equal(options.signal,controller.signal);
    assert.equal(options.redirect,"error");
    assert.deepEqual(JSON.parse(options.body),plan);
    return Response.json(result);
  });
  assert.deepEqual(await benchRequest("endurance",plan,controller.signal),report);
  result={...report,operation:"trial"};
  await assert.rejects(benchRequest("endurance",plan,controller.signal),/Unexpected HF bench/);
});
