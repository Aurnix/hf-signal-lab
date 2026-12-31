import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, BookPlus, ChartNoAxesCombined, X } from "lucide-react";
import { light, MINUTE, utcLabel } from "../grayline";
import { readBook, site, writeBook, type Entry, type Site } from "../notebook";
import { bandDay, bestTime, DX_PRESETS, fitLabels, HF_BANDS, HOUR, plannerInputs, routeFor,
  type Conditions, type PathHour, type Route } from "../propagation";
import type { DashboardPayload, UnitSystem } from "../types";
import { fmtDistance } from "../units";
import "./bandPlanner.css";

interface Props {
  station: Site;
  target: Site | null;
  grid: string;
  preset: string;
  select: (preset: string, grid: string) => void;
  selectedBand: string | null;
  dashboard: DashboardPayload | null;
  units: UnitSystem;
  nowMs: number;
  onClose: () => void;
}

export function BandPlanner({ station, target, grid, preset, select, selectedBand, dashboard, units, nowMs, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [long, setLong] = useState(false);
  const [custom, setCustom] = useState<Conditions | null>(null);
  const snapshot = plannerInputs(dashboard?.space_weather, dashboard?.hf_rx_meta, nowMs);
  const scenario = custom !== null || !snapshot.values;
  const inputs = custom ?? snapshot.values ?? {sfi: 120, kp: 2, flare: false};
  const packet = dashboard?.hf_rx_meta;
  const receipt = packet?.active ? Date.parse(packet.received_at) : NaN;
  const source = scenario ? "Scenario · assumed values" : snapshot.label +
    (Number.isFinite(receipt) ? " · received " + utcLabel(receipt) : "");
  const route = useMemo(() => target && routeFor(station, target, long),
    [station.lat, station.lon, target?.lat, target?.lon, long]);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  return <dialog ref={dialog} className="bp-dialog" data-help="band-plan" aria-labelledby="band-plan-title"
    onCancel={e => { e.preventDefault(); onClose(); }}>
    <header>
      <ChartNoAxesCombined size={22}/>
      <h2 id="band-plan-title">HF band planner</h2>
      <span>24 hours · UTC</span>
      <button type="button" className="chrome-btn" aria-label="Close band planner" onClick={onClose}><X size={16}/></button>
    </header>
    <div className="bp-body">
      <section className="bp-route" aria-label="Propagation path">
        <div title={station.name}><small>From</small><strong>{station.grid}</strong></div>
        <ArrowRight size={15} />
        <label>To
          <select value={grid.trim() ? "" : preset} onChange={e => select(e.target.value, "")}
            aria-label="Planner destination">
            {grid.trim() && <option value="">Custom grid</option>}
            {DX_PRESETS.map(p => <option value={p.id} key={p.id}>{p.label}</option>)}
          </select>
        </label>
        <label>Or grid
          <input type="text" maxLength={6} aria-invalid={!target} value={grid} placeholder="FN42"
            aria-label="Planner Maidenhead grid" onChange={e => select(preset, e.target.value)} />
        </label>
        <div className="bp-switch">
          {[false, true].map(v => <button key={String(v)} type="button" aria-pressed={long === v}
            onClick={() => setLong(v)}>{v ? "Long" : "Short"} path</button>)}
        </div>
        {route && !route.issue && <div className="bp-distance">
          <small>{target?.grid} · {route.hopLabel}</small>
          <strong>{fmtDistance(route.distKm, units, 0)} · {Math.round(route.bearing) % 360}°</strong>
        </div>}
      </section>
      <div className="bp-source">
        <b className={scenario ? "bp-assumed" : ""}>{source}</b>
        {scenario ? <>
          <label>SFI <input type="range" min="65" max="280" value={inputs.sfi}
            onChange={e => setCustom({...inputs, sfi:Number(e.target.value)})}/><b>{inputs.sfi}</b></label>
          <label>Kp <input type="range" min="0" max="9" step="0.1" value={inputs.kp}
            onChange={e => setCustom({...inputs, kp:Number(e.target.value)})}/><b>{inputs.kp}</b></label>
          {snapshot.values ? <button className="chrome-btn" type="button" onClick={() => setCustom(null)}>Use snapshot</button>
            : <span>{snapshot.label}</span>}
        </> : <>
          <span>SFI {inputs.sfi} · Kp {inputs.kp}{inputs.flare && " · Elevated X-rays now"}</span>
          <button className="chrome-btn" type="button"
            onClick={() => setCustom({sfi:Math.max(65,Math.min(280,Math.round(inputs.sfi))), kp:Math.round(inputs.kp*10)/10, flare:false})}>
            Try a scenario
          </button>
        </>}
      </div>
      {route && !route.issue && target ?
        <Matrix station={station} target={target} route={route} selectedBand={selectedBand}
          inputs={inputs} nowMs={nowMs} source={source} /> :
        <p role="alert">{route?.issue ?? "Enter a 4- or 6-character Maidenhead grid, such as FN42 or PM95uq."}</p>}
      <details>
        <summary>How the estimates work</summary>
        <p>The first column samples the path now. The rest use the top of each UTC hour. Skywave estimates F2 critical
          frequency at the center of each hop from sunlight, solar flux and Kp. The lowest estimate and hop distance
          set the path’s maximum usable frequency (MUF). The model assumes equal hops up to 3,500 km and limits SFI
          to 65–280. It favors frequencies below MUF and discounts low bands in daylight, high Kp and long paths.</p>
        <p>SFI and Kp stay fixed across the day. Only the first column can include fresh elevated X-ray flux.
          Scenario sliders replace all feed inputs. Results omit antennas, noise, actual signal levels, sporadic E
          and future storms. They rank options for listening and cannot confirm a contact.</p>
      </details>
    </div>
  </dialog>;
}

interface MatrixProps {
  station: Site; target: Site; route: Route; selectedBand: string | null;
  inputs: Conditions; nowMs: number; source: string;
}
const marks = ["–", "·", "◆", "●"];
const stamp = (ms: number) => new Date(ms).toISOString().slice(0,16).replace("T"," ") + "Z";
const cellLabel = (hour: PathHour, i: number) =>
  HF_BANDS[i].band + " · " + utcLabel(hour.time) + " · " + fitLabels[hour.bands[i].fit] + " · MUF " + hour.muf + " MHz";

function Matrix({station, target, route, selectedBand, inputs, nowMs, source}: MatrixProps) {
  const start = Math.floor(nowMs / MINUTE) * MINUTE;
  const [pinned, setPinned] = useState<number | null>(null);
  const hour = pinned == null ? 0 : Math.max(0, Math.min(23, Math.ceil((pinned - start) / HOUR)));
  const hours = useMemo(() => bandDay(route, start, inputs), [route, start, inputs.sfi, inputs.kp, inputs.flare]);
  const [row, setRow] = useState(() => {
    const preferred = HF_BANDS.findIndex(b => b.band === selectedBand);
    return preferred >= 0 ? preferred : hours[0].best >= 0 ? hours[0].best : 4;
  });
  const [saved, setSaved] = useState("");
  const [error, setError] = useState("");
  const grid = useRef<HTMLDivElement>(null);
  const slot = hours[hour];
  const choice = slot.bands[row];
  const peak = bestTime(hours, row);
  const key = [station.grid, target.grid, route.long, slot.time, row, source, inputs.sfi, inputs.kp, inputs.flare].join("|");

  function choose(r: number, col: number, focus = false) {
    setPinned(col ? hours[col].time : null);
    setRow(r);
    if (focus) grid.current?.querySelector<HTMLButtonElement>(`[data-cell="${r}-${col}"]`)?.focus();
  }
  function save() {
    const book = readBook();
    const plan: Entry = {
      station: site(station), target: site(target), kind: "Plan", recorded: Date.now(),
      id: Date.now().toString(36) + "-" + Math.random().toString(36).slice(2),
      label: target.name.slice(0, 42) + " · " + utcLabel(slot.time), band: choice.band,
      notes: [
        stamp(slot.time) + " · " + (route.long ? "Long" : "Short") + " path · " + Math.round(route.bearing) % 360 + "°",
        fitLabels[choice.fit] + " · Estimated MUF " + slot.muf + " MHz · " + route.hopLabel,
        source + " · SFI " + inputs.sfi + " · Kp " + inputs.kp + (hour === 0 && inputs.flare ? " · Elevated X-rays" : ""),
      ].join("\n"),
    };
    try {
      writeBook(book, [plan, ...book.entries]);
      setSaved(key);
      setError("");
    } catch (e) { setError(e instanceof Error ? e.message : "Could not save the plan."); }
  }

  return <>
    <div className="bp-key">
      <strong>{utcLabel(start)} → {utcLabel(hours[23].time)}</strong>
      {fitLabels.map((fit, i) => <span key={fit}><i data-fit={i}>{marks[i]}</i>{fit}</span>)}
    </div>
    <div className="bp-scroll">
      <div className="bp-grid" ref={grid} role="group" aria-label="Hourly band rankings. Use arrow keys to inspect bands and times.">
        <span>UTC</span>
        {hours.map((h, j) => <b key={j} data-active={j === hour} title={utcLabel(h.time)}>
          {utcLabel(h.time).slice(6,8)}
        </b>)}
        {HF_BANDS.map((b, i) => <div key={b.band} className="bp-row">
          <strong data-active={i === row}>{b.band}</strong>
          {hours.map((h, j) => {
            const active = i === row && j === hour;
            return <button type="button" key={j} data-cell={i + "-" + j} data-fit={h.bands[i].fit}
              aria-pressed={active} tabIndex={active ? 0 : -1}
              title={cellLabel(h, i)} aria-label={cellLabel(h, i)} onClick={() => choose(i,j)}
              onKeyDown={e => {
                const delta: Record<string, number[]> = {
                  ArrowUp:[-1,0], ArrowDown:[1,0], ArrowLeft:[0,-1], ArrowRight:[0,1], Home:[0,-j], End:[0,23-j],
                };
                const move = delta[e.key];
                if (!move) return;
                e.preventDefault();
                choose(Math.max(0, Math.min(HF_BANDS.length-1, i + move[0])), Math.max(0, Math.min(23, j + move[1])), true);
              }}>{marks[h.bands[i].fit]}</button>;
          })}
        </div>)}
        {[station,target].map((site,i) => <div className="bp-row" key={i}>
          <span>{site.grid}</span>
          {hours.map((h,j) => {
            const phase = light(i ? h.remote : h.local);
            return <i key={j} data-light={phase} title={site.name + " · " + utcLabel(h.time) + " · " + phase} />;
          })}
        </div>)}
      </div>
    </div>
    <div className="bp-jump">
      <button type="button" className="chrome-btn" onClick={() => choose(row,0)}>Now</button>
      <button type="button" className="chrome-btn" disabled={slot.best < 0} onClick={() => choose(slot.best,hour)}>
        {slot.best >= 0 ? "Top band here · " + slot.bands[slot.best].band : "No clear pick here"}
      </button>
      <button type="button" className="chrome-btn" disabled={peak < 0} onClick={() => choose(row,peak)}>
        {peak >= 0 ? "Best " + choice.band + " time · " + utcLabel(hours[peak].time) : "No clear " + choice.band + " window"}
      </button>
      <div><i data-light="Day"/> Day <i data-light="Twilight"/> Twilight <i data-light="Night"/> Night</div>
    </div>
    <section className="bp-readout">
      <div aria-live="polite">
        <h3>{choice.band} <span>{fitLabels[choice.fit]}</span> · {utcLabel(slot.time)}</h3>
        <p>{choice.reason} {choice.mhz} MHz reference · MUF {slot.muf} MHz near hop {slot.limitingHop} of {route.hops}.</p>
        <small>{station.grid} {light(slot.local)} · {target.grid} {light(slot.remote)} · {slot.daylight}/{route.hops} hop centers sunlit</small>
      </div>
      <button type="button" className="chrome-btn" onClick={save} disabled={key === saved}><BookPlus size={15}/>
        {key === saved ? "Saved to DX notebook" : "Save plan to DX notebook"}
      </button>
    </section>
    {error && <p role="alert">{error}</p>}
    <p className="bp-foot">Select a cell or use the arrow keys. These estimates hold SFI and Kp constant. Actual reception can differ.</p>
  </>;
}
