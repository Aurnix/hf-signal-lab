import test from "node:test";
import assert from "node:assert/strict";
import { answerLocally, brief, briefingDraft, draftReview, reviewIssue, series, snapshot } from "../src/briefing.ts";

const now = Date.parse("2026-12-31T07:00:00Z");
const fresh = { state: "fresh", expires_at: "2026-12-31T07:05:00Z" };
const row = { temp_c: 0, wind_kt: 0, precip_prob: 0, gust_kt: 0, pressure_hpa: 1000 };
const dashboard = () => ({
  location: { name: "Private station name" },
  weather: {
    model: "best_match", fetched_at: "2026-12-31T06:59:00Z", timezone: "Europe/Paris",
    current: { sources: { temp: "METAR:EXAMPLE" }, temp_c: 0, humidity: 0, wind_kt: 0, baro_trend_3h: 0 },
    health: { alerts: fresh, surface: fresh, forecast: fresh },
    hourly: [
      { ...row, offset_h: 0, gust_kt: 33 },
      { ...row, offset_h: 1 },
      { ...row, offset_h: 6, pressure_hpa: 994, weather_code: 95, gust_kt: 20, precip_prob: 80,
        time: "2026-12-31T14:00" },
      { ...row, offset_h: 24, gust_kt: 60 },
    ],
    grid_48h: [], alerts: [],
  },
  space_weather: { kp: 0, sfi: 150 },
});

test("briefings honor zero, selected units, horizon, storm timing and the station's clock", () => {
  const b = brief(dashboard(), "metric", 6, now);
  assert.equal(b.caution, false);
  assert.match(b.facts.surface, /0.0°C · wind 0 km\/h · 0% humidity/);
  assert.match(b.facts.pressure, /held steady/);
  assert.match(b.summary.thunder, /thunderstorm signal at \+6h \(12-31 14:00\)/);
  assert.match(b.summary.wind_kt, /37 km\/h/);
  assert.match(b.summary.precip_prob, /80%/);
  assert.match(b.summary.pressure_hpa, /falls 6.0 hPa/);
  assert.match(b.facts.coverage, /2\/6 hourly/);
  assert.match(answerLocally("at 6 hours", b), /Europe\/Paris.*994.0 hPa/);
  assert.match(answerLocally("What happens by +24h?", b), /No direct reading/);
  assert.match(answerLocally("Space weather?", b), /Kp 0/);
  assert.match(answerLocally("What does the forecast say?", b), /thunderstorm/);
  assert.match(brief(dashboard(), "imperial", 24, now).summary.wind_kt, /60 kt/);
});

test("review drafts only the displayed grid and weather, with no address or attachments", () => {
  const d = dashboard();
  d.location.lat = 40.79001;
  const b = brief(d,"metric",6,now);
  const draft = briefingDraft(b,"FN10bt");
  assert.deepEqual(Object.keys(draft),["subject","body"]);
  assert.equal(draft.subject,"Weather · FN10bt · 6h");
  for (const text of ["FN10bt","2026-12-31 06:59Z","Europe/Paris","80%","0.0°C","37 km/h","2/6"]) {
    assert.ok(draft.body.includes(text),text);
  }
  assert.doesNotMatch(draft.body,/40\.79001|Private station name|solar flux|on disk/);
  assert.doesNotMatch(briefingDraft(b,"arbitrary\nsubject").subject,/arbitrary|\n/);
});

test("briefing text retains failed sync and simulated report warnings", () => {
  const d = dashboard();
  assert.match(briefingDraft(brief(d,"imperial",24,now,true),"CM96bo").body,/Sync failed/);
  d.hf_rx_meta = {active:true,origin:"simulation",crc32_hex:"00000001"};
  const text = briefingDraft(brief(d,"imperial",24,now),"CM96bo").body;
  assert.match(text,/SIMULATED/);
  assert.match(text,/Current status unknown/);
  assert.match(text,/Gaps can hide changes/);
});

test("saved WX2 uses only transmitted forecast points, with a separate cache inventory", () => {
  const d = dashboard();
  d.hf_rx_meta = { active: true, origin: "simulation", crc32_hex: "FEEDCAFE" };
  d.weather.grid_48h = [{ label: "+12h", temp_c: -10, precip_prob: null, wind_kt: 8, condition_abbr: "TSRA" }];
  d.offline_readiness = {
    gfs_cycle_utc: "2026-12-31T06:00Z",
    gfs_runs: [{ cycle_utc: "2026-12-31T06:00Z", cached_fhrs: [0,6,12] }],
  };
  const b = brief(d, "imperial", 12, now);
  assert.equal(b.caution, true);
  assert.match(b.facts.source, /SIMULATED · WX2 FEEDCAFE/);
  assert.match(b.facts.alerts, /Current status unknown/);
  assert.match(b.summary.thunder, /\+12h/);
  assert.match(b.summary.wind_kt, /8 kt.*No gust data/);
  assert.match(b.summary.precip_prob, /No precipitation/);
  assert.match(answerLocally("+6h", b), /No direct reading/);
  assert.match(answerLocally("What's cached?", b), /\+18h missing/);
  assert.deepEqual(series(b.rows, "pressure_hpa"), []);
  assert.doesNotMatch(snapshot(b), /994|80%|Private station/);
});

test("stale data, failed synchronization and simulated PWS stay visible", () => {
  const d = dashboard();
  const stale = brief(d, "metric", 24, now + 301000);
  assert.match(stale.facts.alerts, /unknown/);
  assert.match(stale.facts.source, /stale/);
  assert.match(stale.facts.coverage, /stale/);
  const failed = brief(d, "metric", 24, now, true);
  assert.match(failed.facts.source, /Sync failed/);
  assert.doesNotMatch(failed.facts.alerts, /No active/);
  d.weather.pws = { source: "simulation", station_name: "Private station" };
  d.weather.current.sources = { temp: "PWS:Private station" };
  assert.match(brief(d, "aviation", 24, now).facts.source, /Simulated/);
  assert.doesNotMatch(snapshot(brief(d, "aviation", 24, now)), /Private station/);
});

test("no missing reading becomes a dry, calm or clear prediction", () => {
  const d = dashboard();
  d.weather.hourly = [{ offset_h: 6, wind_kt: NaN, precip_prob: -1 }];
  d.weather.current = { sources: {} };
  d.weather.health = {};
  const b = brief(d, "imperial", 12, now);
  assert.match(b.facts.surface, /No surface/);
  assert.match(b.facts.outlook, /No wind forecast/);
  assert.match(b.facts.outlook, /No precipitation/);
  assert.match(answerLocally("Is it safe?", b), /cannot determine safety/);
  assert.doesNotMatch(snapshot(b), /NaN|undefined|Infinity|No active/);
  assert.doesNotMatch(snapshot(b), /-1%/);
});

test("disk points get separate validity times and never supplement a packet or another run", () => {
  const d = dashboard();
  const disk = { cycle_utc: "2026-12-31T06:00:00Z", points: [
    { valid_time: "2026-12-31T18:00:00Z", fhr: 12, temp_c: 20, pressure_hpa: 973, wind_kt: 5 }
  ] };
  d.offline_readiness = { gfs_cycle_utc: disk.cycle_utc };
  const get = () => brief(d, "imperial", 24, now, false, disk);
  assert.match(answerLocally("What's cached?", get()), /f012 · 2026-12-31 18:00Z · 68°F · 5 kt · 973/);
  assert.doesNotMatch(answerLocally("+12h", get()), /973/);
  d.hf_rx_meta = { active: true, origin: "import", crc32_hex: "FEEDCAFE" };
  assert.doesNotMatch(snapshot(get()), /973/);
  delete d.hf_rx_meta;
  d.offline_readiness.gfs_cycle_utc = "2026-12-31T00:00:00Z";
  assert.doesNotMatch(snapshot(get()), /973/);
});

test("a new disk read replaces out-of-date lead coverage after map playback", () => {
  const d = dashboard();
  const cycle_utc = "2026-12-31T06:00:00Z";
  d.offline_readiness = { gfs_cycle_utc:cycle_utc, gfs_runs:[{cycle_utc,cached_fhrs:[0]}] };
  const disk = {cycle_utc,points:[0,6,12].map(fhr => ({...row,fhr,valid_time:new Date(Date.parse(cycle_utc)+fhr*3600000).toISOString()}))};
  assert.match(brief(d,"imperial",6,now).facts.cache,/Missing frames/);
  const b = brief(d,"imperial",6,now,false,disk);
  assert.match(b.facts.cache,/Frames on disk/);
  assert.doesNotMatch(b.facts.cache,/Missing frames/);
  assert.deepEqual(d.offline_readiness.gfs_runs[0].cached_fhrs,[0]);
});

test("a time-only hour is a gap, a gust and condition answer is usable even when other fields are missing", () => {
  const d = dashboard();
  d.weather.hourly = [{ offset_h:1, time:"2027-01-01T08:00", weather_code:-1, condition_abbr:"UNK" },
    {offset_h:6, wind_kt:15, gust_kt:60, weather_code:95}];
  const b = brief(d, "imperial", 6, now);
  assert.match(b.facts.coverage,/1\/6 hourly points/);
  const answer = answerLocally("Thunderstorms and gusts at +6h?", b);
  assert.match(answer,/Gusts 60 kt/);
  assert.match(answer,/Thunderstorm/);
  assert.match(snapshot(b),/60 kt Thunderstorm/);
  assert.match(answerLocally("+1h", b),/No direct reading/);
});

test("later unexpired alerts precede expired entries and are retained in the draft", () => {
  const d = dashboard();
  const old = {event:"Ended",severity:"Minor",expires:new Date(now-200).toISOString()};
  d.weather.alerts = [old,old,old,{event:"New advisory",severity:"Minor"},{event:"Urgent",severity:"Extreme"}];
  const b = brief(d,"metric",6,now);
  assert.match(b.facts.alerts,/Urgent, New advisory/);
  assert.doesNotMatch(b.facts.alerts,/Ended/);
  assert.match(briefingDraft(b,"CM96bo").body,/Urgent/);
  assert.equal(d.weather.alerts[0],old);
});

test("a review stays frozen when an advisory arrives or the last check expires", () => {
  const d = dashboard();
  const location = { ...d.location, id:"a", grid:"FN10bt", lat:40.79, lon:-77.9 };
  const prepare = (time = now) => draftReview(brief(d,"imperial",24,time), location, "FIELD1");
  const old = prepare();
  assert.equal(reviewIssue(old,prepare()),null);
  assert.equal(reviewIssue(old,prepare(now+301000)),"weather");
  d.weather.alerts = [{event:"New warning",severity:"Extreme"}];
  const latest = prepare();
  assert.equal(reviewIssue(old,latest),"weather");
  assert.match(old.draft.body,/No active NWS/);
  assert.match(latest.draft.body,/New warning/);
  assert.equal(reviewIssue(latest,prepare()),null);
  assert.equal(reviewIssue(latest,{...latest,draft:{...latest.draft,subject:"Updated"}}),"weather");
  assert.deepEqual(Object.keys(latest.draft),["subject","body"]);
  assert.doesNotMatch(JSON.stringify(latest.draft),/FIELD1|Private station|40\.79/);
});

test("a different location in the same grid needs review and profile changes block handoff", () => {
  const report = brief(dashboard(),"metric",12,now);
  const location = {id:"a",name:"Ridge",grid:"FN10bt",lat:40.79,lon:-77.90};
  const review = draftReview(report,location,"FIELD1");
  const moved = draftReview(report,{...location,lat:40.791},"FIELD1");
  assert.deepEqual(review.draft,moved.draft);
  assert.equal(reviewIssue(review,moved),"location");
  assert.equal(reviewIssue(review,draftReview(report,{...location,id:"b"},"FIELD1")),"location");
  assert.equal(reviewIssue(review,null),"unavailable");
  assert.equal(reviewIssue(review,{...moved,from:"FIELD2"}),"profile");
  assert.equal(reviewIssue(review,{...review,from:""}),"profile");
  assert.equal(reviewIssue({...review,from:""},review),"profile");
});

test("sparse gust coverage stays explicit beside the stronger sustained wind", () => {
  const d = dashboard();
  d.weather.hourly = [{offset_h:1,wind_kt:0,gust_kt:0},{offset_h:7,wind_kt:55,gust_kt:null}];
  const b = brief(d,"imperial",24,now);
  const text = briefingDraft(b,"FN10bt").body;
  assert.match(text,/Strongest wind 55 kt at \+7h/);
  assert.match(text,/0 kt at \+1h\. Gust data at 1 of 2 points/);
  assert.match(answerLocally("Gusts at +7h?",b),/Gusts unknown/);
});
