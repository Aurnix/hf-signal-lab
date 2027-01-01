export const maxFileBytes = 16 * 1024 * 1024;
export const maxEarlier = 2;
export const maxBatchBytes = 32 * 1024 * 1024;
export const maxBatchSeconds = 180;
export const wavFormat = "16-bit PCM WAV · 44.1 or 48 kHz · mono or stereo · 1–120 s · 16 MiB max";
export type Preview = {channels:number; hz:number; seconds:number; peaks:number[]; rails:boolean[]};
export type Recording = {name:string; bytes:Uint8Array; view:Preview};

// Read the actual PCM samples without a browser audio context. No playback,
// microphone access or decoding of container metadata is needed.
export function inspectWav(bytes:Uint8Array):Preview {
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  const u16=(at:number)=>view.getUint16(at,true);
  const u32=(at:number)=>view.getUint32(at,true);
  const id=(n:number)=>String.fromCharCode(...bytes.subarray(n,n+4));
  const invalid=()=>Error("Choose an uncompressed recording. "+wavFormat+".");
  if (bytes.length<44 || bytes.length>maxFileBytes || id(0)!=="RIFF" || id(8)!=="WAVE") throw invalid();
  const limit=u32(4)+8;
  if (limit>bytes.length) throw Error("The WAV file ends early. Export the full recording again.");
  let channels=0,hz=0;
  for (let at=12; at+8<=limit;) {
    const size=u32(at+4), start=at+8;
    if (start+size>limit) throw invalid();
    if (id(at)==="fmt ") {
      if (size<16 || u16(start)!==1 || u16(start+14)!==16) throw invalid();
      channels=u16(start+2);
      hz=u32(start+4);
      if ((channels!==1 && channels!==2) || (hz!==44100 && hz!==48000) || u16(start+12)!==channels*2)
        throw invalid();
    } else if (id(at)==="data") {
      if (!channels || !hz || size%(channels*2)) throw invalid();
      const samples=size/(channels*2);
      const seconds=samples/hz;
      if (seconds<1 || seconds>120) throw Error("Trim the recording to 1–120 seconds.");
      const peaks=Array<number>(240).fill(0);
      const rails=Array<boolean>(peaks.length).fill(false);
      for (let j=0;j<samples;j++) {
        const i=Math.floor(j*peaks.length/samples);
        const offset=start+j*channels*2;
        const left=view.getInt16(offset,true), right=channels===2 ? view.getInt16(offset+2,true) : 0;
        peaks[i]=Math.max(peaks[i],Math.abs(left),Math.abs(right));
        if (left===-32768 || left===32767 || right===-32768 || right===32767) rails[i]=true;
      }
      return {channels,hz,seconds,peaks:peaks.map(peak=>peak/32768),rails};
    }
    at=start+size+(size%2);
  }
  throw invalid();
}

export function decodeAudio(raw:string) {
  const data=atob(raw);
  const bytes=new Uint8Array(data.length);
  for (let i=0;i<data.length;i++) bytes[i]=data.charCodeAt(i);
  return bytes;
}

// Check sizes before allocating buffers. Each PCM file keeps its own sample
// rate and channel count. Fireball decodes the recordings independently.
export async function readRecordings(files:File[], kept:Recording[]):Promise<Recording[]> {
  if (!files.length || files.length+kept.length>1+maxEarlier)
    throw Error("Use a current recording and up to two earlier recordings.");
  if (files.some(f=>f.size>maxFileBytes)) throw Error("Choose WAV files up to 16 MiB each.");
  const bytes=kept.reduce((n,f)=>n+f.bytes.length,0)+files.reduce((n,f)=>n+f.size,0);
  if (bytes>maxBatchBytes) throw Error("Combined WAV files must fit in 32 MiB.");
  let seconds=kept.reduce((n,f)=>n+f.view.seconds,0);
  const added:Recording[]=[];
  for (const file of files) {
    const bytes=new Uint8Array(await file.arrayBuffer());
    const view=inspectWav(bytes);
    seconds+=view.seconds;
    if (seconds>maxBatchSeconds) throw Error("Combined recordings must fit in 180 seconds.");
    added.push({name:file.name,bytes,view});
  }
  return added;
}

export function saveData(name:string, blob:Blob) {
  const url=URL.createObjectURL(blob);
  const anchor=document.createElement("a");
  anchor.href=url;
  anchor.download=name;
  try { anchor.click(); } finally { window.setTimeout(()=>URL.revokeObjectURL(url),30_000); }
}

export function saveAudio(name:string, bytes:Uint8Array) {
  saveData(name,new Blob([bytes.slice()],{type:"audio/wav"}));
}

export function reportJson(data:unknown) {
  return JSON.stringify(data,(key,value)=>key.endsWith("_b64")?undefined:value,2);
}

export function saveReport(label:string,data:unknown) {
  saveData("fireball-hf-"+label+".json",new Blob([reportJson(data)],{type:"application/json"}));
}
