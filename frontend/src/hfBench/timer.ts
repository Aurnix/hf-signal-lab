import { targetBps, type Generated, type Receipt } from "./model.ts";

export const maxWavFrames=64;
// The v1 BPSK receipt includes two half-second guards. The integration test
// checks the number of samples in the actual modem's return file.
export const replySeconds=60640/48000;
export interface OperatorRun {
  started:number;
  target:Pick<Generated,"mode"|"seed"|"frames"|"tag"|"payload_bytes"|"seconds"|"file_bytes"|"file_tag">;
  outcome?:{
    elapsed_s:number;
    confirmed_bytes:number;
    confirmed_bps:number|null;
    reason:"measured"|"too_short"|"clean_reply";
  };
}

// Include the full audio guards. An arbitrary file may leave most of its last
// frame empty, so count the original bytes exactly as the final timer does.
export function timingBudget(t:OperatorRun["target"]) {
  const bytes=t.file_bytes??t.payload_bytes;
  const audio=t.seconds+replySeconds;
  const limit=bytes*8/targetBps;
  return {audio,limit,spare:limit-audio,ceiling:Math.floor(bytes*8/audio)};
}

export function startTimer(r:Generated,now:number):OperatorRun {
  const {mode,seed,frames,tag,payload_bytes,seconds,file_bytes,file_tag}=r;
  return {started:now,target:{mode,seed,frames,tag,payload_bytes,seconds,file_bytes,file_tag}};
}

export function finishTimer(run:OperatorRun, r:Receipt, checked:number, selected:number, clean=false):OperatorRun {
  const t=run.target;
  if (run.outcome || !r.complete || r.tag!==t.tag || r.mode!==t.mode || r.seed!==t.seed ||
      r.frames!==t.frames || r.confirmed_frames!==t.frames || r.confirmed_bytes!==t.payload_bytes ||
      r.file_bytes!==t.file_bytes || r.file_tag!==t.file_tag ||
      r.missing.length || !Number.isFinite(checked) || !Number.isFinite(selected)) return run;
  const elapsed_s=Math.max(0,(checked-run.started)/1000);
  const earliest=run.started+1000*(t.seconds+replySeconds);
  // File selection also has to be plausible. A slow local decoder must not
  // turn an immediately supplied loopback into a plausible timed transfer.
  const reason=checked<earliest || selected<earliest ? "too_short" : clean ? "clean_reply" : "measured";
  const bytes=t.file_bytes??r.confirmed_bytes;
  return {...run,outcome:{elapsed_s,confirmed_bytes:bytes,reason,
    confirmed_bps:reason==="measured" ? 8*bytes/elapsed_s : null}};
}

export function timingReport({target:t,outcome}:OperatorRun) {
  if (!outcome) return null;
  return {
    source:"operator-timed",route_verified:false,includes_operator_delay:true,
    mode:t.mode,seed:t.seed,frames:t.frames,tag:t.tag,data_wav_s:t.seconds,
    file_bytes:t.file_bytes,file_tag:t.file_tag,framed_bytes:t.payload_bytes,
    minimum_s:t.seconds+replySeconds,...outcome,
  };
}

export function elapsedText(seconds:number) {
  const tenths=Math.floor(Math.max(0,seconds)*10);
  const two=(n:number)=>String(n).padStart(2,"0");
  return two(Math.floor(tenths/600))+":"+two(Math.floor(tenths/10)%60)+"."+tenths%10;
}
