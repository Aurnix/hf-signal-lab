import React, { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
import { CommsView } from "./components/CommsView";
import { HeaderBar } from "./components/HeaderBar";
import {
  LocationModal,
  PayloadModal,
  PwsModal,
  ThemeModal,
  X6100PreviewModal,
} from "./components/Modals";
import { SpaceWeatherView } from "./components/SpaceWeatherView";
import { WaterfallStrip } from "./components/WaterfallStrip";
import { WeatherView } from "./components/WeatherView";
import type {
  AppConfig,
  AppMode,
  CommsContact,
  DashboardPayload,
  HFStation,
  MapLayerFlags,
  PwsConfig,
  SavedLocation,
  ThemePack,
  UnitSystem,
} from "./types";

type ToastTone = "ok" | "info" | "warn" | "err";

interface ToastItem {
  id: number;
  message: string;
  tone: ToastTone;
}

const UNIT_LABELS: Record<UnitSystem, string> = {
  imperial: "Imperial (°F · kt · hPa)",
  metric: "Metric (°C · km/h · hPa)",
  aviation: "Aviation (°C · kt · inHg)",
};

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
  const [mode, setMode] = useState<AppMode>("weather");
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [activeLocation, setActiveLocation] = useState<SavedLocation | null>(null);
  const [themes, setThemes] = useState<ThemePack[]>([]);
  const [activeTheme, setActiveTheme] = useState<ThemePack | null>(null);
  const [stations, setStations] = useState<HFStation[]>([]);
  const [activeStation, setActiveStation] = useState<HFStation | null>(null);
  const [contacts, setContacts] = useState<CommsContact[]>([]);
  const [dashboard, setDashboard] = useState<DashboardPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [rfChips, setRfChips] = useState({ pre: true, att: false, atu: true, bwHz: 2400 });

  // Modals
  const [showLocations, setShowLocations] = useState(false);
  const [showPws, setShowPws] = useState(false);
  const [showThemeModal, setShowThemeModal] = useState(false);
  const [showX6100, setShowX6100] = useState(false);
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
  const dashboardAbortRef = useRef<AbortController | null>(null);
  const locSelectReqIdRef = useRef(0);
  const modelReqIdRef = useRef(0);
  const themeReqIdRef = useRef(0);
  const activeLocationRef = useRef<SavedLocation | null>(null);
  activeLocationRef.current = activeLocation;

  const loadDashboard = useCallback(
    async (locationId?: string, opts?: { notify?: boolean }) => {
      const reqId = ++dashboardReqIdRef.current;
      dashboardAbortRef.current?.abort();
      const controller = new AbortController();
      dashboardAbortRef.current = controller;

      const targetLocId = locationId ?? activeLocationRef.current?.id;
      const startedAt = performance.now();
      setLoading(true);
      try {
        const qs = new URLSearchParams();
        if (targetLocId) qs.set("location_id", targetLocId);
        qs.set("include_synoptic", "true");
        const resp = await fetch(`/api/dashboard?${qs.toString()}`, {
          signal: controller.signal,
        });
        if (!resp.ok) {
          const txt = await resp.text();
          throw new Error(`${resp.status} ${resp.statusText}: ${txt}`);
        }
        const data = (await resp.json()) as DashboardPayload;
        if (reqId !== dashboardReqIdRef.current) return;
        setDashboard(data);
        setError(null);
        if (opts?.notify) {
          const elapsedMs = Math.max(1, Math.round(performance.now() - startedAt));
          pushToast(`Feeds synced (${elapsedMs} ms)`, "ok");
        }
      } catch (e) {
        if (reqId !== dashboardReqIdRef.current || isAbortError(e)) return;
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
      setConfig(b.config);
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
      await loadDashboard(b.active_location.id);
    } catch (e) {
      if (isCancelled()) return;
      setError(String(e));
      setLoading(false);
    }
  }, [loadDashboard]);

  // Initial bootstrap + auto-refresh every 5 minutes
  useEffect(() => {
    let cancelled = false;
    void runBootstrap(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [runBootstrap]);

  const activeLocId = activeLocation?.id ?? null;
  useEffect(() => {
    if (!activeLocId) return;
    const id = window.setInterval(() => {
      void loadDashboard(activeLocId);
    }, 300_000);
    return () => window.clearInterval(id);
  }, [activeLocId, loadDashboard]);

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
    try {
      setConfig((prev) => (prev ? { ...prev, units } : prev));
      const res = await api.patchConfig({ units });
      setConfig((prev) => (prev ? { ...prev, units: res.config.units } : res.config));
      pushToast(`Units: ${UNIT_LABELS[res.config.units] ?? res.config.units}`, "info");
    } catch (e) {
      setError(String(e));
      pushToast("Units update failed", "err");
    }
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
      if (locId) await loadDashboard(locId);
    } catch (e) {
      if (reqId !== modelReqIdRef.current) return;
      setError(String(e));
      pushToast("Forecast model switch failed", "err");
    }
  };

  const handleSelectLocation = async (locId: string) => {
    const reqId = ++locSelectReqIdRef.current;
    const optimisticLoc = config?.locations.find((l) => l.id === locId);
    if (optimisticLoc) {
      setActiveLocation(optimisticLoc);
      activeLocationRef.current = optimisticLoc;
      setConfig((prev) => (prev ? { ...prev, active_location_id: locId } : prev));
    }
    const dashPromise = loadDashboard(locId);
    try {
      const res = await api.patchConfig({ active_location_id: locId });
      if (reqId !== locSelectReqIdRef.current) return;
      setConfig((prev) =>
        prev
          ? {
              ...prev,
              active_location_id: res.active_location.id,
              locations: res.config.locations,
            }
          : res.config
      );
      setActiveLocation(res.active_location);
      activeLocationRef.current = res.active_location;
      pushToast(`QTH → ${res.active_location.name} (${res.active_location.grid})`, "ok");
    } catch (e) {
      if (reqId !== locSelectReqIdRef.current) return;
      setError(String(e));
      pushToast("Location switch failed", "err");
    }
    await dashPromise;
  };

  const handleToggleLayer = async (key: keyof MapLayerFlags) => {
    if (!config) return;
    const prevLayers = config.map_layers;
    const next = { ...prevLayers, [key]: !prevLayers[key] };
    setConfig((prev) => (prev ? { ...prev, map_layers: next } : prev));
    try {
      const res = await api.patchConfig({ map_layers: next });
      setConfig((prev) => (prev ? { ...prev, map_layers: res.config.map_layers } : res.config));
    } catch (e) {
      setConfig((prev) => (prev ? { ...prev, map_layers: prevLayers } : prev));
      setError(String(e));
    }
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

  const handleSavePws = async (pws: Partial<PwsConfig>) => {
    const res = await api.patchConfig({ pws });
    setConfig((prev) => (prev ? { ...prev, pws: res.config.pws } : res.config));
    pushToast(`PWS saved: ${res.config.pws.station_name || res.config.pws.mode}`, "ok");
    const locId = activeLocationRef.current?.id;
    if (locId) await loadDashboard(locId);
  };

  const closeAllModals = useCallback(() => {
    setShowLocations(false);
    setShowPws(false);
    setShowThemeModal(false);
    setShowX6100(false);
    setInspect(null);
  }, []);

  const anyModalOpen =
    showLocations || showPws || showThemeModal || showX6100 || Boolean(inspect);

  // Global keyboard shortcuts (paused whenever any modal is open except Escape)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (anyModalOpen) {
          e.preventDefault();
          closeAllModals();
        }
        return;
      }

      if (anyModalOpen) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (isEditableTarget(e.target)) return;

      const k = e.key.toLowerCase();
      if (k === "1") {
        e.preventDefault();
        setMode("weather");
      } else if (k === "2") {
        e.preventDefault();
        setMode("comms");
      } else if (k === "3") {
        e.preventDefault();
        setMode("space");
      } else if (k === "r") {
        e.preventDefault();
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
        if (themes.length > 1 && activeTheme) {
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
    anyModalOpen,
    closeAllModals,
    handleSelectTheme,
    loadDashboard,
    themes,
  ]);

  if (!config || !activeLocation || !activeTheme || !activeStation) {
    return (
      <div
        className="app-shell"
        style={{ alignItems: "center", justifyContent: "center", gap: 10 }}
      >
        <div style={{ fontSize: 15, fontWeight: 700, color: "var(--accent)" }}>
          INITIALIZING HF-AI SIGNAL LAB…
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

  return (
    <div className="app-shell">
      <HeaderBar
        mode={mode}
        setMode={setMode}
        config={config}
        activeLocation={activeLocation}
        activeStation={activeStation}
        themes={themes}
        activeTheme={activeTheme}
        dashboard={dashboard}
        loading={loading}
        onRefresh={() => void loadDashboard(activeLocation.id, { notify: true })}
        onSelectTheme={handleSelectTheme}
        onSelectUnits={handleSelectUnits}
        onOpenLocations={() => setShowLocations(true)}
        onOpenPws={() => setShowPws(true)}
        onOpenThemeModal={() => setShowThemeModal(true)}
        onOpenX6100Preview={() => setShowX6100(true)}
        onUpdateCallsign={handleUpdateCallsign}
        rfChips={rfChips}
        onToggleRfChip={(chip) => setRfChips((c) => ({ ...c, [chip]: !c[chip] }))}
      />

      {error && (
        <div className="error-banner" role="alert">
          <span className="error-banner-msg">FEED ERROR: {error}</span>
          <div className="error-banner-actions">
            <button
              className="error-banner-btn"
              onClick={() => void loadDashboard(activeLocation.id, { notify: true })}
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

      <div className="workspace">
        {mode === "weather" && (
          <WeatherView
            config={config}
            activeLocation={activeLocation}
            activeStation={activeStation}
            stations={stations}
            dashboard={dashboard}
            units={config.units}
            layers={config.map_layers}
            onToggleLayer={handleToggleLayer}
            onSelectLocation={handleSelectLocation}
            onSelectStation={handleSelectStation}
            onStepFreq={handleStepFreq}
            onChangeBw={(bwHz) => setRfChips((c) => ({ ...c, bwHz }))}
            onChangeModel={handleChangeModel}
            onOpenLocations={() => setShowLocations(true)}
            onOpenX6100Preview={() => setShowX6100(true)}
            onInspectPayload={(title, content) => setInspect({ title, content })}
            bwHz={rfChips.bwHz}
          />
        )}

        {mode === "comms" && (
          <CommsView
            config={config}
            location={activeLocation}
            contacts={contacts}
            dashboard={dashboard}
            onInspectPayload={(title, content) => setInspect({ title, content })}
          />
        )}

        {mode === "space" && (
          <SpaceWeatherView location={activeLocation} dashboard={dashboard} />
        )}
      </div>

      <WaterfallStrip station={activeStation} theme={activeTheme} bwHz={rfChips.bwHz} />

      <div className="status-bar">
        <div style={{ display: "flex", gap: 14 }}>
          <span>
            STATUS:{" "}
            <strong style={{ color: loading ? "var(--warn)" : "var(--ok)" }}>
              {loading ? "SYNCING FEEDS" : "LIVE NOMINAL"}
            </strong>
          </span>
          <span>
            QTH: <strong style={{ color: "var(--text-soft)" }}>{activeLocation.name}</strong> ({activeLocation.grid})
          </span>
          <span>
            PWS:{" "}
            <strong style={{ color: dashboard?.weather.pws ? "var(--ok)" : "var(--text-mute)" }}>
              {dashboard?.weather.pws ? dashboard.weather.pws.station_name : "OFF"}
            </strong>
          </span>
        </div>
        <div style={{ display: "flex", gap: 14 }}>
          <span>
            CPU: {dashboard?.system.cpu_pct ?? 0}% · RAM: {dashboard?.system.mem_mb ?? 0} MB
          </span>
          <span>RADIO: SIM (PHASE 2 RIGCTLD)</span>
          <span>OPENX6X00 THEME ENGINE</span>
        </div>
      </div>

      {showLocations && (
        <LocationModal
          config={config}
          onClose={() => setShowLocations(false)}
          onSelect={handleSelectLocation}
          onAdded={(nextCfg) => {
            const prevIds = new Set(config.locations.map((l) => l.id));
            const added = nextCfg.locations.find((l) => !prevIds.has(l.id));
            setConfig(nextCfg);
            const loc = nextCfg.locations.find((l) => l.id === nextCfg.active_location_id);
            if (loc) {
              setActiveLocation(loc);
              activeLocationRef.current = loc;
              void loadDashboard(loc.id);
            }
            if (added) {
              pushToast(`QTH added → ${added.name} (${added.grid})`, "ok");
            } else if (loc) {
              pushToast(`QTH → ${loc.name} (${loc.grid})`, "ok");
            }
          }}
          onDeleted={(nextCfg) => {
            const nextIds = new Set(nextCfg.locations.map((l) => l.id));
            const removed = config.locations.find((l) => !nextIds.has(l.id));
            setConfig(nextCfg);
            const loc = nextCfg.locations.find((l) => l.id === nextCfg.active_location_id);
            if (loc && loc.id !== activeLocation.id) {
              setActiveLocation(loc);
              activeLocationRef.current = loc;
              void loadDashboard(loc.id);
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
          dashboard={dashboard}
          onClose={() => setShowPws(false)}
          onSavePws={handleSavePws}
          onSimulated={async () => {
            const b = await api.bootstrap();
            setConfig((prev) => (prev ? { ...prev, pws: b.config.pws } : b.config));
            if (b.pws_latest && b.config.pws.enabled) {
              pushToast(`PWS simulated: ${b.pws_latest.station_name}`, "ok");
            } else {
              pushToast("PWS reading cleared", "info");
            }
            const locId = activeLocationRef.current?.id || activeLocation.id;
            await loadDashboard(locId);
          }}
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

      {inspect && (
        <PayloadModal
          title={inspect.title}
          content={inspect.content}
          onClose={() => setInspect(null)}
        />
      )}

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
  );
}
