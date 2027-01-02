import { useState } from "react";
import { Bookmark, Check, Copy, MapPin, X } from "lucide-react";
import { fmtBaro, fmtDistance, fmtTemp, fmtWind } from "../units";
import { chartTime, utc } from "../mapForecast";
import type { SynopticPayload, UnitSystem } from "../types";

type Reading = {
  coords: string;
  grid: string;
  distKm: number;
  bearingDeg: number;
  bearingCard: string;
  nearest: { km: number; barb: SynopticPayload["wind_barbs"][number] } | null;
  observation: { km: number; metar: SynopticPayload["metar_pins"][number] } | null;
};
interface Props {
  readout: Reading;
  unit: UnitSystem;
  from: string;
  point: { lat: number; lon: number };
  grid: SynopticPayload | null;
  source: string;
  radar?: string;
  pending: boolean;
  error: string;
  onSave: (name: string) => Promise<void>;
  onWaypoint: () => void;
  onClose: () => void;
}

export function MapInspector({ readout, point, grid, source, radar, unit, from, pending, error, onSave, onWaypoint, onClose }: Props) {
  const [label, setLabel] = useState("Map " + readout.grid);
  const [naming, setNaming] = useState(false);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const { nearest, observation } = readout;
  const b = nearest?.barb;
  const raw = point.lat.toFixed(5) + ", " + point.lon.toFixed(5);
  const save = async () => {
    if (!label.trim() || busy) return;
    setBusy(true);
    try {
      await onSave(label.trim());
      setSaved(true);
      setNaming(false);
      setStatus("Saved to directory. Home unchanged.");
    } catch { setStatus("Could not save this location. Try again."); }
    finally { setBusy(false); }
  };
  const copy = async () => {
    try { await navigator.clipboard.writeText(raw); setStatus("Coordinates copied"); }
    catch { setStatus(raw); }
  };

  return <section aria-label="Point inspector" className="map-sheet point-sheet">
    <header><strong>{readout.grid} · {readout.coords}</strong>
      <button aria-label="Close point inspector" onClick={onClose}><X /></button></header>
    <div className="point-meta">{fmtDistance(readout.distKm, unit, 0)} from {from} · {readout.bearingDeg}° {readout.bearingCard}</div>
    <div className="point-data">
      <div className="point-source"><strong>{source}</strong>
        {grid?.valid_time && <span>Valid {utc(chartTime(grid.valid_time))}</span>}
      </div>
      {b && nearest ? <>
        <div className="point-values">
          <span><small>Air temp</small>{fmtTemp(b.temp_f, b.temp_c, unit)}</span>
          <span><small>MSLP</small>{fmtBaro(b.pressure_hpa, null, unit)}</span>
          <span><small>Wind</small>{fmtWind(Math.round(b.dir_deg) + "°", b.speed_kt, null, null, null, unit)}</span>
        </div>
        <span>Nearest grid sample · {fmtDistance(nearest.km, unit)} away</span>
      </> : <span>{error || (pending ? "Loading grid…" : "No grid coverage here")}</span>}
      {radar && <div className="point-obs">{radar}</div>}
      {observation && <div className="point-obs" title={observation.metar.raw}>
        METAR {observation.metar.icao} · {fmtDistance(observation.km, unit, 0)} · {observation.metar.flt_cat} · {fmtTemp(observation.metar.temp_f, observation.metar.temp_c, unit)}
      </div>}
    </div>
    <div className="point-actions">
      <button onClick={copy}><Copy /> Copy</button>
      <button onClick={onWaypoint}><MapPin /> Waypoint</button>
      <button disabled={busy || saved} aria-expanded={naming} onClick={() => setNaming(!naming)}>
        {saved ? <Check /> : <Bookmark />}{saved ? "Saved" : "Save QTH"}
      </button>
    </div>
    {naming && <form onSubmit={e => { e.preventDefault(); void save(); }}>
      <input className="input-field" aria-label="Saved location name" autoFocus required maxLength={64}
        value={label} onChange={e => setLabel(e.target.value)} />
      <button type="submit" disabled={busy || !label.trim()}>{busy ? "Saving…" : "Save"}</button>
      <small>Add to the directory without switching home.</small>
    </form>}
    {status && <div role="status">{status}</div>}
  </section>;
}
