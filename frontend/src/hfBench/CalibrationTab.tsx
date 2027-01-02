import { useEffect, useRef, useState } from "react";
import { Download, FileAudio2, ScanLine, Upload } from "lucide-react";
import { base64 } from "../network/shared";
import { benchRequest } from "./api";
import { decodeAudio, inspectWav, readRecordings, saveAudio, saveReport, wavFormat, type Recording } from "./audio";
import { responseScale, signed, type Measurement } from "./calibration";
import { fmt, Measures, Trace } from "./Controls";
import { Plot } from "./Plot";
import type { Runner } from "./Bench";

function ResponsePlot({r}:{r:Measurement}) {
  const [index,select]=useState(()=>r.response.findIndex(p=>p.hz===r.weakest_hz));
  const tone=r.response[index];
  const {points,baseline,x,high,low}=responseScale(r.response);
  const label=fmt(tone.hz)+" Hz · "+signed(tone.relative_db)+" dB";
  return <div className="hb-response">
    <div className="hb-between"><b>Passband response</b><span>dB</span></div>
    <Plot label="Inspect test tone" current={index} select={select} value={label} points={points}>
      <svg viewBox="0 0 540 100" preserveAspectRatio="none" aria-hidden>
        <rect x="120" width="300" height="100" fill="var(--hb-tint)"/>
        <path d={"M0 "+baseline+"H540"} stroke="var(--text-soft)" strokeDasharray="4 5"/>
        <path d={"M"+index*20+" 0V100"} stroke="var(--text-soft)"/>
        <polyline points={points.map((p,i)=>i*20+","+p.y).join(" ")} fill="none" stroke="var(--accent)"
          strokeWidth="1.8" vectorEffect="non-scaling-stroke"/>
      </svg>
      <span style={{top:0}}>+{high}</span><span style={{top:baseline+"%"}}>0</span>
      <span style={{top:"100%"}}>{low}</span>
    </Plot>
    <div className="hb-hz" aria-hidden>
      {[300,900,1500,2100,3000].map(hz=><span key={hz} style={{left:x(hz)+"%"}}>{hz}</span>)}
    </div>
    <div className="hb-between">
      <strong>{label}</strong>
      <button className="hb-link" onClick={()=>select(r.response.findIndex(p=>p.hz===r.weakest_hz))}>
        Weakest tone</button>
    </div>
    <p>Drag or use the arrow keys. Zero dB is the median of the shaded 900–2,400 Hz band.</p>
  </div>;
}

function Results({r,clean}:{r:Measurement;clean:boolean}) {
  const ratio=r.tone_to_residual_db;
  return <div className="hb-readout">
    <div className="hb-section">
      <div className="hb-between"><small className="hb-kicker">{clean?"Clean reference":"Recording"} · Channel {r.input_channel}</small>
        <button className="hb-link" onClick={()=>saveReport("calibration",{...r,source:clean?"reference":"recording"})}>
          <Download size={14}/>Save JSON</button></div>
      <ResponsePlot r={r}/>
      <Measures items={[
        ["Ripple",r.ripple_db.toFixed(2)+" dB"],["Midband gain",signed(r.midband_gain_db,1)+" dB"],
        ["Carrier offset",signed(r.carrier_hz)+" Hz"],["Clock error",signed(r.clock_ppm,1)+" ppm"],
      ]}/>
    </div>
    {!!r.guidance.length && <aside className="hb-setup"><b>Check the audio path</b>
      {r.guidance.map(note=><p key={note}>{note}</p>)}</aside>}
    <div className="hb-section">
      <div className="hb-between"><b>Recording levels</b><span>{r.input_rate_hz/1000} kHz</span></div>
      <Measures items={[
        ["Peak",r.peak_dbfs.toFixed(1)+" dBFS"],["RMS",r.rms_dbfs.toFixed(1)+" dBFS"],
        ["Full-scale hits",fmt(r.clipped_samples)],["Tracked tones",r.tracked_tones+" / 28"],
      ]}/>
      <p>First chirp at {r.first_marker_s.toFixed(3)} s · Tones over residual {ratio>=90?"≥90":ratio.toFixed(1)} dB.</p>
      <p>The residual includes noise, distortion and changes during the measurement. This audio check cannot establish RF SNR or payload rate.</p>
    </div>
    <details className="hb-details">
      <summary>All 28 tone measurements</summary>
      <div className="hb-table" role="region" aria-label="Tone measurements" tabIndex={0}>
        <table><thead><tr><th>Frequency</th><th>Relative level</th></tr></thead>
          <tbody>{r.response.map(p=><tr key={p.hz}><td>{fmt(p.hz)} Hz</td><td>{signed(p.relative_db)} dB</td></tr>)}</tbody>
        </table>
      </div>
    </details>
  </div>;
}

function Sequence({reference}:{reference?:Recording}) {
  return <div className="hb-readout">
    <div className="hb-hero">
      <small className="hb-kicker">{reference?"Reference ready":"Audio calibration"}</small>
      <h3>28 <span>tones · 300–3,000 Hz</span></h3>
      {reference && <Trace clip={reference}/>}
      <p>Two short frequency sweeps mark a four-second interval of equal-amplitude tones spaced 100 Hz apart.</p>
    </div>
    <div className="hb-section">
      <b>Check the path before a data burst</b>
      <ol>
        <li>Create the six-second reference and check it directly to see the clean response.</li>
        <li>Save the WAV. Record the audio path separately, keeping both sweeps and the entire tone interval.</li>
        <li>Load the recording to inspect relative levels, clipping, common frequency offset and clock error. Repeat on a stable path if fading may affect the result.</li>
      </ol>
      <p>Calibrate measures the file only. Radio settings stay unchanged.</p>
    </div>
  </div>;
}

type Result={report:Measurement;clean:boolean};
export function Calibration({active,run,enabled}:{active:boolean;run:Runner;enabled:boolean}) {
  const [reference,setReference]=useState<Recording>();
  const [file,setFile]=useState<Recording>();
  const [measurement,setMeasurement]=useState<Result>();
  const input=useRef<HTMLInputElement>(null);
  const result=useRef<HTMLDivElement>(null);
  const measureButton=useRef<HTMLButtonElement>(null);
  useEffect(()=>{if (measurement) result.current?.scrollIntoView({block:"start"});},[measurement]);
  useEffect(()=>{if (file) measureButton.current?.scrollIntoView({block:"nearest"});},[file]);
  if (!active) return null;
  function create() {
    run(async(signal,update)=>{
      update("Creating calibration reference");
      const r=await benchRequest("calibration-reference",{},signal);
      if (signal.aborted) return;
      const bytes=decodeAudio(r.wav_b64);
      setReference({name:"fireball-calibration.wav",bytes,view:inspectWav(bytes)});
      setMeasurement(undefined);
    });
  }
  function addFile(incoming?:File) {
    if (!incoming) return;
    run(async(signal,update)=>{
      update("Checking recording");
      const [loaded]=await readRecordings([incoming],[]);
      if (signal.aborted) return;
      if (loaded.view.seconds<4.95) throw Error("Record both calibration sweeps and the full tone interval.");
      setMeasurement(undefined);
      setFile(loaded);
    });
  }
  function measure(clip:Recording) {
    run(async(signal,update)=>{
      update("Measuring the audio passband");
      const report=await benchRequest("calibration-capture",{wav_b64:base64(clip.bytes)},signal);
      if (!signal.aborted) setMeasurement({report,clean:clip===reference});
    });
  }
  return <div className="hb-grid">
    <div className="hb-controls">
      <h3>Calibration WAV</h3>
      {reference ? <>
        <button onClick={()=>saveAudio(reference.name,reference.bytes)}><Download size={15}/>Save calibration WAV</button>
        <button onClick={()=>measure(reference)}><ScanLine size={15}/>Check clean reference</button>
      </> : <button className="hb-primary" disabled={!enabled} onClick={create}>
        <FileAudio2 size={15}/>Create calibration WAV</button>}
      <p>6 seconds · 48 kHz mono · 16-bit PCM</p>
      <h3>Receive recording</h3>
      <input type="file" hidden accept=".wav,audio/wav,audio/x-wav" ref={input}
        onChange={e=>{addFile(e.target.files?.[0]);e.target.value="";}}/>
      <button className="hb-drop" disabled={!enabled} onClick={()=>input.current?.click()}
        onDragOver={e=>e.preventDefault()} onDrop={e=>{e.preventDefault();addFile(e.dataTransfer.files[0]);}}>
        <Upload size={21}/>{file?"Replace recording":"Choose recording"}<small>or drop a file here</small>
      </button>
      {file && <Trace clip={file}/>}
      <button className="hb-primary" ref={measureButton} disabled={!enabled || !file} onClick={()=>file && measure(file)}>
        <ScanLine size={15}/>Measure response</button>
      <p>{wavFormat}</p>
    </div>
    <div className="hb-results" ref={result}>
      {measurement ? <Results key={measurement.clean?"reference":"recording"} r={measurement.report} clean={measurement.clean}/> :
        <Sequence reference={reference}/>}
    </div>
  </div>;
}
