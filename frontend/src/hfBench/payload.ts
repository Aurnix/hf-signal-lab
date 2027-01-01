import { base64 } from "../network/shared.ts";
import { decodeAudio as decodeBytes } from "./audio.ts";
import type { Capture, Mode } from "./model";
import { maxWavFrames } from "./timer.ts";

// Fireball v1 binary envelopes carry a length, seed, digest and format marker.
// The bridge checks these frame sizes against the installed modem's output.
export const frameBytes:Record<Mode,number>={ofdm256:1925,ofdm64:1439,sc256:1731,sc64:1181};
const headerBytes=28;
export const capacity=(mode:Mode)=>maxWavFrames*frameBytes[mode]-headerBytes;
export const fileFrames=(mode:Mode,bytes:number)=>Math.ceil((bytes+headerBytes)/frameBytes[mode]);

export type LocalFile={name:string;bytes:Uint8Array};
export type Payload={kind:"synthetic"} | {kind:"file";file?:LocalFile};
export type PayloadFields={frames:number} | {file_b64:string};

export function sameSource(a:Payload,b:Payload) {
  if (a.kind==="synthetic") return b.kind==="synthetic";
  return b.kind==="file" && a.file===b.file;
}

export async function readLocalFile(file:File,mode:Mode):Promise<LocalFile> {
  if (!file.size || file.size>capacity(mode))
    throw Error("Choose a nonempty file up to "+capacity(mode).toLocaleString()+" bytes for this waveform.");
  const bytes=new Uint8Array(await file.arrayBuffer());
  if (bytes.length!==file.size) throw Error("The file changed during reading. Choose it again.");
  return {name:file.name,bytes};
}

export function validPayload(p:Payload,mode:Mode,frames:number) {
  return p.kind==="synthetic" ? Number.isInteger(frames) && frames>=1 && frames<=maxWavFrames :
    !!p.file?.bytes.length && p.file.bytes.length<=capacity(mode);
}

// Never send a filename, MIME type, path or browser File object.
export function payloadFields(p:Payload,mode:Mode,frames:number):PayloadFields {
  if (!validPayload(p,mode,frames)) throw Error("Choose a payload for this waveform.");
  return p.kind==="synthetic" ? {frames} : {file_b64:base64(p.file!.bytes)};
}

export function hasVerifiedFile(r:Capture) {
  return r.complete && r.transfer_count===1 && !r.rejected_transfers && !!r.file_b64 &&
    !!r.file_bytes && r.file_bytes>0 && r.file_bytes<=capacity(r.mode) && r.frames===fileFrames(r.mode,r.file_bytes) &&
    !!r.file_tag && /^[0-9a-f]{32}$/.test(r.file_tag);
}

// Called only by an explicit download. Neither MIME type nor extension is
// inferred from the bytes or from a remote filename.
export function verifiedDownload(r:Capture) {
  if (!hasVerifiedFile(r)) throw Error("No complete verified file.");
  const bytes=decodeBytes(r.file_b64!);
  if (bytes.length!==r.file_bytes) throw Error("Unexpected file length. Check the recording again.");
  return {name:"fireball-"+r.file_tag+".bin",blob:new Blob([bytes],{type:"application/octet-stream"})};
}
