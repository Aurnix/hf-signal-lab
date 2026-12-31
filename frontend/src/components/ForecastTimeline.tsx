import { ChevronLeft, ChevronRight, Pause, Play, RotateCw } from "lucide-react";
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
}

export function ForecastTimeline({ grid, hours, selected, requested, playing, loading, error, select, toggle, retry }: Props) {
  const idx = hours.indexOf(selected);
  const run = modelRun(grid);
  const time = chartTime(grid?.valid_time);
  const different = requested != null && Number.isFinite(time) && requested !== time;
  const cache = new Set(grid?.cached_fhrs ?? []);
  const regional = new Set(grid?.hrrr_cached_fhrs ?? []);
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
    <button aria-label="Previous forecast frame" disabled={idx <= 0} onClick={() => select(hours[idx - 1])}><ChevronLeft /></button>
    <button aria-label={playing ? "Pause forecast" : "Play forecast"} aria-pressed={playing}
      disabled={hours.length < 2} title="Play or pause forecast · Space" onClick={toggle}>
      {playing ? <Pause /> : <Play />}
    </button>
    <button aria-label="Next forecast frame" disabled={idx < 0 || idx === hours.length - 1} onClick={() => select(hours[idx + 1])}><ChevronRight /></button>
    <div className="fc-steps">
      {hours.map(h => {
        const local = [cache.has(h) && "GFS", regional.has(h) && "HRRR"].filter(Boolean).join(" + ");
        const hint = Number.isFinite(run) ? " · " + utc(run + HOUR * h) + " for this run" : "";
        return <button key={h} onClick={() => select(h)} aria-pressed={selected === h}
          title={(h ? "+" + h + " hours" : "Analysis") + hint + (local ? " · Cached lead " + local : "")}>
          {h ? "+" + h + "h" : "Analysis"}{local && <i aria-hidden="true" />}
        </button>;
      })}
    </div>
    <span className="fc-valid" role="status">
      {error ? <button title={error} onClick={retry}><RotateCw /> Retry +{selected}h</button>
        : loading && !grid ? "Loading…" : different ? <>Asked {utc(requested)} · Used <b>{utc(time)}</b></>
        : Number.isFinite(time) ? <>Valid <b>{utc(time)}</b></> : selected ? "Awaiting grid" : "Current"}
    </span>
  </div>;
}
