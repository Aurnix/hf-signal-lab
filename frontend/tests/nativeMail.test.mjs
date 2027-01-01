import assert from "node:assert/strict";
import test from "node:test";
import {
  composeRequests, conversation, draftDifferences, draftSession, fileError, fileSize, filterMail, folderFor, groupMail, isDraftSaveKey,
  bindMailProfile, finishStagedMail, newMail, openDraft, queueError, respond, statusNames,
} from "../src/network/mailModel.ts";
import { weatherMail } from "../src/network/weather.ts";
import { copyMailFiles, parseMailTemplate, decodeFile, readMailFile, reviewImport } from "../src/network/mailFiles.ts";
import { expressTemplate } from "../src/winlink.ts";
import { readUploads, validCall } from "../src/network/shared.ts";

const rx = { kind: "mail", sender: "N0RX", to: "K1ME", subject: "Trail status", body: "Clear road", id: "a",
  created: 100, parent: "", status: "received", starred: true, read: false, archived: false, trashed: false, files: [] };
const tx = { ...rx, id: "b", sender: "K1ME", to: "N0RX", parent: "a", created: 200, status: "queued", starred: false,
  read: true, files: [{ name: "path.png", size: 400 }] };
const draft = { ...newMail({ to: "N0RX", subject: "Saved" }), id: "d", updated: 500, version: 7 };
const station = { callsign: "K1ME", messages: [rx, tx, { ...rx, kind: "dm", id: "dm" }],
  drafts: [draft, { ...draft, kind: "post" }], contacts: [{ call: "N0RX", name: "Morgan" }] };

test("an editor becoming idle before its parent re-renders opens the reviewed draft only once", () => {
  const requests = composeRequests();
  const request = { target: ":compose", stagedMail: newMail({ body: "Reviewed conditions" }) };
  const newer = { ...request, stagedMail: { ...request.stagedMail } };
  assert.ok(requests.pending(request));
  assert.equal(requests.take(request, newer), undefined);
  assert.deepEqual(requests.take(request, { ...request }), request.stagedMail);
  assert.equal(requests.pending({ ...request }), false);
  assert.equal(requests.take(request, request), undefined);
  assert.deepEqual(requests.take(newer, newer), newer.stagedMail);
  const direct = { target: "N0RX" };
  assert.equal(requests.take(direct, direct).to, "N0RX");
  assert.equal(requests.pending(direct), false);
  assert.equal(requests.pending({ target: "" }), false);
  assert.equal(requests.take(direct, direct).to, "N0RX");
});

test("weather mail waits for a first station and stays with that station across profile changes", () => {
  const weather = weatherMail({ title: "Grid", crc: "cafe", wire: "AQI=", simulated: true });
  const pending = new Map([["", weather]]);
  assert.equal(bindMailProfile(pending, ""), pending);
  const claimed = bindMailProfile(pending, "K1ME");
  assert.equal(claimed.has(""), false);
  assert.equal(claimed.get("K1ME"), weather);
  assert.equal(bindMailProfile(claimed, "W2B").get("W2B"), undefined);
  assert.equal(finishStagedMail(claimed, "W2B", null), claimed);
  assert.equal(finishStagedMail(claimed, "W2B", weather), claimed);
  assert.equal(finishStagedMail(claimed, "K1ME", weather).size, 0);
});

test("a delayed draft flush cannot consume another profile's compose or a replacement weather request", async () => {
  const weather = weatherMail({ title: "Grid", crc: "cafe", wire: "AQI=", simulated: true });
  let pending = new Map([["K1ME", weather]]);
  const other = newMail();
  const newer = { ...weather };
  const session = draftSession("draft1", newMail(), async input => ({ ...input, version: 1 }));
  session.change(newMail({ body: "unsaved" }));
  const handled = pending.get("K1ME");
  const done = session.flush().then(() => { pending = finishStagedMail(pending, "K1ME", handled); });
  pending = new Map(pending).set("W2B", other).set("K1ME", newer);
  await done;
  assert.equal(pending.get("K1ME"), newer);
  assert.equal(pending.get("W2B"), other);
  assert.equal(finishStagedMail(pending, "W2B", other).get("K1ME"), newer);
  session.close();
});

test("folders distinguish handoff, delivery, queue, attention and soft deletion", () => {
  assert.equal(statusNames.forwarded, "Awaiting receipt");
  assert.equal(statusNames.delivered, "Delivered");
  const groups = groupMail(station);
  assert.deepEqual(groups.Inbox, [rx]);
  assert.deepEqual(groups.Starred, [rx]);
  assert.deepEqual(groups.Outbox, [tx]);
  assert.deepEqual(groups.Drafts, [draft]);
  assert.equal(folderFor({ ...rx, archived: true }), "Archive");
  assert.equal(folderFor({ ...rx, archived: true, trashed: true }), "Trash");
  for (const status of ["forwarded","delivered"]) assert.equal(folderFor({ ...tx, status }), "Sent");
  for (const status of ["expired","failed"]) assert.equal(folderFor({ ...tx, status }), "Outbox");
});

test("filter matches contact aliases, attachment names and all terms", () => {
  const rows = [tx,rx];
  assert.deepEqual(filterMail(rows, "mORgan .png", "Has files", station), [tx]);
  assert.deepEqual(filterMail(rows, "n0rx road", "Unread", station), [rx]);
  assert.deepEqual(filterMail(rows, "unknown", "Starred", station), []);
  assert.deepEqual(filterMail(rows, "", "Needs attention", station), []);
});

test("thread traversal handles cycles and missing parents, excludes unrelated mail, DMs and Trash", () => {
  const other = { ...rx, id: "c", parent: "b", created: 300 };
  const rows = [rx, tx, other, { ...other, id:"d", sender:"N1OTHER" }, { ...other, id:"e", kind:"dm" },
    { ...other, id:"f", trashed:true }, { ...other, id:"g", parent:"" }];
  const history = messages => conversation(tx, { ...station, messages }).map(m => m.id);
  assert.deepEqual(history(rows), ["c","a"]);
  assert.deepEqual(history([{...rx,parent:"c"},tx,other]), ["c","a"]);
  assert.deepEqual(history([tx,other]), ["c"]);
  assert.equal(respond(rx,"K1ME",false).parent, "a");
  assert.equal(respond(tx,"K1ME",false).to, "N0RX");
  const forward = respond(tx,"K1ME",true);
  assert.equal(forward.to,"");
  assert.equal(forward.parent, undefined);
  assert.deepEqual(forward.files, []);
  assert.ok(forward.body.includes(tx.body));
});

test("queue rejects self, ambiguous addresses, unfinished templates and UTF-8 overflows", () => {
  const check = patch => queueError({...tx,...patch}, "K1ME", validCall);
  assert.equal(check({files:[]}), "");
  for (const to of ["K1ME","longnameX","SMTP:ME","x@y.com","A;B"]) assert.ok(check({to}));
  assert.ok(check({subject:"é".repeat(91)}));
  assert.ok(check({body:"😀".repeat(8193)}));
  assert.ok(check({body:"Status: [fill in]"}));
  assert.deepEqual(openDraft(draft),newMail({ to:"N0RX",subject:"Saved" }));
});

test("full-length replies and forwards remain savable without trimming original content", () => {
  const subject = "📻".repeat(45);
  const body = "📡".repeat(8192);
  const message = {...rx, subject, body};
  const reply = respond(message, "K1ME", false);
  assert.equal(reply.subject, subject);
  assert.equal(reply.parent, message.id);
  const forward = respond(message, "K1ME", true);
  assert.equal(forward.body, body);
  assert.equal(forward.subject, subject);
  assert.equal(queueError({...forward, to:"K2ABC"}, "K1ME", validCall), "");
});

test("forward with files keeps every byte and name, or stops if local reads fail", async () => {
  const files = [{name:"naïve.grb2", size:3}, {name:"data.bin", size:1}];
  const source = {...rx, files};
  const url = (id, i) => "/api/network/attachment?id=" + id + "&index=" + i;
  const copied = await copyMailFiles(source, url, async (path, options) => {
    assert.equal(options.redirect, "error");
    assert.equal(options.cache, "no-store");
    assert.equal(options.headers["X-Signal-Lab"], "network");
    const raw = path === url(source.id, 0) ? [0, 127, 255] : [42];
    return new Response(Uint8Array.from(raw));
  });
  assert.deepEqual(copied, [{name:files[0].name,data:"AH//"}, {name:files[1].name,data:"Kg=="}]);
  await assert.rejects(copyMailFiles(source, url, async () => new Response("x")), /size changed/);
  await assert.rejects(copyMailFiles(source, url, async () => new Response(null, {status:404})), /Could not read/);
  await assert.rejects(copyMailFiles(source, () => "https://example.org/x", () => assert.fail()), /Unknown/);
});

test("Winlink local handoff is a literal text template without command execution", () => {
  const input = {to:"K1ABC",subject:"Message",body:"Hello\nthere"};
  const text = expressTemplate(input).text;
  assert.deepEqual(parseMailTemplate(text),input);
  assert.deepEqual(parseMailTemplate(text.replaceAll("\r\n","\n")),input);
  for (const bad of [text.replace("Cc:","Cc: OTHER"),text+"Attach: notes.txt", text+"<var x>", text+"\nTo: OTHER"])
    assert.throws(() => parseMailTemplate(bad));
});

test("native file review clears ambiguous, external and self addresses", () => {
  for (const to of ["K1ME", "K1ME@fireball.invalid", "X@other.org", "A,B", "DO:CMD", "ABC@winlink.org.invalid"]) {
    const { content, warnings } = reviewImport({ content: newMail({ to }), warnings: [] }, "K1ME");
    assert.equal(content.to, "");
    assert.ok(warnings.length);
  }
  for (const to of ["k2abc", "K2abc@WINLINK.ORG", "SMTP:k2abc@winlink.org"]) {
    assert.equal(reviewImport({ content: newMail({ to }), warnings: [] }, "K1ME").content.to, "K2ABC");
  }
});

test("B2F draft preserves plain text and only offers matching GRIB files", async () => {
  const raw = "Mid: ABC\r\nFrom: W2ABC\r\nTo: K1RX\r\nSubject: WX\r\nBody: 3\r\n" +
    "File: 8 area.grb2\r\nFile: 8 fake.grb2\r\n\r\nHey\r\nGRIBdata\r\nnot-grib";
  const result = await readMailFile(new File([raw], "sample.b2f"), "ME", () => assert.fail("unexpected upload"));
  assert.equal(result.content.to,"K1RX");
  assert.equal(result.content.body,"Hey");
  assert.equal(result.content.files.length,1);
  assert.equal(atob(result.content.files[0].data),"GRIBdata");
  assert.match(result.warnings[0],/fake.grb2/);
});

test("EML conversion is bounded before reads and returns a separate editable draft", async () => {
  await assert.rejects(readMailFile({ name:"test.eml", size:2097153 }, "A", () => assert.fail()), /2 MiB/);
  const result = await readMailFile(new File(["abc"], "test.EML"), "A", async data => {
    assert.equal(atob(data),"abc");
    return { content:newMail({to:"B",body:"test"}), warnings:[] };
  });
  assert.equal(result.content.to,"B");
  assert.equal(result.content.body,"test");
});

test("binary attachments round trip and validate combined size across batches", async () => {
  const files = await readUploads([1,2,3,4097].map(n => new File([new Uint8Array(n).fill(255)], "sample.bin")));
  for (const f of files) assert.deepEqual(decodeFile(f.data),new Uint8Array(fileSize(f)).fill(255));
  assert.equal(fileError(files),"");
  assert.ok(fileError([...files,files[0]]));
  assert.ok(fileError([{ name: "x.bin", data: "A".repeat(1400000) }]));
});

test("EML review preserves Unicode, priority and all binary octets", async () => {
  const data = Uint8Array.from({length: 1048576}, (_, i) => i % 256);
  const files = await readUploads([new File([data], "東京 🌩️ (1) & 15% 'a'.grb2")]);
  const content = newMail({ to:"K1TX/P", subject:"🌦️ Météo • 北海道", body:"1° / 8°\n\tZürich", priority:2, files });
  const imported = await readMailFile(new File([data], "Weather.eml"), "ME", async value => {
    assert.deepEqual(decodeFile(value), data);
    return { content, warnings:[] };
  });
  assert.deepEqual(imported, { content, warnings:[] });
  assert.deepEqual(decodeFile(imported.content.files[0].data), data);
});

test("concurrent navigation and autosave drain in order with the last version", async () => {
  const calls = [];
  let release;
  const session = draftSession("first",newMail(), async input => {
    calls.push(input);
    if (calls.length === 1) await new Promise(resolve => { release = resolve; });
    return {...input,version:input.version+1};
  },2);
  session.change(newMail({ body:"earlier" }));
  const prior = session.flush();
  await Promise.resolve();
  session.change(newMail({ body:"latest" }));
  const current = session.flush();
  release();
  await Promise.all([prior,current]);
  assert.deepEqual(calls.map(x => [x.body,x.version]),[["earlier",2],["latest",3]]);
  assert.equal(session.get().dirty,false);
  assert.equal(session.get().version,4);
});

test("unsaved edits survive conflicts and never reappear after explicit discard", async () => {
  let writes=0;
  const session = draftSession("one",newMail(),async () => { writes++; throw Error("version conflict"); },2);
  session.change(newMail({ body:"still here" }));
  await assert.rejects(session.flush(),/conflict/);
  assert.equal(session.get().content.body,"still here");
  assert.equal(session.get().dirty,true);
  assert.equal(session.get().version,2);
  session.close();
  await session.flush();
  assert.equal(writes,1);
});

test("keep both writes a new ID with version zero and failed copies leave edits available", async () => {
  const latest = {...draft,version:8};
  const local = newMail({body:"latest local changes",files:[{name:"a.bin", data:"AQ=="}]});
  const session = draftSession(draft.id, openDraft(draft), async () => { throw Error("offline"); },7);
  assert.ok(session.hasNewerDraft(latest));
  assert.equal(session.hasNewerDraft(draft), false);
  assert.equal(session.hasNewerDraft({...latest,id:"different"}), false);
  session.change(local, latest);
  await assert.rejects(session.saveCopy("copy"), /offline/);
  assert.equal(session.get().dirty,true);
  assert.equal(session.get().closed,false);
  session.bindSave(async input => {
    assert.deepEqual(input,{...local,version:0,id:"copy"});
    return {...input,version:1};
  });
  assert.deepEqual(openDraft(await session.saveCopy("copy")), local);
  assert.equal(session.get().version,7);
  session.close();
});

test("two editors preserve both versions even when a save is pending at the next refresh", async () => {
  const drafts = new Map([[draft.id, draft]]);
  const save = async input => {
    const current = drafts.get(input.id);
    if (input.version !== (current?.version ?? 0)) throw Error("Draft changed elsewhere");
    const result = {...input, updated:501, version:input.version + 1};
    drafts.set(input.id, result);
    return result;
  };
  const first = draftSession(draft.id, openDraft(draft), save, draft.version);
  const second = draftSession(draft.id, openDraft(draft), save, draft.version);
  first.change(newMail({body:"Remote change", to:"Q1ABC"}));
  second.change(newMail({body:"Local change", files:[{name:"report.bin", data:"AQI="}]}));
  await first.flush();
  second.observe(drafts.get(draft.id));
  assert.match(second.get().paused, /Autosave paused/);
  await assert.rejects(second.flush(), /Keep both/);
  second.change({...second.get().content, subject:"My revision"});
  await assert.rejects(second.flush(), /Keep both/);
  const copy = await second.saveCopy("copy");
  assert.equal(copy.version,1);
  assert.deepEqual(openDraft(copy), second.get().content);
  assert.deepEqual(openDraft(drafts.get(draft.id)), first.get().content);
  assert.equal(drafts.size,2);
  first.close();
  second.close();
});

test("opening the newer saved version after confirmation cannot autosave local edits into it", async () => {
  const remote = {...draft,version:9,body:"Remote version"};
  const local = draftSession(draft.id,openDraft(draft), () => assert.fail("Unexpected save"), draft.version);
  local.change(newMail({body:"Discard my changes only"}));
  local.observe(remote);
  local.close();
  await local.flush();
  const newer = draftSession(remote.id,openDraft(remote), () => assert.fail(), remote.version);
  assert.equal(newer.get().content.body,"Remote version");
  assert.equal(newer.get().version,9);
  assert.equal(newer.get().paused,"");
  newer.close();
});

test("a lost save response is recoverable only when every field and binary attachment matches", async () => {
  const session = draftSession("d",openDraft(draft), async () => { throw Error("response lost"); },7);
  const current = newMail({body:"Saved",files:[{name:"x",data:"AQ=="}]});
  session.change(current);
  await assert.rejects(session.flush(),/lost/);
  const saved = {...current,version:8,id:"d",updated:123,ttl_days:14,hop_limit:5};
  const changed = {...saved,files:[{name:"x",data:"Ag=="}]};
  assert.deepEqual(draftDifferences(current,changed),["attachments"]);
  assert.deepEqual(draftDifferences(current,{...saved,to:"B",priority:2,ttl_days:3,hop_limit:0,parent:"x"}),
    ["recipient","priority","expiry","hop limit","conversation"]);
  session.observe(changed);
  assert.equal(session.get().dirty,true);
  assert.equal(session.get().version,7);
  session.observe({...saved,version:9});
  assert.equal(session.get().dirty,false);
  assert.equal(session.get().version,9);
  assert.equal(session.get().error,"");
  assert.equal(session.get().paused,"");
  session.close();
});

test("switching views while saving a separate draft never writes to the original", async () => {
  let finish;
  const calls = [];
  const session = draftSession("old",newMail(),input => {
    calls.push(input.id);
    return new Promise(resolve => { finish = () => resolve({...input,version:1}); });
  },4);
  session.change(newMail({body:"Mine"}));
  const copy = session.saveCopy("new");
  const leave = session.flush();
  await assert.rejects(session.saveCopy("second"),/finish saving/);
  finish();
  await Promise.all([copy,leave]);
  assert.deepEqual(calls,["new"]);
  session.close();
});

test("save keyboard command respects composition, browser modifiers and Enter", () => {
  const key = {key:"s",ctrlKey:true,metaKey:false,shiftKey:false,altKey:false,isComposing:false};
  assert.ok(isDraftSaveKey(key));
  assert.ok(isDraftSaveKey({...key,key:"S",ctrlKey:false,metaKey:true}));
  for (const override of [{ctrlKey:false},{shiftKey:true},{key:"Enter"},{altKey:true},{isComposing:true}])
    assert.equal(isDraftSaveKey({...key,...override}),false);
});

test("navigation retains failed-save unload protection until recovery, discard or queue", async () => {
  const listeners = new Set();
  const prev = globalThis.window;
  globalThis.window = {
    addEventListener: (name, fn) => { assert.equal(name,"beforeunload"); listeners.add(fn); },
    removeEventListener: (name, fn) => { assert.equal(name,"beforeunload"); listeners.delete(fn); },
  };
  try {
    const session = draftSession("m", newMail(), async () => { throw Error("offline"); });
    const leaveMail = session.subscribe(() => {});
    session.change(newMail({body:"pending"}));
    leaveMail();
    await assert.rejects(session.flush(), /offline/);
    assert.equal(listeners.size,1);
    session.bindSave(async input => ({...input,version:1}));
    await session.flush();
    assert.equal(listeners.size,0);
    session.setBusy(true);
    assert.equal(listeners.size,1);
    session.close();
    assert.equal(listeners.size,0);
  } finally {
    if (prev === undefined) delete globalThis.window;
    else globalThis.window = prev;
  }
});

test("only previously saved drafts can disappear, and an active queue operation cannot signal a false loss", () => {
  const fresh = draftSession("fresh", newMail(), () => assert.fail());
  const saved = draftSession(draft.id, openDraft(draft), () => assert.fail(), draft.version);
  assert.equal(fresh.missingFromList(), false);
  assert.equal(saved.missingFromList(draft), false);
  assert.equal(saved.missingFromList(), true);
  saved.setBusy(true);
  assert.equal(saved.missingFromList(), false);
  saved.close();
  assert.equal(saved.missingFromList(), false);
});

test("switching workspaces preserves pending state and retries reuse their send ID until edited", async () => {
  const session = draftSession("a", newMail(),async draft => ({...draft,version:1}));
  session.setBusy(true);
  const off = session.subscribe(() => {});
  assert.equal(session.sendKey(() => "key"),"key");
  off();
  assert.equal(session.get().busy,true);
  assert.equal(session.sendKey(() => "duplicate"),"key");
  session.setBusy(false);
  session.change(newMail({ body:"edited" }));
  assert.equal(session.sendKey(() => "new"),"new");
  session.close();
  assert.equal(session.get().closed,true);
});

test("a committed send with a lost response closes exactly once without offering a duplicate draft", async () => {
  const session = draftSession(draft.id, openDraft(draft), () => assert.fail(), draft.version);
  const committed = { ...station, drafts: [] };
  session.setBusy(true);
  const key = session.sendKey(() => tx.id);
  assert.equal(session.pendingMessage, key);
  assert.equal(session.recoverQueued(committed), undefined, "wait for the active request");
  session.setBusy(false);
  assert.equal(session.sendKey(() => assert.fail("generated a second ID")), key);
  session.observe(undefined);
  assert.equal(session.recoverQueued(committed), tx);
  assert.equal(session.get().closed, true);
  assert.equal(session.missingFromList(), false);
  assert.equal(session.recoverQueued(committed), undefined);
  await session.flush();
});

test("late queue confirmation follows a message to Sent and ignores unrelated IDs, profiles, kinds and recipients", () => {
  const session = draftSession(draft.id, openDraft(draft), () => assert.fail(), draft.version);
  session.sendKey(() => tx.id);
  assert.equal(session.recoverQueued({ ...station, callsign: "W2B" }), undefined);
  for (const patch of [{ id: "another" }, { sender: "W2B" }, { kind: "dm" }, { to: "W2B" }]) {
    assert.equal(session.recoverQueued({ ...station, messages: [{ ...tx, ...patch }] }), undefined);
    assert.equal(session.get().closed, false);
  }
  const delivered = { ...tx, status: "delivered" };
  const confirmed = session.recoverQueued({ ...station, messages: [delivered] });
  assert.equal(confirmed, delivered);
  assert.equal(folderFor(confirmed), "Sent");
});

test("late confirmation never closes an edited draft, including after autosave", async () => {
  const session = draftSession(draft.id, openDraft(draft), async input => ({ ...input, version: 8 }), draft.version);
  session.sendKey(() => tx.id);
  session.change(newMail({ to: tx.to, subject: "Updated", body: "New text" }));
  assert.equal(session.pendingMessage, "");
  assert.equal(session.recoverQueued(station), undefined);
  await session.flush();
  assert.equal(session.recoverQueued(station), undefined);
  assert.equal(session.get().closed, false);
  assert.equal(session.get().content.body, "New text");
  session.close();
});
