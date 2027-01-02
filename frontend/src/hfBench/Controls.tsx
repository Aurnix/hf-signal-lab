import { modes, type Mode, type Stats } from "./model";
import type { Recording } from "./audio";

export function Trace({clip}:{clip:Recording}) {
  const {seconds,hz,channels,peaks,rails}=clip.view;
  const fullScale=rails.some(Boolean);
  const peak=Math.max(...peaks);
  return <figure className="hb-trace">
    <figcaption>{clip.name}</figcaption>
    <svg viewBox="0 0 720 100" role="img" aria-label={"Audio envelope over "+seconds.toFixed(2)+" seconds"}>
      <path d="M0 50H720" stroke="var(--text-soft)" opacity=".5"/>
      {peaks.map((value,index)=><rect key={index} x={index*3} y={50-50*value} width="2.4"
        height={100*value} fill={rails[index]?"var(--warn)":"var(--accent)"}/>)}
    </svg>
    <div className="hb-between"><span>{hz/1000} kHz · {channels===1?"Mono":"Stereo"}</span>
      <span>{seconds.toFixed(2)} s</span></div>
    {fullScale && <p className="hb-warning">Full-scale samples detected. Check the recording level.</p>}
    {!peak && <p className="hb-warning">This file contains only silence.</p>}
  </figure>;
}

export function Waveform({value,change}:{value:Mode; change:(value:Mode)=>void}) {
  return <label>Waveform<select value={value} onChange={e=>change(e.target.value as Mode)}>
    {Object.entries(modes).map(([id,name])=><option value={id} key={id}>{name}</option>)}
  </select></label>;
}

export function ImpulseRepair({value,change}:{value?:boolean;change:(value:boolean)=>void}) {
  return <label className="hb-impulse">
    <input type="checkbox" checked={!!value} onChange={e=>change(e.target.checked)}/>
    <span>Impulse repair<small>Retry failed OFDM frames with noise suppression. Uses extra processing time.</small></span>
  </label>;
}

export function NumberField({label,n,min,max,change}:{
  label:string; n:number; min:number; max:number; change:(value:number)=>void;
}) {
  const valid = Number.isInteger(n) && n>=min && n<=max;
  return <label>{label}
    <input type="number" inputMode="numeric" min={min} max={max} step={1}
      value={Number.isFinite(n)?n:""} aria-invalid={!valid} onChange={e=>change(e.target.valueAsNumber)}/>
    {!valid && <small>Whole number {min}–{max.toLocaleString()}</small>}
  </label>;
}

export const fmt=(n:number)=>Math.round(n).toLocaleString();
export const metric=(n:number|null,suffix:string)=>n===null?"—":n.toFixed(2)+suffix;

export function Measures({items}:{items:[string,string][]}) {
  return <dl className="hb-measures">
    {items.map(([label,value])=><div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
  </dl>;
}

export function Signal({r}:{r:Stats}) {
  return <>
    <Measures items={[
      ["Peak",r.peak_dbfs.toFixed(1)+" dBFS"],["RMS",r.rms_dbfs.toFixed(1)+" dBFS"],
      ["Crest factor",r.papr_db.toFixed(1)+" dB"],["99% audio width",fmt(r.occupied_99_hz)+" Hz"],
    ]}/>
    {r.clip_pct>0 && <p className="hb-warning">Samples at full scale · {r.clip_pct<.0001?"<0.0001":r.clip_pct.toFixed(4)}%. Check for clipping.</p>}
    {r.operation!=="generate" && <p>Median carrier offset {metric(r.cfo_hz," Hz")} · Median error vector magnitude {metric(r.evm_pct,"%")}</p>}
  </>;
}

export function Observations({r}:{r:Stats}) {
  if (!r.observations.length) return null;
  return <details className="hb-details">
    <summary>Receiver detections · {r.observations.length}{r.observations.length===256 && " shown"}</summary>
    <p>Each row is a receiver detection, including repeats and other candidate transfers. The signal estimates use all available detections.</p>
    <div className="hb-table" tabIndex={0} role="region" aria-label="Receiver detections">
      <table><thead><tr><th>Time</th><th>Frame</th><th>Offset</th><th>EVM</th></tr></thead>
        <tbody>{r.observations.map((row,index)=><tr key={index}>
          <td>{row.start_s.toFixed(3)} s</td>
          <td className={!row.ok?"hb-warning":undefined}>{row.ok&&row.index>=0?row.index+1:"Failed"}</td>
          <td>{metric(row.cfo_hz," Hz")}</td><td>{metric(row.evm_pct,"%")}</td>
        </tr>)}</tbody>
      </table>
    </div>
  </details>;
}
