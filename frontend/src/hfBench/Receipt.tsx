import { ArrowRight, Download } from "lucide-react";
import { decodeAudio, saveAudio, saveReport } from "./audio";
import { fmt } from "./Controls";
import { modes, type Capture, type Receipt } from "./model";

export function ReplyPanel({r,inspect}:{r:Capture;inspect?:(raw:string)=>void}) {
  const raw=r.reply_b64;
  if (!raw) return null;
  return <div className="hb-section">
    <b>Return receipt · {r.recovered_frames} of {r.frames} frames</b>
    <p>Save a 48 kHz BPSK reply with every verified frame. The original sender can check a recording of the return path in Inspect WAV → Reply.</p>
    <div className="hb-actions">
      <button onClick={()=>saveAudio("fireball-reply-"+r.tag+".wav",decodeAudio(raw))}>
        <Download size={15}/>Save reply WAV</button>
      {inspect && <button onClick={()=>inspect(raw)}>Inspect clean reply<ArrowRight size={14}/></button>}
    </div>
  </div>;
}

export function ReceiptGuide() {
  return <div className="hb-readout">
    <div className="hb-section">
      <h3>Check the return path</h3>
      <ol>
        <li>At the receiver, inspect the data burst and save a reply WAV.</li>
        <li>At the sender, restore the original waveform and seed. For a file, choose the same bytes. For synthetic data, use the same frame count. Load the return recording or the reply WAV.</li>
        <li>Check which frames the sender can confirm. If a reply names only some frames, save a new WAV with just the missing frames.</li>
      </ol>
      <p>Use a new seed for each test. Reusing the same settings lets an old reply match. A receipt cannot establish the sender’s identity.</p>
    </div>
  </div>;
}

export function ReceiptReport({r,clean}:{r:Receipt;clean:boolean}) {
  const retry=r.retry_b64;
  return <div className="hb-readout">
    <div className="hb-hero" data-outcome={r.complete?"pass":"loss"}>
      <small className="hb-kicker">{clean?"Clean reply check":"Reply WAV"} · {modes[r.mode]}</small>
      <h3>{r.confirmed_frames} / {r.frames} <span>frames confirmed</span></h3>
      <b>{r.complete?"All frames acknowledged":r.confirmed_frames?"Partial acknowledgment":"No matching reply"}</b>
      <p>{r.file_bytes && r.complete ? fmt(r.file_bytes)+" file bytes confirmed" :
        fmt(r.confirmed_bytes)+" frame bytes confirmed"} · Seed {r.seed}</p>
      <p>Expected content ID <code>{r.tag}</code></p>
    </div>
    <div className="hb-section">
      <div className="hb-between"><b>Return path</b>
        <button className="hb-link" onClick={()=>saveReport("receipt-"+r.tag,{...r,source:clean?"clean reply":"file"})}>
          <Download size={14}/>Save JSON</button>
      </div>
      {!!r.missing.length && <p>Unconfirmed frames · {r.missing.map(i=>i+1).join(", ")}</p>}
      {!r.confirmed_frames && <p>Check the waveform, seed and frame count against the original reference. Confirm the WAV contains a BPSK reply.</p>}
      {retry && <>
        <div className="hb-actions"><button className="hb-primary"
          onClick={()=>saveAudio("fireball-retry-"+r.tag+".wav",decodeAudio(retry))}>
          <Download size={15}/>Save retry WAV</button></div>
        <p>The retry contains only missing frames. At the receiver choose Add retry WAV on the partial result or load it together with Earlier recordings.</p>
      </>}
      <p>Only this file’s confirmations count. An old reply can match if the same settings were reused. A receipt alone cannot verify the route.</p>
    </div>
  </div>;
}
