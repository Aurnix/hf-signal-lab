import assert from "node:assert/strict";
import test from "node:test";
import { compareBulletins, wordChange } from "../src/bulletinCompare.ts";
import { acceptBulletin, newestHistory, readHistory, saveHistory } from "../src/bulletinHistory.ts";

const id = "NWS_OFFSHORE_NE";
const issue = (body, hour, extra={}) => ({
  id, ok: true, body, title: "Test offshore waters", region: "Test area", category: "OFFSHORE",
  fetched_at: "2027-01-01T" + String(hour).padStart(2,"0") + ":00:00Z", ...extra,
});
const first = `FZNT21 KWBC 010600
OFFNT1

ANZ800-011200-
Outer harbor-
100 AM EST Fri Jan 1 2027
.TODAY...West winds 10 to 15 kt. Seas 2 ft.
Showers after 1800 UTC.
.TONIGHT...Winds diminishing.
$$

ANZ805-011200-
South channel-
100 AM EST Fri Jan 1 2027
.TODAY...Patchy fog.
$$`;
const second = `FZNT21 KWBC 011200
OFFNT1

ANZ800-011800-
Outer harbor-
700 AM EST Fri Jan 1 2027
.TODAY...West winds 15 to 20 kt. Seas
2 ft. Showers after 1500 UTC.
.TONIGHT...Winds diminishing.
$$`;

test("a wind revision, changed rain timing and removed zone give exactly three changes", () => {
  const {sections,changes,metadataChanged} = compareBulletins(first, second);
  assert.equal(metadataChanged, true);
  assert.deepEqual(changes.map(c=>[c.title,c.kind]),[
    ["ANZ800 · Outer harbor","Revised"], ["ANZ800 · Outer harbor","Revised"],
    ["ANZ805 · South channel","Section removed"],
  ]);
  assert.equal(changes[1].after,"Showers after 1500 UTC.");
  assert.equal(changes[2].before,".TODAY...Patchy fog.");
  assert.equal(changes[2].after,"");
  assert.equal(sections.find(s=>s.id==="zone:ANZ805").missing,true);
  assert.deepEqual(wordChange(changes[0].before,changes[0].after),
    { start: ".TODAY...West winds", changed: "10 to 15", end: "kt." });
  assert.equal(compareBulletins(second,first).changes.at(-1).kind,"Section added");
});

test("rewrapping does not count as a change, including while a different sentence changes", () => {
  assert.equal(compareBulletins(first,first.replaceAll(" ","\r\n")).changes.length,0);
  const revised = first.replace("2 ft.", "2\n  ft.").replace("10 to", "12 to");
  const changes = compareBulletins(first, revised).changes;
  assert.equal(changes.length,1);
  assert.equal(changes[0].after,".TODAY...West winds 12 to 15 kt.");
  const times = first.replaceAll("011200-", "011500-").replaceAll("100 AM","400 AM");
  assert.equal(compareBulletins(first,times).metadataChanged,true);
  assert.deepEqual(compareBulletins(first,times).changes,[]);
});

test("renames keep a stable zone and free-text names need a unique match", () => {
  const zone = compareBulletins(first,first.replace("Outer harbor-", "Outer\nharbor east-")).changes;
  assert.equal(zone[0].id,"zone:ANZ800");
  assert.equal(zone[0].kind,"Heading changed");
  const [rename] = compareBulletins("Inner bay:\nSteady.", "Lower bay:\nSteady.").changes;
  assert.equal(rename.kind,"Heading changed");
  assert.equal(rename.otherId,"section:INNER BAY");
  const ambiguous = compareBulletins("A:\nSteady.\nB:\nSteady.","C:\nSteady.");
  assert.ok(ambiguous.changes.every(c=>c.kind!=="Heading changed"));
  const repeated = compareBulletins("Bay:\nFog.\nBay:\nRain.", "Bay:\nFog.\nBay:\nClear.");
  assert.equal(repeated.changes[0].kind,"Repeated heading");
});

test("lettered sections, high seas headings and an unknown format retain changed passages", () => {
  const sw = ":Issued: 2027 Jan 1 0600 UTC\nA. NOAA Activity\nOne.\nB. NOAA Outlook\nTwo.";
  const changed = compareBulletins(sw,sw.replace("0600","1200").replace("Two.","Three."));
  assert.deepEqual(changed.changes.map(c=>c.title),["B. NOAA Outlook"]);
  assert.equal(compareBulletins(".WARNINGS.\nFog.",".WARNINGS.\nRain.").changes[0].title,"WARNINGS");
  assert.deepEqual(compareBulletins("First. Last.","First. New. Last.").changes.map(c=>[c.before,c.after]),[["","New."]]);
  assert.equal(compareBulletins("Calm.","<tag>Calm.</tag>").changes[0].after,"<tag>Calm.</tag>");
  assert.equal(compareBulletins(undefined,first).changes.length,0);
  assert.equal(compareBulletins(undefined,first).sections.length,3);
});

test("large replacements fall back to bounded work and still show both texts", () => {
  const a="A word. ".repeat(2400), b="B word. ".repeat(2200);
  const [change] = compareBulletins(a,b).changes;
  assert.equal(change.before,a.trim());
  assert.equal(change.after,b.trim());
  assert.deepEqual(wordChange("Clear", "Clear later"), {start:"Clear", changed:"", end:""});
});

test("time rows stay together and advisories next to a timestamp remain visible", () => {
  const table = "A. NOAA Activity\n00-03UT   4.20    2.00\n03-06UT   3.33   2.00\n06-09UT    2.00   1.33";
  const changes = compareBulletins(table, table.replace("3.33", "6.33")).changes;
  assert.deepEqual(changes.map(c => c.after), ["03-06UT 6.33 2.00"]);
  for (const prefix of [":Issued: 2027 Jan 01 0600 UTC", "0430 UTC FRI JAN 01 2027", "FZNT21 KWBC 010600"]) {
    const result = compareBulletins(prefix + "\nCloudy.", prefix + " Correction in effect.\nCloudy.");
    assert.match(result.changes[0].after, /Correction in effect/);
  }
});

test("a removed zone and a wind change survive a paragraph reflow without a false third change", () => {
  const next = second.replace("1500 UTC", "1800 UTC");
  assert.deepEqual(compareBulletins(first, next).changes.map(c => c.kind), ["Revised", "Section removed"]);
  const absent = acceptBulletin(id, {latest: issue(first,6), pin:{id:"zone:ANZ805", title:"South channel"}}, issue(next,12));
  assert.equal(absent.history.pin.id, "zone:ANZ805");
  const again = acceptBulletin(id, absent.history, issue(first.replace("10 to 15","12 to 16"),18));
  assert.equal(again.history.pin.id, "zone:ANZ805");
  assert.equal(compareBulletins(again.history.previous.body,again.history.latest.body).changes.at(-1).kind,"Section added");
});

test("unknown retrieval times and damaged browser values cannot replace a usable issue", () => {
  const dated = {latest:issue(first,6)};
  const missing = {latest:issue(second,12,{fetched_at:undefined})};
  assert.equal(newestHistory(dated, missing), dated);
  assert.equal(newestHistory(missing, dated), dated);
  assert.equal(acceptBulletin(id, dated, missing.latest).status,"older");
  const read = data => readHistory(id,{getItem:()=>JSON.stringify(data)});
  assert.equal(read({latest:issue(first,6,{compression_ratio:"3"})}),undefined);
  assert.equal(read({latest:issue(first,6),previous:issue(first,1)}).previous,undefined);
  assert.equal(read({latest:issue(first,6),previous:issue(second,15)}).previous,undefined);
  assert.equal(read({latest:issue(first,6),pin:{id:12,title:"wrong"}}).pin,undefined);
});

test("a pair only advances on a different, usable bulletin for the same product", () => {
  const initial = acceptBulletin(id,undefined,issue(first,6)).history;
  const next = acceptBulletin(id,initial,issue(second,12)).history;
  const updated = acceptBulletin(id,next,issue(second.replace(/ /g,"\t"),14));
  assert.equal(updated.status,"unchanged");
  assert.equal(updated.history.previous.body, first);
  assert.equal(updated.history.latest.fetched_at,issue("",14).fetched_at);
  for (const r of [issue(" ",15), issue(second,15,{id:"OTHER"}), issue(second,15,{ok:false})]) {
    assert.throws(()=>acceptBulletin(id,next,r));
  }
  for (const r of [issue(first,6,{from_cache:true}),issue(first,18,{stale:true,error:"Offline"})]) {
    assert.equal(acceptBulletin(id,next,r).history,next);
  }
  const third = acceptBulletin(id,next,issue("Another forecast",18)).history;
  assert.equal(third.previous.body,second);
  assert.equal(third.previous.previous,undefined);
  const other=acceptBulletin("OTHER",next,issue(first,20,{id:"OTHER"})).history;
  assert.equal(other.previous,undefined);
  assert.equal(acceptBulletin(id,undefined,issue(first,3,{stale:true})).status,"stale");
});

test("browser storage isolates pins and originals, preserves newer data and tolerates quota failure", () => {
  const memory = new Map();
  const store = { getItem:key=>memory.get(key)??null, setItem:(key,value)=>memory.set(key,value) };
  const before = {latest:issue(first,6),pin:{id:"zone:ANZ805",title:"South channel"}};
  const after = acceptBulletin(id,before,issue(second,12)).history;
  assert.equal(saveHistory(after,store),true);
  assert.equal(saveHistory(before,store),false);
  assert.deepEqual(readHistory(id,store),after);
  assert.equal(readHistory("OTHER",store),undefined);
  assert.equal(readHistory("OTHER",{getItem:()=>JSON.stringify(before)}),undefined);
  assert.equal(readHistory(id,{getItem:()=>"{bad data"}),undefined);
  const blocked = {getItem(){throw new Error("blocked")},setItem(){throw new Error("quota")}};
  assert.equal(saveHistory(after,blocked),false);
  assert.equal(readHistory(id,blocked),undefined);
  assert.equal(saveHistory({latest:issue("x".repeat(200000),18)},store),false);
  assert.deepEqual(readHistory(id,store),after);
});
