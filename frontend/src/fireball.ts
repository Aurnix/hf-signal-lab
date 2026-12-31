export interface ModemStatus {
  callsign: string;
  state: "IDLE" | "CONNECTED" | "CALLING" | "DISCONNECTING";
  peer: string;
  ptt: boolean;
  use_l4: boolean;
  max_bw_hz: number;
  tx_mcs: number | null;
  rx_mcs: number | null;
  snr_2500_db: number | null;
  tx_app_bytes: number;
  tx_wire_bytes: number;
  rx_app_bytes: number;
  tx_buffer_bytes: number;
  air_s: number;
  checked_at: string;
}

type PacketMcs = 4 | 6 | 7 | 10;

export interface Trial {
  app_bytes: number;
  wire_bytes: number;
  seconds: number;
  elapsed_s?: number;
  snr_db: number;
  burst?: number;
  fixed_mcs?: PacketMcs | null;
  packet_mode?: boolean;
  packet_acked?: boolean;
  packet_attempts?: number;
  variable_burst?: boolean;
  combined_burst?: boolean;
  packet_combined_attempts?: number;
  packet_header_saved_s?: number;
  packet_receipts_sent?: number;
  compact_receipt?: boolean;
  packet_compact_acked?: boolean;
  packet_compact_receipts?: number;
  packet_receipt_saved_s?: number;
  turnaround_ms?: number;
  packet_block_history?: number[];
  packet_full_blocks?: number;
  packet_saved_s?: number;
  synthetic?: boolean;
  bursts: number;
  controls: number;
  mcs: number[];
  raw_bps: number;
  effective_bps: number;
  crc: string;
  source: string;
  fast_control?: boolean;
  fast_controls?: number;
  rx_controls?: number;
  requested_l4?: boolean;
  use_l4?: boolean | null;
  data_s?: number;
  control_s?: number;
  turnaround_s?: number;
  packet?: string; // Exact bytes for matching, never exported.
  at?: string;
}

export function labelFrame(encoded: string) {
  const raw = atob(encoded);
  if (raw.slice(0, 4) !== "WX2Z" || raw.length > 4096 ||
      raw.length !== 12 + raw.charCodeAt(6) * 256 + raw.charCodeAt(7)) throw Error("Select one binary WX2Z frame up to 4 KiB.");
  const crc = Array.from(raw.slice(-4), c => c.charCodeAt(0).toString(16).padStart(2, "0")).join("").toUpperCase();
  return { crc, bytes: raw.length };
}

export function toSample(t: Trial) {
  if (t.synthetic || (t.turnaround_ms ?? 550) !== 550) return null;
  if (!Number.isSafeInteger(t.app_bytes) || t.app_bytes <= 0 || !Number.isFinite(t.seconds) || t.seconds <= 0) return null;
  return { bytes: String(t.app_bytes), elapsed: String(t.seconds), active: true,
    source: (t.crc ? "WX2 loopback · " + t.crc : "Imported loopback · " + t.source) + " · " + t.snr_db + " dB" +
      (t.burst ? " · burst " + t.burst + " · " + controlLabel(t) + " · " + codecLabel(t) + " · " + mcsLabel(t) : "") };
}

export async function fireballRequest<T>(action: "status" | "loopback" | "example", body: object, signal: AbortSignal): Promise<T> {
  const response = await fetch("/api/fireball/" + action, {
    method: "POST", signal, cache: "no-store",
    headers: { "Content-Type": "application/json", "X-Signal-Lab": "fireball" },
    body: JSON.stringify(body),
  });
  if ([404, 405].includes(response.status)) throw Error("Restart the updated Skywave backend for Fireball support.");
  const data = await response.json();
  if (!response.ok) throw Error(typeof data.detail === "string" ? data.detail : "Cannot read Fireball results.");
  return data;
}


// A CLI log carries no WX2 CRC and can describe arbitrary payloads. Keep
// its provenance separate from a trial run on the selected packet.
export function importTrial(text: string): Trial {
  const invalid = () => new Error("Paste a single complete Fireball v0.2 Loopback PASS report.");
  if (text.length > 8192) throw invalid();
  const lines = text.trim().split(/\r?\n/).map(s => s.trim());
  if (lines.length !== 4) throw invalid();
  const h = /^Loopback PASS \| (AWGN|GOOD|MODERATE|POOR) SNR=([+-]?\d+\.\d+) dB \(.+\)$/.exec(lines[0]);
  const n = /^Payload: (\d+) B app -> (\d+) B wire \([\d.]+x L4\) \| MCS path: \[([-0-9, ]+)\] \| Bursts TX=(\d+) \(ctrl=(\d+)\)$/.exec(lines[1]);
  const a = /^Simulated on-air session time \(incl\. connect\/ACK\/disc\/turnaround\): (\d+\.\d+) s$/.exec(lines[2]);
  const r = /^Whole-session net: ([\d,.]+) bps RAW \| ([\d,.]+) bps EFFECTIVE \(L4\)$/.exec(lines[3]);
  if (!h || !n || !a || !r) throw invalid();
  const [raw, effective] = [r[1],r[2]].map(x => Number(x.replaceAll(",", "")));
  const seconds = Number(a[1]);
  const path = n[3].split(",").map(v => /^-?\d+$/.test(v.trim()) ? Number(v) : NaN);
  if (path.some(v => !Number.isInteger(v) || v < -2 || v > 11) || Math.abs(+h[2]) > 200 ||
      seconds < 0.01 || seconds > 86400 || [n[1], n[2], n[4], n[5]].some(v => !Number.isSafeInteger(+v) || +v < 1)) throw invalid();
  // CLI rounds elapsed seconds to hundredths and rates to tenths.
  for (const [bytes,bps] of [[+n[1],effective],[+n[2],raw]]) {
    if (!Number.isFinite(bps) || bps <= 0 || bps > 1e6 ||
      Math.abs(bytes * 8 - bps * seconds) > 0.0051 * bps + 0.051 * seconds) throw invalid();
  }
  return { app_bytes: +n[1], wire_bytes: +n[2], mcs: path, bursts: +n[4], controls: +n[5],
    seconds, snr_db: +h[2], raw_bps: raw, effective_bps: effective, crc: "", source: h[1] };
}

// The v0.2 CLI gives total session time but omits the timing trace.
// 2.4 kHz SC-FDE data uses a 108.33 ms preamble/filter allowance plus
// 19 x 50 ms blocks per subframe. A partial retry can use fewer slots,
// so only show the estimate for a matching, single-round timeline.
export function burstTiming(t: Trial) {
  if (t.data_s != null && t.control_s != null && t.turnaround_s != null) {
    return {data: t.data_s, controls: t.control_s, turns: t.turnaround_s};
  }
  if (t.fast_control) return null;
  if (!t.crc || !t.burst || t.burst < 1 || t.burst > 5 || t.bursts < 1 ||
      t.controls !== 2 || t.mcs.some(m => m < 2 || m > 10) || t.mcs.length !== t.bursts) return null;
  const data = t.bursts * (13/120 + .95 * t.burst);
  const controls = 2 * 1.645 + (2 + t.bursts) * 1.47;
  const turns = (2 + t.bursts) * .55;
  if (Math.abs(data + controls + turns - t.seconds) > .011) return null;
  return {data, controls, turns};
}

export function controlLabel(t: Trial) {
  if (t.compact_receipt) return t.packet_compact_acked ? "Direct · Compact" : "Direct · Compact fallback";
  if (t.combined_burst) return "Direct · Combined";
  if (t.packet_mode) return t.variable_burst ? "Direct · Variable" : "Direct · Full slots";
  if (!t.fast_control) return "Standard";
  return t.fast_controls ? "Fast" : "Fallback";
}

export function mcsLabel(t: Trial) {
  return t.fixed_mcs != null ? "Fixed MCS " + t.fixed_mcs : "Adaptive";
}

// Mirror the backend's fixed 2.4 kHz presets. Do not clamp oversize
// packets to five slots or accidentally split them across several turns.
const packetPresets: Record<number, [PacketMcs, number]> = {
  5: [4, 229], 10: [6, 420], 15: [7, 532], 20: [10, 987]
};

export function packetPlan(bytes: number, snr: number) {
  const [mcs, slot] = packetPresets[snr];
  const slots = Math.ceil(bytes / slot);
  const capacity = Math.min(4096, 5 * slot); // Skywave accepts WX2 frames up to 4 KiB.
  return {mcs, slots, capacity, fits: bytes > 0 && bytes <= capacity};
}

// Predict the next size boundary before starting the modem. The result panel
// uses independently verified CLI timings, including any additional attempts.
export function finalSlotFit(bytes: number, snr: number) {
  if (!Number.isInteger(bytes) || !packetPresets[snr]) return null;
  const {fits, capacity, slots, mcs} = packetPlan(bytes, snr);
  if (!fits) return null;
  const prefix = (slots - 1) * packetPresets[snr][1];
  const bitsPerSymbol = {4: 1.2, 6: 2.16, 7: 2.72, 10: 5}[mcs];
  const limit = (n: number) => prefix + Math.floor(Math.round(84 * n * bitsPerSymbol) / 8) - 10;
  let blocks = 4;
  while (blocks < 19 && limit(blocks) < bytes) blocks++;
  // At the four-block floor, reaching the preceding slot removes all four.
  const previous = blocks === 4 ? prefix : limit(blocks - 1);
  return {
    blocks,
    spare: Math.min(capacity, limit(blocks)) - bytes,
    previous,
    stepMs: previous === 0 ? 0 : blocks === 4 ? 200 : 50,
  };
}

export function codecLabel(t: Trial) {
  if (t.use_l4 == null) return "L4 unconfirmed";
  return t.use_l4 ? "L4" : t.requested_l4 ? "Raw fallback" : "Raw";
}

// Approximate v0.2 payload room at MCS 4/5/7/9, after CRC and data header.
// Use conservative starting modes. Adaptation, retries and L4 can change the fit.
export function suggestedBurst(bytes: number, snr: number, l4: boolean, fast: boolean, fixedMcs: 10 | null = null) {
  const slot = snr === 20 && fixedMcs === 10 ? 987 : snr >= 20 ? 851 : snr >= 15 ? 532 : snr >= 10 ? 319 : 229;
  const slots = Math.ceil((bytes + (l4 ? 6 : 0)) / slot);
  const cost = (n: number) => Math.ceil(slots/n) * (13/120 + .95*n + (fast ? .30 : 1.645) + .55);
  return [1,2,3,4,5].reduce((best, n) => cost(n) < cost(best) ? n : best, 1);
}

export function sameFrame(a: Trial, b: Trial) {
  return !!a.packet && a.packet === b.packet && a.snr_db === b.snr_db && !!a.synthetic === !!b.synthetic &&
    (a.turnaround_ms ?? 550) === (b.turnaround_ms ?? 550);
}

export const directLabels = {
  Direct: "Full slots", Variable: "Variable burst", Combined: "Combined burst", Compact: "Compact receipt"
};
export type DirectMode = keyof typeof directLabels;
type LabMode = "Standard" | "Fast" | DirectMode;
const priorMode: Record<DirectMode, LabMode> = {
  Direct: "Fast", Variable: "Direct", Combined: "Variable", Compact: "Combined"
};

export function trialModes({direct, mode, fast}: {direct:boolean; mode:DirectMode; fast:boolean}, compare: boolean): LabMode[] {
  if (!direct) return compare ? ["Standard", "Fast"] : [fast ? "Fast" : "Standard"];
  return compare ? [priorMode[mode],mode] : [mode];
}

export function turnaroundMs(text: string) {
  return /^\d+$/.test(text) && Number(text) <= 5000 ? Number(text) : null;
}

export function packetBudget(bytes:number, snr:number, mode:DirectMode, turn:number) {
  const fit = finalSlotFit(bytes, snr);
  if (!fit || !Number.isInteger(turn) || turn < 0 || turn > 5000) return null;
  const {slots} = packetPlan(bytes,snr);
  const blocks = 19 * (slots-1) + (mode === "Direct" ? 19 : fit.blocks);
  // Thirds of a millisecond keep the strict one-second boundary exact.
  const data = 325 + 150 * blocks;
  const header = mode === "Combined" || mode === "Compact" ? 325 : 1140;
  const receipt = mode === "Compact" ? 450 : 900;
  const fixed = data + header + receipt;
  const maxTurn = Math.floor((2999 - fixed) / 3);
  return {data:data/3, header:header/3, receipt:receipt/3, fixed:fixed/3, total:fixed/3+turn,
    under: turn <= maxTurn, maxTurn: maxTurn < 0 ? null : maxTurn};
}

export function standardFor(fast: Trial, runs: Trial[]) {
  if (fast.packet_mode || !fast.fast_control || !fast.fast_controls) return undefined;
  return runs.find(t => sameFrame(fast,t) && !t.fast_control && t.burst === fast.burst &&
    t.fixed_mcs === fast.fixed_mcs &&
    t.data_s != null && t.use_l4 === fast.use_l4 && t.wire_bytes === fast.wire_bytes);
}

export function fastFor(direct: Trial, runs: Trial[]) {
  if (!direct.packet_mode || !direct.packet_acked || direct.variable_burst || direct.use_l4 !== false ||
      !direct.fixed_mcs || (direct.turnaround_ms ?? 550) !== 550) return undefined;
  return runs.find(t => sameFrame(direct, t) && !t.packet_mode && t.fast_control && t.fast_controls &&
    t.burst === direct.burst && t.fixed_mcs === direct.fixed_mcs && t.requested_l4 === false &&
    t.use_l4 === false && t.wire_bytes === direct.wire_bytes && t.data_s != null);
}

export function directBaseline(current: Trial, runs: Trial[]) {
  if (!current.variable_burst || !current.packet_acked || !current.packet_mode ||
      current.use_l4 !== false || !current.fixed_mcs) return undefined;
  // Compare only adjacent steps. Each pair changes one part of the waveform.
  return runs.find(t => sameFrame(current,t) && t.packet_mode && t.packet_acked && !t.compact_receipt &&
    !!t.combined_burst === !!current.compact_receipt && !!t.variable_burst === !!current.combined_burst &&
    t.burst === current.burst && t.fixed_mcs === current.fixed_mcs && t.use_l4 === false &&
    t.wire_bytes === current.wire_bytes && t.data_s != null && (!t.at || !current.at || t.at <= current.at));
}

export function trialsCsv(runs: Trial[]) {
  const heading = [
    "utc,crc32,snr_db,burst,control_requested,fast_controls,codec,app_bytes,wire_bytes,session_s,session_app_bps,session_wire_bps",
    "timing_source,data_s,control_s,turnaround_s,data_only_wire_bps,tx_data_bursts,tx_controls,rx_controls,transfer,packet_acked",
    "packet_attempts,variable_burst,packet_block_history,packet_full_blocks,packet_saved_s,synthetic,combined_burst",
    "packet_combined_attempts,packet_header_saved_s,packet_receipts_sent,turnaround_ms,compact_receipt,packet_compact_acked",
    "packet_compact_receipts,packet_receipt_saved_s,under_one_second,one_attempt_estimate_ms,max_turn_under_one_second_ms",
    "local_elapsed_s,mcs_path,mcs_setting"
  ].join(",");
  // Only fixed labels and validated numeric/hex fields. Omit packet contents and filenames.
  return [heading, ...runs.filter(t => t.packet).map(t => {
    const timing = burstTiming(t);
    const mode = t.compact_receipt ? "Compact" : t.combined_burst ? "Combined" : t.variable_burst ? "Variable" : "Direct";
    const budget = t.packet_mode ? packetBudget(t.app_bytes, t.snr_db, mode, t.turnaround_ms ?? 550) : null;
    return [t.at, t.crc, t.snr_db, t.burst, t.fast_control ? "fast" : "standard", t.fast_controls,
      codecLabel(t), t.app_bytes, t.wire_bytes, t.seconds, t.effective_bps, t.raw_bps,
      t.data_s != null ? "modem" : timing ? "estimated" : "unknown",
      timing?.data, timing?.controls, timing?.turns, timing ? 8*t.wire_bytes/timing.data : undefined,
      t.bursts, t.controls, t.rx_controls, t.packet_mode ? "direct" : "connected", t.packet_acked, t.packet_attempts,
      t.packet_mode ? !!t.variable_burst : undefined, t.packet_block_history?.join(" "), t.packet_full_blocks,
      t.packet_saved_s, !!t.synthetic,
      t.packet_mode ? !!t.combined_burst : undefined, t.packet_combined_attempts, t.packet_header_saved_s, t.packet_receipts_sent,
      t.packet_mode ? t.turnaround_ms ?? 550 : undefined, t.packet_mode ? !!t.compact_receipt : undefined,
      t.packet_compact_acked, t.packet_compact_receipts, t.packet_receipt_saved_s, t.seconds < 1,
      budget?.total.toFixed(3), budget ? budget.maxTurn ?? "impossible" : undefined,
      t.elapsed_s?.toFixed(3), t.mcs.join(" "), mcsLabel(t)].join(",");
  })].join("\r\n") + "\r\n";
}
