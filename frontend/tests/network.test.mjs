import test from "node:test";
import assert from "node:assert/strict";
import { attachmentWire, packetSource, weatherMail, weatherConditions } from "../src/network/weather.ts";
import { newest, suggestPeer, stationActions, stationRequest } from "../src/network/api.ts";
import { lastLink } from "../src/network/shared.ts";
import { pendingHF, savePendingHF } from "../src/network/resumeSettings.ts";

test("an interrupted HF session remembers only the matching pair's validated simulation settings",()=>{
  const original=Object.getOwnPropertyDescriptor(globalThis,"localStorage");
  const values=new Map();
  try {
    Object.defineProperty(globalThis,"localStorage",{configurable:true,value:{
      setItem:(k,v)=>values.set(k,v),getItem:k=>values.get(k),removeItem:k=>values.delete(k),
    }});
    const settings={snr_db:15,turnaround_ms:350,rounds:1};
    savePendingHF("A","B",{...settings,body:"never cache this"});
    assert.deepEqual(pendingHF("A","B"),settings);
    assert.doesNotMatch([...values.values()].join(""),/never cache/);
    assert.equal(pendingHF("B","A"),null);
    assert.equal(pendingHF("A","C"),null);
    for (const invalid of [{snr_db:0},{turnaround_ms:5001},{turnaround_ms:1.8},{rounds:"3"}]) {
      savePendingHF("A","B",{...settings,...invalid});
      assert.equal(pendingHF("A","B"),null);
    }
    values.set(values.keys().next().value,"broken");
    assert.equal(pendingHF("A","B"),null);
    savePendingHF("A","B",null);
    assert.equal(values.size,0);
    Object.defineProperty(globalThis,"localStorage",{configurable:true,get(){throw Error("disabled");}});
    savePendingHF("A","B",settings);
    assert.equal(pendingHF("A","B"),null);
  } finally {
    if (original) Object.defineProperty(globalThis,"localStorage",original);
    else delete globalThis.localStorage;
  }
});

test("each receipt indicates only the local observation of the last hop",()=>{
  assert.equal(lastLink({}),"");
  const r={arrival:{peer:"T2",link:"local",at:1}};
  assert.equal(lastLink(r,true),"Local profile via T2");
  r.arrival.link="resume";
  assert.match(lastLink(r),/simulation/);
  r.arrival.link="ip";
  assert.equal(lastLink(r,true),"IP node via T2");
  r.arrival.link="constructor";
  assert.equal(lastLink(r),"Other link");
});

test("WX2 attachments keep binary data intact and accept existing text exports",()=>{
  const raw = Uint8Array.from([87,88,50,90,0,7,0,2,6,7,1,2,3,4]);
  const b64 = Buffer.from(raw).toString("base64");
  assert.equal(attachmentWire(raw),b64);
  assert.equal(attachmentWire(new TextEncoder().encode("\n "+b64+" \n")),b64);
  assert.throws(()=>attachmentWire(raw.slice(0,-1)));
  assert.throws(()=>attachmentWire(new Uint8Array([0,1,2])));
  assert.throws(()=>attachmentWire(new Uint8Array(100000)));
  const frame = {from_callsign:"TEST2",origin:"simulation",wire_b64:b64,crc32_hex:"01020304",qth:{grid:"FN20"}};
  const draft = weatherMail(packetSource(frame));
  assert.equal(draft.files[0].data,b64);
  assert.equal(draft.files[0].name,"SIMULATED_WX2_01020304.wx2");
  assert.match(draft.body,/SIMULATED/);
  assert.match(draft.subject,/TEST2/);
  assert.equal(draft.to,undefined);
});

test("weather in a received envelope follows display units",()=>{
  const frame = {current:{temp_c:20,baro_hpa:1013.2,wind_kt:10}};
  assert.match(weatherConditions(frame,"aviation"),/20.0°C · 29.92 inHg · 10 kt/);
  assert.match(weatherConditions(frame,"metric"),/1013.2 hPa/);
  assert.match(weatherConditions(frame,{temperature:"°F",pressure:"inHg",wind:"mph"}),/68°F · 29.92 inHg · 12 mph/);
  assert.equal(weatherConditions({current:{}},"imperial"),"");
});

test("a stale poll cannot roll back a mutation or switch to another station",()=>{
  const a = {callsign:"T1",revision:4}, other = {callsign:"T2",revision:8};
  const current = {station:a, profiles:["T1"],modem:true};
  assert.equal(newest(current,{station:{...a,revision:1}},"T1").station,a);
  assert.equal(newest(current,{station:null},"T1").station,a);
  assert.equal(newest(current,{station:other},"T1").station,a);
  assert.equal(newest(current,{station:null},"T2").station,null);
  assert.equal(newest(current,{station:other},"T2").station,other);
});

test("exchange suggests the next hop for pending directed traffic",()=>{
  const station = {callsign:"T1",messages:[],routes:{"*":"R1",T3:"R2"},contacts:[{call:"P"}]};
  assert.equal(suggestPeer(station,["T1","T2"]),"T2");
  assert.equal(suggestPeer(station,["T1"]),"P");
  station.messages=[{to:"T2",status:"queued",trashed:true},{to:"T3",status:"failed"}];
  assert.equal(suggestPeer(station,[]),"R2");
  station.messages.splice(0,1,{to:"T2",status:"queued"});
  assert.equal(suggestPeer(station,[]),"R1");
  assert.equal(suggestPeer(station,["T2"],{to:"T3"}),"R2");
  assert.equal(suggestPeer(station,["T2"],{to:"T3",hop_limit:0}),"T3");
  assert.equal(suggestPeer({...station,routes:{}},["T2"],{to:"REMOTE"}),"REMOTE");
  station.messages=[{to:"T2",status:"queued",hop_limit:0}];
  assert.equal(suggestPeer(station,[]),"T2");
});

test("station command stamps its own profile and operation last and keeps attachment paths encoded",async t=>{
  const requests=[];
  t.mock.method(globalThis,"fetch",async (url,init)=>{
    assert.equal(url,"/api/network/station");
    assert.equal(init.headers["X-Signal-Lab"],"network");
    assert.equal(init.cache,"no-store");
    requests.push(JSON.parse(init.body));
    return Response.json({result:{id:"test"}});
  });
  let refreshed=0;
  const actions=stationActions("TEST1/P",async()=>{refreshed++},()=>({snr_db:20,turnaround_ms:350}));
  await actions.saveDraft({id:"T1",version:2,kind:"dm",to:"T2",body:"one"});
  await actions.send({id:"abc",draft_id:"T1",draft_version:3,kind:"dm",to:"T2",body:"one"});
  await actions.estimate({kind:"dm",to:"T2",body:"one"});
  await stationRequest("TEST1/P","state",{station:"T3",op:"configure"});
  assert.ok(requests.every(d=>d.station==="TEST1/P"));
  assert.deepEqual(requests.map(d=>d.op),["save","queue","estimate","state"]);
  assert.equal(requests[1].draft_version,3);
  assert.deepEqual(requests[1].input,{kind:"dm",to:"T2",body:"one"});
  assert.equal(requests[2].turnaround_ms,350);
  assert.equal(refreshed,2);
  assert.match(actions.fileUrl("id",1),/station=TEST1%2FP&id=id&index=1$/);
});

test("station API reports conflicts without treating them as successful writes",async t=>{
  t.mock.method(globalThis,"fetch",async()=>Response.json({detail:"Open a newer draft"},{status:409}));
  const actions=stationActions("T1",async()=>assert.fail(),()=>({}));
  await assert.rejects(actions.deleteDraft("1",4),/newer draft/);
});
