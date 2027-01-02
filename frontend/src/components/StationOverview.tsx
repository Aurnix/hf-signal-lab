import React, { useId } from "react";
import { ArrowRight, Bell, BookOpenText, ChevronLeft, ChevronRight, CloudMoon, CloudRain, CloudOff, Database,
  MapPin, Maximize2, Moon, RefreshCw, Thermometer, Wind } from "lucide-react";
import type { WeatherSnapshot, FeedHealth, SavedLocation, UnitSystem } from "../types";
import { packetLabel, simulatedPws } from "../feeds";
import { fmtBaro, fmtSpeed, fmtTemp } from "../units";
import { alertLine, chance, degrees, highlights, percent, relative, slots, sourceState, stamp, temperature,
  type RunHours, type Slot } from "../overview";
import { useWorkspaceState } from "../workspace";
import { forecastSymbol } from "../weatherSymbol";
import { WeatherSymbol } from "./WeatherSymbol";
import { expiredAlert, hasSurface, orderedAlerts, surfaceState } from "../readingStatus";
import { WeatherModes, type Desk } from "./WeatherLayout";
import "./stationOverview.css";

interface Props {
  desk: Desk;
  dashboard: WeatherSnapshot | null;
  location: SavedLocation;
  homeId: string;
  units: UnitSystem;
  now: number;
  failed: boolean;
  loading: boolean;
  onRefresh: () => void;
  onLocations: () => void;
  onBriefing: () => void;
  onOffline: () => void;
}

const describe = (source?: string) => source?.replace("METAR:", "").replace("MODEL", "Model").replace("PWS:", "PWS ") || "";
const pretty = (s?: string) => s === "best_match" ? "Best match" : (s || "Model").replaceAll("_", " ").toUpperCase();
const origin = (label: string, h?: FeedHealth) => h?.origin && h.origin !== label ? label + " · " + h.origin : label;

function Conditions({ dashboard: d, now, failed, units, onOffline, loading, onRefresh }: Props) {
  const w = d?.weather;
  const cur = w?.current;
  const packet = d?.hf_rx_meta?.active;
  const state = packet ? "Saved report" : simulatedPws(d) ? "Simulated"
    : surfaceState(d,now) === "mixed" ? "Mixed freshness" : sourceState(w?.health?.surface, now, failed);
  if (!cur || !hasSurface(cur)) {
    return <section className="ov-conditions ov-empty">
      <CloudOff size={33} aria-hidden/>
      <h2>{loading ? "Checking conditions…" : "No surface readings"}</h2>
      <p>{packet ? "This report has no surface conditions." : "Check your internet connection or local weather station."}</p>
      {!packet && <button type="button" onClick={onRefresh} disabled={loading}><RefreshCw/> Retry weather</button>}
      {packet && <button type="button" onClick={onOffline}><Database/> Saved reports</button>}
    </section>;
  }
  const dark = cur.is_day === false && ["CLR","FEW","SCT"].includes(cur.condition_abbr);
  const label = cur.condition_abbr === "UNK" ? "Sky unknown" : cur.condition;
  return <section className="ov-conditions">
    <div className="ov-row"><h2>Conditions</h2><span className="ov-flag" data-good={state === "Current"}>{state}</span></div>
    <div className="ov-main">
      <div><strong>{fmtTemp(cur.temp_f, cur.temp_c, units)}</strong><p>{label}</p></div>
      {dark && cur.condition_abbr !== "CLR" ? <CloudMoon className="ov-moon" aria-hidden/> : dark ? <Moon className="ov-moon" aria-hidden/> :
        <WeatherSymbol kind={forecastSymbol(null, cur.condition_abbr).kind}/>}
    </div>
    <dl>
      {[
        ["Temperature source", describe(cur.sources?.temp), null],
        ["Wind", (cur.wind_kt ? cur.wind_dir_card + " " : "") + fmtSpeed(cur.wind_kt, units), describe(cur.sources?.wind)],
        ["Gusts", fmtSpeed(cur.gust_kt, units), describe(cur.sources?.wind)],
        ["Pressure", fmtBaro(cur.baro_hpa, cur.baro_inhg, units), describe(cur.sources?.baro)],
        ["Humidity", cur.humidity == null ? "—" : cur.humidity + "%", describe(cur.sources?.humidity)],
      ].map(([name,value,source]) => <div key={name}><dt>{name}</dt>
        <dd>{source && <small>{source}</small>} {value || "—"}</dd></div>)}
    </dl>
  </section>;
}

function Source({ label, h, now, failed }: { label: string; h?: FeedHealth; now: number; failed: boolean }) {
  const state = sourceState(h, now, failed);
  const at = h?.observed_at || h?.received_at;
  return <li>
    <div><b>{label}</b>
      {at && <small title={at}>{h?.observed_at ? "Observed" : "Retrieved"} {relative(at, now)}</small>}</div>
    <span className="ov-flag" data-good={state === "Current"}>{state}</span>
  </li>;
}

function Sources({ dashboard: d, now, failed, onOffline, loading, onRefresh }: Props) {
  const health = d?.weather.health;
  const packet = d?.hf_rx_meta?.active ? d.hf_rx_meta : null;
  return <section className="ov-sources">
    <div className="ov-row">
      <h2>{packet ? "Saved source" : "Data sources"}</h2>
      {packet ? <button type="button" onClick={onOffline}><Database/> Browse</button>
        : <button type="button" onClick={onRefresh} disabled={loading}><RefreshCw/>{loading ? "Refreshing…" : "Refresh"}</button>}
    </div>
    {packet ? <><p>{packetLabel(packet)} · Saved {relative(packet.received_at, now)}</p>
      <p>Times are relative to the report. Only its original forecast points are shown.</p></> :
      <ul>
        <Source label={simulatedPws(d) ? "Surface · simulated" : origin("Surface",health?.surface)} h={health?.surface} now={now} failed={failed}/>
        <Source label={origin("Forecast",health?.forecast)} h={health?.forecast} now={now} failed={failed}/>
        <Source label="NWS alerts" h={health?.alerts} now={now} failed={failed}/>
      </ul>}
  </section>;
}

function Timeline({ rows, active, select, units, packet }: {
  rows: (Slot | null)[]; active: number; select: (index: number) => void; units: UnitSystem; packet: boolean;
}) {
  const id = useId();
  const temps = rows.flatMap(p => p && temperature(p) !== null ? [temperature(p)!] : []);
  const lo = Math.min(...temps), hi = Math.max(...temps);
  const x = (i: number) => (i + .5) * 1000 / rows.length;
  const y = (n: number) => lo === hi ? 80 : 148 - 136 * (n - lo) / (hi - lo);
  const row = rows[active];
  const caption = row ? stamp(row, true) + " · " + degrees(row,units) + " · precipitation " + percent(row)
    + " · wind " + fmtSpeed(row.wind_kt,units) : "No data at +" + (active+1)*(packet ? 6 : 1) + "h";
  return <>
    <div className="ov-legend">
      <span><i/> Temperature</span><span><i/> Precipitation chance</span>
    </div>
    <div className="ov-frame">
      <div className="ov-labels" data-flat={lo === hi}>{temps.length > 0 && <>
        <span>{fmtTemp(null,hi,units)}</span>{lo !== hi && <span>{fmtTemp(null,lo,units)}</span>}</>}</div>
      <div className="ov-plot">
        <svg viewBox="0 0 1000 160" preserveAspectRatio="none" aria-hidden="true">
          <defs><linearGradient id={id} x2="0" y2="1"><stop stopColor="var(--accent)" stopOpacity=".21"/>
            <stop offset="1" stopColor="var(--accent)" stopOpacity="0"/></linearGradient></defs>
          {[12,46,80,114,148].map(y => <line key={y} x1="0" x2="1000" y1={y} y2={y} stroke="var(--border)" strokeDasharray="4 6" />)}
          {rows.map((p,i) => {
            const t = p && temperature(p), rain = p && chance(p);
            const before = i > 0 ? rows[i-1] : null;
            const last = before && temperature(before);
            return <g key={i}>
              {rain != null && <rect x={x(i)-250/rows.length} y={148-1.36*rain} width={500/rows.length}
                height={1.36*rain} fill="var(--ov-rain)" opacity={i === active ? ".85" : ".45"} rx="3" />}
              {t != null && last != null && !packet && <>
                <path d={`M${x(i-1)} ${y(last)} L${x(i)} ${y(t)} V148 H${x(i-1)}Z`}
                  fill={"url(#" + id + ")"}/>
                <line x1={x(i-1)} y1={y(last)} x2={x(i)} y2={y(t)} stroke="var(--accent)"
                  strokeWidth="2.7" vectorEffect="non-scaling-stroke" strokeLinecap="round" />
              </>}
            </g>;
          })}
          <line x1={x(active)} x2={x(active)} y1="1" y2="158" stroke="var(--text-value)" strokeWidth="1.4" strokeDasharray="4 3"/>
        </svg>
        {rows.map((p,i) => {
          const n = p && temperature(p);
          return <React.Fragment key={i}>
            {n != null && <i className="ov-dot" data-on={active === i}
              style={{left: x(i)/10+"%", top: y(n)/1.6+"%"}}/>}
            {(i % Math.ceil(rows.length/6) === 0) && <span aria-hidden="true" style={{left: x(i)/10+"%"}}>
              {p && !packet ? stamp(p) : "+"+(i+1)*(packet ? 6 : 1)+"h"}</span>}
          </React.Fragment>;
        })}
        <input type="range" min={0} max={rows.length-1} value={active}
          aria-label="Inspect hour" aria-valuetext={caption} onChange={e => select(Number(e.target.value))}
          style={{"--ov-edge": 50/rows.length+"%"} as React.CSSProperties}/>
      </div>
      <div className="ov-labels"><span>100%</span><span>0%</span></div>
    </div>
    <div className="ov-details">
      <button type="button" aria-label="Previous forecast point" disabled={active === 0} onClick={() => select(active-1)}><ChevronLeft/></button>
      <div aria-live="polite">
        <strong>{row ? (packet ? "+" + row.offset_h + "h" : stamp(row,true)) + " · " + (row.condition || "Unknown") : caption}</strong>
        {row && <span><b>{degrees(row,units)}</b> · Precip. {percent(row)} · Wind {fmtSpeed(row.wind_kt,units)}
          {row.gust_kt != null && " · Gust " + fmtSpeed(row.gust_kt,units)}</span>}
      </div>
      <button type="button" aria-label="Next forecast point" disabled={active >= rows.length-1} onClick={() => select(active+1)}><ChevronRight/></button>
    </div>
  </>;
}

function Forecast({ dashboard: d, units, failed, now, onBriefing, onOffline }: Props) {
  const [hours, setHours] = useWorkspaceState<RunHours>("overview.hours", 12);
  const [point, setPoint] = useWorkspaceState("overview.point", 0);
  const rows = d ? slots(d,hours) : [];
  const active = point < rows.length ? point : 0;
  const packet = !!d?.hf_rx_meta?.active;
  const n = rows.filter(Boolean).length;
  const state = sourceState(d?.weather.health?.forecast, now, failed);
  const metrics = highlights(rows,units);
  const icons = [CloudRain, Wind, Thermometer];
  const chart = React.useRef<HTMLElement>(null);
  const inventory = d?.offline_readiness;
  const jump = (row: Slot) => {
    setPoint(rows.indexOf(row));
    chart.current?.querySelector<HTMLInputElement>("input")?.focus({ preventScroll: true });
    chart.current?.scrollIntoView({block: "nearest"});
  };
  return <>
    <section className="ov-forecast" ref={chart}>
      <div className="ov-row">
        <h2>{packet ? "Saved forecast" : "Hourly forecast"}</h2>
        {(n > 0 || hours === 24 || (d && slots(d,24).some(Boolean))) && <div className="ov-hours" role="group" aria-label="Overview horizon">
          {([12,24] as const).map(h => <button key={h} type="button" aria-pressed={hours === h}
            onClick={() => { setHours(h); if (point >= h/(packet ? 6 : 1)) setPoint(0); }}>{h}h</button>)}
        </div>}
      </div>
      {n === 0 ? <div className="ov-empty">
        <h3>No forecast for this window</h3>
        <p>{inventory ? "Offline inventory at last refresh" : "Look for saved reports on this device."}</p>
        {inventory && <div className="ov-inventory">{[
          ["Saved reports", inventory.hf_rx_packets],
          ["GFS time steps", inventory.gfs_cached_fhrs?.length],
          ["HRRR time steps", inventory.hrrr_cached_fhrs?.length],
        ].map(([label,value]) => <div key={label}><b>{value ?? "—"}</b> {label}</div>)}</div>}
        <button type="button" onClick={onOffline}><Database/> Open off-grid toolkit</button>
      </div> : <>
        <p>{packet ? "Hours from report" : pretty(d?.weather.model) + " · " + (d?.weather.timezone || "Station time")}
          {" · " + n + "/" + rows.length + " points"}
          {!packet && state !== "Current" && <strong className="ov-caution"> · {state}</strong>}</p>
        <Timeline rows={rows} active={active} select={setPoint} units={units} packet={packet}/>
      </>}
    </section>
    <section className="ov-peaks">
      <div className="ov-row"><h2>{n ? "Forecast highlights" : "Working offline"}</h2>
        <button type="button" onClick={onBriefing} disabled={!d?.wx_bundle}><BookOpenText/> Briefing</button></div>
      {n === 0 ? <p>Use the off-grid toolkit to import a saved report or check cached forecast hours. Check the report time and location before using it. Live alerts require a separate check.</p> :
        <div className="ov-links">{metrics.map(({label, row, value},i) => {
          const Icon = icons[i];
          return <button key={label} type="button" disabled={!row}
            data-at-hour={!!row && rows[active] === row} onClick={() => jump(row)}>
            <span><Icon/>{label}</span>
            <strong>{value}</strong>
            <span>{row ? (packet ? "+" + row.offset_h + "h" : stamp(row) + " · +" + row.offset_h + "h") : "No reading"}
              {row && <ArrowRight/>}</span>
          </button>;
        })}</div>}
    </section>
  </>;
}

export function StationOverview(props: Props) {
  const { desk, dashboard: d, location, failed, now, onLocations } = props;
  const alerts = orderedAlerts(d?.weather.alerts ?? [],now);
  const alert = alertLine(d, now, failed);
  const packet = d?.hf_rx_meta?.active;
  const source = packet ? packetLabel(d.hf_rx_meta!) : simulatedPws(d) ? "Simulated surface"
    : props.homeId === location.id ? "Home" : "Viewing previous location";
  return <>
    <div className="desk-controls ov-toolbar" role="group" aria-label="Weather layout">
      <WeatherModes desk={desk}/>
      <button type="button" className="chrome-btn desk-focus" onClick={() => desk.setFocus(true)} aria-keyshortcuts={desk.shortcuts ? "M" : undefined}>
        <Maximize2 size={14}/> Focus map{desk.shortcuts && " · M"}
      </button>
    </div>
    <main className="station-overview" aria-label="Station overview">
      <div className="ov-grid">
        <header>
          <div><span>{source} · {location.grid}</span>
            <h1><button type="button" onClick={onLocations} title="Home and saved locations">
              {location.name}<MapPin/></button></h1></div>
          <div className="ov-alert" data-neutral={alert.startsWith("No NWS")}>
            <Bell aria-hidden/>
            {alerts.length ? <details><summary>{alert}</summary>
              {alerts.map((a,i) => <article key={a.id || i}><b>{a.event} · {a.source || a.sender}</b>
                {a.headline && a.headline !== a.event && <p>{a.headline}</p>}
                {a.description && a.description !== a.headline && <p>{a.description}</p>}
                {a.instruction && <p>{a.instruction}</p>}
                {a.expires && <small>{expiredAlert(a,now) ? "Expired" : "Expires"} {a.expires}</small>}</article>)}</details> : alert}
          </div>
        </header>
        <Conditions {...props}/>
        <Forecast {...props}/>
        <Sources {...props}/>
      </div>
    </main>
  </>;
}
