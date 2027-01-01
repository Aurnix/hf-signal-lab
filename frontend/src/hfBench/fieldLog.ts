import { maxSeed, modes, targetBps, type Mode } from "./model.ts";
import { fileFrames, frameBytes } from "./payload.ts";
import { maxWavFrames, replySeconds, type OperatorRun } from "./timer.ts";

export const fieldSchema = "skywave.hf-field-log.v1";
export const maxEntries = 200;
export const maxNotes = 2000;
export type Entry = {
  source:"operator-timed"; route_verified:false; includes_operator_delay:true;
  mode:Mode; seed:number; frames:number; tag:string; data_wav_s:number;
  file_bytes?:number; file_tag?:string; framed_bytes:number;
  elapsed_s:number; minimum_s:number; confirmed_bytes:number;
  confirmed_bps:number; reason:"measured"|"stopped";
};
export type FieldLog = {notes:string; entries:Entry[]};
export const emptyLog:FieldLog = {notes:"",entries:[]};

export function stoppedRun({target:t,started,outcome}:OperatorRun, now:number) {
  if (outcome) throw Error("An exchange with a final receipt has already ended.");
  return readEntry({
    source:"operator-timed",route_verified:false,includes_operator_delay:true, reason:"stopped",
    mode:t.mode,seed:t.seed,frames:t.frames,tag:t.tag,data_wav_s:t.seconds,
    file_bytes:t.file_bytes,file_tag:t.file_tag,framed_bytes:t.payload_bytes,
    minimum_s:t.seconds+replySeconds,elapsed_s:(now-started)/1000,confirmed_bytes:0,confirmed_bps:0,
  });
}

function close(a:unknown, b:number) {
  return typeof a==="number" && Number.isFinite(a) && Math.abs(a-b)<=1e-8*Math.max(1,b);
}
function validInt(x:unknown,lo:number,hi:number):x is number {
  return typeof x==="number" && Number.isInteger(x) && x>=lo && x<=hi;
}

// Recompute byte, frame and rate fields. Neither an edited report nor the
// operator timer can establish that any part of the path crossed a radio.
export function readEntry(value:unknown):Entry {
  const bad = Error("Use a saved operator timing or field log. Clean replies, early replies and simulations have no field rate.");
  if (!value || typeof value!=="object" || Array.isArray(value)) throw bad;
  const r = value as Record<string,unknown>;
  if (r.source!=="operator-timed" || r.route_verified!==false || r.includes_operator_delay!==true ||
      (r.reason!=="measured" && r.reason!=="stopped") ||
      typeof r.mode!=="string" || !Object.hasOwn(modes,r.mode) ||
      typeof r.tag!=="string" || !/^[a-f0-9]{16}$/.test(r.tag) ||
      !validInt(r.frames,1,maxWavFrames) || !validInt(r.seed,0,maxSeed) ||
      typeof r.elapsed_s!=="number" || !(r.elapsed_s>0 && r.elapsed_s<=1e9)) throw bad;
  const mode=r.mode as Mode;
  const framed=r.frames*frameBytes[mode];
  const data=1+r.frames*(mode.startsWith("ofdm")?12188:11040)/9600;
  const minimum=data+replySeconds;
  if (framed!==r.framed_bytes || !close(r.data_wav_s,data) || !close(r.minimum_s,minimum)) throw bad;
  let file:{file_bytes?:number;file_tag?:string}={};
  if (r.file_bytes!==undefined || r.file_tag!==undefined) {
    if (!validInt(r.file_bytes,1,framed-28) || fileFrames(mode,r.file_bytes)!==r.frames ||
        typeof r.file_tag!=="string" || !/^[a-f0-9]{32}$/.test(r.file_tag)) throw bad;
    file={file_bytes:r.file_bytes,file_tag:r.file_tag};
  }
  const bytes=r.reason==="measured" ? file.file_bytes??framed : 0;
  const rate=8*bytes/r.elapsed_s;
  if (r.confirmed_bytes!==bytes || !close(r.confirmed_bps,rate) ||
      (r.reason==="measured" && r.elapsed_s+1e-8<minimum) ||
      (r.reason==="stopped" && r.confirmed_bps!==0)) throw bad;
  return {
    source:"operator-timed",route_verified:false,includes_operator_delay:true,reason:r.reason,
    tag:r.tag,mode,seed:r.seed,frames:r.frames,...file,framed_bytes:framed,
    data_wav_s:data,minimum_s:minimum,elapsed_s:r.elapsed_s,confirmed_bytes:bytes,confirmed_bps:rate,
  };
}

export function appendEntries(log:FieldLog, values:unknown[]):FieldLog {
  if (!values.length || values.length+log.entries.length>maxEntries)
    throw Error("Keep 1–"+maxEntries+" entries per log. Export this session before starting another.");
  const tags=new Set(log.entries.map(e=>e.tag));
  const added=values.map(value=>{
    const e=readEntry(value);
    if (tags.has(e.tag)) throw Error("Duplicate content ID "+e.tag+". Use a fresh seed per test.");
    tags.add(e.tag);
    return e;
  });
  return {...log,entries:log.entries.concat(added)};
}

export function importLog(log:FieldLog, values:unknown[]):FieldLog {
  const doc=values[0];
  if (doc && typeof doc==="object" && "schema" in doc && doc.schema===fieldSchema) {
    if (values.length!==1 || log.entries.length || log.notes)
      throw Error("Open one field log in an empty session. Add individual timing files to an existing session.");
    if (!("notes" in doc) || typeof doc.notes!=="string" || doc.notes.length>maxNotes ||
        !("entries" in doc) || !Array.isArray(doc.entries)) throw Error("Incomplete field log.");
    return appendEntries({notes:doc.notes,entries:[]},doc.entries);
  }
  return appendEntries(log,values);
}

export function aggregate(entries:Entry[]) {
  const seconds=entries.reduce((s,e)=>s+e.elapsed_s,0);
  const bytes=entries.reduce((s,e)=>s+e.confirmed_bytes,0);
  const delivered=entries.filter(e=>e.reason==="measured").length;
  return {attempts:entries.length,delivered,failed:entries.length-delivered,seconds,bytes,
    confirmed_bps:seconds?8*bytes/seconds:0,
    at_target:entries.filter(e=>e.confirmed_bps>=targetBps).length};
}

export function logReport(log:FieldLog) {
  return {schema:fieldSchema,route_verified:false,...log,summary:aggregate(log.entries)};
}
