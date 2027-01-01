import { targetBps, validPlan, type Plan } from "./model.ts";
import { frameBytes } from "./payload.ts";

export type JobSize=32|128|1024;
export interface EndurancePlan extends Omit<Plan,"frames"> {
  kib:JobSize;
  realtime:boolean;
  min_retry_s:number;
}

export const enduranceDefault:EndurancePlan={
  mode:"sc256",channel:"skywave",snr_db:32,window:12,turnaround_ms:550,retries:3,
  impulses_per_s:0,kib:1024,seed:42,realtime:false,min_retry_s:8,
};

interface Timing {
  impulse_repaired_frames?:number;
  frames:number; confirmed_frames:number; start_s:number; seconds:number;
  data_s:number; turn_s:number; ack_s:number; timeout_s:number; repair_wait_s:number;
  cpu_s:number; ack_ok:number; ack_attempts:number; late_replies:number;
  expired_replies:number; timeout_risks:number; response_overrun_s:number;
  worst_reply_ms:number; max_sync_error_ms:number;
}

export interface Leg extends Timing {
  tag:string;pass_number:number;occupied_99_hz:number;peak_dbfs:number;clip_pct:number;outside_db:number;
  reply_occupied_99_hz:number|null;reply_peak_dbfs:number|null;
  reply_clip_pct:number|null;reply_outside_db:number|null;
}

export interface EnduranceReport extends Omit<EndurancePlan,"kib">, Timing {
  schema:"fireball.hfbench.v1";operation:"endurance"; bandwidth_hz:2700;center_hz:1650;sample_rate_hz:48000;
  tag:string;received_tag:string|null;frame_bytes:number;piece_header_bytes:26;payload_bytes:number;
  attempts:number;retry_frames:number;missing:number[];confirmed_bytes:number;complete:boolean;
  wall_s:number;wall_bps:number|null;goodput_bps:number;serial_bps:number;adjusted_bps:number;
  completed_bps:number;reply_budget_ms:number;max_occupied_99_hz:number;max_clip_pct:number;
  legs:Leg[];
}

export const sizeName=(kib:number)=>kib===1024?"1 MiB":kib+" KiB";
export const timeBudget=(kib:JobSize)=>kib*1024*8/targetBps;
export const maxMinutes=(p:EndurancePlan)=>p.kib===1024?(p.realtime?40:10):p.realtime && p.kib===128?8:4;
export const sizes:JobSize[]=[32,128,1024];

// Entering Paced from the default 1 MiB model always starts with a short
// run. Allow explicit selection of the full file after choosing a clock.
export const pacedPlan=(p:EndurancePlan):EndurancePlan=>({
  ...p,realtime:true,kib:!p.realtime && p.kib===1024?32:p.kib,
});

export function burst(p:EndurancePlan, window=p.window) {
  // Fireball v1 has a 26-byte piece header, 9.6 kHz baseband, and 50 ms
  // guards on each edge of a data burst. Reply and switching are separate.
  const frames=Math.ceil(p.kib*1024/(frameBytes[p.mode]-26));
  const sent=Math.min(frames,window);
  const samples=p.mode.startsWith("ofdm")?12188:11040;
  return {frames,sent,turns:Math.ceil(frames/window),seconds:.1+sent*samples/9600};
}

export function validEndurance(p:EndurancePlan) {
  return typeof p.realtime==="boolean" && sizes.includes(p.kib) &&
    Number.isInteger(p.min_retry_s) && p.min_retry_s>=0 && p.min_retry_s<=30 &&
    validPlan({...p,frames:1},1,24);
}

export interface TurnProgress {
  schema:"fireball.hfbench.progress.v1";pass_number:number;turns:number;frames:number;
  attempts:number;retry_frames:number;confirmed_frames:number;payload_bytes:number;
  confirmed_bytes:number;seconds:number;goodput_bps:number;
}

export function isTurn(t:unknown):t is TurnProgress {
  if (!t || typeof t!=="object") return false;
  const r=t as TurnProgress;
  return r.schema==="fireball.hfbench.progress.v1" &&
    [r.pass_number,r.turns,r.frames,r.attempts,r.retry_frames,r.confirmed_frames,r.payload_bytes,
      r.confirmed_bytes].every(n=>Number.isSafeInteger(n) && n>=0) &&
    r.pass_number>=1 && r.pass_number<=4 && r.turns>=1 && r.turns<=r.attempts &&
    r.attempts<=r.frames*r.pass_number && r.confirmed_frames<=Math.min(r.frames,r.attempts) &&
    r.retry_frames===Math.max(0,r.attempts-r.frames) && r.confirmed_bytes<=r.payload_bytes &&
    Number.isFinite(r.seconds) && r.seconds>0 && Number.isFinite(r.goodput_bps) &&
    Math.abs(r.goodput_bps-8*r.confirmed_bytes/r.seconds)<.001;
}

export function matchesTurn(p:EndurancePlan,t:TurnProgress) {
  return t.payload_bytes===p.kib*1024 && t.frames===burst(p).frames &&
    t.pass_number<=p.retries+1 && t.attempts<=p.window*t.turns;
}

export function reportMatches(p:EndurancePlan,r:EnduranceReport) {
  return !!p.impulse_repair===!!r.impulse_repair && (Object.keys(enduranceDefault) as (keyof EndurancePlan)[]).every(key=>
    key==="kib" ? p.kib*1024===r.payload_bytes : p[key]===r[key]);
}

export function enduranceResult(r:EnduranceReport) {
  const missing=r.payload_bytes-r.confirmed_bytes;
  const verified=r.complete && !missing && !r.missing.length && r.confirmed_frames===r.frames &&
    /^[0-9a-f]{32}$/.test(r.tag) && r.tag===r.received_tag;
  const seconds=r.realtime?r.wall_s:r.seconds;
  const bps=r.realtime?r.wall_bps:r.goodput_bps;
  const hit=verified && bps!==null && bps>=targetBps;
  return {missing,verified,seconds,bps,hit};
}

export function passes(r:EnduranceReport) {
  const groups:{number:number;sent:number;confirmed:number;seconds:number;wait:number;turns:number}[]=[];
  for (const leg of r.legs) {
    if (leg.pass_number>groups.length) groups.push({number:leg.pass_number,sent:0,confirmed:0,seconds:0,wait:0,turns:0});
    const g=groups[leg.pass_number-1];
    g.sent+=leg.frames;
    g.confirmed+=leg.confirmed_frames;
    g.seconds+=leg.seconds+leg.repair_wait_s;
    g.wait+=leg.repair_wait_s;
    g.turns+=Math.ceil(leg.frames/r.window);
  }
  return groups;
}

// The UI uses one-based positions. The exported original report remains
// zero-based so a missing-piece list can be compared directly with the CLI.
export function missingRanges(indices:number[]) {
  const ranges:string[]=[];
  for (let i=0;i<indices.length;i++) {
    const first=indices[i]+1;
    while (i+1<indices.length && indices[i+1]===indices[i]+1) i++;
    const last=indices[i]+1;
    ranges.push(first===last?String(first):first+"–"+last);
  }
  return ranges.join(", ");
}
