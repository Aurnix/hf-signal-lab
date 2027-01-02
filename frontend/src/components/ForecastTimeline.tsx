import { ChevronLeft, ChevronRight, History, Pause, Play, RotateCw, X } from "lucide-react";
import type { Replay } from "./MapHistory";
import type { SynopticPayload } from "../types";
import { chartTime, modelRun, utc, HOUR } from "../mapForecast";

interface Props {
  grid: SynopticPayload | null;
  hours: number[];
  selected: number;
  requested: number | null;
  playing: boolean;
  loading: boolean;
  error: string;
  select: (hour: number) => void;
  toggle: () => void;
  retry: () => void;
  replay: Replay;
  toggleHistory: () => void;
}

export function ForecastTimeline({ grid, hours, selected, requested, playing, loading, error, select, toggle, retry, replay, toggleHistory }: Props) {
  const idx = hours.indexOf(selected);
  const run = modelRun(grid);
  const time = chartTime(grid?.valid_time);
  const different = requested != null && Number.isFinite(time) && requested !== time;
  const cache = new Set(grid?.cached_fhrs ?? []);
  const regional = new Set(grid?.hrrr_cached_fhrs ?? []);
  const rrfs = new Set(grid?.rrfs_cached_fhrs ?? []);
  if (replay.active) {
    const stamp = selected < 0 ? replay.frame?.start : loading ? NaN : time;
    const valid = stamp != null && Number.isFinite(stamp) ? utc(stamp) : "";
    const label = selected < 0 ? "METAR" : selected === 0 ? "Analysis" : "Model +" + selected + "h";
    const firstModel = hours.findIndex(h => h > 0);
    const ratio = firstModel < 0 ? 1 : (firstModel - 0.5) / (hours.length - 1);
    return <div className="fc-timeline history-line" role="group" aria-label="Weather time machine">
      <button aria-label="Close history" title="Return to analysis" onClick={toggleHistory}><X/></button>
      <button aria-label="Previous time" disabled={idx <= 0} onClick={() => select(hours[idx-1])}><ChevronLeft/></button>
      <button aria-label={playing ? "Pause timeline" : "Play timeline"} aria-pressed={playing}
        onClick={toggle}>{playing ? <Pause/> : <Play/>}</button>
      <button aria-label="Next time" disabled={idx === hours.length - 1} onClick={() => select(hours[idx+1])}><ChevronRight/></button>
      <div className="history-track">
        <div className="history-track-labels">
          <span>24h · Observed</span><span>{firstModel < 0 ? "No future run" : "Forecast"}</span>
        </div>
        <div className="history-axis" style={{ background: "linear-gradient(to right, var(--accent) " + (100*ratio) + "%, var(--warn) " + (100*ratio) + "%)" }}>
          {replay.frames.map((f, i) => !f.reports.length && <i key={i} style={{left: (i * 100 / (hours.length-1)) + "%"}}/>)}
        </div>
        <input type="range" min={0} max={hours.length-1} step={1} value={Math.max(0, idx)}
          aria-label="Observation and forecast time" aria-valuetext={label + " " + valid}
          onChange={e => select(hours[Number(e.target.value)])} />
      </div>
      <button title="Exit replay and return to model analysis" onClick={toggleHistory}>Analysis</button>
      <span className="fc-valid" role="status">
        {error && selected > 0 ? <button onClick={retry}><RotateCw/> Retry +{selected}h</button> :
          <>{label} <b>{valid || (loading || replay.busy ? "Loading…" : "—")}</b></>}
      </span>
    </div>;
  }
  return <div className="fc-timeline" role="group" aria-label="Map forecast timeline"
    onKeyDown={e => {
      if (e.altKey || e.ctrlKey || e.metaKey || idx < 0) return;
      if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
      e.preventDefault();
      const next = idx + (e.key === "ArrowRight" ? 1 : -1);
      if (hours[next] == null) return;
      select(hours[next]);
      e.currentTarget.querySelectorAll<HTMLButtonElement>(".fc-steps button")[next]?.focus();
    }}>
    <button className="open-history" data-help="history" title="Time machine · Past 24 hours of METAR reports, analysis and model forecasts"
      aria-label="History" onClick={toggleHistory}><History /><span>History</span></button>
    <button aria-label="Previous forecast frame" disabled={idx <= 0} onClick={() => select(hours[idx - 1])}><ChevronLeft /></button>
    <button aria-label={playing ? "Pause forecast" : "Play forecast"} aria-pressed={playing}
      disabled={hours.length < 2} title="Play or pause forecast · Space" onClick={toggle}>
      {playing ? <Pause /> : <Play />}
    </button>
    <button aria-label="Next forecast frame" disabled={idx < 0 || idx === hours.length - 1} onClick={() => select(hours[idx + 1])}><ChevronRight /></button>
    <div className="fc-steps">
      {hours.map(h => {
        const local = [cache.has(h) && "GFS", regional.has(h) && "HRRR", rrfs.has(h) && "RRFS"].filter(Boolean).join(" + ");
        const hint = Number.isFinite(run) ? " · " + utc(run + HOUR * h) + " for this run" : "";
        return <button key={h} onClick={() => select(h)} aria-pressed={selected === h}
          title={(h ? "+" + h + " hours" : "Analysis") + hint + (local ? " · Cached lead " + local : "")}>
          {h ? "+" + h + "h" : "Analysis"}{local && <i aria-hidden="true" />}
        </button>;
      })}
    </div>
    <span className="fc-valid" role="status">
      {error ? <button title={error} onClick={retry}><RotateCw /> Retry +{selected}h</button>
        : loading ? "Loading…" : different ? <>Asked {utc(requested)} · Used <b>{utc(time)}</b></>
        : Number.isFinite(time) ? <>Valid <b>{utc(time)}</b></> : selected ? "Awaiting grid" : "Current"}
    </span>
  </div>;
}
