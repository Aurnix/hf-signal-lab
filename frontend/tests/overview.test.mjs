import test from "node:test";
import assert from "node:assert/strict";
import { alertLine, chance, degrees, highlights, percent, relative, slots, sourceState, stamp } from "../src/overview.ts";

const now = Date.parse("2027-01-02T23:59:00Z");
const fresh = {state:"fresh",expires_at:"2027-01-03T00:01:00Z"};
const d = () => ({weather:{
  current:{ sources:{} }, health:{alerts:fresh}, alerts:[],
  hourly:[
    {offset_h:0, temp_c:1, gust_kt:80, precip_prob:100},
    {offset_h:1, time:"2027-01-03T00:00", temp_c:0, gust_kt:0, precip_prob:0},
    {offset_h:3, time:"2027-01-03T02:00", temp_c:5, gust_kt:30, precip_prob:82},
    {offset_h:12, temp_c:-2, gust_kt:25, precip_prob:82},
    {offset_h:13, temp_c:-5, gust_kt:95, precip_prob:100},
  ], grid_48h:[{label:"+06h",temp_c:-1,wind_kt:0},{label:"+12h",temp_c:6,wind_kt:7}]
}});

test("horizon excludes current conditions and keeps missing hours as gaps", () => {
  const data=d();
  const rows=slots(data,12);
  assert.equal(rows.length,12);
  assert.equal(rows[1],null);
  assert.equal(rows[0].offset_h,1);
  assert.equal(rows.at(-1).offset_h,12);
  assert.deepEqual(highlights(rows,"imperial").map(h=>h.row.offset_h),[3,3,12]);
  assert.deepEqual(highlights(slots(data,24),"imperial").map(h=>h.row.offset_h),[13,13,13]);
  assert.equal(stamp(rows[0]),"00:00");
  assert.equal(stamp(rows[0],true),"2027-01-03 00:00");
  assert.equal(stamp(rows[11]),"+12h");
});

test("only original six-hour records are eligible for saved highlights", () => {
  const data=d();
  data.hf_rx_meta={active:true};
  data.weather.grid_48h.push({label:"bogus",wind_kt:200});
  const rows=slots(data,24);
  assert.deepEqual(rows.map(r=>r?.offset_h),[6,12,undefined,undefined]);
  const [rain,wind,temp]=highlights(rows,"metric");
  assert.equal(rain.row,undefined);
  assert.equal(wind.label,"Peak wind");
  assert.equal(wind.value,"13 km/h");
  assert.equal(temp.value,"-1.0°C");
  assert.match(alertLine(data,now,false),/unknown/);
});

test("unknown readings are excluded, actual zero and mixed unit settings survive", () => {
  for (const precip_prob of [null,undefined,NaN,Infinity,-1,101]) {
    assert.equal(chance({precip_prob}),null);
    assert.equal(percent({precip_prob}),"—");
  }
  assert.equal(degrees({temp_c:null,temp_f:32},"metric"),"0.0°C");
  assert.equal(degrees({temp_c:null,temp_f:null},"metric"),"—");
  assert.deepEqual(highlights([null,d().weather.hourly[1]],"imperial").map(h=>h.value),["0%","0 kt","32°F"]);
  assert.deepEqual(highlights([null],"metric").map(h=>h.value),["—","—","—"]);
});

test("age and health distinguish last-known, unsupported, stale and unknown dates", () => {
  assert.equal(relative("2027-01-02T23:49:00Z",now),"10 min ago");
  assert.equal(relative("2027-01-02T23:59:00Z",now),"just now");
  assert.equal(relative("2027-01-03T00:20:00Z",now),"check clock");
  assert.equal(relative(null,now),"time unknown");
  assert.equal(sourceState(fresh,now,true),"Last known");
  assert.equal(sourceState(fresh,now+120000,false),"Stale");
  assert.equal(sourceState({state:"unsupported"},now,false),"No coverage");
  assert.equal(sourceState(undefined,now,false),"Unavailable");
});

test("empty, failed, expired, unsupported and active alert lists have distinct messages", () => {
  const data=d();
  assert.match(alertLine(data,now,false),/^No NWS alerts/);
  assert.match(alertLine(data,now,true),/unknown/);
  data.weather.alerts=[{expires:"2027-01-03T05:00:00Z"}];
  assert.match(alertLine(data,now,false),/^1 NWS alert /);
  data.weather.alerts.push({expires:"2027-01-02T23:00:00Z"});
  assert.match(alertLine(data,now,false),/expired/);
  data.weather.health.alerts={state:"unsupported"};
  assert.match(alertLine(data,now,false),/2 model advisories · outside NWS/);
  assert.match(alertLine(null,now,false),/unknown/);
});


test("the overview preserves real zero humidity and flags a stale model alongside fresh surface readings", async () => {
  const {hasSurface, surfaceState} = await import("../src/readingStatus.ts");
  assert.equal(hasSurface({humidity:0}),true);
  assert.equal(hasSurface({condition_abbr:"UNK"}),false);
  const data=d();
  data.weather.current={temp_f:39,humidity:73,sources:{temp:"METAR:KAAA",humidity:"MODEL"}};
  data.weather.health={surface:fresh,aviation:fresh,model:{state:"stale"}};
  assert.equal(surfaceState(data,now),"mixed");
  data.weather.hourly=[{offset_h:1,time:"2026-01-01T01:00",condition_abbr:"UNK",weather_code:-1}];
  assert.ok(slots(data,12).every(p=>p===null));
});

test("a sparse gust series cannot hide a stronger sustained wind in the highlight", () => {
  const calm = {offset_h:1,wind_kt:0,gust_kt:0};
  const windy = {offset_h:23,wind_kt:55,gust_kt:null};
  const data = d();
  data.weather.hourly = [calm,windy];
  assert.equal(highlights(slots(data,12),"imperial")[1].value,"0 kt");
  const wind = highlights(slots(data,24),"imperial")[1];
  assert.equal(wind.label,"Peak wind");
  assert.equal(wind.value,"55 kt");
  assert.equal(wind.row,windy);
  const gust = {offset_h:8,wind_kt:null,gust_kt:60};
  assert.deepEqual(highlights([windy,null,gust],"metric")[1],{label:"Peak gust",value:"111 km/h",row:gust});
  assert.equal(highlights([{wind_kt:-1,gust_kt:NaN}],"imperial")[1].value,"—");
});
