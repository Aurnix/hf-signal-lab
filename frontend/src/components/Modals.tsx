import React, { useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, Download, Plus, Search, Trash2, Upload, X } from "lucide-react";
import { api, fmtBaro, fmtTemp, fmtVis, fmtWind } from "../api";
import type {
  AppConfig,
  DashboardPayload,
  HourlyPoint,
  PwsConfig,
  SavedLocation,
  SearchCandidate,
  ThemePack,
  UnitSystem,
} from "../types";

const LOCATION_EXAMPLES = ["FN10bs", "CM96bo", "EGLL", "Tokyo"];

function useEscapeClose(onClose: () => void) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onCloseRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}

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
  const searchReqRef = useRef(0);

  useEscapeClose(onClose);

  const runSearch = async (override?: string) => {
    const q = (override ?? query).trim();
    if (q.length < 2) return;
    const reqId = ++searchReqRef.current;
    setSearching(true);
    setErr(null);
    try {
      const res = await api.searchLocations(q);
      if (reqId !== searchReqRef.current) return;
      setResults(res.results);
      if (res.results.length === 0) setErr("No matching city, ICAO station, Maidenhead grid, or coordinates found.");
    } catch (e) {
      if (reqId !== searchReqRef.current) return;
      setErr(String(e));
    } finally {
      if (reqId === searchReqRef.current) setSearching(false);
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
          <button className="bracket-btn" onClick={onClose} title="Close (Esc)" aria-label="Close">
            <X size={12} />
          </button>
        </div>
        <div className="panel-body" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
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
                onClick={() => runSearch()}
                disabled={searching}
                style={{ display: "inline-flex", alignItems: "center", gap: 5, whiteSpace: "nowrap" }}
              >
                <Search size={12} />
                {searching ? "SEARCHING…" : "SEARCH"}
              </button>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap", fontSize: 10 }}>
              <span style={{ color: "var(--text-mute)", fontWeight: 700 }}>
                USE CURRENT MAP / PRESET EXAMPLES:
              </span>
              {LOCATION_EXAMPLES.map((ex) => (
                <button
                  key={ex}
                  className="bracket-btn"
                  style={{ fontSize: 10, padding: "1px 6px" }}
                  onClick={() => {
                    setQuery(ex);
                    void runSearch(ex);
                  }}
                >
                  {ex}
                </button>
              ))}
            </div>
          </div>

          {err && <div style={{ color: "var(--err)", fontSize: 11 }}>{err}</div>}

          {results.length > 0 && (
            <div>
              <div style={{ fontSize: 10, color: "var(--text-dim)", marginBottom: 4 }}>
                SEARCH MATCHES (CLICK TO ADD &amp; ACTIVATE — NEAREST ICAO METAR AUTO-BOUND)
              </div>
              {results.map((r, idx) => (
                <div
                  key={`${r.grid}-${r.lat.toFixed(4)}-${r.lon.toFixed(4)}-${idx}`}
                  className="list-row"
                  onClick={() => handleAdd(r)}
                >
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
  const [busyAction, setBusyAction] = useState<"save" | "sim" | "clear" | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEscapeClose(onClose);

  const pwsLive = dashboard?.weather.pws;
  const busy = busyAction != null;

  const save = async () => {
    setBusyAction("save");
    setErr(null);
    try {
      await onSavePws(form);
      onClose();
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSimulate = async () => {
    setBusyAction("sim");
    setErr(null);
    try {
      const res = await api.simulatePws();
      if (res.config?.pws) {
        setForm({ ...res.config.pws });
      }
      await onSimulated();
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusyAction(null);
    }
  };

  const handleClear = async () => {
    setBusyAction("clear");
    setErr(null);
    try {
      const res = await api.clearPws();
      if (res.config?.pws) {
        setForm({ ...res.config.pws });
      } else {
        setForm((prev) => ({ ...prev, enabled: false }));
      }
      await onSimulated();
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="panel-head">
          <span>LOCAL PERSONAL WEATHER STATION (WS-2902 / ECOWITT / AMBIENT / WU / CUSTOM)</span>
          <button className="bracket-btn" onClick={onClose} title="Close (Esc)" aria-label="Close">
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

          {err && <div style={{ color: "var(--err)", fontSize: 11 }}>{err}</div>}

          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
            <div style={{ display: "flex", gap: 6 }}>
              <button
                className="btn-ghost"
                disabled={busy}
                onClick={handleSimulate}
              >
                {busyAction === "sim" ? "SIMULATING…" : "Simulate WS-2902 Packet"}
              </button>
              <button
                className="btn-ghost"
                disabled={busy}
                onClick={handleClear}
              >
                {busyAction === "clear" ? "CLEARING…" : "Clear Local PWS"}
              </button>
            </div>
            <div style={{ display: "flex", gap: 6 }}>
              <button className="btn-ghost" onClick={onClose}>
                Cancel
              </button>
              <button className="btn-primary" onClick={save} disabled={busy}>
                {busyAction === "save" ? "SAVING…" : "SAVE PWS CONFIG"}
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
  const [importing, setImporting] = useState(false);

  useEscapeClose(onClose);

  const handleImport = async () => {
    setErr(null);
    const id = themeId.trim();
    if (!id) {
      setErr("Please enter a valid Theme ID.");
      return;
    }
    setImporting(true);
    try {
      const parsed = JSON.parse(jsonText);
      const res = await api.importTheme(id, parsed);
      onImported(res.theme);
      onClose();
    } catch (e) {
      setErr(String(e));
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="panel-head">
          <span>OPENX6X00 THEME.JSON IMPORT / EXPORT BRIDGE</span>
          <button className="bracket-btn" onClick={onClose} title="Close (Esc)" aria-label="Close">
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
              disabled={importing}
              onClick={handleImport}
              style={{ display: "inline-flex", alignItems: "center", gap: 5 }}
            >
              <Upload size={12} />
              {importing ? "Importing…" : "Import & Apply Theme"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

/* Helper: Live 24h mini-temperature sparkline inside X6100 F1 OBS card */
const MiniTempSparkline: React.FC<{ hourly: HourlyPoint[]; units: UnitSystem }> = ({
  hourly,
  units,
}) => {
  const pts = hourly
    .slice(0, 24)
    .map((h, i) => ({
      i,
      val: units === "imperial" ? h.temp_f : h.temp_c,
      pop: h.precip_prob ?? 0,
    }))
    .filter((p): p is { i: number; val: number; pop: number } => p.val != null);

  if (pts.length < 2) {
    return (
      <div
        style={{
          padding: 10,
          background: "var(--bg)",
          border: "1px solid var(--border)",
          borderRadius: 3,
          fontSize: 10,
          color: "var(--text-mute)",
          textAlign: "center",
        }}
      >
        24H temperature curve unavailable
      </div>
    );
  }

  const unitChar = units === "imperial" ? "°F" : "°C";
  const vals = pts.map((p) => p.val);
  const minT = Math.min(...vals);
  const maxT = Math.max(...vals);
  const span = Math.max(1, maxT - minT);

  const w = 340;
  const h = 112;
  const padL = 8;
  const padR = 8;
  const padT = 16;
  const padB = 22;
  const pw = w - padL - padR;
  const ph = h - padT - padB;

  const xOf = (idx: number) => padL + (idx / Math.max(1, pts.length - 1)) * pw;
  const yOf = (val: number) => padT + ((maxT - val) / span) * ph;

  const lineD = pts
    .map((p, idx) => `${idx === 0 ? "M" : "L"}${xOf(idx).toFixed(1)},${yOf(p.val).toFixed(1)}`)
    .join(" ");
  const areaD = `${lineD} L${xOf(pts.length - 1).toFixed(1)},${(h - padB).toFixed(1)} L${xOf(0).toFixed(1)},${(h - padB).toFixed(1)} Z`;

  const hiIdx = pts.findIndex((p) => p.val === maxT);
  const loIdx = pts.findIndex((p) => p.val === minT);

  return (
    <div
      style={{
        marginTop: 10,
        padding: "8px 10px 6px",
        background: "var(--bg)",
        border: "1px solid var(--border)",
        borderRadius: 3,
        display: "flex",
        flexDirection: "column",
        gap: 4,
        flex: 1,
        minHeight: 138,
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 10, fontWeight: 700 }}>
        <span style={{ color: "var(--text-head)" }}>24H TEMP TREND</span>
        <span style={{ color: "var(--text-soft)" }}>
          LO <span style={{ color: "var(--accent)" }}>{Math.round(minT)}{unitChar}</span>
          {" · "}
          HI <span style={{ color: "var(--warn)" }}>{Math.round(maxT)}{unitChar}</span>
        </span>
      </div>

      <svg viewBox={`0 0 ${w} ${h}`} style={{ width: "100%", flex: 1, display: "block" }}>
        <defs>
          <linearGradient id="x6100SparkGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.32" />
            <stop offset="100%" stopColor="var(--accent)" stopOpacity="0.02" />
          </linearGradient>
        </defs>

        {/* Mid reference dashed line */}
        <line
          x1={padL}
          x2={w - padR}
          y1={padT + ph / 2}
          y2={padT + ph / 2}
          stroke="var(--border)"
          strokeDasharray="3 3"
          opacity={0.7}
        />

        {/* Precip probability micro-bars */}
        {pts.map((p, idx) =>
          p.pop > 0 ? (
            <rect
              key={idx}
              x={xOf(idx) - 3}
              y={h - padB - (p.pop / 100) * 18}
              width={6}
              height={(p.pop / 100) * 18}
              fill="var(--info)"
              opacity={0.28}
              rx={1}
            />
          ) : null
        )}

        {/* Temperature curve & translucent fill */}
        <path d={areaD} fill="url(#x6100SparkGrad)" />
        <path d={lineD} fill="none" stroke="var(--accent)" strokeWidth="2.2" strokeLinejoin="round" />

        {/* Hi / Lo markers */}
        {hiIdx >= 0 && (
          <g>
            <circle cx={xOf(hiIdx)} cy={yOf(pts[hiIdx].val)} r={2.8} fill="var(--warn)" />
            <text
              x={xOf(hiIdx)}
              y={Math.max(10, yOf(pts[hiIdx].val) - 5)}
              textAnchor={hiIdx < 2 ? "start" : hiIdx > pts.length - 3 ? "end" : "middle"}
              fontSize="9"
              fontWeight="700"
              fill="var(--warn)"
            >
              {Math.round(maxT)}°
            </text>
          </g>
        )}
        {loIdx >= 0 && loIdx !== hiIdx && (
          <g>
            <circle cx={xOf(loIdx)} cy={yOf(pts[loIdx].val)} r={2.8} fill="var(--accent)" />
            <text
              x={xOf(loIdx)}
              y={Math.min(h - padB + 2, yOf(pts[loIdx].val) + 11)}
              textAnchor={loIdx < 2 ? "start" : loIdx > pts.length - 3 ? "end" : "middle"}
              fontSize="9"
              fontWeight="700"
              fill="var(--accent)"
            >
              {Math.round(minT)}°
            </text>
          </g>
        )}

        {/* NOW marker */}
        <circle cx={xOf(0)} cy={yOf(pts[0].val)} r={4.5} fill="var(--ok)" opacity={0.28} />
        <circle cx={xOf(0)} cy={yOf(pts[0].val)} r={2.6} fill="var(--ok)" />

        {/* Axis time ticks */}
        {[
          { idx: 0, lbl: "NOW", anchor: "start" as const },
          { idx: Math.round((pts.length - 1) * 0.25), lbl: "+6H", anchor: "middle" as const },
          { idx: Math.round((pts.length - 1) * 0.5), lbl: "+12H", anchor: "middle" as const },
          { idx: Math.round((pts.length - 1) * 0.75), lbl: "+18H", anchor: "middle" as const },
          { idx: pts.length - 1, lbl: "+24H", anchor: "end" as const },
        ].map((tk) => (
          <text
            key={tk.lbl}
            x={xOf(tk.idx)}
            y={h - 6}
            textAnchor={tk.anchor}
            fontSize="9"
            fontWeight="700"
            fill="var(--text-mute)"
          >
            {tk.lbl}
          </text>
        ))}
      </svg>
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
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const cur = dashboard?.weather.current;
  const loc = dashboard?.location;
  const swx = dashboard?.space_weather;
  const alerts = dashboard?.weather.alerts ?? [];
  const bundle = dashboard?.wx_bundle;
  const wireJson = useMemo(
    () => JSON.stringify(bundle?.bundle ?? {}, null, 2),
    [bundle]
  );

  useEffect(() => {
    return () => {
      if (copyTimerRef.current != null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  // Keyboard shortcuts: F1–F5 or 1–5 flip softkey pages; Esc closes modal
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onCloseRef.current();
        return;
      }
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select" || target?.isContentEditable) {
        return;
      }
      const keyMap: Record<string, typeof page> = {
        F1: "obs",
        "1": "obs",
        F2: "f48",
        "2": "f48",
        F3: "swx",
        "3": "swx",
        F4: "alrt",
        "4": "alrt",
        F5: "wire",
        "5": "wire",
      };
      const next = keyMap[e.key];
      if (next) {
        e.preventDefault();
        setPage(next);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const handleDownloadBundle = () => {
    const blob = new Blob([wireJson], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "wx_bundle.json";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const handleCopyBundle = async () => {
    try {
      await navigator.clipboard.writeText(wireJson);
      setCopied(true);
      if (copyTimerRef.current != null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1500);
    } catch {
      // Ignore clipboard failures in restricted webviews
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card wide" onClick={(e) => e.stopPropagation()}>
        <div className="panel-head">
          <span>
            XIEGU X6100 ON-DEVICE COMPANION PREVIEW (800×480 LVGL TARGET · THEME:{" "}
            {activeTheme.name.toUpperCase()})
          </span>
          <button className="bracket-btn" onClick={onClose} title="Close (Esc)" aria-label="Close">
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
            <div style={{ flex: 1, padding: 12, overflow: "auto", minHeight: 0 }}>
              {page === "obs" && !cur && (
                <div className="panel" style={{ padding: 24, textAlign: "center", color: "var(--text-dim)" }}>
                  Waiting for live surface observation telemetry…
                </div>
              )}
              {page === "obs" && cur && (
                <div style={{ display: "grid", gridTemplateColumns: "1.1fr 1fr", gap: 12, height: "100%" }}>
                  <div className="panel" style={{ padding: 12, display: "flex", flexDirection: "column" }}>
                    <div style={{ fontSize: 11, color: "var(--text-head)", fontWeight: 700 }}>
                      SURFACE CONDITIONS [{cur.flight_cat}]
                    </div>
                    <div style={{ fontSize: 44, fontWeight: 800, color: "var(--text-value)", lineHeight: 1.05, marginTop: 4 }}>
                      {fmtTemp(cur.temp_f, cur.temp_c, units)}
                    </div>
                    <div style={{ fontSize: 16, fontWeight: 700, color: "var(--warn)", marginTop: 2 }}>
                      {cur.condition.toUpperCase()}
                    </div>
                    <div style={{ fontSize: 12.5, color: "var(--text-soft)", marginTop: 2 }}>
                      FEELS {fmtTemp(cur.feels_f, cur.feels_c, units)} · DP{" "}
                      {fmtTemp(cur.dewp_f, cur.dewp_c, units)} · RH {cur.humidity}%
                    </div>

                    <MiniTempSparkline hourly={dashboard?.weather.hourly ?? []} units={units} />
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
                          {cur.ceiling_ft != null ? `${cur.ceiling_ft} ft` : "UNL"} ·{" "}
                          {fmtVis(cur.visibility_sm, cur.visibility_km, units)}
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
                        {r.wind_dir_card}{" "}
                        {units === "metric"
                          ? `${Math.round(r.wind_kmh ?? 0)}km/h`
                          : `${Math.round(r.wind_kt ?? 0)}kt`}{" "}
                        · POP {r.precip_prob}%
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {page === "swx" && !swx && (
                <div className="panel" style={{ padding: 24, textAlign: "center", color: "var(--text-dim)" }}>
                  Waiting for NOAA SWPC propagation telemetry…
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
                <div style={{ display: "flex", flexDirection: "column", height: "100%", gap: 8 }}>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      padding: "6px 9px",
                      background: "var(--panel)",
                      border: "1px solid var(--border)",
                      borderRadius: 3,
                      fontSize: 10.5,
                      flexShrink: 0,
                    }}
                  >
                    <span style={{ color: "var(--text-soft)" }}>
                      <strong style={{ color: "var(--text-head)" }}>CANONICAL wx_bundle_v1</strong> ·{" "}
                      {bundle?.metrics.compact_json_bytes ?? "—"} B compact ·{" "}
                      <span style={{ color: "var(--ok)" }}>
                        {bundle?.metrics.fireball_l4_est_bytes ?? "—"} B L4 ({bundle?.metrics.effective_ratio ?? "—"}x)
                      </span>
                    </span>
                    <div style={{ display: "flex", gap: 6 }}>
                      <button
                        className="btn-ghost"
                        style={{ padding: "3px 8px", fontSize: 10, display: "inline-flex", alignItems: "center", gap: 4 }}
                        onClick={handleCopyBundle}
                      >
                        {copied ? <Check size={11} /> : <Copy size={11} />}
                        {copied ? "COPIED" : "COPY"}
                      </button>
                      <button
                        className="btn-primary"
                        style={{ padding: "3px 9px", fontSize: 10, display: "inline-flex", alignItems: "center", gap: 4 }}
                        onClick={handleDownloadBundle}
                      >
                        <Download size={11} />
                        Download wx_bundle.json
                      </button>
                    </div>
                  </div>
                  <pre className="code-pre" style={{ flex: 1, minHeight: 0, fontSize: 10.5 }}>
                    {wireJson}
                  </pre>
                </div>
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
            Renders live from canonical <code>wx_bundle_v1</code> using active OpenX6X00{" "}
            <code>theme.json</code> tokens · Keys <code>F1</code>–<code>F5</code> /{" "}
            <code>1</code>–<code>5</code> switch pages · <code>Esc</code> closes.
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
}> = ({ title, content, onClose }) => {
  useEscapeClose(onClose);
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="panel-head">
          <span>{title}</span>
          <button className="bracket-btn" onClick={onClose} title="Close (Esc)" aria-label="Close">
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
};
