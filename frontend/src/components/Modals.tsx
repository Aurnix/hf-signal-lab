import { display, fmtSpeed, fmtDistance, fmtDepth, fmtCeiling } from "../units";
import { alertStatus, localComfortInputs } from "../feeds";
import { StationHealth, useStationReport } from "./StationHealth";
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Copy,
  Download,
  Droplets,
  Filter,
  Grid3x3,
  Highlighter,
  Home,
  Monitor,
  Navigation,
  Plus,
  Search,
  Thermometer,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { api, fmtBaro, fmtTemp, fmtVis, fmtWind } from "../api";
import { createLocationSearch, emptyLocationSearch } from "../locationSearch";
import type {
  AppConfig,
  DashboardPayload,
  HourlyPoint,
  PwsConfig,
  PwsReading,
  SavedLocation,
  SearchCandidate,
  ThemePack,
  UnitSystem,
} from "../types";

const LOCATION_EXAMPLES = ["FN10bs", "CM96bo", "EGLL", "Tokyo"];
const COMPASS_16 = [
  "N",
  "NNE",
  "NE",
  "ENE",
  "E",
  "ESE",
  "SE",
  "SSE",
  "S",
  "SSW",
  "SW",
  "WSW",
  "W",
  "WNW",
  "NW",
  "NNW",
];

function StationDialog({ label, help, onClose, onKeyDown, children }: {
  label: string;
  help: string;
  onClose: () => void;
  onKeyDown?: React.KeyboardEventHandler<HTMLDialogElement>;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  React.useLayoutEffect(() => {
    const dialog = ref.current!;
    const opener = document.activeElement;
    dialog.showModal();
    dialog.querySelector<HTMLElement>("[data-initial-focus]")?.focus({ preventScroll: true });
    return () => {
      dialog.close();
      if (opener instanceof HTMLElement && opener.isConnected && document.activeElement === document.body) {
        opener.focus({ preventScroll: true });
      }
    };
  }, []);

  function handleKey(event: React.KeyboardEvent<HTMLDialogElement>) {
    const dialog = event.currentTarget;
    if (event.defaultPrevented || event.nativeEvent.isComposing ||
        !(event.target instanceof Element) || event.target.closest("dialog") !== dialog) return;
    if (event.key !== "Tab") return onKeyDown?.(event);

    // The native modal makes the page inert. Wrap at the edges so Tab also
    // stays inside the panel in a browser with focusable window controls.
    const stops = Array.from(dialog.querySelectorAll<HTMLElement>(
      "button, input, select, textarea, a[href], summary, [tabindex]"
    )).filter(el => el.tabIndex >= 0 && !el.matches(":disabled") &&
      el.closest("dialog") === dialog && el.getClientRects().length > 0);
    const first = stops[0], last = stops.at(-1);
    if (first && last && event.target === (event.shiftKey ? first : last)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    }
  }

  return <dialog ref={ref} className="modal-backdrop station-dialog" aria-label={label} data-help={help}
    onKeyDown={handleKey}
    onCancel={event => {
      if (event.target !== event.currentTarget || event.defaultPrevented) return;
      event.preventDefault();
      onClose();
    }}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    {children}
  </dialog>;
}

function useCopyFeedback(durationMs = 1600) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current != null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const copyText = async (text: string, key = "default") => {
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (!ok) {
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        ok = document.execCommand("copy");
        ta.remove();
      } catch {
        ok = false;
      }
    }
    if (ok) {
      setCopiedKey(key);
      if (timerRef.current != null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        setCopiedKey(null);
      }, durationMs);
    }
  };

  return { copiedKey, copyText };
}

function downloadTextFile(filename: string, content: string, mime = "text/plain;charset=utf-8") {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${Math.round(bytes).toLocaleString()} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(2)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function utf8ByteLength(text: string): number {
  try {
    return new TextEncoder().encode(text).length;
  } catch {
    return text.length;
  }
}

function computeDistanceBearing(
  fromLat: number,
  fromLon: number,
  toLat: number,
  toLon: number
): { km: number; mi: number; deg: number; card: string } {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const toDeg = (r: number) => (r * 180) / Math.PI;
  const R = 6371.0088;
  const phi1 = toRad(fromLat);
  const phi2 = toRad(toLat);
  const dPhi = toRad(toLat - fromLat);
  const dLam = toRad(toLon - fromLon);

  const a =
    Math.sin(dPhi / 2) * Math.sin(dPhi / 2) +
    Math.cos(phi1) * Math.cos(phi2) * Math.sin(dLam / 2) * Math.sin(dLam / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
  const km = R * c;
  const mi = km * 0.621371;

  const y = Math.sin(dLam) * Math.cos(phi2);
  const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLam);
  const deg = ((Math.round(toDeg(Math.atan2(y, x))) % 360) + 360) % 360;
  const card = COMPASS_16[Math.round(deg / 22.5) % 16];
  return { km, mi, deg, card };
}

function formatDistBearingLabel(km: number, deg: number, card: string, units: UnitSystem): string {
  if (km < 0.25) return "Home · " + fmtDistance(0, units, 0);
  return `${fmtDistance(km, units, km >= 100 ? 0 : 1)} · ${String(deg).padStart(3, "0")}° ${card}`;
}

function formatPacketAge(iso: string | null | undefined, nowMs: number): {
  label: string;
  tone: "ok" | "warn" | "err";
} {
  if (!iso) return { label: "unknown", tone: "warn" };
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return { label: "unknown", tone: "warn" };
  const secs = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  const tone: "ok" | "warn" | "err" = secs < 120 ? "ok" : secs < 600 ? "warn" : "err";
  if (secs < 60) return { label: `${secs}s ago`, tone };
  const mins = Math.floor(secs / 60);
  const remS = secs % 60;
  if (mins < 60) return { label: `${mins}m ${remS}s ago`, tone };
  const hrs = Math.floor(mins / 60);
  const remM = mins % 60;
  return { label: `${hrs}h ${remM}m ago`, tone };
}

function formatUtcClock(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}Z`;
}

function fToC(f: number): number {
  return ((f - 32) * 5) / 9;
}

function cToF(c: number): number {
  return (c * 9) / 5 + 32;
}

function sanitizeFilename(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  return cleaned || "payload";
}

function highlightMatches(line: string, needle: string): React.ReactNode {
  if (!needle) return line || " ";
  const lowerLine = line.toLowerCase();
  const lowerNeedle = needle.toLowerCase();
  if (!lowerNeedle) return line || " ";

  const parts: React.ReactNode[] = [];
  let cursor = 0;
  let idx = lowerLine.indexOf(lowerNeedle, cursor);
  let k = 0;
  while (idx !== -1) {
    if (idx > cursor) parts.push(line.slice(cursor, idx));
    parts.push(
      <mark
        key={k++}
        style={{
          background: "var(--warn-bg)",
          color: "var(--warn)",
          border: "1px solid var(--warn)",
          borderRadius: 2,
          padding: "0 1px",
          fontWeight: 700,
        }}
      >
        {line.slice(idx, idx + lowerNeedle.length)}
      </mark>
    );
    cursor = idx + lowerNeedle.length;
    idx = lowerLine.indexOf(lowerNeedle, cursor);
  }
  if (cursor < line.length) parts.push(line.slice(cursor));
  return parts.length ? parts : line || " ";
}

function flightCatStyle(cat: string): { bg: string; border: string; color: string } {
  const up = cat.toUpperCase();
  if (up === "VFR") return { bg: "var(--ok-bg)", border: "var(--ok)", color: "var(--ok)" };
  if (up === "MVFR") return { bg: "var(--sel-bg)", border: "var(--accent)", color: "var(--accent)" };
  if (up === "IFR") return { bg: "var(--warn-bg)", border: "var(--warn)", color: "var(--warn)" };
  return { bg: "var(--err-bg)", border: "var(--err)", color: "var(--err)" };
}

/* Crisp Instrument-Grade SVG Weather Icon */
const WeatherIconSvg: React.FC<{ condition: string; isDay: boolean; size?: number }> = ({
  condition,
  isDay,
  size = 46,
}) => {
  const c = (condition || "").toLowerCase();
  const isStorm = /thunder|t-?storm|squall|lightning/.test(c);
  const isSnow = /snow|sleet|flurr|blizzard|freezing|ice|hail/.test(c);
  const isRain = /rain|drizzle|shower/.test(c);
  const isFog = /fog|mist|haze|smoke|dust/.test(c);
  const isOvercast = /overcast/.test(c);
  const isPartly = /partly|mostly\s+cloudy|scattered|broken|few/.test(c);
  const isCloudy = /cloud/.test(c);

  const cloudPath =
    "M11 26h14.5a5.5 5.5 0 0 0 .8-10.94A7.5 7.5 0 0 0 12 13.4a5.2 5.2 0 0 0-1 10.3Z";
  const cloudPathHi =
    "M11 23h14.5a5.2 5.2 0 0 0 .7-10.35A7.2 7.2 0 0 0 12.2 11a4.9 4.9 0 0 0-1.2 9.65Z";

  const renderSun = (cx: number, cy: number, r: number, rayLen: number) => (
    <g stroke="var(--warn)" strokeWidth="1.9" strokeLinecap="round">
      <circle cx={cx} cy={cy} r={r} fill="var(--warn)" fillOpacity="0.22" />
      {[0, 45, 90, 135, 180, 225, 270, 315].map((a) => {
        const rad = (a * Math.PI) / 180;
        return (
          <line
            key={a}
            x1={cx + Math.cos(rad) * (r + 2.4)}
            y1={cy + Math.sin(rad) * (r + 2.4)}
            x2={cx + Math.cos(rad) * (r + 2.4 + rayLen)}
            y2={cy + Math.sin(rad) * (r + 2.4 + rayLen)}
          />
        );
      })}
    </g>
  );

  const renderMoon = (cx: number, cy: number, scale = 1) => (
    <g transform={`translate(${cx} ${cy}) scale(${scale})`}>
      <path
        d="M2 -7.5a7.5 7.5 0 1 0 7.2 9.7A6.2 6.2 0 0 1 2 -7.5Z"
        fill="var(--accent)"
        fillOpacity="0.22"
        stroke="var(--accent)"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
      <circle cx="7.2" cy="-5.2" r="0.9" fill="var(--text-value)" />
      <circle cx="9.6" cy="-1.6" r="0.65" fill="var(--text-soft)" />
    </g>
  );

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 36 36"
      fill="none"
      role="img"
      aria-label={condition}
      style={{ flexShrink: 0, display: "block" }}
    >
      {isStorm && (
        <g>
          <path
            d={cloudPathHi}
            fill="var(--panel-alt)"
            stroke="var(--text-soft)"
            strokeWidth="1.8"
            strokeLinejoin="round"
          />
          <path
            d="M19.5 19.5 14.5 26.5h4l-1.5 6 6.2-7.8h-4.2l.5-5.2Z"
            fill="var(--warn)"
            stroke="var(--warn)"
            strokeWidth="0.9"
            strokeLinejoin="round"
          />
        </g>
      )}
      {!isStorm && isSnow && (
        <g>
          <path
            d={cloudPathHi}
            fill="var(--panel-alt)"
            stroke="var(--text-soft)"
            strokeWidth="1.8"
            strokeLinejoin="round"
          />
          {[13, 18.5, 24].map((x, i) => (
            <g key={x} transform={`translate(${x} ${i === 1 ? 28.5 : 26.5})`} stroke="var(--text-value)" strokeWidth="1.4" strokeLinecap="round">
              <line x1="-2.2" y1="0" x2="2.2" y2="0" />
              <line x1="0" y1="-2.2" x2="0" y2="2.2" />
              <line x1="-1.5" y1="-1.5" x2="1.5" y2="1.5" />
              <line x1="1.5" y1="-1.5" x2="-1.5" y2="1.5" />
            </g>
          ))}
        </g>
      )}
      {!isStorm && !isSnow && isRain && (
        <g>
          <path
            d={cloudPathHi}
            fill="var(--panel-alt)"
            stroke="var(--text-soft)"
            strokeWidth="1.8"
            strokeLinejoin="round"
          />
          {[13, 18.5, 24].map((x, i) => (
            <line
              key={x}
              x1={x}
              y1={i === 1 ? 25.5 : 24.5}
              x2={x - 2}
              y2={i === 1 ? 31.2 : 29.5}
              stroke="var(--accent)"
              strokeWidth="1.9"
              strokeLinecap="round"
            />
          ))}
        </g>
      )}
      {!isStorm && !isSnow && !isRain && isFog && (
        <g stroke="var(--text-soft)" strokeWidth="2.1" strokeLinecap="round">
          <line x1="7" y1="12" x2="25" y2="12" opacity="0.65" />
          <line x1="10" y1="17" x2="29" y2="17" />
          <line x1="6" y1="22" x2="27" y2="22" opacity="0.8" />
          <line x1="11" y1="27" x2="25" y2="27" opacity="0.55" />
        </g>
      )}
      {!isStorm && !isSnow && !isRain && !isFog && isOvercast && (
        <g>
          <path
            d="M14 19h11.5a4.2 4.2 0 0 0 .5-8.35 5.8 5.8 0 0 0-10.9-1.2 4 4 0 0 0-1.1 7.8Z"
            fill="var(--bar)"
            stroke="var(--text-dim)"
            strokeWidth="1.5"
            transform="translate(2 -2)"
          />
          <path
            d={cloudPath}
            fill="var(--panel-alt)"
            stroke="var(--text-soft)"
            strokeWidth="1.8"
            strokeLinejoin="round"
          />
        </g>
      )}
      {!isStorm && !isSnow && !isRain && !isFog && !isOvercast && isPartly && (
        <g>
          {isDay ? renderSun(23, 12.5, 4.6, 2.2) : renderMoon(23.5, 13, 0.85)}
          <path
            d={cloudPath}
            fill="var(--panel-alt)"
            stroke="var(--text-soft)"
            strokeWidth="1.8"
            strokeLinejoin="round"
          />
        </g>
      )}
      {!isStorm && !isSnow && !isRain && !isFog && !isOvercast && !isPartly && isCloudy && (
        <path
          d={cloudPath}
          fill="var(--panel-alt)"
          stroke="var(--text-soft)"
          strokeWidth="1.8"
          strokeLinejoin="round"
        />
      )}
      {!isStorm && !isSnow && !isRain && !isFog && !isOvercast && !isPartly && !isCloudy && (
        isDay ? renderSun(18, 18, 6.4, 3.6) : renderMoon(17.5, 18.5, 1.12)
      )}
    </svg>
  );
};

/* 1. Dynamic Universal Location Search & Manager Modal */
export const LocationModal: React.FC<{
  config: AppConfig;
  onClose: () => void;
  onSelect: (id: string) => void;
  onAdded: (cfg: AppConfig) => void;
  onDeleted: (cfg: AppConfig) => void;
}> = ({ config, onClose, onSelect, onAdded, onDeleted }) => {
  const [view, setView] = useState(emptyLocationSearch);
  const [err, setErr] = useState<string | null>(null);
  const [highlightIdx, setHighlightIdx] = useState(-1);
  const [search] = useState(() => createLocationSearch(api.searchLocations, next => {
    setView(next);
    setErr(next.error);
    if (!next.results.length) setHighlightIdx(-1);
    else if (next.phase === "ready" && !next.error) setHighlightIdx(0);
  }));
  useEffect(() => search.cancel, [search]);
  const { query, results } = view;
  const searching = view.phase === "searching";
  const saving = view.phase === "saving";
  const inputRef = useRef<HTMLInputElement | null>(null);
  const rowRefs = useRef<(HTMLDivElement | null)[]>([]);

  const activeLoc = useMemo(
    () => config.locations.find((l) => l.id === config.active_location_id) ?? config.locations[0] ?? null,
    [config.locations, config.active_location_id]
  );

  const savedGrids = useMemo(
    () => new Set(config.locations.map((l) => l.grid.toUpperCase())),
    [config.locations]
  );

  useEffect(() => {
    if (highlightIdx >= 0 && rowRefs.current[highlightIdx]) {
      rowRefs.current[highlightIdx]?.scrollIntoView({ block: "nearest" });
    }
  }, [highlightIdx]);

  const handleClear = () => {
    search.edit("");
    inputRef.current?.focus();
  };

  const handleAdd = (cand: SearchCandidate) => search.choose(view, cand, async row => {
    const res = await api.addLocation({ ...row, make_active: true });
    onAdded(res.config);
    onClose();
  });

  const selectSaved = (loc: SavedLocation) => {
    if (saving || !search.isCurrent(view)) return;
    onSelect(loc.id);
    onClose();
  };

  const handleDelete = async (loc: SavedLocation) => {
    if (saving || !search.isCurrent(view)) return;
    try {
      const res = await api.deleteLocation(loc.id);
      onDeleted(res.config);
    } catch (e) {
      setErr(String(e));
    }
  };

  const browseSaved = !query.trim();
  const navCount = browseSaved ? config.locations.length : results.length;

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || saving || !search.isCurrent(view)) return;
    if (e.key === "ArrowDown" && navCount > 0) {
      e.preventDefault();
      setHighlightIdx((prev) => (prev + 1) % navCount);
      return;
    }
    if (e.key === "ArrowUp" && navCount > 0) {
      e.preventDefault();
      setHighlightIdx((prev) => (prev <= 0 ? navCount - 1 : prev - 1));
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      if (e.repeat) return;
      if (results.length > 0 && highlightIdx >= 0 && highlightIdx < results.length) {
        void handleAdd(results[highlightIdx]);
      } else if (browseSaved && highlightIdx >= 0 && highlightIdx < config.locations.length) {
        selectSaved(config.locations[highlightIdx]);
      } else {
        void search.search();
      }
    }
  };

  const rangeFromQth = (lat: number, lon: number) => {
    if (!activeLoc) return null;
    const db = computeDistanceBearing(activeLoc.lat, activeLoc.lon, lat, lon);
    return formatDistBearingLabel(db.km, db.deg, db.card, config.units);
  };

  return (
    <StationDialog label="Home and saved locations" help="home" onClose={onClose}>
      <div className="modal-card">
        <div className="panel-head">
          <span>HOME &amp; SAVED LOCATIONS · CITY · MAIDENHEAD · ICAO · LAT/LON</span>
          <button className="bracket-btn" onClick={onClose} title="Close (Esc)" aria-label="Close">
            <X size={12} />
          </button>
        </div>
        <div className="panel-body" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ fontSize: 11, lineHeight: 1.5, color: "var(--text-soft)" }}>
            <strong style={{ color: "var(--accent)" }}>Home · {activeLoc?.name} ({activeLoc?.grid})</strong>
            {" "}sets your beacon position and the Home area in WX Dispatch.
            Opening a WX2 packet changes only the weather view.
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <div style={{ display: "flex", gap: 6 }}>
              <div style={{ position: "relative", flex: 1, display: "flex", alignItems: "center" }}>
                <Search
                  size={12}
                  style={{
                    position: "absolute",
                    left: 8,
                    color: "var(--text-dim)",
                    pointerEvents: "none",
                  }}
                />
                <input
                  ref={inputRef}
                  className="input-field"
                  style={{ paddingLeft: 26, paddingRight: query ? 28 : 8 }}
                  placeholder='Try "Monterey", "FN10bs", "CM96bo", "KMRY", "EGLL", "Tokyo", or "40.79, -77.86"…'
                  value={query}
                  data-initial-focus
                  aria-label="Search locations"
                  readOnly={saving}
                  onChange={(e) => search.edit(e.target.value)}
                  onKeyDown={handleInputKeyDown}
                />
                {query && (
                  <button
                    type="button"
                    onClick={handleClear}
                    disabled={saving}
                    title="Clear search"
                    aria-label="Clear search"
                    style={{
                      position: "absolute",
                      right: 6,
                      background: "transparent",
                      border: "none",
                      color: "var(--text-dim)",
                      cursor: "pointer",
                      display: "inline-flex",
                      alignItems: "center",
                      justifyContent: "center",
                      padding: 2,
                      borderRadius: 3,
                    }}
                  >
                    <X size={12} />
                  </button>
                )}
              </div>
              <button
                className="btn-primary"
                onClick={() => void search.search()}
                disabled={saving || searching || query.trim().length < 2}
                style={{ display: "inline-flex", alignItems: "center", gap: 5, whiteSpace: "nowrap" }}
              >
                <Search size={12} />
                {searching ? "SEARCHING…" : "SEARCH"}
              </button>
            </div>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, flexWrap: "wrap", fontSize: 10 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
                <span style={{ color: "var(--text-soft)", fontWeight: 700 }}>
                  PRESET EXAMPLES:
                </span>
                {LOCATION_EXAMPLES.map((ex) => (
                  <button
                    key={ex}
                    className="bracket-btn"
                    style={{ fontSize: 10, padding: "1px 6px" }}
                    disabled={saving}
                    onClick={() => search.edit(ex, true)}
                  >
                    {ex}
                  </button>
                ))}
              </div>
              <span role="status" style={{ color: "var(--text-dim)", fontSize: 9.5 }}>
                {saving ? "Setting Home…" : searching ? "Searching…" : browseSaved || results.length
                  ? "↑/↓ navigate · Enter sets Home" : query.trim().length < 2
                    ? "Type at least 2 characters" : "Enter to search"}
              </span>
            </div>
          </div>

          {err && (
            <div
              role="alert"
              style={{
                color: "var(--err)",
                background: "var(--err-bg)",
                border: "1px solid var(--err)",
                borderRadius: "var(--radius-btn)",
                padding: "4px 8px",
                fontSize: 11,
              }}
            >
              {err}
            </div>
          )}

          {results.length > 0 && (
            <div>
              <div
                style={{
                  fontSize: 10,
                  color: "var(--text-dim)",
                  marginBottom: 4,
                  display: "flex",
                  justifyContent: "space-between",
                }}
              >
                <span>
                  SEARCH MATCHES ({results.length}) · ADD &amp; SET HOME
                </span>
                {activeLoc && (
                  <span style={{ color: "var(--accent)" }}>
                    HOME · {activeLoc.grid}
                  </span>
                )}
              </div>
              {results.map((r, idx) => {
                const distText = rangeFromQth(r.lat, r.lon);
                const isHi = idx === highlightIdx;
                const alreadySaved = savedGrids.has(r.grid.toUpperCase());
                return (
                  <div
                    key={`${r.grid}-${r.lat.toFixed(4)}-${r.lon.toFixed(4)}-${idx}`}
                    ref={(el) => {
                      rowRefs.current[idx] = el;
                    }}
                    className={`list-row ${isHi ? "active" : ""}`}
                    onMouseEnter={() => {
                      if (!saving && search.isCurrent(view)) setHighlightIdx(idx);
                    }}
                    onClick={() => void handleAdd(r)}
                  >
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div className="list-title" style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        <span>{r.name}</span>
                        {alreadySaved && <span className="pill info" style={{ fontSize: 8.5, padding: "0 4px" }}>SAVED</span>}
                      </div>
                      <div className="list-sub">
                        Grid {r.grid} · {r.lat.toFixed(4)}, {r.lon.toFixed(4)} · {r.region}{" "}
                        {r.icao ? `· ICAO ${r.icao}` : ""}
                      </div>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 7, flexShrink: 0 }}>
                      {distText && (
                        <span
                          style={{
                            fontSize: 9.5,
                            color: "var(--text-soft)",
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 3,
                            background: "var(--bg)",
                            border: "1px solid var(--border)",
                            borderRadius: 3,
                            padding: "1px 6px",
                            whiteSpace: "nowrap",
                          }}
                        >
                          <Navigation size={9} style={{ color: "var(--accent)" }} />
                          {distText}
                        </span>
                      )}
                      <span className="pill ok">
                        <Plus size={10} /> ADD &amp; SET HOME
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          <div>
            <div
              style={{
                fontSize: 10,
                color: "var(--text-dim)",
                marginBottom: 4,
                display: "flex",
                justifyContent: "space-between",
              }}
            >
              <span>SAVED QTH LOCATIONS ({config.locations.length})</span>
              {activeLoc && (
                <span style={{ color: "var(--text-soft)" }}>
                  BEARING / RANGE FROM {activeLoc.name.toUpperCase()}
                </span>
              )}
            </div>
            {config.locations.map((loc, idx) => {
              const active = loc.id === config.active_location_id;
              const isHi = browseSaved && idx === highlightIdx;
              const distText = active
                ? "BEACON POSITION"
                : rangeFromQth(loc.lat, loc.lon);
              return (
                <div
                  key={loc.id}
                  ref={(el) => {
                    if (browseSaved) rowRefs.current[idx] = el;
                  }}
                  className={`list-row ${active || isHi ? "active" : ""}`}
                  style={
                    isHi && !active
                      ? { borderColor: "var(--accent)" }
                      : undefined
                  }
                  onMouseEnter={() => {
                    if (browseSaved) setHighlightIdx(idx);
                  }}
                >
                  <div
                    style={{ flex: 1, minWidth: 0 }}
                    onClick={() => selectSaved(loc)}
                  >
                    <div className="list-title">{loc.name}</div>
                    <div className="list-sub">
                      {loc.grid} · ICAO: {loc.icao || "AUTO"} · {loc.lat.toFixed(4)}, {loc.lon.toFixed(4)}
                    </div>
                  </div>
                  <div style={{ display: "flex", gap: 6, alignItems: "center", flexShrink: 0 }}>
                    {distText && (
                      <span
                        style={{
                          fontSize: 9.5,
                          color: active ? "var(--ok)" : "var(--text-soft)",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 3,
                          background: "var(--bg)",
                          border: `1px solid ${active ? "var(--ok)" : "var(--border)"}`,
                          borderRadius: 3,
                          padding: "1px 6px",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {!active && <Navigation size={9} style={{ color: "var(--accent)" }} />}
                        {distText}
                      </span>
                    )}
                    {active ? (
                      <span className="pill ok">HOME</span>
                    ) : (
                      <button
                        className="bracket-btn"
                        disabled={saving}
                        onClick={() => selectSaved(loc)}
                      >
                        SET HOME
                      </button>
                    )}
                    {config.locations.length > 1 && (
                      <button
                        className="bracket-btn"
                        style={{ color: active ? "var(--text-dim)" : "var(--err)" }}
                        disabled={saving || active}
                        onClick={() => void handleDelete(loc)}
                        title={active ? "Set another location as Home before removing this one" : "Remove saved location"}
                        aria-label={active ? "Set another Home before removing this location" : `Remove ${loc.name}`}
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
    </StationDialog>
  );
};

/* 2. Dynamic Local Personal Weather Station (PWS / WS-2902) Modal */
export const PwsModal: React.FC<{
  config: AppConfig;
  homeReading: PwsReading | null;
  viewingPacket: boolean;
  onClose: () => void;
  onSavePws: (pws: Partial<PwsConfig>) => Promise<void>;
  onReading: (pws: PwsConfig, reading: PwsReading | null) => Promise<void>;
}> = ({ config, homeReading, viewingPacket, onClose, onSavePws, onReading }) => {
  const [form, setForm] = useState<PwsConfig>({ ...config.pws });
  const [busyAction, setBusyAction] = useState<"save" | "sim" | "clear" | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const { copiedKey, copyText } = useCopyFeedback();

  const busy = busyAction != null;
  const { report, offline } = useStationReport(homeReading, busy);
  const pwsLive = report ? report.reading : homeReading;

  useEffect(() => {
    if (!pwsLive?.received_at) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [pwsLive?.received_at]);

  const origin =
    typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:8765";
  const ecowittUrl = `${origin}/api/pws/ecowitt`;
  const hostName =
    typeof window !== "undefined" ? window.location.hostname || "127.0.0.1" : "127.0.0.1";
  const port =
    typeof window !== "undefined" ? window.location.port || "8765" : "8765";
  const isLoopback = hostName === "127.0.0.1" || hostName === "localhost";

  const ageInfo = pwsLive ? formatPacketAge(pwsLive.received_at, nowMs) : null;

  const outdoorTempF =
    pwsLive?.temp_f ?? (pwsLive?.temp_c != null ? cToF(pwsLive.temp_c) : null);
  const outdoorTempC =
    pwsLive?.temp_c ?? (pwsLive?.temp_f != null ? fToC(pwsLive.temp_f) : null);
  const indoorTempF = pwsLive?.indoor_temp_f ?? null;
  const indoorTempC = indoorTempF != null ? fToC(indoorTempF) : null;
  const primaryF = display(config.units).temperature === "°F";
  const pwsTemp = (f: number | null, c: number | null, useF = primaryF) =>
    useF ? (f == null ? "—" : f.toFixed(1) + "°F") : (c == null ? "—" : c.toFixed(1) + "°C");
  const deltaTempF =
    outdoorTempF != null && indoorTempF != null ? outdoorTempF - indoorTempF : null;
  const deltaRh =
    pwsLive?.humidity != null && pwsLive?.indoor_humidity != null
      ? pwsLive.humidity - pwsLive.indoor_humidity
      : null;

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
      setForm({ ...res.config.pws });
      await onReading(res.config.pws, res.reading);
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
      setForm({ ...res.config.pws });
      await onReading(res.config.pws, null);
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <StationDialog label="Local personal weather station" help="health" onClose={onClose}>
      <div className="modal-card">
        <div className="panel-head">
          <span>LOCAL PERSONAL WEATHER STATION</span>
          <button className="bracket-btn" onClick={onClose} title="Close (Esc)" aria-label="Close">
            <X size={12} />
          </button>
        </div>
        <div className="panel-body station-body" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {viewingPacket && (
            <div style={{ color: "var(--text-soft)", fontSize: 11 }}>
              These controls affect Home. Your WX2 packet stays open until you choose Return to live.
            </div>
          )}
          <StationHealth report={report} offline={offline} config={config.pws} reading={pwsLive} now={nowMs} />
          <details className="station-setup" open={!config.pws.enabled}>
            <summary>Setup · Source and surface fusion</summary>
            <div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
            <label style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={form.enabled}
                onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
              />
              <span>Enable Local PWS Telemetry Fusion</span>
            </label>
            <label style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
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
                aria-label="Station label"
                value={form.station_name}
                onChange={(e) => setForm({ ...form, station_name: e.target.value })}
              />
            </div>
            <div>
              <div style={{ fontSize: 10, color: "var(--text-dim)", marginBottom: 3 }}>INGEST MODE</div>
              <select
                className="input-field"
                aria-label="Ingest mode"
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
            <div
              style={{
                background: "var(--bg)",
                border: "1px solid var(--border)",
                borderRadius: "var(--radius-btn)",
                padding: 9,
                display: "flex",
                flexDirection: "column",
                gap: 7,
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <span style={{ fontSize: 10, fontWeight: 700, color: "var(--accent)", letterSpacing: "0.06em" }}>
                  ECOWITT CUSTOMIZED SERVER PUSH ENDPOINT
                </span>
                <span className={`pill ${isLoopback ? "warn" : "ok"}`} style={{ fontSize: 9 }}>
                  {isLoopback ? "LOOPBACK HOST" : "LAN READY"}
                </span>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <code
                  style={{
                    flex: 1,
                    minWidth: 0,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    background: "var(--panel)",
                    border: "1px solid var(--border-strong)",
                    borderRadius: "var(--radius-btn)",
                    padding: "5px 8px",
                    fontSize: 11.5,
                    fontWeight: 700,
                    color: "var(--text-value)",
                  }}
                >
                  {ecowittUrl}
                </code>
                <button
                  type="button"
                  className={copiedKey === "ecowitt" ? "bracket-btn ok-active" : "btn-primary"}
                  onClick={() => void copyText(ecowittUrl, "ecowitt")}
                  style={{ display: "inline-flex", alignItems: "center", gap: 5, whiteSpace: "nowrap", padding: "5px 9px" }}
                >
                  {copiedKey === "ecowitt" ? <Check size={12} /> : <Copy size={12} />}
                  {copiedKey === "ecowitt" ? "COPIED ✓" : "COPY URL"}
                </button>
              </div>
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(4, auto)",
                  gap: "3px 16px",
                  fontSize: 10.5,
                  color: "var(--text-soft)",
                  justifyContent: "start",
                }}
              >
                <span><strong style={{ color: "var(--text-dim)" }}>PROTOCOL:</strong> Ecowitt</span>
                <span>
                  <strong style={{ color: "var(--text-dim)" }}>SERVER:</strong>{" "}
                  <span style={{ color: "var(--text-value)" }}>
                    {isLoopback ? "<this-PC-LAN-IP>" : hostName}
                  </span>
                </span>
                <span>
                  <strong style={{ color: "var(--text-dim)" }}>PORT:</strong>{" "}
                  <span style={{ color: "var(--text-value)" }}>{port}</span>
                </span>
                <span>
                  <strong style={{ color: "var(--text-dim)" }}>PATH:</strong>{" "}
                  <span style={{ color: "var(--text-value)" }}>/api/pws/ecowitt</span>
                </span>
              </div>
              {isLoopback && (
                <div style={{ fontSize: 9.5, color: "var(--text-dim)" }}>
                  Launch with <code>--host 0.0.0.0</code> and enter this PC&apos;s LAN IPv4 address in WS-View / Ecowitt app.
                </div>
              )}
            </div>
          )}

          {form.mode === "ambient_cloud" && (
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 8 }}>
              <input
                className="input-field"
                placeholder="Ambient API Key"
                aria-label="Ambient API key"
                type="password"
                value={form.ambient_api_key}
                onChange={(e) => setForm({ ...form, ambient_api_key: e.target.value })}
              />
              <input
                className="input-field"
                placeholder="Application Key"
                aria-label="Application key"
                type="password"
                value={form.ambient_app_key}
                onChange={(e) => setForm({ ...form, ambient_app_key: e.target.value })}
              />
              <input
                className="input-field"
                placeholder="MAC Address (optional)"
                aria-label="MAC address (optional)"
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
                aria-label="WU station ID"
                value={form.wu_station_id}
                onChange={(e) => setForm({ ...form, wu_station_id: e.target.value })}
              />
              <input
                className="input-field"
                placeholder="Weather.com / WU API Key"
                aria-label="Weather Underground API key"
                type="password"
                value={form.wu_api_key}
                onChange={(e) => setForm({ ...form, wu_api_key: e.target.value })}
              />
            </div>
          )}

          {form.mode === "custom_json" && (
            <input
              className="input-field"
              placeholder="http://10.0.0.x:8080/weather.json (Ecowitt/tempf/humidity/baromrelin keys)"
              aria-label="Custom JSON endpoint URL"
              value={form.custom_url}
              onChange={(e) => setForm({ ...form, custom_url: e.target.value })}
            />
          )}

            </div>
          </details>
          {pwsLive && (
            <div
              style={{
                background: "var(--bg)",
                border: `1px solid var(--${ageInfo?.tone ?? "ok"})`,
                borderRadius: "var(--radius-btn)",
                padding: 9,
                display: "flex",
                flexDirection: "column",
                gap: 8,
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <div style={{ fontSize: 10.5, fontWeight: 700, color: "var(--text-value)" }}>
                  {pwsLive.source === "simulation" ? "SIMULATED" : pwsLive.source === "ecowitt_push" ? "LOCAL" : "POLLED"} PWS PACKET · {pwsLive.station_name}
                  <span style={{ color: "var(--text-dim)", fontWeight: 600 }}> ({pwsLive.source})</span>
                </div>
                {ageInfo && (
                  <span className={`pill ${ageInfo.tone}`} style={{ fontSize: 9.5 }}>
                    Received {ageInfo.label}
                  </span>
                )}
              </div>

              {/* Indoor vs Outdoor Temp / Humidity Comparison Strip */}
              <div className="station-compare" style={{ display: "grid", gridTemplateColumns: "1fr auto 1fr", gap: 8, alignItems: "stretch" }}>
                <div
                  style={{
                    background: "var(--panel)",
                    border: "1px solid var(--border)",
                    borderLeft: "3px solid var(--accent)",
                    borderRadius: "var(--radius-btn)",
                    padding: "6px 9px",
                  }}
                >
                  <div style={{ fontSize: 9.5, color: "var(--accent)", fontWeight: 700, display: "flex", alignItems: "center", gap: 4 }}>
                    <Thermometer size={11} /> OUTDOOR ARRAY
                  </div>
                  <div style={{ display: "flex", alignItems: "baseline", gap: 10, marginTop: 3 }}>
                    <span style={{ fontSize: 18, fontWeight: 800, color: "var(--text-value)" }}>
                      {pwsTemp(outdoorTempF, outdoorTempC)}
                    </span>
                    <span style={{ fontSize: 11, color: "var(--text-soft)" }}>
                      {outdoorTempC != null ? pwsTemp(outdoorTempF, outdoorTempC, !primaryF) : ""}
                    </span>
                    <span style={{ fontSize: 12, fontWeight: 700, color: "var(--info)", marginLeft: "auto", display: "inline-flex", alignItems: "center", gap: 3 }}>
                      <Droplets size={11} />
                      {pwsLive.humidity != null ? `${Math.round(pwsLive.humidity)}% RH` : "—"}
                    </span>
                  </div>
                  <div style={{ fontSize: 10, color: "var(--text-dim)", marginTop: 2 }}>
                    DP {fmtTemp(pwsLive.dewp_f, null, config.units)} · Baro {fmtBaro(pwsLive.baro_hpa, null, config.units)}
                  </div>
                </div>

                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    justifyContent: "center",
                    alignItems: "center",
                    padding: "0 4px",
                    gap: 3,
                    fontSize: 9.5,
                    color: "var(--text-dim)",
                    whiteSpace: "nowrap",
                  }}
                >
                  <span style={{ fontWeight: 700, color: "var(--text-soft)" }}>Δ OUT−IN</span>
                  <span style={{ color: deltaTempF != null ? (deltaTempF >= 0 ? "var(--warn)" : "var(--accent)") : "var(--text-mute)", fontWeight: 700 }}>
                    {deltaTempF != null ? `${deltaTempF >= 0 ? "+" : ""}${pwsTemp(deltaTempF, deltaTempF / 1.8)}` : "—"}
                  </span>
                  <span style={{ color: "var(--text-soft)", fontWeight: 600 }}>
                    {deltaRh != null ? `${deltaRh >= 0 ? "+" : ""}${Math.round(deltaRh)}%` : "—"}
                  </span>
                </div>

                <div
                  style={{
                    background: "var(--panel)",
                    border: "1px solid var(--border)",
                    borderLeft: "3px solid var(--ok)",
                    borderRadius: "var(--radius-btn)",
                    padding: "6px 9px",
                  }}
                >
                  <div style={{ fontSize: 9.5, color: "var(--ok)", fontWeight: 700, display: "flex", alignItems: "center", gap: 4 }}>
                    <Home size={11} /> INDOOR CONSOLE
                  </div>
                  <div style={{ display: "flex", alignItems: "baseline", gap: 10, marginTop: 3 }}>
                    <span style={{ fontSize: 18, fontWeight: 800, color: "var(--text-value)" }}>
                      {pwsTemp(indoorTempF, indoorTempC)}
                    </span>
                    <span style={{ fontSize: 11, color: "var(--text-soft)" }}>
                      {indoorTempC != null ? pwsTemp(indoorTempF, indoorTempC, !primaryF) : ""}
                    </span>
                    <span style={{ fontSize: 12, fontWeight: 700, color: "var(--ok)", marginLeft: "auto", display: "inline-flex", alignItems: "center", gap: 3 }}>
                      <Droplets size={11} />
                      {pwsLive.indoor_humidity != null ? `${Math.round(pwsLive.indoor_humidity)}% RH` : "—"}
                    </span>
                  </div>
                  <div style={{ fontSize: 10, color: "var(--text-dim)", marginTop: 2 }}>
                    {indoorTempF == null && pwsLive.indoor_humidity == null
                      ? "No indoor sensor reported in packet"
                      : "Shack / desk reference sensor"}
                  </div>
                </div>
              </div>

              <div
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  gap: "3px 14px",
                  fontSize: 10.5,
                  color: "var(--text-soft)",
                  paddingTop: 2,
                  borderTop: "1px dashed var(--border)",
                }}
              >
                <span>
                  <span style={{ color: "var(--text-dim)" }}>WIND:</span>{" "}
                  <strong style={{ color: "var(--text-value)" }}>
                    {fmtSpeed(pwsLive.wind_kt, config.units)} (G{fmtSpeed(pwsLive.gust_kt, config.units)}) @ {pwsLive.wind_dir_deg ?? "—"}°
                  </strong>
                </span>
                <span>
                  <span style={{ color: "var(--text-dim)" }}>SOLAR:</span>{" "}
                  <strong style={{ color: "var(--text-value)" }}>{pwsLive.solar_wm2 ?? "—"} W/m²</strong>
                </span>
                <span>
                  <span style={{ color: "var(--text-dim)" }}>UV:</span>{" "}
                  <strong style={{ color: "var(--text-value)" }}>{pwsLive.uv ?? "—"}</strong>
                </span>
                {pwsLive.rain_rate_mm_hr != null && (
                  <span>
                    <span style={{ color: "var(--text-dim)" }}>RAIN:</span>{" "}
                    <strong style={{ color: "var(--text-value)" }}>
                      {fmtDepth(pwsLive.rain_rate_mm_hr, "rain", config.units)}/h ({fmtDepth(pwsLive.daily_rain_mm, "rain", config.units)}/d)
                    </strong>
                  </span>
                )}
              </div>
            </div>
          )}

          {err && <div role="alert" style={{ color: "var(--err)", fontSize: 11 }}>{err}</div>}

        </div>
          <div className="station-actions">
            <div style={{ display: "flex", gap: 6 }}>
              <button className="btn-ghost" disabled={busy || config.pws.mode !== "ecowitt_push"}
                title={config.pws.mode === "ecowitt_push" ? "Replace the last local report with test data" : "Save LAN push mode to enable simulation"}
                onClick={() => void handleSimulate()}>
                {busyAction === "sim" ? "SIMULATING…" : "Simulate WS-2902 Packet"}
              </button>
              <button className="btn-ghost" disabled={busy} onClick={() => void handleClear()}>
                {busyAction === "clear" ? "CLEARING…" : "Clear Local PWS"}
              </button>
            </div>
            <div style={{ display: "flex", gap: 6 }}>
              <button className="btn-ghost" onClick={onClose}>
                Cancel
              </button>
              <button className="btn-primary" onClick={() => void save()} disabled={busy}>
                {busyAction === "save" ? "SAVING…" : "SAVE PWS CONFIG"}
              </button>
            </div>
          </div>
      </div>
    </StationDialog>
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

  const swatchTokens = useMemo(
    () => [
      { key: "bg", cssVar: "--bg" },
      { key: "panel", cssVar: "--panel" },
      { key: "accent", cssVar: "--accent" },
      { key: "ok", cssVar: "--ok" },
      { key: "warn", cssVar: "--warn" },
      { key: "err", cssVar: "--err" },
    ],
    []
  );

  const waterfallGradient = useMemo(() => {
    const stops = activeTheme.waterfall?.length
      ? activeTheme.waterfall
      : ["#0b0e14", "#103b66", "#2ea3c8", "#3fb950", "#f59e0b", "#f85149"];
    return `linear-gradient(90deg, ${stops.join(", ")})`;
  }, [activeTheme.waterfall]);

  const jsonStatus = useMemo(() => {
    const trimmed = jsonText.trim();
    if (!trimmed) return null;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { valid: true, label: "VALID JSON" };
      }
      return { valid: false, label: "EXPECTED JSON OBJECT" };
    } catch {
      return { valid: false, label: "INVALID JSON SYNTAX" };
    }
  }, [jsonText]);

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
    <StationDialog label="OpenX6X00 theme import and export" help="field" onClose={onClose}>
      <div className="modal-card">
        <div className="panel-head">
          <span>OPENX6X00 THEME.JSON IMPORT / EXPORT BRIDGE</span>
          <button className="bracket-btn" onClick={onClose} title="Close (Esc)" aria-label="Close">
            <X size={12} />
          </button>
        </div>
        <div className="panel-body" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span style={{ color: "var(--text-soft)" }}>
              Active theme: <strong style={{ color: "var(--text-value)" }}>{activeTheme.name}</strong>{" "}
              <span style={{ color: "var(--text-dim)" }}>({activeTheme.id}) · Waterfall LUT synced</span>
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

          {/* Active Theme Visual Palette Swatches + Waterfall Gradient Bar */}
          <div
            style={{
              background: "var(--bg)",
              border: "1px solid var(--border)",
              borderRadius: "var(--radius-btn)",
              padding: 9,
              display: "flex",
              flexDirection: "column",
              gap: 8,
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 9.5, color: "var(--text-dim)", fontWeight: 700, letterSpacing: "0.08em" }}>
              <span>ACTIVE PALETTE TOKENS</span>
              <span>{activeTheme.ops_room ? "OPS ROOM DARK" : "STANDARD CONTRAST"} · R{activeTheme.radius}px</span>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(6, 1fr)", gap: 6 }}>
              {swatchTokens.map(({ key, cssVar }) => {
                const rawVal = activeTheme.css?.[cssVar] || activeTheme.css?.[key] || `var(${cssVar})`;
                return (
                  <div
                    key={key}
                    style={{
                      background: "var(--panel)",
                      border: "1px solid var(--border)",
                      borderRadius: 4,
                      overflow: "hidden",
                      display: "flex",
                      flexDirection: "column",
                    }}
                  >
                    <div
                      style={{
                        height: 28,
                        background: rawVal,
                        borderBottom: "1px solid var(--border)",
                      }}
                    />
                    <div style={{ padding: "3px 5px", display: "flex", flexDirection: "column", gap: 1 }}>
                      <span style={{ fontSize: 9.5, fontWeight: 800, color: "var(--text-value)", textTransform: "uppercase" }}>
                        {key}
                      </span>
                      <span
                        style={{
                          fontSize: 8.5,
                          color: "var(--text-dim)",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                        title={rawVal}
                      >
                        {rawVal}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 9.5, color: "var(--text-dim)" }}>
                <span style={{ fontWeight: 700, letterSpacing: "0.06em" }}>
                  WATERFALL LUT GRADIENT ({activeTheme.waterfall?.length ?? 0} STOPS)
                </span>
                <span>NOISE FLOOR → PEAK SIGNAL</span>
              </div>
              <div
                style={{
                  height: 14,
                  borderRadius: 3,
                  border: "1px solid var(--border)",
                  background: waterfallGradient,
                }}
              />
            </div>
          </div>

          <div style={{ borderTop: "1px solid var(--border)", paddingTop: 8 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
              <span style={{ fontSize: 10.5, color: "var(--text-dim)", fontWeight: 700 }}>
                IMPORT ANY OPENX6X00 theme.json (PASTED JSON)
              </span>
              {jsonStatus && (
                <span className={`pill ${jsonStatus.valid ? "ok" : "err"}`} style={{ fontSize: 9 }}>
                  {jsonStatus.label}
                </span>
              )}
            </div>
            <input
              className="input-field"
              style={{ marginBottom: 6 }}
              placeholder="Theme ID (e.g. my_ops_theme)"
              aria-label="Theme ID"
              value={themeId}
              onChange={(e) => setThemeId(e.target.value)}
            />
            <textarea
              className={`input-field ${jsonStatus && !jsonStatus.valid ? "invalid" : ""}`}
              rows={8}
              aria-label="OpenX6X00 theme JSON"
              aria-invalid={!!jsonStatus && !jsonStatus.valid}
              placeholder='Paste OpenX6X00 theme.json here ({"colors": {"bg": "...", ...}, "waterfall": [...]})'
              value={jsonText}
              onChange={(e) => setJsonText(e.target.value)}
            />
            {err && <div role="alert" style={{ color: "var(--err)", marginTop: 4, fontSize: 11 }}>{err}</div>}
          </div>

          <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
            <button className="btn-ghost" onClick={onClose}>Close</button>
            <button
              className="btn-primary"
              disabled={importing}
              onClick={() => void handleImport()}
              style={{ display: "inline-flex", alignItems: "center", gap: 5 }}
            >
              <Upload size={12} />
              {importing ? "Importing…" : "Import & Apply Theme"}
            </button>
          </div>
        </div>
      </div>
    </StationDialog>
  );
};

/* Helper: Interactive 24h mini-temperature/precip sparkline inside X6100 F1 OBS card */
const MiniTempSparkline: React.FC<{ hourly: HourlyPoint[]; units: UnitSystem }> = ({
  hourly,
  units,
}) => {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);

  const pts = useMemo(
    () =>
      hourly
        .slice(0, 24)
        .map((h, i) => ({
          i,
          offsetH: h.offset_h ?? i,
          hhmm: h.time && h.time.length >= 16 ? h.time.slice(11, 16) : "",
          val: display(units).temperature === "°F" ? h.temp_f : h.temp_c,
          pop: h.precip_prob ?? 0,
          abbr: h.condition_abbr || "",
        }))
        .filter(
          (p): p is { i: number; offsetH: number; hhmm: string; val: number; pop: number; abbr: string } =>
            p.val != null
        ),
    [hourly, units]
  );

  if (pts.length < 2) {
    return (
      <div
        style={{
          marginTop: 8,
          padding: 12,
          background: "var(--bg)",
          border: "1px solid var(--border)",
          borderRadius: 3,
          fontSize: 10,
          color: "var(--text-soft)",
          textAlign: "center",
          flex: 1,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        24H temperature curve unavailable
      </div>
    );
  }

  const unitChar = display(units).temperature === "°F" ? "°F" : "°C";
  const vals = pts.map((p) => p.val);
  const minT = Math.min(...vals);
  const maxT = Math.max(...vals);
  const span = Math.max(1, maxT - minT);

  const w = 368;
  const h = 152;
  const padL = 10;
  const padR = 10;
  const padT = 22;
  const padB = 24;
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

  const clampedHover =
    hoverIdx != null && hoverIdx >= 0 && hoverIdx < pts.length ? hoverIdx : null;
  const activePt = clampedHover != null ? pts[clampedHover] : null;
  const hx = clampedHover != null ? xOf(clampedHover) : 0;
  const hy = activePt != null ? yOf(activePt.val) : 0;

  const handleMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const svg = svgRef.current;
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0) return;
    const svgX = ((e.clientX - rect.left) / rect.width) * w;
    const rawIdx = Math.round(((svgX - padL) / pw) * (pts.length - 1));
    setHoverIdx(Math.max(0, Math.min(pts.length - 1, rawIdx)));
  };

  return (
    <div
      style={{
        marginTop: 8,
        padding: "7px 9px 5px",
        background: "var(--bg)",
        border: "1px solid var(--border)",
        borderRadius: 3,
        display: "flex",
        flexDirection: "column",
        gap: 3,
        flex: 1,
        minHeight: 0,
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 9.5, fontWeight: 700, gap: 6, minHeight: 16 }}>
        <span style={{ color: "var(--text-head)", letterSpacing: "0.06em" }}>24H TEMP / PRECIP</span>
        {activePt ? (
          <span
            style={{
              color: "var(--text-value)",
              background: "var(--panel-alt)",
              border: "1px solid var(--accent)",
              borderRadius: 2,
              padding: "0 5px",
              fontSize: 9.5,
              whiteSpace: "nowrap",
            }}
          >
            {activePt.offsetH === 0 ? "NOW" : `+${activePt.offsetH}H`}
            {activePt.hhmm ? ` ${activePt.hhmm}` : ""} ·{" "}
            <span style={{ color: "var(--accent)" }}>
              {display(units).temperature === "°F" ? `${Math.round(activePt.val)}${unitChar}` : `${activePt.val.toFixed(1)}${unitChar}`}
            </span>{" "}
            · <span style={{ color: "var(--info)" }}>POP {activePt.pop}%</span>
          </span>
        ) : (
          <span style={{ color: "var(--text-soft)", whiteSpace: "nowrap" }}>
            LO <span style={{ color: "var(--accent)" }}>{Math.round(minT)}{unitChar}</span>
            {" · "}
            HI <span style={{ color: "var(--warn)" }}>{Math.round(maxT)}{unitChar}</span>
          </span>
        )}
      </div>

      <svg
        ref={svgRef}
        viewBox={`0 0 ${w} ${h}`}
        onMouseMove={handleMouseMove}
        onMouseLeave={() => setHoverIdx(null)}
        style={{ width: "100%", flex: 1, display: "block", cursor: "crosshair", minHeight: 0 }}
      >
        <defs>
          <linearGradient id="x6100SparkGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.34" />
            <stop offset="100%" stopColor="var(--accent)" stopOpacity="0.02" />
          </linearGradient>
        </defs>

        {/* Horizontal guide lines */}
        <line
          x1={padL}
          x2={w - padR}
          y1={padT + ph / 2}
          y2={padT + ph / 2}
          stroke="var(--border)"
          strokeDasharray="3 3"
          opacity={0.7}
        />
        <line
          x1={padL}
          x2={w - padR}
          y1={h - padB}
          y2={h - padB}
          stroke="var(--border)"
          opacity={0.85}
        />

        {/* Precip probability micro-bars */}
        {pts.map((p, idx) =>
          p.pop > 0 ? (
            <rect
              key={idx}
              x={xOf(idx) - 3.5}
              y={h - padB - (p.pop / 100) * 28}
              width={7}
              height={(p.pop / 100) * 28}
              fill="var(--info)"
              opacity={clampedHover === idx ? 0.72 : 0.28}
              rx={1}
            />
          ) : null
        )}

        {/* Temperature curve & translucent fill */}
        <path d={areaD} fill="url(#x6100SparkGrad)" />
        <path d={lineD} fill="none" stroke="var(--accent)" strokeWidth="2.1" strokeLinejoin="round" />

        {/* Hi / Lo markers */}
        {hiIdx >= 0 && (
          <g>
            <circle cx={xOf(hiIdx)} cy={yOf(pts[hiIdx].val)} r={2.8} fill="var(--warn)" />
            <text
              x={xOf(hiIdx)}
              y={Math.max(12, yOf(pts[hiIdx].val) - 6)}
              textAnchor={hiIdx < 2 ? "start" : hiIdx > pts.length - 3 ? "end" : "middle"}
              fontSize="9.5"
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
              y={Math.min(h - padB - 2, yOf(pts[loIdx].val) + 12)}
              textAnchor={loIdx < 2 ? "start" : loIdx > pts.length - 3 ? "end" : "middle"}
              fontSize="9.5"
              fontWeight="700"
              fill="var(--accent)"
              stroke="var(--bg)"
              strokeWidth="3"
              paintOrder="stroke"
            >
              {Math.round(minT)}°
            </text>
          </g>
        )}

        {/* NOW marker */}
        <circle cx={xOf(0)} cy={yOf(pts[0].val)} r={4.5} fill="var(--ok)" opacity={0.28} />
        <circle cx={xOf(0)} cy={yOf(pts[0].val)} r={2.5} fill="var(--ok)" />

        {/* Interactive Hover Crosshair */}
        {activePt && clampedHover != null && (
          <g pointerEvents="none">
            <line
              x1={hx}
              x2={hx}
              y1={padT - 8}
              y2={h - padB}
              stroke="var(--accent)"
              strokeWidth="1"
              strokeDasharray="2 2"
              opacity={0.85}
            />
            <line
              x1={padL}
              x2={w - padR}
              y1={hy}
              y2={hy}
              stroke="var(--accent)"
              strokeWidth="0.7"
              strokeDasharray="2 3"
              opacity={0.45}
            />
            <circle cx={hx} cy={hy} r={6} fill="var(--accent)" opacity={0.24} />
            <circle cx={hx} cy={hy} r={3.2} fill="var(--bg)" stroke="var(--text-value)" strokeWidth="1.8" />
          </g>
        )}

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
            y={h - 7}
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

/* Helper: Recessed machined speaker grille vent slots for X6100 bezel cheeks */
const SpeakerGrille: React.FC = () => (
  <div
    style={{
      display: "flex",
      flexDirection: "column",
      gap: 5,
      alignItems: "center",
      justifyContent: "center",
      width: "100%",
      padding: "0 7px",
    }}
  >
    {Array.from({ length: 18 }).map((_, i) => (
      <div
        key={i}
        style={{
          width: i === 0 || i === 17 ? "55%" : i === 1 || i === 16 ? "78%" : "100%",
          height: 3,
          borderRadius: 2,
          background: "#090b0f",
          boxShadow: "inset 0 1px 1px rgba(0,0,0,0.95), 0 1px 0 rgba(255,255,255,0.06)",
        }}
      />
    ))}
  </div>
);

/* 4. Live X6100 800×480 On-Device Weather App Companion Simulator Modal */
export const X6100PreviewModal: React.FC<{
  dashboard: DashboardPayload | null;
  activeTheme: ThemePack;
  units: UnitSystem;
  onClose: () => void;
}> = ({ dashboard, activeTheme, units, onClose }) => {
  const [page, setPage] = useState<"obs" | "f48" | "swx" | "alrt" | "wire">("obs");
  const [showBezel, setShowBezel] = useState(true);
  const [showPixelGrid, setShowPixelGrid] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const { copiedKey, copyText } = useCopyFeedback();

  const cur = dashboard?.weather.current;
  const loc = dashboard?.location;
  const swx = dashboard?.space_weather;
  const alertInfo = alertStatus(dashboard);
  const alerts = dashboard?.weather.alerts ?? [];
  const bundle = dashboard?.wx_bundle;

  // Safe runtime check for optional wx_grid_v2 binary codec telemetry
  const v2Binary = useMemo(() => {
    const raw = (dashboard?.wx_bundle as Record<string, unknown> | undefined)?.v2_binary;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      return raw as Record<string, unknown>;
    }
    return null;
  }, [dashboard?.wx_bundle]);

  const v2Summary = useMemo(() => {
    if (!v2Binary) return null;
    const pickNum = (...keys: string[]): number | null => {
      for (const k of keys) {
        const v = v2Binary[k];
        if (typeof v === "number" && Number.isFinite(v)) return v;
      }
      return null;
    };
    const pickStr = (...keys: string[]): string | null => {
      for (const k of keys) {
        const v = v2Binary[k];
        if (typeof v === "string" && v.trim()) return v;
      }
      return null;
    };
    const tierRaw = v2Binary.tier_bytes;
    const tiers =
      tierRaw && typeof tierRaw === "object" && !Array.isArray(tierRaw)
        ? (tierRaw as Record<string, unknown>)
        : null;
    return {
      wireBytes: pickNum("wire_bytes", "bytes", "binary_bytes", "encoded_bytes", "size_bytes", "total_bytes"),
      rawBytes: pickNum("raw_bytes"),
      compressedBytes: pickNum("compressed_bytes", "zlib_bytes"),
      ratio: pickNum("compression_ratio", "ratio", "effective_ratio"),
      tx4k: pickNum("tx_time_s_4kbps", "hf_tx_time_s_4kbps", "tx_time_s", "airtime_s"),
      tx1200: pickNum("tx_time_s_1200bps"),
      crc32: pickStr("crc32_hex"),
      codec:
        pickStr("codec_label", "codec", "format") ??
        (typeof v2Binary.version === "number" ? `wx_grid_v${v2Binary.version}` : "wx_grid_v2"),
      tierHdr: tiers && typeof tiers.header_obs === "number" ? tiers.header_obs : null,
      tierF48: tiers && typeof tiers.forecast_48h === "number" ? tiers.forecast_48h : null,
      tierGrid: tiers && typeof tiers.synoptic_grid === "number" ? tiers.synoptic_grid : null,
      extraCount: Object.keys(v2Binary).length,
    };
  }, [v2Binary]);

  const wireJson = useMemo(
    () => JSON.stringify(bundle?.bundle ?? {}, null, 2),
    [bundle]
  );

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const softkeys: { id: typeof page; key: string; label: string }[] = [
    { id: "obs", key: "F1", label: "F1 · OBS" },
    { id: "f48", key: "F2", label: "F2 · 48H GRID" },
    { id: "swx", key: "F3", label: "F3 · HF PROP" },
    { id: "alrt", key: "F4", label: `F4 · ALRT (${alerts.length})` },
    { id: "wire", key: "F5", label: "F5 · WIRE" },
  ];

  const handlePageKey = (event: React.KeyboardEvent<HTMLDialogElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.target instanceof HTMLElement &&
        (event.target.isContentEditable || event.target.matches("input, textarea, select"))) return;
    const next = softkeys.find(item => event.key === item.key || event.key === item.key.slice(1));
    if (!next) return;
    event.preventDefault();
    setPage(next.id);
    // The focused action may disappear with its page. Keep the next key in the preview.
    event.currentTarget.querySelector<HTMLButtonElement>(`[data-softkey="${next.key}"]`)?.focus();
  };

  const aqiVal = dashboard?.weather.aqi?.us_aqi ?? null;
  const aqiColor =
    aqiVal == null ? "var(--text-soft)" : aqiVal <= 50 ? "var(--ok)" : aqiVal <= 100 ? "var(--warn)" : "var(--err)";
  const catStyle = cur ? flightCatStyle(cur.flight_cat) : null;

  const groupHeadStyle: React.CSSProperties = {
    fontSize: 9,
    fontWeight: 800,
    letterSpacing: "0.1em",
    color: "var(--accent)",
    textTransform: "uppercase",
    borderBottom: "1px solid var(--border)",
    paddingBottom: 2,
    marginBottom: 2,
  };

  const lcdRowStyle: React.CSSProperties = {
    display: "flex",
    alignItems: "baseline",
    justifyContent: "space-between",
    gap: 8,
    padding: "2.5px 0",
    borderBottom: "1px dashed color-mix(in srgb, var(--border) 55%, transparent)",
    minWidth: 0,
  };

  const lcdLabelStyle: React.CSSProperties = {
    fontSize: 10,
    color: "var(--text-dim)",
    fontWeight: 600,
    letterSpacing: "0.03em",
    whiteSpace: "nowrap",
    flexShrink: 0,
  };

  const lcdValStyle: React.CSSProperties = {
    fontSize: 11.5,
    fontWeight: 700,
    color: "var(--text-value)",
    fontFamily: "var(--font-mono)",
    textAlign: "right",
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
  };

  const lcdScreen = (
    <div
      style={{
        position: "relative",
        width: 800,
        height: 480,
        flexShrink: 0,
        boxSizing: "border-box",
        background: "var(--bg)",
        border: showBezel ? "2px solid #080a0e" : "2px solid var(--border-strong)",
        borderRadius: showBezel ? 3 : 4,
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
        boxShadow: showBezel
          ? "inset 0 0 0 1px rgba(255,255,255,0.06), inset 0 2px 10px rgba(0,0,0,0.85)"
          : "0 12px 40px rgba(0,0,0,0.85)",
      }}
    >
      {/* X6100 Top Status Bar — guaranteed non-clipping temp & UTC clock */}
      <div
        style={{
          height: 32,
          background: "var(--bar)",
          borderBottom: "1px solid var(--border-strong)",
          display: "flex",
          alignItems: "center",
          gap: 10,
          padding: "0 10px",
          fontSize: 11,
          fontWeight: 700,
          flexShrink: 0,
          overflow: "hidden",
        }}
      >
        <span style={{ color: "var(--accent)", whiteSpace: "nowrap", flexShrink: 0 }}>
          APP &gt; WX · {loc?.grid || "—"} ({loc?.icao || "AUTO"})
        </span>
        <span
          style={{
            flex: 1,
            minWidth: 0,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            textAlign: "center",
            color: "var(--text-value)",
          }}
          title={loc?.name || ""}
        >
          {loc?.name || "—"}
        </span>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 8, flexShrink: 0, whiteSpace: "nowrap" }}>
          {cur && (
            <span style={{ color: "var(--warn)" }}>
              {fmtTemp(cur.temp_f, cur.temp_c, units)}
            </span>
          )}
          <span style={{ color: "var(--text-dim)" }}>|</span>
          <span style={{ color: "var(--ok)", fontVariantNumeric: "tabular-nums" }}>
            {formatUtcClock(nowMs)}
          </span>
        </div>
      </div>

      {/* 800x480 Content Body (exact 796x404 inner viewport) */}
      <div style={{ flex: 1, padding: 10, overflow: "auto", minHeight: 0 }}>
        {page === "obs" && !cur && (
          <div className="panel" style={{ padding: 24, textAlign: "center", color: "var(--text-dim)", height: "100%", justifyContent: "center" }}>
            Waiting for live surface observation telemetry…
          </div>
        )}

        {page === "obs" && cur && (
          <div style={{ display: "grid", gridTemplateColumns: "1.06fr 1fr", gap: 10, height: "100%", minHeight: 0 }}>
            {/* Left Column: Hero Temp + Crisp Weather SVG Icon + Interactive 24H Sparkline */}
            <div className="panel" style={{ padding: "10px 12px", display: "flex", flexDirection: "column", minHeight: 0, overflow: "hidden" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                <span style={{ fontSize: 10, color: "var(--text-head)", fontWeight: 700, letterSpacing: "0.08em" }}>
                  SURFACE CONDITIONS
                </span>
                {catStyle && (
                  <span
                    style={{
                      fontSize: 9.5,
                      fontWeight: 800,
                      padding: "1px 6px",
                      borderRadius: 3,
                      background: catStyle.bg,
                      border: `1px solid ${catStyle.border}`,
                      color: catStyle.color,
                      letterSpacing: "0.06em",
                    }}
                  >
                    {cur.flight_cat}
                  </span>
                )}
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: 12, marginTop: 6 }}>
                <WeatherIconSvg condition={cur.condition} isDay={cur.is_day} size={50} />
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div
                    style={{
                      fontSize: 40,
                      fontWeight: 800,
                      color: "var(--text-value)",
                      lineHeight: 0.98,
                      letterSpacing: "-0.02em",
                    }}
                  >
                    {fmtTemp(cur.temp_f, cur.temp_c, units)}
                  </div>
                  <div
                    style={{
                      fontSize: 13,
                      fontWeight: 700,
                      color: "var(--warn)",
                      marginTop: 3,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                    title={cur.condition}
                  >
                    {cur.condition.toUpperCase()}
                  </div>
                </div>
              </div>

              <div
                style={{
                  fontSize: 10.5,
                  color: "var(--text-soft)",
                  marginTop: 6,
                  padding: "4px 7px",
                  background: "var(--panel-alt)",
                  border: "1px solid var(--border)",
                  borderRadius: 3,
                  display: "flex",
                  justifyContent: "space-between",
                  gap: 6,
                }}
              >
                <span>
                  <span style={{ color: "var(--text-dim)" }}>FEELS </span>
                  <strong style={{ color: "var(--text-value)" }}
                    title={localComfortInputs(cur) ? "No apparent temperature for these station readings" : "Model apparent temperature"}>
                    {localComfortInputs(cur) ? "—" : fmtTemp(cur.feels_f, cur.feels_c, units)}
                  </strong>
                </span>
                <span>
                  <span style={{ color: "var(--text-dim)" }}>DP </span>
                  <strong style={{ color: "var(--text-value)" }}>{fmtTemp(cur.dewp_f, cur.dewp_c, units)}</strong>
                </span>
                <span>
                  <span style={{ color: "var(--text-dim)" }}>RH </span>
                  <strong style={{ color: "var(--text-value)" }}>{cur.humidity ?? "—"}%</strong>
                </span>
              </div>

              <MiniTempSparkline hourly={dashboard?.weather.hourly ?? []} units={units} />
            </div>

            {/* Right Column: 3 Visual Groups (ATMOSPHERE / WIND & SKY / HF & SOLAR) + METAR */}
            <div
              className="panel"
              style={{
                padding: "9px 11px",
                display: "flex",
                flexDirection: "column",
                justifyContent: "space-between",
                gap: 6,
                minHeight: 0,
                overflow: "hidden",
              }}
            >
              <div style={{ display: "flex", flexDirection: "column", gap: 7, minHeight: 0 }}>
                {/* Group 1: ATMOSPHERE */}
                <div>
                  <div style={groupHeadStyle}>ATMOSPHERE</div>
                  <div style={lcdRowStyle}>
                    <span style={lcdLabelStyle}>BAROMETER</span>
                    <span style={{ ...lcdValStyle, color: "var(--accent)" }}>
                      {fmtBaro(cur.baro_hpa, cur.baro_inhg, units)} {cur.baro_trend_arrow}
                    </span>
                  </div>
                  <div style={lcdRowStyle}>
                    <span style={lcdLabelStyle}>PRECIP / TYPE</span>
                    <span style={lcdValStyle}>
                      {cur.precip_prob == null ? "—" : cur.precip_prob + "% · " + cur.precip_type}
                    </span>
                  </div>
                  <div style={{ ...lcdRowStyle, borderBottom: "none" }}>
                    <span style={lcdLabelStyle}>AIR QUALITY</span>
                    <span style={{ ...lcdValStyle, color: aqiColor }}>
                      {aqiVal != null ? `US AQI ${aqiVal}` : "AQI —"}
                    </span>
                  </div>
                </div>

                {/* Group 2: WIND & SKY */}
                <div>
                  <div style={groupHeadStyle}>WIND &amp; SKY</div>
                  <div style={lcdRowStyle}>
                    <span style={lcdLabelStyle}>WIND / GUSTS</span>
                    <span style={lcdValStyle}>
                      {fmtWind(cur.wind_dir_card, cur.wind_kt, cur.gust_kt, cur.wind_kmh, cur.gust_kmh, units)}
                    </span>
                  </div>
                  <div style={lcdRowStyle}>
                    <span style={lcdLabelStyle}>CEILING / VIS</span>
                    <span style={lcdValStyle}>
                      {cur.ceiling_ft != null ? fmtCeiling(cur.ceiling_ft, units) : ["CLR", "SKC", "CAVOK", "FEW", "SCT"].includes(cur.cloud_cover_str) ? "UNL" : "—"} ·{" "}
                      {fmtVis(cur.visibility_sm, cur.visibility_km, units)}
                    </span>
                  </div>
                  <div style={{ ...lcdRowStyle, borderBottom: "none" }}>
                    <span style={lcdLabelStyle}>SUNRISE / SET</span>
                    <span style={lcdValStyle}>
                      {cur.sunrise ? cur.sunrise.slice(11, 16) : "—"} / {cur.sunset ? cur.sunset.slice(11, 16) : "—"}
                    </span>
                  </div>
                </div>

                {/* Group 3: HF & SOLAR */}
                <div>
                  <div style={groupHeadStyle}>HF &amp; SOLAR</div>
                  <div style={lcdRowStyle}>
                    <span style={lcdLabelStyle}>SOLAR / MUF</span>
                    <span style={{ ...lcdValStyle, color: "var(--ok)" }}>
                      SFI {swx?.sfi ?? "—"} · Kp {swx?.kp ?? "—"} · {swx?.propagation.muf_mhz ?? "—"} MHz
                    </span>
                  </div>
                  <div style={{ ...lcdRowStyle, borderBottom: "none" }}>
                    <span style={lcdLabelStyle}>NWS ALERTS</span>
                    <span style={{ ...lcdValStyle, color: alerts.length ? "var(--err)" : alertInfo.clear ? "var(--ok)" : "var(--warn)" }}>
                      {alertInfo.label}
                    </span>
                  </div>
                </div>
              </div>

              <div
                style={{
                  padding: "5px 7px",
                  background: "var(--bg)",
                  border: "1px solid var(--border)",
                  borderRadius: 3,
                  fontSize: 9.5,
                  color: "var(--text-soft)",
                  lineHeight: 1.32,
                  flexShrink: 0,
                  maxHeight: 66,
                  overflow: "hidden",
                }}
                title={dashboard?.weather.metar?.raw_metar || ""}
              >
                <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 1.5 }}>
                  <span style={{ color: "var(--text-head)", fontWeight: 700, fontSize: 9 }}>
                    RAW METAR ({dashboard?.weather.metar?.icao || "OBS"})
                  </span>
                  <span style={{ color: "var(--text-soft)", fontSize: 8.5 }}>
                    L4 {bundle?.metrics.fireball_l4_est_bytes ?? "—"}B ({bundle?.metrics.effective_ratio ?? "—"}x)
                  </span>
                </div>
                <div style={{ display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden" }}>
                  {dashboard?.weather.metar?.raw_metar || "Open-Meteo model surface telemetry active."}
                </div>
              </div>
            </div>
          </div>
        )}

        {page === "f48" && (
          <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 8 }}>
            {(dashboard?.weather.grid_48h ?? []).map((r) => (
              <div key={r.label} className="panel" style={{ padding: "9px 10px" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <span style={{ color: "var(--accent)", fontWeight: 700, fontSize: 12 }}>{r.label}</span>
                  <span style={{ color: "var(--warn)", fontWeight: 700, fontSize: 10 }}>{r.condition_abbr}</span>
                </div>
                <div style={{ fontSize: 22, fontWeight: 800, color: "var(--text-value)", margin: "4px 0" }}>
                  {fmtTemp(r.temp_f, r.temp_c, units)}
                </div>
                <div style={{ fontSize: 10.5, color: "var(--text-soft)" }}>
                  {r.wind_dir_card}{" "}
                  {fmtSpeed(r.wind_kt, units)}{" "}
                  · <span style={{ color: r.precip_prob != null && r.precip_prob >= 40 ? "var(--info)" : "var(--text-dim)" }}>POP {r.precip_prob == null ? "—" : r.precip_prob + "%"}</span>
                </div>
              </div>
            ))}
          </div>
        )}

        {page === "swx" && !swx && (
          <div className="panel" style={{ padding: 24, textAlign: "center", color: "var(--text-dim)", height: "100%", justifyContent: "center" }}>
            Waiting for NOAA SWPC propagation telemetry…
          </div>
        )}

        {page === "swx" && swx && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10, height: "100%" }}>
            <div
              className="panel"
              style={{
                padding: "8px 12px",
                display: "grid",
                gridTemplateColumns: "repeat(6, 1fr)",
                gap: 8,
                flexShrink: 0,
                textAlign: "center",
              }}
            >
              {[
                { lbl: "SFI 10.7", val: String(swx.sfi ?? "—"), col: "var(--accent)" },
                { lbl: "SUNSPOTS", val: String(swx.sunspots ?? "—"), col: "var(--text-value)" },
                { lbl: "Kp INDEX", val: String(swx.kp ?? "—"), col: swx.kp == null ? "var(--text-dim)" : swx.kp >= 5 ? "var(--err)" : swx.kp >= 4 ? "var(--warn)" : "var(--ok)" },
                { lbl: "X-RAY", val: swx.xray_class, col: "var(--warn)" },
                { lbl: "foF2", val: `${swx.propagation.fof2_mhz ?? "—"} MHz`, col: "var(--text-value)" },
                { lbl: "MUF(3000)", val: `${swx.propagation.muf_mhz ?? "—"} MHz`, col: "var(--ok)" },
              ].map((m) => (
                <div key={m.lbl}>
                  <div style={{ fontSize: 9, color: "var(--text-dim)", fontWeight: 700, letterSpacing: "0.06em" }}>{m.lbl}</div>
                  <div style={{ fontSize: 15, fontWeight: 800, color: m.col, marginTop: 1 }}>{m.val}</div>
                </div>
              ))}
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(5, 1fr)", gap: 8, alignContent: "start" }}>
              {swx.propagation.bands.map((b) => (
                <div key={b.band} className="panel" style={{ padding: "11px 8px", textAlign: "center" }}>
                  <div style={{ fontSize: 16, fontWeight: 800, color: "var(--text-value)" }}>{b.band}</div>
                  <div
                    style={{
                      fontSize: 14,
                      fontWeight: 800,
                      margin: "6px 0",
                      color: b.tone === "ok" ? "var(--ok)" : b.tone === "warn" ? "var(--warn)" : "var(--err)",
                    }}
                  >
                    {b.now}
                  </div>
                  <div style={{ fontSize: 9.5, color: "var(--text-soft)" }}>
                    D:{b.day} · N:{b.night}
                  </div>
                </div>
              ))}
            </div>
            {/* Bottom Space-Weather Telemetry & NOAA Scales Bar */}
            <div
              className="panel"
              style={{
                marginTop: "auto",
                padding: "9px 12px",
                display: "grid",
                gridTemplateColumns: "1.4fr 1fr",
                gap: 12,
                alignItems: "center",
                flexShrink: 0,
              }}
            >
              <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 8 }}>
                {[
                  { lbl: "A-INDEX", val: String(swx.a_index), col: "var(--text-value)" },
                  { lbl: "SOLAR WIND", val: swx.solar_wind_kms != null ? `${Math.round(swx.solar_wind_kms)} km/s` : "—", col: "var(--accent)" },
                  { lbl: "IMF Bz / Bt", val: `${swx.imf_bz_nt ?? "—"} / ${swx.imf_bt_nt ?? "—"} nT`, col: (swx.imf_bz_nt ?? 0) <= -5 ? "var(--warn)" : "var(--text-value)" },
                  { lbl: "SOLAR ELEV", val: `${swx.propagation.solar_elevation_deg.toFixed(1)}°`, col: swx.propagation.is_grayline ? "var(--warn)" : swx.propagation.is_day ? "var(--ok)" : "var(--accent)" },
                ].map((m) => (
                  <div key={m.lbl}>
                    <div style={{ fontSize: 8.5, color: "var(--text-dim)", fontWeight: 700, letterSpacing: "0.06em" }}>{m.lbl}</div>
                    <div style={{ fontSize: 11.5, fontWeight: 700, color: m.col, marginTop: 2, whiteSpace: "nowrap" }}>{m.val}</div>
                  </div>
                ))}
              </div>
              <div style={{ display: "flex", justifyContent: "flex-end", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <span className={`pill ${swx.scales.R === "R0" ? "ok" : "warn"}`} style={{ fontSize: 9.5 }}>
                  {swx.scales.R} · {swx.scales.R_text}
                </span>
                <span className={`pill ${swx.scales.S === "S0" ? "ok" : "warn"}`} style={{ fontSize: 9.5 }}>
                  {swx.scales.S} · {swx.scales.S_text}
                </span>
                <span className={`pill ${swx.scales.G === "G0" ? "ok" : "err"}`} style={{ fontSize: 9.5 }}>
                  {swx.scales.G} · {swx.scales.G_text}
                </span>
                <span className={`pill ${swx.propagation.is_grayline ? "warn" : swx.propagation.is_day ? "info" : "ok"}`} style={{ fontSize: 9.5 }}>
                  {swx.propagation.is_grayline ? "GRAYLINE" : swx.propagation.is_day ? "DAYLIGHT" : "NIGHT"}
                </span>
              </div>
            </div>
          </div>
        )}

        {page === "alrt" && (
          <div>
            {alerts.length ? (
              alerts.map((a) => (
                <div key={a.id} className="panel" style={{ padding: 10, marginBottom: 8, borderColor: "var(--err)" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                    <span style={{ color: "var(--err)", fontWeight: 800, fontSize: 13.5 }}>{a.event}</span>
                    <span className="pill err" style={{ fontSize: 9 }}>{a.severity}</span>
                  </div>
                  <div style={{ color: "var(--text-value)", marginTop: 4, fontSize: 11.5 }}>{a.headline}</div>
                </div>
              ))
            ) : (
              <div className="panel" style={{ padding: 28, textAlign: "center", color: alertInfo.clear ? "var(--ok)" : "var(--warn)", fontSize: 15, fontWeight: 700 }}>
                {alertInfo.text}
              </div>
            )}
          </div>
        )}

        {page === "wire" && (
          <div style={{ display: "flex", flexDirection: "column", height: "100%", gap: 7, minHeight: 0 }}>
            {/* Dual Codec Metrics Bar: wx_bundle_v1 JSON + wx_grid_v2 Binary */}
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 7, flexShrink: 0 }}>
              <div
                style={{
                  background: "var(--panel)",
                  border: "1px solid var(--border)",
                  borderLeft: "3px solid var(--accent)",
                  borderRadius: 3,
                  padding: "5px 8px",
                  fontSize: 10,
                }}
              >
                <div style={{ fontWeight: 800, color: "var(--accent)", letterSpacing: "0.06em" }}>
                  wx_bundle_v1 · JSON CODEC
                </div>
                <div style={{ color: "var(--text-soft)", marginTop: 2, display: "flex", flexWrap: "wrap", gap: "0 8px" }}>
                  <span>
                    Pretty <strong style={{ color: "var(--text-value)" }}>{bundle?.metrics.pretty_bytes ?? "—"}B</strong>
                  </span>
                  <span>
                    Compact <strong style={{ color: "var(--text-value)" }}>{bundle?.metrics.compact_json_bytes ?? "—"}B</strong>
                  </span>
                  <span>
                    Zlib <strong style={{ color: "var(--info)" }}>{bundle?.metrics.zlib_bytes ?? "—"}B</strong>
                  </span>
                  <span>
                    L4 <strong style={{ color: "var(--ok)" }}>{bundle?.metrics.fireball_l4_est_bytes ?? "—"}B ({bundle?.metrics.effective_ratio ?? "—"}x)</strong>
                  </span>
                </div>
              </div>

              <div
                style={{
                  background: "var(--panel)",
                  border: `1px solid ${v2Binary ? "var(--ok)" : "var(--border)"}`,
                  borderLeft: `3px solid ${v2Binary ? "var(--ok)" : "var(--text-mute)"}`,
                  borderRadius: 3,
                  padding: "5px 8px",
                  fontSize: 10,
                }}
              >
                <div style={{ fontWeight: 800, color: v2Binary ? "var(--ok)" : "var(--text-dim)", letterSpacing: "0.06em", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <span>{v2Summary?.codec ?? "wx_grid_v2"} · BINARY CODEC</span>
                  {v2Summary?.crc32 && (
                    <span style={{ color: "var(--text-dim)", fontSize: 9, fontWeight: 700 }}>
                      CRC {v2Summary.crc32}
                    </span>
                  )}
                </div>
                {v2Summary ? (
                  <div style={{ color: "var(--text-soft)", marginTop: 2, display: "flex", flexWrap: "wrap", gap: "1px 8px" }}>
                    <span>
                      Wire <strong style={{ color: "var(--text-value)" }}>{v2Summary.wireBytes != null ? `${v2Summary.wireBytes}B` : `${v2Summary.extraCount} fields`}</strong>
                      {v2Summary.rawBytes != null ? <span style={{ color: "var(--text-dim)" }}> (raw {v2Summary.rawBytes}B)</span> : null}
                    </span>
                    {v2Summary.compressedBytes != null && (
                      <span>
                        Zlib <strong style={{ color: "var(--info)" }}>{v2Summary.compressedBytes}B</strong>
                      </span>
                    )}
                    {v2Summary.ratio != null && (
                      <span>
                        Ratio <strong style={{ color: "var(--ok)" }}>{v2Summary.ratio}x</strong>
                      </span>
                    )}
                    {v2Summary.tx4k != null && (
                      <span>
                        TX <strong style={{ color: "var(--warn)" }}>{v2Summary.tx4k}s@4k</strong>
                        {v2Summary.tx1200 != null ? <span style={{ color: "var(--text-dim)" }}> / {v2Summary.tx1200}s@1.2k</span> : null}
                      </span>
                    )}
                    {v2Summary.tierHdr != null && (
                      <span style={{ color: "var(--text-dim)", fontSize: 9 }}>
                        Tiers: Hdr {v2Summary.tierHdr}B · F48 {v2Summary.tierF48 ?? 0}B · Grid {v2Summary.tierGrid ?? 0}B
                      </span>
                    )}
                  </div>
                ) : (
                  <div style={{ color: "var(--text-mute)", marginTop: 2 }}>
                    No <code>v2_binary</code> payload attached · Ready for binary codec
                  </div>
                )}
              </div>
            </div>

            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                padding: "4px 8px",
                background: "var(--panel)",
                border: "1px solid var(--border)",
                borderRadius: 3,
                fontSize: 10,
                flexShrink: 0,
              }}
            >
              <span style={{ color: "var(--text-soft)" }}>
                <strong style={{ color: "var(--text-head)" }}>CANONICAL PAYLOAD</strong> ·{" "}
                {bundle?.metrics.hf_tx_time_s_4kbps ?? "—"}s @ 4 kbps · {wireJson.split("\n").length} lines
              </span>
              <div style={{ display: "flex", gap: 6 }}>
                <button
                  className={copiedKey === "wire" ? "bracket-btn ok-active" : "btn-ghost"}
                  style={{ padding: "2.5px 8px", fontSize: 10, display: "inline-flex", alignItems: "center", gap: 4 }}
                  onClick={() => void copyText(wireJson, "wire")}
                >
                  {copiedKey === "wire" ? <Check size={11} /> : <Copy size={11} />}
                  {copiedKey === "wire" ? "COPIED ✓" : "COPY JSON"}
                </button>
                <button
                  className="btn-primary"
                  style={{ padding: "2.5px 9px", fontSize: 10, display: "inline-flex", alignItems: "center", gap: 4 }}
                  onClick={() => downloadTextFile("wx_bundle.json", wireJson, "application/json;charset=utf-8")}
                >
                  <Download size={11} />
                  EXPORT .JSON
                </button>
              </div>
            </div>

            <pre className="code-pre" style={{ flex: 1, minHeight: 0, fontSize: 10, lineHeight: 1.32 }}>
              {wireJson}
            </pre>
          </div>
        )}
      </div>

      {/* Authentic X6100 5-Button On-Screen Softkey Footer (F1-F5) */}
      <div
        style={{
          height: 40,
          display: "grid",
          gridTemplateColumns: "repeat(5, 1fr)",
          gap: 4,
          padding: "4px 6px",
          background: "var(--bar)",
          borderTop: "1px solid var(--border-strong)",
          flexShrink: 0,
        }}
      >
        {softkeys.map((b) => (
          <button
            key={b.id}
            data-softkey={b.key}
            aria-pressed={page === b.id}
            aria-keyshortcuts={b.key + " " + b.key.slice(1)}
            className={`bracket-btn ${page === b.id ? "active" : ""}`}
            style={{
              height: "100%",
              fontSize: 11,
              fontWeight: 800,
              background: page === b.id ? "var(--accent)" : undefined,
              color: page === b.id ? "var(--bg)" : undefined,
              borderColor: page === b.id ? "var(--accent)" : undefined,
            }}
            onClick={() => setPage(b.id)}
          >
            {b.label}
          </button>
        ))}
      </div>

      {/* Optional 1px Hardware LCD Pixel Grid / Scanline Overlay */}
      {showPixelGrid && (
        <div
          aria-hidden="true"
          style={{
            position: "absolute",
            inset: 0,
            pointerEvents: "none",
            zIndex: 30,
            backgroundImage:
              "repeating-linear-gradient(0deg, rgba(0,0,0,0.24) 0px, rgba(0,0,0,0.24) 1px, transparent 1px, transparent 2px), repeating-linear-gradient(90deg, rgba(255,60,60,0.035) 0px, rgba(60,255,90,0.035) 1px, rgba(70,150,255,0.04) 2px, transparent 3px)",
            backgroundSize: "100% 2px, 3px 100%",
            boxShadow: "inset 0 0 18px rgba(0,0,0,0.38)",
          }}
        />
      )}
    </div>
  );

  return (
    <StationDialog label="Xiegu X6100 device preview" help="preview" onClose={onClose} onKeyDown={handlePageKey}>
      <div className="modal-card wide">
        <div className="panel-head">
          <span>
            XIEGU X6100 ON-DEVICE COMPANION PREVIEW (800×480 LVGL TARGET · THEME:{" "}
            {activeTheme.name.toUpperCase()})
          </span>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
            <button
              className={`bracket-btn ${showBezel ? "active" : ""}`}
              style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 10, padding: "1.5px 6px" }}
              onClick={() => setShowBezel((v) => !v)}
              aria-pressed={showBezel}
              title="Toggle Xiegu X6100 anodized hardware bezel"
            >
              <Monitor size={11} />
              LCD BEZEL
            </button>
            <button
              className={`bracket-btn ${showPixelGrid ? "ok-active" : ""}`}
              style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 10, padding: "1.5px 6px" }}
              onClick={() => setShowPixelGrid((v) => !v)}
              aria-pressed={showPixelGrid}
              title="Toggle 1px LCD subpixel/scanline grid overlay"
            >
              <Grid3x3 size={11} />
              PIXEL GRID
            </button>
            <button className="bracket-btn" onClick={onClose} title="Close (Esc)" aria-label="Close">
              <X size={12} />
            </button>
          </div>
        </div>
        <div
          className="panel-body"
          style={{
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            gap: 8,
            overflowX: "auto",
          }}
        >
          {showBezel ? (
            /* Authentic Dark Anodized Xiegu X6100 Transceiver Bezel */
            <div
              style={{
                background: "linear-gradient(180deg, #272b33 0%, #191c22 38%, #14171c 100%)",
                border: "2px solid #353b46",
                borderRadius: 12,
                padding: "10px 8px 11px",
                boxShadow:
                  "0 18px 46px rgba(0,0,0,0.88), inset 0 1px 0 rgba(255,255,255,0.12), inset 0 -2px 6px rgba(0,0,0,0.8)",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: 8,
                flexShrink: 0,
              }}
            >
              {/* Top Bezel Silkscreen + Status LEDs */}
              <div
                style={{
                  width: 800,
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  padding: "0 4px",
                  fontSize: 10,
                  letterSpacing: "0.14em",
                  color: "#8f98a6",
                  fontWeight: 700,
                  userSelect: "none",
                }}
              >
                <div style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
                  <span style={{ color: "#e6ecf5", fontWeight: 900, letterSpacing: "0.18em" }}>
                    XIEGU
                  </span>
                  <span
                    style={{
                      background: "#0d0f13",
                      border: "1px solid #3d4452",
                      borderRadius: 2,
                      padding: "0 5px",
                      fontSize: 9.5,
                      color: "var(--warn)",
                      letterSpacing: "0.1em",
                    }}
                  >
                    X6100
                  </span>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 8.5, letterSpacing: "0.08em" }}>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
                      <span style={{ width: 6, height: 6, borderRadius: "50%", background: "#3fb950", boxShadow: "0 0 6px #3fb950" }} />
                      PWR
                    </span>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
                      <span style={{ width: 6, height: 6, borderRadius: "50%", background: "#58a6ff", boxShadow: "0 0 5px #58a6ff" }} />
                      RX
                    </span>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
                      <span style={{ width: 6, height: 6, borderRadius: "50%", background: "#3a2020" }} />
                      TX
                    </span>
                  </span>
                </div>
                <span style={{ fontSize: 9, color: "#6e7785", letterSpacing: "0.15em" }}>
                  HF / 50MHz ALL-MODE SDR TRANSCEIVER · 800×480
                </span>
              </div>

              {/* Middle Row: Left Speaker Grille + Exact 800×480 LCD + Right Speaker Grille */}
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <div style={{ width: 32, display: "flex", alignItems: "center", justifyContent: "center" }}>
                  <SpeakerGrille />
                </div>
                <div
                  style={{
                    padding: 4,
                    background: "#0b0d11",
                    borderRadius: 5,
                    border: "1px solid #303642",
                    boxShadow: "inset 0 2px 6px rgba(0,0,0,0.95)",
                  }}
                >
                  {lcdScreen}
                </div>
                <div style={{ width: 32, display: "flex", alignItems: "center", justifyContent: "center" }}>
                  <SpeakerGrille />
                </div>
              </div>

              {/* Bottom Bezel: Physical F1–F5 Tactile Softkey Buttons aligned to 800px LCD columns */}
              <div
                style={{
                  width: 800,
                  display: "grid",
                  gridTemplateColumns: "repeat(5, 1fr)",
                  gap: 14,
                  padding: "2px 6px 0",
                }}
              >
                {softkeys.map((b) => {
                  const isActive = page === b.id;
                  return (
                    <button
                      key={b.id}
                      type="button"
                      aria-label={b.label}
                      aria-pressed={isActive}
                      onClick={() => setPage(b.id)}
                      style={{
                        height: 28,
                        borderRadius: 4,
                        background: isActive
                          ? "linear-gradient(180deg, #323946 0%, #212630 100%)"
                          : "linear-gradient(180deg, #272c36 0%, #171a20 100%)",
                        border: `1px solid ${isActive ? "var(--accent)" : "#0b0d11"}`,
                        boxShadow: isActive
                          ? "inset 0 2px 3px rgba(0,0,0,0.75), 0 0 0 1px rgba(255,255,255,0.06)"
                          : "0 2px 0 #0a0c0f, 0 3px 5px rgba(0,0,0,0.65), inset 0 1px 0 rgba(255,255,255,0.12)",
                        color: isActive ? "#eef4fa" : "#9aa4b2",
                        fontFamily: "var(--font-mono)",
                        fontSize: 10.5,
                        fontWeight: 800,
                        letterSpacing: "0.1em",
                        cursor: "pointer",
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                        gap: 6,
                        transform: isActive ? "translateY(1px)" : "none",
                      }}
                    >
                      <span
                        style={{
                          width: 5,
                          height: 5,
                          borderRadius: "50%",
                          background: isActive ? "var(--accent)" : "#3b4250",
                          boxShadow: isActive ? "0 0 6px var(--accent)" : "none",
                        }}
                      />
                      {b.key}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : (
            lcdScreen
          )}

          <div style={{ fontSize: 10.5, color: "var(--text-dim)", textAlign: "center" }}>
            Exact 800×480 live render from <code>wx_bundle_v1</code> using{" "}
            <code>{activeTheme.id}</code> tokens · Keys <code>F1</code>–<code>F5</code> /{" "}
            <code>1</code>–<code>5</code> switch pages · <code>Esc</code> closes.
          </div>
        </div>
      </div>
    </StationDialog>
  );
};

/* 5. Payload / Bulletin Inspector Modal */
export const PayloadModal: React.FC<{
  title: string;
  content: string;
  onClose: () => void;
}> = ({ title, content, onClose }) => {
  const [searchTerm, setSearchTerm] = useState("");
  const [filterOnly, setFilterOnly] = useState(true);
  const { copiedKey, copyText } = useCopyFeedback();

  const lines = useMemo(() => content.split("\n"), [content]);
  const byteCount = useMemo(() => utf8ByteLength(content), [content]);
  const needle = searchTerm.trim().toLowerCase();

  const matchedLines = useMemo(() => {
    if (!needle) {
      return lines.map((text, idx) => ({ lineNo: idx + 1, text, isMatch: false }));
    }
    const list: { lineNo: number; text: string; isMatch: boolean }[] = [];
    for (let i = 0; i < lines.length; i++) {
      const isMatch = lines[i].toLowerCase().includes(needle);
      if (!filterOnly || isMatch) {
        list.push({ lineNo: i + 1, text: lines[i], isMatch });
      }
    }
    return list;
  }, [lines, needle, filterOnly]);

  const matchCount = useMemo(() => {
    if (!needle) return 0;
    let n = 0;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].toLowerCase().includes(needle)) n++;
    }
    return n;
  }, [lines, needle]);

  const handleDownload = () => {
    const looksJson =
      /json/i.test(title) ||
      ((content.trim().startsWith("{") && content.trim().endsWith("}")) ||
        (content.trim().startsWith("[") && content.trim().endsWith("]")));
    const ext = looksJson ? "json" : "txt";
    const mime = looksJson ? "application/json;charset=utf-8" : "text/plain;charset=utf-8";
    downloadTextFile(`${sanitizeFilename(title)}.${ext}`, content, mime);
  };

  return (
    <StationDialog label={`Payload inspector · ${title}`} help="binary" onClose={onClose}>
      <div className="modal-card wide">
        <div className="panel-head">
          <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {title}
          </span>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
            <span className="pill info" style={{ fontSize: 9.5 }}>
              {formatBytes(byteCount)} · {lines.length.toLocaleString()} {lines.length === 1 ? "LINE" : "LINES"}
            </span>
            <button className="bracket-btn" onClick={onClose} title="Close (Esc)" aria-label="Close">
              <X size={12} />
            </button>
          </div>
        </div>
        <div className="panel-body" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {/* Toolbar: Search/Filter + Mode Toggle + Copy/Download */}
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", flexShrink: 0 }}>
            <div style={{ position: "relative", flex: 1, minWidth: 200, display: "flex", alignItems: "center" }}>
              <Search
                size={12}
                style={{ position: "absolute", left: 8, color: "var(--text-dim)", pointerEvents: "none" }}
              />
              <input
                className="input-field"
                style={{ paddingLeft: 26, paddingRight: searchTerm ? 26 : 8, fontSize: 11.5 }}
                placeholder="Search / filter lines…"
                aria-label="Search or filter payload lines"
                data-initial-focus
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
              />
              {searchTerm && (
                <button
                  type="button"
                  onClick={() => setSearchTerm("")}
                  title="Clear filter"
                  aria-label="Clear filter"
                  style={{
                    position: "absolute",
                    right: 6,
                    background: "transparent",
                    border: "none",
                    color: "var(--text-dim)",
                    cursor: "pointer",
                    display: "inline-flex",
                    padding: 2,
                  }}
                >
                  <X size={12} />
                </button>
              )}
            </div>

            {needle && (
              <span role="status" className={`pill ${matchCount > 0 ? "warn" : "err"}`} style={{ fontSize: 9.5 }}>
                {matchCount} / {lines.length} MATCH{matchCount === 1 ? "" : "ES"}
              </span>
            )}

            <button
              type="button"
              className={`bracket-btn ${filterOnly ? "active" : ""}`}
              style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 10, padding: "4px 7px" }}
              onClick={() => setFilterOnly((v) => !v)}
              aria-pressed={filterOnly}
              title={filterOnly ? "Showing matching lines only" : "Showing all lines with highlights"}
            >
              {filterOnly ? <Filter size={11} /> : <Highlighter size={11} />}
              {filterOnly ? "FILTER" : "HIGHLIGHT"}
            </button>

            <button
              type="button"
              className={copiedKey === "payload" ? "bracket-btn ok-active" : "btn-ghost"}
              style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 10.5, padding: "4px 8px" }}
              onClick={() => void copyText(content, "payload")}
            >
              {copiedKey === "payload" ? <Check size={11} /> : <Copy size={11} />}
              {copiedKey === "payload" ? "COPIED ✓" : "COPY"}
            </button>

            <button
              type="button"
              className="btn-primary"
              style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 10.5, padding: "4px 9px" }}
              onClick={handleDownload}
            >
              <Download size={11} />
              DOWNLOAD
            </button>
          </div>

          <pre
            className="code-pre"
            tabIndex={0}
            aria-label="Payload lines"
            role="region"
            style={{
              maxHeight: "62vh",
              padding: 0,
              fontSize: 11,
              lineHeight: 1.42,
              whiteSpace: "pre",
            }}
          >
            {matchedLines.length === 0 ? (
              <div style={{ padding: 18, color: "var(--text-dim)", textAlign: "center", whiteSpace: "normal" }}>
                No lines match &ldquo;{searchTerm}&rdquo;.
              </div>
            ) : (
              <div style={{ display: "table", width: "100%", borderCollapse: "collapse" }}>
                {matchedLines.map((row) => (
                  <div
                    key={row.lineNo}
                    style={{
                      display: "table-row",
                      background:
                        needle && row.isMatch && !filterOnly
                          ? "color-mix(in srgb, var(--warn-bg) 55%, transparent)"
                          : undefined,
                    }}
                  >
                    <span
                      style={{
                        display: "table-cell",
                        userSelect: "none",
                        textAlign: "right",
                        padding: "0 8px 0 10px",
                        color: "var(--text-mute)",
                        borderRight: "1px solid var(--border)",
                        width: 1,
                        whiteSpace: "nowrap",
                        fontSize: 10,
                      }}
                    >
                      {row.lineNo}
                    </span>
                    <span
                      style={{
                        display: "table-cell",
                        padding: "0 10px",
                        whiteSpace: "pre-wrap",
                        wordBreak: "break-word",
                      }}
                    >
                      {highlightMatches(row.text, needle)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </pre>
        </div>
      </div>
    </StationDialog>
  );
};
