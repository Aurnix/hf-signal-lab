import React, { useCallback, useEffect, useState } from "react";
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

function applyThemeCss(theme: ThemePack) {
  const root = document.documentElement;
  for (const [k, v] of Object.entries(theme.css)) {
    root.style.setProperty(k, v);
  }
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

  const loadDashboard = useCallback(async (locationId?: string) => {
    setLoading(true);
    setError(null);
    try {
      const data = await api.dashboard(locationId, true);
      setDashboard(data);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  // Initial bootstrap + auto-refresh every 5 minutes
  useEffect(() => {
    (async () => {
      try {
        const b = await api.bootstrap();
        setConfig(b.config);
        setActiveLocation(b.active_location);
        setThemes(b.themes);
        setActiveTheme(b.active_theme);
        applyThemeCss(b.active_theme);
        setStations(b.stations);
        setContacts(b.comms_contacts);
        const st =
          b.stations.find((s) => s.id === b.config.radio.active_station_id) ||
          b.stations[0];
        setActiveStation(st);
        setRfChips((c) => ({ ...c, bwHz: st.bw_hz || 2400 }));
        await loadDashboard(b.active_location.id);
      } catch (e) {
        setError(String(e));
        setLoading(false);
      }
    })();
  }, [loadDashboard]);

  useEffect(() => {
    if (!activeLocation) return;
    const id = window.setInterval(() => {
      loadDashboard(activeLocation.id);
    }, 300_000);
    return () => window.clearInterval(id);
  }, [activeLocation, loadDashboard]);

  const handleSelectTheme = useCallback(
    async (themeId: string) => {
      const t = themes.find((x) => x.id === themeId);
      if (t) {
        setActiveTheme(t);
        applyThemeCss(t);
      }
      const res = await api.patchConfig({ theme_id: themeId });
      setConfig(res.config);
      setActiveTheme(res.active_theme);
      applyThemeCss(res.active_theme);
    },
    [themes]
  );

  const handleSelectUnits = async (units: UnitSystem) => {
    const res = await api.patchConfig({ units });
    setConfig(res.config);
  };

  const handleChangeModel = async (forecast_model: string) => {
    const res = await api.patchConfig({ forecast_model });
    setConfig(res.config);
    if (activeLocation) await loadDashboard(activeLocation.id);
  };

  const handleSelectLocation = async (locId: string) => {
    const res = await api.patchConfig({ active_location_id: locId });
    setConfig(res.config);
    setActiveLocation(res.active_location);
    await loadDashboard(locId);
  };

  const handleToggleLayer = async (key: keyof MapLayerFlags) => {
    if (!config) return;
    const next = { ...config.map_layers, [key]: !config.map_layers[key] };
    setConfig({ ...config, map_layers: next });
    await api.patchConfig({ map_layers: next });
  };

  const handleSelectStation = (st: HFStation) => {
    setActiveStation(st);
    setRfChips((c) => ({ ...c, bwHz: st.bw_hz || 2400 }));
    api.patchConfig({ radio: { active_station_id: st.id, vfo_a_hz: st.freq_hz } }).catch(() => {});
  };

  const handleStepFreq = (deltaHz: number) => {
    if (!activeStation) return;
    const updated = { ...activeStation, freq_hz: Math.max(100_000, activeStation.freq_hz + deltaHz) };
    setActiveStation(updated);
  };

  const handleUpdateCallsign = async (callsign: string) => {
    const res = await api.patchConfig({ callsign });
    setConfig(res.config);
  };

  const handleSavePws = async (pws: Partial<PwsConfig>) => {
    const res = await api.patchConfig({ pws });
    setConfig(res.config);
    if (activeLocation) await loadDashboard(activeLocation.id);
  };

  const closeAllModals = useCallback(() => {
    setShowLocations(false);
    setShowPws(false);
    setShowThemeModal(false);
    setShowX6100(false);
    setInspect(null);
  }, []);

  // Global keyboard shortcuts (ignored when focused inside inputs/textareas/selects)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (showLocations || showPws || showThemeModal || showX6100 || inspect) {
          e.preventDefault();
          closeAllModals();
        }
        return;
      }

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
        if (activeLocation) loadDashboard(activeLocation.id);
      } else if (k === "l") {
        e.preventDefault();
        const next = !showLocations;
        closeAllModals();
        setShowLocations(next);
      } else if (k === "p") {
        e.preventDefault();
        const next = !showPws;
        closeAllModals();
        setShowPws(next);
      } else if (k === "x") {
        e.preventDefault();
        const next = !showX6100;
        closeAllModals();
        setShowX6100(next);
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
    activeLocation,
    activeTheme,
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
          INITIALIZING HF-AI SIGNAL LAB…
        </div>
        {error && <div style={{ color: "var(--err)" }}>{error}</div>}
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
        onRefresh={() => loadDashboard(activeLocation.id)}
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
        <div
          style={{
            background: "var(--err-bg)",
            borderBottom: "1px solid var(--err)",
            color: "var(--text-value)",
            padding: "4px 10px",
            fontSize: 11,
          }}
        >
          FEED ERROR: {error}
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
            setConfig(nextCfg);
            const loc = nextCfg.locations.find((l) => l.id === nextCfg.active_location_id);
            if (loc) {
              setActiveLocation(loc);
              loadDashboard(loc.id);
            }
          }}
          onDeleted={(nextCfg) => {
            setConfig(nextCfg);
            const loc = nextCfg.locations.find((l) => l.id === nextCfg.active_location_id);
            if (loc && loc.id !== activeLocation.id) {
              setActiveLocation(loc);
              loadDashboard(loc.id);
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
            setConfig(b.config);
            await loadDashboard(activeLocation.id);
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
    </div>
  );
}
