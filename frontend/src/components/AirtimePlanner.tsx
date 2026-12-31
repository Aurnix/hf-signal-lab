import { byteLimit, fitOptions, rates, secondsFor, type Area, type RequestShape } from "../airtime";
import { useWorkspaceState } from "../workspace";
import "./airtime.css";

interface Props extends RequestShape {
  area: Area | null;
  fields: string[];
  estimate: { est_grib_bytes: number; ny?: number; nx?: number } | null;
  loading: boolean;
  wireBytes?: number;
  onApply: (resolution: number, hours: number[]) => void;
}

function duration(seconds: number) {
  if (seconds < 0.1) return "<0.1 s";
  if (seconds < 60) return (Math.ceil(seconds * 10) / 10) + " s";
  const whole = Math.ceil(seconds);
  return Math.floor(whole / 60) + "m " + String(whole % 60).padStart(2, "0") + "s";
}

function bytesLabel(bytes: number) {
  return bytes < 1024 ? bytes + " B" : (bytes / 1024).toFixed(1) + " KiB";
}

function shapeLabel(shape: RequestShape) {
  return shape.resolution + "° · " + shape.hours.map(h => h === 0 ? "0" : "+" + h).join(", ") + " h";
}

type Previous = { original: RequestShape; applied: string };

export function AirtimePlanner({ area, resolution, hours, fields, estimate, loading, wireBytes, onApply }: Props) {
  const [bps, setBps] = useWorkspaceState("dispatch.airtime.bps", 2400);
  const [limit, setLimit] = useWorkspaceState("dispatch.airtime.limit", "120");
  const [previous, setPrevious] = useWorkspaceState<Previous | null>("dispatch.airtime.previous", null);
  const capacity = byteLimit(Number(limit), bps);
  const bytes = area && !loading ? estimate?.est_grib_bytes : undefined;
  const seconds = secondsFor(bytes, bps);
  const wireSeconds = secondsFor(wireBytes, bps);
  const over = capacity != null && seconds != null && bytes != null && bytes > capacity;
  const options = over && area && capacity != null
    ? fitOptions(area, { resolution, hours }, fields, capacity) : [];
  const key = (grid: number, times: number[]) => JSON.stringify([area, fields, grid, times]);
  const undo = previous?.applied === key(resolution, hours) ? previous.original : null;
  const apply = (next: RequestShape) => {
    setPrevious({ original: undo ?? { resolution, hours }, applied: key(next.resolution, next.hours) });
    onApply(next.resolution, next.hours);
  };

  return <section className="airtime" aria-label="Airtime budget">
    <div className="airtime-row" role="status">
      <strong>GRIB reply</strong>
      {seconds == null || bytes == null
        ? <span>{!area ? "Check area bounds" : loading ? "Estimating…" : "Estimate unavailable"}</span>
        : <span title={bytes.toLocaleString() + " bytes"}>≈ {bytesLabel(bytes)} · {duration(seconds)}</span>}
    </div>
    <div className="airtime-controls">
      <label>Rate (bps)
        <select className="chrome-select" value={bps} onChange={e => setBps(Number(e.target.value))}>
          {rates.map(rate => {
            const time = secondsFor(bytes, rate);
            return <option key={rate} value={rate}>{rate}{time == null ? "" : " · " + duration(time)}</option>;
          })}
        </select>
      </label>
      <label>Limit (s)
        <input type="number" min="1" step="1" className="input-field" value={limit}
          aria-invalid={capacity == null} onChange={e => setLimit(e.target.value)} />
      </label>
    </div>
    {capacity == null ? <div className="airtime-warn" role="alert">Enter whole seconds above zero.</div>
      : seconds != null && bytes != null && <>
        <div className="airtime-track" aria-hidden="true">
          <div style={{ width: Math.min(100, 100 * bytes / capacity) + "%", background: over ? "var(--warn)" : "var(--ok)" }} />
        </div>
        <div className="airtime-row" role="status">
          <strong className={over ? "airtime-warn" : "airtime-ok"}>
            {over ? "Over by " + duration(seconds - Number(limit)) : "Within limit"}
          </strong>
          <span title={capacity.toLocaleString() + " bytes"}>{bytesLabel(capacity)} limit</span>
        </div>
      </>}
    {over && (options.length ? <details className="airtime-options">
      <summary>Fit to limit · {options.length} {options.length === 1 ? "option" : "options"}</summary>
      <div>Keep area and fields. Choose a grid and forecast hours.</div>
      {options.map(option => <div key={option.resolution} className="airtime-row">
        <span>{shapeLabel(option)}<br />≈ {bytesLabel(option.bytes)} · {duration(option.bytes * 8 / bps)}</span>
        <button type="button" className="chrome-btn" aria-label={"Apply " + shapeLabel(option)}
          onClick={() => apply(option)}>Apply</button>
      </div>)}
    </details> : <span>Try a smaller area, fewer fields or a longer limit.</span>)}
    {undo && <button type="button" className="chrome-btn airtime-restore" onClick={() => {
      setPrevious(null);
      onApply(undo.resolution, undo.hours);
    }}>Restore {shapeLabel(undo)}</button>}
    {wireSeconds != null && wireBytes != null && <div className="airtime-row airtime-wire">
      <strong>WX2 frame</strong><span>{wireBytes.toLocaleString()} B · ≈ {duration(wireSeconds)}</span>
    </div>}
    <small>{seconds != null && estimate?.ny != null && estimate.ny > 0 && estimate.nx != null && estimate.nx > 0 && <>{estimate.ny}×{estimate.nx} · </>}
      Payload only. Excludes setup, overhead and retries.</small>
  </section>;
}
