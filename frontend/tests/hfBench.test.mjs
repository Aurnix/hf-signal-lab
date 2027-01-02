import test from "node:test";
import assert from "node:assert/strict";
import {
  adjustedBps, comparison, defaultPlan, getPlan, kbps, maxSeed, modes, pairFor, passed, paths,
  rankWaveforms, repairPair, runList, samePlan, trialPoints, validPlan,
} from "../src/hfBench/model.ts";
import { decodeAudio, inspectWav, maxFileBytes, readRecordings, reportJson } from "../src/hfBench/audio.ts";
import { benchRequest } from "../src/hfBench/api.ts";
import { responseScale, signed } from "../src/hfBench/calibration.ts";
import { elapsedText, finishTimer, maxWavFrames, replySeconds, startTimer, timingBudget, timingReport } from "../src/hfBench/timer.ts";
import { capacity, fileFrames, hasVerifiedFile, payloadFields, readLocalFile, validPayload, verifiedDownload } from "../src/hfBench/payload.ts";

function sample(options={}) {
  return {...defaultPlan,tag:"0123456789abcdef",frame_bytes:1250,frames:8,confirmed_frames:8,confirmed_bytes:10000,
    seconds:8,goodput_bps:10000,complete:true,...options};
}

test("repair experiments isolate OFDM256 and cannot combine unrelated timings",()=>{
  const [plain,fixed]=runList({...defaultPlan,mode:"sc256",impulses_per_s:2},"repair");
  assert.equal(plain.mode,"ofdm256");
  assert.deepEqual(fixed,{...plain,impulse_repair:true});
  assert.ok(!samePlan(plain,fixed));
  assert.ok(!validPlan({...fixed,mode:"sc256"},1));
  assert.ok(!validPlan({...fixed,impulse_repair:1},1));
  const a=sample(plain), b=sample(fixed);
  assert.equal(repairPair(a,[{...b,seed:1},{...b,tag:"another"},a]),undefined);
  assert.equal(repairPair(b,[b,a]),a);
  assert.equal(comparison(b,[a,b]).count,1);
  assert.ok(runList(fixed,"waveforms").every(r=>!("impulse_repair" in r)));
  assert.ok(runList(fixed,"repeat").every(r=>r.impulse_repair));
});

test("HF plans are bounded, isolate controls and keep payloads comparable",()=>{
  for (const mode of Object.keys(modes)) for (const channel of Object.keys(paths))
    assert.ok(validPlan({...defaultPlan,mode,channel},1));
  for (const bad of [{mode:"bad"},{channel:"any"},{snr_db:NaN},{snr_db:46},{turnaround_ms:-1},
      {turnaround_ms:3001},{window:0},{retries:1.25},{seed:maxSeed+1},{impulses_per_s:51},{frames:33}])
    assert.deepEqual(runList({...defaultPlan,...bad},"single"),[]);
  assert.deepEqual(runList({...defaultPlan,seed:maxSeed-1},"repeat"),[]);
  const repeated=runList({...defaultPlan,seed:maxSeed-2},"repeat");
  assert.deepEqual(repeated.map(p=>p.seed),[maxSeed-2,maxSeed-1,maxSeed]);
  const pair=runList({...defaultPlan,channel:"poor"},"pair");
  assert.deepEqual(pair,[defaultPlan,{...defaultPlan,channel:"skywave"}]);
  assert.deepEqual(Object.keys(getPlan(sample())).sort(),Object.keys(defaultPlan).sort());
  assert.ok(samePlan(sample(),sample({seed:80})));
  for (const key of ["frames","window","retries","impulses_per_s","snr_db","turnaround_ms"])
    assert.ok(!samePlan(sample(),sample({[key]:sample()[key]+1})));
});

test("stable and skywave results pair only for the same payload, seed and conditions",()=>{
  const stable=sample(), sky=sample({channel:"skywave"});
  const all=[{...sky,tag:"0000000000000000"},{...sky,seed:5},{...sky,window:1},sky,stable];
  assert.equal(pairFor(stable,all),sky);
  assert.equal(pairFor(sky,all),stable);
  assert.equal(pairFor(sample({channel:"good"}),all),undefined);
});

test("four-waveform plans isolate the mode while retaining path, seed and every link setting",()=>{
  const chosen={...defaultPlan,mode:"sc64",channel:"skywave",snr_db:26,window:3,turnaround_ms:780,
    frames:19,retries:2,impulses_per_s:4,seed:maxSeed};
  const plans=runList(chosen,"waveforms");
  assert.equal(plans.length,4);
  assert.deepEqual(plans.map(p=>p.mode),["ofdm256","ofdm64","sc256","sc64"]);
  for (const p of plans) assert.deepEqual({...p,mode:chosen.mode},chosen);
  assert.deepEqual(runList({...chosen,frames:33},"waveforms"),[]);
});

test("waveform ranking prioritizes complete transfers without mixing canceled or unrelated runs",()=>{
  const trials=runList(defaultPlan,"waveforms").map((plan,i)=>sample({...plan,tag:String(i),
    complete:i!==0,confirmed_frames:i===0?20:24,goodput_bps:[12000,8500,10900,8000][i]}));
  const {rows,all,fastest}=rankWaveforms(trials);
  assert.equal(all,true);
  assert.deepEqual(rows.map(r=>r.mode),["sc256","ofdm64","sc64","ofdm256"]);
  assert.equal(fastest,trials[2]);
  assert.equal(trials[0].mode,"ofdm256");
  assert.equal(rankWaveforms(trials.slice(0,3)).fastest,undefined);
  assert.equal(rankWaveforms(trials.map(r=>({...r,complete:false}))).fastest,undefined);
  for (const patch of [{mode:"ofdm64"},{seed:12},{channel:"poor"},{turnaround_ms:5},{retries:0}]) {
    const mixed=[{...trials[0],...patch},...trials.slice(1)];
    assert.equal(rankWaveforms(mixed).fastest,undefined);
  }
});

test("the host adjustment adds only excess reply time to scheduled airtime",()=>{
  assert.equal(adjustedBps(sample({response_overrun_s:0})),10000);
  assert.equal(adjustedBps(sample({response_overrun_s:2,cpu_s:100})),8000);
  assert.equal(adjustedBps(sample({response_overrun_s:2,confirmed_bytes:0})),0);
  assert.equal(adjustedBps(sample({response_overrun_s:2,confirmed_bytes:5000,complete:false})),4000);
});

test("passing requires complete confirmation at the unrounded threshold",()=>{
  assert.equal(kbps(9995),"<10.00");
  assert.equal(kbps(9994),"9.99");
  assert.equal(kbps(10000),"10.00");
  assert.ok(passed(sample()));
  assert.ok(!passed(sample({goodput_bps:9999.99999})));
  assert.ok(!passed(sample({complete:false})));
  assert.ok(!passed(sample({confirmed_frames:7})));
});

test("seed comparisons retain losses and zero-byte failures and count each seed once",()=>{
  const cases=[sample(),sample({seconds:12,seed:43,confirmed_bytes:5000,complete:false,confirmed_frames:4}),
    sample({seconds:20,seed:44,confirmed_bytes:0,complete:false,confirmed_frames:0}),
    sample({seed:44}),sample({seed:45,turnaround_ms:0})];
  assert.deepEqual(comparison(cases[0],cases),{count:3,hits:1,seconds:40,bits:120000,bps:3000,completedBps:2000});
  assert.equal(comparison(sample(),[]).bps,null);
  const points=trialPoints(sample({rounds:[
    {seconds:3,confirmed:0},{seconds:3,confirmed:4},{seconds:2,confirmed:4},
  ]}));
  assert.deepEqual(points.map(p=>p.bps),[0,40000/6,10000]);
  assert.deepEqual(points.map(p=>p.elapsed),[3,6,8]);
});

function audio({hz=48000,channels=1,secs=1,format=1,bits=16,pad=0}={}) {
  const size=hz*secs*2*channels;
  const data=new Uint8Array(44+size+pad);
  const v=new DataView(data.buffer);
  const tag=(at,text)=>data.set(new TextEncoder().encode(text),at);
  const u16=(at,n)=>v.setUint16(at,n,true);
  const u32=(at,n)=>v.setUint32(at,n,true);
  tag(0,"RIFF"); u32(4,data.length-8); tag(8,"WAVEfmt "); u32(16,16);
  u16(20,format); u16(22,channels); u32(24,hz); u32(28,hz*channels*2); u16(32,channels*2); u16(34,bits);
  if (pad) { tag(36,"JUNK"); u32(40,pad-9); }
  tag(36+pad,"data"); u32(40+pad,size);
  v.setInt16(42+pad+size,-32768,true);
  return data;
}

test("the offline envelope reads both channels, respects RIFF padding and detects full scale",()=>{
  const data=audio({hz:44100,channels:2,pad:12});
  const view=inspectWav(data);
  assert.equal(view.channels,2);
  assert.equal(view.hz,44100);
  assert.equal(view.seconds,1);
  assert.equal(view.peaks.at(-1),1);
  assert.equal(view.peaks[0],0);
  assert.deepEqual(decodeAudio(Buffer.from(data).toString("base64")),data);
  assert.equal(view.rails.at(-1),true);
  new DataView(data.buffer).setInt16(data.length-2,-32767,true);
  assert.equal(inspectWav(data).rails.at(-1),false);
});

test("reject self-inconsistent, non-PCM, truncated and oversized recordings before upload",()=>{
  for (const bytes of [audio({hz:32000}),audio({channels:3}),audio({secs:.5}),audio({bits:8}),audio({format:3}),
    audio().subarray(0,60),audio().subarray(4),new Uint8Array(maxFileBytes+1)])
    assert.throws(()=>inspectWav(bytes),/WAV|recording/);
});

test("JSON exports exclude reference, reply and retry audio",()=>{
  const results=[{tag:"123",wav_b64:"private",earlier_b64:["source"],nested:{reply_b64:"large",retry_b64:"excluded",seconds:3}}];
  assert.deepEqual(JSON.parse(reportJson(results)),[{tag:"123",nested:{seconds:3}}]);
});

test("retry recordings keep separate channels and reject oversized groups before allocating",async()=>{
  const one=new File([audio({channels:2,hz:44100})],"first.wav");
  const two=new File([audio()],"retry.wav");
  const previous=await readRecordings([one],[]);
  const added=await readRecordings([two,two],previous);
  assert.deepEqual([...previous,...added].map(f=>f.view.hz),[44100,48000,48000]);
  assert.deepEqual([...previous,...added].map(f=>f.view.channels),[2,1,1]);
  await assert.rejects(readRecordings([two,two,two],previous),/two earlier/);
  await assert.rejects(readRecordings([{size:maxFileBytes+1}],[]),/16 MiB/);
  await assert.rejects(readRecordings([{size:maxFileBytes},{size:maxFileBytes}],previous),/32 MiB/);
  const long={...previous[0],view:{seconds:90}};
  await assert.rejects(readRecordings([one],[long,long]),/180 seconds/);
});

test("the local request includes the origin guard and rejects mismatched modem responses",async t=>{
  const ctrl=new AbortController();
  let reply=Response.json({configured:true});
  t.mock.method(globalThis,"fetch",async (url,opts)=>{
    assert.match(url,/^\/api\/hf-bench\/(status|generate)$/);
    assert.equal(opts.headers["X-Signal-Lab"],"network");
    assert.equal(opts.cache,"no-store");
    assert.equal(opts.redirect,"error");
    assert.equal(opts.signal,ctrl.signal);
    return reply;
  });
  assert.deepEqual(await benchRequest("status",{},ctrl.signal),{configured:true});
  const generate=()=>benchRequest("generate",{mode:"ofdm256",seed:1,frames:4},ctrl.signal);
  reply=Response.json({detail:"Modem busy"},{status:409});
  await assert.rejects(generate(),/Modem busy/);
  reply=Response.json({schema:"fireball.hfbench.v1",operation:"generate",mode:"sc64"});
  await assert.rejects(generate(),/Unexpected/);
});

test("calibration scales zero, the midband and all 28 tones, including a deep filter notch",()=>{
  const points=Array.from({length:28},(_,idx)=>({hz:300+idx*100,relative_db:0}));
  const clean=responseScale(points);
  assert.equal(clean.baseline,50);
  assert.equal(clean.points[0].x,0);
  assert.equal(clean.points.at(-1).x,100);
  assert.equal(clean.points[6].x,clean.x(900));
  assert.equal(clean.points.at(-7).x,clean.x(2400));
  points[0].relative_db=-71.2;
  points[27].relative_db=2.7;
  const filtered=responseScale(points);
  assert.ok(filtered.points.every(({x,y})=>x>=0 && x<=100 && y>=0 && y<=100));
  assert.ok(filtered.baseline>10 && filtered.baseline<90);
  assert.equal(signed(-.000001),"0.00");
  assert.equal(signed(12.55),"+12.55");
});

test("the calibration bridge is distinct from a data burst and cannot accept its schema",async t=>{
  const signal=new AbortController().signal;
  const schema="fireball.hfbench.calibration.v1";
  let data={schema,operation:"generate"};
  t.mock.method(globalThis,"fetch",async (url,opts)=>{
    assert.match(url,/^\/api\/hf-bench\/calibration-(reference|capture)$/);
    assert.equal(opts.redirect,"error");
    return Response.json(data);
  });
  assert.deepEqual(await benchRequest("calibration-reference",{},signal),data);
  const measure=()=>benchRequest("calibration-capture",{wav_b64:"clip"},signal);
  await assert.rejects(measure(),/Unexpected/);
  data={schema:"fireball.hfbench.v1",operation:"analyze"};
  await assert.rejects(measure(),/Unexpected/);
  data={schema,operation:"analyze"};
  assert.deepEqual(await measure(),data);
});

const timedSample={mode:"ofdm256",seed:7123,frames:64,tag:"0123456789abcdef",seconds:82,
  payload_bytes:123200,wav_b64:"private reference"};
const fullReceipt={...timedSample,complete:true,confirmed_bytes:123200,confirmed_frames:64,missing:[]};

test("the 10 kbps allowance includes both WAVs and excludes final padding and file headers",()=>{
  const full=timingBudget(timedSample);
  assert.equal(full.limit,98.56);
  assert.equal(full.audio,82+replySeconds);
  assert.equal(full.spare,full.limit-full.audio);
  assert.equal(full.ceiling,Math.floor(123200*8/full.audio));
  const short={...timedSample,seconds:1+8*60940/48000,frames:8,payload_bytes:8*1925};
  assert.ok(timingBudget(short).spare<0);
  assert.ok(timingBudget(short).ceiling<10000);
  const padded=timingBudget({...timedSample,file_bytes:121251});
  assert.equal(padded.limit,121251*8/10000);
  assert.ok(padded.spare<full.spare && padded.spare>0);
  assert.ok(timingBudget({...timedSample,frames:1,seconds:2.15,payload_bytes:1731,file_bytes:1}).spare<0);
});

test("the operator timer ignores partial, unrelated or inconsistent receipts and freezes once",()=>{
  assert.equal(maxWavFrames,64);
  assert.equal(validPlan({...defaultPlan,frames:64},1),false);
  const run=startTimer(timedSample,1000);
  assert.equal(timingReport(run),null);
  for (const patch of [{mode:"sc64"},{seed:1},{frames:63},{tag:"bad"},{confirmed_bytes:100},
      {confirmed_frames:63},{missing:[0]},{complete:false},{complete:false,confirmed_frames:1,missing:[1]}])
    assert.equal(finishTimer(run,{...fullReceipt,...patch},90000,89000),run);
  const final=finishTimer(run,fullReceipt,101000,90000);
  assert.equal(final.outcome.reason,"measured");
  assert.equal(final.outcome.elapsed_s,100);
  assert.equal(final.outcome.confirmed_bps,9856);
  assert.equal(finishTimer(final,fullReceipt,130000,120000),final);
  const exported=timingReport(final);
  assert.equal(exported.source,"operator-timed");
  assert.equal(exported.route_verified,false);
  assert.equal(exported.includes_operator_delay,true);
  assert.ok(!Object.hasOwn(exported,"wav_b64"));
  assert.equal(elapsedText(90.34),"01:30.3");
});

test("a clean reference or impossibly early return suppresses timing even with slow processing",()=>{
  const run=startTimer(timedSample,500);
  const minimum=run.started+1000*(timedSample.seconds+replySeconds);
  assert.equal(replySeconds,60640/48000);
  for (const [selected,checked] of [[600,700],[minimum-1,minimum-1],[minimum-2,minimum+5000]]) {
    const result=finishTimer(run,fullReceipt,checked,selected);
    assert.equal(result.outcome.reason,"too_short");
    assert.equal(timingReport(result).confirmed_bps,null);
  }
  const clean=finishTimer(run,fullReceipt,minimum+10000,minimum+1000,true);
  assert.equal(clean.outcome.reason,"clean_reply");
  assert.equal(timingReport(clean).confirmed_bps,null);
  assert.equal(finishTimer(run,fullReceipt,minimum,minimum).outcome.reason,"measured");
});

test("file payloads use exact per-mode bounds, carry no filename and preserve all octets",async()=>{
  for (const [mode,limit] of Object.entries({ofdm256:123172,ofdm64:92068,sc256:110756,sc64:75556})) {
    assert.equal(capacity(mode),limit);
    assert.equal(fileFrames(mode,limit),64);
    assert.equal(fileFrames(mode,limit+1),65);
    const file={bytes:new Uint8Array(limit)};
    assert.ok(validPayload({kind:"file",file},mode,NaN));
    await assert.rejects(readLocalFile({size:limit+1},mode),/nonempty/);
    await assert.rejects(readLocalFile({size:0},mode),/nonempty/);
  }
  const original=Uint8Array.from({length:256},(_,i)=>i);
  const f=await readLocalFile(new File([original],"local private name.fbn"),"sc64");
  assert.equal(validPayload({kind:"file"},"sc64",1),false);
  assert.deepEqual(payloadFields({kind:"synthetic"},"ofdm256",16),{frames:16});
  const fields=payloadFields({kind:"file",file:f},"sc64",8);
  assert.deepEqual(Object.keys(fields),["file_b64"]);
  assert.deepEqual(decodeAudio(fields.file_b64),original);
  assert.deepEqual(JSON.parse(reportJson(fields)),{});
});

test("only a fully verified single transfer offers an opaque .bin download",async()=>{
  const record={mode:"ofdm256",complete:true,frames:1,transfer_count:1,rejected_transfers:0,
    file_bytes:4,file_tag:"af".repeat(16),file_b64:"AP8KAA=="};
  for (const patch of [{complete:false},{transfer_count:2},{rejected_transfers:1},{file_tag:"../../file.exe"},
      {frames:2},{file_b64:null},{file_bytes:0}]) assert.equal(hasVerifiedFile({...record,...patch}),false);
  assert.throws(()=>verifiedDownload({...record,file_bytes:6}),/length/);
  const {name,blob}=verifiedDownload(record);
  assert.equal(name,"fireball-"+record.file_tag+".bin");
  assert.equal(blob.type,"application/octet-stream");
  assert.deepEqual(new Uint8Array(await blob.arrayBuffer()),Uint8Array.of(0,255,10,0));
  assert.ok(!reportJson(record).includes(record.file_b64));
});

test("the file timer excludes padding and header bytes and requires the same digest",()=>{
  const info={file_bytes:122000,file_tag:"f1".repeat(16)};
  const run=startTimer({...timedSample,...info},1000);
  assert.equal(finishTimer(run,fullReceipt,101000,90000),run);
  assert.equal(finishTimer(run,{...fullReceipt,...info,file_tag:"00".repeat(16)},101000,90000),run);
  const final=finishTimer(run,{...fullReceipt,...info},101000,90000);
  assert.equal(final.outcome.confirmed_bps,9760);
  assert.equal(final.outcome.confirmed_bytes,122000);
  assert.equal(timingReport(final).framed_bytes,123200);
});
