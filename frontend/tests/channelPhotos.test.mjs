import test from "node:test";
import assert from "node:assert/strict";
import {channelWriter} from "../src/network/channelDraft.ts";
import {decodePhoto, fitSize, imageHeader, photoCopy, photoName, photoRoom,
  preparePhoto, storedPhoto} from "../src/network/channelPhotoTools.ts";

// Minimal generated headers exercise the pre-decode gates without any local photos.
function png(width=600,height=400,animated=false) {
  const buffer=new ArrayBuffer(45);
  const view=new DataView(buffer);
  [0x89504e47,0x0d0a1a0a,13,0x49484452,width,height].forEach((v,i)=>view.setUint32(4*i,v));
  view.setUint32(37,animated?0x6163544c:0x49444154);
  return buffer;
}

function jpeg() {
  return Uint8Array.from([255,216,255,224,0,4,1,2,255,255,194,0,11,8,1,144,2,88,1,1,17,0,255,217]).buffer;
}

function fakeBrowser(t,bytes=()=>2048,width=600,height=400) {
  const calls={images:0,closed:0,encodes:[],white:0};
  const prev={document:globalThis.document,createImageBitmap:globalThis.createImageBitmap};
  t.after(()=>Object.assign(globalThis,prev));
  globalThis.createImageBitmap=async()=>{
    calls.images++;
    return {width,height,close(){calls.closed++;}};
  };
  globalThis.document={createElement(name){
    assert.equal(name,"canvas");
    return {
      getContext(){return {fillRect(){calls.white++;},drawImage(){}};},
      toBlob(callback,type,quality) {
        calls.encodes.push([this.width,this.height,type,quality]);
        const size=bytes(this.width,quality);
        callback(size ? new Blob([new Uint8Array(size)],{type}) : null);
      }
    };
  }};
  return calls;
}

test("recognizes static JPEG with APP metadata and PNG by bytes, limits image allocations",()=>{
  assert.deepEqual(imageHeader(jpeg()),{type:"image/jpeg",width:600,height:400});
  assert.deepEqual(imageHeader(png(6000,4000)),{type:"image/png",width:6000,height:4000});
  for (const bad of [png(0,100),png(6001,4000),png(9000,1)]) assert.throws(()=>imageHeader(bad),/megapixels/);
  const truncated=jpeg();
  new DataView(truncated).setUint16(4,65535);
  for (const bad of [truncated,png(600,400,true),new ArrayBuffer(2),new ArrayBuffer(50),
    new TextEncoder().encode("<svg width='20' height='20'></svg>").buffer])
    assert.throws(()=>imageHeader(bad),/still JPEG or PNG/);
});

test("size fitting never enlarges images or rounds a dimension to zero",()=>{
  assert.deepEqual(fitSize(100,50,200),{width:100,height:50});
  assert.deepEqual(fitSize(100,500,200),{width:40,height:200});
  assert.deepEqual(fitSize(8192,1,32),{width:32,height:1});
  assert.equal(photoRoom([{data:"AQ=="},{data:"YWI="}]),1048573);
  assert.equal(photoRoom(Array(4).fill({data:""})),0);
  assert.equal(photoName("test.jpg.svg"),false);
  assert.equal(photoName("photo.JPEG"),true);
  assert.equal(photoCopy("user.preview.jpg"),"Preview");
  assert.equal(photoCopy("user.hf.jpg"),"HF photo");
  assert.equal(photoCopy("user.jpg"),"");
});

test("oversize, spoofed and aborted files never reach the native decoder",async t=>{
  const calls=fakeBrowser(t);
  const controller=new AbortController();
  await assert.rejects(decodePhoto({size:25*1048576},controller.signal),/24 MiB/);
  await assert.rejects(decodePhoto(new File(["<svg/>"],"x.jpg",{type:"image/jpeg"}),controller.signal),/JPEG/);
  await assert.rejects(decodePhoto(new Blob([png(6000,5000)]),controller.signal),/megapixels/);
  controller.abort();
  await assert.rejects(decodePhoto(new Blob([png()]),controller.signal),{name:"AbortError"});
  assert.equal(calls.images,0);
});

test("unexpected native dimensions release decoded memory",async t=>{
  const calls=fakeBrowser(t,undefined,4096,8192);
  await assert.rejects(decodePhoto(new Blob([png()]),new AbortController().signal),/megapixels/);
  assert.equal(calls.closed,1);
});

test("preview adapts quality then dimensions to remaining bytes, strips unsafe filename characters",async t=>{
  const calls=fakeBrowser(t,(w,q)=>w>200 ? 4200 : q>.6?2100:1500);
  const file=new File([png()],"a:/"+ "天".repeat(99)+".png");
  const preview=await preparePhoto(file,"preview",2000,new AbortController().signal);
  assert.equal(preview.width,168);
  assert.equal(preview.output.size,1500);
  assert.equal(Buffer.from(preview.upload.data,"base64").length,1500);
  assert.ok(Buffer.byteLength(preview.upload.name)<=120);
  assert.doesNotMatch(preview.upload.name,/[:/]/);
  assert.match(preview.upload.name,/\.preview\.jpg$/);
  assert.equal(calls.encodes.length,5);
  assert.equal(calls.white,2);
  assert.equal(calls.closed,1);
});

test("the HF option caps bytes and never silently substitutes original data",async t=>{
  const calls=fakeBrowser(t,(w,q)=>q>.6?24577:24576);
  const result=await preparePhoto(new File([jpeg()],"x.jpg"),"hf",1048576,new AbortController().signal);
  assert.equal(result.upload.name,"x.hf.jpg");
  assert.equal(result.output.size,24576);
  assert.equal(calls.encodes.length,2);
  assert.deepEqual(calls.encodes[0],[600,400,"image/jpeg",.79]);
  assert.equal(calls.closed,1);
});

test("original bytes require explicit selection and still respect the aggregate limit",async t=>{
  const calls=fakeBrowser(t);
  const bytes=png();
  const file=new File([bytes],"x.png");
  const signal=new AbortController().signal;
  await assert.rejects(preparePhoto(file,"original",44,signal),/remaining/);
  assert.equal(calls.images,0);
  const original=await preparePhoto(file,"original",45,signal);
  assert.equal(original.upload.data,Buffer.from(bytes).toString("base64"));
  assert.equal(original.upload.name,"x.png");
  assert.equal(calls.encodes.length,0);
  assert.equal(calls.closed,1);
});

test("encoding failures and insufficient room release the bitmap and never fall back to sending the source",async t=>{
  let size=0;
  const calls=fakeBrowser(t,()=>size);
  const file=new File([png()],"x.png");
  const signal=new AbortController().signal;
  await assert.rejects(preparePhoto(file,"preview",4000,signal),/encoder/);
  size=1000;
  await assert.rejects(preparePhoto(file,"preview",100,signal),/little space/);
  assert.ok(calls.encodes.length<30);
  assert.equal(calls.closed,2);
});

test("viewing fetches only local station attachments, rejects redirects and inconsistent bytes",async t=>{
  const fetch=t.mock.method(globalThis,"fetch",async()=>new Response(png()));
  const signal=new AbortController().signal;
  for (const url of ["https://example.invalid/pic","//example.invalid","data:image/png;base64,AA==","/api/files"])
    await assert.rejects(storedPhoto(url,45,signal),/Unknown/);
  assert.equal(fetch.mock.callCount(),0);
  const local="/api/network/attachment?station=TEST1&index=0";
  await assert.rejects(storedPhoto(local,44,signal),/size changed/);
  assert.equal((await storedPhoto(local,45,signal)).size,45);
  assert.equal(fetch.mock.calls[0].arguments[1].redirect,"error");
  assert.equal(fetch.mock.calls[0].arguments[1].mode,"same-origin");
});

test("an original request stages a threaded reply, reuses the draft and leaves existing work intact",async()=>{
  const writers=new Map();
  const saved=[];
  const api={station:{callsign:"TEST1",drafts:[]},saveDraft:async d=>{saved.push(d);return {...d,version:1};},
    send:()=>assert.fail("must never send automatically")};
  const draft=channelWriter(writers,api,"@TEST2","parent");
  assert.ok(draft.requestOriginal("TEST2",1));
  assert.equal(channelWriter(writers,api,"@TEST2","parent"),draft);
  assert.match(draft.body,/^@TEST2 .*attachment 2/);
  assert.equal(draft.requestOriginal("TEST2",0),false);
  await draft.save();
  assert.equal(saved.length,1);
  assert.equal(saved[0].parent,"parent");
  assert.equal(saved[0].to,"TEST2");
  assert.deepEqual(saved[0].files,[]);
  const channel=channelWriter(writers,api,"skywave/general","post");
  channel.edit("",[{name:"keep",data:"AA=="}]);
  assert.equal(channel.requestOriginal("TEST3",2),false);
  assert.equal(channel.body,"");
  assert.equal(channel.files.length,1);
  await channel.save();
});
