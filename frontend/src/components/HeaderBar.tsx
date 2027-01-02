import { UnitPicker } from "./UnitPicker";
import type { Counts } from "../network/useNetwork";
import { ToolFinder } from "./ToolFinder";
import type { DispatchTask } from "../dispatch";
import { ShortcutSetting, useStationShortcuts } from "../shortcuts";
import { networkPages, type NetworkPage, type CommsTool } from "../tools";
import { useHFBench } from "../hfBench/Host";
import { RadioSnapshot } from "./RadioSnapshot";
import { fmtTemp, fmtSpeed, fmtBaro } from "../units";
import { FeedStatus } from "./FeedStatus";
import { OperatorHelp } from "./OperatorHelp";
import { FieldPicker, type useFieldDisplay } from "./FieldMode";
import { stationView } from "../station";
import { feedRows, feedSummary, modelPressureDrop, simulatedPws } from "../feeds";
import React, { useEffect, useState } from "react";
import {
  HardDrive,
  MapPin,
  Palette,
  CloudSun, MessagesSquare, Orbit, Send, BookOpenText, Settings2, X, Wind, Thermometer, Mail, Hash,
  RefreshCw,
  Sliders,
  Tv,
  WifiOff,
} from "lucide-react";
import { fmtCoords, fmtFreqMHz } from "../api";
import type {
  AppConfig,
  AppMode,
  WeatherSnapshot,
  HFStation,
  SavedLocation,
  ThemePack,
  UnitSystem,
} from "../types";

export interface Props {
  network: {profile:string; counts:Counts};
  field: ReturnType<typeof useFieldDisplay>;
  onBriefing: () => void;
  onOverview: () => void;
  onDispatchTask: (task: DispatchTask) => void;
  onWeatherDesk: () => void;
  findTools: React.RefObject<HTMLButtonElement>;
  onCommsTool: (tool: CommsTool) => void;
  onNetworkTool: (page: NetworkPage) => void;
  onCompose: () => void;
  onGuide: () => void;
  mode: AppMode;
  setMode: (m: AppMode) => void;
  config: AppConfig;
  activeLocation: SavedLocation;
  homeLocation: SavedLocation;
  activeStation: HFStation;
  themes: ThemePack[];
  activeTheme: ThemePack;
  dashboard: WeatherSnapshot | null;
  loading: boolean;
  failed: boolean;
  onRefresh: () => void;
  onSelectTheme: (themeId: string) => void;
  onSelectUnits: (units: UnitSystem) => Promise<void>;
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

// Only these two labels need to repaint every second.
function StationClock({zone}: {zone?: string | null}) {
  const [now, setNow] = useState(() => new Date());
  const formatter = React.useMemo(() => {
    if (!zone || zone === "auto") return null;
    try {
      return new Intl.DateTimeFormat("en-US", {
        timeZone: zone, hour12: false, hour: "2-digit", minute: "2-digit",
        second: "2-digit", timeZoneName: "short",
      });
    } catch { return null; }
  }, [zone]);
  useEffect(() => {
    const tick = () => { if (!document.hidden) setNow(new Date()); };
    const id = window.setInterval(tick, 1000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", tick);
    };
  }, []);
  return <>
    <time className="sky-utc">{now.toISOString().slice(11, 19)} UTC</time>
    <span className="sky-local">{formatter?.format(now) ?? now.toTimeString().slice(0, 8)}</span>
  </>;
}

export const HeaderBar: React.FC<Props> = ({
  field, onGuide, onBriefing, onOverview, onDispatchTask, onWeatherDesk, findTools, onCommsTool, onNetworkTool, onCompose, network,
  mode,
  setMode,
  config,
  activeLocation,
  homeLocation,
  activeStation,
  themes,
  activeTheme,
  dashboard,
  loading,
  failed,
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
  onExitHfRx,
}) => {
  const now = Date.now();
  const [, checkExpiry] = React.useReducer(n => n + 1, 0);
  const shortcuts = useStationShortcuts();
  const openBench = useHFBench();
  const [editingCall, setEditingCall] = useState(false);
  const [callDraft, setCallDraft] = useState(config.callsign);

  useEffect(() => {
    setCallDraft(config.callsign);
  }, [config.callsign]);

  useEffect(() => {
    if (!dashboard) return;
    const next = Math.min(...feedRows(dashboard).map(([, feed]) =>
      Date.parse(feed.expires_at ?? "")).filter(deadline => deadline > now));
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(checkExpiry, Math.min(2_147_483_647, Math.max(1, next - Date.now())));
    return () => window.clearTimeout(timer);
  }, [dashboard, now]);
  const summary = feedSummary(dashboard, failed, now);
  const modelTier = dashboard?.synoptic?.model_tier || "GRID —";
  const isHrrrTier = modelTier.toUpperCase().includes("HRRR");
  const hfRxMeta = dashboard?.hf_rx_meta?.active ? dashboard.hf_rx_meta : null;
  const view = stationView(homeLocation, activeLocation, hfRxMeta);
  const viewDetails = `${activeLocation.name} · ${activeLocation.grid} · ${fmtCoords(activeLocation.lat, activeLocation.lon)}`;
  const offlineReadyPct = dashboard?.offline_readiness?.ready_score_pct ?? 0;
  const pressureDrop = failed ? null : modelPressureDrop(dashboard, now);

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
  const current = dashboard?.weather.current;
  const settings = React.useRef<HTMLDialogElement>(null);
  const tools = (open: () => void) => { settings.current?.close(); open(); };

  const commitCall = () => {
    setEditingCall(false);
    const clean = callDraft.trim().toUpperCase().slice(0, 12);
    if (clean && clean !== config.callsign) {
      onUpdateCallsign(clean);
    } else {
      setCallDraft(config.callsign);
    }
  };

  const views = [
    ["weather", "Weather", CloudSun, "Weather station"],
    ["comms", "Comms", MessagesSquare, "Communications simulator"],
    ["space", "Space", Orbit, "Space weather and HF propagation"],
    ["dispatch", "Dispatch", Send, "Weather dispatch and airtime planner"],
    ["mail", "Mail", Mail, "Skywave Mail and Fireball Network"],
    ["channels", "Channels", Hash, "Community channels and direct messages"],
  ] as const;

  return <>
    <header className="chrome-bar sky-header">
      <div className="chrome-left">
        <div className="sky-brand"><img src="/skywave.svg" alt="" />Skywave</div>
        <nav className="mode-tabs" aria-label="Workspace Views">
          {views.map(([id, label, Icon, title], index) => {
            const n = id === "mail" || id === "channels" ? network.counts[id] : 0;
            return <button key={id}
            aria-pressed={mode === id} className={"mode-tab" + (mode === id ? " active" : "")}
            onClick={() => setMode(id)} title={title + (shortcuts ? " (" + (index + 1) + ")" : "") + (n ? " · " + n + " unread at " + network.profile : "")}>
            <Icon size={16} />{label}
            {n > 0 && <span className="sky-unread" aria-label={n+" unread"}>{n > 99 ? "99+" : n}</span>}
          </button>;})}
        </nav>
      </div>
      <div className="chrome-right">
        <ToolFinder launch={findTools} select={tool => {
          switch (tool) {
            case "compose": return onCompose();
            case "mailbox": return setMode("mail");
            case "hf-bench": return openBench();
            case "exchange": case "transfer": case "ip-node": case "route":
            case "station-log": case "profiles": case "node": case "speed":
              return onNetworkTool(networkPages[tool]);
            case "mail": case "winlink-reader": case "fireball": return onCommsTool(tool);
            case "briefing": return onBriefing();
            case "overview": return onOverview();
            case "dispatch": return onDispatchTask("compose");
            case "bulletins": return onDispatchTask("bulletins");
            case "weather": return onWeatherDesk();
            case "pws": return onOpenPws();
            case "guide": return onGuide();
            case "settings": return settings.current?.showModal();
            case "offline": return onOpenOffline?.();
            case "locations": return onOpenLocations();
            case "preview": return onOpenX6100Preview();
            default: return setMode(tool);
          }
        }}/>
        <button className="chrome-btn sky-brief" onClick={onBriefing} data-help="briefing"
          title="Weather briefing and offline assistant (B)" aria-haspopup="dialog"><BookOpenText size={16}/> Briefing</button>
          <button
            className={`chrome-btn offgrid-btn ${hfRxMeta ? "hfrx-active" : ""}`}
            onClick={() => onOpenOffline?.()}
            title={
              hfRxMeta
                ? `${summary} packet from ${hfRxMeta.from_callsign} (${hfRxMeta.mode} · ${hfRxMeta.wire_bytes} B · CRC ${hfRxMeta.crc32_hex}) — click to manage (O)`
                : `Off-Grid Field Toolkit & HF-RX Manager (O)${
                    dashboard?.offline_readiness
                      ? ` · cache inventory ${offlineReadyPct}%`
                      : ""
                  }`
            }
          >
            {hfRxMeta ? <WifiOff size={12} /> : <HardDrive size={12} />}
            <span className="offgrid-btn-text">
              {hfRxMeta ? "WX2 inbox" : "Off-grid"}
            </span>
            {!hfRxMeta && offlineReadyPct >= 60 && (
              <span
                className="offgrid-ready-dot"
                aria-label={`Off-grid cache inventory (${offlineReadyPct}%)`}
              />
            )}
          </button>

        <RadioSnapshot>
          <div className="sky-sim">
            <div>{config.radio.rig_model} · {activeStation.name} · SNR +{snr} dB</div>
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

          </div>
        </RadioSnapshot>
        <FieldPicker {...field} />
        <button className="chrome-btn" title="Station settings and device preview" aria-haspopup="dialog"
          onClick={() => settings.current?.showModal()}><Settings2 size={16}/> Settings</button>
          <OperatorHelp onGuide={onGuide} mode={mode} summary={summary} packet={!!hfRxMeta}
            testStation={simulatedPws(dashboard)} home={homeLocation.grid} viewed={activeLocation.grid}
            onLocations={onOpenLocations} onPws={onOpenPws} onOffline={onOpenOffline} />
      </div>
    </header>
    <div className="sky-strip">
      <div className="sky-site">
            {!view.atHome && (
              <button
                type="button"
                className="pill clickable info tele-qth-pill"
                style={{ maxWidth: "46%" }}
                disabled={loading}
                title={`Return to Home · ${view.homeLabel} · Used for position beacons and WX Dispatch`}
                onClick={hfRxMeta ? onExitHfRx : onRefresh}
              >
                <span>↩ Home {homeLocation.grid}</span>
                <span className="tele-qth-text">{homeLocation.name}</span>
              </button>
            )}
            <button
              type="button"
              className={`pill ${view.atHome ? "info" : "warn"} clickable tele-qth-pill`}
              style={view.atHome ? undefined : { flex: "1 1 0", minWidth: 118 }}
              onClick={onOpenLocations}
              title={`${view.viewLabel} · ${viewDetails}\nManage Home and saved locations (L)`}
            >
              <MapPin size={11} style={{ flexShrink: 0 }} />
              <span>{view.viewLabel} {activeLocation.grid}</span>
              <span className="tele-qth-text">
                {activeLocation.name}
                {view.atHome && ` · ${fmtCoords(activeLocation.lat, activeLocation.lon)}`}
                {activeLocation.icao ? ` · ${activeLocation.icao}` : ""}
              </span>
            </button>
            {pressureDrop && (
              <span
                className={`pill storm-alarm-pill ${pressureDrop.rapid ? "severe" : "watch"}`}
                role="status"
                title="Model sea-level pressure change over three hours. Check the alerts panel for official advisories."
              >
                MODEL PRESSURE {fmtBaro(pressureDrop.change, null, config.units)}/3h
              </span>
            )}
      </div>
      {current && (current.temp_c != null || current.temp_f != null || current.wind_kt != null) && <div className="sky-conditions" title={summary + " · " + viewDetails}>
        {(current.temp_c != null || current.temp_f != null) && <><Thermometer size={14}/>{fmtTemp(current.temp_f,current.temp_c,config.units)}</>}
        {current.wind_kt != null && <><Wind size={14}/>{current.wind_kt ? current.wind_dir_card : ""} {fmtSpeed(current.wind_kt, config.units)}</>}
      </div>}
      <div className="sky-side">
          <FeedStatus data={dashboard} now={now} failed={failed} loading={loading} retry={onRefresh}
            prefix={mode === "mail" || mode === "channels" ? "Weather · " : ""} />

        <button className="chrome-btn sky-sync" onClick={onRefresh} disabled={loading}
            title={hfRxMeta ? "Manage packet (O)" : "Refresh feeds (R)"} aria-label={hfRxMeta ? "Manage packet" : "Refresh feeds"}>
          <RefreshCw size={14} className={loading ? "spin" : ""} />
        </button>
        <span className="sky-grid" title={modelTier}>{hfRxMeta ? "WX2" : isHrrrTier ? "HRRR" : formatModelLabel(config.forecast_model)}</span>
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
                title="Edit your home operator callsign. Mail and Channels use the selected station profile."
              >
                {mode === "mail" || mode === "channels" ? "Home call " : "CALL: "}<strong style={{ color: "var(--text-value)" }}>{config.callsign}</strong>
              </button>
            )}
        <StationClock zone={dashboard?.weather.timezone || activeLocation.timezone}/>
      </div>
    </div>
    <dialog ref={settings} className="display-dialog sky-settings" aria-label="Station settings">
      <header><h2>Station settings</h2><button className="chrome-btn" aria-label="Close settings" onClick={() => settings.current?.close()}><X size={15}/></button></header>
      <section>
        <strong>Station &amp; devices</strong>
        <button className="chrome-btn" onClick={() => tools(onOpenLocations)}><MapPin size={16}/> Home &amp; locations · {homeLocation.grid}</button>
        <button className="chrome-btn" title="Configure Personal Weather Station (P)" onClick={() => tools(onOpenPws)}>
          <Sliders size={16}/> Personal weather station · {config.pws.enabled ? "On" : "Off"}</button>
        <button className="chrome-btn" onClick={() => tools(onOpenX6100Preview)}><Tv size={16}/> X6100 device preview</button>
      </section>
      <section>
        <strong>Display</strong>
        <ShortcutSetting/>
        <UnitPicker value={config.units} save={onSelectUnits} />
        {field.display === "desk" ? <>
          <label>Theme <select className="chrome-select" value={activeTheme.id} onChange={e => onSelectTheme(e.target.value)}>
            {themes.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select></label>
          <button className="chrome-btn" onClick={() => tools(onOpenThemeModal)}><Palette size={16}/> Import or export a theme</button>
        </> : <p>Return to Desktop in Field mode to change themes.</p>}
      </section>
      <p>Aurnix Skywave · {modelTier} · {dashboard?.system?.latency_ms ?? "—"} ms</p>
    </dialog>
  </>;
};
