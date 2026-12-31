import { FireballPanel } from "./FireballPanel";
import { showTopic } from "../manual";
import { airtimeBudget, byteLimit, fitOptions, measuredBps, rates, secondsFor, optimizeRequest, type Priority, type Area, type RequestShape } from "../airtime";
import { useWorkspaceState } from "../workspace";
import "./airtime.css";

interface Props extends RequestShape {
  area: Area | null;
  fields: string[];
  estimate: { est_grib_bytes: number; ny?: number; nx?: number } | null;
  loading: boolean;
  wireBytes?: number;
  trialFrame?: string;
  trialSource: string;
  onApply: (resolution: number, hours: number[], area: Area) => void;
}

function duration(seconds: number) {
  if (seconds < 0.1) return "<0.1 s";
  if (seconds < 60) return (Math.ceil(seconds * 10 - 1e-9) / 10) + " s";
  const whole = Math.ceil(seconds - 1e-9);
  return Math.floor(whole / 60) + "m " + String(whole % 60).padStart(2, "0") + "s";
}

function bytesLabel(bytes: number) {
  return bytes < 1024 ? bytes + " B" : (bytes / 1024).toFixed(1) + " KiB";
}

function shapeLabel(shape: RequestShape) {
  return shape.resolution + "° · " + shape.hours.map(h => h === 0 ? "0" : "+" + h).join(", ") + " h";
}

type Previous = { original: RequestShape & {area: Area}; applied: string };
type Calibration = { bytes: string; elapsed: string; active: boolean; source?: string };
const emptyCalibration: Calibration = { bytes: "", elapsed: "", active: false };

function rateLabel(bps: number) {
  return bps < 0.1 ? "<0.1 bps" : bps.toLocaleString(undefined, { maximumFractionDigits: 1 }) + " bps";
}

export function AirtimePlanner({ area, resolution, hours, fields, estimate, loading, wireBytes, trialFrame, trialSource, onApply }: Props) {
  const [bps, setBps] = useWorkspaceState("dispatch.airtime.bps", 2400);
  const [limit, setLimit] = useWorkspaceState("dispatch.airtime.limit", "120");
  const [reserve, setReserve] = useWorkspaceState("dispatch.airtime.reserve", "0");
  const [profiles, setProfiles] = useWorkspaceState<Record<number, Calibration>>("dispatch.airtime.profiles", {});
  const [previous, setPrevious] = useWorkspaceState<Previous | null>("dispatch.airtime.previous", null);
  const profile = profiles[bps] ?? emptyCalibration;
  const updateProfile = (changes: Partial<Calibration>) =>
    setProfiles(current => ({ ...current, [bps]: { ...(current[bps] ?? emptyCalibration), ...changes } }));
  const sample = { bytes: Number(profile.bytes), elapsed: Number(profile.elapsed) };
  const measured = measuredBps(sample);
  const reserved = reserve === "" ? NaN : Number(reserve);
  const badLimit = byteLimit(Number(limit), bps) == null;
  const badReserve = !Number.isSafeInteger(reserved) || reserved < 0;
  const budget = airtimeBudget(Number(limit), reserved, bps, profile.active ? sample : undefined);
  const adjusted = profile.active || reserved > 0;
  const bytes = area && !loading ? estimate?.est_grib_bytes : undefined;
  const seconds = secondsFor(bytes, bps);
  const wireSeconds = secondsFor(wireBytes, bps);
  const planned = (size: number) => budget ? reserved + size * 8 / budget.bps : 0;
  const over = budget != null && seconds != null && bytes != null && bytes > budget.capacity;
  const options = over && area && budget && budget.capacity > 0
    ? fitOptions(area, { resolution, hours }, fields, budget.capacity) : [];
  const [priority, setPriority] = useWorkspaceState<Priority>("dispatch.optimize", "balanced");
  const plan = area && budget ? optimizeRequest(area, {resolution, hours}, fields, budget.capacity, priority) : null;
  const key = (grid: number, times: number[], box = area) => JSON.stringify([box, fields, grid, times]);
  const undo = previous?.applied === key(resolution, hours) ? previous.original : null;
  const apply = (next: RequestShape & {area?: Area}) => {
    if (!area) return;
    const box = next.area ?? area;
    setPrevious({ original: undo ?? { resolution, hours, area }, applied: key(next.resolution, next.hours, box) });
    onApply(next.resolution, next.hours, box);
  };

  return <section className="airtime" aria-label="Airtime budget">
    <div className="airtime-row" role="status">
      <strong>GRIB reply</strong>
      <button type="button" className="chrome-btn topic-help" title="Explain bitrate and airtime" aria-label="Explain bitrate and airtime" onClick={() => showTopic("air")}>?</button>
      {seconds == null || bytes == null
        ? <span>{!area ? "Check area bounds" : loading ? "Estimating…" : "Estimate unavailable"}</span>
        : <span title={bytes.toLocaleString() + " bytes"}>≈ {bytesLabel(bytes)} · {duration(seconds)} nominal</span>}
    </div>
    <div className="airtime-controls">
      <label>Nominal (bps)
        <select className="chrome-select" value={bps} onChange={e => setBps(Number(e.target.value))}>
          {rates.map(rate => {
            const time = secondsFor(bytes, rate);
            return <option key={rate} value={rate}>{rate}{time == null ? "" : " · " + duration(time)}</option>;
          })}
        </select>
      </label>
      <label>Limit (s)
        <input type="number" min="1" step="1" className="input-field" value={limit}
          aria-invalid={badLimit} onChange={e => setLimit(e.target.value)} />
      </label>
      <label title="Set aside extra seconds for setup, retries or other overhead">Reserve (s)
        <input type="number" min="0" step="1" className="input-field" value={reserve}
          aria-invalid={badReserve} onChange={e => setReserve(e.target.value)} />
      </label>
    </div>
    <small>{bps === 4070 ? "4,070 bps · legacy reference" : bps.toLocaleString() + " bps nominal"} · {profile.active ? profile.source || "Planning from your sample" : "Preset only"}</small>
    <FireballPanel frame={trialFrame} source={trialSource} apply={updateProfile} hasSample={!!(profile.bytes || profile.elapsed)} />
    <details className="airtime-options">
      <summary>Measured throughput · {profile.active ? measured == null ? "check inputs" : rateLabel(measured) : "off"}</summary>
      <div>Enter one transfer for this profile. Include retries in the elapsed time. Reserve only extra time outside that sample.</div>
      <div className="airtime-controls airtime-sample">
        <label>Payload (B)
          <input type="number" min="1" step="1" className="input-field" value={profile.bytes}
            onChange={e => updateProfile({ source: undefined, bytes: e.target.value })} />
        </label>
        <label>Elapsed (s)
          <input type="number" min="0" step="any" className="input-field" value={profile.elapsed}
            onChange={e => updateProfile({ source: undefined, elapsed: e.target.value })} />
        </label>
      </div>
      <div className="airtime-row">
        <label className="airtime-use">
          <input type="checkbox" checked={profile.active} disabled={measured == null && !profile.active}
            onChange={e => updateProfile({ active: e.target.checked })} />
          Use {measured == null ? "sample" : rateLabel(measured)}
        </label>
        <button type="button" className="chrome-btn" onClick={() => updateProfile({ ...emptyCalibration, source: undefined })}>Clear sample</button>
      </div>
      {measured == null && !profile.active && (profile.bytes || profile.elapsed) &&
        <div className="airtime-warn">Enter positive whole bytes and positive seconds.</div>}
      <div>One sample per nominal rate, kept for this session.</div>
    </details>
    {measured != null && measured > bps && <div className="airtime-warn">Sample exceeds nominal rate. Check bytes and seconds.</div>}
    {!budget ? <div className="airtime-warn" role="alert">
      {badLimit ? "Enter a positive limit in whole seconds." : badReserve ? "Reserve must be zero or more whole seconds."
        : measured == null && profile.active ? "Check measured bytes and seconds or turn off the sample."
        : "Check the size and duration of the sample."}
    </div> : <>
      {adjusted && <div className="airtime-row" role="status">
        <strong>Planned{bytes != null && seconds != null ? " · " + duration(planned(bytes)) : ""}</strong>
        <span>{budget.available} s available · {reserved} s reserved</span>
      </div>}
      {budget.available === 0 ? <div className="airtime-warn" role="status">No airtime left. Reduce reserve or raise the limit.</div>
        : seconds != null && bytes != null && <>
        <div className="airtime-track" aria-hidden="true">
          <div style={{ width: Math.min(100, 100 * planned(bytes) / Number(limit)) + "%", background: over ? "var(--warn)" : "var(--ok)" }} />
        </div>
        <div className="airtime-row" role="status">
          <strong className={over ? "airtime-warn" : "airtime-ok"}>
            {over ? "Over by " + duration(planned(bytes) - Number(limit)) : "Within limit"}
          </strong>
          <span title={budget.capacity.toLocaleString() + " bytes"}>
            {adjusted && bytesLabel(budget.nominalCapacity) + " nominal → "}{bytesLabel(budget.capacity)} limit
          </span>
        </div>
      </>}
    </>}
    {area && budget && budget.capacity > 0 && <div className="smart-plan" data-help="optimizer">
      <label>Smart fit
        <select aria-label="Optimization priority" className="chrome-select" value={priority}
          onChange={e => setPriority(e.target.value as Priority)}>
          <option value="balanced">Balanced</option>
          <option value="area">Keep full area</option>
          <option value="detail">Keep detail</option>
          <option value="hours">Keep all hours</option>
        </select>
      </label>
      {plan ? <>
        <div>{shapeLabel(plan)} · ≈ {bytesLabel(plan.bytes)} · {duration(planned(plan.bytes))}</div>
        {plan.span < 100 ? <div className="airtime-warn">Crop around center to ~{plan.span}% of each span<br/>
          {plan.area.lat_min}° to {plan.area.lat_max}° lat · {plan.area.lon_min}° to {plan.area.lon_max}° lon</div>
          : <small>Full area · All selected fields</small>}
        {key(plan.resolution, plan.hours, plan.area) === key(resolution, hours)
          ? <strong className="airtime-ok">Current request is the best fit</strong>
          : <button className="chrome-btn" onClick={() => apply(plan)}>{plan.span === 100 ? "Apply best fit" : "Apply cropped request"}</button>}
      </> : <div className="airtime-warn">No fit. Allow a smaller area, fewer fields or more time.</div>}
    </div>}
    {over && budget && budget.available > 0 && (options.length ? <details className="airtime-options">
      <summary>Fit to limit · {options.length} {options.length === 1 ? "option" : "options"}</summary>
      <div>Keep area and fields. Choose a grid and forecast hours.</div>
      {options.map(option => <div key={option.resolution} className="airtime-row">
        <span>{shapeLabel(option)}<br />≈ {bytesLabel(option.bytes)} · {duration(planned(option.bytes))}</span>
        <button type="button" className="chrome-btn" aria-label={"Apply " + shapeLabel(option)}
          onClick={() => apply(option)}>Apply</button>
      </div>)}
    </details> : <span>Try a smaller area, fewer fields or a longer limit.</span>)}
    {undo && <button type="button" className="chrome-btn airtime-restore" onClick={() => {
      setPrevious(null);
      onApply(undo.resolution, undo.hours, undo.area);
    }}>Restore area · {shapeLabel(undo)}</button>}
    {wireSeconds != null && wireBytes != null && <div className="airtime-row airtime-wire">
      <strong>WX2 frame</strong><span>{wireBytes.toLocaleString()} B · ≈ {duration(wireSeconds)} nominal</span>
      {adjusted && budget && <span className={wireBytes > budget.capacity ? "airtime-warn" : "airtime-ok"}>
        {duration(planned(wireBytes))} planned · {wireBytes > budget.capacity ? "Over limit" : "Within limit"}
      </span>}
    </div>}
    <small>{seconds != null && estimate?.ny != null && estimate.ny > 0 && estimate.nx != null && estimate.nx > 0 && <>{estimate.ny}×{estimate.nx} · </>}
      {adjusted ? "Planned times include the reserve once per transfer." : "Nominal times exclude setup, overhead and retries."}</small>
  </section>;
}
