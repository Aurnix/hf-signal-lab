import React, { useEffect, useRef, useState } from "react";
import {
  HelpCircle,
  HardDrive,
  MapPin,
  Palette,
  Radio,
  RefreshCw,
  Sliders,
  Tv,
  WifiOff,
} from "lucide-react";
import { fmtCoords, fmtFreqMHz } from "../api";
import type {
  AppConfig,
  AppMode,
  DashboardPayload,
  HFStation,
  SavedLocation,
  ThemePack,
  UnitSystem,
} from "../types";

export interface Props {
  mode: AppMode;
  setMode: (m: AppMode) => void;
  config: AppConfig;
  activeLocation: SavedLocation;
  activeStation: HFStation;
  themes: ThemePack[];
  activeTheme: ThemePack;
  dashboard: DashboardPayload | null;
  loading: boolean;
  onRefresh: () => void;
  onSelectTheme: (themeId: string) => void;
  onSelectUnits: (units: UnitSystem) => void;
  onOpenLocations: () => void;
  onOpenPws: () => void;
  onOpenThemeModal: () => void;
  onOpenX6100Preview: () => void;
  onUpdateCallsign: (call: string) => void;
  rfChips: { pre: boolean; att: boolean; atu: boolean; bwHz: number };
  onToggleRfChip: (chip: "pre" | "att" | "atu") => void;
  onOpenOffline?: () => void;
  onExitHfRx?: () => void;
}

const HOTKEY_HINTS: { key: string; desc: string }[] = [
  { key: "1", desc: "Weather Station" },
  { key: "2", desc: "Comms Terminal" },
  { key: "3", desc: "Space & Prop" },
  { key: "4", desc: "WX Dispatch (GRIB & Bulletins)" },
  { key: "← / →", desc: "Scrub GFS Forecast Hour" },
  { key: "Space", desc: "Play / Pause GFS Loop" },
  { key: "R", desc: "Force Sync Feeds" },
  { key: "L", desc: "QTH Locations Modal" },
  { key: "P", desc: "Local PWS Config" },
  { key: "O", desc: "Off-Grid / HF-RX Manager" },
  { key: "X", desc: "X6100 800×480 Sim" },
  { key: "T", desc: "Cycle X6100 Theme" },
  { key: "Esc", desc: "Close Open Modal" },
];

function formatModelLabel(model: string): string {
  switch (model) {
    case "best_match":
      return "BEST MATCH";
    case "gfs_seamless":
      return "GFS";
    case "ecmwf_ifs025":
      return "ECMWF";
    default:
      return (model || "BEST MATCH").toUpperCase();
  }
}

function formatAge(ageSec: number): string {
  if (ageSec < 60) return `${ageSec}s`;
  if (ageSec < 3600) return `${Math.floor(ageSec / 60)}m`;
  if (ageSec < 86400) return `${Math.floor(ageSec / 3600)}h`;
  return `${Math.floor(ageSec / 86400)}d`;
}

function computeFreshness(
  fetchedAt: string | undefined,
  nowMs: number,
  hasDashboard: boolean
): { label: string; tone: "ok" | "info" | "warn"; iso: string | null } {
  if (!hasDashboard) {
    return { label: "INIT", tone: "warn", iso: null };
  }
  if (!fetchedAt) {
    return { label: "LIVE", tone: "ok", iso: null };
  }
  const parsed = Date.parse(fetchedAt);
  if (!Number.isFinite(parsed)) {
    return { label: "LIVE", tone: "ok", iso: fetchedAt };
  }
  const ageSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  const ageStr = formatAge(ageSec);
  if (ageSec < 300) {
    return { label: `LIVE · ${ageStr}`, tone: "ok", iso: fetchedAt };
  }
  if (ageSec < 600) {
    return { label: `LIVE · ${ageStr}`, tone: "info", iso: fetchedAt };
  }
  return { label: `STALE · ${ageStr}`, tone: "warn", iso: fetchedAt };
}

export const HeaderBar: React.FC<Props> = ({
  mode,
  setMode,
  config,
  activeLocation,
  activeStation,
  themes,
  activeTheme,
  dashboard,
  loading,
  onRefresh,
  onSelectTheme,
  onSelectUnits,
  onOpenLocations,
  onOpenPws,
  onOpenThemeModal,
  onOpenX6100Preview,
  onUpdateCallsign,
  rfChips,
  onToggleRfChip,
  onOpenOffline,
}) => {
  const [now, setNow] = useState(() => new Date());
  const [editingCall, setEditingCall] = useState(false);
  const [callDraft, setCallDraft] = useState(config.callsign);
  const [hoverHotkeys, setHoverHotkeys] = useState(false);
  const [pinnedHotkeys, setPinnedHotkeys] = useState(false);
  const hotkeyRef = useRef<HTMLDivElement | null>(null);
  const showHotkeys = hoverHotkeys || pinnedHotkeys;

  useEffect(() => {
    setCallDraft(config.callsign);
  }, [config.callsign]);

  useEffect(() => {
    const tick = () => {
      if (!document.hidden) setNow(new Date());
    };
    const onVisibility = () => {
      if (!document.hidden) setNow(new Date());
    };
    const id = window.setInterval(tick, 1000);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  useEffect(() => {
    if (!showHotkeys) return;
    const onDocDown = (e: MouseEvent) => {
      if (hotkeyRef.current && !hotkeyRef.current.contains(e.target as Node)) {
        setHoverHotkeys(false);
        setPinnedHotkeys(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setHoverHotkeys(false);
        setPinnedHotkeys(false);
      }
    };
    window.addEventListener("mousedown", onDocDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDocDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [showHotkeys]);

  const utcStr = now.toISOString().slice(11, 19) + " UTC";
  let localStr = now.toTimeString().slice(0, 8);
  try {
    const tz = dashboard?.weather?.timezone || activeLocation.timezone;
    if (tz && tz !== "auto") {
      localStr = new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        hour12: false,
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        timeZoneName: "short",
      }).format(now);
    }
  } catch {
    // fallback to system local
  }

  const freshness = computeFreshness(
    dashboard?.weather?.fetched_at,
    now.getTime(),
    Boolean(dashboard)
  );
  const modelTier = dashboard?.synoptic?.model_tier || "GFS 0.25°";
  const isHrrrTier = modelTier.toUpperCase().includes("HRRR");
  const hfRxMeta = dashboard?.hf_rx_meta?.active ? dashboard.hf_rx_meta : null;
  const offlineReadyPct = dashboard?.offline_readiness?.ready_score_pct ?? 0;
  const baroTrend3h = dashboard?.weather?.current?.baro_trend_3h ?? 0;
  const baroDropActive = baroTrend3h <= -3.0;
  const baroDropSevere = baroTrend3h <= -6.0;

  // IARU-calibrated S-meter: S9 = -73 dBm, 6 dB per S-unit below S9
  const baseS =
    activeStation.signal_profile === "wwv"
      ? 9
      : activeStation.signal_profile === "fireball"
      ? 7
      : 8;
  const sUnit = Math.max(
    1,
    Math.min(11, baseS + (rfChips.pre ? 1 : 0) - (rfChips.att ? 2 : 0))
  );
  const sLabel = sUnit > 9 ? `S9+${(sUnit - 9) * 10}` : `S${sUnit}`;
  const dbmNum = sUnit > 9 ? -73 + (sUnit - 9) * 10 : -127 + sUnit * 6;
  const dbm = dbmNum.toFixed(1);
  const sLevel = Math.max(2, Math.min(18, Math.round((sUnit / 11) * 18)));
  const snr = (sUnit * 1.65 + 1.2).toFixed(1);
  const ratio = dashboard?.wx_bundle?.metrics?.effective_ratio ?? 9.4;

  const commitCall = () => {
    setEditingCall(false);
    const clean = callDraft.trim().toUpperCase().slice(0, 12);
    if (clean && clean !== config.callsign) {
      onUpdateCallsign(clean);
    } else {
      setCallDraft(config.callsign);
    }
  };

  return (
    <>
      <div className="chrome-bar">
        <div className="chrome-left">
          <div className="brand-mark">
            <span className="brand-dot" />
            <span>HF-AI SIGNAL LAB</span>
            <span className="brand-ver">v1.0.0-beta</span>
          </div>

          <div className="mode-tabs" role="tablist" aria-label="Workspace Views">
            <button
              role="tab"
              aria-selected={mode === "weather"}
              className={`mode-tab ${mode === "weather" ? "active" : ""}`}
              onClick={() => setMode("weather")}
              title="Weather Station View (1)"
            >
              [WEATHER STATION]
            </button>
            <button
              role="tab"
              aria-selected={mode === "comms"}
              className={`mode-tab ${mode === "comms" ? "active" : ""}`}
              onClick={() => setMode("comms")}
              title="Comms Terminal View (2)"
            >
              [COMMS TERMINAL]
            </button>
            <button
              role="tab"
              aria-selected={mode === "space"}
              className={`mode-tab ${mode === "space" ? "active" : ""}`}
              onClick={() => setMode("space")}
              title="Space Weather & Propagation View (3)"
            >
              [SPACE &amp; PROP]
            </button>
            <button
              role="tab"
              aria-selected={mode === "dispatch"}
              className={`mode-tab ${mode === "dispatch" ? "active" : ""}`}
              onClick={() => setMode("dispatch")}
              title="HF WX Dispatch — Saildocs GRIB Composer & NOAA Marine Catalog (4)"
            >
              [WX DISPATCH]
            </button>
          </div>
        </div>

        <div className="chrome-right">
          <select
            className="chrome-select theme-select"
            value={activeTheme.id}
            onChange={(e) => onSelectTheme(e.target.value)}
            title="Switch OpenX6X00 Theme Pack (T to cycle)"
            aria-label="Theme Pack"
          >
            {themes.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>

          <button
            className="chrome-btn"
            onClick={onOpenThemeModal}
            title="Import / Export OpenX6X00 theme.json"
          >
            <Palette size={12} />
            <span>theme.json</span>
          </button>

          <select
            className="chrome-select units-select"
            value={config.units}
            onChange={(e) => onSelectUnits(e.target.value as UnitSystem)}
            title="Display Units"
            aria-label="Display Units"
          >
            <option value="imperial">°F · kt · hPa</option>
            <option value="metric">°C · km/h · hPa</option>
            <option value="aviation">°C · kt · inHg</option>
          </select>

          <button
            className="chrome-btn accent"
            onClick={onOpenX6100Preview}
            title="Preview Live 800×480 X6100 On-Device Weather UI (X)"
          >
            <Tv size={12} />
            <span>
              X6100 <span className="chrome-x6100-res">800×480</span>
            </span>
          </button>

          <button
            className="chrome-btn"
            onClick={onOpenPws}
            title="Configure Local Personal Weather Station (P)"
          >
            <Sliders size={12} />
            <span>PWS{config.pws.enabled ? " ●" : ""}</span>
          </button>

          <button
            className={`chrome-btn offgrid-btn ${hfRxMeta ? "hfrx-active" : ""}`}
            onClick={() => onOpenOffline?.()}
            title={
              hfRxMeta
                ? `Active Off-Grid HF-RX Packet from ${hfRxMeta.from_callsign} (${hfRxMeta.mode} · ${hfRxMeta.wire_bytes} B · CRC ${hfRxMeta.crc32_hex}) — click to manage (O)`
                : `Off-Grid Field Toolkit & HF-RX Manager (O)${
                    dashboard?.offline_readiness
                      ? ` · ${offlineReadyPct}% ready`
                      : ""
                  }`
            }
          >
            {hfRxMeta ? <WifiOff size={12} /> : <HardDrive size={12} />}
            <span className="offgrid-btn-text">
              {hfRxMeta ? `HF-RX · ${hfRxMeta.from_callsign}` : "OFF-GRID"}
            </span>
            {!hfRxMeta && offlineReadyPct >= 60 && (
              <span
                className="offgrid-ready-dot"
                aria-label={`Off-grid cache ready (${offlineReadyPct}%)`}
              />
            )}
          </button>

          <span
            className={`pill freshness-pill ${freshness.tone}`}
            title={
              freshness.iso
                ? `Weather feed fetched: ${freshness.iso}${
                    dashboard?.system?.latency_ms != null
                      ? ` · API ${dashboard.system.latency_ms}ms`
                      : ""
                  }`
                : "Waiting for initial live feed sync"
            }
            role="status"
            aria-live="off"
          >
            <span className={`freshness-dot ${freshness.tone}`} />
            {freshness.label}
          </span>

          <button
            className="chrome-btn"
            onClick={onRefresh}
            disabled={loading}
            title="Refresh All Live Feeds (R)"
          >
            <RefreshCw size={12} className={loading ? "spin" : ""} />
            <span>{loading ? "SYNC..." : "SYNC"}</span>
          </button>

          <div
            ref={hotkeyRef}
            className="hotkey-wrap"
            onMouseEnter={() => setHoverHotkeys(true)}
            onMouseLeave={() => setHoverHotkeys(false)}
          >
            <button
              className={`chrome-btn hotkey-btn ${showHotkeys ? "accent" : ""}`}
              onClick={() => {
                setPinnedHotkeys((prev) => {
                  const next = !prev;
                  if (!next) setHoverHotkeys(false);
                  return next;
                });
              }}
              title="Keyboard Shortcuts: 1/2/3/4 Views · ←/→ Forecast · Space Play/Pause · R Sync · L QTH · P PWS · O Off-Grid · X X6100 · T Theme · Esc Close"
              aria-label="Keyboard Shortcuts"
              aria-expanded={showHotkeys}
            >
              <HelpCircle size={12} />
              <span>?</span>
            </button>
            {showHotkeys && (
              <div className="hotkey-popover" role="tooltip">
                <div className="hotkey-pop-title">KEYBOARD SHORTCUTS</div>
                <div className="hotkey-pop-list">
                  {HOTKEY_HINTS.map((h) => (
                    <div key={h.key} className="hotkey-pop-row">
                      <kbd className="kbd-key">{h.key}</kbd>
                      <span>{h.desc}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* 3-Zone Tactical Telemetry Strip */}
      <div className="telemetry-strip">
        {/* Zone 1: Rig & VFO */}
        <div className="tele-zone">
          <div className="tele-row">
            <span className="tele-label-inline">
              <Radio size={11} color="var(--accent)" />
              RIG: {config.radio.rig_model}
            </span>
            <span className="pill warn" title="Live rigctld hookup scheduled for Phase 2">
              SIM · RIGCTLD READY
            </span>
          </div>
          <div className="tele-row">
            <span className="vfo-main">{fmtFreqMHz(activeStation.freq_hz)}</span>
            <span className="tele-unit">MHz</span>
            <span className="pill mode">{activeStation.mode}</span>
            <span className="vfo-sub">
              VFO-B {fmtFreqMHz(config.radio.vfo_b_hz)}
            </span>
          </div>
          <div className="tele-row tight">
            <span className="pill">BW {(rfChips.bwHz / 1000).toFixed(2)} kHz</span>
            <button
              type="button"
              className={`pill clickable ${rfChips.pre ? "ok" : ""}`}
              onClick={() => onToggleRfChip("pre")}
            >
              PRE {rfChips.pre ? "ON" : "OFF"}
            </button>
            <button
              type="button"
              className={`pill clickable ${rfChips.att ? "warn" : ""}`}
              onClick={() => onToggleRfChip("att")}
            >
              ATT {rfChips.att ? "ON" : "OFF"}
            </button>
            <button
              type="button"
              className={`pill clickable ${rfChips.atu ? "info" : ""}`}
              onClick={() => onToggleRfChip("atu")}
            >
              ATU {rfChips.atu ? "IN" : "BYP"}
            </button>
          </div>
        </div>

        {/* Zone 2: Signal Meter, WX Codec, Active QTH */}
        <div className="tele-zone center">
          <div className="smeter-wrap">
            <span className="tele-label-smeter">S-METER</span>
            <div className="smeter-track">
              {Array.from({ length: 18 }).map((_, i) => (
                <div
                  key={i}
                  className={`smeter-seg ${i < sLevel ? "on" : ""} ${
                    i < 10 ? "low" : i < 14 ? "mid" : "high"
                  }`}
                />
              ))}
            </div>
            <span className="tele-smeter-val">
              {sLabel} ({dbm} dBm)
            </span>
          </div>

          <div className="tele-row tele-inline-stats">
            <span>
              SNR:{" "}
              <strong style={{ color: "var(--ok)" }}>+{snr} dB</strong>
              <span className="tele-sep">|</span>
              WX-FEED:{" "}
              <strong style={{ color: dashboard && !loading ? "var(--ok)" : "var(--warn)" }}>
                {!dashboard ? "INIT" : loading ? "SYNC" : freshness.tone === "warn" ? "STALE" : "LIVE"}
              </strong>
              <span className="tele-sep">|</span>
              L4-CODEC:{" "}
              <strong style={{ color: "var(--accent)" }}>
                RWKV ({ratio}x)
              </strong>
            </span>
          </div>

          <div className="tele-row">
            <button
              type="button"
              className="pill info clickable tele-qth-pill"
              onClick={onOpenLocations}
              title="Click to switch or add any QTH / City / Maidenhead Grid / ICAO (L)"
            >
              <MapPin size={11} style={{ flexShrink: 0 }} />
              <span className="tele-qth-text">
                QTH: {activeLocation.name} · {activeLocation.grid} ·{" "}
                {fmtCoords(activeLocation.lat, activeLocation.lon)}
                {activeLocation.icao ? ` · ${activeLocation.icao}` : ""}
              </span>
            </button>
            {baroDropActive && (
              <span
                className={`pill storm-alarm-pill ${baroDropSevere ? "severe" : "watch"}`}
                role="alert"
                title={`Rapid barometric pressure fall: ${baroTrend3h.toFixed(1)} hPa over 3 hours (${
                  baroDropSevere ? "Severe bombogenesis / storm threshold <= -6.0 hPa/3h" : "Gale watch threshold <= -3.0 hPa/3h"
                })`}
              >
                ⚠ BARO DROP {baroTrend3h.toFixed(1)} hPa/3h ·{" "}
                {baroDropSevere ? "SEVERE" : "GALE WATCH"}
              </span>
            )}
          </div>
        </div>

        {/* Zone 3: Dual Clocks, Callsign, Synoptic Model Tier */}
        <div className="tele-zone right">
          <div className="tele-row right">
            <span className="clock-big">{utcStr}</span>
            <span className="tele-sep">|</span>
            <span className="clock-local">{localStr}</span>
          </div>
          <div className="tele-row right">
            {editingCall ? (
              <input
                className="input-field"
                style={{ width: 96, padding: "1px 5px", fontSize: 11 }}
                value={callDraft}
                autoFocus
                onChange={(e) => setCallDraft(e.target.value)}
                onBlur={commitCall}
                onKeyDown={(e) => {
                  if (e.key === "Enter") commitCall();
                  if (e.key === "Escape") {
                    e.stopPropagation();
                    setCallDraft(config.callsign);
                    setEditingCall(false);
                  }
                }}
              />
            ) : (
              <button
                type="button"
                className="pill clickable"
                onClick={() => setEditingCall(true)}
                title="Click to edit your operator callsign"
              >
                CALL: <strong style={{ color: "var(--text-value)" }}>{config.callsign}</strong>
              </button>
            )}
            <span className={`pill ${dashboard ? "ok" : "warn"}`}>
              {dashboard
                ? `API · ${dashboard.system?.latency_ms ?? "—"}ms`
                : "CONNECTING..."}
            </span>
          </div>
          <div className="tele-meta">
            <span
              className={`pill tele-tier-pill ${isHrrrTier ? "ok" : "info"}`}
              title={
                dashboard?.synoptic?.hrrr_warming
                  ? `Active synoptic tier: ${modelTier} (HRRR warming in background)`
                  : `Active synoptic grid model tier: ${modelTier}`
              }
            >
              {modelTier}
            </span>
            <span className="tele-meta-tail">
              <span>NWP:</span>{" "}
              <strong className="tele-meta-val">
                {formatModelLabel(config.forecast_model)}
              </strong>{" "}
              <span className="tele-meta-sep">·</span>{" "}
              <strong className="tele-meta-val">
                {activeTheme.name.toUpperCase()}
              </strong>
            </span>
          </div>
        </div>
      </div>
    </>
  );
};
