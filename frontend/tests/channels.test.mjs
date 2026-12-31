import test from "node:test";
import assert from "node:assert/strict";
import {ChannelDraft} from "../src/network/channelDraft.ts";
import {byteLength, channelDelivery, directory, draftId, mentionAt, mentionParts, searchMessages,
  slugPattern, targetContent, threadIndex, uploadSize} from "../src/network/channelTools.ts";

test("channel publication, next-hop confirmations and destination delivery are distinct",()=>{
  const handoff={count:1,peer:"HUB",link:"ip",at:20};
  assert.equal(channelDelivery({status:"published"}),"Published locally");
  assert.equal(channelDelivery({status:"published",handoff}),"Confirmed by HUB");
  assert.equal(channelDelivery({status:"published",handoff:{...handoff,count:3}}),"3 peers confirmed");
  assert.equal(channelDelivery({status:"forwarded",handoff}),"Handed to HUB");
  assert.equal(channelDelivery({status:"delivered",handoff}),"Delivered");
  assert.equal(channelDelivery({status:"queued",handoff}),"Queued locally");
});

const post = {id:"1",sender:"W1AAA",kind:"post",topic:"skywave/general",body:"Check @n0call",
  read:false,status:"received",files:[{name:"weather.wx2"}]};
const dm = {...post,id:"2",kind:"dm",topic:"",to:"N0CALL",body:"Copy",files:[]};
const station = {
  callsign:"N0CALL", topics:[{topic:"skywave/general",joined:true},{topic:"old/log",joined:false}],
  drafts:[{kind:"dm",to:"K2XYZ"},{kind:"post",topic:"skywave/general",parent:"1"}],
};

test("directory separates topic posts, directed chats and relay traffic, including unread reactions",()=>{
  const reaction = {...post,id:"3",kind:"reaction",parent:"1",body:"👍"};
  const index = directory({...station,messages:[post,dm,reaction,{...reaction,id:"4"},
    {...dm,id:"5",to:"X1OTHER"}, {...dm,id:"6",sender:"N0CALL",to:"W1AAA",status:"queued"},
    {...dm,id:"7",kind:"mail"}, {...post,id:"8",trashed:true}, {...dm,id:"9",archived:true}]});
  assert.deepEqual([...index.groups.keys()],["skywave"]);
  assert.deepEqual(index.rooms.get("@W1AAA").map(m=>m.id),["2","6"]);
  assert.deepEqual(index.unread.get("skywave/general"),["1","3","4"]);
  assert.equal(index.rooms.get("skywave/general").length,1);
  assert.deepEqual([...index.reactions.get("1").get("👍")],["W1AAA"]);
  assert.ok(index.drafts.get("skywave/general").has("1"));
  assert.ok(index.peers.has("@K2XYZ"));
});

test("thread roots tolerate delayed originals and orphaned or cyclic references",()=>{
  const posts = [{id:"b",parent:"a"},{id:"c",parent:"b"},{id:"a"},{id:"d",parent:"missing"},
    {id:"e",parent:"f"},{id:"f",parent:"e"}];
  const tree = threadIndex(posts);
  assert.deepEqual(tree.threads.get("a").map(m=>m.id),["a","b","c"]);
  assert.equal(tree.roots.get("d"),"d");
  assert.equal(tree.roots.get("e"),tree.roots.get("f"));
});

test("mention completion and search preserve source text and avoid false matches in email",()=>{
  const body = "Hi @N0CALL! (@W1AAA/P)\nuser@example.org, @N0CALL-2";
  const parts = mentionParts(body);
  assert.equal(parts.map(p=>p.text).join(""),body);
  assert.deepEqual(parts.flatMap(p=>p.call?[p.call]:[]),["N0CALL","W1AAA/P","N0CALL-2"]);
  assert.deepEqual(mentionAt("Hi @w1",6),{start:3,end:6,prefix:"W1"});
  assert.equal(mentionAt("Hi @w1",5),null);
  assert.deepEqual(searchMessages([post,dm],"w1aaa WX2","N0CALL"),[post]);
  assert.deepEqual(searchMessages([post,dm],"","N0"),[]);
});

test("draft destinations are distinct, bounded, and byte counts cover padding and UTF-8",()=>{
  const slug = "a".repeat(32);
  assert.ok(slugPattern.test(slug));
  assert.ok(!slugPattern.test("bad/name"));
  assert.ok(!slugPattern.test(slug+"a"));
  assert.deepEqual(targetContent("@N0CALL","a"),{to:"N0CALL",parent:"a"});
  assert.deepEqual(targetContent("skywave/general"),{topic:"skywave/general"});
  assert.ok(draftId("W1ABC/PM",slug+"/"+slug,"f".repeat(32)).length<=120);
  assert.notEqual(draftId("A","@B"),draftId("A","@B","c"));
  assert.equal(byteLength("📡"),4);
  for (let size=0;size<12;size++) assert.equal(uploadSize(btoa("0".repeat(size))),size);
});

test("a pending save serializes the next edit before the versioned send",async()=>{
  const writes = [];
  let release;
  const gate = new Promise(done=>{release=done;});
  const api = {
    saveDraft:async input=>{writes.push(input);await gate;return {...input,version:input.version+1};},
    send:async input=>{writes.push(input);return input;},
  };
  const writer = new ChannelDraft("d","skywave/general","abc",api);
  writer.edit("first");
  const save = writer.save();
  writer.edit("second");
  const send = writer.submit();
  release();
  await save; await send;
  assert.deepEqual(writes.map(m=>[m.body,m.version??m.draft_version]),[["first",0],["second",1],["second",2]]);
  assert.equal(writes[2].parent,"abc");
  assert.equal(writes[2].draft_id,"d");
  assert.equal(writer.body,"");
  assert.equal(writer.version,0);
});

test("file-only DM retries with original message id and keeps the saved version until success",async()=>{
  const sends=[];
  const writer=new ChannelDraft("d","@K2XYZ","",{
    saveDraft:async d=>({...d,version:3}),
    send:async m=>{sends.push(m);if (sends.length===1) throw Error("no reply");return m;},
  });
  writer.edit("",[{name:"a",data:"AQ=="}]);
  await assert.rejects(writer.submit(),/no reply/);
  assert.equal(writer.files.length,1);
  await writer.submit();
  assert.equal(sends[0].id,sends[1].id);
  assert.equal(sends[0].draft_version,3);
  assert.equal(sends[0].to,"K2XYZ");
  assert.equal(writer.files.length,0);
});

test("a stale draft prevents sending or deleting a newer version",async()=>{
  let sent=false;
  const writer = new ChannelDraft("d","@K2XYZ","",{
    saveDraft:async()=>{throw Error("version conflict");},
    send:async()=>{sent=true;},
  },{body:"old",version:3});
  writer.edit("unsaved text");
  await assert.rejects(writer.submit(),/conflict/);
  assert.equal(writer.body,"unsaved text");
  assert.equal(sent,false);
  assert.equal(writer.version,3);
});
