import { useRef } from "react";
import type { WeatherSnapshot } from "../types";
import { effectiveState, feedRows, feedSummary } from "../feeds";

const names: Record<string, string> = {
  waves: "Waves", surface: "Surface", model: "Weather model", forecast: "Forecast", alerts: "Advisories",
  aviation: "Aviation", air: "Air quality", pws: "Local station", sfi: "Solar flux", kp: "Planetary Kp",
  xray: "X-ray", wind: "Solar wind", mag: "Magnetic field", sunspots: "Sunspots", scales: "NOAA scales",
};

function utc(value?: string | null) {
  const time = Date.parse(value ?? "");
  return Number.isFinite(time) ? new Date(time).toISOString().slice(0, 16).replace("T", " ") + "Z" : "—";
}

export function FeedStatus({ data, now, failed, loading, retry, prefix }: {
  prefix?: string;
  data: WeatherSnapshot | null; now: number; failed: boolean; loading: boolean; retry: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const label = feedSummary(data, failed, now);
  const packet = data?.hf_rx_meta;
  const tone = label === "LIVE" ? "ok" : "warn";
  return (
    <>
      <button type="button" className={`pill freshness-pill ${tone}`} onClick={() => ref.current?.showModal()}
        title="Inspect feed status, source and last successful retrieval" aria-haspopup="dialog">
        <span className={`freshness-dot ${tone}`} />{prefix}{label}
      </button>
      <dialog className="source-dialog" ref={ref} aria-label="Feed status">
        <div className="panel-head">
          <span>FEED STATUS · {data?.location.name} · {label}</span>
          <button type="button" className="chrome-btn" onClick={() => ref.current?.close()}>Close</button>
        </div>
        <div className="panel-body">
          {failed && <p role="alert">Refresh failed. Showing the previous response.</p>}
          {packet ? (
            <p>{packet.mode} · {packet.from_callsign} · {data?.location.grid}<br />
              Packet time {utc(data?.weather.fetched_at)} · Received {utc(packet.received_at)}<br />
              {packet.wire_bytes} bytes · CRC {packet.crc32_hex}. Internet refresh is paused.</p>
          ) : data ? (
            <>
              <table>
                <thead><tr><th>Product</th><th>Source</th><th>Status</th><th>Retrieved UTC</th><th>Observed UTC</th></tr></thead>
                <tbody>{feedRows(data).map(([key, h]) => {
                  const state = effectiveState(h, now);
                  return <tr key={key}><td>{names[key] ?? key}</td><td>{h.origin}</td>
                    <td data-state={state}>{state}</td><td>{utc(h.received_at)}</td><td>{utc(h.observed_at)}</td></tr>;
                })}</tbody>
              </table>
              {loading && !data.wx_bundle ? <p>Loading map, marine and space weather data…</p> :
                <p>Map · {data.synoptic?.model_tier ?? "Unavailable"} · {data.synoptic?.grid_state ?? (data.synoptic ? "model grid" : "unavailable")}</p>}
              <p>Retrieval time records a successful fetch. Observation time appears when supplied.
                Stale values may come from cache. Missing readings display as —.</p>
            </>
          ) : <p>Waiting for the first response.</p>}
          {!packet && <button className="btn-primary" type="button" disabled={loading} onClick={retry}>
            {loading ? "Syncing…" : "Refresh feeds"}
          </button>}
        </div>
      </dialog>
    </>
  );
}
