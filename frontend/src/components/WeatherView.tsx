import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Compass, FileText, Plus, Radio, Tv } from "lucide-react";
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
  onChangeModel: (model: string) => void;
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

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

function alertSeverityClass(severity: string): "sev-severe" | "sev-moderate" | "sev-minor" {
  const s = (severity || "").toLowerCase();
  if (s === "extreme" || s === "severe") return "sev-severe";
  if (s === "moderate") return "sev-moderate";
  return "sev-minor";
}

function formatExpiresCountdown(expiresIso: string | undefined, nowMs: number): string | null {
  if (!expiresIso) return null;
  const expMs = Date.parse(expiresIso);
  if (!Number.isFinite(expMs)) return null;
  const diffMin = Math.round((expMs - nowMs) / 60_000);
  if (diffMin <= 0) return "expiring";
  if (diffMin < 60) return `exp in ${diffMin}m`;
  const days = Math.floor(diffMin / 1440);
  const hours = Math.floor((diffMin % 1440) / 60);
  const mins = diffMin % 60;
  if (days > 0) return `exp in ${days}d ${hours}h`;
  return `exp in ${hours}h ${mins}m`;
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
  onChangeModel,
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
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [showListFade, setShowListFade] = useState(false);

  const listScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const updateListFade = useCallback(() => {
    const el = listScrollRef.current;
    if (!el) return;
    const hasMoreBelow = el.scrollHeight - el.scrollTop - el.clientHeight > 6;
    setShowListFade(hasMoreBelow);
  }, []);

  useEffect(() => {
    updateListFade();
    const el = listScrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => updateListFade());
    ro.observe(el);
    return () => ro.disconnect();
  }, [updateListFade, leftTab, config.locations.length, stations.length]);

  const cur = dashboard?.weather.current;
  const metar = dashboard?.weather.metar;
  const aqi = dashboard?.weather.aqi;
  const alerts: WeatherAlert[] = dashboard?.weather.alerts ?? [];
  const swx = dashboard?.space_weather;
  const bundle = dashboard?.wx_bundle;

  const coreBands = useMemo(
    () =>
      (swx?.propagation.bands ?? []).filter((b) =>
        ["80m", "40m", "30m", "20m", "15m", "10m"].includes(b.band)
      ),
    [swx?.propagation.bands]
  );

  // Geographically nearest HF WX station to activeLocation
  const nearestSuggestion = useMemo(() => {
    if (!stations.length) return null;
    const wxPool = stations.filter((s) => s.signal_profile !== "fireball");
    const candidates = wxPool.length ? wxPool : stations;
    let best: HFStation | null = null;
    let bestKm = Infinity;
    for (const st of candidates) {
      const d = haversineKm(activeLocation.lat, activeLocation.lon, st.lat, st.lon);
      if (d < bestKm) {
        bestKm = d;
        best = st;
      }
    }
    if (!best) return null;
    const activeKm = haversineKm(
      activeLocation.lat,
      activeLocation.lon,
      activeStation.lat,
      activeStation.lon
    );
    const shouldSuggest =
      best.id !== activeStation.id &&
      activeStation.region !== best.region &&
      activeKm > bestKm + 250;
    return {
      station: best,
      distKm: Math.round(bestKm),
      shouldSuggest,
    };
  }, [stations, activeLocation, activeStation]);

  // Live Feed / Decode Queue artifacts (payloads serialized lazily on click)
  const queueItems = useMemo(
    () => [
      {
        name: `METAR_${metar?.icao || activeLocation.icao || "OBS"}_LIVE.txt`,
        tag: metar ? "METAR" : "MODEL",
        tone: "ok",
        detail: metar
          ? `${metar.flight_cat} · ${(metar.raw_metar || "").slice(0, 26)}…`
          : "Open-Meteo Surface",
        getPayload: () =>
          metar
            ? `${metar.raw_metar || ""}\n\n${metar.raw_taf || "(No TAF available)"}`
            : JSON.stringify(cur ?? {}, null, 2),
      },
      {
        name: `SYNOPTIC_${activeLocation.grid}_GRID.json`,
        tag: `${dashboard?.synoptic?.isobars.length ?? 0} ISO`,
        tone: "info",
        detail: `${dashboard?.synoptic?.wind_barbs.length ?? 0} barbs · ${
          dashboard?.synoptic?.centers.length ?? 0
        } H/L`,
        getPayload: () =>
          JSON.stringify(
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
        getPayload: () => JSON.stringify(bundle ?? {}, null, 2),
      },
      {
        name: `SWPC_SOLAR_${swx?.xray_class || "XRAY"}.json`,
        tag: swx ? `SFI ${Math.round(swx.sfi)}` : "SYNC",
        tone: swx && swx.kp >= 5 ? "err" : swx && swx.kp >= 4 ? "warn" : "ok",
        detail: swx ? `Kp ${swx.kp} · MUF ${swx.propagation.muf_mhz} MHz` : "NOAA SWPC",
        getPayload: () => JSON.stringify(swx ?? {}, null, 2),
      },
    ],
    [activeLocation.grid, activeLocation.icao, bundle, cur, dashboard?.synoptic, metar, swx]
  );

  const kpTone = !swx ? "" : swx.kp >= 5 ? "err" : swx.kp >= 4 ? "warn" : "ok";

  return (
    <div className="grid-3col">
      {/* LEFT RAIL: Locations / HF Stations + RF Controls + Decode Queue */}
      <div className="col-stack">
        {/* Saved Locations / HF Station Selector */}
        <div className="panel" style={{ flex: 1.4, minHeight: 0 }}>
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
                title="Add any City, Maidenhead Grid, ICAO, or Coordinates (L)"
                style={{ display: "inline-flex", alignItems: "center", gap: 2 }}
              >
                <Plus size={10} />
                ADD
              </button>
            )}
          </div>

          <div className="list-scroll-wrap">
            <div
              ref={listScrollRef}
              className="panel-body tight"
              onScroll={updateListFade}
              style={{ height: "100%" }}
            >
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
                    const isNearest = nearestSuggestion?.station.id === st.id;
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
                            isActive
                              ? "ok"
                              : isNearest
                              ? "info"
                              : st.status === "STANDBY"
                              ? "info"
                              : ""
                          }`}
                        >
                          {isActive ? "ACTIVE" : isNearest ? "NEAREST" : st.status}
                        </span>
                      </div>
                    );
                  })}
            </div>
            {showListFade && <div className="list-scroll-fade" aria-hidden="true" />}
          </div>
        </div>

        {/* RF & RX Controls (Simulated — Phase 2 Rigctld Ready) */}
        <div className="panel" style={{ flex: "0 0 auto" }}>
          <div className="panel-head">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
              <Radio size={11} />
              RF &amp; RX CONTROLS
            </span>
            {nearestSuggestion?.shouldSuggest ? (
              <button
                className="nearest-chip"
                onClick={() => onSelectStation(nearestSuggestion.station)}
                title={`Nearest HF WX station to ${activeLocation.name}: ${nearestSuggestion.station.name} (${nearestSuggestion.distKm} km) — click to tune`}
              >
                <Compass size={10} />
                [Tune Nearest: {nearestSuggestion.station.callsign}]
              </button>
            ) : (
              <span style={{ color: "var(--warn)", fontSize: 9.5 }}>
                {activeStation.callsign} · SIM
              </span>
            )}
          </div>
          <div
            className="panel-body tight"
            style={{ display: "flex", flexDirection: "column", gap: 5 }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 4,
              }}
            >
              <span style={{ fontSize: 15, fontWeight: 700, color: "var(--vfo)" }}>
                {fmtFreqMHz(activeStation.freq_hz)}
              </span>
              <div style={{ display: "flex", gap: 3 }}>
                <button
                  className="bracket-btn"
                  onClick={() => onStepFreq(-1000)}
                  title="-1 kHz"
                >
                  -1k
                </button>
                <button
                  className="bracket-btn"
                  onClick={() => onStepFreq(1000)}
                  title="+1 kHz"
                >
                  +1k
                </button>
              </div>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 5 }}>
              <div>
                <div
                  style={{ fontSize: 9.5, color: "var(--text-dim)", marginBottom: 2 }}
                >
                  FILTER BW
                </div>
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
                <div
                  style={{ fontSize: 9.5, color: "var(--text-dim)", marginBottom: 2 }}
                >
                  AGC / DSP
                </div>
                <div style={{ display: "flex", gap: 3 }}>
                  <button
                    className="bracket-btn active"
                    style={{ flex: 1 }}
                    onClick={() =>
                      setAgc((prev) => (prev === "FAST" ? "SLOW" : prev === "SLOW" ? "MED" : "FAST"))
                    }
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
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  fontSize: 10,
                  color: "var(--text-dim)",
                }}
              >
                <span>RF GAIN</span>
                <span style={{ color: "var(--text-value)" }}>
                  {Math.round((rfGain / 18) * 100)}%
                </span>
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
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  fontSize: 10,
                  color: "var(--text-dim)",
                }}
              >
                <span>AF VOLUME</span>
                <span style={{ color: "var(--text-value)" }}>
                  {Math.round((vol / 18) * 100)}%
                </span>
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
        <div className="panel" style={{ flex: 0.9, minHeight: 0 }}>
          <div className="panel-head">
            <span>DECODE &amp; SYNC QUEUE</span>
            <span style={{ color: "var(--ok)" }}>LIVE</span>
          </div>
          <div className="panel-body tight">
            {queueItems.map((item) => (
              <div
                key={item.name}
                className="list-row"
                onClick={() => onInspectPayload(item.name, item.getPayload())}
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
        <MeteogramPanel
          dashboard={dashboard}
          units={units}
          forecastModel={config.forecast_model}
          onChangeModel={onChangeModel}
        />
      </div>

      {/* RIGHT RAIL: METAR/Surface Telemetry + Space Weather + NWS Alerts & X6100 Bundle */}
      <div className="col-stack">
        {/* METAR & Surface Telemetry */}
        <div className="panel" style={{ flex: 1.12, minHeight: 0 }}>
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
                  style={{
                    fontSize: 9.5,
                    padding: "1px 4px",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 2,
                  }}
                  onClick={() =>
                    onInspectPayload(
                      `METAR / TAF — ${metar.icao}`,
                      `METAR:\n${metar.raw_metar}\n\nTAF:\n${
                        metar.raw_taf || "(No TAF issued)"
                      }`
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
                    <span className={`src-tag ${srcBadge(cur.sources?.temp).cls}`}>
                      {srcBadge(cur.sources?.temp).label}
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
                          cur.baro_trend_3h == null
                            ? "var(--text-dim)"
                            : cur.baro_trend_3h < -0.8
                            ? "var(--warn)"
                            : cur.baro_trend_3h > 0.8
                            ? "var(--ok)"
                            : "var(--text-dim)",
                        fontSize: 10.5,
                      }}
                    >
                      (
                      {cur.baro_trend_3h != null
                        ? `${cur.baro_trend_3h > 0 ? "+" : ""}${cur.baro_trend_3h}`
                        : "—"}
                      /3h {cur.baro_trend_arrow})
                    </span>
                    <span className={`src-tag ${srcBadge(cur.sources?.baro).cls}`}>
                      {srcBadge(cur.sources?.baro).label}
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
                    <span className={`src-tag ${srcBadge(cur.sources?.wind).cls}`}>
                      {srcBadge(cur.sources?.wind).label}
                    </span>
                  </span>
                </div>
                <div className="kv-row">
                  <span className="kv-label">Precip / Type</span>
                  <span className="kv-val">
                    {cur.precip_prob ?? "—"}% ({cur.precip_type})
                  </span>
                </div>
                <div className="kv-row">
                  <span className="kv-label">Ceiling / Sky</span>
                  <span className="kv-val">
                    {cur.ceiling_ft != null ? `${cur.ceiling_ft.toLocaleString()} ft` : "UNL"} ·{" "}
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
                          aqi?.us_aqi == null
                            ? "var(--text-dim)"
                            : aqi.us_aqi <= 50
                            ? "var(--ok)"
                            : aqi.us_aqi <= 100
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
              <div style={{ color: "var(--text-dim)", padding: 12 }}>
                Fetching live METAR &amp; Open-Meteo…
              </div>
            )}
          </div>
        </div>

        {/* Space Weather & HF Propagation */}
        <div className="panel" style={{ flex: 0.94, minHeight: 0 }}>
          <div className="panel-head">
            <span>SPACE WEATHER &amp; HF PROP</span>
            <span className={`pill ${kpTone}`}>
              {swx ? `MUF ${swx.propagation.muf_mhz} MHz` : "SWPC"}
            </span>
          </div>
          <div className="panel-body tight">
            {swx ? (
              <>
                <div className="kv-row">
                  <span className="kv-label">Solar Flux / SN</span>
                  <span className="kv-val">
                    SFI <strong style={{ color: "var(--accent)" }}>{Math.round(swx.sfi)}</strong>{" "}
                    · SN {swx.sunspots}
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
                    <span
                      style={{
                        color:
                          (swx.xray_class || "").startsWith("M") ||
                          (swx.xray_class || "").startsWith("X")
                            ? "var(--err)"
                            : "var(--ok)",
                      }}
                    >
                      {swx.xray_class || "—"}
                    </span>
                    · {swx.solar_wind_kms ?? "—"} km/s · Bz{" "}
                    <span
                      style={{
                        color:
                          swx.imf_bz_nt != null && swx.imf_bz_nt <= -5
                            ? "var(--warn)"
                            : "var(--text-value)",
                      }}
                    >
                      {swx.imf_bz_nt ?? "—"}
                    </span>
                  </span>
                </div>

                <div className="band-grid">
                  {coreBands.map((b) => (
                    <div key={b.band} className={`band-cell ${b.tone}`}>
                      <span className="band-name">{b.band}</span>
                      <span className="band-status">{b.now}</span>
                    </div>
                  ))}
                </div>
              </>
            ) : (
              <div style={{ color: "var(--text-dim)", padding: 10 }}>
                Querying NOAA SWPC…
              </div>
            )}
          </div>
        </div>

        {/* NWS Alerts & X6100 Companion Bundle */}
        <div className="panel" style={{ flex: 0.94, minHeight: 0 }}>
          <div className="panel-head">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <AlertTriangle size={11} />
              NWS ALERTS &amp; X6100 BUNDLE
            </span>
            <span className={`pill ${alerts.length > 0 ? "err" : "ok"}`}>
              {alerts.length > 0 ? `${alerts.length} ACTIVE` : "CLEAR"}
            </span>
          </div>
          <div
            className="panel-body tight"
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 6,
              overflow: "hidden",
            }}
          >
            <div style={{ overflowY: "auto", flex: 1, minHeight: 0, paddingRight: 2 }}>
              {alerts.length > 0 ? (
                alerts.map((a, idx) => {
                  const sevCls = alertSeverityClass(a.severity);
                  const expLabel = formatExpiresCountdown(a.expires, nowMs);
                  const evText = (a.event || "ALERT").toUpperCase();
                  const sevText = (a.severity || "INFO").toUpperCase();
                  return (
                    <button
                      key={a.id || `${evText}-${idx}`}
                      className={`alert-pill ${sevCls}`}
                      onClick={() =>
                        onInspectPayload(
                          `${a.event} (${a.severity})`,
                          `${a.headline}\n\nAREA: ${a.area || activeLocation.name}\nEXPIRES: ${
                            a.expires || "—"
                          }\n\n${a.description}\n\n${a.instruction}`
                        )
                      }
                      title={`${a.headline || a.event}${
                        expLabel ? ` (${expLabel})` : ""
                      }`}
                    >
                      <div className="alert-main">
                        <span className="alert-event">{evText}</span>
                        <span className="alert-meta">
                          <span className="alert-sev">{sevText}</span>
                          {expLabel && <span className="alert-exp">· {expLabel}</span>}
                        </span>
                      </div>
                    </button>
                  );
                })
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
                flexShrink: 0,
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
                style={{
                  padding: "3px 7px",
                  fontSize: 10,
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 4,
                }}
                onClick={onOpenX6100Preview}
                title="Open 800×480 X6100 Weather UI Simulator (X)"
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
