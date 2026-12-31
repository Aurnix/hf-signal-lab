import React, { useEffect, useRef, useState } from "react";
import {
  HelpCircle,
  MapPin,
  Palette,
  Radio,
  RefreshCw,
  Sliders,
  Tv,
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

interface Props {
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
}

const HOTKEY_HINTS: { key: string; desc: string }[] = [
  { key: "1", desc: "Weather Station" },
  { key: "2", desc: "Comms Terminal" },
  { key: "3", desc: "Space & Prop" },
  { key: "R", desc: "Force Sync Feeds" },
  { key: "L", desc: "QTH Locations Modal" },
  { key: "P", desc: "Local PWS Config" },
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
            <span className="brand-ver" style={{ color: "var(--text-dim)", fontWeight: 500 }}>
              v1.0.0-beta
            </span>
          </div>

          <div className="mode-tabs">
            <button
              className={`mode-tab ${mode === "weather" ? "active" : ""}`}
              onClick={() => setMode("weather")}
              title="Weather Station View (1)"
            >
              [WEATHER STATION]
            </button>
            <button
              className={`mode-tab ${mode === "comms" ? "active" : ""}`}
              onClick={() => setMode("comms")}
              title="Comms Terminal View (2)"
            >
              [COMMS TERMINAL]
            </button>
            <button
              className={`mode-tab ${mode === "space" ? "active" : ""}`}
              onClick={() => setMode("space")}
              title="Space Weather & Propagation View (3)"
            >
              [SPACE &amp; PROP]
            </button>
          </div>
        </div>

        <div className="chrome-right">
          <select
            className="chrome-select"
            value={activeTheme.id}
            onChange={(e) => onSelectTheme(e.target.value)}
            title="Switch OpenX6X00 Theme Pack (T to cycle)"
          >
            {themes.map((t) => (
              <option key={t.id} value={t.id}>
                Theme: {t.name}
              </option>
            ))}
          </select>

          <button
            className="chrome-btn"
            onClick={onOpenThemeModal}
            title="Import / Export OpenX6X00 theme.json"
          >
            <Palette size={12} />
            theme.json
          </button>

          <select
            className="chrome-select"
            value={config.units}
            onChange={(e) => onSelectUnits(e.target.value as UnitSystem)}
            title="Display Units"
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
            X6100 800×480
          </button>

          <button
            className="chrome-btn"
            onClick={onOpenPws}
            title="Configure Local Personal Weather Station (P)"
          >
            <Sliders size={12} />
            PWS {config.pws.enabled ? "●" : ""}
          </button>

          <button
            className="chrome-btn"
            onClick={onRefresh}
            disabled={loading}
            title="Refresh All Live Feeds (R)"
          >
            <RefreshCw size={12} className={loading ? "spin" : ""} />
            {loading ? "SYNC..." : "SYNC"}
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
              title="Keyboard Shortcuts: 1/2/3 Views · R Sync · L QTH · P PWS · X X6100 · T Theme · Esc Close"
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
            <span
              style={{
                color: "var(--text-dim)",
                fontSize: 10.5,
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
              }}
            >
              <Radio size={11} color="var(--accent)" />
              RIG: {config.radio.rig_model}
            </span>
            <span className="pill warn" title="Live rigctld hookup scheduled for Phase 2">
              SIM · RIGCTLD READY
            </span>
          </div>
          <div className="tele-row">
            <span className="vfo-main">{fmtFreqMHz(activeStation.freq_hz)}</span>
            <span style={{ color: "var(--text-soft)", fontWeight: 600 }}>MHz</span>
            <span className="pill mode">{activeStation.mode}</span>
            <span className="vfo-sub">
              VFO-B {fmtFreqMHz(config.radio.vfo_b_hz)}
            </span>
          </div>
          <div className="tele-row" style={{ gap: 5 }}>
            <span className="pill">BW {(rfChips.bwHz / 1000).toFixed(2)} kHz</span>
            <span
              className={`pill clickable ${rfChips.pre ? "ok" : ""}`}
              onClick={() => onToggleRfChip("pre")}
            >
              PRE {rfChips.pre ? "ON" : "OFF"}
            </span>
            <span
              className={`pill clickable ${rfChips.att ? "warn" : ""}`}
              onClick={() => onToggleRfChip("att")}
            >
              ATT {rfChips.att ? "ON" : "OFF"}
            </span>
            <span
              className={`pill clickable ${rfChips.atu ? "info" : ""}`}
              onClick={() => onToggleRfChip("atu")}
            >
              ATU {rfChips.atu ? "IN" : "BYP"}
            </span>
          </div>
        </div>

        {/* Zone 2: Signal Meter, WX Codec, Active QTH */}
        <div className="tele-zone center">
          <div className="smeter-wrap">
            <span style={{ color: "var(--text-dim)", fontSize: 10.5, minWidth: 50 }}>
              S-METER
            </span>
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
            <span style={{ color: "var(--text-value)", fontWeight: 700, fontSize: 11 }}>
              {sLabel} ({dbm} dBm)
            </span>
          </div>

          <div className="tele-row" style={{ justifyContent: "space-between" }}>
            <span style={{ fontSize: 11 }}>
              SNR:{" "}
              <strong style={{ color: "var(--ok)" }}>+{snr} dB</strong>
              <span style={{ color: "var(--text-mute)", margin: "0 6px" }}>|</span>
              WX-FEED:{" "}
              <strong style={{ color: dashboard && !loading ? "var(--ok)" : "var(--warn)" }}>
                {!dashboard ? "INIT" : loading ? "SYNC" : "LIVE"}
              </strong>
              <span style={{ color: "var(--text-mute)", margin: "0 6px" }}>|</span>
              L4-CODEC:{" "}
              <strong style={{ color: "var(--accent)" }}>
                RWKV ({ratio}x)
              </strong>
            </span>
          </div>

          <div className="tele-row" style={{ justifyContent: "space-between" }}>
            <span
              className="pill info clickable"
              onClick={onOpenLocations}
              title="Click to switch or add any QTH / City / Maidenhead Grid / ICAO (L)"
            >
              <MapPin size={11} />
              QTH: {activeLocation.name} · {activeLocation.grid} ·{" "}
              {fmtCoords(activeLocation.lat, activeLocation.lon)}
              {activeLocation.icao ? ` · ${activeLocation.icao}` : ""}
            </span>
          </div>
        </div>

        {/* Zone 3: Dual Clocks, Callsign, Freshness */}
        <div className="tele-zone right">
          <div className="tele-row">
            <span className="clock-big">{utcStr}</span>
            <span style={{ color: "var(--text-mute)" }}>|</span>
            <span style={{ color: "var(--text-soft)", fontWeight: 600, fontSize: 12 }}>
              {localStr}
            </span>
          </div>
          <div className="tele-row">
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
              <span
                className="pill clickable"
                onClick={() => setEditingCall(true)}
                title="Click to edit your operator callsign"
              >
                CALL: <strong style={{ color: "var(--text-value)" }}>{config.callsign}</strong>
              </span>
            )}
            <span className={`pill ${dashboard ? "ok" : "warn"}`}>
              {dashboard
                ? `LIVE · ${dashboard.system?.latency_ms ?? "—"}ms`
                : "CONNECTING..."}
            </span>
          </div>
          <div className="tele-meta">
            <span>MODEL:</span>{" "}
            <strong className="tele-meta-val">
              {formatModelLabel(config.forecast_model)}
            </strong>{" "}
            <span className="tele-meta-sep">·</span> <span>THEME:</span>{" "}
            <strong className="tele-meta-val">
              {activeTheme.name.toUpperCase()}
            </strong>
          </div>
        </div>
      </div>
    </>
  );
};
