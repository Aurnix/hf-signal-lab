import { useEffect, useMemo, useState } from "react";
import type maplibregl from "maplibre-gl";
import { RefreshCw } from "lucide-react";
import type { SavedLocation, UnitSystem } from "../types";
import { fmtBaro, fmtSpeed, fmtTemp } from "../units";
import { historyFrames, labelLocations, readArchive, type Archive } from "../mapHistory";
import { normalizeLon, utc } from "../mapForecast";
import "./mapHistory.css";

const cacheKey = "skywave.metar-history.v1";
type Item = { key: string; data: Archive };
function saved(): Item[] {
  try {
    const items = JSON.parse(localStorage.getItem(cacheKey) || "[]");
    return Array.isArray(items) ? items.filter(i => typeof i?.key === "string").slice(0, 4) : [];
  } catch { return []; }
}

export function useMapHistory(location: SavedLocation, packet: boolean, hour: number) {
  const key = [location.id, location.lat, location.lon, location.icao].join("/");
  const [session, setSession] = useState<{ key: string; stations: string[]; fetch: boolean } | null>(null);
  const [loaded, setLoaded] = useState<Item | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [station, setStation] = useState("");
  const active = !packet && session?.key === key;
  const archive = active && loaded?.key === key ? loaded.data : null;
  const frames = useMemo(() => archive ? historyFrames(archive) : [], [archive]);
  const frame = frames.find(f => f.hour === hour);
  const stations = useMemo(() => [...new Set([...(session?.stations ?? []),
    ...frames.flatMap(f => f.reports.map(r => r.icao))])], [session, frames]);
  const current = station || stations[0] || "";
  const report = frame?.reports.find(r => r.icao === current);
  useEffect(() => {
    setSession(null);
    setLoaded(null);
    setStation("");
  }, [key, packet]);

  useEffect(() => {
    if (!session || !active) return;
    const controller = new AbortController();
    const cached = readArchive(saved().find(item => item.key === key)?.data, Date.now());
    if (cached) setLoaded({ key, data: cached });
    setBusy(false);
    if (!session.fetch || !session.stations.length) {
      setNotice(cached ? "Saved in browser" : !session.stations.length ? "No nearby station IDs" : "No saved reports");
      return;
    }
    setBusy(true);
    setNotice(cached ? "Updating saved reports…" : "Loading METARs…");
    async function load(ids: string[]) {
      try {
        const response = await fetch("/api/history/metar?ids=" + ids.join(","), { signal: controller.signal });
        if (!response.ok) throw Error();
        const next = readArchive(await response.json(), Date.now());
        if (controller.signal.aborted) return;
        if (!next || !historyFrames(next).some(f => f.reports.length)) {
          setNotice(cached ? "No new reports · saved" : "No past reports");
          return;
        }
        const item = { key, data: next };
        setLoaded(item);
        setNotice("AviationWeather");
        try {
          localStorage.setItem(cacheKey, JSON.stringify([item, ...saved().filter(i => i.key !== key).slice(0, 3)]));
        } catch { setNotice("AviationWeather · unsaved"); }
      } catch {
        if (!controller.signal.aborted) setNotice(cached ? "Offline · saved reports" : "History unavailable");
      } finally {
        if (!controller.signal.aborted) setBusy(false);
      }
    }
    void load(session.stations);
    return () => controller.abort();
  }, [session, key, active]);

  return {
    active, busy: active && busy, archive, notice, frames, frame, current, report, stations, setStation,
    open(ids: string[], online: boolean) { setStation(""); setSession({ key, stations: ids, fetch: online }); },
    close() { setSession(null); setBusy(false); setLoaded(null); },
  };
}

export type Replay = ReturnType<typeof useMapHistory>;

export function ReplayMap({ replay, map, units, top }: {
  replay: Replay; map: maplibregl.Map; units: UnitSystem; top: number;
}) {
  const [, redraw] = useState(0);
  useEffect(() => {
    const update = () => redraw(n => n + 1);
    map.on("move", update);
    map.on("resize", update);
    return () => { map.off("move", update); map.off("resize", update); };
  }, [map]);
  if (!replay.frame?.reports.length) return <div className="history-empty" role="status">
    {replay.archive ? "No observations in this hour" : replay.notice}
  </div>;
  const reports = [...replay.frame.reports].sort((a,b) =>
    Number(b.icao === replay.current) - Number(a.icao === replay.current));
  const center = map.getCenter().lng;
  const points = reports.map(r => map.project([center + normalizeLon(r.lon - center), r.lat]));
  const { clientWidth, clientHeight } = map.getContainer();
  const labels = labelLocations(points, clientWidth, clientHeight, top);
  return <div className="history-overlay">
    <svg width="100%" height="100%" aria-hidden="true">
      {points.map(({x,y},i) => <g key={reports[i].icao}>
        {labels[i] && <line x1={x} y1={y} x2={labels[i].x} y2={labels[i].y} stroke="var(--accent)" />}
        <circle cx={x} cy={y} r={4} fill="var(--accent)" stroke="var(--bar)" />
      </g>)}
    </svg>
    {!labels.some(Boolean) && <div className="history-empty">Pan or recenter to see stations</div>}
    {reports.map((r,i) => {
      const label = labels[i];
      return label && <button key={r.icao} className="history-pin" style={{ left: label.x, top: label.y }}
        title={"Observed " + utc(r.time * 1000)} aria-pressed={replay.current === r.icao}
        onClick={() => replay.setStation(r.icao)}>
        <strong>{r.icao}</strong> {fmtTemp(null, r.temp_c, units)}
        <small>{fmtSpeed(r.wind_kt, units)} · {utc(r.time * 1000, false)}</small>
      </button>;
    })}
  </div>;
}

export function HistoryStatus({ replay, refresh, enabled }: {
  replay: Replay; refresh: () => void; enabled: boolean;
}) {
  return <div className="map-buttons history-status">
    <button onClick={refresh} disabled={replay.busy || !enabled}
      title="Fetch 24 hours of METAR observations from AviationWeather and save in this browser"
      aria-label="Refresh online METAR history"><RefreshCw className={replay.busy ? "spin" : ""} />
      {replay.notice}</button>
    {replay.archive && <span title="Retrieved UTC">{new Date(replay.archive.fetched_at * 1000).toISOString().slice(0, 10)}</span>}
  </div>;
}

export function HistoryReadout({ replay, units }: { replay: Replay; units: UnitSystem }) {
  const r = replay.report;
  return <>
    {!!replay.stations.length && <select aria-label="Historical METAR station" value={replay.current}
      onChange={event => replay.setStation(event.target.value)}>
      {replay.stations.map(id => <option key={id} value={id}>{id}</option>)}
    </select>}
    {r ? <>
      <b>Observed {utc(r.time * 1000, false)}</b>
      <span>{fmtTemp(null, r.temp_c, units)}</span>
      <span>Wind {fmtSpeed(r.wind_kt, units)}</span>
      {r.slp_hpa != null && <span>MSLP {fmtBaro(r.slp_hpa, null, units)}</span>}
    </> : <span>{replay.archive ? "No station report this hour" : replay.notice}</span>}
    <span className="map-hint">Latest METAR per UTC hour · Map only</span>
  </>;
}
