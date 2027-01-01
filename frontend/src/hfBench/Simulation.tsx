import { useEffect, useRef, useState } from "react";
import { ArrowRightLeft, CheckCircle2, Download, Play, RotateCcw } from "lucide-react";
import { benchRequest } from "./api";
import { saveReport } from "./audio";
import { fmt, ImpulseRepair, Measures, NumberField, Waveform } from "./Controls";
import {
  adjustedBps, comparison, defaultPlan, getPlan, kbps, latest, maxSeed, modes, pairFor, passed,
  paths, rankWaveforms, repairPair, runList, samePlan, type Channel, type Plan, type TestPlan, type Trial,
} from "./model";
import { Timings } from "./Timings";
import type { Runner } from "./Bench";

interface Props {
  plan:Plan;
  setPlan:(options:Plan)=>void;
  enabled:boolean;
  visible:boolean;
  run:Runner;
}

function Blueprint({plan:p, test}:{plan:Plan; test:TestPlan}) {
  const windows=Math.ceil(p.frames/p.window);
  return <div className="hb-readout">
    <div className="hb-hero">
      <small className="hb-kicker">Confirmed payload target</small>
      <h3>10.00 <span>kbps</span></h3>
      <p>All frames verified and acknowledged. Scheduled airtime includes replies, radio switching, retries and timeouts.</p>
    </div>
    <div className="hb-section">
      <div className="hb-between"><b>First pass</b><span>{p.frames} frames · {windows} {windows===1?"turn":"turns"}</span></div>
      <div className="hb-plan" aria-hidden>{Array.from({length:p.frames},(_,i)=>
        <i key={i} data-turn={(i+1)%p.window===0 || i===p.frames-1}/>)}</div>
      <p>One colored block per data frame. A gap marks a window boundary. The receiver can acknowledge up to {p.window} frames per turn.</p>
      <Measures items={[
        ["Switching time",(windows*p.turnaround_ms/1000).toFixed(2)+" s"],
        ["Max attempts per frame",String(p.retries+1)],
        ["SNR reference","2,500 Hz"],
        ["Audio channel","300–3,000 Hz"],
      ]}/>
    </div>
    <div className="hb-section">
      <b>{test==="pair"?"Two paths, same payload":paths[p.channel][0]}</b>
      {(test==="pair"?["stable","skywave"] as const:[p.channel]).map(id=>
        <p key={id}>{test==="pair" && <strong>{paths[id][0]} · </strong>}{paths[id][1]}</p>)}
      <p>Payload and path are seeded. {test==="repeat"?"Three seeds will run consecutively.":"Change the seed to test another realization."}</p>
    </div>
  </div>;
}

function WaveformResults({batch,selected,useRow}:{batch:Trial[];selected:Trial;useRow:(r:Trial)=>void}) {
  const {rows,all,fastest}=rankWaveforms(batch);
  const anyLate=rows.some(r=>r.response_overrun_s>0);
  const save=()=>saveReport("waveforms",rows.map(r=>({...r,scheduled_bps:r.goodput_bps,adjusted_bps:adjustedBps(r)})));
  return <div className="hb-section hb-waveforms">
    <div className="hb-between">
      <h3>Waveforms · {rows.length} / 4</h3>
      <button className="hb-link" onClick={save}><Download size={14}/>Save comparison</button>
    </div>
    <p>{paths[selected.channel][0]} · +{selected.snr_db} dB · Seed {selected.seed} · {selected.frames} frames</p>
    <p>Complete transfers first, then scheduled rate. Payloads and durations vary by waveform.</p>
    {rows.map(r=><button key={r.mode} aria-pressed={r===selected} onClick={()=>useRow(r)}
      title={"Use "+modes[r.mode]+" for one transfer"}>
      <span>
        <b>{modes[r.mode]}</b>
        <small>{fmt(r.payload_bytes)} B · {r.seconds.toFixed(2)} s · <span className={r.complete?"hb-complete":"hb-warning"}>
          {r.confirmed_frames}/{r.frames} confirmed</span></small>
      </span>
      <span><b>{kbps(r.goodput_bps)} kbps</b>
        {r.response_overrun_s>0 && <small className="hb-warning">{fmt(Math.floor(adjustedBps(r)))} bit/s adjusted</small>}
      </span>
    </button>)}
    <p>{fastest ? <><b>Fastest complete · {modes[fastest.mode]}</b> · {kbps(fastest.goodput_bps)} kbps on this schedule.</> :
      all ? "No complete transfers. No recommendation." : "All four results are needed for a comparison."} Select a row to use its waveform for one transfer.</p>
    {anyLate && <p>Adjusted rates add this computer’s excess reply time to scheduled airtime.</p>}
  </div>;
}

function Results({trial:t,history,view}:{trial:Trial;history:Trial[];view:(r:Trial)=>void}) {
  const pair=pairFor(t,history);
  const other=repairPair(t,history);
  const compare=comparison(t,history);
  return <div className="hb-readout">
    <div className="hb-hero" data-outcome={passed(t)?"pass":!t.complete?"loss":"below"}>
      <div className="hb-between">
        <small className="hb-kicker">Simulated · Scheduled rate</small>
        <strong className="hb-inline">{passed(t) && <CheckCircle2 size={14}/>}
          {passed(t)?"10 kbps met":t.complete?"Below 10 kbps":"Incomplete"}</strong>
      </div>
      <h3>{kbps(t.goodput_bps)} <span>kbps</span></h3>
      {t.response_overrun_s>0 && <p className="hb-warning">Adjusted for late replies · {fmt(Math.floor(adjustedBps(t)))} bit/s</p>}
      <p>{modes[t.mode]} · {paths[t.channel][0]} · +{t.snr_db} dB · Seed {t.seed}</p>
      {t.impulse_repair && <p>Frames recovered by impulse repair after a failed CRC · {t.impulse_repaired_frames}</p>}
      <Measures items={[
        ["Confirmed",t.confirmed_frames+" / "+t.frames],
        ["Recovered",fmt(t.recovered_bytes)+" B"],
        ["Scheduled time",t.seconds.toFixed(2)+" s"],
        ["Retry attempts",fmt(t.retry_frames)],
      ]}/>
    </div>
    {other && <div className="hb-section hb-repair-pair">
      <div className="hb-between"><b>Impulse repair · Same initial burst</b><code>{t.tag}</code></div>
      {[t,other].sort((a,b)=>a.impulse_repair?1:-1).map(r=>
        <button key={String(!!r.impulse_repair)} aria-pressed={r===t} onClick={()=>view(r)}>
          <span>{r.impulse_repair?"Repair on":"Repair off"} · {r.confirmed_frames}/{r.frames} confirmed</span>
          <b>{kbps(r.goodput_bps)} kbps</b>
          <small>{r.retry_frames} {r.retry_frames===1?"retry":"retries"} · {r.cpu_s.toFixed(2)} s processing · {kbps(adjustedBps(r))} kbps adjusted</small>
        </button>)}
      <p>Scheduled rates include retransmissions. The two paths diverge in time when different frames need retries.</p>
    </div>}
    {pair && <div className="hb-section hb-pair">
      <div className="hb-between"><b className="hb-inline"><ArrowRightLeft size={14}/>Same payload · Scheduled rates</b><code>{t.tag}</code></div>
      {[t,pair].sort((a,b)=>a.channel==="stable"?-1:1).map(r=><button key={r.channel} aria-pressed={r===t}
        onClick={()=>view(r)}><span>{paths[r.channel][0]}</span><b>{kbps(r.goodput_bps)} kbps</b>
        <span>{r.confirmed_frames}/{r.frames}</span></button>)}
    </div>}
    {compare.count>1 && <div className="hb-section">
      <div className="hb-between"><b>Across {compare.count} seeds</b><b>{kbps(compare.bps!)} kbps pooled</b></div>
      <p>{compare.hits} of {compare.count} transfers completed at 10 kbps or more. This pools all confirmed bits over scheduled airtime for matching settings, using the latest run for each seed in history.</p>
      <p>Counting only complete transfers over the same total time gives {kbps(compare.completedBps!)} kbps.</p>
    </div>}
    <Timings trial={t}/>
  </div>;
}

export function Simulation({plan:p,setPlan,enabled,visible,run}:Props) {
  const [test,setTest]=useState<TestPlan>("single");
  const [history,remember]=useState<Trial[]>([]);
  const [batch,setBatch]=useState<Trial[]>([]);
  const [trial,select]=useState<Trial>();
  const result=useRef<HTMLDivElement>(null);
  const plans=runList(p,test);
  const set=(delta:Partial<Plan>)=>setPlan({...p,...delta});
  const edited=trial && !plans.some(options=>samePlan(options,trial) && options.seed===trial.seed);
  const view=(r:Trial)=>{
    select(r);
    setPlan(getPlan(r));
  };
  useEffect(()=>{
    if (visible && trial) result.current?.scrollIntoView({block:"start"});
  },[trial]);
  function start() {
    if (!plans.length) return;
    run(async (signal,update)=>{
      const current:Trial[]=[];
      if (test==="waveforms") setBatch([]);
      for (const [index,options] of plans.entries()) {
        update("Simulating "+(index+1)+"/"+plans.length+" · "+modes[options.mode]+" · "+paths[options.channel][0]+" · Seed "+options.seed);
        const r = await benchRequest("trial",options,signal);
        if (signal.aborted) return;
        remember(prev=>[r,...prev].slice(0,latest));
        if (test==="waveforms") {
          current.push(r);
          setBatch([...current]);
          const {fastest,all}=rankWaveforms(current);
          select(all ? fastest ?? current.find(row=>row.mode===p.mode) ?? r : r);
        } else select(r);
      }
    });
  }
  return <div className="hb-grid">
    <div className="hb-controls">
      <div className="hb-between">
        <h3>Test plan</h3>
        <button className="hb-link" onClick={()=>{setPlan(defaultPlan);setTest("single");}}><RotateCcw size={13}/>Reset</button>
      </div>
      <div className="hb-launch">
        <button className="hb-primary" disabled={!enabled || !plans.length} onClick={start}>
          <Play size={15}/>{test==="pair"?"Compare two paths":test==="repeat"?"Run three seeds":
            test==="waveforms"?"Compare waveforms":test==="repair"?"Compare impulse repair":"Run simulation"}
        </button>
      </div>
      <label>Run<select value={test} onChange={e=>{
        const next=e.target.value as TestPlan;
        setTest(next);
        if (next==="pair") set({channel:"stable"});
        if (next==="repair") set({mode:"ofdm256",impulse_repair:undefined});
        if (next==="waveforms") set({impulse_repair:undefined});
      }}>
        <option value="single">One transfer</option>
        <option value="pair">Stable vs. skywave</option>
        <option value="repeat">Three consecutive seeds</option>
        <option value="waveforms">Compare waveforms</option>
        <option value="repair">Compare impulse repair</option>
      </select></label>
      {test==="waveforms" ? <p>Test all four waveforms with the same seed and link settings. Impulse repair is off. Payload sizes and durations differ.</p> :
        test==="repair" ? <p>Run OFDM 256-QAM twice with impulse repair off and on. Try Skywave + radio at +32 dB with two impulses per second.</p> :
        <Waveform value={p.mode} change={mode=>set({mode,impulse_repair:undefined})}/>}
      {test==="pair" ? <p>Compare a dominant path with two fading paths using the same payload and radio model.</p> :
        <label>Channel<select value={p.channel} onChange={e=>set({channel:e.target.value as Channel})}>
          {Object.entries(paths).map(([id,[name]])=><option value={id} key={id}>{name}</option>)}
        </select></label>}
      <div className="hb-fields">
        <NumberField label="SNR (dB)" n={p.snr_db} min={0} max={45} change={snr_db=>set({snr_db})}/>
        <NumberField label="Frames" n={p.frames} min={1} max={32} change={frames=>set({frames})}/>
        <NumberField label="Frames per turn" n={p.window} min={1} max={12} change={window=>set({window})}/>
        <NumberField label="Turnaround (ms)" n={p.turnaround_ms} min={0} max={3000} change={turnaround_ms=>set({turnaround_ms})}/>
        <NumberField label="Retries per frame" n={p.retries} min={0} max={3} change={retries=>set({retries})}/>
        <NumberField label="Impulses / s" n={p.impulses_per_s} min={0} max={50} change={impulses_per_s=>set({impulses_per_s})}/>
      </div>
      <NumberField label={test==="repeat"?"First seed":"Seed"} n={p.seed} min={0}
        max={maxSeed-(test==="repeat"?2:0)} change={seed=>set({seed})}/>
      {p.mode==="ofdm256" && test!=="repair" && test!=="waveforms" &&
        <ImpulseRepair value={p.impulse_repair} change={impulse_repair=>set({impulse_repair})}/>}
      <p>Measured against synthetic binary data. These trials leave station settings and mail unchanged.</p>
      {trial && <details className="hb-details"><summary>Channel model</summary>
        <p>{test!=="pair"?paths[p.channel][1]:paths.skywave[1]}</p><p>SNR is referenced to 2,500 Hz.</p></details>}
    </div>
    <div className="hb-results" ref={result}>
      {trial && batch.includes(trial) && <WaveformResults batch={batch} selected={trial}
        useRow={r=>{setTest("single");view(r);}}/>}
      {trial && <div className="hb-between">
        <span>{edited?"Selected result · Settings differ":"Selected result"}</span>
        <button className="hb-link" onClick={()=>saveReport("trial-"+trial.tag,trial)}><Download size={14}/>Save JSON</button>
      </div>}
      {trial ? <Results {...{trial,history,view}}/> : plans.length ? <Blueprint plan={p} test={test}/> :
        <div className="hb-section">Check the highlighted settings to preview a run.</div>}
      {history.length>0 && <div className="hb-section">
        <div className="hb-between"><h3>Run history</h3>
          <button className="hb-link" onClick={()=>saveReport("session",history)}><Download size={14}/>Save all</button>
        </div>
        <p>Scheduled rates · Select a row to restore its settings. This window keeps the latest {latest} runs until reload.</p>
        <div className="hb-history">
          {history.map((r,i)=><button key={i} aria-pressed={trial===r} onClick={()=>{setTest("single");view(r);}}>
            <span>{paths[r.channel][0]}<small>{modes[r.mode]} · +{r.snr_db} dB · Seed {r.seed}{r.impulse_repair?" · Repair on":""}</small></span>
            <span>{r.confirmed_frames}/{r.frames}</span>
            <b>{kbps(r.goodput_bps)} kbps</b>
          </button>)}
        </div>
      </div>}
    </div>
  </div>;
}
