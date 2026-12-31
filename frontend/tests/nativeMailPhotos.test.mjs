import assert from "node:assert/strict";
import test from "node:test";
import { decodePhoto } from "../src/network/channelPhotoTools.ts";
import { newMail } from "../src/network/mailModel.ts";
import { hfLimitExceeded, mailWithPhoto, originalPhotoReply, pastedMailText, splitMailFiles } from "../src/network/mailPhotos.ts";
import { readUploads } from "../src/network/shared.ts";

const original = { name: "report.png", data: "AAECAw==" };
const preview = { name: "report.preview.jpg", data: "AQI=" };
const sidecar = { name: "station.wx2", data: "AgM=" };

test("mixed file drops stage JPEG/PNG for review and preserve other uploads byte for byte", async () => {
  const raw = new File([Uint8Array.of(0, 17, 255)], "data.bin");
  const png = new File(["photo"], "Clipboard item", { type: "image/png" });
  const jpeg = new File(["photo"], "test.JPEG");
  const gif = new File(["unchanged"], "image.gif", { type: "image/gif" });
  const choice = splitMailFiles([], [png, raw, jpeg, gif]);
  assert.deepEqual(choice.photos, [{file:png}, {file:jpeg}]);
  assert.deepEqual(await readUploads(choice.files), [
    {name:"data.bin", data:"ABH/"}, {name:"image.gif", data:"dW5jaGFuZ2Vk"},
  ]);
  const spoof = new File(["<svg/>"], "unsafe.jpg");
  const staged = splitMailFiles([], [spoof]);
  assert.equal(staged.files.length, 0);
  await assert.rejects(decodePhoto(staged.photos[0].file, new AbortController().signal), /JPEG or PNG/);
});

test("mixed clipboard text replaces only the selection, and file-only paste leaves text alone", () => {
  const draft = newMail({body:"a🌦️b", to:"K1A", files:[sidecar]});
  const text = pastedMailText(draft.body,1,4,"🚀\r\nnext");
  assert.deepEqual(text, { body:"a🚀\nnextb", cursor:8 });
  const chosen = mailWithPhoto({...draft, body:text.body}, {file:new File([], "a.png")}, preview);
  assert.deepEqual(chosen, {...draft, body:text.body, files:[sidecar,preview]});
  assert.equal(pastedMailText(draft.body,0,4,""),null);
  assert.deepEqual(pastedMailText("abcd",2,2,"."),{body:"ab.cd",cursor:3});
});

test("file limits apply first to unmodified files and then to the chosen rendition", () => {
  const huge = {name:"camera.jpg",size:20*1048576};
  assert.equal(splitMailFiles([sidecar],[huge]).photos.length,1);
  assert.throws(() => splitMailFiles([], [{...huge,size:24*1048576+1}]),/24 MiB/);
  assert.throws(() => splitMailFiles([sidecar], [{name:"x",size:1048576}]), /1 MiB/);
  assert.throws(() => splitMailFiles([], [{name:"x",size:1048576},huge]), /space/);
  assert.throws(() => splitMailFiles(Array(4).fill(sidecar), [huge]), /four/);
  const full = {name:"limit.jpg", data:Buffer.alloc(1048576).toString("base64")};
  assert.throws(() => mailWithPhoto(newMail({files:[sidecar]}), {file:huge}, full), /1 MiB/);
});

test("forwarded photos can be replaced in place without changing the original or estimate inputs", () => {
  const mail = newMail({ to:"AB7", parent:"thread", subject:"Résumé", body:"weather",
    priority:2, ttl_days:1, hop_limit:0, files:[sidecar, original, sidecar, sidecar] });
  const choice = {file:new File([], "test.png"), replace:original};
  const resized = mailWithPhoto(mail,choice,preview);
  assert.deepEqual(resized,{...mail,files:[sidecar,preview,sidecar,sidecar]});
  assert.equal(mail.files[1],original);
  assert.deepEqual(mailWithPhoto(mail,choice,{...original,name:"normalized.png"}),mail);
  assert.throws(() => mailWithPhoto(resized,choice,original),/changed/);
  assert.equal(hfLimitExceeded(32768),false);
  assert.equal(hfLimitExceeded(32769),true);
});

test("request original stages a reply to the author without copying attachments", () => {
  const row = {id:"thread",sender:"A1B",to:"ME",subject:"Report",files:[sidecar,preview,original]};
  const reply = originalPhotoReply(row,"ME",1);
  assert.equal(reply.kind,"mail");
  assert.equal(reply.to,row.sender);
  assert.equal(reply.parent,row.id);
  assert.deepEqual(reply.files,[]);
  assert.match(reply.body,/attachment 2/);
  assert.equal(originalPhotoReply(row,"ME",0),null);
  assert.equal(originalPhotoReply(row,"ME",2),null);
  assert.equal(originalPhotoReply(row,row.sender,1),null);
  assert.equal(originalPhotoReply({...row,trashed:true},"ME",1),null);
});
