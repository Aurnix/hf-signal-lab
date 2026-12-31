import { useState } from "react";
import { Download, Play } from "lucide-react";
import { stationRequest } from "./api";
import { formatBytes } from "./shared";
import { saveMailFile } from "./mailFiles";
import { useWorkspaceState } from "../workspace";

export const widths = [["25k","25 kHz"],["100k","100 kHz"],["250k","250 kHz"],["500k","500 kHz"],["1m","1 MHz"],["2m","2 MHz"]] as const;

interface Row {
  profile: string; channel: string; verified: boolean; crc_ok: boolean; snr_db: number;
  net_bps: number; bytes_per_second: number; seconds: number; overhead_pct: number;
  occupied_99_hz: number; sample_rate_hz: number; modulation: string; code_rate: number;
  samples: number; error: string; cfo_hz: number;
}
interface Trial {
  payload_bytes: number; seed: number; rows: Row[];
}
export function SpeedLab({ station, run }: { station: string; run: (label:string, fn:()=>Promise<void>)=>Promise<void> }) {
  const [trial, setTrial] = useWorkspaceState<Trial | null>("network.speed." + station, null);
  const [snr, setSnr] = useState(trial?.rows[0].snr_db ?? 20);
  const [channel, setChannel] = useState(trial?.rows[0].channel ?? "awgn");
  const [offset, setOffset] = useState(trial?.rows[0].cfo_hz ?? 0);
  const [size, setSize] = useState(trial?.payload_bytes ?? 8192);
  const [selected, setSelected] = useState(5);
  const row = trial?.rows[selected];
  const peak = Math.max(1, ...trial?.rows.map(r => r.net_bps) ?? []);
  const num = (n: number) => Math.round(n).toLocaleString();
  return <>
    <div className="fn-heading">
      <h3>Wideband speed lab</h3>
      <p>Send the same seeded binary packet through six simulated complex IQ channels. Each result requires a valid CRC and an exact byte match.</p>
    </div>
    <div className="fn-row fn-options">
      <label>Payload<select value={size} onChange={e=>setSize(+e.target.value)}>
        {[128,1024,8192,32768,65536].map(n => <option value={n} key={n}>{formatBytes(n)}</option>)}</select></label>
      <label>Signal<select value={snr} onChange={e=>setSnr(+e.target.value)}>
        {[0,5,10,15,20,25,30].map(n => <option key={n} value={n}>{n} dB</option>)}</select></label>
      <label>Channel<select value={channel} onChange={e=>setChannel(e.target.value)}>
        <option value="awgn">Noise only</option><option value="multipath">Multipath</option></select></label>
      <label>Offset (Hz)<input type="number" min={-500} max={500} value={offset} onChange={e=>setOffset(+e.target.value)}/></label>
    </div>
    <div className="fn-row">
      <button className="fn-primary" disabled={Math.abs(offset)>500 || !Number.isInteger(offset)}
        onClick={()=>void run("Running six packet trials",async()=>{
          const result = await stationRequest<Trial>(station,"speed",{snr_db:snr,channel,offset,size});
          setTrial(result);setSelected(5);
        })}><Play size={15}/>Run six profiles</button>
      {trial && <button onClick={()=>saveMailFile("fireball-wideband.json",new TextEncoder().encode(JSON.stringify(trial,null,2)))}>
        <Download size={15}/>Save results</button>}
    </div>
    {trial && row && <section className="fn-speed" aria-live="polite">
      <h4>Last run · {formatBytes(trial.payload_bytes)} · {row.snr_db} dB · {row.channel === "awgn" ? "Noise only" : "Multipath"} · {row.cfo_hz} Hz offset</h4>
      <div className="fn-speed-row fn-speed-top"><span>Profile</span><span>Verified rate</span><span>bit/s</span><span>kB/s</span></div>
      {trial.rows.map((r,i)=><button key={r.profile} className="fn-speed-row" aria-pressed={i===selected} onClick={()=>setSelected(i)}>
        <span>{widths[i][1]}</span><span className="fn-track"><i style={{width:(100*r.net_bps/peak)+"%"}}/></span>
        <b>{r.verified ? num(r.net_bps) : "Failed"}</b><span>{(r.bytes_per_second/1000).toFixed(1)}</span>
      </button>)}
      <p><b>{widths[selected][1]}</b> · {row.modulation} · {(100*row.code_rate).toFixed(1)}% code rate · {(1000*row.seconds).toFixed(2)} ms · {row.overhead_pct.toFixed(1)}% overhead</p>
      <p>{num(row.samples)} samples at {num(row.sample_rate_hz)} samples/s · 99% power in {num(row.occupied_99_hz)} Hz · {row.verified ? "Verified" : "Failed "+row.error}</p>
    </section>}
    <p>One-way simulated packet time, including training, headers and coding. Excludes switching, return traffic and retries. No hardware or over-the-air measurements. Select a profile row for details.</p>
  </>;
}
