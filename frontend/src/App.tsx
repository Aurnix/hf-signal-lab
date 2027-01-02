import { normalizeUnits } from "./units";
import { useStationShortcuts } from "./shortcuts";
import type { CommsTool } from "./tools";
import { createInbox, formatUtc, packetTime } from "./inbox";
import { InboxContext } from "./inboxContext";
import { useWeatherLayout } from "./components/WeatherLayout";
import { WorkspaceProvider } from "./workspace";
import { useNetwork } from "./network/useNetwork";
import { weatherMail, type WeatherSource } from "./network/weather";
import { bindMailProfile, finishStagedMail, type StagedMail } from "./network/mailModel";
import type { Content } from "./network/types";
import { FirstRun } from "./components/FirstRun";
import { FieldContext, RedFilter, useFieldDisplay } from "./components/FieldMode";
import { afterStationUpdate, effectiveState, feedRows, feedSummary, packetLabel, simulatedPws, type ReturnIssue } from "./feeds";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
import { readDashboard } from "./dashboard";
import { HeaderBar } from "./components/HeaderBar";
import { StationOverview } from "./components/StationOverview";
import { WaterfallStrip } from "./components/WaterfallStrip";
import type { DispatchTask, StagedRequest } from "./dispatch";
import type {
  AppConfig,
  AppMode,
  CommsContact,
  DashboardPayload,
  StationReport,
  HFStation,
  MapLayerFlags,
  PwsConfig,
  PwsReading,
  SavedLocation,
  ThemePack,
  UnitSystem,
} from "./types";

// Overview can start without loading the map renderer or the full instrument panels.
const WeatherView = React.lazy(() => import("./components/WeatherView").then(m => ({ default: m.WeatherView })));
const CommsView = React.lazy(() => import("./components/CommsView").then(m => ({ default: m.CommsView })));
const SpaceWeatherView = React.lazy(() => import("./components/SpaceWeatherView").then(m => ({ default: m.SpaceWeatherView })));
const WxDispatchView = React.lazy(() => import("./components/WxDispatchView").then(m => ({ default: m.WxDispatchView })));
const NetworkView = React.lazy(() => import("./network/NetworkView"));
const WeatherIntelligence = React.lazy(() => import("./components/WeatherIntelligence").then(m => ({default: m.WeatherIntelligence})));
const OfflineFieldModal = React.lazy(() => import("./components/OfflineFieldModal").then(m => ({default: m.OfflineFieldModal})));
const LocationModal = React.lazy(() => import("./components/Modals").then(m => ({default: m.LocationModal})));
const PayloadModal = React.lazy(() => import("./components/Modals").then(m => ({default: m.PayloadModal})));
const PwsModal = React.lazy(() => import("./components/Modals").then(m => ({default: m.PwsModal})));
const ThemeModal = React.lazy(() => import("./components/Modals").then(m => ({default: m.ThemeModal})));
const X6100PreviewModal = React.lazy(() => import("./components/Modals").then(m => ({default: m.X6100PreviewModal})));
type ToastTone = "ok" | "info" | "warn" | "err";

interface ToastItem {
  id: number;
  message: string;
  tone: ToastTone;
}


const MODEL_LABELS: Record<string, string> = {
  best_match: "Best Match",
  gfs_seamless: "GFS",
  ecmwf_ifs025: "ECMWF",
  icon_seamless: "ICON",
};

function applyThemeCss(theme: ThemePack) {
  const root = document.documentElement;
  root.dataset.theme = theme.id;
  for (const [k, v] of Object.entries(theme.css)) {
    root.style.setProperty(k, v);
  }
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === "AbortError";
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable;
}

export default function App() {
  const desk = useWeatherLayout();
  const shortcuts = useStationShortcuts();
  const field = useFieldDisplay();
  const inField = field.display !== "desk";
  const [guideRun, setGuideRun] = useState(0);
  const [stagedRequest, setStagedRequest] = useState<StagedRequest | null>(null);
  const [mode, setMode] = useState<AppMode>("weather");
  const [dispatchTask, setDispatchTask] = useState<DispatchTask>("compose");
  function openDispatch(task: DispatchTask) {
    setDispatchTask(task);
    setMode("dispatch");
  }
  const findTools = useRef<HTMLButtonElement>(null);
  const [commsTool, setCommsTool] = useState<CommsTool | null>(null);
  useEffect(() => { if (mode !== "comms") setCommsTool(null); }, [mode]);
  const [config, setConfig] = useState<AppConfig | null>(null);
  const network = useNetwork(config?.callsign || "", mode === "mail" || mode === "channels");
  const [stagedMail, setStagedMail] = useState<StagedMail>(() => new Map());
  const composeMail = network.profile ? stagedMail.get(network.profile) ?? null : null;
  useEffect(() => {
    setStagedMail(pending => mode === "mail" ? bindMailProfile(pending, network.profile)
      : pending.size ? new Map() : pending);
  }, [mode, network.profile]);
  const stageMail = (content: Content) => {
    setStagedMail(pending => new Map(pending).set(network.profile, content));
    setMode("mail");
  };
  const onComposed = useCallback(() => {
    setStagedMail(pending => finishStagedMail(pending, network.profile, composeMail));
  }, [network.profile, composeMail]);
  const [activeLocation, setActiveLocation] = useState<SavedLocation | null>(null);
  const [themes, setThemes] = useState<ThemePack[]>([]);
  const [activeTheme, setActiveTheme] = useState<ThemePack | null>(null);
  const [stations, setStations] = useState<HFStation[]>([]);
  const [activeStation, setActiveStation] = useState<HFStation | null>(null);
  const [contacts, setContacts] = useState<CommsContact[]>([]);
  const [dashboard, setDashboard] = useState<DashboardPayload | null>(null);
  const [earlyStation, setEarlyStation] = useState<StationReport | null>(null);
  const activeHfRxId = dashboard?.hf_rx_meta?.packet_id ?? null;
  const [inbox] = useState(() => createInbox(api));
  const inboxState = React.useSyncExternalStore(inbox.subscribe, inbox.getSnapshot, inbox.getSnapshot);
  const [returnIssue, setReturnIssue] = useState<ReturnIssue>(null);
  const [homeReading, setHomeReading] = useState<PwsReading | null>(null);
  const viewingPacket = useRef(false);
  viewingPacket.current = !!activeHfRxId;
  useEffect(() => {
    const refresh = () => { void inbox.refresh(); };
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [inbox]);
  const [syncFailed, setSyncFailed] = useState(false);
  const [clock, setClock] = useState(Date.now);
  useEffect(() => {
    const id = window.setInterval(() => setClock(Date.now()), 15_000);
    return () => window.clearInterval(id);
  }, []);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [rfChips, setRfChips] = useState({ pre: true, att: false, atu: true, bwHz: 2400 });

  // Modals
  const [briefing, setBriefing] = useState(false);
  const [showLocations, setShowLocations] = useState(false);
  const [showPws, setShowPws] = useState(false);
  const [showThemeModal, setShowThemeModal] = useState(false);
  const [showX6100, setShowX6100] = useState(false);
  const [showOffline, setShowOffline] = useState(false);
  const [inspect, setInspect] = useState<{ title: string; content: string } | null>(null);

  // Toast notifications
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastIdRef = useRef(0);
  const toastTimersRef = useRef<Map<number, number>>(new Map());

  const dismissToast = useCallback((id: number) => {
    const timer = toastTimersRef.current.get(id);
    if (timer != null) {
      window.clearTimeout(timer);
      toastTimersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const pushToast = useCallback((message: string, tone: ToastTone = "info") => {
    const id = ++toastIdRef.current;
    setToasts((prev) => {
      const next = [...prev, { id, message, tone }];
      if (next.length > 3) {
        for (const dropped of next.slice(0, next.length - 3)) {
          const oldTimer = toastTimersRef.current.get(dropped.id);
          if (oldTimer != null) {
            window.clearTimeout(oldTimer);
            toastTimersRef.current.delete(dropped.id);
          }
        }
        return next.slice(-3);
      }
      return next;
    });
    const timer = window.setTimeout(() => {
      toastTimersRef.current.delete(id);
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 2800);
    toastTimersRef.current.set(id, timer);
  }, []);

  useEffect(() => {
    const timers = toastTimersRef.current;
    return () => {
      for (const timer of timers.values()) {
        window.clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  const dashboardReqIdRef = useRef(0);
  const pendingPacket = useRef<number | null>(null);
  React.useLayoutEffect(() => () => {
    // A packet requested by a workspace or modal must not steal focus after it closes.
    if (pendingPacket.current !== null) {
      if (dashboardReqIdRef.current === pendingPacket.current) {
        dashboardReqIdRef.current++;
        setLoading(false);
      }
      pendingPacket.current = null;
      inbox.setOpening("");
    }
  }, [mode, showOffline, inbox]);
  const dashboardAbortRef = useRef<AbortController | null>(null);
  const homeWrites = useRef(Promise.resolve());
  const modelReqIdRef = useRef(0);
  const themeReqIdRef = useRef(0);
  const activeLocationRef = useRef<SavedLocation | null>(null);
  activeLocationRef.current = activeLocation;
  const configRef = useRef<AppConfig | null>(null);
  configRef.current = config;

  const loadDashboard = useCallback(
    async (locationId?: string, opts?: { notify?: boolean; requireLive?: boolean; initial?: boolean }) => {
      const reqId = ++dashboardReqIdRef.current;
      dashboardAbortRef.current?.abort();
      const controller = new AbortController();
      dashboardAbortRef.current = controller;

      const targetLocId = locationId ?? activeLocationRef.current?.id;
      const startedAt = performance.now();
      setLoading(true);
      setEarlyStation(null);
      try {
        const qs = new URLSearchParams();
        if (targetLocId) qs.set("location_id", targetLocId);
        qs.set("include_synoptic", "true");
        if (opts?.initial) qs.set("progressive", "true");
        const resp = await fetch(`/api/dashboard?${qs.toString()}`, {
          signal: controller.signal,
        });
        const data = await readDashboard(resp, station => {
          if (reqId === dashboardReqIdRef.current && !opts?.requireLive && !viewingPacket.current &&
              station.location.id === targetLocId) setEarlyStation(station);
        });
        if (reqId !== dashboardReqIdRef.current) return;
        const label = feedSummary(data);
        if (!data.hf_rx_meta?.active) setHomeReading(data.weather.pws);
        if (opts?.requireLive && (data.hf_rx_meta?.active || simulatedPws(data) ||
            effectiveState(data.weather.health?.surface) !== "fresh")) {
          // Keep the actionable warning in one place so a stale toast cannot outlive a clear.
          setReturnIssue(simulatedPws(data) ? "simulation" : "unavailable");
          return;
        }
        setSyncFailed(false);
        setReturnIssue(null);
        setDashboard(data);
        setEarlyStation(null);
        setError(null);
        if (opts?.notify) {
          const elapsedMs = Math.max(1, Math.round(performance.now() - startedAt));
          pushToast(`${label} · ${data.location.name} (${elapsedMs} ms)`, label === "LIVE" ? "ok" : "warn");
        }
      } catch (e) {
        if (reqId !== dashboardReqIdRef.current || isAbortError(e)) return;
        if (opts?.requireLive) setReturnIssue("unavailable");
        setSyncFailed(true);
        setError(String(e));
        if (opts?.notify) {
          pushToast("Feed sync failed", "err");
        }
      } finally {
        if (reqId === dashboardReqIdRef.current) {
          setLoading(false);
        }
      }
    },
    [pushToast]
  );

  const handleLoadHfRxDashboard = useCallback(
    (dash: DashboardPayload) => {
      dashboardReqIdRef.current++;
      dashboardAbortRef.current?.abort();
      setLoading(false);
      setReturnIssue(null);
      setDashboard(dash);
      setEarlyStation(null);
      setSyncFailed(false);
      setMode("weather");
      setError(null);
      setShowOffline(false);
      const callsign = dash.hf_rx_meta?.from_callsign || dash.location?.name || "HF-RX";
      pushToast(`${dash.hf_rx_meta ? packetLabel(dash.hf_rx_meta) : "WX2"} · ${callsign} · ${dash.location.grid}`, "ok");
    },
    [pushToast]
  );

  const handleLoadHfRxPacket = useCallback(
    async (packetId: string) => {
      if (inbox.getSnapshot().deleting === packetId) return;
      const reqId = ++dashboardReqIdRef.current;
      pendingPacket.current = reqId;
      inbox.setOpening(packetId);
      dashboardAbortRef.current?.abort();
      setLoading(true);
      try {
        const dash = await api.hfRxDashboard(packetId);
        if (reqId !== dashboardReqIdRef.current) return;
        if (!dash.hf_rx_meta?.active || dash.hf_rx_meta.packet_id !== packetId) {
          throw new Error("Unexpected packet returned. Refresh the inbox.");
        }
        handleLoadHfRxDashboard(dash);
      } catch (e) {
        if (reqId !== dashboardReqIdRef.current) return;
        setLoading(false);
        pushToast(
          `HF-RX load failed: ${e instanceof Error ? e.message : String(e)}`,
          "err"
        );
        void inbox.refresh();
      } finally {
        if (pendingPacket.current === reqId) {
          pendingPacket.current = null;
          inbox.setOpening("");
        }
      }
    },
    [handleLoadHfRxDashboard, pushToast, inbox]
  );

  const handleExitHfRx = useCallback(() => {
    setShowOffline(false);
    const locId = activeLocationRef.current?.id;
    if (locId) void loadDashboard(locId, { notify: true, requireLive: true });
  }, [loadDashboard]);

  const handlePackRouteWx = useCallback(
    async (
      bounds: { lat_min: number; lat_max: number; lon_min: number; lon_max: number },
      label?: string
    ) => {
      const callsign = configRef.current?.callsign || "N0CALL";
      try {
        const res = await inbox.save(api.winlinkGribRequest({
          lat_min: bounds.lat_min,
          lat_max: bounds.lat_max,
          lon_min: bounds.lon_min,
          lon_max: bounds.lon_max,
          fhr: 0,
          from_callsign: callsign,
          station_name: label || "Passage Route",
          ingest: true,
        }));
        if (!res.packet) throw new Error("The inbox did not confirm the save.");
        const wireBytes =
          res.packet?.wire_bytes ??
          res.v2_binary?.wire_bytes ??
          res.v2_binary?.compressed_bytes ??
          0;
        const crcHex = res.packet?.crc32_hex ?? res.v2_binary?.crc32_hex ?? "—";
        pushToast(`Local GFS area saved · f00 · ${wireBytes} B · CRC ${crcHex}`, "ok");
      } catch (e) {
        pushToast(
          `Route WX pack failed: ${e instanceof Error ? e.message : String(e)}`,
          "err"
        );
      }
    },
    [pushToast, inbox]
  );

  useEffect(() => {
    return () => {
      dashboardAbortRef.current?.abort();
    };
  }, []);

  const runBootstrap = useCallback(async (isCancelled: () => boolean) => {
    setLoading(true);
    setError(null);
    try {
      const b = await api.bootstrap();
      if (isCancelled()) return;
      setConfig({ ...b.config, units: normalizeUnits(b.config.units) });
      setActiveLocation(b.active_location);
      activeLocationRef.current = b.active_location;
      setThemes(b.themes);
      setActiveTheme(b.active_theme);
      applyThemeCss(b.active_theme);
      setStations(b.stations);
      setContacts(b.comms_contacts);
      const st =
        b.stations.find((s) => s.id === b.config.radio.active_station_id) ||
        b.stations[0] ||
        null;
      if (st) {
        setActiveStation(st);
        setRfChips((c) => ({ ...c, bwHz: st.bw_hz || 2400 }));
      }
      await loadDashboard(b.active_location.id, {initial: true});
    } catch (e) {
      if (isCancelled()) return;
      setError(String(e));
      setLoading(false);
    }
  }, [loadDashboard]);

  // Initial bootstrap + auto-refresh on product expiry (paused during Off-Grid HF-RX mode)
  useEffect(() => {
    let cancelled = false;
    void runBootstrap(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [runBootstrap]);

  const activeLocId = activeLocation?.id ?? null;
  useEffect(() => {
    if (!activeLocId || activeHfRxId !== null || loading) return;
    // A cached response may expire well before the next five-minute poll.
    const now = Date.now();
    const remaining = dashboard ? feedRows(dashboard).map(([, h]) =>
      effectiveState(h, now) === "fresh" ? Date.parse(h.expires_at!) - now + 1000 : 300_000
    ) : [];
    const delay = Math.max(15_000, Math.min(syncFailed ? 60_000 : 300_000, ...remaining));
    const id = window.setTimeout(() => void loadDashboard(activeLocId), delay);
    return () => window.clearTimeout(id);
  }, [activeLocId, activeHfRxId, loadDashboard, dashboard, loading, syncFailed]);

  const handleSelectTheme = useCallback(
    async (themeId: string) => {
      const reqId = ++themeReqIdRef.current;
      const t = themes.find((x) => x.id === themeId);
      if (t) {
        setActiveTheme(t);
        applyThemeCss(t);
      }
      try {
        const res = await api.patchConfig({ theme_id: themeId });
        if (reqId !== themeReqIdRef.current) return;
        setConfig((prev) => (prev ? { ...prev, theme_id: res.config.theme_id } : res.config));
        setActiveTheme(res.active_theme);
        applyThemeCss(res.active_theme);
        pushToast(`Theme: ${res.active_theme.name}`, "info");
      } catch (e) {
        if (reqId !== themeReqIdRef.current) return;
        setError(String(e));
        pushToast("Theme switch failed", "err");
      }
    },
    [pushToast, themes]
  );

  const handleSelectUnits = async (units: UnitSystem) => {
    const res = await api.patchConfig({ units });
    setConfig(prev => prev && { ...prev, units: normalizeUnits(res.config.units) });
    pushToast("Display units saved", "ok");
  };

  const handleChangeModel = async (forecast_model: string) => {
    const reqId = ++modelReqIdRef.current;
    setConfig((prev) => (prev ? { ...prev, forecast_model } : prev));
    try {
      const res = await api.patchConfig({ forecast_model });
      if (reqId !== modelReqIdRef.current) return;
      setConfig((prev) =>
        prev ? { ...prev, forecast_model: res.config.forecast_model } : res.config
      );
      const label =
        MODEL_LABELS[res.config.forecast_model] ?? res.config.forecast_model.toUpperCase();
      pushToast(`Forecast model → ${label}`, "info");
      const locId = activeLocationRef.current?.id;
      if (locId && !activeHfRxId) await loadDashboard(locId);
    } catch (e) {
      if (reqId !== modelReqIdRef.current) return;
      setError(String(e));
      pushToast("Forecast model switch failed", "err");
    }
  };

  const handleSelectLocation = async (locId: string) => {
    // Beacon coordinates must always come from the last confirmed save.
    // Serialize fast selections and let a newer packet open take precedence.
    const dashboardRequest = dashboardReqIdRef.current;
    const write = homeWrites.current.then(async () => {
      if (locId === activeLocationRef.current?.id) return;
      const res = await api.patchConfig({ active_location_id: locId });
      const home = res.active_location;
      if (home.id !== locId) throw new Error("Home location was not confirmed.");
      setConfig(prev => prev && { ...prev, active_location_id: home.id, locations: res.config.locations });
      setActiveLocation(home);
      activeLocationRef.current = home;
      pushToast(`Home → ${home.name} (${home.grid})`, "ok");
    });
    homeWrites.current = write.catch(() => {});
    const queued = homeWrites.current;
    try {
      await write;
      if (homeWrites.current === queued && dashboardRequest === dashboardReqIdRef.current) {
        await loadDashboard(locId, { requireLive: !!activeHfRxId });
      }
    } catch (e) {
      pushToast("Home change failed. Keeping the previous beacon location.", "err");
    }
  };

  // Serialize configuration writes so rapid preset changes cannot finish out of order.
  const layerWrites = useRef(Promise.resolve());
  const layerRevision = useRef(0);
  const confirmedLayers = useRef<MapLayerFlags | null>(null);
  const handleLayers = (next: MapLayerFlags) => {
    if (!config) return;
    const revision = ++layerRevision.current;
    confirmedLayers.current ??= config.map_layers;
    setConfig(prev => prev && { ...prev, map_layers: next });
    layerWrites.current = layerWrites.current.then(async () => {
      if (revision !== layerRevision.current) return;
      try {
        const result = await api.patchConfig({ map_layers: next });
        confirmedLayers.current = result.config.map_layers;
      } catch {
        if (revision === layerRevision.current) pushToast("Layer settings could not be saved", "err");
      }
      const confirmed = confirmedLayers.current;
      if (confirmed && revision === layerRevision.current) {
        setConfig(prev => prev && { ...prev, map_layers: confirmed });
      }
    });
  };

  const saveMapPoint = async (point: { name: string; grid: string; lat: number; lon: number }) => {
    const res = await api.addLocation({ ...point, make_active: false });
    setConfig(prev => prev && { ...prev, locations: res.config.locations });
    pushToast(`Saved ${res.location.name} · ${res.location.grid}`, "ok");
  };

  const handleSelectStation = (st: HFStation) => {
    setActiveStation(st);
    setRfChips((c) => ({ ...c, bwHz: st.bw_hz || 2400 }));
    api.patchConfig({ radio: { active_station_id: st.id, vfo_a_hz: st.freq_hz } }).catch(() => {});
  };

  const handleStepFreq = (deltaHz: number) => {
    setActiveStation((prev) =>
      prev ? { ...prev, freq_hz: Math.max(100_000, prev.freq_hz + deltaHz) } : prev
    );
  };

  const handleUpdateCallsign = async (callsign: string) => {
    try {
      const res = await api.patchConfig({ callsign });
      setConfig((prev) => (prev ? { ...prev, callsign: res.config.callsign } : res.config));
      pushToast(`Callsign → ${res.config.callsign}`, "ok");
    } catch (e) {
      setError(String(e));
      pushToast("Callsign update failed", "err");
    }
  };

  const applyPws = async (pws: PwsConfig, reading?: PwsReading | null) => {
    setConfig(prev => prev && { ...prev, pws });
    setHomeReading(reading ?? null);
    setReturnIssue(issue => afterStationUpdate(issue, pws.enabled, pws.prefer_local_surface));
    pushToast(reading === null ? "PWS reading cleared" : reading
      ? `PWS simulated · ${reading.station_name}` : `PWS saved · ${pws.station_name || pws.mode}`, "ok");
    // A pre-change Home request must not reinstate a warning or switch away from a packet.
    if (pendingPacket.current !== null) return;
    if (viewingPacket.current) {
      dashboardReqIdRef.current++;
      dashboardAbortRef.current?.abort();
      setLoading(false);
      return;
    }
    const locId = activeLocationRef.current?.id;
    if (locId) await loadDashboard(locId);
  };

  const handleSavePws = async (pws: Partial<PwsConfig>) => {
    const res = await api.patchConfig({ pws });
    await applyPws(res.config.pws);
  };

  const closeAllModals = useCallback(() => {
    setShowLocations(false);
    setShowPws(false);
    setShowThemeModal(false);
    setShowX6100(false);
    setShowOffline(false);
    setInspect(null);
  }, []);

  const anyModalOpen =
    showLocations || showPws || showThemeModal || showX6100 || showOffline || Boolean(inspect);

  // Global keyboard shortcuts (paused whenever any modal is open except Escape / O toggle)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (document.querySelector("dialog[open]") || e.defaultPrevented) return;
      if (e.key === "Escape") {
        if (anyModalOpen) {
          e.preventDefault();
          closeAllModals();
        }
        return;
      }

      if (!shortcuts || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
      if (isEditableTarget(e.target)) return;

      const k = e.key.toLowerCase();
      if (k === "o") {
        const otherModalOpen =
          showLocations || showPws || showThemeModal || showX6100 || Boolean(inspect);
        if (!otherModalOpen) {
          e.preventDefault();
          setShowOffline((v) => !v);
        }
        return;
      }

      if (anyModalOpen) return;

      if (k === "k" && !e.repeat) {
        e.preventDefault();
        findTools.current?.click();
      } else if (k === "b" && !e.repeat) {
        e.preventDefault();
        setBriefing(true);
      } else if (k === "m" && mode === "weather" && !e.repeat) {
        e.preventDefault();
        desk.setFocus(f => !f);
      } else if (k === "1") {
        e.preventDefault();
        setMode("weather");
      } else if (k === "2") {
        e.preventDefault();
        setMode("comms");
      } else if (k === "3") {
        e.preventDefault();
        setMode("space");
      } else if (k === "4") {
        e.preventDefault();
        setMode("dispatch");
      } else if (k === "5" || k === "6") {
        e.preventDefault();
        setMode(k === "5" ? "mail" : "channels");
      } else if (k === "r") {
        e.preventDefault();
        if (activeHfRxId) {
          setShowOffline(true);
          return;
        }
        const locId = activeLocationRef.current?.id;
        if (locId) void loadDashboard(locId, { notify: true });
      } else if (k === "l") {
        e.preventDefault();
        closeAllModals();
        setShowLocations(true);
      } else if (k === "p") {
        e.preventDefault();
        closeAllModals();
        setShowPws(true);
      } else if (k === "x") {
        e.preventDefault();
        closeAllModals();
        setShowX6100(true);
      } else if (k === "t") {
        e.preventDefault();
        if (inField) pushToast("Switch Field to Desktop to change theme", "info");
        else if (themes.length > 1 && activeTheme) {
          const idx = themes.findIndex((t) => t.id === activeTheme.id);
          const nextTheme = themes[(idx + 1) % themes.length];
          if (nextTheme) void handleSelectTheme(nextTheme.id);
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    activeTheme,
    mode,
    desk.setFocus,
    shortcuts,
    inField,
    pushToast,
    anyModalOpen,
    activeHfRxId,
    closeAllModals,
    handleSelectTheme,
    inspect,
    loadDashboard,
    showLocations,
    showPws,
    showThemeModal,
    showX6100,
    themes,
  ]);

  if (!config || !activeLocation || !activeTheme || !activeStation) {
    return (
      <div
        className="app-shell"
        style={{ alignItems: "center", justifyContent: "center", gap: 10 }}
      >
        <div style={{ fontSize: 15, fontWeight: 700, color: "var(--accent)" }}>
          INITIALIZING SKYWAVE…
        </div>
        {error && (
          <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 8 }}>
            <div style={{ color: "var(--err)", maxWidth: 560, textAlign: "center" }}>{error}</div>
            <button
              className="btn-primary"
              onClick={() => void runBootstrap(() => false)}
            >
              [RETRY]
            </button>
          </div>
        )}
      </div>
    );
  }

  // Never replace a complete report during refresh or expose partial data to
  // packet exports. A failed auxiliary feed may still leave usable weather.
  const weatherView = dashboard ?? (earlyStation?.location.id === activeLocation.id ? earlyStation : null);
  const viewing = weatherView?.location ?? activeLocation;
  const summary = feedSummary(dashboard, syncFailed, clock);
  const localSensor = dashboard?.weather.pws;
  const usingSensor = !activeHfRxId && Object.values(dashboard?.weather.current.sources ?? {}).some(s => s?.startsWith("PWS:"));
  const sensorStatus = activeHfRxId ? "HOME · PACKET VIEW"
    : !config.pws.enabled ? "OFF"
    : !localSensor ? "WAITING"
    : localSensor.source === "simulation" ? (usingSensor ? "SIMULATED" : "SIM · MONITOR")
    : usingSensor ? localSensor.station_name : config.pws.prefer_local_surface ? "NOT FUSED" : "MONITOR";
  const refresh = () => activeHfRxId ? setShowOffline(true) : void loadDashboard(activeLocation.id, { notify: true });
  const wx = dashboard?.wx_bundle?.v2_binary;
  const weather: WeatherSource | undefined = wx?.wire_b64 && !activeHfRxId ? {
    title: "Weather snapshot · " + viewing.grid,
    simulated: simulatedPws(dashboard), wire: wx.wire_b64, crc: wx.crc32_hex,
  } : undefined;
  return (
    <InboxContext.Provider value={{ store: inbox, active: activeHfRxId, open: handleLoadHfRxPacket, units: config.units,
      weather, draftWeather: source => {
        closeAllModals();
        stageMail(weatherMail(source));
      } }}>
    <FieldContext.Provider value={inField}>
    <RedFilter />
    <div className={inField ? "app-shell field field-" + field.display : "app-shell"}
      data-workspace={mode} data-overview={mode === "weather" && desk.overview}>
      <React.Suspense fallback={null}>
      {briefing && <WeatherIntelligence dashboard={dashboard} units={config.units} syncFailed={syncFailed}
        onClose={() => setBriefing(false)} profile={network.profile}
        onDraft={draft => { setBriefing(false); stageMail({kind:"mail", ...draft}); }} />}
      </React.Suspense>
      <HeaderBar
        network={network}
        findTools={findTools}
        onCompose={() => stageMail({kind:"mail",body:""})}
        onNetworkTool={page=>{
          network.setDialog(page);
          if (mode!=="channels" && mode!=="mail") setMode("mail");
        }}
        onCommsTool={tool => { setMode("comms"); setCommsTool(tool); }}
        onDispatchTask={openDispatch}
        onBriefing={() => setBriefing(true)}
        onOverview={() => { setMode("weather"); desk.startOverview(); }}
        onWeatherDesk={() => { setMode("weather"); if (desk.overview) desk.setEasy(desk.easy); }}
        field={field}
        onGuide={() => setGuideRun(n => n + 1)}
        mode={mode}
        setMode={setMode}
        config={config}
        activeLocation={viewing}
        homeLocation={activeLocation}
        activeStation={activeStation}
        themes={themes}
        activeTheme={activeTheme}
        dashboard={weatherView}
        loading={loading}
        failed={syncFailed}
        onRefresh={refresh}
        onSelectTheme={handleSelectTheme}
        onSelectUnits={handleSelectUnits}
        onOpenLocations={() => setShowLocations(true)}
        onOpenPws={() => setShowPws(true)}
        onOpenThemeModal={() => setShowThemeModal(true)}
        onOpenX6100Preview={() => setShowX6100(true)}
        onUpdateCallsign={handleUpdateCallsign}
        rfChips={rfChips}
        onToggleRfChip={(chip) => setRfChips((c) => ({ ...c, [chip]: !c[chip] }))}
        onOpenOffline={() => setShowOffline(true)}
        onExitHfRx={handleExitHfRx}
      />

      {dashboard?.hf_rx_meta?.active && (
        <div
          className="hfrx-banner"
          role="status"
          aria-live="polite"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: "4px 10px",
            padding: "4px 10px",
            background:
              "linear-gradient(90deg, var(--warn-bg) 0%, color-mix(in srgb, var(--warn-bg) 70%, var(--panel) 30%) 100%)",
            borderBottom: "1px solid var(--warn)",
            color: "var(--text-value)",
            fontFamily: "var(--font-mono)",
            fontSize: 10.5,
            lineHeight: 1.35,
            flexShrink: 0,
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              flexWrap: "wrap",
              gap: "4px 10px",
              minWidth: 0,
            }}
          >
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                fontWeight: 700,
                color: "var(--warn)",
                letterSpacing: "0.06em",
                whiteSpace: "nowrap",
              }}
            >
              <span
                aria-hidden="true"
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: "50%",
                  background: "var(--warn)",
                  boxShadow: "0 0 7px var(--warn)",
                  flexShrink: 0,
                }}
              />
              {packetLabel(dashboard.hf_rx_meta)}
            </span>
            <span style={{ whiteSpace: "nowrap" }}>
              FROM{" "}
              <strong style={{ color: "var(--warn)" }}>
                {dashboard.hf_rx_meta.from_callsign || "UNKNOWN"}
              </strong>
            </span>
            <span style={{ color: "var(--text-soft)", whiteSpace: "nowrap" }}>
              VIEWING{" "}
              <strong style={{ color: "var(--text-value)" }}>
                {dashboard.location.name}
              </strong>{" "}
              ({dashboard.location.grid})
            </span>
            <span style={{ color: "var(--text-soft)", whiteSpace: "nowrap" }}>
              {dashboard.hf_rx_meta.wire_bytes} B · CRC{" "}
              <strong style={{ color: "var(--accent)" }}>
                {dashboard.hf_rx_meta.crc32_hex}
              </strong>
            </span>
            <span style={{ color: "var(--text-dim)", whiteSpace: "nowrap" }}>
              {packetTime(inboxState.packets.find(p => p.id === activeHfRxId))} · Saved {formatUtc(Date.parse(dashboard.hf_rx_meta.received_at))}
            </span>
          </div>
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              flexShrink: 0,
            }}
          >
            {returnIssue === "simulation" && (
              <button type="button" className="bracket-btn" onClick={() => setShowPws(true)}>
                Home is simulated · Open PWS to clear
              </button>
            )}
            {returnIssue === "unavailable" && <strong style={{ color: "var(--warn)" }}>Still viewing packet · Home data unavailable</strong>}
            <button
              type="button"
              className="bracket-btn"
              onClick={() => setShowOffline(true)}
              style={{
                fontSize: 9.5,
                padding: "2px 7px",
                borderColor: "var(--warn)",
                color: "var(--warn)",
                background: "transparent",
              }}
            >
              Switch packet
            </button>
            <button
              type="button"
              className="bracket-btn"
              onClick={handleExitHfRx}
              disabled={loading}
              style={{
                fontSize: 9.5,
                padding: "2px 7px",
                borderColor: "var(--ok)",
                color: "var(--ok)",
                background: "var(--ok-bg)",
              }}
            >
              {loading ? "Checking…" : returnIssue ? "Retry live" : "Return to live"} · Home {activeLocation.grid}
            </button>
          </div>
        </div>
      )}

      {error && (
        <div className="error-banner" role="alert">
          <span className="error-banner-msg">FEED ERROR: {error}</span>
          <div className="error-banner-actions">
            <button
              className="error-banner-btn"
              onClick={activeHfRxId ? handleExitHfRx : refresh}
              disabled={loading}
            >
              [RETRY]
            </button>
            <button
              className="error-banner-btn"
              onClick={() => setError(null)}
              aria-label="Dismiss error"
              title="Dismiss error"
            >
              ×
            </button>
          </div>
        </div>
      )}

      <FirstRun run={guideRun} home={activeLocation.grid} viewed={viewing.grid} summary={summary}
        packet={!!activeHfRxId} onLocations={() => setShowLocations(true)}
        onOverview={() => { setMode("weather"); desk.startOverview(); }}
        onEasy={() => { setMode("weather"); desk.startEasy(); }}
        onDispatch={() => openDispatch("compose")} onOffline={() => setShowOffline(true)} />
      <WorkspaceProvider>
      <div className="workspace">
        <React.Suspense fallback={<div className="sky-loading" role="status">Opening {mode}…</div>}>
        {mode === "weather" && desk.overview && (
          <StationOverview desk={desk} dashboard={weatherView} location={viewing} homeId={activeLocation.id} units={config.units} now={clock}
            failed={syncFailed} loading={loading} onRefresh={refresh} onBriefing={() => setBriefing(true)}
            onLocations={() => setShowLocations(true)} onOffline={() => setShowOffline(true)} />
        )}
        {mode === "weather" && !desk.overview && (
          <WeatherView
            desk={desk}
            syncFailed={syncFailed}
            config={config}
            activeLocation={viewing}
            activeStation={activeStation}
            stations={stations}
            dashboard={weatherView}
            units={config.units}
            layers={config.map_layers}
            onLayers={handleLayers}
            onSavePoint={saveMapPoint}
            onSelectLocation={handleSelectLocation}
            onSelectStation={handleSelectStation}
            onStepFreq={handleStepFreq}
            onChangeBw={(bwHz) => setRfChips((c) => ({ ...c, bwHz }))}
            onChangeModel={handleChangeModel}
            onOpenLocations={() => setShowLocations(true)}
            onOpenX6100Preview={() => setShowX6100(true)}
            onInspectPayload={(title, content) => setInspect({ title, content })}
            onLoadHfRxPacket={handleLoadHfRxPacket}
            onPackRouteWx={handlePackRouteWx}
            onOpenOffline={() => setShowOffline(true)}
            bwHz={rfChips.bwHz}
          />
        )}

        {(mode === "mail" || mode === "channels") && (
          <NetworkView key={network.profile} {...network} mode={mode} homeCall={config.callsign} changeView={setMode}
            notify={pushToast} compose={composeMail} onComposed={onComposed} />
        )}
        {mode === "comms" && (
          <CommsView
            tool={commsTool} onToolOpened={() => setCommsTool(null)}
            homeLocation={activeLocation}
            onOpenDispatch={() => openDispatch("compose")}
            stagedRequest={stagedRequest}
            onClearRequest={() => setStagedRequest(null)}
            config={config}
            location={viewing}
            contacts={contacts}
            dashboard={dashboard}
            onInspectPayload={(title, content) => setInspect({ title, content })}
            onLoadHfRxDashboard={handleLoadHfRxDashboard}
          />
        )}

        {mode === "space" && (
          <SpaceWeatherView units={config.units} location={viewing} dashboard={dashboard} />
        )}

        {mode === "dispatch" && (
          <WxDispatchView
            task={dispatchTask} setTask={setDispatchTask}
            onStageRequest={command => {
              setStagedRequest({ command, created: new Date().toISOString() });
              setMode("comms");
            }}
            config={config}
            location={activeLocation}
            dashboard={dashboard}
            units={config.units}
            onInspectPayload={(title, content) => setInspect({ title, content })}
            onLoadHfRxPacket={handleLoadHfRxPacket}
            onOpenOffline={() => setShowOffline(true)}
          />
        )}
        </React.Suspense>
      </div>

      </WorkspaceProvider>

      {!inField && mode !== "mail" && mode !== "channels" && !(mode === "weather" && (desk.focus || desk.easy || desk.overview)) && desk.prefs.dock !== "hidden" && (
        <WaterfallStrip station={activeStation} theme={activeTheme} bwHz={rfChips.bwHz}
          compact={desk.prefs.dock === "compact"}
          setCompact={value => desk.update({ dock: value ? "compact" : "expanded" })} />
      )}

      <div className="status-bar">
        {mode === "mail" || mode === "channels" ? <>
          <span className="network-status"><strong>{network.profile}</strong> · Local station</span>
          <span>Local storage · No RF</span>
        </> : <>
        <div style={{ display: "flex", gap: 14 }}>
          <span>
            STATUS <strong style={{color: summary === "LIVE" ? "var(--ok)" : "var(--warn)"}}>
              {loading ? "SYNCING" : summary}
            </strong>
          </span>
          <span>
            HOME <strong style={{ color: "var(--text-soft)" }}>{activeLocation.name}</strong> ({activeLocation.grid})
          </span>
          <span>
            PWS:{" "}
            <strong style={{ color: usingSensor && localSensor?.source !== "simulation" ? "var(--ok)" : "var(--text-soft)" }}>
              {sensorStatus}
            </strong>
          </span>
        </div>
        <div style={{ display: "flex", gap: 14 }}>
          <span>
            CPU: {dashboard?.system.cpu_pct ?? 0}% · RAM: {dashboard?.system.mem_mb ?? 0} MB
          </span>
          <span>TX SIM · NO RF</span>
          <span>{viewing.id !== activeLocation.id ? `VIEW ${viewing.grid}` : inField ? "FIELD " + field.display.toUpperCase() : activeTheme.name}</span>
        </div>
        </>}
      </div>

      <React.Suspense fallback={null}>
      {showLocations && (
        <LocationModal
          config={config}
          onClose={() => setShowLocations(false)}
          onSelect={handleSelectLocation}
          onAdded={(nextCfg) => {
            const prevIds = new Set(config.locations.map((l) => l.id));
            const added = nextCfg.locations.find((l) => !prevIds.has(l.id));
            setConfig(prev => prev && { ...prev, active_location_id: nextCfg.active_location_id, locations: nextCfg.locations });
            const loc = nextCfg.locations.find((l) => l.id === nextCfg.active_location_id);
            if (loc) {
              setActiveLocation(loc);
              activeLocationRef.current = loc;
              void loadDashboard(loc.id, { requireLive: !!activeHfRxId });
            }
            if (added) {
              pushToast(`Home added → ${added.name} (${added.grid})`, "ok");
            } else if (loc) {
              pushToast(`Home → ${loc.name} (${loc.grid})`, "ok");
            }
          }}
          onDeleted={(nextCfg) => {
            const nextIds = new Set(nextCfg.locations.map((l) => l.id));
            const removed = config.locations.find((l) => !nextIds.has(l.id));
            setConfig(prev => prev && { ...prev, active_location_id: nextCfg.active_location_id, locations: nextCfg.locations });
            const loc = nextCfg.locations.find((l) => l.id === nextCfg.active_location_id);
            if (loc && loc.id !== activeLocation.id) {
              setActiveLocation(loc);
              activeLocationRef.current = loc;
              void loadDashboard(loc.id, { requireLive: !!activeHfRxId });
            }
            if (removed) {
              pushToast(`QTH removed: ${removed.name}`, "warn");
            }
          }}
        />
      )}

      {showPws && (
        <PwsModal
          config={config}
          homeReading={homeReading}
          viewingPacket={!!activeHfRxId}
          onClose={() => setShowPws(false)}
          onSavePws={handleSavePws}
          onReading={applyPws}
        />
      )}

      {showThemeModal && (
        <ThemeModal
          activeTheme={activeTheme}
          onClose={() => setShowThemeModal(false)}
          onImported={async (newTheme) => {
            setThemes((prev) => [...prev.filter((t) => t.id !== newTheme.id), newTheme]);
            await handleSelectTheme(newTheme.id);
          }}
        />
      )}

      {showX6100 && (
        <X6100PreviewModal
          dashboard={dashboard}
          activeTheme={activeTheme}
          units={config.units}
          onClose={() => setShowX6100(false)}
        />
      )}

      {showOffline && (
        <OfflineFieldModal
          dashboard={dashboard}
          activeLocation={activeLocation}
          onExitHfRx={handleExitHfRx}
          onClose={() => setShowOffline(false)}
        />
      )}

      {inspect && (
        <PayloadModal
          title={inspect.title}
          content={inspect.content}
          onClose={() => setInspect(null)}
        />
      )}

      </React.Suspense>
      {toasts.length > 0 && (
        <div className="toast-stack" role="status" aria-live="polite">
          {toasts.map((t) => {
            const toneColor =
              t.tone === "ok"
                ? "var(--ok)"
                : t.tone === "warn"
                ? "var(--warn)"
                : t.tone === "err"
                ? "var(--err)"
                : "var(--accent)";
            return (
              <button
                key={t.id}
                type="button"
                className={`toast-item ${t.tone}`}
                onClick={() => dismissToast(t.id)}
                title="Click to dismiss"
              >
                <span
                  aria-hidden="true"
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: "50%",
                    background: toneColor,
                    flexShrink: 0,
                    boxShadow: `0 0 6px ${toneColor}`,
                  }}
                />
                <span
                  style={{
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  {t.message}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
    </FieldContext.Provider>
    </InboxContext.Provider>
  );
}
