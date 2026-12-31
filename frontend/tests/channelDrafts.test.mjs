import assert from "node:assert/strict";
import test from "node:test";
import {ChannelDraft,channelWriter,chatDrafts,visibleDrafts} from "../src/network/channelDraft.ts";
import {draftId,statusLabels} from "../src/network/channelTools.ts";

const call="TEST1";
const room="field/news";
const parent="a".repeat(32);
const old={id:draftId(call,room,parent),kind:"post",topic:room,parent,body:"previous",version:3,updated:1};
const localFiles=[{name:"a.jpg",data:"AA=="},{name:"b.bin",data:"AQI="}];
const remote={...old,version:7,updated:2,body:"another editor",files:[{name:"a.jpg",data:"AQ=="}]};

function apiWith(...drafts) {
  const station={callsign:call,drafts};
  const writes=[],sends=[];
  return {
    station,writes,sends,
    saveDraft:async input=>{
      writes.push(input);
      const existing=station.drafts.find(d=>input.id===d.id);
      if ((existing?.version??0)!==input.version) throw Error("Draft changed elsewhere.");
      const next={...input,version:10+writes.length,updated:10+writes.length};
      station.drafts=[next,...station.drafts.filter(d=>d.id!==input.id)];
      return next;
    },
    send:async input=>{
      if (!station.drafts.some(d=>d.id===input.draft_id && d.version===input.draft_version))
        throw Error("Draft changed elsewhere.");
      station.drafts=station.drafts.filter(d=>d.id!==input.draft_id);
      sends.push(input);
      return input;
    },
  };
}

test("keep both creates a separate reply with identical local files, survives remount and sends only that copy",async()=>{
  const api=apiWith(old);
  const writers=new Map();
  const writer=channelWriter(writers,api,room,parent);
  writer.edit("mine",localFiles);
  api.station.drafts=[remote];
  writer.observe(api.station.drafts);
  assert.equal(writer.conflict,true);
  writer.edit("mine after warning");
  await assert.rejects(writer.save(),/Review/);
  await assert.rejects(writer.submit(),/Review/);
  assert.equal(api.writes.length,0);
  assert.equal(api.sends.length,0);
  assert.equal(channelWriter(writers,api,room,parent),writer);
  await writer.keepBoth();
  assert.match(writer.id,/^chat-copy:[0-9a-f]{32}$/);
  assert.equal(api.writes[0].version,0);
  assert.equal(writer.conflict,false);
  assert.equal(writer.dirty,false);
  assert.deepEqual(api.station.drafts[1],remote);
  const reopened=channelWriter(new Map(),api,room,parent);
  assert.equal(reopened.id,writer.id);
  assert.deepEqual(reopened.files,localFiles);
  reopened.open(remote);
  assert.equal(reopened.body,remote.body);
  reopened.open(api.station.drafts[0]);
  const sent=await reopened.submit();
  assert.equal(sent.draft_id,writer.id);
  assert.equal(sent.draft_version,11);
  assert.equal(sent.body,"mine after warning");
  assert.deepEqual(sent.files,localFiles);
  assert.equal(sent.parent,parent);
  assert.equal(sent.topic,room);
  assert.deepEqual(api.station.drafts,[remote]);
});

test("opening a different draft requires the same destination and reply target",()=>{
  const other=[{...remote,topic:"other/room"},{...remote,parent:""},{...remote,kind:"mail"},
    {...remote,kind:"dm",to:"TEST2",topic:""}];
  assert.deepEqual(chatDrafts([remote,...other],room,parent),[remote]);
  assert.deepEqual(chatDrafts([remote,...other],"@TEST2",parent),[other[3]]);
  const writer=new ChannelDraft(old.id,room,parent,apiWith(old),old);
  writer.edit("mine");
  writer.observe([remote]);
  assert.throws(()=>writer.open(remote),/reviewing/);
  for (const draft of other) assert.throws(()=>writer.open(draft,true),/conversation/);
  assert.equal(writer.body,"mine");
  writer.open(remote,true);
  assert.equal(writer.body,remote.body);
  assert.deepEqual(writer.files,remote.files);
  assert.equal(writer.version,remote.version);
  assert.equal(writer.dirty || writer.conflict,false);
});

test("a removed file-only DM can be saved under a fresh ID without deleting or sending anything",async()=>{
  const before={id:"d",kind:"dm",to:"TEST2",files:localFiles,body:"",version:1};
  const api=apiWith();
  const writer=new ChannelDraft("d","@TEST2","",api,before);
  writer.observe([]);
  assert.equal(writer.conflict,true);
  await writer.keepBoth();
  assert.equal(api.writes[0].to,"TEST2");
  assert.equal(api.writes[0].version,0);
  assert.deepEqual(api.writes[0].files,localFiles);
  assert.notEqual(writer.id,"d");
  assert.equal(api.sends.length,0);
});

test("when a remote editor removes a draft, the reply and DM routes stay discoverable",()=>{
  const api=apiWith();
  const reply=new ChannelDraft(old.id,room,parent,api,old);
  const dm=new ChannelDraft("d","@TEST2","",api);
  reply.edit("local reply");
  reply.observe([]);
  dm.edit("pending direct message");
  const saved=new Map([[room,new Set([""])]]);
  const routes=visibleDrafts(saved,[reply,dm]);
  assert.deepEqual([...routes.get(room)],["",parent]);
  assert.ok(routes.has("@TEST2"));
  assert.deepEqual([...saved.get(room)],[""]);
  assert.ok(!saved.has("@TEST2"));
  reply.open(undefined,true);
  dm.open(undefined,true);
  assert.deepEqual(visibleDrafts(saved,[reply,dm]),saved);
});

test("draft changes during a save do not clear the newest local edits or resume stale writes",async()=>{
  let release;
  const gate=new Promise(done=>{release=done;});
  const api=apiWith(remote);
  const writer=new ChannelDraft(old.id,room,parent,{...api,saveDraft:async input=>{
    await gate;return api.saveDraft(input);
  }},old);
  writer.edit("first");
  const pending=writer.save();
  writer.observe([remote]);
  writer.edit("latest",localFiles);
  release();
  await assert.rejects(pending,/changed/);
  assert.ok(writer.conflict && writer.dirty);
  assert.equal(writer.body,"latest");
  assert.deepEqual(writer.files,localFiles);
  await assert.rejects(writer.submit(),/Review/);
  assert.equal(api.writes.length,1);
  assert.equal(api.sends.length,0);
  await writer.keepBoth();
  assert.equal(api.writes[1].body,"latest");
  assert.deepEqual(api.station.drafts[1],remote);
});

test("lost copy confirmation adopts the exact committed text and files on refresh",async()=>{
  const api=apiWith(remote);
  const writer=new ChannelDraft(old.id,room,parent,{...api,saveDraft:async input=>{
    await api.saveDraft(input);
    throw Error("timeout");
  }},old);
  writer.edit("mine",localFiles);
  writer.observe([remote]);
  await assert.rejects(writer.keepBoth(),/timeout/);
  assert.equal(writer.body,"mine");
  assert.equal(writer.id,old.id);
  assert.equal(writer.conflict,true);
  writer.observe(api.station.drafts);
  assert.equal(writer.id,api.writes[0].id);
  assert.deepEqual(writer.files,localFiles);
  assert.equal(writer.conflict || writer.dirty,false);
  assert.equal(api.writes.length,1);
});

test("an unconfirmed queue request reconciles only with its original message ID",async()=>{
  const api=apiWith(old);
  const writer=new ChannelDraft(old.id,room,parent,{...api,send:async input=>{
    await api.send(input);throw Error("no confirmation");
  }},old);
  await assert.rejects(writer.submit(),/no confirmation/);
  writer.observe([],"other");
  assert.equal(writer.conflict,true);
  assert.equal(writer.body,old.body);
  writer.observe([],api.sends[0].id);
  assert.equal(writer.conflict,false);
  assert.equal(writer.body,"");
  assert.equal(api.sends.length,1);
  assert.equal(statusLabels.forwarded,"Awaiting receipt");
});

test("unsaved changes remain guarded off screen until resolved",async t=>{
  const previous=globalThis.window;
  t.after(()=>{globalThis.window=previous;});
  const listeners=new Set();
  globalThis.window={
    addEventListener:(event,fn)=>{assert.equal(event,"beforeunload");listeners.add(fn);},
    removeEventListener:(event,fn)=>{assert.equal(event,"beforeunload");listeners.delete(fn);},
  };
  const api=apiWith(remote);
  const writer=new ChannelDraft(old.id,room,parent,api,old);
  const detach=writer.watch(()=>{});
  writer.edit("keep");
  writer.observe([remote]);
  detach();
  assert.equal(listeners.size,1);
  assert.equal(api.writes.length,0);
  await writer.keepBoth();
  assert.equal(listeners.size,0);
});
