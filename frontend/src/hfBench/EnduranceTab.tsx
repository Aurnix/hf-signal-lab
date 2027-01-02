import { useEffect, useRef, useState } from "react";
import { CheckCircle2, Download, Play, RotateCcw, Timer } from "lucide-react";
import { benchRequest, watchTurns } from "./api";
import { saveReport } from "./audio";
import type { Runner } from "./Bench";
import { fmt, ImpulseRepair, Measures, NumberField, Waveform } from "./Controls";
import {
  burst, enduranceDefault, enduranceResult, maxMinutes, missingRanges, pacedPlan, passes, reportMatches,
  sizeName, sizes, timeBudget, validEndurance, type EndurancePlan, type EnduranceReport, type JobSize,
  type TurnProgress,
} from "./endurance";
import { kbps, maxSeed, modes, paths, type Channel } from "./model";

const seconds=(value:number)=>value.toFixed(2)+" s";
const burstTime=(value:number)=>value.toFixed(3).replace(/0$/,"")+" s";
const rate=(value:number)=>kbps(value)+" kbps";

interface Running {start:number;id?:string}

function Waiting({job:{start,id},plan:p}:{job:Running;plan:EndurancePlan}) {
  const [now,tick]=useState(()=>performance.now());
  const [turn,showTurn]=useState<TurnProgress|null>(null);
  useEffect(()=>id ? watchTurns(p,id,showTurn) : undefined,[id,p]);
  useEffect(()=>{
    const timer=window.setInterval(()=>tick(performance.now()),500);
    return ()=>window.clearInterval(timer);
  },[]);
  const elapsed=Math.floor(Math.max(0,now-start)/1000);
  return <div className="hb-hero">
    <div className="hb-between">
      <small className="hb-kicker">{p.realtime?"Paced":"Accelerated"} · Simulating {sizeName(p.kib)}</small>
      <span>{maxMinutes(p)} min limit</span>
    </div>
    <h3 role="timer" aria-label="Job elapsed time">{Math.floor(elapsed/60)}:{String(elapsed%60).padStart(2,"0")} <span>elapsed</span></h3>
    {turn ? <>
      <div className="hb-between">
        <b>{fmt(turn.confirmed_bytes)} / {fmt(turn.payload_bytes)} bytes confirmed</b>
        <span>{fmt(turn.payload_bytes-turn.confirmed_bytes)} still missing</span>
      </div>
      <progress aria-label="Provisional confirmed bytes" value={turn.confirmed_bytes} max={turn.payload_bytes}/>
      <Measures items={[
        ["Scheduled rate",rate(turn.goodput_bps)],["Pass",fmt(turn.pass_number)],
        ["Receipt turns",fmt(turn.turns)],["Retry frames",fmt(turn.retry_frames)],
      ]}/>
      <p>{seconds(turn.seconds)} scheduled · {fmt(turn.confirmed_frames)} / {fmt(turn.frames)} unique pieces. Counts include only finished turns.</p>
      <p>Provisional until the final file check.{p.realtime && " The paced result will use wall time."}</p>
    </> : <>
      <progress aria-label="Waiting for a turn report"/>
      <p>{id?"Waiting for a turn report.":"Live counters unavailable."} Data bursts last up to {burstTime(burst(p).seconds)} before the reply. The final result requires a file check.</p>
    </>}
  </div>;
}

function Preview({plan:p,job}:{plan:EndurancePlan;job?:Running}) {
  return <div className="hb-readout">
    {job ? <Waiting key={job.start} job={job} plan={p}/> : <div className="hb-hero">
      <small className="hb-kicker">One uncompressed test file</small>
      <h3>{sizeName(p.kib)} <span>· {fmt(p.kib*1024)} bytes</span></h3>
      <p>At 10 kbps the whole transfer has {seconds(timeBudget(p.kib))} of {p.realtime?"wall time":"scheduled airtime"},
        including replies, switching, repairs and timeouts.</p>
    </div>}
    <div className="hb-section">
      <div className="hb-between"><b className="hb-inline"><Timer size={16}/>{p.realtime?"Paced wall clock":"Accelerated simulation"}</b>
        <span>{maxMinutes(p)} min limit</span></div>
      <p>{p.realtime?
        "The receiver gets 20 ms audio blocks on the host clock. The measured rate includes processing and waits. A reply that arrives after the receive window expires cannot confirm data.":
        "Fireball processes 20 ms audio blocks as fast as the host allows. The headline rate uses scheduled airtime. Select Paced to measure actual elapsed time on this computer."}</p>
      <p>The receiver combines unique pieces across turns. A pass requires every byte, a matching whole-file digest and at least 10,000 bit/s on the selected clock.</p>
    </div>
    <div className="hb-section">
      <b>{paths[p.channel][0]} · +{p.snr_db} dB</b>
      <p>{paths[p.channel][1]}</p>
      <p>Up to {p.window} frames per turn. Each repair pass resends only unconfirmed pieces, with at least {p.min_retry_s} seconds between copies of the same piece.</p>
    </div>
  </div>;
}

function Passes({r}:{r:EnduranceReport}) {
  const groups=passes(r);
  return <div className="hb-section">
    <div className="hb-between"><b>Data and repairs</b><span>{fmt(r.retry_frames)} retry frames</span></div>
    {groups.map(g=><div className="hb-pass" key={g.number}>
      <div className="hb-between"><strong>{g.number===1?"First pass":"Repair "+(g.number-1)}</strong>
        <span>{fmt(g.confirmed)} / {fmt(g.sent)} pieces confirmed</span></div>
      <div className="hb-timing" aria-hidden><i style={{width:100*g.confirmed/g.sent+"%",background:"var(--accent)"}}/></div>
      <p>{g.turns} {g.turns===1?"turn":"turns"} · {seconds(g.seconds)} scheduled{g.wait>0 && " including "+seconds(g.wait)+" repair wait"}</p>
    </div>)}
    <p>{fmt(r.confirmed_frames)} of {fmt(r.frames)} unique pieces confirmed. Each holds up to {fmt(r.frame_bytes)} user bytes. The rate excludes headers, padding and duplicates from its byte count.</p>
  </div>;
}

function Result({r,changed}:{r:EnduranceReport;changed:boolean}) {
  const {verified,hit,seconds:duration,bps,missing}=enduranceResult(r);
  const late=r.late_replies>0 || r.expired_replies>0 || r.timeout_risks>0;
  return <div className="hb-readout">
    <div className="hb-between"><span>{changed?"Previous test · Settings differ":"Endurance · "+sizeName(r.payload_bytes/1024)}</span>
      <button className="hb-link" onClick={()=>saveReport("endurance-"+r.tag,r)}><Download size={14}/>Save JSON</button>
    </div>
    <div className="hb-hero" data-outcome={hit?"pass":verified?"below":"loss"}>
      <div className="hb-between">
        <small className="hb-kicker">{r.realtime?"Paced · Wall-clock rate":"Accelerated · Scheduled rate"}</small>
        <strong className="hb-inline">{hit && <CheckCircle2 size={14}/>}{hit?"10 kbps met":verified?"Below 10 kbps":"Incomplete"}</strong>
      </div>
      <h3>{bps===null?"—":kbps(bps)} <span>kbps</span></h3>
      <p>{modes[r.mode]} · {paths[r.channel][0]} · +{r.snr_db} dB · Seed {r.seed}</p>
      <b>{fmt(r.confirmed_bytes)} / {fmt(r.payload_bytes)} unique user bytes confirmed</b>
      <p>{verified ? "File verified byte for byte · BLAKE2s-128 matched" :
        "Partial rate only. The receiver could not verify the complete file."}</p>
      <Measures items={[
        [r.realtime?"Wall time":"Airtime",seconds(duration)],["Missing",fmt(missing)+" B"],
        ["Late replies",fmt(r.late_replies)],["Expired",r.realtime?fmt(r.expired_replies):"Unpaced"],
      ]}/>
    </div>
    {late && <aside className="hb-setup"><b>{r.realtime?"Check reply timing":"Scheduled rate may overstate delivery"}</b>
      <p>{fmt(r.late_replies)} late · {fmt(r.timeout_risks)} at risk of timeout · {seconds(r.response_overrun_s)} excess reply processing.
        {r.realtime?" Expired replies received no credit.":" The accelerated model does not expire replies based on this computer’s clock."}</p></aside>}
    <div className="hb-section">
      <b>Transfer clocks</b>
      <Measures items={[
        ["Scheduled",rate(r.goodput_bps)],["Adjusted",rate(r.adjusted_bps)],
        ["Fully serial",rate(r.serial_bps)],["Paced wall",r.wall_bps===null?"—":rate(r.wall_bps)],
      ]}/>
      <p>Adjusted adds excess reply time to the schedule. Fully serial adds all {seconds(r.cpu_s)} of processing, including channel simulation.</p>
      <p>{r.realtime?"Wall time includes host work and pacing.":"The accelerated job ran for "+seconds(r.wall_s)+" on this host. Its runtime is excluded from scheduled airtime."}</p>
    </div>
    <Passes r={r}/>
    <details className="hb-details" open={!verified}>
      <summary>{verified?"Verified file digests":"Missing pieces · "+r.missing.length}</summary>
      <p>Source · <code>{r.tag}</code></p>
      <p>Receiver · <code>{r.received_tag??"Unavailable"}</code></p>
      {!!r.missing.length && <p>Missing positions, starting at one · {missingRanges(r.missing)}</p>}
    </details>
    <details className="hb-details">
      <summary>Scheduled airtime · {seconds(r.seconds)}</summary>
      <Measures items={[
        ["Data",seconds(r.data_s)],["Replies",seconds(r.ack_s)],["Switching",seconds(r.turn_s)],
        ["Timeouts",seconds(r.timeout_s)],["Repair waits",seconds(r.repair_wait_s)],
      ]}/>
      <p>{r.window} frames per turn · {r.turnaround_ms} ms turnaround · {r.retries} repair passes allowed · {r.min_retry_s} s minimum spacing · {r.impulses_per_s} impulses/s</p>
      {r.impulse_repair && <p>Frames recovered by impulse repair · {r.impulse_repaired_frames}</p>}
    </details>
    <details className="hb-details">
      <summary>Replies and audio diagnostics</summary>
      <p>{r.ack_ok} of {r.ack_attempts} replies credited. Worst response {r.worst_reply_ms.toFixed(1)} ms
        of {r.reply_budget_ms} ms budget. Maximum timing error {r.max_sync_error_ms.toFixed(2)} ms.</p>
      <p>Maximum 99% audio width {fmt(r.max_occupied_99_hz)} Hz · Maximum full-scale samples {r.max_clip_pct.toFixed(4)}%.</p>
      <p>These measurements describe simulated audio. They cannot establish on-air performance.</p>
    </details>
  </div>;
}

function Bursts({plan:p,change}:{plan:EndurancePlan;change:(window:number)=>void}) {
  const selected=Number.isInteger(p.window) && p.window>=1 && p.window<=24 ? burst(p) : null;
  return <div className="hb-bursts">
    <div className="hb-between"><b>Data burst</b><span>50 ms guard per edge</span></div>
    <div className="hb-switch" role="group" aria-label="Compare frames per turn">
      {[12,24].map(n=>{
        const {sent,seconds:duration}=burst(p,n);
        return <button key={n} aria-pressed={p.window===n} onClick={()=>change(n)}>
          <span>{n===sent ? n+" frames" : n+" max · "+sent+" fit"}</span>
          <strong>{burstTime(duration)}</strong>
        </button>;
      })}
    </div>
    {selected && <p>{selected.sent} of {fmt(selected.frames)} pieces in the first {burstTime(selected.seconds)} burst.
      {" "}{selected.turns===1?"One turn":selected.turns+" turns"} before repairs.</p>}
  </div>;
}

interface Props {visible:boolean;run:Runner;enabled:boolean}

export function Endurance({visible,run,enabled}:Props) {
  const [p,configure]=useState<EndurancePlan>(enduranceDefault);
  const [report,save]=useState<EnduranceReport>();
  const [running,setRunning]=useState<Running>();
  const [stopped,setStopped]=useState(false);
  const results=useRef<HTMLDivElement>(null);
  const valid=validEndurance(p);
  const set=(delta:Partial<EndurancePlan>)=>configure({...p,...delta});
  useEffect(()=>{
    if (visible && (running!==undefined || report)) results.current?.scrollIntoView({block:"start"});
  },[report,running]);
  if (!visible) return null;
  function start() {
    if (!valid) return;
    run(async(signal,update)=>{
      const id=globalThis.crypto?.randomUUID?.();
      setStopped(false);
      save(undefined);
      setRunning({start:performance.now(),id});
      const stop=()=>{setRunning(undefined);setStopped(true);};
      signal.addEventListener("abort",stop,{once:true});
      update((p.realtime?"Paced":"Accelerated")+" · "+sizeName(p.kib)+" · "+modes[p.mode]);
      try {
        const result=await benchRequest("endurance",{...p,progress_id:id},signal);
        if (!signal.aborted) save(result);
      } finally {
        signal.removeEventListener("abort",stop);
        if (!signal.aborted) setRunning(undefined);
      }
    });
  }
  return <div className="hb-grid">
    <div className="hb-controls">
      <div className="hb-between"><h3>Endurance</h3>
        <button className="hb-link" onClick={()=>configure(enduranceDefault)}><RotateCcw size={13}/>Reset</button>
      </div>
      <div className="hb-launch">
        <button className="hb-primary" onClick={start} disabled={!enabled || !valid}>
          <Play size={15}/>Run endurance test</button>
      </div>
      {p.realtime && p.kib===1024 ?
        <p className="hb-warning" role="status">Allow about 14 minutes or longer for 1 MiB in real time. Stop anytime · 40 min limit.</p> :
        <p>{p.realtime?"Paced in real time. ":"Accelerated runs can take minutes. "}Stop anytime · {maxMinutes(p)} min limit.</p>}
      <div className="hb-switch" role="group" aria-label="Endurance clock">
        <button aria-pressed={!p.realtime} onClick={()=>set({realtime:false})}>Accelerated</button>
        <button aria-pressed={p.realtime} onClick={()=>configure(pacedPlan(p))}>Paced</button>
      </div>
      <label>Synthetic file<select value={p.kib} onChange={e=>set({kib:Number(e.target.value) as JobSize})}>
        {sizes.map(n=><option key={n} value={n}>{sizeName(n)}{n===1024 && p.realtime && " · ~14 min or longer"}</option>)}
      </select></label>
      <Waveform value={p.mode} change={mode=>set({mode,impulse_repair:undefined})}/>
      <label>Channel<select value={p.channel} onChange={e=>set({channel:e.target.value as Channel})}>
        {Object.entries(paths).map(([id,[name]])=><option value={id} key={id}>{name}</option>)}
      </select></label>
      <div className="hb-fields">
        <NumberField label="Frames per turn" min={1} max={24} n={p.window} change={window=>set({window})}/>
        <NumberField label="Turnaround (ms)" min={0} max={3000} n={p.turnaround_ms} change={turnaround_ms=>set({turnaround_ms})}/>
      </div>
      <Bursts plan={p} change={window=>set({window})}/>
      <div className="hb-fields">
        <NumberField label="SNR (dB)" min={0} max={45} n={p.snr_db} change={snr_db=>set({snr_db})}/>
        <NumberField label="Repair passes" min={0} max={3} n={p.retries} change={retries=>set({retries})}/>
        <NumberField label="Min retry gap (s)" min={0} max={30} n={p.min_retry_s} change={min_retry_s=>set({min_retry_s})}/>
        <NumberField label="Impulses / s" min={0} max={50} n={p.impulses_per_s} change={impulses_per_s=>set({impulses_per_s})}/>
      </div>
      <NumberField label="Seed" min={0} max={maxSeed} n={p.seed} change={seed=>set({seed})}/>
      {p.mode==="ofdm256" && <ImpulseRepair value={p.impulse_repair} change={impulse_repair=>set({impulse_repair})}/>}
    </div>
    <div className="hb-results" ref={results}>
      {stopped && <p role="status">Stopped. No partial report was saved.</p>}
      {report && running===undefined ? <Result r={report} changed={!reportMatches(p,report)}/> :
        valid ? <Preview plan={p} job={running}/> : <p>Check the highlighted settings.</p>}
    </div>
  </div>;
}
