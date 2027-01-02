import { useEffect, useState } from "react";
import { api } from "../api";
import { effectiveState } from "../feeds";
import { fmtSagerSpeed } from "../units";
import type { MapProbe, UnitSystem, WeatherSnapshot } from "../types";

type PointReply = Awaited<ReturnType<typeof api.sagerPoint>>;

function usePointForecast(probe: MapProbe | null, model: string) {
  const [reply, setReply] = useState<{ point: MapProbe; model: string; data: PointReply | null } | null>(null);
  useEffect(() => {
    if (!probe) {
      setReply(null);
      return;
    }
    const point = probe;
    const controller = new AbortController();
    // A second map click or closing the inspector cancels the preceding request.
    let timer = window.setTimeout(refresh, 200);
    async function refresh() {
      const data = await api.sagerPoint(point.lat, point.lon, model, controller.signal).catch(() => null);
      if (controller.signal.aborted) return;
      setReply({ point, model, data });
      const expires = Date.parse(data?.health.expires_at ?? "");
      const delay = Number.isFinite(expires) ? Math.max(15000, expires - Date.now() + 1000) : 60000;
      timer = window.setTimeout(refresh, delay);
    }
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [probe, model]);
  return reply && reply.point === probe && reply.model === model ? reply.data : undefined;
}

interface Props {
  qth: MapProbe;
  probe: MapProbe | null;
  dashboard: WeatherSnapshot | null;
  model: string;
  units: UnitSystem;
  offline: boolean;
  syncFailed: boolean;
  now: number;
}

export function SagerPanel({ qth, probe, dashboard, model, units, offline, syncFailed, now }: Props) {
  const target = probe ?? qth;
  const packet = !!dashboard?.hf_rx_meta?.active;
  const outside = target.lat <= 25;
  const point = usePointForecast(packet || offline || outside ? null : probe, model);
  const forecast = probe ? point?.forecast : dashboard?.weather.sager;
  const health = probe ? point?.health : dashboard?.weather.health?.model;
  const state = effectiveState(health, now);
  const note = packet ? "Six-hour history isn’t included in this packet."
    : outside ? "Sager covers locations north of 25°N."
    : probe && offline ? "Point forecasts need an online map."
    : !probe && syncFailed ? "Station update failed. Refresh to retry."
    : (probe ? point === undefined : !dashboard) ? "Loading forecast…"
    : state === "stale" ? "Waiting for fresh model data."
    : state !== "fresh" ? "Weather data unavailable."
    : !forecast ? "Six hours of wind and pressure history required." : null;
  const source = forecast && !note
    ? "Based on Open-Meteo conditions at " + new Date(forecast.as_of).toUTCString() +
      " and the previous six hours. Independent of the map forecast hour."
    : undefined;

  return <section className="panel sager-panel" aria-label="Sager forecast">
    <div className="panel-head" title={source}>
      <span>Sager forecast · 12–24 h</span>
      <span className="pill info" title={probe ? "Close the point inspector to return to the QTH" : "Viewed location"}>
        {probe ? "MAP" : "QTH"} · {target.grid}
      </span>
    </div>
    <div className="panel-body tight" role="status" aria-atomic="true">
      {note || !forecast ? <div className="sager-note">{note}</div> : <>
        <div className="kv-row"><span className="kv-label">Outlook</span>
          <span className="kv-val">{forecast.outlook}</span></div>
        <div className="kv-row"><span className="kv-label">Wind</span>
          <span className="kv-val">{forecast.wind}</span></div>
        <div className="kv-row"><span className="kv-label">Speed</span>
          <span className="kv-val">{fmtSagerSpeed(forecast.speed, units)}</span></div>
      </>}
    </div>
  </section>;
}
