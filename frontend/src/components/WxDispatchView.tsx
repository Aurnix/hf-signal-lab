import { packetLabel } from "../feeds";
import { useWorkspaceState } from "../workspace";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  FileText,
  HardDrive,
  Radio,
  RefreshCw,
  Send,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Upload,
  Waves,
  X,
} from "lucide-react";
import { api, fmtBaro, fmtTemp } from "../api";
import type {
  AppConfig,
  DashboardPayload,
  HfRxPacketRecord,
  SavedLocation,
  UnitSystem,
  WinlinkCatalogItem,
  WinlinkProductPayload,
  WxGridV2Info,
} from "../types";

export interface WxDispatchViewProps {
  config: AppConfig;
  location: SavedLocation;
  dashboard: DashboardPayload | null;
  units: UnitSystem;
  onInspectPayload: (title: string, content: string) => void;
  onLoadHfRxDashboard: (dash: DashboardPayload) => void;
  onLoadHfRxPacket: (packetId: string) => void;
  onOpenOffline: () => void;
}

type CatalogCategory = "ALL" | "HIGH SEAS" | "OFFSHORE" | "TROPICAL" | "SPACE WX";

interface BoxCoords {
  lat_min: number;
  lat_max: number;
  lon_min: number;
  lon_max: number;
}

interface OceanPreset {
  id: string;
  label: string;
  bounds?: BoxCoords;
}

interface SaildocsEstimate {
  saildocs_cmd: string;
  ny: number;
  nx: number;
  grid_points: number;
  v2_grid_dims: [number, number];
  est_grib_bytes: number;
  est_wx_grid_v2_bytes: number;
  est_compression_ratio: number;
  tx_time_s_4kbps: number;
  tx_time_s_2400bps: number;
  tx_time_s_1200bps: number;
  grib_tx_time_s_4kbps: number;
  grib_tx_time_s_2400bps: number;
  grib_tx_time_s_1200bps: number;
}

interface LocalResult {
  inputKey: string;
  fhr: number;
  valid_time: string;
  cycle_label: string;
  v2_binary: WxGridV2Info;
  packet?: HfRxPacketRecord;
  dashboard?: DashboardPayload;
  bounds: BoxCoords;
}

interface PeerSimToast {
  packet: HfRxPacketRecord;
  dashboard: DashboardPayload;
}

const CATALOG_CATEGORIES: CatalogCategory[] = [
  "ALL",
  "HIGH SEAS",
  "OFFSHORE",
  "TROPICAL",
  "SPACE WX",
];

const REMOTE_PEER_PRESETS: { preset: string; callsign: string; label: string }[] = [
  { preset: "boston", callsign: "W1AW-10", label: "W1AW-10 Boston" },
  { preset: "monterey", callsign: "NMC-WX", label: "NMC-WX Monterey" },
  { preset: "seattle", callsign: "K7SEA-10", label: "K7SEA-10 Seattle" },
  { preset: "honolulu", callsign: "KH6WX-10", label: "KH6WX-10 Honolulu" },
  { preset: "anchorage", callsign: "KL7WX-10", label: "KL7WX-10 Alaska" },
];

const OCEAN_PRESETS: OceanPreset[] = [
  { id: "qth", label: "[QTH BOX]" },
  { id: "ca", label: "[CA OFFSHORE]", bounds: { lat_min: 30, lat_max: 42, lon_min: -130, lon_max: -117 } },
  { id: "nw", label: "[NW PACIFIC]", bounds: { lat_min: 40, lat_max: 55, lon_min: -140, lon_max: -122 } },
  { id: "ne", label: "[NEW ENGLAND]", bounds: { lat_min: 38, lat_max: 46, lon_min: -75, lon_max: -63 } },
  { id: "gulf", label: "[GULF]", bounds: { lat_min: 20, lat_max: 31, lon_min: -98, lon_max: -81 } },
  { id: "hawaii", label: "[HAWAII]", bounds: { lat_min: 15, lat_max: 27, lon_min: -165, lon_max: -150 } },
];

const RES_OPTIONS = [0.25, 0.5, 1.0];
const HOUR_OPTIONS = [0, 6, 12, 24, 48, 72];
const FIELD_OPTIONS = ["PRMSL", "WIND", "TMP", "WAVES"];

const MAP_W = 360;
const MAP_H = 150;

// Module-level cache so offline coastlines GeoJSON is fetched only once per session.
let _coastlinePathsCache: string[] | null = null;
let _coastlinePathsPromise: Promise<string[]> | null = null;

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function normLon(lon: number): number {
  if (lon >= -180 && lon <= 180) return lon;
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

function lonToX(lon: number): number {
  return ((clamp(lon, -180, 180) + 180) / 360) * MAP_W;
}

function latToY(lat: number): number {
  return ((85 - clamp(lat, -85, 85)) / 170) * MAP_H;
}

function ringToSvgSubpath(ring: number[][]): string {
  if (ring.length < 3) return "";
  let d = "";
  let prevLon: number | null = null;
  for (let i = 0; i < ring.length; i += 1) {
    const pt = ring[i];
    const lon = pt[0];
    const lat = pt[1];
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
    const x = lonToX(lon);
    const y = latToY(lat);
    if (prevLon === null || Math.abs(lon - prevLon) > 180) {
      d += `M${x.toFixed(1)},${y.toFixed(1)}`;
    } else {
      d += `L${x.toFixed(1)},${y.toFixed(1)}`;
    }
    prevLon = lon;
  }
  return d ? `${d}Z` : "";
}

function geojsonToSvgPaths(fc: Record<string, unknown>): string[] {
  const features = Array.isArray(fc.features) ? fc.features : [];
  const paths: string[] = [];
  for (const raw of features) {
    if (!raw || typeof raw !== "object") continue;
    const geom = (raw as { geometry?: { type?: string; coordinates?: unknown } }).geometry;
    if (!geom || !geom.coordinates) continue;
    if (geom.type === "Polygon" && Array.isArray(geom.coordinates)) {
      const rings = geom.coordinates as number[][][];
      const joined = rings.map(ringToSvgSubpath).filter(Boolean).join(" ");
      if (joined) paths.push(joined);
    } else if (geom.type === "MultiPolygon" && Array.isArray(geom.coordinates)) {
      const polys = geom.coordinates as number[][][][];
      for (const rings of polys) {
        const joined = rings.map(ringToSvgSubpath).filter(Boolean).join(" ");
        if (joined) paths.push(joined);
      }
    }
  }
  return paths;
}

function loadCoastlinePathsOnce(): Promise<string[]> {
  if (_coastlinePathsCache) return Promise.resolve(_coastlinePathsCache);
  if (!_coastlinePathsPromise) {
    _coastlinePathsPromise = api
      .offlineCoastlines()
      .then((fc) => {
        const paths = geojsonToSvgPaths(fc);
        _coastlinePathsCache = paths;
        return paths;
      })
      .catch(() => {
        _coastlinePathsPromise = null;
        return [];
      });
  }
  return _coastlinePathsPromise;
}

function makeQthBox(loc: SavedLocation): BoxCoords {
  const la0 = Math.round(clamp(loc.lat - 8, -85, 84) * 2) / 2;
  const la1 = Math.round(clamp(loc.lat + 8, -84, 85) * 2) / 2;
  const lo0 = Math.round(clamp(normLon(loc.lon - 12), -180, 179) * 2) / 2;
  const lo1 = Math.round(clamp(normLon(loc.lon + 12), -179, 180) * 2) / 2;
  if (la1 - la0 < 1) {
    return { lat_min: clamp(la0, -85, 80), lat_max: clamp(la0 + 5, -80, 85), lon_min: lo0, lon_max: lo1 };
  }
  return { lat_min: la0, lat_max: la1, lon_min: lo0, lon_max: lo1 };
}

function fmtDegNum(val: number): string {
  if (Math.abs(val - Math.round(val)) < 1e-6) return String(Math.round(val));
  return val.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
}

function fmtLatTag(lat: number): string {
  return `${fmtDegNum(Math.abs(lat))}${lat >= 0 ? "N" : "S"}`;
}

function fmtLonTag(lon: number): string {
  const w = normLon(lon);
  return `${fmtDegNum(Math.abs(w))}${w >= 0 ? "E" : "W"}`;
}

function fmtLatShort(lat: number): string {
  return `${Math.abs(lat).toFixed(lat % 1 === 0 ? 0 : 1)}°${lat >= 0 ? "N" : "S"}`;
}

function fmtLonShort(lon: number): string {
  const w = normLon(lon);
  return `${Math.abs(w).toFixed(w % 1 === 0 ? 0 : 1)}°${w >= 0 ? "E" : "W"}`;
}

function buildLocalSaildocsCmd(
  box: BoxCoords,
  resDeg: number,
  hours: number[],
  fields: string[]
): string {
  const la0 = Math.min(box.lat_min, box.lat_max);
  const la1 = Math.max(box.lat_min, box.lat_max);
  const lo0 = normLon(box.lon_min);
  const lo1 = normLon(box.lon_max);
  const resStr = fmtDegNum(resDeg);
  const hSorted = [...new Set(hours)].sort((a, b) => a - b);
  return `send gfs:${fmtLatTag(la0)},${fmtLatTag(la1)},${fmtLonTag(lo0)},${fmtLonTag(lo1)}|${resStr},${resStr}|${hSorted.join(",")}|${fields.join(",")}`;
}

function numField(obj: Record<string, unknown>, key: string, fallback = 0): number {
  const v = obj[key];
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function parseSaildocsEstimate(raw: Record<string, unknown>): SaildocsEstimate {
  const dimsRaw = Array.isArray(raw.v2_grid_dims) ? raw.v2_grid_dims : [0, 0];
  const vny = typeof dimsRaw[0] === "number" ? dimsRaw[0] : 0;
  const vnx = typeof dimsRaw[1] === "number" ? dimsRaw[1] : 0;
  const airtime =
    raw.airtime && typeof raw.airtime === "object"
      ? (raw.airtime as Record<string, { grib_s?: number; v2_s?: number }>)
      : {};
  return {
    saildocs_cmd: typeof raw.saildocs_cmd === "string" ? raw.saildocs_cmd : "",
    ny: numField(raw, "ny"),
    nx: numField(raw, "nx"),
    grid_points: numField(raw, "grid_points"),
    v2_grid_dims: [vny, vnx],
    est_grib_bytes: numField(raw, "est_grib_bytes"),
    est_wx_grid_v2_bytes: numField(raw, "est_wx_grid_v2_bytes"),
    est_compression_ratio: numField(raw, "est_compression_ratio", 1),
    tx_time_s_4kbps: numField(raw, "tx_time_s_4kbps", airtime.fireball_mcs6_4070bps?.v2_s ?? 0),
    tx_time_s_2400bps: numField(raw, "tx_time_s_2400bps", airtime.vara_hf_2400bps?.v2_s ?? 0),
    tx_time_s_1200bps: numField(raw, "tx_time_s_1200bps", airtime.robust_mcs2_1200bps?.v2_s ?? 0),
    grib_tx_time_s_4kbps: numField(raw, "grib_tx_time_s_4kbps", airtime.fireball_mcs6_4070bps?.grib_s ?? 0),
    grib_tx_time_s_2400bps: numField(raw, "grib_tx_time_s_2400bps", airtime.vara_hf_2400bps?.grib_s ?? 0),
    grib_tx_time_s_1200bps: numField(raw, "grib_tx_time_s_1200bps", airtime.robust_mcs2_1200bps?.grib_s ?? 0),
  };
}

function fmtBytes(n: number | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—";
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function fmtAirtime(sec: number | undefined): string {
  if (sec == null || !Number.isFinite(sec) || sec <= 0) return "0.0s";
  if (sec < 10) return `${sec.toFixed(1)}s`;
  if (sec < 60) return `${Math.round(sec)}s`;
  if (sec < 3600) {
    const m = Math.floor(sec / 60);
    const s = Math.round(sec % 60);
    return `${m}m ${String(s).padStart(2, "0")}s`;
  }
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return `${h}h ${m}m`;
}

function fmtUtcAge(iso: string | null | undefined, nowMs: number): string {
  if (!iso) return "—";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return "—";
  const sec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 48) return `${hr}h`;
  return `${Math.floor(hr / 24)}d`;
}

function fmtUtcStamp(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return iso;
  return d.toISOString().replace("T", " ").slice(0, 16) + "Z";
}

function extractErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const braceIdx = raw.indexOf("{");
  if (braceIdx !== -1) {
    try {
      const parsed = JSON.parse(raw.slice(braceIdx)) as { detail?: unknown; error?: unknown };
      if (typeof parsed.detail === "string" && parsed.detail.trim()) return parsed.detail.trim();
      if (typeof parsed.error === "string" && parsed.error.trim()) return parsed.error.trim();
    } catch {
      // fall back to raw message
    }
  }
  return raw;
}

async function copyText(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to textarea fallback
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function readWx2FileToBase64(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let printableAscii = true;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i];
    if (b === 9 || b === 10 || b === 13 || (b >= 32 && b <= 126)) continue;
    printableAscii = false;
    break;
  }
  if (printableAscii) {
    const text = new TextDecoder("ascii").decode(bytes).replace(/\s+/g, "");
    if (text.length >= 16 && /^[A-Za-z0-9+/=_-]+$/.test(text)) {
      return text;
    }
  }
  return bytesToBase64(bytes);
}

function categoryTone(category: string): string {
  const cat = category.toUpperCase();
  if (cat === "HIGH SEAS") return "info";
  if (cat === "TROPICAL") return "warn";
  if (cat === "SPACE WX") return "ok";
  return "";
}

function formatPacketWind(pkt: HfRxPacketRecord, units: UnitSystem): string {
  const s = pkt.summary;
  if (!s || s.wind_kt == null) return "—";
  const dir = s.wind_dir_card ? `${s.wind_dir_card} ` : "";
  if (units === "metric") {
    return `${dir}${Math.round(s.wind_kt * 1.852)} km/h`;
  }
  return `${dir}${Math.round(s.wind_kt)} kt`;
}

function boxSpanLon(lonMin: number, lonMax: number): number {
  const lo0 = normLon(lonMin);
  const lo1 = normLon(lonMax);
  if (lo1 >= lo0) return Math.max(0, lo1 - lo0);
  if (lo0 - lo1 > 180) return lo1 + 360 - lo0;
  return lo0 - lo1;
}

function parseBoxInputs(
  latMinStr: string,
  latMaxStr: string,
  lonMinStr: string,
  lonMaxStr: string
): { box: BoxCoords | null; error: string | null } {
  if ([latMinStr, latMaxStr, lonMinStr, lonMaxStr].some(v => !v.trim())) {
    return { box: null, error: "Enter all four coordinates." };
  }
  const la0 = Number(latMinStr);
  const la1 = Number(latMaxStr);
  const lo0 = Number(lonMinStr);
  const lo1 = Number(lonMaxStr);
  if (![la0, la1, lo0, lo1].every((v) => Number.isFinite(v))) {
    return { box: null, error: "Enter valid numeric lat/lon bounds." };
  }
  if (la0 < -85 || la0 > 85 || la1 < -85 || la1 > 85) {
    return { box: null, error: "Latitude must be within -85° to 85°." };
  }
  if (lo0 < -180 || lo0 > 360 || lo1 < -180 || lo1 > 360) {
    return { box: null, error: "Longitude must be within -180° to 360°." };
  }
  const latMin = Math.min(la0, la1);
  const latMax = Math.max(la0, la1);
  if (latMax - latMin < 0.25) {
    return { box: null, error: "Latitude span must be at least 0.25°." };
  }
  const n0 = normLon(lo0);
  const n1 = normLon(lo1);
  let lonMin = n0;
  let lonMax = n1;
  if (n1 < n0 && n0 - n1 <= 180) {
    lonMin = n1;
    lonMax = n0;
  }
  if (boxSpanLon(lonMin, lonMax) < 0.25) {
    return { box: null, error: "Longitude span must be at least 0.25°." };
  }
  return { box: { lat_min: latMin, lat_max: latMax, lon_min: lonMin, lon_max: lonMax }, error: null };
}

function getSvgRectsForBox(box: BoxCoords): { x: number; y: number; w: number; h: number }[] {
  const yTop = latToY(Math.max(box.lat_min, box.lat_max));
  const yBot = latToY(Math.min(box.lat_min, box.lat_max));
  const rawH = Math.max(3, yBot - yTop);
  const y = rawH > yBot - yTop ? clamp(yTop - (rawH - (yBot - yTop)) / 2, 0, MAP_H - rawH) : yTop;

  const lo0 = normLon(box.lon_min);
  const lo1 = normLon(box.lon_max);
  if (lo1 < lo0 && lo0 - lo1 > 180) {
    // Antimeridian crossing: split into two rects at +/-180 deg.
    const x1 = lonToX(lo0);
    const x2 = lonToX(lo1);
    return [
      { x: x1, y, w: Math.max(2.5, MAP_W - x1), h: rawH },
      { x: 0, y, w: Math.max(2.5, x2), h: rawH },
    ];
  }
  const xStart = lonToX(Math.min(lo0, lo1));
  const xEnd = lonToX(Math.max(lo0, lo1));
  const rawW = Math.max(3, xEnd - xStart);
  const x = rawW > xEnd - xStart ? clamp(xStart - (rawW - (xEnd - xStart)) / 2, 0, MAP_W - rawW) : xStart;
  return [{ x, y, w: rawW, h: rawH }];
}

const SCOPED_CSS = `
.wxd-grid {
  display: grid;
  grid-template-columns: 310px minmax(0, 1fr) 300px;
  gap: 6px;
  height: 100%;
  min-height: 0;
  overflow: hidden;
}

.wxd-col {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}

.wxd-panel-grow {
  flex: 1 1 0;
  min-height: 0;
}

.wxd-col:nth-child(2) { overflow-y: auto; }
.wxd-col:nth-child(2) .wxd-panel-grow { min-height: 165px; }
.wxd-panel-fixed {
  flex: 0 0 auto;
}

.wxd-head-group {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  flex-wrap: nowrap;
}

.wxd-head-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.wxd-head-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
  flex-wrap: wrap;
}

.wxd-chip-row {
  display: flex;
  flex-wrap: wrap;
  gap: 3px;
  align-items: center;
}

.wxd-cat-bar {
  padding: 5px 6px;
  border-bottom: 1px solid var(--border);
  background: color-mix(in srgb, var(--bg) 55%, var(--panel) 45%);
  flex-shrink: 0;
}

.wxd-chip {
  font-size: 9.5px;
  padding: 1.5px 5px;
  line-height: 1.3;
  letter-spacing: 0.03em;
}

.wxd-chip.amber.active {
  background: color-mix(in srgb, var(--warn) 18%, var(--panel) 82%);
  border-color: var(--warn);
  color: var(--warn);
}

.wxd-catalog-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.wxd-cat-item {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 5px 7px;
  border-radius: var(--radius-btn);
  border: 1px solid var(--border);
  background: var(--bg);
  cursor: pointer;
  text-align: left;
  width: 100%;
  font-family: var(--font-mono);
  color: var(--text);
  transition: border-color 0.14s ease, background 0.14s ease;
}

.wxd-cat-item:hover {
  border-color: var(--accent);
  background: color-mix(in srgb, var(--panel) 85%, var(--accent) 15%);
}

.wxd-cat-item.active {
  border-color: var(--accent);
  border-left: 3px solid var(--accent);
  background: color-mix(in srgb, var(--accent) 12%, var(--panel) 88%);
}

.wxd-cat-title {
  font-size: 11px;
  font-weight: 700;
  color: var(--text-value);
  line-height: 1.25;
}

.wxd-cat-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  flex-wrap: wrap;
}

.wxd-cat-region {
  font-size: 9.5px;
  color: var(--text-dim);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.wxd-cat-badges {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex-shrink: 0;
}

.wxd-mini-pill {
  font-size: 8.5px;
  padding: 0 4px;
  line-height: 14px;
}

.wxd-peer-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 4px;
}

.wxd-peer-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 6px;
  font-size: 9.5px;
  justify-content: flex-start;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.wxd-peer-btn:last-child:nth-child(odd) {
  grid-column: 1 / -1;
}

.wxd-peer-btn:disabled {
  opacity: 0.6;
  cursor: wait;
}

.wxd-toast-bar {
  margin-top: 5px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 5px;
  padding: 4px 6px;
  border-radius: var(--radius-btn);
  border: 1px solid var(--ok);
  background: color-mix(in srgb, var(--ok) 12%, var(--bg) 88%);
  font-size: 9.5px;
  color: var(--text-value);
}

.wxd-toast-info {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.wxd-composer-split {
  display: grid;
  grid-template-columns: minmax(0, 1.38fr) minmax(220px, 1fr);
  gap: 8px;
  align-items: stretch;
  min-width: 0;
}

.wxd-comp-left {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}

.wxd-comp-right {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}

.wxd-coord-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 4px;
}

.wxd-field {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.wxd-field-lbl {
  font-size: 9px;
  font-weight: 700;
  letter-spacing: 0.05em;
  color: var(--text-dim);
  white-space: nowrap;
}

.wxd-coord-input {
  padding: 3px 5px;
  font-size: 11px;
  height: 24px;
  min-width: 0;
}

.wxd-opts-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  flex-wrap: wrap;
}

.wxd-opt-group {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.wxd-cmd-bar {
  display: flex;
  align-items: center;
  gap: 4px;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-btn);
  padding: 3px 5px;
  min-width: 0;
}

.wxd-cmd-text {
  flex: 1;
  min-width: 0;
  font-family: var(--font-mono);
  font-size: 10px;
  color: var(--accent);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  user-select: all;
}

.wxd-tx-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.wxd-tx-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 10px;
  font-size: 10.5px;
  letter-spacing: 0.04em;
  border-color: var(--accent);
  background: color-mix(in srgb, var(--accent) 18%, var(--panel) 82%);
  color: var(--text-value);
}

.wxd-tx-btn:disabled {
  opacity: 0.65;
  cursor: wait;
}

.wxd-verified-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  flex-wrap: wrap;
  padding: 4px 7px;
  border-radius: var(--radius-btn);
  border: 1px solid var(--ok);
  background: color-mix(in srgb, var(--ok) 12%, var(--bg) 88%);
  font-size: 10px;
  color: var(--text-value);
}

.wxd-map-frame {
  position: relative;
  border: 1px solid var(--border);
  border-radius: var(--radius-btn);
  background: color-mix(in srgb, var(--bg) 92%, #07131f 8%);
  overflow: hidden;
  flex-shrink: 0;
}

.wxd-map-svg {
  display: block;
  width: 100%;
  height: auto;
  aspect-ratio: 360 / 150;
}

@keyframes wxd-qth-pulse {
  0% {
    r: 3.2;
    opacity: 0.95;
  }
  70% {
    r: 9.5;
    opacity: 0;
  }
  100% {
    r: 9.5;
    opacity: 0;
  }
}

.wxd-qth-ring {
  animation: wxd-qth-pulse 2.2s ease-out infinite;
}

@media (prefers-reduced-motion: reduce) {
  .wxd-qth-ring {
    animation: none;
    opacity: 0.35;
  }
}

.wxd-est-box {
  border: 1px solid var(--border);
  border-radius: var(--radius-btn);
  background: var(--bg);
  padding: 4px 6px;
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.wxd-est-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 5px;
  flex-wrap: wrap;
  font-size: 9.5px;
  color: var(--text-soft);
  border-bottom: 1px dashed var(--border);
  padding-bottom: 2px;
}

.wxd-est-bytes {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 5px;
  font-size: 10px;
  color: var(--text-value);
}

.wxd-modem-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 3px;
}

.wxd-modem-cell {
  border: 1px solid var(--border);
  border-radius: 3px;
  background: var(--panel);
  padding: 2px 4px;
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.wxd-modem-lbl {
  font-size: 8.5px;
  color: var(--text-dim);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.wxd-modem-val {
  font-size: 10px;
  font-weight: 700;
  color: var(--ok);
  white-space: nowrap;
}

.wxd-modem-grib {
  font-size: 8.5px;
  color: var(--text-dim);
  white-space: nowrap;
}

.wxd-reader-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  flex-wrap: wrap;
  padding: 3px 8px;
  border-bottom: 1px solid var(--border);
  background: color-mix(in srgb, var(--bg) 60%, var(--panel) 40%);
  font-size: 9.5px;
  color: var(--text-soft);
  flex-shrink: 0;
}

.wxd-reader-pre {
  margin: 0;
  padding: 8px 10px;
  font-family: var(--font-mono);
  font-size: 11px;
  line-height: 1.48;
  color: var(--text);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  background: var(--bg);
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
}

.wxd-inbox-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.wxd-pkt-card {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 6px 7px;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-btn);
  transition: border-color 0.14s ease;
}

.wxd-pkt-card:hover {
  border-color: var(--accent);
}

.wxd-pkt-card.active {
  border-color: var(--warn);
  border-left: 3px solid var(--warn);
  background: color-mix(in srgb, var(--warn) 8%, var(--bg) 92%);
}

.wxd-pkt-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  flex-wrap: wrap;
}

.wxd-pkt-call {
  font-size: 11px;
  font-weight: 700;
  color: var(--text-value);
}

.wxd-pkt-station {
  font-size: 9.5px;
  color: var(--text-soft);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.wxd-pkt-wx {
  font-size: 10px;
  color: var(--text);
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}

.wxd-pkt-wire {
  font-size: 9px;
  color: var(--text-dim);
}

.wxd-pkt-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-top: 1px;
}

.wxd-pkt-load {
  flex: 1;
  min-width: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 3px 5px;
  font-size: 9.2px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.wxd-pkt-del {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 3px 5px;
  font-size: 9.2px;
  flex-shrink: 0;
}

.wxd-pkt-del:hover:not(:disabled) {
  border-color: var(--err);
  color: var(--err);
}

.wxd-import-form {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.wxd-import-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 5px;
  align-items: end;
}

.wxd-b64-input {
  min-height: 46px;
  max-height: 92px;
  resize: vertical;
  font-size: 10px;
  line-height: 1.3;
  word-break: break-all;
  padding: 4px 6px;
}

.wxd-inline-err {
  display: flex;
  align-items: flex-start;
  gap: 5px;
  padding: 4px 6px;
  border-radius: var(--radius-btn);
  border: 1px solid var(--err);
  background: color-mix(in srgb, var(--err) 14%, var(--bg) 86%);
  color: #ffd5d2;
  font-size: 9.5px;
  line-height: 1.3;
}

.wxd-inline-ok {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 3px 6px;
  border-radius: var(--radius-btn);
  border: 1px solid var(--ok);
  background: color-mix(in srgb, var(--ok) 12%, var(--bg) 88%);
  color: var(--ok);
  font-size: 9.5px;
}

.wxd-empty {
  padding: 12px 8px;
  text-align: center;
  font-size: 10.5px;
  color: var(--text-dim);
  border: 1px dashed var(--border);
  border-radius: var(--radius-btn);
  background: var(--bg);
}

@media (max-width: 1360px) {
  .wxd-grid {
    grid-template-columns: 254px minmax(0, 1fr) 258px;
    gap: 5px;
  }

  .wxd-col {
    gap: 5px;
  }

  .wxd-composer-split {
    grid-template-columns: minmax(0, 1.3fr) minmax(195px, 1fr);
    gap: 6px;
  }

  .wxd-cat-item {
    padding: 4px 5px;
  }

  .wxd-cat-title {
    font-size: 10px;
  }

  .wxd-peer-btn {
    font-size: 8.8px;
    padding: 3px 4px;
  }

  .wxd-coord-input {
    font-size: 10px;
    padding: 2px 4px;
    height: 22px;
  }

  .wxd-chip {
    font-size: 8.8px;
    padding: 1px 4px;
  }

  .wxd-pkt-load {
    font-size: 8.5px;
  }
}
`;

export function WxDispatchView({
  config,
  location,
  dashboard,
  units,
  onInspectPayload,
  onLoadHfRxDashboard,
  onLoadHfRxPacket,
  onOpenOffline,
}: WxDispatchViewProps) {
  // --- Left: NOAA Catalog + Peer Sim ---
  const [catalog, setCatalog] = useState<WinlinkCatalogItem[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogErr, setCatalogErr] = useState<string | null>(null);
  const [category, setCategory] = useWorkspaceState<CatalogCategory>("WxDispatchView.category", "ALL");

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [product, setProduct] = useState<WinlinkProductPayload | null>(null);
  const [productLoading, setProductLoading] = useState(false);
  const [productErr, setProductErr] = useState<string | null>(null);
  const [readerCopied, setReaderCopied] = useState(false);
  const productReqSeq = useRef(0);

  const [simBusyPreset, setSimBusyPreset] = useState<string | null>(null);
  const [simErr, setSimErr] = useState<string | null>(null);
  const [simToast, setSimToast] = useState<PeerSimToast | null>(null);

  // --- Center: Saildocs / Winlink GRIB Composer ---
  const initialBox = useMemo(() => makeQthBox(location), []); // eslint-disable-line react-hooks/exhaustive-deps
  const [latMinStr, setLatMinStr] = useWorkspaceState("WxDispatchView.latMinStr", String(initialBox.lat_min));
  const [latMaxStr, setLatMaxStr] = useWorkspaceState("WxDispatchView.latMaxStr", String(initialBox.lat_max));
  const [lonMinStr, setLonMinStr] = useWorkspaceState("WxDispatchView.lonMinStr", String(initialBox.lon_min));
  const [lonMaxStr, setLonMaxStr] = useWorkspaceState("WxDispatchView.lonMaxStr", String(initialBox.lon_max));
  const [resDeg, setResDeg] = useWorkspaceState<number>("WxDispatchView.resDeg", 0.5);
  const [hours, setHours] = useWorkspaceState<number[]>("WxDispatchView.hours", [0, 12, 24, 48]);
  const [fields, setFields] = useWorkspaceState<string[]>("WxDispatchView.fields", ["PRMSL", "WIND", "TMP"]);

  const [quote, setQuote] = useState<{ key: string; value: SaildocsEstimate } | null>(null);
  const [localHour, setLocalHour] = useWorkspaceState("dispatch.localHour", 0);
  const [estLoading, setEstLoading] = useState(false);
  const [copied, setCopied] = useState("");

  const [gribBusy, setGribBusy] = useState(false);
  const [gribErr, setGribErr] = useState<string | null>(null);
  const [saved, setSaved] = useState<LocalResult | null>(null);

  const [coastPaths, setCoastPaths] = useState<string[]>(() => _coastlinePathsCache ?? []);

  // --- Right: HF-RX Inbox + Import .wx2 ---
  const [packets, setPackets] = useState<HfRxPacketRecord[]>(
    dashboard?.hf_rx_packets ?? []
  );
  const [inboxLoading, setInboxLoading] = useState(false);
  const [inboxErr, setInboxErr] = useState<string | null>(null);
  const [busyDeleteId, setBusyDeleteId] = useState<string | null>(null);

  const [importCall, setImportCall] = useState("");
  const [importB64, setImportB64] = useState("");
  const [importFileName, setImportFileName] = useState<string | null>(null);
  const [importBusy, setImportBusy] = useState(false);
  const [importErr, setImportErr] = useState<string | null>(null);
  const [importOk, setImportOk] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const t = window.setInterval(() => setNowMs(Date.now()), 30000);
    return () => window.clearInterval(t);
  }, []);

  // --- Load offline coastlines once ---
  useEffect(() => {
    let cancelled = false;
    if (coastPaths.length > 0) return;
    loadCoastlinePathsOnce().then((paths) => {
      if (!cancelled && paths.length > 0) setCoastPaths(paths);
    });
    return () => {
      cancelled = true;
    };
  }, [coastPaths.length]);

  const refreshInbox = useCallback(async () => {
    setInboxLoading(true);
    setInboxErr(null);
    try {
      const res = await api.listHfRxPackets();
      setPackets(res.packets || []);
    } catch (e) {
      setInboxErr(extractErrorMessage(e));
    } finally {
      setInboxLoading(false);
    }
  }, []);

  const loadProduct = useCallback(async (productId: string, forceRefresh = false) => {
    const seq = ++productReqSeq.current;
    setSelectedId(productId);
    setProductLoading(true);
    setProductErr(null);
    setReaderCopied(false);
    try {
      const res = await api.winlinkProduct(productId, forceRefresh);
      if (seq !== productReqSeq.current) return;
      setProduct(res);
      if (res.ok) {
        // Reflect updated cache badge immediately
        setCatalog((prev) =>
          prev.map((it) =>
            it.id === productId
              ? { ...it, cached: true, cached_at: res.fetched_at || it.cached_at }
              : it
          )
        );
      }
    } catch (e) {
      if (seq !== productReqSeq.current) return;
      setProductErr(extractErrorMessage(e));
    } finally {
      if (seq === productReqSeq.current) setProductLoading(false);
    }
  }, []);

  const loadCatalog = useCallback(
    async (autoSelectFirst = false) => {
      setCatalogLoading(true);
      setCatalogErr(null);
      try {
        const res = await api.winlinkCatalog();
        const items = res.products || [];
        setCatalog(items);
        if (autoSelectFirst && items.length > 0) {
          void loadProduct(items[0].id, false);
        }
      } catch (e) {
        setCatalogErr(extractErrorMessage(e));
      } finally {
        setCatalogLoading(false);
      }
    },
    [loadProduct]
  );

  // Initial mount loads
  useEffect(() => {
    void loadCatalog(true);
    void refreshInbox();
  }, [loadCatalog, refreshInbox]);

  // --- Parsed bounding box & debounced Saildocs estimate ---
  const parsedBox = useMemo(
    () => parseBoxInputs(latMinStr, latMaxStr, lonMinStr, lonMaxStr),
    [latMinStr, latMaxStr, lonMinStr, lonMaxStr]
  );

  const localCmd = useMemo(() => {
    if (!parsedBox.box) return "";
    return buildLocalSaildocsCmd(parsedBox.box, resDeg, hours, fields);
  }, [parsedBox.box, resDeg, hours, fields]);

  useEffect(() => {
    setQuote(null);
    setCopied("");
    if (!parsedBox.box) {
      setEstLoading(false);
      return;
    }
    const box = parsedBox.box;
    let cancelled = false;
    setEstLoading(true);
    const timer = window.setTimeout(() => {
      api
        .saildocsEstimate({
          lat_min: box.lat_min,
          lat_max: box.lat_max,
          lon_min: box.lon_min,
          lon_max: box.lon_max,
          res_deg: resDeg,
          hours,
          fields,
        })
        .then((raw) => {
          if (!cancelled) setQuote({ key: localCmd, value: parseSaildocsEstimate(raw) });
        })
        .catch(() => {
          if (!cancelled) setQuote(null);
        })
        .finally(() => {
          if (!cancelled) setEstLoading(false);
        });
    }, 220);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [parsedBox.box, resDeg, hours, fields]);

  const activeBox: BoxCoords = parsedBox.box ?? initialBox;
  const estimate = quote?.key === localCmd ? quote.value : null;
  const displayCmd = estimate?.saildocs_cmd || localCmd;
  const cmdCopied = !!displayCmd && displayCmd === copied;
  const inputKey = JSON.stringify([parsedBox.box, localHour, config.callsign]);
  const gribResult = saved?.inputKey === inputKey ? saved : null;
  useEffect(() => { setGribErr(null); }, [inputKey]);

  const applyPreset = (preset: OceanPreset) => {
    const b = preset.id === "qth" ? makeQthBox(location) : preset.bounds;
    if (!b) return;
    setLatMinStr(String(b.lat_min));
    setLatMaxStr(String(b.lat_max));
    setLonMinStr(String(b.lon_min));
    setLonMaxStr(String(b.lon_max));
    setGribErr(null);
  };

  const isPresetActive = (preset: OceanPreset): boolean => {
    const b = preset.id === "qth" ? makeQthBox(location) : preset.bounds;
    if (!b || !parsedBox.box) return false;
    return (
      Math.abs(parsedBox.box.lat_min - b.lat_min) < 0.05 &&
      Math.abs(parsedBox.box.lat_max - b.lat_max) < 0.05 &&
      Math.abs(normLon(parsedBox.box.lon_min) - normLon(b.lon_min)) < 0.05 &&
      Math.abs(normLon(parsedBox.box.lon_max) - normLon(b.lon_max)) < 0.05
    );
  };

  const toggleHour = (h: number) => {
    setHours((prev) => {
      if (prev.includes(h)) {
        return prev.length > 1 ? prev.filter((x) => x !== h) : prev;
      }
      return [...prev, h].sort((a, b) => a - b);
    });
  };

  const toggleField = (f: string) => {
    setFields((prev) => {
      if (prev.includes(f)) {
        return prev.length > 1 ? prev.filter((x) => x !== f) : prev;
      }
      return [...prev, f];
    });
  };

  const handleCopyCmd = async () => {
    if (!displayCmd) return;
    const ok = await copyText(displayCmd);
    if (ok) {
      setCopied(displayCmd);
      window.setTimeout(() => setCopied(""), 1800);
    }
  };

  const handleCopyReader = async () => {
    const text = product?.body || product?.error || "";
    if (!text) return;
    const ok = await copyText(text);
    if (ok) {
      setReaderCopied(true);
      window.setTimeout(() => setReaderCopied(false), 1800);
    }
  };

  const handleLocal = async (preview?: LocalResult) => {
    if (!parsedBox.box) {
      setGribErr(parsedBox.error || "Invalid bounding box.");
      return;
    }
    const box = parsedBox.box;
    const callsign = (config.callsign || "W1AW-10").trim().toUpperCase();
    const label = `GFS f${String(localHour).padStart(2, "0")} ${fmtLatShort(box.lat_min)}–${fmtLatShort(box.lat_max)} ${fmtLonShort(box.lon_min)}–${fmtLonShort(box.lon_max)}`;
    setGribBusy(true);
    setGribErr(null);
    setSaved(null);
    try {
      const res = await api.winlinkGribRequest({
        lat_min: box.lat_min,
        lat_max: box.lat_max,
        lon_min: box.lon_min,
        lon_max: box.lon_max,
        fhr: localHour,
        from_callsign: callsign,
        station_name: label,
        ingest: !!preview,
        expected_wire_b64: preview?.v2_binary.wire_b64,
      });
      if (preview && !res.packet) throw new Error("GFS was encoded but the inbox did not confirm a save.");
      setSaved({
        inputKey, fhr: res.fhr, valid_time: res.valid_time, cycle_label: res.cycle_label,
        v2_binary: res.v2_binary,
        packet: res.packet,
        dashboard: res.dashboard,
        bounds: res.bounds,
      });
      if (!preview) return;
      if (res.dashboard?.hf_rx_packets) {
        setPackets(res.dashboard.hf_rx_packets);
      } else {
        void refreshInbox();
      }
    } catch (e) {
      setGribErr(extractErrorMessage(e));
    } finally {
      setGribBusy(false);
    }
  };

  const handleSimulatePeer = async (preset: string) => {
    setSimBusyPreset(preset);
    setSimErr(null);
    try {
      const res = await api.simulateHfPeer({ preset });
      setSimToast({ packet: res.packet, dashboard: res.dashboard });
      if (res.dashboard.hf_rx_packets) {
        setPackets(res.dashboard.hf_rx_packets);
      }
      void refreshInbox();
    } catch (e) {
      setSimErr(extractErrorMessage(e));
    } finally {
      setSimBusyPreset(null);
    }
  };

  const handleDeletePacket = async (pktId: string) => {
    setBusyDeleteId(pktId);
    setInboxErr(null);
    try {
      const res = await api.deleteHfRxPacket(pktId);
      setPackets(res.packets || []);
      if (simToast?.packet.id === pktId) setSimToast(null);
      if (gribResult?.packet?.id === pktId) setSaved(null);
    } catch (e) {
      setInboxErr(extractErrorMessage(e));
    } finally {
      setBusyDeleteId(null);
    }
  };

  const handleWx2File = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setImportErr(null);
    setImportOk(null);
    try {
      const b64 = await readWx2FileToBase64(file);
      setImportB64(b64);
      setImportFileName(file.name);
      if (!importCall.trim()) {
        const stem = file.name.replace(/\.[^.]+$/, "");
        const guess = stem.split("_")[0]?.toUpperCase().replace(/[^A-Z0-9/-]/g, "");
        if (guess && guess.length >= 3 && guess.length <= 16) setImportCall(guess);
      }
    } catch (err) {
      setImportErr(`File read failed: ${extractErrorMessage(err)}`);
    } finally {
      e.target.value = "";
    }
  };

  const handleImportSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = importB64.replace(/\s+/g, "");
    if (!cleaned) {
      setImportErr("Paste a Base64 wx_grid_v2 frame or choose a .wx2 file.");
      return;
    }
    setImportBusy(true);
    setImportErr(null);
    setImportOk(null);
    try {
      const res = await api.ingestWxPacket({
        wire_b64: cleaned,
        from_callsign: importCall.trim().toUpperCase() || undefined,
      });
      if (res.dashboard.hf_rx_packets) {
        setPackets(res.dashboard.hf_rx_packets);
      } else {
        void refreshInbox();
      }
      setImportOk(`CRC OK ${res.packet.crc32_hex} · ${res.packet.wire_bytes} B loaded`);
      setImportB64("");
      setImportFileName(null);
      onLoadHfRxDashboard(res.dashboard);
    } catch (err) {
      setImportErr(extractErrorMessage(err));
    } finally {
      setImportBusy(false);
    }
  };

  // --- Derived display state ---
  const cachedCount = useMemo(() => catalog.filter((c) => c.cached).length, [catalog]);
  const filteredCatalog = useMemo(() => {
    if (category === "ALL") return catalog;
    return catalog.filter((it) => it.category.toUpperCase() === category);
  }, [catalog, category]);

  const activeHfRxId = dashboard?.hf_rx_meta?.active ? dashboard.hf_rx_meta.packet_id : null;

  const boxRects = useMemo(() => getSvgRectsForBox(activeBox), [activeBox]);
  const qthX = lonToX(location.lon);
  const qthY = latToY(location.lat);
  const latSpan = Math.abs(activeBox.lat_max - activeBox.lat_min);
  const lonSpan = boxSpanLon(activeBox.lon_min, activeBox.lon_max);

  // Corner degree label coordinates clamped inside SVG viewport
  const primaryRect = boxRects[0];
  const swLabelX = clamp(primaryRect.x + 2, 3, MAP_W - 68);
  const swLabelY = clamp(primaryRect.y + primaryRect.h + 8, 12, MAP_H - 3);
  const neLabelX = clamp(primaryRect.x + primaryRect.w - 2, 68, MAP_W - 3);
  const neLabelY = clamp(primaryRect.y - 3, 9, MAP_H - 12);

  const gribSavingsPct =
    estimate && estimate.est_grib_bytes > 0
      ? Math.max(0, Math.round((1 - estimate.est_wx_grid_v2_bytes / estimate.est_grib_bytes) * 100))
      : 0;

  return (
    <div className="wxd-grid">
      <style>{SCOPED_CSS}</style>

      {/* ==================== LEFT COLUMN ==================== */}
      <div className="wxd-col">
        {/* Top: NOAA Text Catalog */}
        <section className="panel wxd-panel-grow">
          <div className="panel-head">
            <span className="wxd-head-group">
              <FileText size={12} color="var(--accent)" />
              <span className="wxd-head-title">NOAA TEXT CATALOG</span>
            </span>
            <span className="wxd-head-actions">
              <span
                className={`pill wxd-mini-pill ${
                  catalog.length > 0 && cachedCount === catalog.length
                    ? "ok"
                    : cachedCount > 0
                    ? "info"
                    : ""
                }`}
              >
                {cachedCount}/{catalog.length} CACHED
              </span>
              <button
                type="button"
                className="bracket-btn wxd-chip"
                onClick={() => void loadCatalog(false)}
                disabled={catalogLoading}
                title="Refresh NOAA catalog cache status"
              >
                <RefreshCw
                  size={9}
                  className={catalogLoading ? "spin" : ""}
                  style={{ verticalAlign: "-1px", marginRight: 3 }}
                />
                [SYNC]
              </button>
            </span>
          </div>

          <div className="wxd-cat-bar">
            <div className="wxd-chip-row">
              {CATALOG_CATEGORIES.map((cat) => (
                <button
                  key={cat}
                  type="button"
                  className={`bracket-btn wxd-chip ${category === cat ? "active" : ""}`}
                  onClick={() => setCategory(cat)}
                >
                  {cat}
                </button>
              ))}
            </div>
          </div>

          <div className="panel-body tight">
            {catalogErr && (
              <div className="wxd-inline-err" style={{ marginBottom: 6 }}>
                <AlertTriangle size={11} style={{ flexShrink: 0, marginTop: 1 }} />
                <span>{catalogErr}</span>
              </div>
            )}

            {catalogLoading && catalog.length === 0 ? (
              <div className="wxd-empty">Loading NOAA catalog...</div>
            ) : filteredCatalog.length === 0 ? (
              <div className="wxd-empty">No bulletins in {category}.</div>
            ) : (
              <div className="wxd-catalog-list">
                {filteredCatalog.map((item) => {
                  const isActive = selectedId === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className={`wxd-cat-item ${isActive ? "active" : ""}`}
                      onClick={() => void loadProduct(item.id, false)}
                      title={item.summary}
                    >
                      <span className="wxd-cat-title">{item.title}</span>
                      <span className="wxd-cat-meta">
                        <span className="wxd-cat-region">{item.region}</span>
                        <span className="wxd-cat-badges">
                          <span className={`pill wxd-mini-pill ${categoryTone(item.category)}`}>
                            {item.category}
                          </span>
                          {item.cached && (
                            <span className="pill ok wxd-mini-pill">CACHED</span>
                          )}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </section>

        {/* Bottom: Simulate Remote HF Peer RX */}
        <section className="panel wxd-panel-fixed">
          <div className="panel-head">
            <span className="wxd-head-group">
              <Radio size={12} color="var(--warn)" />
              <span className="wxd-head-title">SIMULATE REMOTE HF PEER RX</span>
            </span>
          </div>
          <div className="panel-body tight">
            <div className="wxd-peer-grid">
              {REMOTE_PEER_PRESETS.map((p) => {
                const busy = simBusyPreset === p.preset;
                return (
                  <button
                    key={p.preset}
                    type="button"
                    className="bracket-btn wxd-peer-btn"
                    onClick={() => void handleSimulatePeer(p.preset)}
                    disabled={simBusyPreset !== null}
                    title={`Synthesize & ingest real local-GFS wx_grid_v2 from ${p.label}`}
                  >
                    {busy ? (
                      <RefreshCw size={10} className="spin" style={{ flexShrink: 0 }} />
                    ) : (
                      <Radio size={10} style={{ flexShrink: 0, color: "var(--accent)" }} />
                    )}
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                      {p.label}
                    </span>
                  </button>
                );
              })}
            </div>

            {simErr && (
              <div className="wxd-inline-err" style={{ marginTop: 5 }} role="alert">
                <AlertTriangle size={11} style={{ flexShrink: 0, marginTop: 1 }} />
                <span>{simErr}</span>
              </div>
            )}

            {simToast && (
              <div className="wxd-toast-bar">
                <span className="wxd-toast-info" title={`${simToast.packet.station_name} · CRC ${simToast.packet.crc32_hex}`}>
                  <CheckCircle2
                    size={10}
                    color="var(--ok)"
                    style={{ verticalAlign: "-1px", marginRight: 3 }}
                  />
                  <strong>{simToast.packet.from_callsign}</strong> · {simToast.packet.wire_bytes} B
                </span>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 3, flexShrink: 0 }}>
                  <button
                    type="button"
                    className="btn-primary wxd-chip"
                    onClick={() => onLoadHfRxDashboard(simToast.dashboard)}
                  >
                    [LOAD]
                  </button>
                  <button
                    type="button"
                    className="bracket-btn wxd-chip"
                    onClick={() => setSimToast(null)}
                    aria-label="Dismiss peer toast"
                    style={{ padding: "1px 3px" }}
                  >
                    <X size={9} />
                  </button>
                </span>
              </div>
            )}
          </div>
        </section>
      </div>

      {/* ==================== CENTER COLUMN ==================== */}
      <div className="wxd-col">
        {/* Top: Saildocs / Winlink / Fireball GRIB Composer */}
        <section className="panel wxd-panel-fixed">
          <div className="panel-head">
            <span className="wxd-head-group">
              <Send size={12} color="var(--warn)" />
              <span className="wxd-head-title">
                SAILDOCS QUERY & LOCAL GFS
              </span>
            </span>
            <span className="wxd-head-actions">
              <span className="pill info wxd-mini-pill">
                DE {(config.callsign || "W1AW-10").toUpperCase()}
              </span>
              <span className="pill wxd-mini-pill">GFS 0.25°</span>
            </span>
          </div>

          <div className="panel-body tight">
            <div className="wxd-composer-split">
              {/* Left (~58%): Controls, command bar, TX button */}
              <div className="wxd-comp-left">
                <div className="wxd-chip-row">
                  {OCEAN_PRESETS.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      className={`bracket-btn wxd-chip amber ${isPresetActive(p) ? "active" : ""}`}
                      onClick={() => applyPreset(p)}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>

                <div className="wxd-coord-grid">
                  <label className="wxd-field">
                    <span className="wxd-field-lbl">LAT MIN</span>
                    <input
                      type="number"
                      step="0.5"
                      min={-85}
                      max={85}
                      className={`input-field wxd-coord-input ${parsedBox.error ? "invalid" : ""}`}
                      value={latMinStr}
                      onChange={(e) => setLatMinStr(e.target.value)}
                    />
                  </label>
                  <label className="wxd-field">
                    <span className="wxd-field-lbl">LAT MAX</span>
                    <input
                      type="number"
                      step="0.5"
                      min={-85}
                      max={85}
                      className={`input-field wxd-coord-input ${parsedBox.error ? "invalid" : ""}`}
                      value={latMaxStr}
                      onChange={(e) => setLatMaxStr(e.target.value)}
                    />
                  </label>
                  <label className="wxd-field">
                    <span className="wxd-field-lbl">LON MIN</span>
                    <input
                      type="number"
                      step="0.5"
                      min={-180}
                      max={360}
                      className={`input-field wxd-coord-input ${parsedBox.error ? "invalid" : ""}`}
                      value={lonMinStr}
                      onChange={(e) => setLonMinStr(e.target.value)}
                    />
                  </label>
                  <label className="wxd-field">
                    <span className="wxd-field-lbl">LON MAX</span>
                    <input
                      type="number"
                      step="0.5"
                      min={-180}
                      max={360}
                      className={`input-field wxd-coord-input ${parsedBox.error ? "invalid" : ""}`}
                      value={lonMaxStr}
                      onChange={(e) => setLonMaxStr(e.target.value)}
                    />
                  </label>
                </div>

                <div className="wxd-opts-row">
                  <div className="wxd-opt-group">
                    <span className="wxd-field-lbl">RESOLUTION</span>
                    <div className="wxd-chip-row">
                      {RES_OPTIONS.map((r) => (
                        <button
                          key={r}
                          type="button"
                          className={`bracket-btn wxd-chip ${resDeg === r ? "active" : ""}`}
                          onClick={() => setResDeg(r)}
                        >
                          {r === 1 ? "1.0°" : `${r}°`}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="wxd-opt-group">
                    <span className="wxd-field-lbl">HOURS</span>
                    <div className="wxd-chip-row">
                      {HOUR_OPTIONS.map((h) => (
                        <button
                          key={h}
                          type="button"
                          className={`bracket-btn wxd-chip ${hours.includes(h) ? "active" : ""}`}
                          onClick={() => toggleHour(h)}
                        >
                          +{h}h
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="wxd-opt-group">
                    <span className="wxd-field-lbl">FIELDS</span>
                    <div className="wxd-chip-row">
                      {FIELD_OPTIONS.map((f) => (
                        <button
                          key={f}
                          type="button"
                          className={`bracket-btn wxd-chip ${fields.includes(f) ? "active" : ""}`}
                          onClick={() => toggleField(f)}
                        >
                          {f}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                {parsedBox.error && (
                  <div className="wxd-inline-err">
                    <AlertTriangle size={10} style={{ flexShrink: 0, marginTop: 1 }} />
                    <span>{parsedBox.error}</span>
                  </div>
                )}

                <span className="wxd-field-lbl">SAILDOCS · Copy for query@saildocs.com</span>
                <div className="wxd-cmd-bar">
                  <code className="wxd-cmd-text" title={displayCmd || "Check area bounds"}>
                    {displayCmd || "Check area bounds"}
                  </code>
                  <button
                    type="button"
                    className={`bracket-btn wxd-chip ${cmdCopied ? "ok-active" : ""}`}
                    onClick={() => void handleCopyCmd()}
                    disabled={!displayCmd}
                    style={{ display: "inline-flex", alignItems: "center", gap: 3, flexShrink: 0 }}
                  >
                    {cmdCopied ? <Check size={9} /> : <Copy size={9} />}
                    <span>{cmdCopied ? "COPIED ✓" : "[COPY]"}</span>
                  </button>
                </div>

                <div style={{ borderTop: "1px solid var(--border)", paddingTop: 6, fontSize: 11 }}>
                  <strong>LOCAL GFS</strong> · Same area, one time. Pressure, wind and temperature on a 13×17 grid. No message sent.
                </div>
                <div className="wxd-tx-row">
                  <select aria-label="Local GFS forecast hour" className="chrome-select"
                    value={localHour} onChange={e => setLocalHour(Number(e.target.value))}>
                    {[0, 6, 12, 18, 24, 36, 48, 72].map(h =>
                      <option key={h} value={h}>{h === 0 ? "f00" : "+" + h + "h"}</option>
                    )}
                  </select>
                  <button
                    type="button"
                    className="btn-primary wxd-tx-btn"
                    onClick={() => void handleLocal()}
                    disabled={gribBusy || Boolean(parsedBox.error)}
                  >
                    {gribBusy ? (
                      <RefreshCw size={11} className="spin" />
                    ) : (
                      <Radio size={11} />
                    )}
                    <span>
                      {gribBusy
                        ? "SLICING GFS & ENCODING..."
                        : "[PREVIEW WX2]"}
                    </span>
                  </button>
                </div>

                {gribErr && (
                  <div className="wxd-inline-err" role="alert">
                    <ShieldAlert size={11} style={{ flexShrink: 0, marginTop: 1 }} />
                    <span>{gribErr}</span>
                  </div>
                )}

                {gribResult && (
                  <div className="wxd-verified-banner">
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                      <ShieldCheck size={12} color="var(--ok)" />
                      <span>
                        <strong>{gribResult.packet ? "SAVED" : "PREVIEW"} · f{gribResult.fhr}</strong> · {gribResult.cycle_label} · Valid {gribResult.valid_time} ·{" "}
                        {gribResult.v2_binary.grid_dims.join("×")} · {gribResult.v2_binary.wire_bytes ?? gribResult.v2_binary.compressed_bytes} B ·
                        CRC <strong>{gribResult.v2_binary.crc32_hex}</strong> ·{" "}
                        {gribResult.v2_binary.compression_ratio.toFixed(1)}× ·{" "}
                        {fmtAirtime(gribResult.v2_binary.tx_time_s_4kbps)} @4.07k
                      </span>
                    </span>
                    {!gribResult.packet ? (
                      <button type="button" className="btn-primary wxd-chip" disabled={gribBusy || !gribResult.v2_binary.wire_b64}
                        onClick={() => void handleLocal(gribResult)}>
                        [SAVE TO INBOX]
                      </button>
                    ) : <button
                      type="button"
                      className="btn-primary wxd-chip"
                      onClick={() => {
                        if (gribResult.dashboard) {
                          onLoadHfRxDashboard(gribResult.dashboard);
                        } else if (gribResult.packet) {
                          onLoadHfRxPacket(gribResult.packet.id);
                        }
                      }}
                    >
                      [LOAD INTO WEATHER STATION]
                    </button>}
                  </div>
                )}
              </div>

              {/* Right (~42%): Live SVG Bounding-Box Preview Mini-Map + Byte/Airtime Readout */}
              <div className="wxd-comp-right">
                <div className="wxd-map-frame">
                  {!parsedBox.box ? <span>Enter valid bounds for preview</span> : <svg
                    viewBox={`0 0 ${MAP_W} ${MAP_H}`}
                    className="wxd-map-svg"
                    role="img"
                    aria-label="Requested GRIB bounding box world preview"
                  >
                    <defs>
                      <filter id="wxd-amber-glow" x="-20%" y="-20%" width="140%" height="140%">
                        <feGaussianBlur stdDeviation="2.2" result="blur" />
                        <feMerge>
                          <feMergeNode in="blur" />
                          <feMergeNode in="SourceGraphic" />
                        </feMerge>
                      </filter>
                    </defs>

                    {/* Ocean base */}
                    <rect x={0} y={0} width={MAP_W} height={MAP_H} fill="var(--bg)" />

                    {/* Subtle lat/lon grid */}
                    {[-150, -120, -90, -60, -30, 0, 30, 60, 90, 120, 150].map((lon) => (
                      <line
                        key={`lon-${lon}`}
                        x1={lonToX(lon)}
                        y1={0}
                        x2={lonToX(lon)}
                        y2={MAP_H}
                        stroke="var(--border)"
                        strokeWidth={lon === 0 ? 0.65 : 0.4}
                        strokeOpacity={lon === 0 ? 0.55 : 0.35}
                      />
                    ))}
                    {[-60, -30, 0, 30, 60].map((lat) => (
                      <line
                        key={`lat-${lat}`}
                        x1={0}
                        y1={latToY(lat)}
                        x2={MAP_W}
                        y2={latToY(lat)}
                        stroke="var(--border)"
                        strokeWidth={lat === 0 ? 0.75 : 0.4}
                        strokeOpacity={lat === 0 ? 0.6 : 0.35}
                        strokeDasharray={lat === 0 ? "3 3" : undefined}
                      />
                    ))}

                    {/* Offline vector continents */}
                    <g fill="#1c2735" stroke="#364a61" strokeWidth={0.55} strokeLinejoin="round">
                      {coastPaths.map((d, idx) => (
                        <path key={idx} d={d} fillRule="evenodd" />
                      ))}
                    </g>

                    {/* Requested GRIB bounding box (amber glow) */}
                    {boxRects.map((r, idx) => (
                      <g key={idx}>
                        <rect
                          x={r.x}
                          y={r.y}
                          width={r.w}
                          height={r.h}
                          fill="#f59e0b"
                          fillOpacity={0.22}
                          stroke="#f59e0b"
                          strokeWidth={1.3}
                          filter="url(#wxd-amber-glow)"
                        />
                        <rect
                          x={r.x}
                          y={r.y}
                          width={r.w}
                          height={r.h}
                          fill="none"
                          stroke="#fcd34d"
                          strokeWidth={0.6}
                          strokeOpacity={0.85}
                        />
                      </g>
                    ))}

                    {/* Corner degree labels */}
                    <text
                      x={swLabelX}
                      y={swLabelY}
                      fontSize={7.2}
                      fontFamily="var(--font-mono)"
                      fontWeight={700}
                      fill="#fcd34d"
                      stroke="#05080d"
                      strokeWidth={2}
                      paintOrder="stroke"
                    >
                      {fmtLatShort(activeBox.lat_min)} {fmtLonShort(activeBox.lon_min)}
                    </text>
                    <text
                      x={neLabelX}
                      y={neLabelY}
                      textAnchor="end"
                      fontSize={7.2}
                      fontFamily="var(--font-mono)"
                      fontWeight={700}
                      fill="#fcd34d"
                      stroke="#05080d"
                      strokeWidth={2}
                      paintOrder="stroke"
                    >
                      {fmtLatShort(activeBox.lat_max)} {fmtLonShort(activeBox.lon_max)}
                    </text>

                    {/* Pulsing cyan QTH dot */}
                    <circle
                      className="wxd-qth-ring"
                      cx={qthX}
                      cy={qthY}
                      r={4}
                      fill="none"
                      stroke="#22d3ee"
                      strokeWidth={1.2}
                    />
                    <circle
                      cx={qthX}
                      cy={qthY}
                      r={2.4}
                      fill="#22d3ee"
                      stroke="#06202a"
                      strokeWidth={0.8}
                    />
                    <text
                      x={clamp(qthX + 4.5, 4, MAP_W - 22)}
                      y={clamp(qthY - 3.5, 8, MAP_H - 4)}
                      fontSize={6.5}
                      fontFamily="var(--font-mono)"
                      fontWeight={700}
                      fill="#67e8f9"
                      stroke="#05080d"
                      strokeWidth={1.8}
                      paintOrder="stroke"
                    >
                      QTH
                    </text>

                    {/* Top-left mini HUD tag */}
                    <rect
                      x={4}
                      y={4}
                      width={74}
                      height={11}
                      rx={2}
                      fill="#0b0e14"
                      fillOpacity={0.78}
                      stroke="var(--border)"
                      strokeWidth={0.5}
                    />
                    <text
                      x={8}
                      y={11.8}
                      fontSize={6.5}
                      fontFamily="var(--font-mono)"
                      fontWeight={700}
                      fill="#cbd5e1"
                    >
                      {latSpan.toFixed(1)}° × {lonSpan.toFixed(1)}° BOX
                    </text>
                  </svg>}
                </div>

                {/* Byte & HF Airtime Comparison */}
                <div className="wxd-est-box">
                  <div className="wxd-est-top">
                    <span>
                      QUERY EST.{" "}
                      <strong style={{ color: "var(--text-value)" }}>
                        {estimate ? `${estimate.ny}×${estimate.nx}` : "—"}
                      </strong>{" "}
                      ({estimate ? estimate.grid_points.toLocaleString() : "—"} pts)
                      {estimate?.v2_grid_dims?.[0] ? (
                        <> · v2 {estimate.v2_grid_dims[0]}×{estimate.v2_grid_dims[1]}</>
                      ) : null}
                    </span>
                    <span style={{ color: estLoading ? "var(--warn)" : "var(--text-dim)" }}>
                      {estLoading ? "EST..." : `${hours.length}f · ${fields.length}fld`}
                    </span>
                  </div>

                  <div className="wxd-est-bytes">
                    <span>
                      <span style={{ color: "var(--text-dim)" }}>
                        {estimate ? fmtBytes(estimate.est_grib_bytes) : "—"}
                      </span>{" "}
                      →{" "}
                      <strong style={{ color: "var(--ok)" }}>
                        {estimate ? fmtBytes(estimate.est_wx_grid_v2_bytes) : "—"}
                      </strong>
                    </span>
                    {estimate && (
                      <span className="pill ok wxd-mini-pill">
                        {estimate.est_compression_ratio.toFixed(1)}× · -{gribSavingsPct}%
                      </span>
                    )}
                  </div>

                  <div className="wxd-modem-grid">
                    <div className="wxd-modem-cell" title="Fireball MCS 6 (4.07 kbps)">
                      <span className="wxd-modem-lbl">FIREBALL 4.07k</span>
                      <span className="wxd-modem-val">
                        {estimate ? fmtAirtime(estimate.tx_time_s_4kbps) : "—"}
                      </span>
                      <span className="wxd-modem-grib">
                        grib {estimate ? fmtAirtime(estimate.grib_tx_time_s_4kbps) : "—"}
                      </span>
                    </div>
                    <div className="wxd-modem-cell" title="VARA HF (2.4 kbps)">
                      <span className="wxd-modem-lbl">VARA HF 2.4k</span>
                      <span className="wxd-modem-val">
                        {estimate ? fmtAirtime(estimate.tx_time_s_2400bps) : "—"}
                      </span>
                      <span className="wxd-modem-grib">
                        grib {estimate ? fmtAirtime(estimate.grib_tx_time_s_2400bps) : "—"}
                      </span>
                    </div>
                    <div className="wxd-modem-cell" title="Robust MCS 2 (1.2 kbps)">
                      <span className="wxd-modem-lbl">ROBUST 1.2k</span>
                      <span className="wxd-modem-val">
                        {estimate ? fmtAirtime(estimate.tx_time_s_1200bps) : "—"}
                      </span>
                      <span className="wxd-modem-grib">
                        grib {estimate ? fmtAirtime(estimate.grib_tx_time_s_1200bps) : "—"}
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Bottom: NOAA Bulletin Reader */}
        <section className="panel wxd-panel-grow">
          <div className="panel-head">
            <span className="wxd-head-group">
              <FileText size={12} color="var(--accent)" />
              <span
                className="wxd-head-title"
                title={product?.title || "NOAA Bulletin Reader"}
              >
                {product?.title || "NOAA BULLETIN READER"}
              </span>
              {product && (
                product.stale ? (
                  <span className="pill warn wxd-mini-pill">STALE · OFFLINE CACHE</span>
                ) : product.from_cache ? (
                  <span className="pill info wxd-mini-pill">OFFLINE CACHE</span>
                ) : product.ok ? (
                  <span className="pill ok wxd-mini-pill">LIVE</span>
                ) : (
                  <span className="pill err wxd-mini-pill">OFFLINE</span>
                )
              )}
            </span>

            <span className="wxd-head-actions">
              <button
                type="button"
                className="bracket-btn wxd-chip"
                onClick={() => selectedId && void loadProduct(selectedId, true)}
                disabled={!selectedId || productLoading}
                title="Force refresh bulletin from NOAA"
              >
                <RefreshCw
                  size={9}
                  className={productLoading ? "spin" : ""}
                  style={{ verticalAlign: "-1px", marginRight: 3 }}
                />
                [REFRESH]
              </button>
              <button
                type="button"
                className={`bracket-btn wxd-chip ${readerCopied ? "ok-active" : ""}`}
                onClick={() => void handleCopyReader()}
                disabled={!product?.body && !product?.error}
                style={{ display: "inline-flex", alignItems: "center", gap: 3 }}
              >
                {readerCopied ? <Check size={9} /> : <Copy size={9} />}
                <span>{readerCopied ? "COPIED ✓" : "[COPY]"}</span>
              </button>
              <button
                type="button"
                className="bracket-btn wxd-chip"
                onClick={() => {
                  if (!product) return;
                  onInspectPayload(product.title, product.body || product.error || "");
                }}
                disabled={!product}
                style={{ display: "inline-flex", alignItems: "center", gap: 3 }}
              >
                <ExternalLink size={9} />
                <span>[POP OUT]</span>
              </button>
            </span>
          </div>

          {product && (
            <div className="wxd-reader-meta">
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <span>{product.region}</span>
                <span style={{ color: "var(--border)" }}>|</span>
                <span>{fmtUtcStamp(product.fetched_at)}</span>
                {product.raw_bytes != null && product.raw_bytes > 0 && (
                  <>
                    <span style={{ color: "var(--border)" }}>|</span>
                    <span className="pill wxd-mini-pill">
                      {product.raw_bytes.toLocaleString()} B →{" "}
                      {(product.zlib_bytes ?? 0).toLocaleString()} B
                      {product.compression_ratio ? ` (${product.compression_ratio.toFixed(1)}×)` : ""}
                    </span>
                  </>
                )}
              </span>

              {product.raw_bytes != null && product.raw_bytes > 0 && (
                <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
                  <span className="pill ok wxd-mini-pill">
                    4.07k {fmtAirtime(product.tx_time_s_4kbps)}
                  </span>
                  <span className="pill info wxd-mini-pill">
                    2.4k {fmtAirtime(product.tx_time_s_2400bps)}
                  </span>
                  <span className="pill wxd-mini-pill">
                    1.2k {fmtAirtime(product.tx_time_s_1200bps)}
                  </span>
                </span>
              )}
            </div>
          )}

          {product?.stale && product.error && (
            <div className="wxd-inline-err" style={{ margin: "4px 8px 0", flexShrink: 0 }}>
              <AlertTriangle size={10} style={{ flexShrink: 0, marginTop: 1 }} />
              <span>Serving cached copy: {product.error}</span>
            </div>
          )}

          {productLoading && !product ? (
            <div className="panel-body">
              <div className="wxd-empty">Fetching NOAA bulletin...</div>
            </div>
          ) : productErr ? (
            <div className="panel-body">
              <div className="wxd-inline-err">
                <AlertTriangle size={11} style={{ flexShrink: 0, marginTop: 1 }} />
                <span>{productErr}</span>
              </div>
            </div>
          ) : product ? (
            <pre className="wxd-reader-pre">
              {product.body || product.error || "(Empty bulletin)"}
            </pre>
          ) : (
            <div className="panel-body">
              <div className="wxd-empty">Select a NOAA marine, tropical, or space-wx product.</div>
            </div>
          )}
        </section>
      </div>

      {/* ==================== RIGHT COLUMN ==================== */}
      <div className="wxd-col">
        {/* Top: HF-RX Weather Inbox */}
        <section className="panel wxd-panel-grow">
          <div className="panel-head">
            <span className="wxd-head-group">
              <Radio size={12} color="var(--ok)" />
              <span className="wxd-head-title">HF-RX WEATHER INBOX</span>
            </span>
            <span className="wxd-head-actions">
              <span className="pill info wxd-mini-pill">{packets.length}</span>
              <button
                type="button"
                className="bracket-btn wxd-chip"
                onClick={onOpenOffline}
                style={{ display: "inline-flex", alignItems: "center", gap: 3 }}
                title="Open Off-Grid Field Toolkit"
              >
                <HardDrive size={9} />
                <span>[OFF-GRID]</span>
              </button>
            </span>
          </div>

          <div className="panel-body tight">
            {inboxErr && (
              <div className="wxd-inline-err" style={{ marginBottom: 6 }}>
                <ShieldAlert size={11} style={{ flexShrink: 0, marginTop: 1 }} />
                <span>{inboxErr}</span>
              </div>
            )}

            {inboxLoading && packets.length === 0 ? (
              <div className="wxd-empty">Loading HF-RX inbox...</div>
            ) : packets.length === 0 ? (
              <div className="wxd-empty">
                No packets stored. Run a GRIB request, simulate a remote peer, or import a{" "}
                <code>.wx2</code> frame.
              </div>
            ) : (
              <div className="wxd-inbox-list">
                {packets.map((pkt) => {
                  const isActive = Boolean(activeHfRxId) && activeHfRxId === pkt.id;
                  const s = pkt.summary;
                  const baroInhg =
                    s?.baro_hpa != null ? s.baro_hpa / 33.8638866667 : null;
                  return (
                    <div
                      key={pkt.id}
                      className={`wxd-pkt-card ${isActive ? "active" : ""}`}
                    >
                      <div className="wxd-pkt-row">
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 4, minWidth: 0 }}>
                          <span className="wxd-pkt-call">{packetLabel(pkt)} · {pkt.from_callsign}</span>
                          {pkt.qth?.grid && (
                            <span className="pill info wxd-mini-pill">{pkt.qth.grid}</span>
                          )}
                          {s?.has_marine && (
                            <span className="pill marine-pill-chip wxd-mini-pill">
                              <Waves size={8} />
                              <span>MARINE</span>
                            </span>
                          )}
                          {isActive && (
                            <span className="pill warn wxd-mini-pill">ACTIVE</span>
                          )}
                        </span>
                        <span className="wxd-pkt-wire" title={pkt.received_at}>
                          {fmtUtcAge(pkt.received_at, nowMs)}
                        </span>
                      </div>

                      <div className="wxd-pkt-station" title={pkt.station_name}>
                        {pkt.station_name}
                      </div>

                      <div className="wxd-pkt-wx">
                        <strong>{fmtTemp(s?.temp_f, s?.temp_c, units)}</strong>
                        <span style={{ color: "var(--border)" }}>·</span>
                        <span>{fmtBaro(s?.baro_hpa, baroInhg, units)}</span>
                        <span style={{ color: "var(--border)" }}>·</span>
                        <span>{formatPacketWind(pkt, units)}</span>
                      </div>

                      <div className="wxd-pkt-wire">
                        {pkt.wire_bytes} B · CRC {pkt.crc32_hex}
                      </div>

                      <div className="wxd-pkt-actions">
                        <button
                          type="button"
                          className="btn-primary wxd-pkt-load"
                          onClick={() => onLoadHfRxPacket(pkt.id)}
                          title={`Load ${pkt.from_callsign} packet into Weather Station`}
                        >
                          <Radio size={9} />
                          <span>[LOAD INTO WEATHER STATION]</span>
                        </button>
                        <button
                          type="button"
                          className="btn-ghost wxd-pkt-del"
                          onClick={() => void handleDeletePacket(pkt.id)}
                          disabled={busyDeleteId === pkt.id}
                          title="Delete stored packet"
                        >
                          <Trash2 size={9} />
                          <span>[DEL]</span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </section>

        {/* Bottom: Import .wx2 / Paste Base64 Packet */}
        <section className="panel wxd-panel-fixed">
          <div className="panel-head">
            <span className="wxd-head-group">
              <Upload size={12} color="var(--accent)" />
              <span className="wxd-head-title">IMPORT .WX2 / BASE64</span>
            </span>
            {importFileName && (
              <span
                className="pill ok wxd-mini-pill"
                style={{ maxWidth: 110, overflow: "hidden", textOverflow: "ellipsis" }}
                title={importFileName}
              >
                {importFileName}
              </span>
            )}
          </div>

          <div className="panel-body tight">
            <form className="wxd-import-form" onSubmit={(e) => void handleImportSubmit(e)}>
              <div className="wxd-import-row">
                <label className="wxd-field">
                  <span className="wxd-field-lbl">SENDER CALLSIGN</span>
                  <input
                    type="text"
                    className="input-field wxd-coord-input"
                    placeholder="W1AW-10"
                    value={importCall}
                    onChange={(e) => setImportCall(e.target.value)}
                    maxLength={24}
                  />
                </label>

                <div>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".wx2,.txt,.bin"
                    onChange={(e) => void handleWx2File(e)}
                    style={{ display: "none" }}
                  />
                  <button
                    type="button"
                    className="btn-ghost wxd-chip"
                    style={{ height: 24, display: "inline-flex", alignItems: "center", gap: 4 }}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <Upload size={10} />
                    <span>.WX2 FILE</span>
                  </button>
                </div>
              </div>

              <label className="wxd-field">
                <span className="wxd-field-lbl">WX_GRID_V2 BASE64 FRAME</span>
                <textarea
                  className="input-field wxd-b64-input"
                  placeholder="Paste Base64 wx_grid_v2 payload..."
                  value={importB64}
                  onChange={(e) => {
                    setImportB64(e.target.value);
                    if (importErr) setImportErr(null);
                    if (importOk) setImportOk(null);
                  }}
                  rows={2}
                  spellCheck={false}
                />
              </label>

              {importErr && (
                <div className="wxd-inline-err" role="alert">
                  <ShieldAlert size={11} style={{ flexShrink: 0, marginTop: 1 }} />
                  <span>{importErr}</span>
                </div>
              )}

              {importOk && (
                <div className="wxd-inline-ok">
                  <CheckCircle2 size={10} style={{ flexShrink: 0 }} />
                  <span>{importOk}</span>
                </div>
              )}

              <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
                <button
                  type="submit"
                  className="btn-primary"
                  disabled={importBusy}
                  style={{
                    flex: 1,
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 4,
                    padding: "4px 8px",
                    fontSize: 10,
                  }}
                >
                  {importBusy ? (
                    <RefreshCw size={10} className="spin" />
                  ) : (
                    <ShieldCheck size={11} />
                  )}
                  <span>{importBusy ? "VERIFYING..." : "[VERIFY CRC & LOAD]"}</span>
                </button>
                {(importB64 || importFileName) && (
                  <button
                    type="button"
                    className="btn-ghost wxd-chip"
                    onClick={() => {
                      setImportB64("");
                      setImportFileName(null);
                      setImportErr(null);
                    }}
                  >
                    CLR
                  </button>
                )}
              </div>
            </form>
          </div>
        </section>
      </div>
    </div>
  );
}
