import { useEffect, useState } from "react";
import { ClipboardCheck } from "lucide-react";
import { alertStatus, effectiveState, packetLabel, simulatedPws } from "../feeds";
import { HOUR, utc } from "../mapForecast";
import { currentReview, homeKey, inspectRun, newReview, restoreReview, stagesRegional, tasks, windows, type Review, type WindowHours } from "../mission";
import type { DashboardPayload, OfflineReadiness, SavedLocation } from "../types";
import "./mission.css";

interface Props {
  inventory: OfflineReadiness | null;
  home: SavedLocation;
  dashboard: DashboardPayload | null;
  now: number;
  busy: boolean;
  error: boolean;
  jump: () => void;
}

const key = "hf-signal-lab.departure.v1";

function RunLine({ name, result }: { name: string; result: ReturnType<typeof inspectRun> }) {
  const { state, age, stamp, lead, missing, end } = result;
  return <div className="mission-run">
    <div><strong>{name}</strong>
      <b data-warning={state !== "Frames on disk"}>{state}</b></div>
    {Number.isFinite(stamp) && <p>{utc(stamp)}{Number.isFinite(age) &&
      <> · {Math.floor(age)}h {Math.floor(age * 60) % 60}m old</>}</p>}
    {!!lead.length && <>
      <p>{lead.length - missing.length}/{lead.length} frames · target through {utc(end)}</p>
      <div className="mission-leads">{lead.map(h => <span key={h} data-warning={missing.includes(h)}
        title={utc(stamp + h * HOUR)}>{missing.includes(h) ? "×" : "✓"} +{h}h</span>)}</div>
    </>}
  </div>;
}

function homeStatus(data: DashboardPayload | null, home: SavedLocation, now: number) {
  if (!data) return "Home observations unknown. Check the weather sources.";
  if (data.hf_rx_meta?.active) return packetLabel(data.hf_rx_meta) + " · Viewing " + data.location.grid +
    ". Return to live to check Home conditions.";
  if (data.location.id !== home.id) return "Viewing a different station. Check Home conditions.";
  if (simulatedPws(data)) return "Simulated Home readings. Review the PWS setup.";
  const surface = effectiveState(data.weather.health?.surface, now);
  const alerts = alertStatus(data, now);
  return "Home surface " + surface + " · " + (alerts.label === "REGIONAL" ? "Alert coverage unavailable" : "Alerts " + alerts.label);
}

export function MissionChecklist({ inventory, home, dashboard, now, busy, error, jump }: Props) {
  const id = homeKey(home);
  const [saved, setSaved] = useState(() => {
    try { return restoreReview(sessionStorage.getItem(key), id); }
    catch { return newReview(id); }
  });
  const [volatile, setVolatile] = useState(false);
  const { hours } = saved;
  const gfs = inspectRun("gfs", inventory, now, hours);
  const regional = stagesRegional(home);
  const hrrr = inspectRun("hrrr", inventory, now, hours);
  const run = JSON.stringify([gfs.stamp, gfs.lead, gfs.missing, regional && hrrr.stamp, regional && hrrr.missing]);
  const review = currentReview(saved, run, now);
  const { checked } = review;
  function save(next: Review) {
    setSaved(next);
    try { sessionStorage.setItem(key, JSON.stringify(next)); setVolatile(false); }
    catch { setVolatile(true); }
  }
  useEffect(() => {
    // Ignore provisional snapshots during refresh, then retire invalid checks
    // so reverting to an earlier forecast cannot silently revive them.
    if (!busy && !error && saved.checked.length && !checked.length) save(newReview(id, hours));
  }, [busy, error, checked.length, saved.checked.length, id, hours]);
  function toggle(i: number) {
    save({ ...review, run, started: review.started || now,
      checked: checked.includes(i) ? checked.filter(v => v !== i) : [...checked, i] });
  }
  const state = busy ? "Checking files…" : error ? "Scan failed" : "GFS · " + gfs.state;
  const hint = gfs.state === "Missing frames" ? "Select missing leads in the GFS card to retry."
    : gfs.state === "Future run" ? "Check the device clock and run time."
    : gfs.state === "Unknown run" ? "Re-scan using a backend with per-run inventory."
    : gfs.state === "Frames on disk" ? "Open the forecast frames to verify they render."
    : "Pre-stage an updated run while connected.";
  return <details className="mission" data-help="mission">
    <summary>
      <span><ClipboardCheck size={15} aria-hidden/>Mission checklist</span>
      <span>Home {home.grid} · next {hours}h</span>
      <b data-warning={busy || error || gfs.state !== "Frames on disk"}>{state}</b>
      <span>{checked.length}/{tasks.length} manual checks</span>
    </summary>
    <div className="mission-body">
      <div className="mission-top">
        <div><strong>{home.name}</strong> · {home.lat.toFixed(3)}°, {home.lon.toFixed(3)}°
          <p>{homeStatus(dashboard, home, now)}</p>
        </div>
        <label>From now
          <select className="chrome-select" value={hours} aria-label="Time away from connectivity"
            onChange={e => save(newReview(id, Number(e.target.value) as WindowHours))}>
            {windows.map(h => <option key={h} value={h}>{h} hours</option>)}
          </select> to {utc(now + hours * HOUR)}
        </label>
      </div>
      <div className="mission-grid">
        <section aria-label="Forecast files for the mission">
          {busy || error ? <p role="status">{busy ? "Checking the local inventory…" : "Inventory unavailable. Re-scan the cache below."}</p>
            : <>
              <RunLine name="GFS · global" result={gfs} />
              {regional ? <RunLine name="HRRR · optional" result={hrrr} />
                : <p>Home is outside the HRRR staging area.</p>}
              <p>{hint}</p>
            </>}
          <button className="chrome-btn" type="button" onClick={jump}>Review cache &amp; downloads ↓</button>
        </section>
        <section aria-label="Manual departure checks">
          <div className="mission-top"><strong>Confirm in person</strong>
            <button className="chrome-btn" type="button" disabled={!checked.length}
              onClick={() => save(newReview(id, hours))}>Reset checks</button></div>
          {tasks.map((task, i) => <label key={task} className="mission-task">
            <input type="checkbox" checked={checked.includes(i)} onChange={() => toggle(i)} disabled={busy || error} />
            <span>{task}</span>
          </label>)}
          <p>{volatile ? "Storage unavailable. Checks last until this panel closes." :
            "Checks last up to 6h in this tab. Changing Home, duration or forecast files starts a new review."}</p>
        </section>
      </div>
      <p>GFS includes +0h for restart and discrete frames through the next step. Review flags start at 12h for GFS and 6h for HRRR.
        Use Layers → Offline base to test the map. File counts cannot confirm usable coverage, current alerts or a radio link.</p>
    </div>
  </details>;
}
