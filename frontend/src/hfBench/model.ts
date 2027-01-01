// The bench is deliberately separate from mail delivery, station IDs and the airtime planner.
export const modes = {
  ofdm256: "OFDM · 256-QAM",
  ofdm64: "OFDM · 64-QAM",
  sc256: "Single carrier · 256-QAM",
  sc64: "Single carrier · 64-QAM",
} as const;

export const paths = {
  stable: ["Stable + weak echo", "Dominant path, −20 dB echo at 0.20 ms, mild passband shaping and amplifier distortion. A 3 Hz offset with wander and 10 ppm clock error."],
  skywave: ["Skywave + radio", "Good fading with the stable radio model. Two equal-power paths, 0.5 ms apart, 0.1 Hz Doppler spread, 3 Hz offset with wander and 10 ppm clock error."],
  drift: ["Drift + stronger echo", "−12 dB echo at 0.50 ms with the radio model. Nominal 12 Hz offset with drift and 30 ppm clock error."],
  good: ["Good fading", "Two equal-power paths with 0.5 ms delay and 0.1 Hz Doppler spread. Even slow fading can leave deep notches."],
  moderate: ["Moderate fading", "Two equal-power paths with 1 ms delay and 0.5 Hz Doppler spread."],
  poor: ["Poor fading", "Two equal-power paths with 2 ms delay and 1 Hz Doppler spread. Expect losses at high modulation orders."],
  awgn: ["Noise only", "An additive white Gaussian noise baseline. Compare it with fading or a radio model using the same seed."],
} as const;

export type Mode = keyof typeof modes;
export type Channel = keyof typeof paths;
export interface Plan {
  mode: Mode;
  channel: Channel;
  snr_db: number;
  seed: number;
  frames: number;
  window: number;
  turnaround_ms: number;
  retries: number;
  impulses_per_s: number;
  impulse_repair?: boolean;
}
export const defaultPlan: Plan = {
  mode: "ofdm256", channel: "stable", snr_db: 32, seed: 42, frames: 24, window: 8, turnaround_ms: 550, retries: 1, impulses_per_s: 0,
};
export const targetBps = 10000;
export const maxSeed = 2147483647;
export const latest = 24;

export interface Observation {
  index: number; start_s: number; ok: boolean;
  cfo_hz: number | null; evm_pct: number | null;
}
export interface Stats {
  impulse_repair?:boolean; impulse_repaired_frames?:number;
  schema: "fireball.hfbench.v1"; operation: "trial" | "generate" | "analyze"; mode: Mode;
  sample_rate_hz: number; center_hz: number; bandwidth_hz: number;
  frames: number; frame_s: number; frame_bytes: number; payload_bytes: number;
  recovered_frames: number; recovered_bytes: number; complete: boolean; tag: string;
  seconds: number; cpu_s: number; peak_dbfs: number; rms_dbfs: number;
  clip_pct: number; occupied_99_hz: number; cfo_hz: number | null; evm_pct: number | null;
  papr_db: number;
  observations: Observation[];
}
export interface Trial extends Stats, Plan {
  operation: "trial";
  attempts: number; retry_frames:number; confirmed_frames: number; confirmed_bytes: number;
  serial_bps: number; tx_compute_s:number; rx_compute_s:number; feedback_compute_s:number;
  slowest_rx_ratio:number; slowest_tx_ratio:number;
  data_s: number; ack_s: number; turn_s: number; timeout_s: number;
  ack_attempts: number; ack_ok: number; goodput_bps: number; completed_bps:number;
  worst_reply_ms:number; reply_budget_ms:number; response_overrun_s:number; max_sync_error_ms:number;
  rounds: {attempts:number; received:number; confirmed:number; ack:boolean; seconds:number;
    indices:number[]; tx_s:number; reply_s:number; timeout_s:number; rx_compute_s:number; reply_compute_s:number}[];
}
interface FileInfo {file_bytes?:number; file_tag?:string}
export interface Generated extends Stats, FileInfo { operation: "generate"; seed: number; wav_b64: string }
export interface Capture extends Stats, FileInfo {
  operation:"analyze"; input_channel:number; input_rate_hz:number; transfer_count:number; rejected_transfers:number;
  reply_b64:string|null; prior_captures:number; file_b64?:string;
}
export interface Receipt extends FileInfo {
  schema:"fireball.hfbench.v1"; operation:"receipt"; mode:Mode; frames:number; seed:number; tag:string;
  confirmed_frames:number; confirmed_bytes:number; frame_bytes:number; complete:boolean; missing:number[];
  retry_b64:string|null;
}

export function getPlan({mode,channel,snr_db,seed,frames,window,turnaround_ms,retries,impulses_per_s,impulse_repair}:Plan):Plan {
  return {mode,channel,snr_db,seed,frames,window,turnaround_ms,retries,impulses_per_s,
    ...(impulse_repair && mode==="ofdm256"?{impulse_repair:true}:{})};
}

export function samePlan(a:Plan, b:Plan) {
  return a.mode===b.mode && !!a.impulse_repair===!!b.impulse_repair && a.channel===b.channel && a.snr_db===b.snr_db &&
    a.frames===b.frames && a.window===b.window && a.retries===b.retries &&
    a.turnaround_ms===b.turnaround_ms && a.impulses_per_s===b.impulses_per_s;
}

export function validPlan(plan:Plan, repeats:number, maxWindow:12|24=12) {
  const int=(n:number,lo:number,hi:number)=>Number.isInteger(n) && n>=lo && n<=hi;
  return Object.hasOwn(modes,plan.mode) && Object.hasOwn(paths,plan.channel) &&
    (plan.impulse_repair===undefined || typeof plan.impulse_repair==="boolean" && (!plan.impulse_repair || plan.mode==="ofdm256")) &&
    int(plan.frames,1,32) && int(plan.snr_db,0,45) && int(plan.window,1,maxWindow) &&
    int(plan.turnaround_ms,0,3000) && int(plan.retries,0,3) && int(plan.impulses_per_s,0,50) &&
    (repeats===1 || repeats===3) && int(plan.seed,0,maxSeed+1-repeats);
}

export type TestPlan = "single" | "pair" | "repeat" | "waveforms" | "repair";
export function runList(plan:Plan, test:TestPlan):Plan[] {
  if (!validPlan(plan,test==="repeat" ? 3 : 1)) return [];
  const base=getPlan(plan);
  if (test==="pair") return [{...base,channel:"stable"},{...base,channel:"skywave"}];
  if (test==="repeat") return [0,1,2].map(i=>({...base,seed:base.seed+i}));
  if (test==="waveforms") return (Object.keys(modes) as Mode[]).map(mode=>getPlan({...base,mode,impulse_repair:false}));
  if (test==="repair") {
    const normal=getPlan({...base,mode:"ofdm256",impulse_repair:false});
    return [normal,{...normal,impulse_repair:true}];
  }
  return [base];
}

export function adjustedBps(t:Trial) {
  return 8*t.confirmed_bytes/(t.seconds+t.response_overrun_s);
}

// Compare only one deliberate batch. Never fill a stopped run from history.
export function rankWaveforms(batch:Trial[]) {
  const rows=batch.slice().sort((a,b)=>Number(b.complete)-Number(a.complete) || b.goodput_bps-a.goodput_bps);
  const first=rows[0];
  const all=rows.length===Object.keys(modes).length && new Set(rows.map(r=>r.mode)).size===rows.length &&
    rows.every(r=>r.seed===first.seed && samePlan(r,{...first,mode:r.mode}));
  return {rows,all,fastest:all && first.complete ? first : undefined};
}

export function pairFor(selected:Trial, history:Trial[]):Trial | undefined {
  if (selected.channel!=="stable" && selected.channel!=="skywave") return;
  const target={...selected,channel:selected.channel==="stable"?"skywave" as const:"stable" as const};
  return history.find(t=>samePlan(t,target) && selected.seed===t.seed && selected.tag===t.tag);
}

export function repairPair(selected:Trial,history:Trial[]) {
  if (selected.mode!=="ofdm256") return;
  const target={...selected,impulse_repair:!selected.impulse_repair};
  return history.find(t=>samePlan(t,target) && selected.seed===t.seed && selected.tag===t.tag);
}

export function passed(t:Trial) {
  return t.complete && t.confirmed_frames===t.frames && t.goodput_bps>=targetBps;
}

// Retain the newest sample per seed, including 0-byte failures. Pool total
// acknowledged bits over total modeled time to give retries their full cost.
export function comparison(selected:Plan, newestFirst:Trial[]) {
  const seen = new Set<number>();
  const trials = newestFirst.filter(t=>{
    if (!samePlan(selected,t) || seen.has(t.seed)) return false;
    seen.add(t.seed);
    return true;
  });
  const bits = trials.reduce((n,t)=>n+8*t.confirmed_bytes,0);
  const completeBits = trials.reduce((n,t)=>n+(t.complete ? 8*t.confirmed_bytes : 0),0);
  const seconds = trials.reduce((n,t)=>n+t.seconds,0);
  return { count:trials.length, hits: trials.filter(passed).length, seconds, bits,
    bps: seconds > 0 ? bits/seconds : null, completedBps: seconds>0 ? completeBits/seconds : null };
}

export function trialPoints(t:Trial) {
  let seconds=0, bits=0;
  return t.rounds.map((group,i)=>{
    seconds+=group.seconds;
    bits+=group.confirmed*8*t.frame_bytes;
    return {n:i+1,bps:bits/seconds,...group, elapsed:seconds};
  });
}

export function kbps(rate:number) {
  // Never round 9,999.99 bit/s up into a passing result.
  return rate >= 9995 && rate < targetBps ? "<10.00" : (rate/1000).toFixed(2);
}

export function diagnosis(t:Trial) {
  if (!t.recovered_frames)
    return "No data frames decoded. Try 64-QAM or compare this seed with noise only.";
  if (t.recovered_frames>t.confirmed_frames)
    return "Some bytes reached the receiver without a valid return acknowledgment. Only confirmed bytes count.";
  if (!t.complete)
    return "Transfer incomplete. Try a lower modulation order or allow another retry.";
  if (t.goodput_bps<targetBps && t.attempts>t.frames)
    return "Retries reduced the delivered rate. Compare the same path and seed at 64-QAM.";
  if (t.goodput_bps<targetBps && t.window<12 && t.window<t.frames)
    return "Try more frames per turn to share the reply and switching cost.";
  if (t.goodput_bps<targetBps && t.mode.endsWith("64"))
    return "The transfer completed. On a stable path, compare 256-QAM at the same signal level.";
  if (t.frames<8)
    return "This is a short check. Try 24 frames or more before comparing sustained rates.";
  return "Repeat with other seeds and a fading path. Recorded audio can check the receiver independently.";
}
