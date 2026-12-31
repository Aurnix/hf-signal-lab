import React, { useState } from "react";
import { AlertTriangle, FileText, Plus, Radio, Tv } from "lucide-react";
import { fmtBaro, fmtFreqMHz, fmtTemp, fmtVis, fmtWind } from "../api";
import type {
  AppConfig,
  DashboardPayload,
  HFStation,
  MapLayerFlags,
  SavedLocation,
  UnitSystem,
  WeatherAlert,
} from "../types";
import { MeteogramPanel } from "./MeteogramPanel";
import { SynopticMap } from "./SynopticMap";

interface Props {
  config: AppConfig;
  activeLocation: SavedLocation;
  activeStation: HFStation;
  stations: HFStation[];
  dashboard: DashboardPayload | null;
  units: UnitSystem;
  layers: MapLayerFlags;
  onToggleLayer: (k: keyof MapLayerFlags) => void;
  onSelectLocation: (locId: string) => void;
  onSelectStation: (station: HFStation) => void;
  onStepFreq: (deltaHz: number) => void;
  onChangeBw: (bwHz: number) => void;
  onOpenLocations: () => void;
  onOpenX6100Preview: () => void;
  onInspectPayload: (title: string, content: string) => void;
  bwHz: number;
}

function srcBadge(src: string | undefined): { label: string; cls: string } {
  if (!src) return { label: "MODEL", cls: "" };
  if (src.startsWith("PWS:")) return { label: "PWS", cls: "pws" };
  if (src.startsWith("METAR:")) return { label: src.replace("METAR:", ""), cls: "metar" };
  return { label: "MODEL", cls: "" };
}

export const WeatherView: React.FC<Props> = ({
  config,
  activeLocation,
  activeStation,
  stations,
  dashboard,
  units,
  layers,
  onToggleLayer,
  onSelectLocation,
  onSelectStation,
  onStepFreq,
  onChangeBw,
  onOpenLocations,
  onOpenX6100Preview,
  onInspectPayload,
  bwHz,
}) => {
  const [leftTab, setLeftTab] = useState<"locations" | "stations">("locations");
  const [rfGain, setRfGain] = useState(14); // 0..18 LEDs
  const [vol, setVol] = useState(11);
  const [agc, setAgc] = useState("FAST");
  const [nrOn, setNrOn] = useState(true);
  const [nbOn, setNbOn] = useState(false);

  const cur = dashboard?.weather.current;
  const metar = dashboard?.weather.metar;
  const aqi = dashboard?.weather.aqi;
  const alerts: WeatherAlert[] = dashboard?.weather.alerts ?? [];
  const swx = dashboard?.space_weather;
  const bundle = dashboard?.wx_bundle;

  const coreBands = (swx?.propagation.bands ?? []).filter((b) =>
    ["80m", "40m", "30m", "20m", "15m", "10m"].includes(b.band)
  );

  // Live Feed / Decode Queue artifacts (real payloads inspectable on click!)
  const queueItems = [
    {
      name: `METAR_${metar?.icao || activeLocation.icao || "OBS"}_LIVE.txt`,
      tag: metar ? "METAR" : "MODEL",
      tone: "ok",
      detail: metar ? `${metar.flight_cat} · ${metar.raw_metar.slice(0, 26)}…` : "Open-Meteo Surface",
      payload: metar
        ? `${metar.raw_metar}\n\n${metar.raw_taf || "(No TAF available)"}`
        : JSON.stringify(cur ?? {}, null, 2),
    },
    {
      name: `SYNOPTIC_${activeLocation.grid}_GRID.json`,
      tag: `${dashboard?.synoptic?.isobars.length ?? 0} ISO`,
      tone: "info",
      detail: `${dashboard?.synoptic?.wind_barbs.length ?? 0} barbs · ${
        dashboard?.synoptic?.centers.length ?? 0
      } H/L`,
      payload: JSON.stringify(
        {
          pressure_range: dashboard?.synoptic?.pressure_range,
          centers: dashboard?.synoptic?.centers,
          fronts: dashboard?.synoptic?.fronts,
          metar_count: dashboard?.synoptic?.metar_pins.length,
        },
        null,
        2
      ),
    },
    {
      name: `WX_BUNDLE_V1_L4.cbor`,
      tag: bundle ? `${bundle.metrics.effective_ratio}x` : "—",
      tone: "ok",
      detail: bundle
        ? `${bundle.metrics.fireball_l4_est_bytes} B est · TX ${bundle.metrics.hf_tx_time_s_4kbps}s`
        : "Encoding...",
      payload: JSON.stringify(bundle ?? {}, null, 2),
    },
    {
      name: `SWPC_SOLAR_${swx?.xray_class || "XRAY"}.json`,
      tag: swx ? `SFI ${Math.round(swx.sfi)}` : "SYNC",
      tone: swx && swx.kp >= 5 ? "err" : swx && swx.kp >= 4 ? "warn" : "ok",
      detail: swx ? `Kp ${swx.kp} · MUF ${swx.propagation.muf_mhz} MHz` : "NOAA SWPC",
      payload: JSON.stringify(swx ?? {}, null, 2),
    },
  ];

  const kpTone = !swx ? "" : swx.kp >= 5 ? "err" : swx.kp >= 4 ? "warn" : "ok";

  return (
    <div className="grid-3col">
      {/* LEFT RAIL: Locations / HF Stations + RF Controls + Decode Queue */}
      <div className="col-stack">
        {/* Saved Locations / HF Station Selector */}
        <div className="panel" style={{ flex: 1.15 }}>
          <div className="panel-head">
            <div className="bracket-bar">
              <button
                className={`bracket-btn ${leftTab === "locations" ? "active" : ""}`}
                onClick={() => setLeftTab("locations")}
              >
                [QTH LOCATIONS]
              </button>
              <button
                className={`bracket-btn ${leftTab === "stations" ? "active" : ""}`}
                onClick={() => setLeftTab("stations")}
              >
                [HF STATIONS]
              </button>
            </div>
            {leftTab === "locations" && (
              <button
                className="bracket-btn ok-active"
                onClick={onOpenLocations}
                title="Add any City, Maidenhead Grid, ICAO, or Coordinates"
                style={{ display: "inline-flex", alignItems: "center", gap: 2 }}
              >
                <Plus size={10} />
                ADD
              </button>
            )}
          </div>

          <div className="panel-body tight">
            {leftTab === "locations"
              ? config.locations.map((loc) => {
                  const isActive = loc.id === activeLocation.id;
                  return (
                    <div
                      key={loc.id}
                      className={`list-row ${isActive ? "active" : ""}`}
                      onClick={() => onSelectLocation(loc.id)}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div className="list-title">{loc.name}</div>
                        <div className="list-sub">
                          {loc.grid} · {loc.icao || "AUTO-METAR"} ·{" "}
                          {loc.lat.toFixed(2)}, {loc.lon.toFixed(2)}
                        </div>
                      </div>
                      <span className={`pill ${isActive ? "ok" : ""}`}>
                        {isActive ? "ACTIVE" : "QTH"}
                      </span>
                    </div>
                  );
                })
              : stations.map((st) => {
                  const isActive = st.id === activeStation.id;
                  return (
                    <div
                      key={st.id}
                      className={`list-row ${isActive ? "active" : ""}`}
                      onClick={() => onSelectStation(st)}
                      title={st.notes}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div className="list-title">{st.name}</div>
                        <div className="list-sub">
                          {(st.freq_hz / 1e6).toFixed(4)} MHz · {st.service}
                        </div>
                      </div>
                      <span
                        className={`pill ${
                          isActive ? "ok" : st.status === "STANDBY" ? "info" : ""
                        }`}
                      >
                        {isActive ? "ACTIVE" : st.status}
                      </span>
                    </div>
                  );
                })}
          </div>
        </div>

        {/* RF & RX Controls (Simulated — Phase 2 Rigctld Ready) */}
        <div className="panel" style={{ flex: 0.92 }}>
          <div className="panel-head">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
              <Radio size={11} />
              RF &amp; RX CONTROLS
            </span>
            <span style={{ color: "var(--warn)", fontSize: 9.5 }}>SIM</span>
          </div>
          <div className="panel-body tight" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 4 }}>
              <span style={{ fontSize: 15, fontWeight: 700, color: "var(--vfo)" }}>
                {fmtFreqMHz(activeStation.freq_hz)}
              </span>
              <div style={{ display: "flex", gap: 3 }}>
                <button className="bracket-btn" onClick={() => onStepFreq(-1000)} title="-1 kHz">
                  -1k
                </button>
                <button className="bracket-btn" onClick={() => onStepFreq(1000)} title="+1 kHz">
                  +1k
                </button>
              </div>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 5 }}>
              <div>
                <div style={{ fontSize: 9.5, color: "var(--text-dim)", marginBottom: 2 }}>FILTER BW</div>
                <select
                  className="chrome-select"
                  style={{ width: "100%" }}
                  value={bwHz}
                  onChange={(e) => onChangeBw(Number(e.target.value))}
                >
                  <option value={500}>500 Hz (CW/RTTY)</option>
                  <option value={1200}>1.2 kHz (NARROW)</option>
                  <option value={2400}>2.4 kHz (DATA)</option>
                  <option value={3000}>3.0 kHz (WIDE)</option>
                </select>
              </div>
              <div>
                <div style={{ fontSize: 9.5, color: "var(--text-dim)", marginBottom: 2 }}>AGC / DSP</div>
                <div style={{ display: "flex", gap: 3 }}>
                  <button
                    className="bracket-btn active"
                    style={{ flex: 1 }}
                    onClick={() => setAgc(agc === "FAST" ? "SLOW" : agc === "SLOW" ? "MED" : "FAST")}
                  >
                    {agc}
                  </button>
                  <button
                    className={`bracket-btn ${nrOn ? "ok-active" : ""}`}
                    onClick={() => setNrOn((v) => !v)}
                  >
                    NR
                  </button>
                  <button
                    className={`bracket-btn ${nbOn ? "active" : ""}`}
                    onClick={() => setNbOn((v) => !v)}
                  >
                    NB
                  </button>
                </div>
              </div>
            </div>

            <div>
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 10, color: "var(--text-dim)" }}>
                <span>RF GAIN</span>
                <span style={{ color: "var(--text-value)" }}>{Math.round((rfGain / 18) * 100)}%</span>
              </div>
              <div className="led-bar">
                {Array.from({ length: 18 }).map((_, i) => (
                  <div
                    key={i}
                    className={`led-cell ${i < rfGain ? "on" : ""} ${
                      i >= 15 ? "err" : i >= 12 ? "warn" : ""
                    }`}
                    onClick={() => setRfGain(i + 1)}
                  />
                ))}
              </div>
            </div>

            <div>
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 10, color: "var(--text-dim)" }}>
                <span>AF VOLUME</span>
                <span style={{ color: "var(--text-value)" }}>{Math.round((vol / 18) * 100)}%</span>
              </div>
              <div className="led-bar">
                {Array.from({ length: 18 }).map((_, i) => (
                  <div
                    key={i}
                    className={`led-cell ${i < vol ? "on" : ""}`}
                    onClick={() => setVol(i + 1)}
                  />
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* Live Feed & Decode Queue */}
        <div className="panel" style={{ flex: 0.93 }}>
          <div className="panel-head">
            <span>DECODE &amp; SYNC QUEUE</span>
            <span style={{ color: "var(--ok)" }}>LIVE</span>
          </div>
          <div className="panel-body tight">
            {queueItems.map((item) => (
              <div
                key={item.name}
                className="list-row"
                onClick={() => onInspectPayload(item.name, item.payload)}
                title="Click to inspect raw decoded payload"
              >
                <div style={{ minWidth: 0 }}>
                  <div className="list-title" style={{ fontSize: 10.5 }}>
                    {item.name}
                  </div>
                  <div className="list-sub">{item.detail}</div>
                </div>
                <span className={`pill ${item.tone}`}>{item.tag}</span>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* CENTER STAGE: Interactive Synoptic Map + 24h/48h Meteogram */}
      <div className="col-stack">
        <SynopticMap
          location={activeLocation}
          dashboard={dashboard}
          layers={layers}
          onToggleLayer={onToggleLayer}
          units={units}
        />
        <MeteogramPanel dashboard={dashboard} units={units} />
      </div>

      {/* RIGHT RAIL: METAR/Surface Telemetry + Space Weather + NWS Alerts & X6100 Bundle */}
      <div className="col-stack">
        {/* METAR & Surface Telemetry */}
        <div className="panel" style={{ flex: 1.15 }}>
          <div className="panel-head">
            <span>METAR &amp; SURFACE TELEMETRY</span>
            <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
              {cur && (
                <span
                  className={`pill ${
                    cur.flight_cat === "VFR"
                      ? "ok"
                      : cur.flight_cat === "MVFR"
                      ? "info"
                      : "err"
                  }`}
                >
                  {cur.flight_cat}
                </span>
              )}
              {metar && (
                <button
                  className="bracket-btn"
                  style={{ fontSize: 9.5, padding: "1px 4px", display: "inline-flex", alignItems: "center", gap: 2 }}
                  onClick={() =>
                    onInspectPayload(
                      `METAR / TAF — ${metar.icao}`,
                      `METAR:\n${metar.raw_metar}\n\nTAF:\n${metar.raw_taf || "(No TAF issued)"}`
                    )
                  }
                >
                  <FileText size={9} />
                  RAW
                </button>
              )}
            </div>
          </div>
          <div className="panel-body tight">
            {cur ? (
              <>
                <div className="kv-row">
                  <span className="kv-label">Temp / Dewpt</span>
                  <span className="kv-val">
                    {fmtTemp(cur.temp_f, cur.temp_c, units)} /{" "}
                    {fmtTemp(cur.dewp_f, cur.dewp_c, units)}
                    <span className={`src-tag ${srcBadge(cur.sources.temp).cls}`}>
                      {srcBadge(cur.sources.temp).label}
                    </span>
                  </span>
                </div>
                <div className="kv-row">
                  <span className="kv-label">Feels Like / RH</span>
                  <span className="kv-val">
                    {fmtTemp(cur.feels_f, cur.feels_c, units)} · {cur.humidity ?? "—"}%
                  </span>
                </div>
                <div className="kv-row">
                  <span className="kv-label">Barometer</span>
                  <span className="kv-val">
                    <span style={{ color: "var(--accent)" }}>
                      {fmtBaro(cur.baro_hpa, cur.baro_inhg, units)}
                    </span>
                    <span
                      style={{
                        color:
                          (cur.baro_trend_3h ?? 0) < -0.8
                            ? "var(--warn)"
                            : (cur.baro_trend_3h ?? 0) > 0.8
                            ? "var(--ok)"
                            : "var(--text-dim)",
                        fontSize: 10.5,
                      }}
                    >
                      ({cur.baro_trend_3h != null ? `${cur.baro_trend_3h > 0 ? "+" : ""}${cur.baro_trend_3h}` : "0.0"}/3h {cur.baro_trend_arrow})
                    </span>
                    <span className={`src-tag ${srcBadge(cur.sources.baro).cls}`}>
                      {srcBadge(cur.sources.baro).label}
                    </span>
                  </span>
                </div>
                <div className="kv-row">
                  <span className="kv-label">Wind / Gusts</span>
                  <span className="kv-val">
                    {fmtWind(
                      cur.wind_dir_card,
                      cur.wind_kt,
                      cur.gust_kt,
                      cur.wind_kmh,
                      cur.gust_kmh,
                      units
                    )}
                    <span className={`src-tag ${srcBadge(cur.sources.wind).cls}`}>
                      {srcBadge(cur.sources.wind).label}
                    </span>
                  </span>
                </div>
                <div className="kv-row">
                  <span className="kv-label">Precip / Type</span>
                  <span className="kv-val">
                    {cur.precip_prob}% ({cur.precip_type})
                  </span>
                </div>
                <div className="kv-row">
                  <span className="kv-label">Ceiling / Sky</span>
                  <span className="kv-val">
                    {cur.ceiling_ft ? `${cur.ceiling_ft.toLocaleString()} ft` : "UNL"} ·{" "}
                    {cur.cloud_cover_str}
                  </span>
                </div>
                <div className="kv-row">
                  <span className="kv-label">Visibility</span>
                  <span className="kv-val">
                    {fmtVis(cur.visibility_sm, cur.visibility_km, units)}
                  </span>
                </div>
                <div className="kv-row">
                  <span className="kv-label">Air Quality (US AQI)</span>
                  <span className="kv-val">
                    <span
                      style={{
                        color:
                          (aqi?.us_aqi ?? 0) <= 50
                            ? "var(--ok)"
                            : (aqi?.us_aqi ?? 0) <= 100
                            ? "var(--warn)"
                            : "var(--err)",
                      }}
                    >
                      {aqi?.us_aqi ?? "—"}
                    </span>
                    <span style={{ color: "var(--text-dim)", fontSize: 10 }}>
                      PM2.5 {aqi?.pm2_5 != null ? `${aqi.pm2_5} µg` : "—"}
                    </span>
                  </span>
                </div>
                <div className="kv-row">
                  <span className="kv-label">Sunrise / Sunset</span>
                  <span className="kv-val" style={{ fontSize: 10.5 }}>
                    {cur.sunrise ? cur.sunrise.slice(11, 16) : "—"} /{" "}
                    {cur.sunset ? cur.sunset.slice(11, 16) : "—"}
                  </span>
                </div>
              </>
            ) : (
              <div style={{ color: "var(--text-dim)", padding: 12 }}>Fetching live METAR &amp; Open-Meteo…</div>
            )}
          </div>
        </div>

        {/* Space Weather & HF Propagation */}
        <div className="panel" style={{ flex: 0.96 }}>
          <div className="panel-head">
            <span>SPACE WEATHER &amp; HF PROP</span>
            <span className={`pill ${kpTone}`}>{swx ? `MUF ${swx.propagation.muf_mhz} MHz` : "SWPC"}</span>
          </div>
          <div className="panel-body tight">
            {swx ? (
              <>
                <div className="kv-row">
                  <span className="kv-label">Solar Flux / SN</span>
                  <span className="kv-val">
                    SFI <strong style={{ color: "var(--accent)" }}>{Math.round(swx.sfi)}</strong> · SN{" "}
                    {swx.sunspots}
                  </span>
                </div>
                <div className="kv-row">
                  <span className="kv-label">Geomagnetic</span>
                  <span className="kv-val">
                    <span
                      style={{
                        color:
                          swx.kp >= 5
                            ? "var(--err)"
                            : swx.kp >= 4
                            ? "var(--warn)"
                            : "var(--ok)",
                      }}
                    >
                      Kp {swx.kp}
                    </span>{" "}
                    · A-Idx {swx.a_index} · {swx.scales.G}
                  </span>
                </div>
                <div className="kv-row">
                  <span className="kv-label">X-Ray / Wind / Bz</span>
                  <span className="kv-val" style={{ fontSize: 10.5 }}>
                    <span style={{ color: swx.xray_class.startsWith("M") || swx.xray_class.startsWith("X") ? "var(--err)" : "var(--ok)" }}>
                      {swx.xray_class}
                    </span>
                    · {swx.solar_wind_kms ?? "—"} km/s · Bz{" "}
                    <span style={{ color: (swx.imf_bz_nt ?? 0) <= -5 ? "var(--warn)" : "var(--text-value)" }}>
                      {swx.imf_bz_nt ?? "—"}
                    </span>
                  </span>
                </div>

                <div className="band-grid">
                  {coreBands.map((b) => (
                    <div key={b.band} className={`band-cell ${b.tone}`}>
                      <span style={{ color: "var(--text-soft)", fontWeight: 700 }}>{b.band}</span>
                      <span
                        style={{
                          fontWeight: 700,
                          color:
                            b.tone === "ok"
                              ? "var(--ok)"
                              : b.tone === "warn"
                              ? "var(--warn)"
                              : "var(--err)",
                        }}
                      >
                        {b.now}
                      </span>
                    </div>
                  ))}
                </div>
              </>
            ) : (
              <div style={{ color: "var(--text-dim)", padding: 10 }}>Querying NOAA SWPC…</div>
            )}
          </div>
        </div>

        {/* NWS Alerts & X6100 Companion Bundle */}
        <div className="panel" style={{ flex: 0.89 }}>
          <div className="panel-head">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <AlertTriangle size={11} />
              NWS ALERTS &amp; X6100 BUNDLE
            </span>
            <span className={`pill ${alerts.length > 0 ? "err" : "ok"}`}>
              {alerts.length > 0 ? `${alerts.length} ACTIVE` : "CLEAR"}
            </span>
          </div>
          <div className="panel-body tight" style={{ display: "flex", flexDirection: "column", justifyContent: "space-between", gap: 6 }}>
            <div style={{ overflowY: "auto", maxHeight: 112 }}>
              {alerts.length > 0 ? (
                alerts.map((a) => (
                  <button
                    key={a.id}
                    className="alert-pill"
                    onClick={() =>
                      onInspectPayload(
                        `${a.event} (${a.severity})`,
                        `${a.headline}\n\nAREA: ${a.area || activeLocation.name}\nEXPIRES: ${
                          a.expires || "—"
                        }\n\n${a.description}\n\n${a.instruction}`
                      )
                    }
                  >
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {a.event.toUpperCase()}
                    </span>
                    <span style={{ fontSize: 9.5, opacity: 0.85 }}>{a.severity.toUpperCase()}</span>
                  </button>
                ))
              ) : (
                <div
                  style={{
                    padding: "6px 8px",
                    borderRadius: "var(--radius-btn)",
                    background: "var(--ok-bg)",
                    border: "1px solid var(--ok)",
                    color: "var(--ok)",
                    fontSize: 10.5,
                    fontWeight: 700,
                  }}
                >
                  NO ACTIVE NWS ADVISORIES FOR {activeLocation.name.toUpperCase()}
                </div>
              )}
            </div>

            <div
              style={{
                borderTop: "1px solid var(--border)",
                paddingTop: 6,
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 6,
              }}
            >
              <div style={{ fontSize: 10, color: "var(--text-dim)" }}>
                X6100 WIRE:{" "}
                <strong style={{ color: "var(--text-value)" }}>
                  {bundle ? `${bundle.metrics.fireball_l4_est_bytes} B` : "—"}
                </strong>{" "}
                ({bundle ? `${bundle.metrics.effective_ratio}x` : "—"})
              </div>
              <button
                className="btn-primary"
                style={{ padding: "3px 7px", fontSize: 10, display: "inline-flex", alignItems: "center", gap: 4 }}
                onClick={onOpenX6100Preview}
              >
                <Tv size={11} />
                800×480 SIM
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
