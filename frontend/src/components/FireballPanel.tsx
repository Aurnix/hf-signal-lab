import { useEffect, useId, useRef, useState } from "react";
import { Activity, X } from "lucide-react";
import { burstTiming, fireballRequest, importTrial, labelFrame, toSample, type ModemStatus, type Trial } from "../fireball";
import { useWorkspaceState } from "../workspace";
import { showTopic } from "../manual";
import "./fireball.css";

type Sample = NonNullable<ReturnType<typeof toSample>>;
interface Props {
  frame?: string;
  source: string;
  apply?: (sample: Sample) => void;
  hasSample?: boolean;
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

export function FireballPanel({ frame, source, apply, hasSample }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const [status, setStatus] = useState<ModemStatus | null>(null);
  const [reading, setReading] = useState(false);
  const [statusError, setStatusError] = useState("");
  const [benchError, setBenchError] = useState("");
  const [busy, setBusy] = useState(false);
  const [burst, setBurst] = useState(1);
  const [trials, setTrials] = useWorkspaceState<Trial[]>("fireball.runs", []);
  const [snr, setSnr] = useState(10);
  const [log, setLog] = useState("");
  const [custom, setCustom] = useState("");
  const [result, setResult] = useWorkspaceState<Trial | null>("fireball.trial", null);
  const statusRequest = useRef<AbortController | null>(null);
  const benchRequest = useRef<AbortController | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const chosen = custom || frame;
  const origin = custom ? "Selected file" : source;
  let info: ReturnType<typeof labelFrame> | null = null;
  try { if (chosen) info = labelFrame(chosen); } catch { /* unsupported frame */ }
  const sample = result && toSample(result);
  const timing = result && burstTiming(result);
  const comparisons = result?.crc ? trials.filter(t => t.crc === result.crc && t.app_bytes === result.app_bytes &&
    t.snr_db === result.snr_db && t.burst !== result.burst) : [];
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

  async function run() {
    if (!chosen || !info || busy) return;
    const request = new AbortController();
    benchRequest.current = request;
    setBusy(true);
    setResult(null);
    setBenchError("");
    try {
      const data = await fireballRequest<Trial>("loopback", { wire_b64: chosen, snr_db: snr, burst }, request.signal);
      if (data.app_bytes !== info.bytes || data.snr_db !== snr || !toSample(data)) throw Error("Unexpected trial response.");
      if (data.burst !== burst) throw Error("Restart Skywave to enable burst selection.");
      if (!request.signal.aborted) {
        const trial = { ...data, crc: info.crc, source: origin };
        setResult(trial);
        setTrials(old => [trial, ...old.filter(t => t.crc !== trial.crc || t.snr_db !== snr || t.burst !== burst)].slice(0, 20));
      }
    } catch (e) {
      if (!request.signal.aborted) setBenchError((e as Error).message);
    } finally { setBusy(false); }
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
      setCustom(encoded);
    } catch (e) {
      setCustom("");
      input.value = "";
      setBenchError((e as Error).message);
    } finally { setBusy(false); }
  }

  return <>
    <button type="button" className="chrome-btn fb-launch" data-help="fireball" aria-haspopup="dialog"
      title="Read local Fireball status or run a WX2 loopback" onClick={() => { setStatus(null); setStatusError(""); dialog.current?.showModal(); }}>
      <Activity size={13}/> Fireball{busy ? "…" : ""}
    </button>
    <dialog className="display-dialog fb-panel" aria-labelledby={title} ref={dialog} data-help="fireball">
      <header><h2 id={title}>Fireball · v0.2</h2>
        <button className="chrome-btn" onClick={() => showTopic("fireball")}>Setup &amp; help</button>
        <button className="chrome-btn" aria-label="Close Fireball" onClick={() => dialog.current?.close()}><X size={15}/></button>
      </header>
      <section>
        <div className="fb-line"><h3>Local TNC · Read only</h3>
          <button className="chrome-btn" disabled={reading} onClick={read}>{reading ? "Reading…" : "Read status"}</button>
        </div>
        <p>One STATUS snapshot from 127.0.0.1:8300. No data port, connection request or radio control.</p>
        {statusError && <p role="alert">{statusError}</p>}
        {status && <Status data={status}/>}
      </section>
      <section>
        <div className="fb-line"><h3>WX2 loopback</h3><strong>Simulated channel · No RF</strong></div>
        <p>Two Fireball stations exchange this packet in memory. The local modem package runs the codec and checks every received byte. No daemon required.</p>
        <div className="fb-line">
          <strong>{info ? origin + " · " + info.bytes + " B · CRC " + info.crc : "Open a saved WX2 packet or choose a binary file"}</strong>
          <button type="button" className="chrome-btn" disabled={busy} onClick={() => file.current?.click()}>Choose WX2</button>
          <input type="file" hidden ref={file} accept=".wx2,.wx2z,.bin" onChange={e => void load(e.currentTarget)} />
          {custom && <button type="button" className="chrome-btn" disabled={busy} onClick={() => {
            setCustom(""); setBenchError(""); if (file.current) file.current.value = "";
          }}>Remove file</button>}
        </div>
        <div className="fb-line">
          <label>AWGN · SNR <select className="chrome-select" value={snr} disabled={busy} onChange={e => setSnr(Number(e.target.value))}>
            {[5,10,15,20].map(v => <option key={v} value={v}>+{v} dB</option>)}
          </select></label>
          <label>Subframes per burst <select className="chrome-select" value={burst} disabled={busy}
            onChange={e => setBurst(Number(e.target.value))}>
            {[1,2,3,4,5].map(n => <option key={n} value={n}>{n}</option>)}
          </select></label>
          <button type="button" className="btn-primary" disabled={!info || busy || reading} onClick={run}>{busy ? "Working…" : "Run loopback"}</button>
        </div>
        <p>2.4 kHz · Longer bursts need fewer acknowledgements, but unused slots take airtime. Try another burst size on the same packet to compare.</p>
        {busy && <p role="status">Keep this workspace open. Trials can take up to 150 seconds.</p>}
        {benchError && <p role="alert">{benchError}</p>}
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
        {result && sample && <div className="fb-result" role="status">
          <strong>{result.crc ? "Last verified trial · " + result.crc : "Imported CLI report · No file ID"} · {result.source} · {result.snr_db} dB{result.burst && " · burst " + result.burst}</strong>
          <dl>
            <div><dt>App payload</dt><dd>{result.app_bytes} B</dd></div>
            <div><dt>Fireball wire</dt><dd>{result.wire_bytes} B</dd></div>
            <div><dt>Session air</dt><dd>{result.seconds} s</dd></div>
            <div><dt>Effective</dt><dd>{result.effective_bps} bps</dd></div>
          </dl>
          <p>Wire {result.raw_bps} bps · MCS {result.mcs.join(" → ")} · {result.bursts} data / {result.controls} control bursts</p>
          {timing && <>
            <div className="fb-timing" aria-hidden="true">
              <span style={{flex: timing.data, background:"var(--accent)"}} />
              <span style={{flex: timing.controls, background:"var(--warn)"}} />
              <span style={{flex: timing.turns, background:"var(--text-soft)"}} />
            </div>
            <p>Estimated split · <b style={{color:"var(--accent)"}}>Data {(Math.round(timing.data * 100) / 100).toFixed(2)} s</b> · <b style={{color:"var(--warn)"}}>Control {timing.controls.toFixed(2)} s</b> · Turns {timing.turns.toFixed(2)} s</p>
          </>}
          <p>Session rates include connection, ACKs, turnaround and disconnect. Already compressed WX2 often gains little from L4. Larger transfers can spread out setup time.</p>
          {comparisons.length > 0 && <div className="fb-comparison">Same packet and SNR · previous trials
            {comparisons.map(t => <div key={t.burst}>Burst {t.burst} · {t.seconds} s · {t.effective_bps} bps</div>)}
          </div>}
          {apply ? <button className="chrome-btn" onClick={() => { apply(sample); dialog.current?.close(); }}>
            {hasSample ? "Replace planner sample" : "Use trial in planner"}</button> :
            <p>Use Dispatch → Fireball to apply this sample to your airtime plan.</p>}
          <button type="button" className="chrome-btn" onClick={() => setResult(null)}>Dismiss result</button>
        </div>}
      </section>
    </dialog>
  </>;
}
