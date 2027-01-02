import { useEffect, useId, useRef, useState } from "react";
import { Activity, Download, Pin, X } from "lucide-react";
import { burstTiming, codecLabel, controlLabel, directBaseline, directLabels, fastFor, fireballRequest, importTrial, labelFrame, mcsLabel,
  finalSlotFit, packetBudget, packetPlan, standardFor, suggestedBurst, toSample, trialModes, trialsCsv, turnaroundMs,
  type DirectMode, type ModemStatus, type Trial } from "../fireball";
import { useWorkspaceState } from "../workspace";
import { showTopic } from "../manual";
import { useHFBench } from "../hfBench/Host";
import "./fireball.css";

type Sample = NonNullable<ReturnType<typeof toSample>>;
interface Props {
  frame?: string;
  source: string;
  apply?: (sample: Sample) => void;
  hasSample?: boolean;
}

function BurstPreview({ bytes, snr }: { bytes: number; snr: number }) {
  const fit = finalSlotFit(bytes, snr);
  if (!fit) return null;
  return <div className="fb-fit">
    <div className="fb-line">
      <strong>Final slot · {fit.blocks} of 19 blocks</strong>
      <span>{fit.blocks === 19 ? "Full slot required" : (19 - fit.blocks) * 50 + " ms shorter than a full slot"}</span>
    </div>
    <div className="fb-blocks" aria-hidden="true">
      {Array.from({length: 19}, (_, i) => <i key={i} data-used={i < fit.blocks} />)}
    </div>
    <div className="fb-line">
      <span>{fit.spare} B spare at this airtime</span>
      <span>{fit.previous
        ? `At ${fit.previous} B (${bytes - fit.previous} B less), save another ${fit.stepMs} ms`
        : "Minimum length · 4 blocks"}</span>
    </div>
  </div>;
}

function Status({ data }: { data: ModemStatus }) {
  const t = data;
  const wire = t.tx_wire_bytes > 0 && t.air_s > 0 ? Math.round(8 * t.tx_wire_bytes / t.air_s) : null;
  return <>
    <div className="fb-line"><strong>{t.callsign} · {t.state} {t.peer}</strong>
      <span>PTT {t.ptt ? "ON" : "OFF"} · {t.max_bw_hz} Hz max</span>
      <time>{t.checked_at.slice(5, 19).replace("T", " ")}Z</time>
    </div>
    {t.state === "CONNECTED" && <p>TX MCS {t.tx_mcs} · RX MCS {t.rx_mcs} · SNR {t.snr_2500_db} dB · L4 {t.use_l4 ? "on" : "off"}</p>}
    <dl>
      <div><dt>TX app / wire</dt><dd>{t.tx_app_bytes} / {t.tx_wire_bytes} B</dd></div>
      <div><dt>RX app</dt><dd>{t.rx_app_bytes} B</dd></div>
      <div><dt>Queued</dt><dd>{t.tx_buffer_bytes} B</dd></div>
      <div><dt>Session air</dt><dd>{t.air_s} s</dd></div>
    </dl>
    <p>{wire != null && "TX wire / session air ≈ " + wire + " bps. "}
      Counters can include unacknowledged data{t.state === "IDLE" ? " from a prior session" : ""}. They never set the planner rate.</p>
  </>;
}

const rate = (n: number) => n.toLocaleString(undefined, {maximumFractionDigits: 1}) + " bps";
const secs = (n: number) => (Math.round(n*100) / 100).toFixed(2) + " s";
const air = (t: Trial) => t.packet_mode ? (t.seconds*1000).toFixed(1) + " ms" : secs(t.seconds);

function OneSecondBudget({bytes,snr,mode,turn}: {bytes:number; snr:number; mode:DirectMode; turn:number}) {
  const b = packetBudget(bytes, snr, mode, turn);
  if (!b) return null;
  return <div className="fb-budget" data-under={b.under}>
    <div className="fb-line"><b>One attempt · {b.total.toFixed(1)} ms estimated</b>
      <span>{b.maxTurn == null ? "Over 1 s even with zero turnaround" :
        "Under 1 s at " + b.maxTurn + " ms turnaround or less"}</span>
    </div>
    <div className="fb-parts" aria-hidden="true">
      <i style={{flex:b.data}}/><i style={{flex:b.header+b.receipt}}/><i style={{flex:turn}}/>
    </div>
    <span>Data {b.data.toFixed(1)} · Header {b.header.toFixed(1)} · Receipt {b.receipt} · Turn {turn} ms</span>
  </div>;
}

function exportRuns(trials: Trial[]) {
  const blob = new Blob([trialsCsv(trials)], {type: "text/csv;charset=utf-8"});
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "skywave-fireball-trials.csv";
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Result({ trial: t, trials }: {trial: Trial; trials: Trial[]}) {
  const timing = burstTiming(t);
  const baseline = t.variable_burst ? directBaseline(t, trials) : t.packet_mode ? fastFor(t, trials) : standardFor(t, trials);
  const comparison = t.compact_receipt ? "Combined → Compact" : t.combined_burst ? "Variable → Combined" : t.variable_burst ? "Full slots → Variable"
    : t.packet_mode ? "Fast connected → Direct" : "Standard → Fast";
  const saved = baseline ? baseline.seconds - t.seconds : 0;
  return <>
    <strong>{t.crc ? t.source + " · " + t.crc + " · " + controlLabel(t) + " · " + codecLabel(t)
      : "Imported CLI report · No file ID · " + t.source} · {t.snr_db} dB{t.burst && " · burst " + t.burst + " · " + mcsLabel(t)}</strong>
    <dl>
      <div><dt>App → wire</dt><dd>{t.app_bytes} → {t.wire_bytes} B</dd></div>
      <div><dt>{t.packet_mode ? "Packet air" : "Session air"}</dt><dd>{air(t)}</dd></div>
      <div><dt>{t.packet_mode ? "Packet · app" : "Session · app"}</dt><dd>{rate(t.effective_bps)}</dd></div>
      <div><dt>Data only · wire</dt><dd>{timing ? (t.data_s == null ? "≈ " : "") + rate(t.wire_bytes * 8 / timing.data) : "—"}</dd></div>
    </dl>
    {baseline && <p className="fb-delta">
      {comparison} · {air(baseline)} → {air(t)} · {Math.abs(saved) < .005 ? "same airtime" :
        secs(Math.abs(saved)) + (saved > 0 ? " saved" : " longer")}
      {Math.abs(saved) >= .005 && <>{" · "}{saved > 0 ? "+" : ""}{(100 * (baseline.seconds / t.seconds - 1)).toFixed(1)}% app rate</>}
      {baseline.packet_attempts && t.packet_attempts && <> · Attempts {baseline.packet_attempts} → {t.packet_attempts}</>}
    </p>}
    {timing && <>
      <div className="fb-timing" aria-hidden="true">
        <span style={{flex: timing.data, background:"var(--accent)"}} />
        <span style={{flex: timing.controls, background:"var(--warn)"}} />
        <span style={{flex: timing.turns, background:"var(--text-soft)"}} />
      </div>
      <div className="fb-breakdown">
        <b style={{color:"var(--accent)"}}>Data {secs(timing.data)}</b>
        <b style={{color:"var(--warn)"}}>Control {secs(timing.controls)}</b>
        <span>Turns {secs(timing.turns)}</span>
        <span>{t.data_s == null ? "Estimated · " : ""}{Math.round((timing.controls + timing.turns) / t.seconds * 100)}% overhead</span>
      </div>
    </>}
    {t.packet_acked && <p><strong>{t.seconds < 1 ? "Under 1 s" : "1 s or longer"} in simulation</strong>
      {" · "}{t.turnaround_ms ?? 550} ms modeled turnaround · {t.packet_attempts} {t.packet_attempts === 1 ? "attempt" : "attempts"}
      {" · "}Receipt verified
      {t.packet_receipts_sent != null && t.packet_receipts_sent > 1 && " · " + t.packet_receipts_sent + " receipts sent"}</p>}
    {t.compact_receipt && <p>Compact receipts · {t.packet_compact_receipts}/{t.packet_receipts_sent} · {Math.round((t.packet_receipt_saved_s ?? 0)*1000)} ms
      less receipt time at the same reply count. {t.packet_compact_acked ? "Compact reply verified." : "The verified reply used the longer fallback."}</p>}
    {t.combined_burst && t.packet_header_saved_s != null && <p>
      Combined headers · {t.packet_combined_attempts}/{t.packet_attempts} · {Math.round(t.packet_header_saved_s * 1000)} ms
      less header time at the same attempt count.
      {t.packet_attempts === 3 && " The last retry used a separate header and full slots."}
    </p>}
    {t.packet_block_history && <p>
      Data blocks · {t.packet_block_history.join(" + ")} of {t.packet_full_blocks} at 50 ms each.
      {t.variable_burst && (t.packet_saved_s
        ? " Data time was " + secs(t.packet_saved_s) + " shorter than full slots for the same attempts."
        : " The last slot needs all 19 blocks.")}
      {t.variable_burst && !t.combined_burst && t.packet_block_history.length > 1 &&
        " Retries can use a full slot. The comparison includes all attempts."}
    </p>}
    <p>Wire {rate(t.raw_bps)} · MCS {t.mcs.join(" → ")} · {t.bursts} data {t.bursts === 1 ? "burst" : "bursts"} · {t.controls} TX controls
      {t.rx_controls != null && " · " + t.rx_controls + " RX controls · " + t.fast_controls + " fast in total"}</p>
    {!t.packet_mode && t.fast_control && !t.fast_controls && <p className="fb-note">Fast control requested. The modem used only standard control frames.</p>}
    {t.requested_l4 && !t.use_l4 && <p className="fb-note">{t.use_l4 === false
      ? "L4 unavailable. Fireball used raw bytes." : "The older CLI cannot confirm whether L4 weights were loaded."}</p>}
    {t.elapsed_s != null && <p>Local run {secs(t.elapsed_s)} including modem startup, coding and simulation.</p>}
    <p>Data-only rate includes padding and retries. {t.packet_mode
      ? "Packet rate includes the header, turnaround and receipt."
      : "Session rate includes connection and disconnect."}</p>
  </>;
}

export function FireballPanel({ frame, source, apply, hasSample }: Props) {
  const openBench = useHFBench();
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const [status, setStatus] = useState<ModemStatus | null>(null);
  const [reading, setReading] = useState(false);
  const [statusError, setStatusError] = useState("");
  const [benchError, setBenchError] = useState("");
  const [busy, setBusy] = useState(false);
  const [burst, setBurst] = useWorkspaceState("fireball.burst", 0);
  const [direct, setDirect] = useWorkspaceState("fireball.direct", false);
  const [mode, setMode] = useWorkspaceState<DirectMode>("fireball.mode", "Direct");
  const [turn, setTurn] = useWorkspaceState("fireball.turn", "550");
  const turnMs = direct ? turnaroundMs(turn) : 550;
  const [example, setExample] = useWorkspaceState("fireball.example", "");
  const [fast, setFast] = useWorkspaceState("fireball.fast", false);
  const [l4, setL4] = useWorkspaceState("fireball.l4", false);
  const [progress, setProgress] = useState("");
  const [trials, setTrials] = useWorkspaceState<Trial[]>("fireball.runs", []);
  const [snr, setSnr] = useWorkspaceState("fireball.snr", 10);
  const [fixed, setFixed] = useWorkspaceState("fireball.fixed", false);
  const fixedMcs = snr === 20 && fixed ? 10 : null;
  const [log, setLog] = useState("");
  const [pinned, setPinned] = useWorkspaceState<{wire:string; source:string} | null>("fireball.packet", null);
  const [result, setResult] = useWorkspaceState<Trial | null>("fireball.trial", null);
  const [restore, setRestore] = useWorkspaceState<{
    direct:boolean; mode:DirectMode; snr:number; fixed:boolean; turn:string; example:string; result:Trial|null;
    live?: {wire:string; source:string};
  } | null>("fireball.restore", null);
  const statusRequest = useRef<AbortController | null>(null);
  const benchRequest = useRef<AbortController | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const chosen = example || (pinned?.wire ?? frame);
  const origin = example ? "Simulated weather" : pinned?.source ?? source;
  let info: ReturnType<typeof labelFrame> | null = null;
  try { if (chosen) info = labelFrame(chosen); } catch { /* unsupported frame */ }
  const sample = result && toSample(result);
  const auto = info ? suggestedBurst(info.bytes, snr, l4, fast, fixedMcs) : 1;
  const plan = packetPlan(info?.bytes ?? 0, snr);
  const canRun = !!info && !busy && !reading && (!direct || plan.fits) && turnMs !== null;
  const limitedCompare = direct && mode === "Direct" && turnMs !== 550;
  useEffect(() => () => {
    statusRequest.current?.abort();
    benchRequest.current?.abort();
  }, []);

  async function read() {
    const request = new AbortController();
    statusRequest.current = request;
    setReading(true);
    setStatus(null);
    setStatusError("");
    try {
      const data = await fireballRequest<ModemStatus>("status", {}, request.signal);
      if (!request.signal.aborted) setStatus(data);
    } catch (e) {
      if (!request.signal.aborted) setStatusError((e as Error).message);
    } finally {
      if (statusRequest.current === request) setReading(false);
    }
  }

  async function run(compare: boolean) {
    if (!chosen || !info || !canRun || (compare && limitedCompare)) return;
    const size = direct ? plan.slots : burst || auto;
    const mcs = direct ? plan.mcs : fixedMcs;
    const useL4 = !direct && l4;
    const modes = trialModes({direct, mode, fast}, compare);
    if (!example) setPinned({wire:chosen, source:origin});
    const request = new AbortController();
    benchRequest.current = request;
    setBusy(true);
    setResult(null);
    setBenchError("");
    try {
      for (const [i, mode] of modes.entries()) {
        const compact = mode === "Compact";
        const combinedBurst = mode === "Combined" || compact;
        const variableBurst = mode === "Variable" || combinedBurst;
        const packet = mode === "Direct" || variableBurst;
        const fastControl = mode !== "Standard";
        setProgress((compare ? (i + 1) + "/2 · " : "") + mode + " · burst " + size);
        const started = performance.now();
        const data: Trial = await fireballRequest<Trial>("loopback", {
          wire_b64: chosen, snr_db: snr, burst: size, fast_control: fastControl, use_l4: useL4,
          fixed_mcs: mcs, packet_mode: packet, variable_burst: variableBurst, combined_burst: combinedBurst,
          compact_receipt: compact, turnaround_ms: turnMs
        }, request.signal);
        if (request.signal.aborted) return;
        if (data.app_bytes !== info.bytes || data.snr_db !== snr || !Number.isFinite(data.seconds) || data.seconds <= 0)
          throw Error("Unexpected trial response.");
        if (data.burst !== size || data.fast_control !== fastControl || data.requested_l4 !== useL4 ||
            data.fixed_mcs !== mcs || data.packet_mode !== packet || (packet && !data.packet_acked) ||
            (data.turnaround_ms ?? 550) !== turnMs || !!data.compact_receipt !== compact ||
            (compact && typeof data.packet_compact_acked !== "boolean") ||
            !!data.combined_burst !== combinedBurst || (combinedBurst && (!data.packet_combined_attempts || !data.packet_header_saved_s)) ||
            !!data.variable_burst !== variableBurst || (variableBurst && !data.packet_block_history?.length))
          throw Error("Trial options do not match. Restart the updated Skywave backend.");
        const trial = { ...data, elapsed_s: (performance.now() - started) / 1000,
          crc: info.crc, source: origin, packet: chosen, synthetic: !!example, at:new Date().toISOString() };
        setResult(trial);
        setTrials(old => [trial, ...old].slice(0, 20));
        if (direct && !packet && !data.fast_controls)
          throw Error("The connected trial fell back to standard controls. Run Direct separately or try a higher SNR.");
      }
    } catch (e) {
      if (!request.signal.aborted) setBenchError((e as Error).message);
    } finally { setBusy(false); setProgress(""); }
  }

  function restoreSetup() {
    if (!restore) return;
    setDirect(restore.direct); setMode(restore.mode); setTurn(restore.turn);
    setSnr(restore.snr); setFixed(restore.fixed); setExample(restore.example);
    if (restore.live && restore.live.wire !== frame) setPinned(restore.live);
    setResult(restore.result); setRestore(null); setBenchError("");
  }

  async function toggleExample(quick = false) {
    setBenchError("");
    if (example && !quick) { setExample(""); setResult(null); return; }
    const request = new AbortController();
    benchRequest.current = request;
    setBusy(true);
    setProgress("Loading short example");
    try {
      const data = await fireballRequest<{wire_b64:string}>("example", {}, request.signal);
      labelFrame(data.wire_b64);
      if (request.signal.aborted) return;
      if (quick) {
        const live = !pinned && frame ? {wire:frame,source} : undefined;
        setRestore({direct,mode,snr,fixed,turn,example,result,live});
        setDirect(true); setSnr(20); setMode("Compact"); setTurn("350");
      }
      setResult(null); setExample(data.wire_b64);
    } catch (e) {
      if (!request.signal.aborted) setBenchError((e as Error).message);
    } finally { setBusy(false); setProgress(""); }
  }

  async function load(input: HTMLInputElement) {
    const f = input.files?.[0];
    if (!f) return;
    setBenchError("");
    setBusy(true);
    try {
      if (f.size > 4096) throw Error("Select a WX2 file up to 4 KiB.");
      const encoded = btoa(String.fromCharCode(...new Uint8Array(await f.arrayBuffer())));
      labelFrame(encoded);
      setExample("");
      setPinned({wire:encoded, source:"Selected file"});
      setResult(null);
    } catch (e) {
      setBenchError((e as Error).message);
    } finally { input.value = ""; setBusy(false); }
  }

  return <>
    <button type="button" className="chrome-btn fb-launch" data-help="fireball" aria-haspopup="dialog"
      title="Read local Fireball status or run a WX2 loopback" onClick={() => { setStatus(null); setStatusError(""); dialog.current?.showModal(); }}>
      <Activity size={13}/> Fireball{busy ? "…" : ""}
    </button>
    <dialog className="display-dialog fb-panel" aria-labelledby={title} ref={dialog} data-help="fireball">
      <header><h2 id={title}>Fireball · Loopback lab</h2>
        <button className="chrome-btn" disabled={busy} aria-haspopup="dialog" onClick={openBench}>2.7 kHz HF bench</button>
        <button className="chrome-btn" onClick={() => showTopic("fireball")}>Setup &amp; help</button>
        <button className="chrome-btn" aria-label="Close Fireball" onClick={() => dialog.current?.close()}><X size={15}/></button>
      </header>
      <section>
        <div className="fb-line"><h3>WX2 · 2.4 kHz AWGN</h3><strong>Simulated channel · No RF</strong></div>
        <div className="fb-line fb-source">
          <span>{pinned && !example && <Pin size={13}/>} {info ? (pinned && !example ? "Pinned · " : "") + origin + " · " + info.bytes + " B · CRC " + info.crc
            : "Open a saved packet or choose a WX2 file"}</span>
          <input type="file" hidden ref={file} accept=".wx2,.wx2z,.bin" onChange={e => void load(e.currentTarget)} />
          {!restore && <button type="button" className="chrome-btn" disabled={busy} onClick={() => file.current?.click()}>Choose WX2</button>}
          {direct && !restore && <button type="button" className="chrome-btn" disabled={busy} onClick={() => void toggleExample()}>
            {example ? (pinned || frame ? "Restore packet" : "Clear example") : "Try short example"}</button>}
          {pinned && !example && <button type="button" className="chrome-btn" disabled={busy} onClick={() => {
            setPinned(null); setBenchError(""); setResult(null);
          }}>{frame ? "Use latest" : "Release packet"}</button>}
        </div>
        {pinned && !example && frame !== pinned.wire && <p className="fb-note">This trial uses the pinned bytes. Changes to the dashboard or selection stay separate.</p>}
        <div className="fb-transfer" role="group" aria-label="Transfer mode">
          <button type="button" className="chrome-btn" disabled={busy} aria-pressed={!direct}
            onClick={() => { restoreSetup(); setDirect(false); setExample(""); setBenchError(""); }}>Connected</button>
          <button type="button" className="chrome-btn" disabled={busy} aria-pressed={direct}
            onClick={() => { setDirect(true); setBenchError(""); }}>Direct packet</button>
          <button type="button" className="chrome-btn fb-quick" disabled={busy || reading}
            onClick={() => restore ? restoreSetup() : void toggleExample(true)}>{restore ? "Restore setup" : "Try 1 second"}</button>
        </div>
        {restore && <p>Simulated weather · 18.2 °C, wind 12 kt, Kp 2. Run a trial to check the estimate. Restore setup returns to your packet and settings.</p>}
        <div className="fb-options">
          <label>SNR<select className="chrome-select" value={snr} disabled={busy}
            onChange={e => { setSnr(Number(e.target.value)); setFixed(false); }}>
            {[5,10,15,20].map(v => <option key={v} value={v}>+{v} dB</option>)}
          </select></label>
          {direct ? <>
          <label>Packet mode<select className="chrome-select" value={mode} disabled={busy}
            onChange={e => { setMode(e.target.value as DirectMode); setBenchError(""); }}>
            {Object.entries(directLabels).map(([name,label]) => <option key={name} value={name}>{label}</option>)}
          </select></label>
          <div className="fb-preset">
            <strong>Fixed MCS {plan.mcs} · Raw bytes</strong>
            <span>{plan.fits && (plan.slots + (plan.slots === 1 ? " subframe · " : " subframes · "))}
              {plan.capacity} B max per packet</span>
          </div></> : <>
          <label>Subframes per burst<select className="chrome-select" value={burst} disabled={busy}
            onChange={e => setBurst(Number(e.target.value))}>
            <option value={0}>Auto{info ? " · " + auto : ""}</option>
            {[1,2,3,4,5].map(n => <option key={n} value={n}>{n}</option>)}
          </select></label>
          <label>Codec<select className="chrome-select" value={l4 ? "l4" : "raw"} disabled={busy}
            onChange={e => setL4(e.target.value === "l4")}>
            <option value="l4">L4 if installed</option><option value="raw">Raw bytes</option>
          </select></label>
          <label>Control frames<select className="chrome-select" value={fast ? "fast" : "standard"} disabled={busy}
            onChange={e => setFast(e.target.value === "fast")}>
            <option value="standard">Standard</option><option value="fast">Fast</option>
          </select></label>
          </>}
        </div>
        {!direct && snr === 20 && <div className="fb-mcs">
          <label>Modulation<select className="chrome-select" value={fixed ? "fixed" : "adaptive"} disabled={busy}
            onChange={e => setFixed(e.target.value === "fixed")}>
            <option value="adaptive">Adaptive</option><option value="fixed">Fixed MCS 10</option>
          </select></label>
          <p>Fireball’s 7.21 kbps benchmark uses fixed MCS 10 with 991 B per full subframe. Framing leaves 987 B for wire data. Session time also includes setup, ACKs and disconnect.</p>
        </div>}
        {!direct && burst === 0 && <p>Auto estimates a burst size from bytes and SNR. Padding uses airtime. Retries and rate adaptation can change the best choice.</p>}
        {direct && <>
          <div className="fb-turn">
            <label>Modeled turnaround (ms)<input className="input-field" type="number" min={0} max={5000} step={1} value={turn}
              aria-invalid={turnMs === null} disabled={busy} onChange={e => { setTurn(e.target.value); setBenchError(""); }}/></label>
            <button type="button" className="chrome-btn" disabled={busy} onClick={() => { setTurn("350"); setBenchError(""); }}>350 ms example</button>
            <button type="button" className="chrome-btn" disabled={busy} onClick={() => { setTurn("550"); setBenchError(""); }}>550 ms default</button>
          </div>
          {turnMs === null ? <p role="alert">Enter a whole number from 0 to 5000 ms.</p> :
            turnMs !== 550 && <p className="fb-note">Hypothetical turnaround · excluded from airtime planning.</p>}
          {info && turnMs !== null && <OneSecondBudget bytes={info.bytes} snr={snr} mode={mode} turn={turnMs}/>}
          {mode !== "Direct" && info && <BurstPreview bytes={info.bytes} snr={snr}/>}
        </>}
        {direct && info && !plan.fits && <p role="alert">This packet needs {plan.slots} subframes. Direct fits five. Choose Connected or increase SNR.</p>}
        <div className="fb-line fb-buttons">
          <button type="button" className="btn-primary" disabled={!canRun} onClick={() => void run(false)}>
            {!direct ? "Run loopback" : "Run " + mode}</button>
          <button type="button" className="chrome-btn" disabled={!canRun || limitedCompare} onClick={() => void run(true)}>
            {!direct ? "Compare controls" : "Compare with " + {
              Direct:"Fast connected", Variable:"Full slots", Combined:"Variable", Compact:"Combined"
            }[mode]}</button>
        </div>
        <p>{direct ? limitedCompare ? "Fast connected uses 550 ms. Select the default to compare at the same turnaround." : {
            Direct:"Direct skips connection setup and disconnect. Compare runs Fast connected then Direct on the same raw packet.",
            Variable:"Compare sends the same packet with full slots, then shortens the final slot to fit the data.",
            Combined:"Compare runs Variable, then combines the header and data in one waveform. Retries can offset the savings.",
            Compact:"Compare sends the same combined packet at the same turnaround, first with a 300 ms receipt and then a 150 ms receipt."
          }[mode]
          : "WX2 is already compressed. Raw skips a second compression pass. Compare checks the same packet with Standard then Fast. Fast requires the updated CLI."}</p>
        {busy && <p role="status">{progress} · Keep this workspace open. Allow up to 150 seconds per trial.</p>}
        {benchError && <p role="alert">{benchError}</p>}
        {result && <div className="fb-result" role="status">
          <Result trial={result} trials={trials} />
          {result.packet && result.packet !== chosen && <p className="fb-note">This result is for a different packet.</p>}
          {result.synthetic ? <p className="fb-note">Simulated example · excluded from airtime planning.</p> :
            !sample ? <p className="fb-note">Custom turnaround · excluded from airtime planning. Run at 550 ms to use a planner sample.</p> :
            apply && sample ? <button className="chrome-btn" disabled={busy} onClick={() => { apply(sample); dialog.current?.close(); }}>
            {hasSample ? "Replace planner sample" : "Use trial in planner"}</button> :
            <p>Use Dispatch → Fireball to apply this sample to your airtime plan.</p>}
          <button type="button" className="chrome-btn" disabled={busy} onClick={() => setResult(null)}>Dismiss result</button>
        </div>}
      </section>
      {trials.length > 0 && <details className="fb-history">
        <summary>Trial history · {trials.length} this session</summary>
        <div className="fb-line">
          <span>Last 20 local passes · Select a result to inspect it</span>
          <button className="chrome-btn" onClick={() => exportRuns(trials)}><Download size={13}/> Export CSV</button>
        </div>
        <div className="fb-table">
          <table><thead><tr><th>CRC</th><th>SNR</th><th>Burst</th><th>Mode</th><th>Codec</th><th>Transfer</th><th>Turn</th><th>Air</th><th>App rate</th></tr></thead>
            <tbody>{trials.map(t => <tr key={t.at} data-selected={result === t}>
              <td><button disabled={busy} className="chrome-btn" title={t.at} onClick={() => setResult(t)}>{t.synthetic && "Demo · "}{t.crc}</button></td>
              <td>{t.snr_db} dB</td><td>{t.burst}</td><td>{mcsLabel(t)}</td><td>{codecLabel(t)}</td><td>{controlLabel(t)}</td>
              <td>{t.packet_mode ? (t.turnaround_ms ?? 550) + " ms" : "—"}</td><td>{air(t)}</td><td>{rate(t.effective_bps)}</td>
            </tr>)}</tbody>
          </table>
        </div>
      </details>}
        <details className="fb-import">
          <summary>Import a Fireball CLI result</summary>
          <p>Paste the four lines beginning with Loopback PASS. The CLI does not identify your file. Check that its payload resembles the one you plan to send.</p>
          <textarea className="input-field" aria-label="Fireball loopback report" spellCheck={false} maxLength={8192}
            rows={4} value={log} onChange={e => setLog(e.target.value)}/>
          <button type="button" className="chrome-btn" disabled={!log.trim() || busy} onClick={() => {
            try { setResult(importTrial(log)); setBenchError(""); setLog(""); }
            catch (e) { setBenchError((e as Error).message); }
          }}>Import result</button>
        </details>
      <details className="fb-tnc">
        <summary>Local TNC · Read only</summary>
        <div className="fb-line"><span>Fireball v0.2</span>
          <button className="chrome-btn" disabled={reading || busy} onClick={read}>{reading ? "Reading…" : "Read status"}</button>
        </div>
        <p>One STATUS snapshot from 127.0.0.1:8300. No data port, connection request or radio control.</p>
        {statusError && <p role="alert">{statusError}</p>}
        {status && <Status data={status}/>}
      </details>
    </dialog>
  </>;
}
