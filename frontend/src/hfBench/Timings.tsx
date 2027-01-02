import { useState } from "react";
import { Plot } from "./Plot";
import { adjustedBps, diagnosis, kbps, trialPoints, targetBps, type Trial } from "./model";
import { fmt, Measures, Observations, Signal } from "./Controls";

const seconds=(value:number)=>value.toFixed(3)+" s";

function Trend({trial:t}:{trial:Trial}) {
  const points=trialPoints(t);
  const [chosen,setChosen]=useState(points.length-1);
  const selected=points[chosen] ?? points[points.length-1];
  const ceiling=Math.max(12500,...points.map(row=>row.bps*1.1));
  const x=(s:number)=>s/t.seconds*500;
  const y=(bps:number)=>100-(bps/ceiling)*100;
  // No new bits are confirmed between replies. Divide the last confirmed
  // bit count by the advancing clock until the next receipt arrives.
  const line=points.map((point,index)=>{
    const last=points[index-1];
    let segment="";
    if (!last) segment="H"+x(point.elapsed);
    else for (let i=1;i<=8;i++) {
      const time=last.elapsed+(point.elapsed-last.elapsed)*i/8;
      segment+="L"+x(time)+" "+y(last.bps*last.elapsed/time);
    }
    return segment+"V"+y(point.bps);
  }).join("");
  return <div className="hb-section">
    <div className="hb-between"><b>Cumulative rate on scheduled airtime</b><span>kbps</span></div>
    <Plot label="Inspect turn" current={selected.n-1} select={setChosen}
      value={"Turn "+selected.n+" · "+kbps(selected.bps)+" kbps at "+seconds(selected.elapsed)}
      points={points.map(row=>({x:x(row.elapsed)/5,y:y(row.bps)}))}>
      <svg viewBox="0 0 500 100" preserveAspectRatio="none" aria-hidden>
        <path d={"M0 "+y(targetBps)+"H500"} stroke="var(--text-soft)" strokeDasharray="3 5" fill="none"/>
        <path d={"M0 100"+line+"V100Z"} fill="var(--hb-tint)"/>
        <path d={"M0 100"+line} fill="none" stroke="var(--accent)" strokeWidth="2" vectorEffect="non-scaling-stroke"/>
        <path d={"M"+x(selected.elapsed)+" 0V100"} fill="none" stroke="var(--text-soft)"/>
      </svg>
      <span style={{top:y(targetBps)+"%"}}>10</span><span style={{top:"100%"}}>0</span>
    </Plot>
    <div className="hb-between hb-axis"><span>0 s</span><span>{seconds(t.seconds)}</span></div>
    <p>Choose a point to inspect a turn. Each reply adds confirmed bits. Between replies only the clock advances.</p>
    <label className="hb-window">Turn {selected.n} of {points.length}
      <select value={selected.n-1} onChange={e=>setChosen(+e.target.value)}>
        {points.map(r=><option key={r.n} value={r.n-1}>#{r.n} · {seconds(r.elapsed)} · {kbps(r.bps)} kbps</option>)}
      </select>
    </label>
    <p>Sent {selected.attempts} · Recovered {selected.received} new · Confirmed {selected.confirmed} new · {selected.ack?"Reply decoded":selected.reply_s?"Reply lost":"No reply"}</p>
    {!!selected.reply_s && <p>Reply prepared in {(selected.reply_compute_s*1000).toFixed(1)} ms · Turn budget {t.reply_budget_ms} ms.</p>}
    <p>{diagnosis(t)}</p>
  </div>;
}

export function Timings({trial:t}:{trial:Trial}) {
  const missed=t.response_overrun_s>0;
  const splits:[string,number,string][]=[
    ["Data",t.data_s,"var(--accent)"],["Replies",t.ack_s,"var(--ok)"],
    ["Switching",t.turn_s,"var(--text-soft)"],["Timeouts",t.timeout_s,"var(--warn)"],
  ];
  return <>
    {missed && <aside className="hb-setup"><b>Reply exceeded the host budget</b>
      <p>This computer needed up to {t.worst_reply_ms.toFixed(1)} ms to decode a turn and prepare the reply.
        The model allows {t.reply_budget_ms} ms. Adding {t.response_overrun_s.toFixed(3)} s of excess processing
        to scheduled airtime gives {fmt(Math.floor(adjustedBps(t)))} bit/s, assuming all late replies still count.</p>
    </aside>}
    <Trend key={[t.tag,t.channel,t.window,t.attempts,t.snr_db,t.seconds].join("+")} trial={t}/>
    <div className="hb-section">
      <div className="hb-between"><b>Scheduled airtime</b><span>{seconds(t.seconds)}</span></div>
      <div className="hb-timing" aria-hidden>{splits.map(([name,value,color])=>
        <i key={name} style={{width:(100*value/t.seconds)+"%",background:color}}/>)}</div>
      <dl className="hb-measures">{splits.map(([name,value,color])=>
        <div key={name}><dt><i style={{background:color}}/>{name}</dt><dd>{seconds(value)}</dd></div>)}</dl>
      <p>{fmt(t.confirmed_bytes)} of {fmt(t.payload_bytes)} B confirmed · {t.ack_ok} of {t.ack_attempts} replies decoded. Receipt counts are cumulative and exclude duplicates.</p>
      <p>Rate = confirmed bytes × 8 ÷ link seconds. {t.window} frames per turn · {t.turnaround_ms} ms per round trip · {t.retries} retries allowed · {t.impulses_per_s} impulses/s.</p>
    </div>
    <details className="hb-details">
      <summary>Host processing · {seconds(t.cpu_s)}</summary>
      <Measures items={[
        ["TX compute",seconds(t.tx_compute_s)],["RX compute",seconds(t.rx_compute_s)],
        ["Reply compute",seconds(t.feedback_compute_s)],["Fully serial",kbps(t.serial_bps)+" kbps"],
      ]}/>
      <p>The fully serial estimate adds all processing time, including channel simulation, to link time.
        It depends on this machine and its current workload.</p>
      {!!t.ack_attempts && <p>Worst reply {t.worst_reply_ms.toFixed(1)} ms of {t.reply_budget_ms} ms available ·
        Largest burst-end timing error {t.max_sync_error_ms.toFixed(2)} ms.</p>}
      <p>Slowest TX and RX processing time divided by the corresponding burst length · {t.slowest_tx_ratio.toFixed(2)}× and {t.slowest_rx_ratio.toFixed(2)}×.
        A ratio above 1 means that stage took longer than the audio itself.</p>
    </details>
    <details className="hb-details"><summary>Transmit audio and signal estimates</summary>
      <Signal r={t}/>
      <p>{fmt(t.frame_bytes)} B per frame · {seconds(t.frame_s)} per frame · {fmt(t.sample_rate_hz)} samples/s at {fmt(t.center_hz)} Hz.</p>
      <p>Content ID <code>{t.tag}</code></p>
    </details>
    <Observations r={t}/>
  </>;
}
