import React, { useState } from "react";
import { Download, Plus, Search, Trash2, Upload, X } from "lucide-react";
import { api, fmtBaro, fmtTemp, fmtWind } from "../api";
import type {
  AppConfig,
  DashboardPayload,
  PwsConfig,
  SavedLocation,
  SearchCandidate,
  ThemePack,
  UnitSystem,
} from "../types";

/* 1. Dynamic Universal Location Search & Manager Modal */
export const LocationModal: React.FC<{
  config: AppConfig;
  onClose: () => void;
  onSelect: (id: string) => void;
  onAdded: (cfg: AppConfig) => void;
  onDeleted: (cfg: AppConfig) => void;
}> = ({ config, onClose, onSelect, onAdded, onDeleted }) => {
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<SearchCandidate[]>([]);
  const [err, setErr] = useState<string | null>(null);

  const runSearch = async () => {
    if (query.trim().length < 2) return;
    setSearching(true);
    setErr(null);
    try {
      const res = await api.searchLocations(query.trim());
      setResults(res.results);
      if (res.results.length === 0) setErr("No matching city, ICAO station, Maidenhead grid, or coordinates found.");
    } catch (e) {
      setErr(String(e));
    } finally {
      setSearching(false);
    }
  };

  const handleAdd = async (cand: SearchCandidate) => {
    try {
      const res = await api.addLocation({ ...cand, make_active: true });
      onAdded(res.config);
      onClose();
    } catch (e) {
      setErr(String(e));
    }
  };

  const handleDelete = async (loc: SavedLocation) => {
    try {
      const res = await api.deleteLocation(loc.id);
      onDeleted(res.config);
    } catch (e) {
      setErr(String(e));
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="panel-head">
          <span>DYNAMIC QTH &amp; LOCATION MANAGER (CITY · MAIDENHEAD · ICAO · LAT/LON)</span>
          <button className="bracket-btn" onClick={onClose}>
            <X size={12} />
          </button>
        </div>
        <div className="panel-body" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ display: "flex", gap: 6 }}>
            <input
              className="input-field"
              placeholder='Try "Monterey", "FN10bs", "CM96bo", "KMRY", "EGLL", "Tokyo", or "40.79, -77.86"…'
              value={query}
              autoFocus
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && runSearch()}
            />
            <button
              className="btn-primary"
              onClick={runSearch}
              disabled={searching}
              style={{ display: "inline-flex", alignItems: "center", gap: 5, whiteSpace: "nowrap" }}
            >
              <Search size={12} />
              {searching ? "SEARCHING…" : "SEARCH"}
            </button>
          </div>

          {err && <div style={{ color: "var(--err)", fontSize: 11 }}>{err}</div>}

          {results.length > 0 && (
            <div>
              <div style={{ fontSize: 10, color: "var(--text-dim)", marginBottom: 4 }}>
                SEARCH MATCHES (CLICK TO ADD &amp; ACTIVATE — NEAREST ICAO METAR AUTO-BOUND)
              </div>
              {results.map((r, idx) => (
                <div key={idx} className="list-row" onClick={() => handleAdd(r)}>
                  <div>
                    <div className="list-title">{r.name}</div>
                    <div className="list-sub">
                      Grid {r.grid} · {r.lat.toFixed(4)}, {r.lon.toFixed(4)} · {r.region}{" "}
                      {r.icao ? `· ICAO ${r.icao}` : ""}
                    </div>
                  </div>
                  <span className="pill ok">
                    <Plus size={10} /> ADD &amp; USE
                  </span>
                </div>
              ))}
            </div>
          )}

          <div>
            <div style={{ fontSize: 10, color: "var(--text-dim)", marginBottom: 4 }}>
              SAVED QTH LOCATIONS ({config.locations.length})
            </div>
            {config.locations.map((loc) => {
              const active = loc.id === config.active_location_id;
              return (
                <div key={loc.id} className={`list-row ${active ? "active" : ""}`}>
                  <div style={{ flex: 1 }} onClick={() => { onSelect(loc.id); onClose(); }}>
                    <div className="list-title">{loc.name}</div>
                    <div className="list-sub">
                      {loc.grid} · ICAO: {loc.icao || "AUTO"} · {loc.lat.toFixed(4)}, {loc.lon.toFixed(4)}
                    </div>
                  </div>
                  <div style={{ display: "flex", gap: 5, alignItems: "center" }}>
                    {active ? (
                      <span className="pill ok">ACTIVE</span>
                    ) : (
                      <button className="bracket-btn" onClick={() => { onSelect(loc.id); onClose(); }}>
                        SWITCH
                      </button>
                    )}
                    {config.locations.length > 1 && (
                      <button
                        className="bracket-btn"
                        style={{ color: "var(--err)" }}
                        onClick={() => handleDelete(loc)}
                        title="Remove saved location"
                      >
                        <Trash2 size={11} />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
};

/* 2. Dynamic Local Personal Weather Station (PWS / WS-2902) Modal */
export const PwsModal: React.FC<{
  config: AppConfig;
  dashboard: DashboardPayload | null;
  onClose: () => void;
  onSavePws: (pws: Partial<PwsConfig>) => Promise<void>;
  onSimulated: () => Promise<void>;
}> = ({ config, dashboard, onClose, onSavePws, onSimulated }) => {
  const [form, setForm] = useState<PwsConfig>({ ...config.pws });
  const [saving, setSaving] = useState(false);

  const pwsLive = dashboard?.weather.pws;

  const save = async () => {
    setSaving(true);
    try {
      await onSavePws(form);
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="panel-head">
          <span>LOCAL PERSONAL WEATHER STATION (WS-2902 / ECOWITT / AMBIENT / WU / CUSTOM)</span>
          <button className="bracket-btn" onClick={onClose}>
            <X size={12} />
          </button>
        </div>
        <div className="panel-body" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
            <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <input
                type="checkbox"
                checked={form.enabled}
                onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
              />
              <span>Enable Local PWS Telemetry Fusion</span>
            </label>
            <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <input
                type="checkbox"
                checked={form.prefer_local_surface}
                onChange={(e) => setForm({ ...form, prefer_local_surface: e.target.checked })}
              />
              <span>Prefer Local PWS over METAR/Model for Surface Sensors</span>
            </label>
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
            <div>
              <div style={{ fontSize: 10, color: "var(--text-dim)", marginBottom: 3 }}>STATION LABEL</div>
              <input
                className="input-field"
                value={form.station_name}
                onChange={(e) => setForm({ ...form, station_name: e.target.value })}
              />
            </div>
            <div>
              <div style={{ fontSize: 10, color: "var(--text-dim)", marginBottom: 3 }}>INGEST MODE</div>
              <select
                className="input-field"
                value={form.mode}
                onChange={(e) => setForm({ ...form, mode: e.target.value as PwsConfig["mode"] })}
              >
                <option value="ecowitt_push">Ecowitt / Ambient WS-2902 Local LAN Push</option>
                <option value="ambient_cloud">Ambient Weather Cloud API</option>
                <option value="wu_pws">Weather Underground PWS API</option>
                <option value="custom_json">Custom HTTP JSON Endpoint (Home Assistant / WeeWX)</option>
              </select>
            </div>
          </div>

          {form.mode === "ecowitt_push" && (
            <div className="code-pre">
              {`WS-2902 / Ecowitt Customized Server Setup:\n` +
                `  Protocol: Ecowitt   |  Server: <this-PC-LAN-IP>   |  Port: 8765\n` +
                `  Path: /api/pws/ecowitt   (Launch desktop app with --host 0.0.0.0 to accept LAN pushes)`}
            </div>
          )}

          {form.mode === "ambient_cloud" && (
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 8 }}>
              <input
                className="input-field"
                placeholder="Ambient API Key"
                value={form.ambient_api_key}
                onChange={(e) => setForm({ ...form, ambient_api_key: e.target.value })}
              />
              <input
                className="input-field"
                placeholder="Application Key"
                value={form.ambient_app_key}
                onChange={(e) => setForm({ ...form, ambient_app_key: e.target.value })}
              />
              <input
                className="input-field"
                placeholder="MAC Address (optional)"
                value={form.ambient_mac}
                onChange={(e) => setForm({ ...form, ambient_mac: e.target.value })}
              />
            </div>
          )}

          {form.mode === "wu_pws" && (
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
              <input
                className="input-field"
                placeholder="WU Station ID (e.g. KPASTATE12)"
                value={form.wu_station_id}
                onChange={(e) => setForm({ ...form, wu_station_id: e.target.value })}
              />
              <input
                className="input-field"
                placeholder="Weather.com / WU API Key"
                value={form.wu_api_key}
                onChange={(e) => setForm({ ...form, wu_api_key: e.target.value })}
              />
            </div>
          )}

          {form.mode === "custom_json" && (
            <input
              className="input-field"
              placeholder="http://10.0.0.x:8080/weather.json (Ecowitt/tempf/humidity/baromrelin keys)"
              value={form.custom_url}
              onChange={(e) => setForm({ ...form, custom_url: e.target.value })}
            />
          )}

          {pwsLive && (
            <div className="code-pre" style={{ borderColor: "var(--ok)" }}>
              {`LIVE PWS PACKET (${pwsLive.station_name} · ${pwsLive.source}):\n` +
                `Temp: ${pwsLive.temp_f}°F  Dewpt: ${pwsLive.dewp_f}°F  RH: ${pwsLive.humidity}%  Baro: ${pwsLive.baro_hpa} hPa\n` +
                `Wind: ${pwsLive.wind_kt} kt (G${pwsLive.gust_kt ?? 0}) @ ${pwsLive.wind_dir_deg}°  Solar: ${pwsLive.solar_wm2 ?? "—"} W/m²  Indoor: ${pwsLive.indoor_temp_f ?? "—"}°F`}
            </div>
          )}

          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
            <div style={{ display: "flex", gap: 6 }}>
              <button
                className="btn-ghost"
                onClick={async () => {
                  await api.simulatePws();
                  await onSimulated();
                }}
              >
                Simulate WS-2902 Packet
              </button>
              <button
                className="btn-ghost"
                onClick={async () => {
                  await api.clearPws();
                  await onSimulated();
                  setForm({ ...form, enabled: false });
                }}
              >
                Clear Local PWS
              </button>
            </div>
            <div style={{ display: "flex", gap: 6 }}>
              <button className="btn-ghost" onClick={onClose}>
                Cancel
              </button>
              <button className="btn-primary" onClick={save} disabled={saving}>
                {saving ? "SAVING…" : "SAVE PWS CONFIG"}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

/* 3. OpenX6X00 Theme Import / Export Modal */
export const ThemeModal: React.FC<{
  activeTheme: ThemePack;
  onClose: () => void;
  onImported: (theme: ThemePack) => void;
}> = ({ activeTheme, onClose, onImported }) => {
  const [themeId, setThemeId] = useState("custom_x6100");
  const [jsonText, setJsonText] = useState("");
  const [err, setErr] = useState<string | null>(null);

  const handleImport = async () => {
    setErr(null);
    try {
      const parsed = JSON.parse(jsonText);
      const res = await api.importTheme(themeId, parsed);
      onImported(res.theme);
      onClose();
    } catch (e) {
      setErr(String(e));
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="panel-head">
          <span>OPENX6X00 THEME.JSON IMPORT / EXPORT BRIDGE</span>
          <button className="bracket-btn" onClick={onClose}>
            <X size={12} />
          </button>
        </div>
        <div className="panel-body" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span style={{ color: "var(--text-soft)" }}>
              Active theme: <strong style={{ color: "var(--text-value)" }}>{activeTheme.name}</strong> (Waterfall LUT synced automatically)
            </span>
            <a
              className="btn-primary"
              href={`/api/themes/${encodeURIComponent(activeTheme.id)}/export`}
              download={`${activeTheme.id}_theme.json`}
              style={{ textDecoration: "none", display: "inline-flex", alignItems: "center", gap: 5 }}
            >
              <Download size={12} />
              Export {activeTheme.id}_theme.json for X6100
            </a>
          </div>

          <div style={{ borderTop: "1px solid var(--border)", paddingTop: 8 }}>
            <div style={{ fontSize: 10.5, color: "var(--text-dim)", marginBottom: 4 }}>
              IMPORT ANY OPENX6X00 theme.json (PASTED JSON)
            </div>
            <input
              className="input-field"
              style={{ marginBottom: 6 }}
              placeholder="Theme ID (e.g. my_ops_theme)"
              value={themeId}
              onChange={(e) => setThemeId(e.target.value)}
            />
            <textarea
              className="input-field"
              rows={9}
              placeholder='Paste OpenX6X00 theme.json here ({"colors": {"bg": "...", ...}, "waterfall": [...]})'
              value={jsonText}
              onChange={(e) => setJsonText(e.target.value)}
            />
            {err && <div style={{ color: "var(--err)", marginTop: 4 }}>{err}</div>}
          </div>

          <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
            <button className="btn-ghost" onClick={onClose}>Close</button>
            <button
              className="btn-primary"
              onClick={handleImport}
              style={{ display: "inline-flex", alignItems: "center", gap: 5 }}
            >
              <Upload size={12} />
              Import &amp; Apply Theme
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

/* 4. Live X6100 800×480 On-Device Weather App Companion Simulator Modal */
export const X6100PreviewModal: React.FC<{
  dashboard: DashboardPayload | null;
  activeTheme: ThemePack;
  units: UnitSystem;
  onClose: () => void;
}> = ({ dashboard, activeTheme, units, onClose }) => {
  const [page, setPage] = useState<"obs" | "f48" | "swx" | "alrt" | "wire">("obs");
  const cur = dashboard?.weather.current;
  const loc = dashboard?.location;
  const swx = dashboard?.space_weather;
  const alerts = dashboard?.weather.alerts ?? [];
  const bundle = dashboard?.wx_bundle;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card wide" onClick={(e) => e.stopPropagation()}>
        <div className="panel-head">
          <span>
            XIEGU X6100 ON-DEVICE COMPANION PREVIEW (800×480 LVGL TARGET · THEME:{" "}
            {activeTheme.name.toUpperCase()})
          </span>
          <button className="bracket-btn" onClick={onClose}>
            <X size={12} />
          </button>
        </div>
        <div className="panel-body" style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 10 }}>
          {/* Exact 800x480 Hardware Display Frame */}
          <div
            style={{
              width: 800,
              height: 480,
              maxWidth: "100%",
              background: "var(--bg)",
              border: "3px solid var(--border-strong)",
              borderRadius: 4,
              display: "flex",
              flexDirection: "column",
              overflow: "hidden",
              boxShadow: "0 12px 40px rgba(0,0,0,0.85)",
            }}
          >
            {/* X6100 Top Status Bar */}
            <div
              style={{
                height: 34,
                background: "var(--bar)",
                borderBottom: "1px solid var(--border-strong)",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                padding: "0 12px",
                fontSize: 12,
                fontWeight: 700,
              }}
            >
              <span style={{ color: "var(--accent)" }}>
                APP &gt; SIGNAL LAB WX · {loc?.grid} ({loc?.icao || "AUTO"})
              </span>
              <span style={{ color: "var(--text-value)" }}>{loc?.name}</span>
              <span style={{ color: "var(--ok)" }}>
                L4 {bundle?.metrics.fireball_l4_est_bytes ?? "—"} B ({bundle?.metrics.effective_ratio ?? "—"}x)
              </span>
            </div>

            {/* 800x480 Content Body */}
            <div style={{ flex: 1, padding: 12, overflow: "auto" }}>
              {page === "obs" && cur && (
                <div style={{ display: "grid", gridTemplateColumns: "1.1fr 1fr", gap: 12, height: "100%" }}>
                  <div className="panel" style={{ padding: 12, justifyContent: "space-between" }}>
                    <div style={{ fontSize: 11, color: "var(--text-head)", fontWeight: 700 }}>
                      SURFACE CONDITIONS [{cur.flight_cat}]
                    </div>
                    <div style={{ fontSize: 44, fontWeight: 800, color: "var(--text-value)", lineHeight: 1.05 }}>
                      {fmtTemp(cur.temp_f, cur.temp_c, units)}
                    </div>
                    <div style={{ fontSize: 16, fontWeight: 700, color: "var(--warn)" }}>
                      {cur.condition.toUpperCase()}
                    </div>
                    <div style={{ fontSize: 13, color: "var(--text-soft)" }}>
                      FEELS {fmtTemp(cur.feels_f, cur.feels_c, units)} · DP{" "}
                      {fmtTemp(cur.dewp_f, cur.dewp_c, units)} · RH {cur.humidity}%
                    </div>
                  </div>
                  <div className="panel" style={{ padding: 12, display: "flex", flexDirection: "column", justifyContent: "space-between" }}>
                    <div>
                      <div className="kv-row">
                        <span className="kv-label">BAROMETER</span>
                        <span className="kv-val" style={{ color: "var(--accent)" }}>
                          {fmtBaro(cur.baro_hpa, cur.baro_inhg, units)} {cur.baro_trend_arrow}
                        </span>
                      </div>
                      <div className="kv-row">
                        <span className="kv-label">WIND / GUSTS</span>
                        <span className="kv-val">
                          {fmtWind(cur.wind_dir_card, cur.wind_kt, cur.gust_kt, cur.wind_kmh, cur.gust_kmh, units)}
                        </span>
                      </div>
                      <div className="kv-row">
                        <span className="kv-label">CEILING / VIS</span>
                        <span className="kv-val">
                          {cur.ceiling_ft ? `${cur.ceiling_ft} ft` : "UNL"} · {cur.visibility_sm ?? "—"} sm
                        </span>
                      </div>
                      <div className="kv-row">
                        <span className="kv-label">PRECIP / AQI</span>
                        <span className="kv-val">
                          {cur.precip_prob}% ({cur.precip_type}) · AQI {dashboard?.weather.aqi?.us_aqi ?? "—"}
                        </span>
                      </div>
                      <div className="kv-row">
                        <span className="kv-label">SUNRISE / SET</span>
                        <span className="kv-val">
                          {cur.sunrise ? cur.sunrise.slice(11, 16) : "—"} / {cur.sunset ? cur.sunset.slice(11, 16) : "—"}
                        </span>
                      </div>
                      <div className="kv-row">
                        <span className="kv-label">HF PROP</span>
                        <span className="kv-val" style={{ color: "var(--ok)" }}>
                          SFI {Math.round(swx?.sfi ?? 0)} · Kp {swx?.kp ?? 0} · MUF {swx?.propagation.muf_mhz ?? 0}
                        </span>
                      </div>
                      <div className="kv-row">
                        <span className="kv-label">NWS ALERTS</span>
                        <span className="kv-val" style={{ color: alerts.length ? "var(--err)" : "var(--ok)" }}>
                          {alerts.length ? `${alerts.length} ACTIVE` : "NONE"}
                        </span>
                      </div>
                    </div>

                    <div
                      style={{
                        marginTop: 8,
                        padding: "6px 8px",
                        background: "var(--bg)",
                        border: "1px solid var(--border)",
                        borderRadius: 3,
                        fontSize: 10,
                        color: "var(--text-soft)",
                        lineHeight: 1.35,
                      }}
                    >
                      <div style={{ color: "var(--text-head)", fontWeight: 700, marginBottom: 2 }}>
                        RAW METAR ({dashboard?.weather.metar?.icao || "OBS"})
                      </div>
                      {dashboard?.weather.metar?.raw_metar || "Open-Meteo model surface telemetry active."}
                    </div>
                  </div>
                </div>
              )}

              {page === "f48" && (
                <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 8 }}>
                  {(dashboard?.weather.grid_48h ?? []).map((r) => (
                    <div key={r.label} className="panel" style={{ padding: 10 }}>
                      <div style={{ color: "var(--accent)", fontWeight: 700, fontSize: 13 }}>{r.label}</div>
                      <div style={{ fontSize: 22, fontWeight: 800, color: "var(--text-value)", margin: "4px 0" }}>
                        {fmtTemp(r.temp_f, r.temp_c, units)}
                      </div>
                      <div style={{ color: "var(--warn)", fontWeight: 700 }}>{r.condition_abbr}</div>
                      <div style={{ fontSize: 11, color: "var(--text-soft)" }}>
                        {r.wind_dir_card} {Math.round(r.wind_kt ?? 0)}kt · POP {r.precip_prob}%
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {page === "swx" && swx && (
                <div style={{ display: "grid", gridTemplateColumns: "repeat(5, 1fr)", gap: 8 }}>
                  {swx.propagation.bands.map((b) => (
                    <div key={b.band} className="panel" style={{ padding: 10, textAlign: "center" }}>
                      <div style={{ fontSize: 16, fontWeight: 800, color: "var(--text-value)" }}>{b.band}</div>
                      <div
                        style={{
                          fontSize: 15,
                          fontWeight: 800,
                          margin: "6px 0",
                          color: b.tone === "ok" ? "var(--ok)" : b.tone === "warn" ? "var(--warn)" : "var(--err)",
                        }}
                      >
                        {b.now}
                      </div>
                      <div style={{ fontSize: 10, color: "var(--text-dim)" }}>
                        D:{b.day} · N:{b.night}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {page === "alrt" && (
                <div>
                  {alerts.length ? (
                    alerts.map((a) => (
                      <div key={a.id} className="panel" style={{ padding: 10, marginBottom: 8, borderColor: "var(--err)" }}>
                        <div style={{ color: "var(--err)", fontWeight: 800, fontSize: 14 }}>{a.event}</div>
                        <div style={{ color: "var(--text-value)", marginTop: 4 }}>{a.headline}</div>
                      </div>
                    ))
                  ) : (
                    <div className="panel" style={{ padding: 24, textAlign: "center", color: "var(--ok)", fontSize: 16, fontWeight: 700 }}>
                      NO ACTIVE ADVISORIES FOR {loc?.name?.toUpperCase()}
                    </div>
                  )}
                </div>
              )}

              {page === "wire" && (
                <pre className="code-pre" style={{ height: "100%", fontSize: 10.5 }}>
                  {JSON.stringify(bundle?.bundle ?? {}, null, 2)}
                </pre>
              )}
            </div>

            {/* Authentic X6100 5-Button Softkey Footer (F1-F5) */}
            <div
              style={{
                height: 44,
                display: "grid",
                gridTemplateColumns: "repeat(5, 1fr)",
                gap: 4,
                padding: "4px 6px",
                background: "var(--bar)",
                borderTop: "1px solid var(--border-strong)",
              }}
            >
              {[
                { id: "obs", label: "F1 · OBS" },
                { id: "f48", label: "F2 · 48H GRID" },
                { id: "swx", label: "F3 · HF PROP" },
                { id: "alrt", label: `F4 · ALRT (${alerts.length})` },
                { id: "wire", label: "F5 · WX_BUNDLE" },
              ].map((b) => (
                <button
                  key={b.id}
                  className={`bracket-btn ${page === b.id ? "active" : ""}`}
                  style={{
                    height: "100%",
                    fontSize: 11.5,
                    fontWeight: 800,
                    background: page === b.id ? "var(--accent)" : undefined,
                    color: page === b.id ? "var(--bg)" : undefined,
                    borderColor: page === b.id ? "var(--accent)" : undefined,
                  }}
                  onClick={() => setPage(b.id as typeof page)}
                >
                  {b.label}
                </button>
              ))}
            </div>
          </div>

          <div style={{ fontSize: 11, color: "var(--text-dim)" }}>
            Renders live from the canonical <code>wx_bundle_v1</code> wire schema using your active OpenX6X00{" "}
            <code>theme.json</code> tokens — ready for LVGL port to OpenX6X00.
          </div>
        </div>
      </div>
    </div>
  );
};

/* 5. Payload / Bulletin Inspector Modal */
export const PayloadModal: React.FC<{
  title: string;
  content: string;
  onClose: () => void;
}> = ({ title, content, onClose }) => (
  <div className="modal-backdrop" onClick={onClose}>
    <div className="modal-card" onClick={(e) => e.stopPropagation()}>
      <div className="panel-head">
        <span>{title}</span>
        <button className="bracket-btn" onClick={onClose}>
          <X size={12} />
        </button>
      </div>
      <div className="panel-body">
        <pre className="code-pre" style={{ maxHeight: "65vh" }}>
          {content}
        </pre>
      </div>
    </div>
  </div>
);
