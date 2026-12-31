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

export interface Trial {
  app_bytes: number;
  wire_bytes: number;
  seconds: number;
  snr_db: number;
  burst?: number;
  bursts: number;
  controls: number;
  mcs: number[];
  raw_bps: number;
  effective_bps: number;
  crc: string;
  source: string;
}

export function labelFrame(encoded: string) {
  const raw = atob(encoded);
  if (raw.slice(0, 4) !== "WX2Z" || raw.length > 4096 ||
      raw.length !== 12 + raw.charCodeAt(6) * 256 + raw.charCodeAt(7)) throw Error("Select one binary WX2Z frame up to 4 KiB.");
  const crc = Array.from(raw.slice(-4), c => c.charCodeAt(0).toString(16).padStart(2, "0")).join("").toUpperCase();
  return { crc, bytes: raw.length };
}

export function toSample(t: Trial) {
  if (!Number.isSafeInteger(t.app_bytes) || t.app_bytes <= 0 || !Number.isFinite(t.seconds) || t.seconds <= 0) return null;
  return { bytes: String(t.app_bytes), elapsed: String(t.seconds), active: true,
    source: (t.crc ? "WX2 loopback · " + t.crc : "Imported loopback · " + t.source) + " · " + t.snr_db + " dB" + (t.burst ? " · burst " + t.burst : "") };
}

export async function fireballRequest<T>(action: "status" | "loopback", body: object, signal: AbortSignal): Promise<T> {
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
  if (!t.crc || !t.burst || t.burst < 1 || t.burst > 5 || t.bursts < 1 ||
      t.controls !== 2 || t.mcs.some(m => m < 2 || m > 10) || t.mcs.length !== t.bursts) return null;
  const data = t.bursts * (13/120 + .95 * t.burst);
  const controls = 2 * 1.645 + (2 + t.bursts) * 1.47;
  const turns = (2 + t.bursts) * .55;
  if (Math.abs(data + controls + turns - t.seconds) > .011) return null;
  return {data, controls, turns};
}
