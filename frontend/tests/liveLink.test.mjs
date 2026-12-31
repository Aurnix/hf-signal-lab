import test from "node:test";
import assert from "node:assert/strict";
import { LiveLink, linkConfirmation } from "../src/network/liveLink.ts";

const grant={station:"ALICE",peer:"HUB",expires_in:900,session:"Z".repeat(32)};
const ok={station:"ALICE",peer:"HUB",sent_bytes:26,received_bytes:26,
  received:0,receipts:0,duplicates:0,acked:0,relayed:0,partial_files:0,partial_bytes:0,partial_total_bytes:0};
function setup(response) {
  let ms=0;
  const history=[],updates=[],reasons=[];
  let refreshes=0;
  const request=async (station,op,data)=>{
    history.push({station,op,data});
    if (op==="mailbox_link_poll") return response ? response(history.length):ok;
    assert.equal(op,"mailbox_link_stop");
  };
  const link=new LiveLink(grant,{update:s=>updates.push(s),refresh:()=>refreshes++,ended:r=>reasons.push(r)},request,()=>ms);
  return {link,history,updates,reasons,refreshes:()=>refreshes,tick:(next,visible=true)=>{ms=next;return link.advance(visible);}};
}

test("link activation has distinct consent and does not expose a session to rendered state",()=>{
  assert.equal(linkConfirmation("ALICE","HUB"),"LINK ALICE -> HUB 15 MIN");
  for(const invalid of [{peer:"ALICE"},{station:"?"},{session:"bad"},{expires_in:901}]) {
    assert.throws(()=>new LiveLink({...grant,...invalid},{}));
  }
  const {link,history}=setup();
  assert.equal(history.length,0);
  assert.equal("session" in link.snapshot(),false);
});

test("a live session waits for a visible view, drains real traffic, then backs off on idle",async()=>{
  const s=setup(n=>n===1?{...ok,received:2,receipts:1,received_bytes:210}:ok);
  await s.tick(0,false);
  assert.equal(s.history.length,0);
  await s.tick(100);
  assert.deepEqual(s.history[0],{station:"ALICE",op:"mailbox_link_poll",data:{peer:"HUB",session:grant.session}});
  assert.equal(s.refreshes(),1);
  await s.tick(1099);
  assert.equal(s.history.length,1);
  await s.tick(1100);
  await s.tick(6099);
  assert.equal(s.history.length,2);
  await s.tick(6100,false);
  assert.equal(s.history.length,2);
  await s.tick(6110);
  assert.equal(s.history.length,3);
  assert.equal(s.refreshes(),1);
  assert.deepEqual(s.link.snapshot(),{peer:"HUB",polls:3,until:900000,received:2,receipts:1,bytes:340,partial:0});
});

test("overlapping ticks and replies in flight cannot restart a stopped link",async()=>{
  let finish;
  const s=setup(()=>new Promise(resolve=>{finish=resolve;}));
  const exchange=s.tick(0);
  await s.tick(12000);
  s.link.stop();
  s.link.stop();
  finish({...ok,received:1,received_bytes:299});
  await exchange;
  await s.tick(60000);
  assert.deepEqual(s.history.map(h=>h.op),["mailbox_link_poll","mailbox_link_stop"]);
  assert.deepEqual(s.reasons,["stopped"]);
  assert.deepEqual(s.updates,[]);
  assert.equal(s.refreshes(),0);
});

test("an expired or failed link requires new consent and never silently retries",async()=>{
  const s=setup();
  await s.tick(900000,false);
  await s.tick(901000);
  assert.deepEqual(s.reasons,["expired"]);
  assert.deepEqual(s.history.map(h=>h.op),["mailbox_link_stop"]);
  for(const failure of [()=>{throw Error("unavailable");},()=>({...ok,peer:"OTHER"}),()=>({...ok,station:"OTHER"})]){
    const a=setup(failure);
    await a.tick(0);
    await a.tick(59000);
    assert.deepEqual(a.reasons,["failed"]);
    assert.deepEqual(a.history.map(h=>h.op),["mailbox_link_poll","mailbox_link_stop"]);
  }
});
