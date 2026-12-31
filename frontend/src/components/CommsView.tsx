import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Binary,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FileCode2,
  Globe,
  Mail,
  Radio,
  RefreshCw,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Trash2,
  Upload,
  Waves,
  X,
  Zap,
} from "lucide-react";
import { api, fmtBaro, fmtTemp, fmtWind } from "../api";
import type {
  AppConfig,
  BulletinItem,
  CommsContact,
  DashboardPayload,
  HfRxPacketRecord,
  SavedLocation,
  UnitSystem,
  WinlinkCatalogItem,
  WinlinkProductPayload,
  WxGridV2Decoded,
  WxGridV2Info,
} from "../types";

interface Props {
  config: AppConfig;
  location: SavedLocation;
  contacts: CommsContact[];
  dashboard: DashboardPayload | null;
  onInspectPayload: (title: string, content: string) => void;
  onLoadHfRxDashboard?: (dash: DashboardPayload) => void;
}

type StreamTab = "session" | "packets" | "hex" | "wxv2" | "winlink";
type DirFilter = "ALL" | "TX" | "RX" | "SYS";
type MsgDir = "TX" | "RX" | "SYS";
type WinlinkCategory = "ALL" | "HIGH SEAS" | "OFFSHORE" | "TROPICAL" | "SPACE WX";

interface DecodedMarineCurrent {
  wave_m?: number | null;
  wave_ft?: number | null;
  swell_m?: number | null;
  swell_ft?: number | null;
  swell_period_s?: number | null;
  swell_dir_deg?: number | null;
  swell_dir_card?: string | null;
  sst_c?: number | null;
  sst_f?: number | null;
}

interface DecodedMarine {
  available?: boolean;
  current?: DecodedMarineCurrent | null;
}

interface SaildocsEstimate {
  saildocs_cmd: string;
  saildocs_to?: string;
  saildocs_subject?: string;
  ny?: number;
  nx?: number;
  grid_points: number;
  v2_grid_dims?: [number, number];
  est_grib_bytes: number;
  est_wx_grid_v2_bytes: number;
  est_compression_ratio: number;
  tx_time_s_4kbps: number;
  tx_time_s_2400bps: number;
  tx_time_s_1200bps: number;
  grib_tx_time_s_4kbps?: number;
  grib_tx_time_s_2400bps?: number;
  grib_tx_time_s_1200bps?: number;
  airtime?: {
    fireball_mcs6_4070bps?: { grib_s: number; v2_s: number };
    vara_hf_2400bps?: { grib_s: number; v2_s: number };
    robust_mcs2_1200bps?: { grib_s: number; v2_s: number };
  };
}

interface GribExchangeResult {
  saildocs_cmd: string;
  v2_binary: WxGridV2Info;
  packet?: HfRxPacketRecord;
  dashboard?: DashboardPayload;
  bounds: { lat_min: number; lat_max: number; lon_min: number; lon_max: number };
  receivedAt: string;
  fromCallsign: string;
}

interface PeerPreset {
  preset: string;
  label: string;
  callsign: string;
}

const REMOTE_PEER_PRESETS: PeerPreset[] = [
  { preset: "boston", label: "W1AW-10 Boston", callsign: "W1AW-10" },
  { preset: "monterey", label: "NMC-WX Monterey", callsign: "NMC-WX" },
  { preset: "seattle", label: "K7SEA-10 Seattle", callsign: "K7SEA-10" },
  { preset: "honolulu", label: "KH6WX-10 Honolulu", callsign: "KH6WX-10" },
  { preset: "anchorage", label: "KL7WX-10 Alaska", callsign: "KL7WX-10" },
];

const WINLINK_CATEGORIES: WinlinkCategory[] = [
  "ALL",
  "HIGH SEAS",
  "OFFSHORE",
  "TROPICAL",
  "SPACE WX",
];

const SAILDOCS_RES_OPTIONS = [0.25, 0.5, 1.0];
const SAILDOCS_HOUR_OPTIONS = [0, 6, 12, 24, 48, 72];
const SAILDOCS_FIELD_OPTIONS = ["PRMSL", "WIND", "TMP", "WAVES"];

interface StreamMsg {
  id: string;
  ts: string;
  dir: MsgDir;
  from: string;
  text: string;
  meta: string;
  crcOk?: boolean | null;
}

interface ArqFrame {
  seq: number;
  ts: string;
  dir: MsgDir;
  peer: string;
  label: string;
  mcs: string;
  rawBytes: number;
  l4Bytes: number;
  ratio: number;
  rv: "RV0" | "RV1" | "RV2";
  crc32: string;
  snrDb: number;
  ok: boolean;
  payload: string;
}

interface TxBurstState {
  startedAt: number;
  durationMs: number;
  rv: "RV0" | "RV1";
  label: string;
  targetEvm: number;
  dir: "TX" | "RX";
}

interface FlipInfo {
  byteIndex: number;
  bit: number;
  origHex: string;
  newHex: string;
  totalBytes: number;
}

interface WxV2DecodeState {
  status: "idle" | "decoding" | "verified" | "rejected";
  decoded: WxGridV2Decoded | null;
  wireB64: string | null;
  wireBytes: number | null;
  rawBytes: number | null;
  txTime4k: number | null;
  txTime1200: number | null;
  ratio: number | null;
  expectedCrc: string | null;
  computedCrc: string | null;
  errorDetail: string | null;
  flipInfo: FlipInfo | null;
  receivedAt: string | null;
  version: number | null;
  sourceCallsign: string | null;
  sourceLabel: string | null;
  loadedDashboard: DashboardPayload | null;
  loadedIntoWx: boolean;
}

interface HoverCell {
  j: number;
  i: number;
  lat: number;
  lon: number;
  p: number;
  tC: number;
  windKt: number;
  windDirDeg: number;
}

// Precompute IEEE 802.3 CRC-32 lookup table
const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    t[i] = c >>> 0;
  }
  return t;
})();

const TEXT_ENCODER = new TextEncoder();

function byteLen(input: string): number {
  return TEXT_ENCODER.encode(input).length;
}

function crc32Hex(input: string): string {
  const bytes = TEXT_ENCODER.encode(input);
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).toUpperCase().padStart(8, "0");
}

function formatBytesHexDump(bytes: Uint8Array, maxBytes = 256): string {
  if (!bytes.length) return "";
  const slice = bytes.slice(0, maxBytes);
  const lines: string[] = [];
  for (let off = 0; off < slice.length; off += 16) {
    const chunk = slice.slice(off, off + 16);
    const hexPart = Array.from(chunk)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join(" ")
      .padEnd(16 * 3 - 1, " ");
    const asciiPart = Array.from(chunk)
      .map((b) => (b >= 32 && b <= 126 ? String.fromCharCode(b) : "."))
      .join("");
    lines.push(`${off.toString(16).padStart(4, "0")}: ${hexPart}  |${asciiPart}|`);
  }
  return lines.join("\n");
}

function formatHexDump(text: string, maxBytes = 256): string {
  if (!text) return "";
  return formatBytesHexDump(TEXT_ENCODER.encode(text), maxBytes);
}

function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.trim().replace(/^data:[^,]+,/, "");
  const bin = window.atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return window.btoa(bin);
}

/**
 * Flips bit 0 of the final wire byte (inside the WX2Z IEEE 802.3 CRC-32 trailer),
 * ensuring zlib decompresses cleanly while the backend CRC-32 verifier deterministically rejects the frame.
 */
function flipOneBitInWireB64(b64: string): { corruptedB64: string; flipInfo: FlipInfo } {
  const bytes = base64ToBytes(b64);
  if (bytes.length < 1) {
    throw new Error("Empty wire payload");
  }
  const byteIndex = bytes.length - 1;
  const orig = bytes[byteIndex];
  const bit = 0;
  const next = orig ^ (1 << bit);
  bytes[byteIndex] = next;
  return {
    corruptedB64: bytesToBase64(bytes),
    flipInfo: {
      byteIndex,
      bit,
      origHex: orig.toString(16).toUpperCase().padStart(2, "0"),
      newHex: next.toString(16).toUpperCase().padStart(2, "0"),
      totalBytes: bytes.length,
    },
  };
}

function dirGlyph(dir: MsgDir): string {
  if (dir === "TX") return "▲ TX";
  if (dir === "RX") return "▼ RX";
  return "◆ SYS";
}

function dirTone(dir: MsgDir): "warn" | "ok" | "info" {
  if (dir === "TX") return "warn";
  if (dir === "RX") return "ok";
  return "info";
}

function formatUtcTimestamp(ts?: string | number | null): string {
  if (ts == null || ts === "") return "—";
  if (typeof ts === "number") {
    const ms = ts > 1e12 ? ts : ts * 1000;
    const d = new Date(ms);
    if (!Number.isFinite(d.getTime())) return String(ts);
    return d.toISOString().slice(11, 19) + "Z";
  }
  const s = String(ts).trim();
  if (/^\d{2}:\d{2}(:\d{2})?Z?$/.test(s)) return s.endsWith("Z") ? s : `${s}Z`;
  const d = new Date(s);
  if (Number.isFinite(d.getTime())) {
    const month = String(d.getUTCMonth() + 1).padStart(2, "0");
    const day = String(d.getUTCDate()).padStart(2, "0");
    const time = d.toISOString().slice(11, 16);
    return `${month}-${day} ${time}Z`;
  }
  return s.length > 16 ? s.slice(0, 16) : s;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function lerpChannel(a: number, b: number, t: number): number {
  return Math.round(a + (b - a) * t);
}

/** Perceptual pressure ramp: blue-low -> slate-mid -> amber-high */
function pressureToColor(hpa: number, minP: number, maxP: number): string {
  const span = Math.max(0.5, maxP - minP);
  const t = clamp((hpa - minP) / span, 0, 1);
  // Stops: 0.0 -> #1d4ed8 (29,78,216), 0.32 -> #2c6ca3 (44,108,163), 0.5 -> #475569 (71,85,105), 0.72 -> #b47a28 (180,122,40), 1.0 -> #f59e0b (245,158,11)
  const stops: [number, [number, number, number]][] = [
    [0.0, [29, 78, 216]],
    [0.32, [44, 108, 163]],
    [0.5, [62, 78, 98]],
    [0.72, [180, 122, 40]],
    [1.0, [245, 158, 11]],
  ];
  for (let i = 0; i < stops.length - 1; i++) {
    const [t0, c0] = stops[i];
    const [t1, c1] = stops[i + 1];
    if (t >= t0 && t <= t1) {
      const f = (t - t0) / Math.max(1e-6, t1 - t0);
      return `rgb(${lerpChannel(c0[0], c1[0], f)}, ${lerpChannel(c0[1], c1[1], f)}, ${lerpChannel(c0[2], c1[2], f)})`;
    }
  }
  return "rgb(62, 78, 98)";
}

function degToCard(deg: number): string {
  const cards = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
  return cards[Math.round(((deg % 360) + 360) % 360 / 22.5) % 16];
}

function cToF(c: number | null | undefined): number | null {
  return c == null ? null : c * 1.8 + 32;
}

function hpaToInHg(hpa: number | null | undefined): number | null {
  return hpa == null ? null : hpa * 0.029529983;
}

function ktToKmh(kt: number | null | undefined): number | null {
  return kt == null ? null : kt * 1.852;
}

function asNum(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function asStr(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

function parseCrcMismatch(detail: string): { expected: string | null; computed: string | null } {
  const expMatch = detail.match(/expected\s+(?:0x)?([0-9a-fA-F]{8})/i);
  const compMatch = detail.match(/computed\s+(?:0x)?([0-9a-fA-F]{8})/i);
  return {
    expected: expMatch ? expMatch[1].toUpperCase() : null,
    computed: compMatch ? compMatch[1].toUpperCase() : null,
  };
}

function formatCoordAxis(val: number, posLabel: string, negLabel: string): string {
  return `${Math.abs(val).toFixed(1)}°${val >= 0 ? posLabel : negLabel}`;
}

function fmtDecodedTemp(tempC: number | null | undefined, units: UnitSystem): string {
  return fmtTemp(cToF(tempC), tempC, units);
}

function fmtDecodedWind(
  dirCard: string,
  windKt: number | null | undefined,
  gustKt: number | null | undefined,
  units: UnitSystem
): string {
  return fmtWind(dirCard, windKt, gustKt, ktToKmh(windKt), ktToKmh(gustKt), units);
}

function bandToneFromStatus(status: string): "ok" | "warn" | "err" {
  const u = status.toUpperCase();
  if (u === "GOOD" || u === "OPEN" || u === "EXCELLENT") return "ok";
  if (u === "FAIR" || u === "MARGINAL" || u === "WEAK") return "warn";
  return "err";
}

function fmtBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes)) return "—";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function fmtDuration(sec: number | null | undefined): string {
  if (sec == null || !Number.isFinite(sec)) return "—";
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 2 : 1)}s`;
  if (sec < 3600) {
    const m = Math.floor(sec / 60);
    const s = Math.round(sec % 60);
    return s === 60 ? `${m + 1}m 0s` : `${m}m ${s}s`;
  }
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return `${h}h ${m}m`;
}

function normLon(lon: number): number {
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

function qthBoxFromLocation(lat: number, lon: number): {
  latMin: number;
  latMax: number;
  lonMin: number;
  lonMax: number;
} {
  return {
    latMin: Math.round(clamp(lat - 6, -85, 85) * 10) / 10,
    latMax: Math.round(clamp(lat + 6, -85, 85) * 10) / 10,
    lonMin: Math.round(normLon(lon - 8) * 10) / 10,
    lonMax: Math.round(normLon(lon + 8) * 10) / 10,
  };
}

function winlinkCategoryTone(cat: string): "ok" | "warn" | "err" | "info" {
  const u = cat.toUpperCase();
  if (u === "HIGH SEAS") return "warn";
  if (u === "TROPICAL") return "err";
  if (u === "SPACE WX") return "ok";
  return "info";
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to execCommand below
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    ta.style.top = "-9999px";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

async function extractWireB64FromFile(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  if (bytes.length === 0) {
    throw new Error("File is empty.");
  }
  const hasWx2Magic =
    bytes.length >= 4 &&
    bytes[0] === 0x57 && // 'W'
    bytes[1] === 0x58 && // 'X'
    bytes[2] === 0x32 && // '2'
    bytes[3] === 0x5a;   // 'Z'
  let hasBinary = hasWx2Magic;
  if (!hasBinary) {
    for (let i = 0; i < Math.min(bytes.length, 512); i++) {
      const b = bytes[i];
      if (b !== 9 && b !== 10 && b !== 13 && (b < 32 || b > 126)) {
        hasBinary = true;
        break;
      }
    }
  }
  if (hasBinary) {
    return bytesToBase64(bytes);
  }
  const text = new TextDecoder("utf-8").decode(bytes).replace(/\s+/g, "");
  if (!text) {
    throw new Error("File did not contain valid base64 text.");
  }
  return text;
}

const INITIAL_WXV2_STATE: WxV2DecodeState = {
  status: "idle",
  decoded: null,
  wireB64: null,
  wireBytes: null,
  rawBytes: null,
  txTime4k: null,
  txTime1200: null,
  ratio: null,
  expectedCrc: null,
  computedCrc: null,
  errorDetail: null,
  flipInfo: null,
  receivedAt: null,
  version: null,
  sourceCallsign: null,
  sourceLabel: null,
  loadedDashboard: null,
  loadedIntoWx: false,
};

interface SynopticHeatmapProps {
  synoptic: NonNullable<WxGridV2Decoded["synoptic"]>;
  units: UnitSystem;
}

const SynopticHeatmap: React.FC<SynopticHeatmapProps> = ({ synoptic, units }) => {
  const [hover, setHover] = useState<HoverCell | null>(null);

  const stats = useMemo(() => {
    let minP = Infinity;
    let maxP = -Infinity;
    for (let j = 0; j < synoptic.ny; j++) {
      for (let i = 0; i < synoptic.nx; i++) {
        const p = synoptic.pressure_hpa[j]?.[i];
        if (typeof p === "number" && Number.isFinite(p)) {
          if (p < minP) minP = p;
          if (p > maxP) maxP = p;
        }
      }
    }
    if (!Number.isFinite(minP)) {
      minP = 995;
      maxP = 1025;
    }
    if (maxP - minP < 0.5) {
      minP -= 1;
      maxP += 1;
    }
    return { minP, maxP, midP: (minP + maxP) / 2 };
  }, [synoptic]);

  const W = 520;
  const H = 200;
  const padL = 42;
  const padR = 12;
  const padT = 12;
  const padB = 22;
  const mapW = W - padL - padR;
  const mapH = H - padT - padB;
  const ny = Math.max(1, synoptic.ny);
  const nx = Math.max(1, synoptic.nx);
  const cellW = mapW / nx;
  const cellH = mapH / ny;

  const { lat_min, lat_max, lon_min, lon_max } = synoptic.bounds;
  const latSpan = Math.max(0.01, lat_max - lat_min);
  const lonSpan = Math.max(0.01, lon_max - lon_min);

  const arrowStepX = nx > 18 ? 2 : 1;
  const arrowStepY = ny > 12 ? 2 : 1;

  return (
    <div
      style={{
        background: "var(--bg)",
        border: "1px solid var(--border)",
        borderRadius: "var(--radius-btn)",
        padding: 7,
        display: "flex",
        flexDirection: "column",
        gap: 5,
      }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 6,
          fontSize: 9.5,
        }}
      >
        <span style={{ color: "var(--text-head)", fontWeight: 700, letterSpacing: "0.06em" }}>
          RECONSTRUCTED SYNOPTIC SCALAR FIELD ({ny}×{nx} GRID · {synoptic.centers.length} CENTERS)
        </span>
        <span style={{ color: "var(--text-soft)" }}>
          {formatCoordAxis(lat_min, "N", "S")}–{formatCoordAxis(lat_max, "N", "S")} ·{" "}
          {formatCoordAxis(lon_min, "E", "W")}–{formatCoordAxis(lon_max, "E", "W")}
        </span>
      </div>

      <svg
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={`Reconstructed synoptic pressure and wind field from ${stats.minP.toFixed(1)} to ${stats.maxP.toFixed(1)} hPa`}
        style={{ width: "100%", height: "auto", maxHeight: 230, display: "block", borderRadius: 3 }}
        onMouseLeave={() => setHover(null)}
      >
        <rect x={0} y={0} width={W} height={H} fill="#080c12" />

        {/* Heatmap cells: j=0 is lat_min (south/bottom), j=ny-1 is lat_max (north/top) */}
        <g transform={`translate(${padL}, ${padT})`}>
          {synoptic.pressure_hpa.map((row, j) => {
            const y = (ny - 1 - j) * cellH;
            return row.map((p, i) => {
              const x = i * cellW;
              const isHov = hover?.j === j && hover?.i === i;
              const tC = synoptic.temp_c[j]?.[i] ?? 0;
              const windKt = synoptic.wind_kt[j]?.[i] ?? 0;
              const windDirDeg = synoptic.wind_dir_deg[j]?.[i] ?? 0;
              const lat = synoptic.lats[j] ?? lat_min + (j / Math.max(1, ny - 1)) * latSpan;
              const lon = synoptic.lons[i] ?? lon_min + (i / Math.max(1, nx - 1)) * lonSpan;
              return (
                <rect
                  key={`${j}-${i}`}
                  x={x}
                  y={y}
                  width={cellW + 0.35}
                  height={cellH + 0.35}
                  fill={pressureToColor(p, stats.minP, stats.maxP)}
                  stroke={isHov ? "#ffffff" : "rgba(8,12,18,0.18)"}
                  strokeWidth={isHov ? 1.2 : 0.4}
                  style={{ cursor: "crosshair" }}
                  onMouseEnter={() =>
                    setHover({ j, i, lat, lon, p, tC, windKt, windDirDeg })
                  }
                />
              );
            });
          })}

          {/* Subtle graticule lines */}
          <line x1={0} y1={mapH / 2} x2={mapW} y2={mapH / 2} stroke="rgba(255,255,255,0.12)" strokeDasharray="3 3" strokeWidth={0.7} pointerEvents="none" />
          <line x1={mapW / 2} y1={0} x2={mapW / 2} y2={mapH} stroke="rgba(255,255,255,0.12)" strokeDasharray="3 3" strokeWidth={0.7} pointerEvents="none" />

          {/* Wind arrows (pointing toward where wind blows: dir_deg + 180) */}
          <g pointerEvents="none">
            {synoptic.wind_kt.map((row, j) => {
              if (j % arrowStepY !== 0) return null;
              const cy = (ny - 1 - j + 0.5) * cellH;
              return row.map((spd, i) => {
                if (i % arrowStepX !== 0 || spd < 1.5) return null;
                const cx = (i + 0.5) * cellW;
                const fromDeg = synoptic.wind_dir_deg[j]?.[i] ?? 0;
                const toRad = (((fromDeg + 180) % 360) * Math.PI) / 180;
                const dx = Math.sin(toRad);
                const dy = -Math.cos(toRad);
                const maxLen = Math.min(cellW * arrowStepX, cellH * arrowStepY) * 0.42;
                const len = clamp(4 + (spd / 40) * Math.max(4, maxLen - 4), 4, Math.max(5.5, maxLen));
                const x1 = cx - dx * (len * 0.5);
                const y1 = cy - dy * (len * 0.5);
                const x2 = cx + dx * (len * 0.5);
                const y2 = cy + dy * (len * 0.5);
                const head = clamp(len * 0.36, 2.2, 4.2);
                const perpX = -dy;
                const perpY = dx;
                const hx1 = x2 - dx * head + perpX * (head * 0.58);
                const hy1 = y2 - dy * head + perpY * (head * 0.58);
                const hx2 = x2 - dx * head - perpX * (head * 0.58);
                const hy2 = y2 - dy * head - perpY * (head * 0.58);
                return (
                  <g key={`w-${j}-${i}`} opacity={clamp(0.45 + spd / 45, 0.45, 0.92)}>
                    <line x1={x1} y1={y1} x2={x2} y2={y2} stroke="#0b0e14" strokeWidth={2} strokeLinecap="round" />
                    <line x1={x1} y1={y1} x2={x2} y2={y2} stroke="#eef4fa" strokeWidth={1.05} strokeLinecap="round" />
                    <polyline
                      points={`${hx1},${hy1} ${x2},${y2} ${hx2},${hy2}`}
                      fill="none"
                      stroke="#eef4fa"
                      strokeWidth={1.05}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </g>
                );
              });
            })}
          </g>

          {/* Pressure H / L center badges */}
          <g pointerEvents="none">
            {synoptic.centers.map((c, idx) => {
              const cx = clamp(((c.lon - lon_min) / lonSpan) * mapW, 10, mapW - 10);
              const cy = clamp(((lat_max - c.lat) / latSpan) * mapH, 10, mapH - 10);
              const isHigh = c.type === "H";
              return (
                <g key={`ctr-${idx}`} transform={`translate(${cx}, ${cy})`}>
                  <circle
                    r={9}
                    fill={isHigh ? "#f59e0b" : "#1d4ed8"}
                    stroke="#ffffff"
                    strokeWidth={1.4}
                  />
                  <text
                    textAnchor="middle"
                    dominantBaseline="central"
                    fill={isHigh ? "#110b02" : "#eef4fa"}
                    fontSize={10.5}
                    fontWeight={800}
                    fontFamily="var(--font-mono)"
                  >
                    {c.type}
                  </text>
                  <rect
                    x={-18}
                    y={10.5}
                    width={36}
                    height={11}
                    rx={2}
                    fill="rgba(8,12,18,0.88)"
                    stroke={isHigh ? "#f59e0b" : "#60a5fa"}
                    strokeWidth={0.7}
                  />
                  <text
                    y={16.5}
                    textAnchor="middle"
                    dominantBaseline="central"
                    fill="#eef4fa"
                    fontSize={7.8}
                    fontWeight={700}
                    fontFamily="var(--font-mono)"
                  >
                    {Math.round(c.hpa)}
                  </text>
                </g>
              );
            })}
          </g>

          {/* Frame border */}
          <rect x={0} y={0} width={mapW} height={mapH} fill="none" stroke="rgba(148,175,205,0.4)" strokeWidth={1} pointerEvents="none" />
        </g>

        {/* Y axis latitude bounds */}
        <text x={padL - 4} y={padT + 4} textAnchor="end" fill="#9aa8b8" fontSize={8.2} fontFamily="var(--font-mono)">
          {formatCoordAxis(lat_max, "N", "S")}
        </text>
        <text x={padL - 4} y={padT + mapH / 2 + 2} textAnchor="end" fill="#7a8899" fontSize={7.6} fontFamily="var(--font-mono)">
          {formatCoordAxis((lat_min + lat_max) / 2, "N", "S")}
        </text>
        <text x={padL - 4} y={padT + mapH - 1} textAnchor="end" fill="#9aa8b8" fontSize={8.2} fontFamily="var(--font-mono)">
          {formatCoordAxis(lat_min, "N", "S")}
        </text>

        {/* X axis longitude bounds */}
        <text x={padL} y={H - 7} textAnchor="start" fill="#9aa8b8" fontSize={8.2} fontFamily="var(--font-mono)">
          {formatCoordAxis(lon_min, "E", "W")}
        </text>
        <text x={padL + mapW / 2} y={H - 7} textAnchor="middle" fill="#7a8899" fontSize={7.6} fontFamily="var(--font-mono)">
          {formatCoordAxis((lon_min + lon_max) / 2, "E", "W")}
        </text>
        <text x={padL + mapW} y={H - 7} textAnchor="end" fill="#9aa8b8" fontSize={8.2} fontFamily="var(--font-mono)">
          {formatCoordAxis(lon_max, "E", "W")}
        </text>
      </svg>

      {/* Scale legend + live cell probe */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          flexWrap: "wrap",
          fontSize: 9.5,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 190 }}>
          <span style={{ color: "#60a5fa", fontWeight: 700 }}>
            L {stats.minP.toFixed(1)}
          </span>
          <div
            style={{
              width: 112,
              height: 7,
              borderRadius: 2,
              border: "1px solid var(--border)",
              background:
                "linear-gradient(90deg, rgb(29,78,216) 0%, rgb(44,108,163) 32%, rgb(62,78,98) 50%, rgb(180,122,40) 72%, rgb(245,158,11) 100%)",
            }}
          />
          <span style={{ color: "#f59e0b", fontWeight: 700 }}>
            H {stats.maxP.toFixed(1)} hPa
          </span>
        </div>

        <div style={{ color: hover ? "var(--text-value)" : "var(--text-dim)" }}>
          {hover ? (
            <>
              <strong style={{ color: "var(--accent)" }}>
                [{formatCoordAxis(hover.lat, "N", "S")}, {formatCoordAxis(hover.lon, "E", "W")}]
              </strong>{" "}
              {fmtBaro(hover.p, hpaToInHg(hover.p), units)} ·{" "}
              {fmtDecodedTemp(hover.tC, units)} ·{" "}
              {fmtDecodedWind(degToCard(hover.windDirDeg), hover.windKt, null, units)}
            </>
          ) : (
            "Hover any grid cell to probe reconstructed MSLP, temp & wind vector"
          )}
        </div>
      </div>
    </div>
  );
};

export const CommsView: React.FC<Props> = ({
  config,
  location,
  contacts,
  dashboard,
  onInspectPayload,
  onLoadHfRxDashboard,
}) => {
  const [streamTab, setStreamTab] = useState<StreamTab>("session");
  const [hexSource, setHexSource] = useState<"v1" | "v2">("v2");
  const [dirFilter, setDirFilter] = useState<DirFilter>("ALL");
  const [searchQuery, setSearchQuery] = useState("");
  const [clearArmed, setClearArmed] = useState(false);

  const [activePeer, setActivePeer] = useState(contacts[0]?.callsign || "W1AW-10");
  const [draft, setDraft] = useState("");
  const [txCount, setTxCount] = useState(14);
  const [messages, setMessages] = useState<StreamMsg[]>([]);
  const [frames, setFrames] = useState<ArqFrame[]>([]);
  const [evmReadout, setEvmReadout] = useState(4.2);
  const [phaseErr, setPhaseErr] = useState(1.2);
  const [txBurstActive, setTxBurstActive] = useState(false);
  const [txBurstProgress, setTxBurstProgress] = useState(0);
  const [txBurstRv, setTxBurstRv] = useState<"RV0" | "RV1">("RV0");
  const [txBurstDir, setTxBurstDir] = useState<"TX" | "RX">("TX");
  const [txBurstLabel, setTxBurstLabel] = useState("");
  const [wxV2State, setWxV2State] = useState<WxV2DecodeState>(INITIAL_WXV2_STATE);

  // WX_V2 Off-Grid Ingestion / Paste / Remote Peer Simulator state
  const [ingestingLive, setIngestingLive] = useState(false);
  const [simPeerBusy, setSimPeerBusy] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [importCallsign, setImportCallsign] = useState("");
  const [importB64, setImportB64] = useState("");
  const [importError, setImportError] = useState<string | null>(null);
  const [importBusy, setImportBusy] = useState(false);
  const [importDragOver, setImportDragOver] = useState(false);

  // Winlink / Saildocs GRIB Composer state
  const initialBox = qthBoxFromLocation(location.lat, location.lon);
  const [gribLatMin, setGribLatMin] = useState(String(initialBox.latMin));
  const [gribLatMax, setGribLatMax] = useState(String(initialBox.latMax));
  const [gribLonMin, setGribLonMin] = useState(String(initialBox.lonMin));
  const [gribLonMax, setGribLonMax] = useState(String(initialBox.lonMax));
  const [gribRes, setGribRes] = useState<number>(0.5);
  const [gribHours, setGribHours] = useState<number[]>([0, 12, 24, 48]);
  const [gribFields, setGribFields] = useState<string[]>(["PRMSL", "WIND", "TMP"]);
  const [saildocsEst, setSaildocsEst] = useState<SaildocsEstimate | null>(null);
  const [saildocsEstError, setSaildocsEstError] = useState<string | null>(null);
  const [saildocsCopied, setSaildocsCopied] = useState(false);
  const [gribBusy, setGribBusy] = useState(false);
  const [gribError, setGribError] = useState<string | null>(null);
  const [gribResult, setGribResult] = useState<GribExchangeResult | null>(null);
  const [gribLoaded, setGribLoaded] = useState(false);

  // Winlink / NOAA Text Catalog state
  const [wlCatalog, setWlCatalog] = useState<WinlinkCatalogItem[]>([]);
  const [wlCatalogLoading, setWlCatalogLoading] = useState(false);
  const [wlCatalogError, setWlCatalogError] = useState<string | null>(null);
  const [wlCategory, setWlCategory] = useState<WinlinkCategory>("ALL");
  const [wlSelectedId, setWlSelectedId] = useState<string | null>(null);
  const [wlProduct, setWlProduct] = useState<WinlinkProductPayload | null>(null);
  const [wlProductLoading, setWlProductLoading] = useState(false);
  const [wlProductCopied, setWlProductCopied] = useState(false);

  const constRef = useRef<HTMLCanvasElement | null>(null);
  const wx2FileInputRef = useRef<HTMLInputElement | null>(null);
  const seqRef = useRef(0);
  const msgIdRef = useRef(0);
  const burstRef = useRef<TxBurstState | null>(null);
  const txTimeoutsRef = useRef<number[]>([]);
  const clearArmTimerRef = useRef<number | null>(null);
  const saildocsCopyTimerRef = useRef<number | null>(null);
  const wlCopyTimerRef = useRef<number | null>(null);
  const decodeReqIdRef = useRef(0);
  const saildocsReqIdRef = useRef(0);
  const wlProductReqIdRef = useRef(0);
  const wlCatalogLoadedRef = useRef(false);
  const unmountedRef = useRef(false);
  const seededRef = useRef(false);
  const lastLocIdRef = useRef<string | null>(null);
  const lastWinlinkLocIdRef = useRef<string>(location.id);

  const bulletins: BulletinItem[] = dashboard?.bulletins ?? [];
  const bundle = dashboard?.wx_bundle;
  const v2Info: WxGridV2Info | null | undefined = bundle?.v2_binary;
  const v2WireBytes = v2Info ? (v2Info.wire_bytes ?? v2Info.compressed_bytes) : null;

  const clearTxTimeouts = () => {
    for (const id of txTimeoutsRef.current) {
      window.clearTimeout(id);
    }
    txTimeoutsRef.current = [];
  };

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      clearTxTimeouts();
      if (clearArmTimerRef.current != null) {
        window.clearTimeout(clearArmTimerRef.current);
      }
      if (saildocsCopyTimerRef.current != null) {
        window.clearTimeout(saildocsCopyTimerRef.current);
      }
      if (wlCopyTimerRef.current != null) {
        window.clearTimeout(wlCopyTimerRef.current);
      }
    };
  }, []);

  const appendFrame = (
    dir: MsgDir,
    peer: string,
    label: string,
    mcs: string,
    rawBytes: number,
    l4Bytes: number,
    rv: "RV0" | "RV1" | "RV2",
    payload: string,
    snrDb: number,
    opts?: { crc32?: string; ok?: boolean; ratio?: number }
  ) => {
    seqRef.current += 1;
    const seq = seqRef.current;
    const ts = new Date().toISOString().slice(11, 19) + "Z";
    const ratio =
      opts?.ratio != null
        ? opts.ratio
        : l4Bytes > 0
        ? Math.round((rawBytes / l4Bytes) * 10) / 10
        : 1.0;
    const frame: ArqFrame = {
      seq,
      ts,
      dir,
      peer,
      label,
      mcs,
      rawBytes,
      l4Bytes,
      ratio,
      rv,
      crc32: (opts?.crc32 ?? crc32Hex(payload)).toUpperCase(),
      snrDb: Math.round(snrDb * 10) / 10,
      ok: opts?.ok ?? true,
      payload,
    };
    setFrames((prev) => [frame, ...prev.slice(0, 79)]);
    return frame;
  };

  const pushMsg = (
    dir: MsgDir,
    from: string,
    text: string,
    meta: string,
    crcOk?: boolean | null
  ) => {
    msgIdRef.current += 1;
    const ts = new Date().toISOString().slice(11, 19) + "Z";
    setMessages((prev) => [
      ...prev.slice(-60),
      { id: `msg-${msgIdRef.current}-${Date.now()}`, ts, dir, from, text, meta, crcOk },
    ]);
  };

  // Seed initial realistic session exchange + ARQ frame log, and log QTH switches
  useEffect(() => {
    if (!dashboard) return;
    if (dashboard.location.id !== location.id) return;

    const now = new Date().toISOString().slice(11, 19) + "Z";
    const cur = dashboard.weather.current;
    const m = dashboard.wx_bundle.metrics;
    const tempStr = fmtTemp(cur.temp_f, cur.temp_c, config.units);
    const baroStr = fmtBaro(cur.baro_hpa, cur.baro_inhg, config.units);
    const windStr = fmtWind(
      cur.wind_dir_card,
      cur.wind_kt,
      cur.gust_kt,
      cur.wind_kmh,
      cur.gust_kmh,
      config.units
    );

    if (!seededRef.current) {
      seededRef.current = true;
      lastLocIdRef.current = location.id;
      const sysText = `ARQ LINK READY [SIMULATED] · PEER ${activePeer} · MCS 6 (16-QAM / LDPC 2/3 IR-HARQ)`;
      const wxText = `WX PKT #01: ${location.name} (${location.grid}) ${tempStr} | ${baroStr} | ${windStr} | ${cur.condition}`;
      const propText = `PROP BULLETIN: SFI ${Math.round(dashboard.space_weather.sfi)} · Kp ${dashboard.space_weather.kp} · X-Ray ${dashboard.space_weather.xray_class} · MUF ${dashboard.space_weather.propagation.muf_mhz} MHz`;

      setMessages([
        {
          id: "m1",
          ts: now,
          dir: "SYS",
          from: "FIREBALL-TNC",
          text: sysText,
          meta: "READY FOR PHASE 2 DAEMON",
          crcOk: null,
        },
        {
          id: "m2",
          ts: now,
          dir: "RX",
          from: activePeer,
          text: wxText,
          meta: `${m.fireball_l4_est_bytes} B L4-RWKV (${m.effective_ratio}x)`,
          crcOk: true,
        },
        {
          id: "m3",
          ts: now,
          dir: "RX",
          from: "NOAA-SWPC",
          text: propText,
          meta: "LIVE SWPC FEED",
          crcOk: true,
        },
      ]);

      seqRef.current = 0;
      const f1: ArqFrame = {
        seq: 1,
        ts: now,
        dir: "SYS",
        peer: "FIREBALL-TNC",
        label: "LINK INIT",
        mcs: "MCS 4",
        rawBytes: 48,
        l4Bytes: 48,
        ratio: 1.0,
        rv: "RV0",
        crc32: crc32Hex(sysText),
        snrDb: 11.6,
        ok: true,
        payload: sysText,
      };
      const f2: ArqFrame = {
        seq: 2,
        ts: now,
        dir: "RX",
        peer: activePeer,
        label: "WX_BUNDLE_V1",
        mcs: "MCS 6",
        rawBytes: m.compact_json_bytes,
        l4Bytes: m.fireball_l4_est_bytes,
        ratio: m.effective_ratio,
        rv: "RV0",
        crc32: crc32Hex(JSON.stringify(dashboard.wx_bundle.bundle ?? {})),
        snrDb: 12.1,
        ok: true,
        payload: wxText,
      };
      const propRawBytes = byteLen(propText);
      const f3: ArqFrame = {
        seq: 3,
        ts: now,
        dir: "RX",
        peer: "NOAA-SWPC",
        label: "PROP BULLETIN",
        mcs: "MCS 6",
        rawBytes: propRawBytes,
        l4Bytes: Math.max(16, Math.round(propRawBytes / 2.2)),
        ratio: 2.2,
        rv: "RV1",
        crc32: crc32Hex(propText),
        snrDb: 10.4,
        ok: true,
        payload: propText,
      };
      seqRef.current = 3;
      setFrames([f3, f2, f1]);
      return;
    }

    if (lastLocIdRef.current !== location.id) {
      lastLocIdRef.current = location.id;
      msgIdRef.current += 1;
      const id = `qth-${msgIdRef.current}-${location.id}`;
      setMessages((prev) => [
        ...prev.slice(-60),
        {
          id,
          ts: now,
          dir: "SYS",
          from: "FIREBALL-TNC",
          text: `QTH SWITCHED → ${location.name} (${location.grid}) · ${tempStr} | ${baroStr} | ${windStr} | ${cur.condition}`,
          meta: `QTH SYNC · ${m.fireball_l4_est_bytes} B L4 (${m.effective_ratio}x)`,
          crcOk: null,
        },
      ]);
      // Reset stale reconstruction when location changes
      setWxV2State(INITIAL_WXV2_STATE);
    }
  }, [dashboard, activePeer, config.units, location.grid, location.id, location.name]);

  const finishTxBurst = () => {
    burstRef.current = null;
    if (unmountedRef.current) return;
    setTxBurstActive(false);
    setTxBurstProgress(0);
    setTxBurstDir("TX");
    setEvmReadout(4.2);
    setPhaseErr(1.2);
  };

  const triggerTxBurst = (
    label: string,
    rv: "RV0" | "RV1",
    durationMs = 1500,
    dir: "TX" | "RX" = "TX"
  ) => {
    clearTxTimeouts();
    const startedAt = performance.now();
    const targetEvm = rv === "RV1" ? 5.9 : 2.9 + Math.random() * 0.6;
    burstRef.current = { startedAt, durationMs, rv, label, targetEvm, dir };
    setTxBurstActive(true);
    setTxBurstRv(rv);
    setTxBurstDir(dir);
    setTxBurstLabel(label);
    setTxBurstProgress(5);
    const tid = window.setTimeout(() => {
      txTimeoutsRef.current = txTimeoutsRef.current.filter((id) => id !== tid);
      if (burstRef.current && burstRef.current.startedAt === startedAt) {
        finishTxBurst();
      }
    }, durationMs + 60);
    txTimeoutsRef.current.push(tid);
  };

  // Live animated 16-QAM Constellation + TX Burst EVM/HARQ animation (paused when tab is hidden)
  useEffect(() => {
    const canvas = constRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const points = [-3, -1, 1, 3];
    let bg = "#080c12";
    let rxCol = "#38bdf8";
    let txCol = "#f59e0b";

    const refreshThemeColors = () => {
      const cs = getComputedStyle(document.documentElement);
      bg = cs.getPropertyValue("--bg").trim() || "#080c12";
      rxCol = cs.getPropertyValue("--accent").trim() || "#38bdf8";
      txCol = cs.getPropertyValue("--warn").trim() || "#f59e0b";
    };
    refreshThemeColors();

    const styleObserver = new MutationObserver(() => refreshThemeColors());
    styleObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["style", "data-theme"],
    });

    const render = () => {
      if (unmountedRef.current || document.hidden) return;
      const w = canvas.clientWidth || 180;
      const h = canvas.clientHeight || 120;
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }

      const b = burstRef.current;
      let isTx = false;
      let isRxBurst = false;
      let frac = 0;
      if (b) {
        frac = (performance.now() - b.startedAt) / b.durationMs;
        if (frac >= 1) {
          clearTxTimeouts();
          finishTxBurst();
        } else {
          isTx = b.dir === "TX";
          isRxBurst = b.dir === "RX";
          const pct = Math.min(100, Math.round(frac * 100));
          setTxBurstProgress(pct);
          const env = Math.sin(frac * Math.PI);
          const curEvm = 4.2 + (b.targetEvm - 4.2) * env + (Math.random() - 0.5) * 0.35;
          const curPhase =
            (b.rv === "RV1" ? 2.4 : 0.7) * env + 1.2 * (1 - env) + (Math.random() - 0.5) * 0.2;
          setEvmReadout(Math.max(1.8, Math.round(curEvm * 10) / 10));
          setPhaseErr(Math.max(0.3, Math.round(curPhase * 10) / 10));
        }
      }

      const isBurst = isTx || isRxBurst;
      const dotCol = isTx ? txCol : rxCol;

      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, w, h);

      ctx.strokeStyle = isTx
        ? "rgba(245, 158, 11, 0.28)"
        : isRxBurst
        ? "rgba(56, 189, 248, 0.34)"
        : "rgba(148,175,205,0.18)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(w / 2, 4);
      ctx.lineTo(w / 2, h - 4);
      ctx.moveTo(4, h / 2);
      ctx.lineTo(w - 4, h / 2);
      ctx.stroke();

      if (isBurst) {
        ctx.strokeStyle = isTx
          ? `rgba(245, 158, 11, ${0.35 + 0.45 * Math.sin(frac * Math.PI * 6)})`
          : `rgba(56, 189, 248, ${0.35 + 0.45 * Math.sin(frac * Math.PI * 6)})`;
        ctx.lineWidth = 2;
        ctx.strokeRect(1, 1, w - 2, h - 2);
      }

      const scaleX = (w * 0.39) / 3;
      const scaleY = (h * 0.39) / 3;
      const jitter = isBurst ? (b?.rv === "RV1" ? 11.5 : 5.4) : 8.5;

      for (const xi of points) {
        for (const yi of points) {
          const cx = w / 2 + xi * scaleX;
          const cy = h / 2 + yi * scaleY;
          for (let k = 0; k < (isBurst ? 7 : 5); k++) {
            const jx = (Math.random() - 0.5) * jitter;
            const jy = (Math.random() - 0.5) * jitter;
            ctx.fillStyle = dotCol;
            ctx.globalAlpha = k === 0 ? 1 : isBurst ? 0.72 : 0.5;
            ctx.fillRect(cx + jx, cy + jy, isBurst ? 2.1 : 1.8, isBurst ? 2.1 : 1.8);
          }
          ctx.globalAlpha = 0.75;
          ctx.fillStyle = isBurst ? "#ffffff" : txCol;
          ctx.fillRect(cx - 1, cy - 1, 2, 2);
        }
      }
      ctx.globalAlpha = 1;

      if (isBurst) {
        ctx.fillStyle = isTx ? txCol : rxCol;
        ctx.font = '700 9px "JetBrains Mono", monospace';
        ctx.fillText(`${isRxBurst ? "RX" : "TX"} ${b?.rv ?? "RV0"}`, 6, 12);
      }
    };

    let timer: number | null = null;
    const stopLoop = () => {
      if (timer != null) {
        window.clearInterval(timer);
        timer = null;
      }
    };
    const startLoop = () => {
      stopLoop();
      if (!document.hidden && !unmountedRef.current) {
        render();
        timer = window.setInterval(render, 90);
      }
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        stopLoop();
      } else {
        startLoop();
      }
    };

    startLoop();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      stopLoop();
      styleObserver.disconnect();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  const handleSend = () => {
    const txt = draft.trim();
    if (!txt) return;
    const rawBytes = byteLen(txt);
    const compBytes = Math.max(8, Math.round(rawBytes / 2.6));
    const rv: "RV0" | "RV1" = rawBytes > 120 || seqRef.current % 5 === 4 ? "RV1" : "RV0";
    const snr = rv === "RV1" ? 9.6 + Math.random() * 1.1 : 11.4 + Math.random() * 1.8;
    const frame = appendFrame(
      "TX",
      activePeer,
      "MSG",
      rv === "RV1" ? "MCS 5" : "MCS 6",
      rawBytes,
      compBytes,
      rv,
      txt,
      snr
    );
    pushMsg(
      "TX",
      config.callsign,
      txt,
      `#${frame.seq} · ${rawBytes}→${compBytes}B · ${rv} · 0x${frame.crc32}`,
      true
    );
    triggerTxBurst(`MSG #${frame.seq}`, rv, rv === "RV1" ? 1700 : 1350);
    setTxCount((c) => c + 1);
    setDraft("");
    if (streamTab === "wxv2" || streamTab === "hex" || streamTab === "winlink") {
      setStreamTab("session");
    }
  };

  const sendWxBundle = () => {
    if (!bundle) return;
    const m = bundle.metrics;
    const payload = JSON.stringify(bundle.bundle);
    const rv: "RV0" | "RV1" = seqRef.current % 4 === 3 ? "RV1" : "RV0";
    const snr = rv === "RV1" ? 10.1 + Math.random() * 0.9 : 11.9 + Math.random() * 1.4;
    const frame = appendFrame(
      "TX",
      activePeer,
      "WX_BUNDLE_V1",
      "MCS 6",
      m.compact_json_bytes,
      m.fireball_l4_est_bytes,
      rv,
      payload,
      snr
    );
    pushMsg(
      "TX",
      config.callsign,
      `[WX_BUNDLE_V1] ${location.name} (${location.grid}) — JSON ${m.compact_json_bytes}B → L4-RWKV ${m.fireball_l4_est_bytes}B (${m.effective_ratio}x, ~${m.hf_tx_time_s_4kbps}s @ 4.07 kbps)`,
      `#${frame.seq} · HARQ ${rv} · 0x${frame.crc32}`,
      true
    );
    triggerTxBurst(`WX_BUNDLE #${frame.seq}`, rv, 1800);
    setTxCount((c) => c + 1);
  };

  /**
   * Flagship Live Demo:
   * Transmits the real `wx_grid_v2` binary frame from `dashboard.wx_bundle.v2_binary.wire_b64`,
   * animates the Fireball IR-HARQ TX burst with exact byte size & airtime, logs a real WX_GRID_V2 frame,
   * and invokes the real FastAPI `/api/wx-bundle/decode` binary codec + IEEE 802.3 CRC-32 verifier.
   */
  const txAndDecodeWxV2 = async () => {
    setStreamTab("wxv2");
    if (!v2Info?.wire_b64) {
      setWxV2State({
        ...INITIAL_WXV2_STATE,
        status: "rejected",
        errorDetail: "No live wx_grid_v2 binary frame available in dashboard payload yet.",
        receivedAt: new Date().toISOString().slice(11, 19) + "Z",
      });
      return;
    }

    const wireB64 = v2Info.wire_b64;
    const wireBytes = v2Info.wire_bytes ?? v2Info.compressed_bytes;
    const rawBytes = v2Info.raw_bytes;
    const txTime4k = v2Info.tx_time_s_4kbps;
    const txTime1200 = v2Info.tx_time_s_1200bps;
    const ratio = v2Info.compression_ratio;
    const crcHex = v2Info.crc32_hex.toUpperCase();
    const rv: "RV0" | "RV1" = "RV0";
    const burstMs = Math.round(clamp(txTime4k * 900, 1200, 2600));
    const snr = 12.2 + Math.random() * 1.1;

    const frame = appendFrame(
      "TX",
      activePeer,
      "WX_GRID_V2",
      "MCS 6",
      rawBytes,
      wireBytes,
      rv,
      `WX2Z v${v2Info.version} BINARY FRAME (${rawBytes}B raw -> ${wireBytes}B wire, ${ratio.toFixed(1)}x)\nCRC-32: 0x${crcHex}\nAirtime @ 4.07 kbps: ${txTime4k.toFixed(2)}s | @ 1200 bps: ${txTime1200.toFixed(2)}s\nGrid: ${v2Info.grid_dims[0]}x${v2Info.grid_dims[1]}\n\nwire_b64:\n${wireB64}`,
      snr,
      { crc32: crcHex, ok: true, ratio }
    );

    pushMsg(
      "TX",
      config.callsign,
      `[WX_GRID_V2] Binary HF broadcast TX — ${wireBytes} B wire (${rawBytes} B raw, ${ratio.toFixed(1)}x) · ${txTime4k.toFixed(2)}s @ MCS 6`,
      `#${frame.seq} · WX2Z v${v2Info.version} · 0x${crcHex}`,
      true
    );

    triggerTxBurst(`WX_V2 ${wireBytes}B · ${txTime4k.toFixed(2)}s`, rv, burstMs);
    setTxCount((c) => c + 1);

    const reqId = ++decodeReqIdRef.current;
    setWxV2State({
      ...INITIAL_WXV2_STATE,
      status: "decoding",
      wireB64,
      wireBytes,
      rawBytes,
      txTime4k,
      txTime1200,
      ratio,
      expectedCrc: crcHex,
      version: v2Info.version,
      receivedAt: new Date().toISOString().slice(11, 19) + "Z",
    });

    try {
      const decoded = await api.decodeWxGridV2(wireB64);
      if (unmountedRef.current || reqId !== decodeReqIdRef.current) return;
      const rxTime = new Date().toISOString().slice(11, 19) + "Z";
      if (!decoded.crc_ok) {
        setWxV2State({
          status: "rejected",
          decoded: null,
          wireB64,
          wireBytes: decoded.wire_bytes ?? wireBytes,
          rawBytes: decoded.raw_bytes ?? rawBytes,
          txTime4k,
          txTime1200,
          ratio,
          expectedCrc: crcHex,
          computedCrc: decoded.crc32_hex?.toUpperCase() ?? null,
          errorDetail: "Decoder returned crc_ok=false — frame rejected.",
          flipInfo: null,
          receivedAt: rxTime,
          version: decoded.version ?? v2Info.version,
          sourceCallsign: activePeer,
          sourceLabel: "LIVE LOCAL FRAME",
          loadedDashboard: null,
          loadedIntoWx: false,
        });
        return;
      }

      const verifiedCrc = (decoded.crc32_hex || crcHex).toUpperCase();
      setWxV2State({
        status: "verified",
        decoded,
        wireB64,
        wireBytes: decoded.wire_bytes ?? wireBytes,
        rawBytes: decoded.raw_bytes ?? rawBytes,
        txTime4k,
        txTime1200,
        ratio,
        expectedCrc: verifiedCrc,
        computedCrc: verifiedCrc,
        errorDetail: null,
        flipInfo: null,
        receivedAt: rxTime,
        version: decoded.version ?? v2Info.version,
        sourceCallsign: activePeer,
        sourceLabel: "LIVE LOCAL FRAME",
        loadedDashboard: null,
        loadedIntoWx: false,
      });
    } catch (err) {
      if (unmountedRef.current || reqId !== decodeReqIdRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      const parsed = parseCrcMismatch(msg);
      setWxV2State({
        status: "rejected",
        decoded: null,
        wireB64,
        wireBytes,
        rawBytes,
        txTime4k,
        txTime1200,
        ratio,
        expectedCrc: parsed.expected ?? crcHex,
        computedCrc: parsed.computed,
        errorDetail: msg,
        flipInfo: null,
        receivedAt: new Date().toISOString().slice(11, 19) + "Z",
        version: v2Info.version,
        sourceCallsign: activePeer,
        sourceLabel: "LIVE LOCAL FRAME",
        loadedDashboard: null,
        loadedIntoWx: false,
      });
    }
  };

  /**
   * Flips 1 bit in the live `wx_grid_v2` wire payload and sends it to the real backend decoder
   * to demonstrate IEEE 802.3 CRC-32 error detection and frame rejection on-screen.
   */
  const simulateCorruptWxV2 = async () => {
    setStreamTab("wxv2");
    if (!v2Info?.wire_b64) return;

    let corruptedB64: string;
    let flipInfo: FlipInfo;
    try {
      const res = flipOneBitInWireB64(v2Info.wire_b64);
      corruptedB64 = res.corruptedB64;
      flipInfo = res.flipInfo;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setWxV2State((prev) => ({
        ...prev,
        status: "rejected",
        errorDetail: `Failed to flip bit in wire payload: ${msg}`,
      }));
      return;
    }

    const wireBytes = v2Info.wire_bytes ?? v2Info.compressed_bytes;
    const rawBytes = v2Info.raw_bytes;
    const crcHex = v2Info.crc32_hex.toUpperCase();
    const txTime4k = v2Info.tx_time_s_4kbps;
    const txTime1200 = v2Info.tx_time_s_1200bps;
    const ratio = v2Info.compression_ratio;

    triggerTxBurst("RF-CORRUPT · 1-BIT", "RV1", 1200);

    const reqId = ++decodeReqIdRef.current;
    setWxV2State({
      status: "decoding",
      decoded: null,
      wireB64: corruptedB64,
      wireBytes,
      rawBytes,
      txTime4k,
      txTime1200,
      ratio,
      expectedCrc: crcHex,
      computedCrc: null,
      errorDetail: null,
      flipInfo,
      receivedAt: new Date().toISOString().slice(11, 19) + "Z",
      version: v2Info.version,
      sourceCallsign: activePeer,
      sourceLabel: "RF CORRUPTION TEST",
      loadedDashboard: null,
      loadedIntoWx: false,
    });

    try {
      const decoded = await api.decodeWxGridV2(corruptedB64);
      if (unmountedRef.current || reqId !== decodeReqIdRef.current) return;
      // Defensive: if backend ever returned 200 with crc_ok: false
      const rxTime = new Date().toISOString().slice(11, 19) + "Z";
      if (!decoded.crc_ok) {
        const comp = decoded.crc32_hex?.toUpperCase() ?? null;
        setWxV2State({
          status: "rejected",
          decoded: null,
          wireB64: corruptedB64,
          wireBytes,
          rawBytes,
          txTime4k,
          txTime1200,
          ratio,
          expectedCrc: crcHex,
          computedCrc: comp,
          errorDetail: "CRC-32 mismatch returned by decoder — corrupted frame dropped.",
          flipInfo,
          receivedAt: rxTime,
          version: decoded.version ?? v2Info.version,
          sourceCallsign: activePeer,
          sourceLabel: "RF CORRUPTION TEST",
          loadedDashboard: null,
          loadedIntoWx: false,
        });
        appendFrame(
          "RX",
          activePeer,
          "WX_GRID_V2 [CORRUPT]",
          "MCS 6",
          rawBytes,
          wireBytes,
          "RV1",
          `1-bit RF corruption injected at byte #${flipInfo.byteIndex} bit ${flipInfo.bit} (0x${flipInfo.origHex}->0x${flipInfo.newHex}). Frame rejected.`,
          7.1,
          { crc32: comp ?? crcHex, ok: false, ratio }
        );
      } else {
        setWxV2State({
          status: "verified",
          decoded,
          wireB64: corruptedB64,
          wireBytes,
          rawBytes,
          txTime4k,
          txTime1200,
          ratio,
          expectedCrc: decoded.crc32_hex?.toUpperCase() ?? crcHex,
          computedCrc: decoded.crc32_hex?.toUpperCase() ?? crcHex,
          errorDetail: null,
          flipInfo,
          receivedAt: rxTime,
          version: decoded.version ?? v2Info.version,
          sourceCallsign: activePeer,
          sourceLabel: "RF CORRUPTION TEST",
          loadedDashboard: null,
          loadedIntoWx: false,
        });
      }
    } catch (err) {
      if (unmountedRef.current || reqId !== decodeReqIdRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      const parsed = parseCrcMismatch(msg);
      const rxTime = new Date().toISOString().slice(11, 19) + "Z";
      const frame = appendFrame(
        "RX",
        activePeer,
        "WX_GRID_V2 [CORRUPT]",
        "MCS 6",
        rawBytes,
        wireBytes,
        "RV1",
        `Simulated 1-bit RF error at wire byte #${flipInfo.byteIndex}/${flipInfo.totalBytes - 1} bit ${flipInfo.bit} (0x${flipInfo.origHex}→0x${flipInfo.newHex})\nBackend decoder response:\n${msg}`,
        6.8 + Math.random() * 0.9,
        { crc32: parsed.expected ?? crcHex, ok: false, ratio }
      );
      pushMsg(
        "SYS",
        "WX2Z-DECODER",
        `CRC-32 MISMATCH — FRAME REJECTED (flipped byte #${flipInfo.byteIndex} bit ${flipInfo.bit}: 0x${flipInfo.origHex}→0x${flipInfo.newHex}) · Requesting HARQ RV1 retransmit`,
        `#${frame.seq} · EXP 0x${parsed.expected ?? crcHex} ≠ GOT 0x${parsed.computed ?? "????????"}`,
        false
      );
      setWxV2State({
        status: "rejected",
        decoded: null,
        wireB64: corruptedB64,
        wireBytes,
        rawBytes,
        txTime4k,
        txTime1200,
        ratio,
        expectedCrc: parsed.expected ?? crcHex,
        computedCrc: parsed.computed,
        errorDetail: msg,
        flipInfo,
        receivedAt: rxTime,
        version: v2Info.version,
        sourceCallsign: activePeer,
        sourceLabel: "RF CORRUPTION TEST",
        loadedDashboard: null,
        loadedIntoWx: false,
      });
    }
  };

  const getActivePeerFreqHz = () =>
    contacts.find((c) => c.callsign === activePeer)?.freq_hz ??
    contacts[0]?.freq_hz ??
    7074000;

  const populateVerifiedWxV2FromIngest = (
    res: { packet: HfRxPacketRecord; decoded: WxGridV2Decoded; dashboard: DashboardPayload },
    sourceLabel: string,
    loadedIntoWx: boolean
  ) => {
    const pkt = res.packet;
    const dec = res.decoded;
    const wb = pkt.wire_bytes ?? dec.wire_bytes;
    const rb = pkt.raw_bytes ?? dec.raw_bytes;
    const tx4k = Math.round(((wb * 8) / 4070) * 100) / 100;
    const tx1200 = Math.round(((wb * 8) / 1200) * 100) / 100;
    const ratio = rb > 0 && wb > 0 ? Math.round((rb / wb) * 10) / 10 : 1.0;
    const crc = (pkt.crc32_hex || dec.crc32_hex || "").toUpperCase();
    const rxTime = formatUtcTimestamp(pkt.received_at) || new Date().toISOString().slice(11, 19) + "Z";
    setWxV2State({
      status: "verified",
      decoded: dec,
      wireB64: pkt.wire_b64,
      wireBytes: wb,
      rawBytes: rb,
      txTime4k: tx4k,
      txTime1200: tx1200,
      ratio,
      expectedCrc: crc,
      computedCrc: crc,
      errorDetail: null,
      flipInfo: null,
      receivedAt: rxTime,
      version: dec.version,
      sourceCallsign: pkt.from_callsign,
      sourceLabel,
      loadedDashboard: res.dashboard,
      loadedIntoWx,
    });
    return { wb, rb, tx4k, tx1200, ratio, crc };
  };

  /**
   * 1-Click end-to-end ingestion of the live dashboard `wx_grid_v2` frame into the off-grid RX store,
   * logs an RX frame/message, and immediately drives the main Weather Station offline.
   */
  const ingestAndLoadLiveWxV2 = async () => {
    setStreamTab("wxv2");
    if (!v2Info?.wire_b64) return;
    const reqId = ++decodeReqIdRef.current;
    setIngestingLive(true);
    const freqHz = getActivePeerFreqHz();
    const wireB64 = v2Info.wire_b64;

    triggerTxBurst(`RX INGEST ${v2WireBytes ?? ""}B`, "RV0", 1400, "RX");
    setWxV2State((prev) => ({
      ...prev,
      status: "decoding",
      wireB64,
      errorDetail: null,
      flipInfo: null,
    }));

    try {
      const res = await api.ingestWxPacket({
        wire_b64: wireB64,
        from_callsign: activePeer,
        freq_hz: freqHz,
        mode: "FIREBALL MCS 6",
        snr_db: 12.1,
      });
      if (unmountedRef.current || reqId !== decodeReqIdRef.current) return;
      const { wb, rb, tx4k, ratio, crc } = populateVerifiedWxV2FromIngest(
        res,
        "INGESTED LIVE PACKET",
        true
      );
      const qthGrid = res.decoded.qth?.grid || location.grid;
      const frame = appendFrame(
        "RX",
        res.packet.from_callsign,
        "WX_GRID_V2",
        "MCS 6",
        rb,
        wb,
        "RV0",
        `INGESTED WX_GRID_V2 → LOADED INTO WEATHER STATION\nFrom: ${res.packet.from_callsign} (${(freqHz / 1e6).toFixed(3)} MHz)\nQTH: ${qthGrid} (${res.decoded.qth?.icao || "—"})\nWire: ${wb} B / Raw: ${rb} B (${ratio.toFixed(1)}x) · ${tx4k.toFixed(2)}s @ 4.07k\nCRC-32: 0x${crc}\n\nwire_b64:\n${wireB64}`,
        res.packet.snr_db ?? 12.1,
        { crc32: crc, ok: true, ratio }
      );
      pushMsg(
        "RX",
        res.packet.from_callsign,
        `[WX_GRID_V2] Ingested ${wb} B (${rb} B raw, ${ratio.toFixed(1)}x) · QTH ${qthGrid} — Loaded into Weather Station offline`,
        `#${frame.seq} · 0x${crc} · ${(freqHz / 1e6).toFixed(3)} MHz`,
        true
      );
      onLoadHfRxDashboard?.(res.dashboard);
    } catch (err) {
      if (unmountedRef.current || reqId !== decodeReqIdRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      const parsed = parseCrcMismatch(msg);
      setWxV2State({
        ...INITIAL_WXV2_STATE,
        status: "rejected",
        wireB64,
        wireBytes: v2WireBytes,
        rawBytes: v2Info.raw_bytes,
        expectedCrc: parsed.expected ?? v2Info.crc32_hex.toUpperCase(),
        computedCrc: parsed.computed,
        errorDetail: msg,
        receivedAt: new Date().toISOString().slice(11, 19) + "Z",
        version: v2Info.version,
        sourceCallsign: activePeer,
        sourceLabel: "INGEST FAILED",
      });
    } finally {
      if (!unmountedRef.current) setIngestingLive(false);
    }
  };

  /**
   * Decodes and ingests an external pasted/dropped `.wx2` or base64 `wx_grid_v2` packet.
   */
  const ingestImportedWxV2 = async () => {
    const cleanB64 = importB64.replace(/\s+/g, "").replace(/^data:[^,]+,/, "");
    if (!cleanB64) {
      setImportError("Paste a base64 wire payload or import a .wx2 file first.");
      return;
    }
    const callsign = (importCallsign.trim() || activePeer || "EXT-WX").toUpperCase();
    const freqHz = getActivePeerFreqHz();
    const reqId = ++decodeReqIdRef.current;
    setImportError(null);
    setImportBusy(true);
    triggerTxBurst(`RX IMPORT ${callsign}`, "RV0", 1450, "RX");

    setWxV2State((prev) => ({
      ...prev,
      status: "decoding",
      wireB64: cleanB64,
      errorDetail: null,
      flipInfo: null,
    }));

    try {
      const res = await api.ingestWxPacket({
        wire_b64: cleanB64,
        from_callsign: callsign,
        freq_hz: freqHz,
        mode: "WX_V2 IMPORT",
        snr_db: 11.4,
      });
      if (unmountedRef.current || reqId !== decodeReqIdRef.current) return;
      const { wb, rb, tx4k, ratio, crc } = populateVerifiedWxV2FromIngest(
        res,
        `IMPORTED FROM ${res.packet.from_callsign}`,
        true
      );
      const qthGrid = res.decoded.qth?.grid || "—";
      const frame = appendFrame(
        "RX",
        res.packet.from_callsign,
        "WX_GRID_V2",
        "MCS 6",
        rb,
        wb,
        "RV0",
        `EXTERNAL WX_GRID_V2 IMPORT → WEATHER STATION\nSender: ${res.packet.from_callsign}\nQTH: ${qthGrid} (${res.decoded.qth?.icao || "—"})\nWire: ${wb} B / Raw: ${rb} B (${ratio.toFixed(1)}x) · ${tx4k.toFixed(2)}s @ 4.07k\nCRC-32: 0x${crc}\n\nwire_b64:\n${cleanB64}`,
        res.packet.snr_db ?? 11.4,
        { crc32: crc, ok: true, ratio }
      );
      pushMsg(
        "RX",
        res.packet.from_callsign,
        `[WX_GRID_V2 IMPORT] Decoded ${wb} B external packet for QTH ${qthGrid} — Loaded into Weather Station`,
        `#${frame.seq} · 0x${crc}`,
        true
      );
      onLoadHfRxDashboard?.(res.dashboard);
    } catch (err) {
      if (unmountedRef.current || reqId !== decodeReqIdRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      const parsed = parseCrcMismatch(msg);
      setImportError(msg);
      setWxV2State({
        ...INITIAL_WXV2_STATE,
        status: "rejected",
        wireB64: cleanB64,
        expectedCrc: parsed.expected,
        computedCrc: parsed.computed,
        errorDetail: msg,
        receivedAt: new Date().toISOString().slice(11, 19) + "Z",
        sourceCallsign: callsign,
        sourceLabel: "IMPORT REJECTED",
      });
    } finally {
      if (!unmountedRef.current) setImportBusy(false);
    }
  };

  const handleWx2File = async (file: File | null | undefined) => {
    if (!file) return;
    setImportError(null);
    try {
      const b64 = await extractWireB64FromFile(file);
      if (unmountedRef.current) return;
      setImportB64(b64);
      setImportOpen(true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!unmountedRef.current) setImportError(`File import error: ${msg}`);
    }
  };

  /**
   * Simulates receiving a real local-GFS `wx_grid_v2` HF broadcast from a remote station preset.
   */
  const simulateRemotePeer = async (p: PeerPreset) => {
    if (simPeerBusy) return;
    setStreamTab("wxv2");
    setSimPeerBusy(p.preset);
    const reqId = ++decodeReqIdRef.current;
    triggerTxBurst(`RX ${p.callsign}`, "RV0", 1600, "RX");
    setWxV2State((prev) => ({
      ...prev,
      status: "decoding",
      errorDetail: null,
      flipInfo: null,
      sourceCallsign: p.callsign,
      sourceLabel: `REMOTE HF PEER · ${p.label}`,
    }));

    try {
      const res = await api.simulateHfPeer({ preset: p.preset });
      if (unmountedRef.current || reqId !== decodeReqIdRef.current) return;
      const { wb, rb, tx4k, ratio, crc } = populateVerifiedWxV2FromIngest(
        res,
        `REMOTE PEER · ${res.packet.station_name || p.label}`,
        false
      );
      const qthGrid = res.decoded.qth?.grid || "—";
      const freqMHz = ((res.packet.freq_hz || 7074000) / 1e6).toFixed(3);
      const frame = appendFrame(
        "RX",
        res.packet.from_callsign,
        "WX_GRID_V2",
        "MCS 6",
        rb,
        wb,
        "RV0",
        `REMOTE HF BROADCAST RX\nStation: ${res.packet.from_callsign} — ${res.packet.station_name}\nFreq: ${freqMHz} MHz · SNR +${(res.packet.snr_db ?? 11.8).toFixed(1)} dB\nQTH: ${qthGrid} (${res.decoded.qth.lat.toFixed(2)}, ${res.decoded.qth.lon.toFixed(2)})\nWire: ${wb} B / Raw: ${rb} B (${ratio.toFixed(1)}x) · ${tx4k.toFixed(2)}s @ 4.07k\nCRC-32: 0x${crc}\n\nwire_b64:\n${res.packet.wire_b64}`,
        res.packet.snr_db ?? 11.8,
        { crc32: crc, ok: true, ratio }
      );
      pushMsg(
        "RX",
        res.packet.from_callsign,
        `[WX_GRID_V2] Remote broadcast RX from ${res.packet.station_name} (${qthGrid}) — ${wb} B wire (${ratio.toFixed(1)}x) · Ready to load into Weather Station`,
        `#${frame.seq} · ${freqMHz} MHz · 0x${crc}`,
        true
      );
    } catch (err) {
      if (unmountedRef.current || reqId !== decodeReqIdRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      setWxV2State({
        ...INITIAL_WXV2_STATE,
        status: "rejected",
        errorDetail: `Remote peer RX (${p.label}) failed: ${msg}`,
        receivedAt: new Date().toISOString().slice(11, 19) + "Z",
        sourceCallsign: p.callsign,
        sourceLabel: `REMOTE PEER FAILED · ${p.label}`,
      });
    } finally {
      if (!unmountedRef.current) setSimPeerBusy(null);
    }
  };

  /**
   * 1-Click loads the currently decoded verified packet into the main Weather Station offline.
   * Uses cached `loadedDashboard` when available, otherwise ingests via `api.ingestWxPacket`.
   */
  const loadCurrentDecodedIntoWxStation = async () => {
    if (wxV2State.status !== "verified" || !wxV2State.wireB64) return;
    if (wxV2State.loadedDashboard) {
      onLoadHfRxDashboard?.(wxV2State.loadedDashboard);
      setWxV2State((prev) => ({ ...prev, loadedIntoWx: true }));
      pushMsg(
        "SYS",
        "WX-STATION",
        `Loaded ${wxV2State.sourceCallsign || activePeer} (${wxV2State.decoded?.qth.grid || "—"}) packet into main Weather Station offline.`,
        `0x${(wxV2State.expectedCrc || "").toUpperCase()}`,
        true
      );
      return;
    }
    setIngestingLive(true);
    try {
      const call = wxV2State.sourceCallsign || activePeer;
      const freqHz = getActivePeerFreqHz();
      const res = await api.ingestWxPacket({
        wire_b64: wxV2State.wireB64,
        from_callsign: call,
        freq_hz: freqHz,
        mode: "FIREBALL MCS 6",
        snr_db: 12.1,
      });
      if (unmountedRef.current) return;
      populateVerifiedWxV2FromIngest(
        res,
        wxV2State.sourceLabel || "LOADED TO WX STATION",
        true
      );
      onLoadHfRxDashboard?.(res.dashboard);
    } catch (err) {
      if (unmountedRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      setWxV2State((prev) => ({ ...prev, errorDetail: msg }));
    } finally {
      if (!unmountedRef.current) setIngestingLive(false);
    }
  };

  // Sync Saildocs default box when QTH location changes
  useEffect(() => {
    if (lastWinlinkLocIdRef.current !== location.id) {
      lastWinlinkLocIdRef.current = location.id;
      const box = qthBoxFromLocation(location.lat, location.lon);
      setGribLatMin(String(box.latMin));
      setGribLatMax(String(box.latMax));
      setGribLonMin(String(box.lonMin));
      setGribLonMax(String(box.lonMax));
    }
  }, [location.id, location.lat, location.lon]);

  const useQthBox = () => {
    const box = qthBoxFromLocation(location.lat, location.lon);
    setGribLatMin(String(box.latMin));
    setGribLatMax(String(box.latMax));
    setGribLonMin(String(box.lonMin));
    setGribLonMax(String(box.lonMax));
  };

  const toggleGribHour = (h: number) => {
    setGribHours((prev) => {
      if (prev.includes(h)) {
        if (prev.length <= 1) return prev;
        return prev.filter((x) => x !== h);
      }
      return [...prev, h].sort((a, b) => a - b);
    });
  };

  const toggleGribField = (f: string) => {
    setGribFields((prev) => {
      if (prev.includes(f)) {
        if (prev.length <= 1) return prev;
        return prev.filter((x) => x !== f);
      }
      return [...prev, f];
    });
  };

  // Debounced live Saildocs estimate on Winlink tab
  useEffect(() => {
    if (streamTab !== "winlink") return;
    const latMin = parseFloat(gribLatMin);
    const latMax = parseFloat(gribLatMax);
    const lonMin = parseFloat(gribLonMin);
    const lonMax = parseFloat(gribLonMax);
    if (![latMin, latMax, lonMin, lonMax].every((v) => Number.isFinite(v))) {
      setSaildocsEstError("Enter valid numeric latitude and longitude bounds.");
      return;
    }
    const reqId = ++saildocsReqIdRef.current;
    setSaildocsEstError(null);
    const tid = window.setTimeout(async () => {
      try {
        const res = await api.saildocsEstimate({
          lat_min: latMin,
          lat_max: latMax,
          lon_min: lonMin,
          lon_max: lonMax,
          res_deg: gribRes,
          hours: gribHours,
          fields: gribFields,
        });
        if (unmountedRef.current || reqId !== saildocsReqIdRef.current) return;
        setSaildocsEst(res as unknown as SaildocsEstimate);
        setSaildocsEstError(null);
      } catch (err) {
        if (unmountedRef.current || reqId !== saildocsReqIdRef.current) return;
        setSaildocsEstError(err instanceof Error ? err.message : String(err));
      }
    }, 240);
    return () => window.clearTimeout(tid);
  }, [streamTab, gribLatMin, gribLatMax, gribLonMin, gribLonMax, gribRes, gribHours, gribFields]);

  const handleCopySaildocs = async () => {
    const cmd = saildocsEst?.saildocs_cmd;
    if (!cmd) return;
    const ok = await copyTextToClipboard(cmd);
    if (ok && !unmountedRef.current) {
      setSaildocsCopied(true);
      if (saildocsCopyTimerRef.current != null) window.clearTimeout(saildocsCopyTimerRef.current);
      saildocsCopyTimerRef.current = window.setTimeout(() => {
        saildocsCopyTimerRef.current = null;
        if (!unmountedRef.current) setSaildocsCopied(false);
      }, 2000);
    }
  };

  const txWinlinkGribRequest = async () => {
    const latMin = parseFloat(gribLatMin);
    const latMax = parseFloat(gribLatMax);
    const lonMin = parseFloat(gribLonMin);
    const lonMax = parseFloat(gribLonMax);
    if (![latMin, latMax, lonMin, lonMax].every((v) => Number.isFinite(v))) {
      setGribError("Enter valid numeric bounding-box coordinates.");
      return;
    }
    setGribBusy(true);
    setGribError(null);
    setGribLoaded(false);
    const cmdPreview =
      saildocsEst?.saildocs_cmd ||
      `send gfs:${latMin},${latMax},${lonMin},${lonMax}|${gribRes},${gribRes}|${gribHours.join(",")}|${gribFields.join(",")}`;
    triggerTxBurst("TX GRIB REQ", "RV0", 900, "TX");

    try {
      const txFrame = appendFrame(
        "TX",
        activePeer,
        "WINLINK_REQ",
        "MCS 4",
        byteLen(cmdPreview),
        Math.max(18, Math.round(byteLen(cmdPreview) * 0.65)),
        "RV0",
        `TO: query@saildocs.com\nSUBJECT: GRIB\n\n${cmdPreview}`,
        11.9
      );
      pushMsg(
        "TX",
        config.callsign,
        `[SAILDOCS REQ] ${cmdPreview}`,
        `#${txFrame.seq} · TO ${activePeer} · FHR ${gribHours[0] ?? 0}h`,
        true
      );
      setTxCount((c) => c + 1);

      const res = await api.winlinkGribRequest({
        lat_min: latMin,
        lat_max: latMax,
        lon_min: lonMin,
        lon_max: lonMax,
        res_deg: gribRes,
        hours: gribHours,
        fields: gribFields,
        fhr: gribHours[0] ?? 0,
        from_callsign: activePeer,
        ingest: true,
      });
      if (unmountedRef.current) return;

      const v2 = res.v2_binary;
      const wb = v2.wire_bytes ?? v2.compressed_bytes;
      const rb = v2.raw_bytes;
      const crc = v2.crc32_hex.toUpperCase();
      const rxTime = new Date().toISOString().slice(11, 19) + "Z";

      triggerTxBurst(`RX WX_V2 ${wb}B`, "RV0", 1400, "RX");

      const rxFrame = appendFrame(
        "RX",
        res.packet?.from_callsign || activePeer,
        "WX_GRID_V2",
        "MCS 6",
        rb,
        wb,
        "RV0",
        `SAILDOCS / GFS GRIB RESPONSE\nQuery: ${res.saildocs_cmd}\nBounds: ${res.bounds.lat_min}..${res.bounds.lat_max}, ${res.bounds.lon_min}..${res.bounds.lon_max}\nWire: ${wb} B / Raw: ${rb} B (${v2.compression_ratio.toFixed(1)}x) · ${v2.tx_time_s_4kbps.toFixed(2)}s @ 4.07k\nCRC-32: 0x${crc}\n\nwire_b64:\n${v2.wire_b64}`,
        res.packet?.snr_db ?? 12.4,
        { crc32: crc, ok: true, ratio: v2.compression_ratio }
      );
      pushMsg(
        "RX",
        res.packet?.from_callsign || activePeer,
        `[SAILDOCS RX] Received GFS box ${res.bounds.lat_min.toFixed(1)}..${res.bounds.lat_max.toFixed(1)}, ${res.bounds.lon_min.toFixed(1)}..${res.bounds.lon_max.toFixed(1)} — ${wb} B wire (${v2.compression_ratio.toFixed(1)}x) · Ready to load`,
        `#${rxFrame.seq} · 0x${crc} · ${v2.tx_time_s_4kbps.toFixed(2)}s @ 4k`,
        true
      );
      setGribResult({
        saildocs_cmd: res.saildocs_cmd,
        v2_binary: v2,
        packet: res.packet,
        dashboard: res.dashboard,
        bounds: res.bounds,
        receivedAt: rxTime,
        fromCallsign: res.packet?.from_callsign || activePeer,
      });
    } catch (err) {
      if (unmountedRef.current) return;
      setGribError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!unmountedRef.current) setGribBusy(false);
    }
  };

  const loadGribResultIntoWxStation = () => {
    if (!gribResult?.dashboard) return;
    onLoadHfRxDashboard?.(gribResult.dashboard);
    setGribLoaded(true);
    pushMsg(
      "SYS",
      "WX-STATION",
      `Loaded Saildocs GFS box (${gribResult.bounds.lat_min.toFixed(1)}..${gribResult.bounds.lat_max.toFixed(1)}, ${gribResult.bounds.lon_min.toFixed(1)}..${gribResult.bounds.lon_max.toFixed(1)}) into Weather Station offline.`,
      `0x${gribResult.v2_binary.crc32_hex.toUpperCase()}`,
      true
    );
  };

  const openGribResultInWxV2 = async () => {
    if (!gribResult?.v2_binary?.wire_b64) return;
    setStreamTab("wxv2");
    const reqId = ++decodeReqIdRef.current;
    const wireB64 = gribResult.v2_binary.wire_b64;
    const wb = gribResult.v2_binary.wire_bytes ?? gribResult.v2_binary.compressed_bytes;
    const rb = gribResult.v2_binary.raw_bytes;
    const crc = gribResult.v2_binary.crc32_hex.toUpperCase();
    setWxV2State({
      ...INITIAL_WXV2_STATE,
      status: "decoding",
      wireB64,
      wireBytes: wb,
      rawBytes: rb,
      expectedCrc: crc,
      sourceCallsign: gribResult.fromCallsign,
      sourceLabel: "SAILDOCS GRIB RX",
      loadedDashboard: gribResult.dashboard ?? null,
      loadedIntoWx: gribLoaded,
    });
    try {
      const decoded = await api.decodeWxGridV2(wireB64);
      if (unmountedRef.current || reqId !== decodeReqIdRef.current) return;
      setWxV2State({
        status: "verified",
        decoded,
        wireB64,
        wireBytes: decoded.wire_bytes ?? wb,
        rawBytes: decoded.raw_bytes ?? rb,
        txTime4k: gribResult.v2_binary.tx_time_s_4kbps,
        txTime1200: gribResult.v2_binary.tx_time_s_1200bps,
        ratio: gribResult.v2_binary.compression_ratio,
        expectedCrc: crc,
        computedCrc: (decoded.crc32_hex || crc).toUpperCase(),
        errorDetail: null,
        flipInfo: null,
        receivedAt: gribResult.receivedAt,
        version: decoded.version,
        sourceCallsign: gribResult.fromCallsign,
        sourceLabel: "SAILDOCS GRIB RX",
        loadedDashboard: gribResult.dashboard ?? null,
        loadedIntoWx: gribLoaded,
      });
    } catch (err) {
      if (unmountedRef.current || reqId !== decodeReqIdRef.current) return;
      setWxV2State((prev) => ({
        ...prev,
        status: "rejected",
        errorDetail: err instanceof Error ? err.message : String(err),
      }));
    }
  };

  const loadWinlinkCatalog = async () => {
    setWlCatalogLoading(true);
    setWlCatalogError(null);
    try {
      const res = await api.winlinkCatalog();
      if (unmountedRef.current) return;
      setWlCatalog(res.products ?? []);
      wlCatalogLoadedRef.current = true;
    } catch (err) {
      if (unmountedRef.current) return;
      setWlCatalogError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!unmountedRef.current) setWlCatalogLoading(false);
    }
  };

  useEffect(() => {
    if (streamTab === "winlink" && !wlCatalogLoadedRef.current && !wlCatalogLoading) {
      void loadWinlinkCatalog();
    }
  }, [streamTab]);

  const openWinlinkProduct = async (productId: string, refresh = false) => {
    const reqId = ++wlProductReqIdRef.current;
    setWlSelectedId(productId);
    setWlProductLoading(true);
    setWlProductCopied(false);
    try {
      const prod = await api.winlinkProduct(productId, refresh);
      if (unmountedRef.current || reqId !== wlProductReqIdRef.current) return;
      setWlProduct(prod);
      if (prod.ok) {
        setWlCatalog((prev) =>
          prev.map((item) =>
            item.id === prod.id
              ? { ...item, cached: true, cached_at: prod.fetched_at || item.cached_at }
              : item
          )
        );
      }
    } catch (err) {
      if (unmountedRef.current || reqId !== wlProductReqIdRef.current) return;
      setWlProduct({
        ok: false,
        id: productId,
        title: productId,
        region: "",
        category: "",
        error: err instanceof Error ? err.message : String(err),
        body: "",
      });
    } finally {
      if (!unmountedRef.current && reqId === wlProductReqIdRef.current) {
        setWlProductLoading(false);
      }
    }
  };

  const handleCopyWinlinkProduct = async () => {
    if (!wlProduct?.body) return;
    const ok = await copyTextToClipboard(wlProduct.body);
    if (ok && !unmountedRef.current) {
      setWlProductCopied(true);
      if (wlCopyTimerRef.current != null) window.clearTimeout(wlCopyTimerRef.current);
      wlCopyTimerRef.current = window.setTimeout(() => {
        wlCopyTimerRef.current = null;
        if (!unmountedRef.current) setWlProductCopied(false);
      }, 2000);
    }
  };

  const sendPosBeacon = () => {
    const text = `DE ${config.callsign} QTH ${location.grid} (${location.lat.toFixed(4)}, ${location.lon.toFixed(4)}) SIGNAL LAB WX NODE`;
    const rawBytes = byteLen(text);
    const l4Bytes = 24;
    const frame = appendFrame(
      "TX",
      "BEACON",
      "POS BEACON",
      "MCS 3",
      rawBytes,
      l4Bytes,
      "RV0",
      text,
      12.4 + Math.random() * 0.8
    );
    pushMsg("TX", config.callsign, text, `#${frame.seq} · BEACON 24B · 0x${frame.crc32}`, true);
    triggerTxBurst(`BEACON #${frame.seq}`, "RV0", 1100);
    setTxCount((c) => c + 1);
  };

  const sendLinkProbe = () => {
    const text = `LINK PROBE ${config.callsign} -> ${activePeer} SC-FDE CH-EST`;
    const snr = 11.2 + Math.random() * 1.4;
    const frame = appendFrame("SYS", activePeer, "LINK PROBE", "MCS 4", 16, 16, "RV0", text, snr);
    pushMsg(
      "SYS",
      "FIREBALL-TNC",
      `LINK PROBE SENT → SNR +${frame.snrDb.toFixed(1)} dB · DOPPLER +0.28 Hz · 0x${frame.crc32}`,
      `#${frame.seq} · PROBE OK`,
      true
    );
    triggerTxBurst("PROBE", "RV0", 900);
  };

  const handleClearLog = () => {
    if (!clearArmed) {
      setClearArmed(true);
      if (clearArmTimerRef.current != null) {
        window.clearTimeout(clearArmTimerRef.current);
      }
      clearArmTimerRef.current = window.setTimeout(() => {
        clearArmTimerRef.current = null;
        if (!unmountedRef.current) setClearArmed(false);
      }, 3200);
      return;
    }
    if (clearArmTimerRef.current != null) {
      window.clearTimeout(clearArmTimerRef.current);
      clearArmTimerRef.current = null;
    }
    setClearArmed(false);
    setMessages([]);
    setFrames([]);
    setDirFilter("ALL");
    setSearchQuery("");
  };

  // Cumulative HARQ distribution + real CRC error stats
  const linkStats = useMemo(() => {
    let rv0 = 11;
    let rv1 = 1;
    let rv2 = 0;
    let rv0Count = 0;
    let rv1Count = 0;
    let rv2Count = 0;
    let errCount = 0;
    for (const f of frames) {
      if (f.rv === "RV0") {
        rv0 += 1;
        rv0Count += 1;
      } else if (f.rv === "RV1") {
        rv1 += 1;
        rv1Count += 1;
      } else {
        rv2 += 1;
        rv2Count += 1;
      }
      if (!f.ok) errCount += 1;
    }
    const tot = Math.max(1, rv0 + rv1 + rv2);
    return {
      rv0Pct: Math.round((rv0 / tot) * 100),
      rv1Pct: Math.round((rv1 / tot) * 100),
      rv2Pct: rv2 === 0 ? 0 : Math.round((rv2 / tot) * 100),
      rv0Count,
      rv1Count,
      rv2Count,
      errCount,
      blerPct: frames.length > 0 ? (errCount / frames.length) * 100 : 0,
    };
  }, [frames]);

  // Propagation status summary for top center strip
  const propStrip = useMemo(() => {
    const sw = dashboard?.space_weather;
    if (!sw) {
      return {
        label: "SYNCING",
        glyph: "●",
        tone: "info" as const,
        mufMhz: null as number | null,
        kp: null as number | null,
        sfi: null as number | null,
        bestBand: null as { band: string; freq_mhz: number; now: string; tone: "ok" | "warn" | "err" } | null,
      };
    }
    const kp = sw.kp;
    const gScale = sw.scales?.G || "";
    const stormG = /^G[2-5]/.test(gScale);
    const hasAlert = (sw.storm_alerts?.length ?? 0) > 0;
    let label: "NOMINAL" | "DISTURBED" | "STORM" = "NOMINAL";
    let glyph = "●";
    let tone: "ok" | "warn" | "err" = "ok";
    if (kp >= 5 || stormG) {
      label = "STORM";
      glyph = "✕";
      tone = "err";
    } else if (kp >= 4 || hasAlert) {
      label = "DISTURBED";
      glyph = "▲";
      tone = "warn";
    }

    const bands = sw.propagation?.bands ?? [];
    const okBands = bands.filter((b) => b.tone === "ok").sort((a, b) => b.freq_mhz - a.freq_mhz);
    const warnBands = bands.filter((b) => b.tone === "warn").sort((a, b) => b.freq_mhz - a.freq_mhz);
    const bestBand = okBands[0] ?? warnBands[0] ?? bands[0] ?? null;

    return {
      label,
      glyph,
      tone,
      mufMhz: sw.propagation?.muf_mhz ?? null,
      kp,
      sfi: Math.round(sw.sfi),
      bestBand,
    };
  }, [dashboard?.space_weather]);

  // Peer stats from live session frames
  const peerMetaMap = useMemo(() => {
    const map = new Map<string, { lastTs: string; totalBytes: number; count: number; lastErr: boolean }>();
    for (const f of frames) {
      const prev = map.get(f.peer);
      if (!prev) {
        map.set(f.peer, {
          lastTs: f.ts,
          totalBytes: f.l4Bytes,
          count: 1,
          lastErr: !f.ok,
        });
      } else {
        prev.totalBytes += f.l4Bytes;
        prev.count += 1;
      }
    }
    return map;
  }, [frames]);

  const activeContact = useMemo(
    () => contacts.find((c) => c.callsign === activePeer) ?? contacts[0] ?? null,
    [contacts, activePeer]
  );

  // Filtered Session messages & ARQ frames
  const normalizedQuery = searchQuery.trim().toLowerCase();

  const filteredMessages = useMemo(() => {
    return messages.filter((m) => {
      if (dirFilter !== "ALL" && m.dir !== dirFilter) return false;
      if (!normalizedQuery) return true;
      return (
        m.from.toLowerCase().includes(normalizedQuery) ||
        m.text.toLowerCase().includes(normalizedQuery) ||
        m.meta.toLowerCase().includes(normalizedQuery) ||
        m.dir.toLowerCase().includes(normalizedQuery)
      );
    });
  }, [messages, dirFilter, normalizedQuery]);

  const filteredFrames = useMemo(() => {
    return frames.filter((f) => {
      if (dirFilter !== "ALL" && f.dir !== dirFilter) return false;
      if (!normalizedQuery) return true;
      return (
        f.peer.toLowerCase().includes(normalizedQuery) ||
        f.label.toLowerCase().includes(normalizedQuery) ||
        f.mcs.toLowerCase().includes(normalizedQuery) ||
        f.crc32.toLowerCase().includes(normalizedQuery) ||
        f.rv.toLowerCase().includes(normalizedQuery) ||
        f.dir.toLowerCase().includes(normalizedQuery) ||
        `#${f.seq}`.includes(normalizedQuery) ||
        f.payload.toLowerCase().includes(normalizedQuery)
      );
    });
  }, [frames, dirFilter, normalizedQuery]);

  const hexDump = useMemo(() => {
    if (streamTab !== "hex") return "";
    if (hexSource === "v2" && v2Info?.wire_b64) {
      try {
        const bytes = base64ToBytes(v2Info.wire_b64);
        return `// LIVE WX_GRID_V2 BINARY WIRE FRAME (${bytes.length} B, CRC32 0x${v2Info.crc32_hex.toUpperCase()}, FIRST 256 B)\n${formatBytesHexDump(bytes, 256)}`;
      } catch {
        return "// Unable to decode v2_binary wire_b64";
      }
    }
    if (bundle) {
      return `// LIVE WX_BUNDLE_V1 JSON HEX + ASCII DUMP (FIRST 256 B)\n${formatHexDump(JSON.stringify(bundle.bundle), 256)}`;
    }
    return "(No WX bundle payload loaded yet)";
  }, [bundle, v2Info, streamTab, hexSource]);

  // Tier byte budget breakdown for `wx_grid_v2`
  const tierBudget = useMemo(() => {
    const tb = v2Info?.tier_bytes;
    if (!tb || !v2Info) return null;
    const headerObs = tb.header_obs ?? 0;
    const alerts = tb.alerts ?? 0;
    const f48 = tb.forecast_48h ?? 0;
    const synoptic = tb.synoptic_grid ?? 0;
    const total = Math.max(1, headerObs + alerts + f48 + synoptic);
    return {
      total,
      rawBytes: v2Info.raw_bytes,
      wireBytes: v2Info.wire_bytes ?? v2Info.compressed_bytes,
      segments: [
        { key: "Header+Obs", bytes: headerObs, pct: Math.round((headerObs / total) * 100), color: "var(--accent)" },
        ...(alerts > 0
          ? [{ key: "Alerts", bytes: alerts, pct: Math.round((alerts / total) * 100), color: "var(--err)" }]
          : []),
        { key: "48h Fcst", bytes: f48, pct: Math.round((f48 / total) * 100), color: "var(--ok)" },
        { key: "Synoptic Grid", bytes: synoptic, pct: Math.max(0, 100 - Math.round((headerObs / total) * 100) - Math.round((f48 / total) * 100) - (alerts > 0 ? Math.round((alerts / total) * 100) : 0)), color: "var(--warn)" },
      ],
    };
  }, [v2Info]);

  const effRatio = bundle?.metrics.effective_ratio ?? 9.4;
  const activePeerStats = activeContact ? peerMetaMap.get(activeContact.callsign) : undefined;
  const latestBulletin = bulletins[0] ?? null;

  const inspectContact = (c: CommsContact) => {
    const st = peerMetaMap.get(c.callsign);
    onInspectPayload(
      `PEER LINK — ${c.callsign}`,
      `Callsign: ${c.callsign}\nFrequency: ${(c.freq_hz / 1e6).toFixed(4)} MHz\nMode: ${c.mode}\nStatus: ${c.status}\nFrames this session: ${st?.count ?? 0}\nTotal L4 bytes: ${st?.totalBytes ?? 0} B\nLast frame UTC: ${st?.lastTs ?? "—"}\nLocal QTH: ${location.name} (${location.grid})`
    );
  };

  // Helper to read decoded Tier 1 fields safely
  const decodedCur = (wxV2State.decoded?.current ?? null) as Record<string, unknown> | null;
  const decodedSw = (wxV2State.decoded?.space_weather ?? null) as Record<string, unknown> | null;
  const decodedBands = (decodedSw?.bands ?? null) as Record<string, string> | null;
  const decodedAlerts = wxV2State.decoded?.alerts ?? [];
  const decodedF48 = wxV2State.decoded?.forecast_48h ?? [];
  const decodedSyn = wxV2State.decoded?.synoptic ?? null;
  const decodedMarine =
    ((wxV2State.decoded as (WxGridV2Decoded & { marine?: DecodedMarine | null }) | null)
      ?.marine) ?? null;

  const filteredWlCatalog = useMemo(() => {
    if (wlCategory === "ALL") return wlCatalog;
    return wlCatalog.filter((item) => item.category.toUpperCase() === wlCategory);
  }, [wlCatalog, wlCategory]);

  const wlCachedCount = useMemo(
    () => wlCatalog.filter((item) => item.cached).length,
    [wlCatalog]
  );

  const gribAirtime = useMemo(() => {
    if (!saildocsEst) return null;
    const at = saildocsEst.airtime;
    return {
      fireballV2: at?.fireball_mcs6_4070bps?.v2_s ?? saildocsEst.tx_time_s_4kbps,
      fireballGrib: at?.fireball_mcs6_4070bps?.grib_s ?? saildocsEst.grib_tx_time_s_4kbps ?? null,
      varaV2: at?.vara_hf_2400bps?.v2_s ?? saildocsEst.tx_time_s_2400bps,
      varaGrib: at?.vara_hf_2400bps?.grib_s ?? saildocsEst.grib_tx_time_s_2400bps ?? null,
      robustV2: at?.robust_mcs2_1200bps?.v2_s ?? saildocsEst.tx_time_s_1200bps,
      robustGrib: at?.robust_mcs2_1200bps?.grib_s ?? saildocsEst.grib_tx_time_s_1200bps ?? null,
    };
  }, [saildocsEst]);

  return (
    <div className="grid-3col">
      {/* LEFT RAIL: Station Directory + Live Weather Mailbox + TX Presets */}
      <div className="col-stack">
        <div className="panel" style={{ flex: "0 0 auto", maxHeight: "42%" }}>
          <div className="panel-head">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <Radio size={11} />
              STATION DIRECTORY
            </span>
            <span className="pill warn">▲ SIM LINK</span>
          </div>
          <div className="panel-body tight">
            {contacts.map((c) => {
              const st = peerMetaMap.get(c.callsign);
              const isActive = activePeer === c.callsign;
              const statusGlyph = c.tone === "ok" ? "●" : c.tone === "info" ? "◆" : "▲";
              return (
                <div
                  key={c.callsign}
                  className={`list-row ${isActive ? "active" : ""}`}
                  style={{ padding: "5px 6px", marginBottom: 3 }}
                  onClick={() => setActivePeer(c.callsign)}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div className="list-title" style={{ fontSize: 11, display: "flex", alignItems: "center", gap: 5 }}>
                      <span>{c.callsign}</span>
                      {isActive && (
                        <span style={{ fontSize: 8.5, color: "var(--accent)", fontWeight: 700 }}>
                          ● ACTIVE
                        </span>
                      )}
                    </div>
                    <div className="list-sub" style={{ fontSize: 9.5 }}>
                      {(c.freq_hz / 1e6).toFixed(3)} MHz · {c.mode}
                    </div>
                    <div className="list-sub" style={{ fontSize: 8.5, color: "var(--text-mute)" }}>
                      {st ? `${st.lastTs} · ${st.totalBytes} B · ${st.count} frm` : "No frames yet"}
                    </div>
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 3, flexShrink: 0 }}>
                    <span className={`pill ${c.tone === "ok" ? "ok" : c.tone === "info" ? "info" : ""}`} style={{ fontSize: 9, padding: "0 4px" }}>
                      {statusGlyph} {c.status}
                    </span>
                    <button
                      type="button"
                      title={`Inspect ${c.callsign} link details`}
                      className="bracket-btn"
                      style={{ padding: "0 4px", fontSize: 8.5, lineHeight: 1.4 }}
                      onClick={(e) => {
                        e.stopPropagation();
                        inspectContact(c);
                      }}
                    >
                      <Eye size={9} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <div className="panel" style={{ flex: "1 1 0%", minHeight: 110 }}>
          <div className="panel-head">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <Mail size={11} />
              WX MAILBOX
            </span>
            <span className="pill ok">● {bulletins.length} LIVE</span>
          </div>
          <div className="panel-body tight">
            <div className="kv-row">
              <span className="kv-label">Sent / Outbox</span>
              <span className="kv-val">{txCount} / 0</span>
            </div>
            <div style={{ marginTop: 6, fontSize: 9.5, color: "var(--text-dim)", marginBottom: 4, letterSpacing: "0.05em" }}>
              LIVE GENERATED BULLETINS
            </div>
            {bulletins.map((b) => {
              const bBytes = byteLen(b.body);
              return (
                <div
                  key={b.id}
                  className="list-row"
                  onClick={() => onInspectPayload(b.title, b.body)}
                  title="Click to inspect full bulletin payload"
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div className="list-title" style={{ fontSize: 10.5 }}>
                      {b.title}
                    </div>
                    <div className="list-sub" style={{ fontSize: 9 }}>
                      {b.from} · {formatUtcTimestamp(b.timestamp)} · {bBytes} B
                    </div>
                  </div>
                  <span className="pill info" style={{ fontSize: 9, flexShrink: 0 }}>
                    READ
                  </span>
                </div>
              );
            })}
          </div>
        </div>

        <div className="panel" style={{ flex: "0 0 auto" }}>
          <div className="panel-head">
            <span>QUICK TX COMMANDS</span>
            {v2WireBytes != null && (
              <span style={{ fontSize: 9, color: "var(--warn)", fontWeight: 700 }}>
                V2 {v2WireBytes}B
              </span>
            )}
          </div>
          <div className="panel-body tight" style={{ display: "flex", flexDirection: "column", gap: 5 }}>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 5 }}>
              <button className="btn-primary" onClick={sendWxBundle} title="Send simulated Fireball L4 WX_BUNDLE_V1 frame">
                SEND WX BUNDLE
              </button>
              <button
                className="btn-primary"
                onClick={txAndDecodeWxV2}
                disabled={!v2Info?.wire_b64}
                title={
                  v2Info
                    ? `Transmit & decode real wx_grid_v2 binary frame (${v2WireBytes} B wire, ${v2Info.tx_time_s_4kbps}s @ MCS 6)`
                    : "Waiting for live wx_grid_v2 binary payload"
                }
                style={{
                  background: "var(--warn-bg)",
                  borderColor: "var(--warn)",
                  color: "var(--warn)",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 4,
                  opacity: v2Info?.wire_b64 ? 1 : 0.55,
                  cursor: v2Info?.wire_b64 ? "pointer" : "not-allowed",
                }}
              >
                <Zap size={11} />
                TX WX_V2 BIN
              </button>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 4 }}>
              <button className="btn-ghost" style={{ padding: "3px 5px", fontSize: 10 }} onClick={sendPosBeacon}>
                BEACON
              </button>
              <button className="btn-ghost" style={{ padding: "3px 5px", fontSize: 10 }} onClick={sendLinkProbe}>
                PROBE
              </button>
              <button
                className="btn-ghost"
                style={{ padding: "3px 5px", fontSize: 10 }}
                onClick={() =>
                  bundle &&
                  onInspectPayload("WX_BUNDLE_V1 PAYLOAD", JSON.stringify(bundle, null, 2))
                }
              >
                INSPECT
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* CENTER STAGE: Propagation Strip + Live Message Stream / Decoder + Constellation & HARQ */}
      <div className="col-stack">
        {/* Live HF Path & Propagation Status Strip */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: "4px 10px",
            padding: "4px 9px",
            background: "var(--bar)",
            border: `1px solid ${
              propStrip.tone === "err"
                ? "var(--err)"
                : propStrip.tone === "warn"
                ? "var(--warn)"
                : "var(--border)"
            }`,
            borderRadius: "var(--radius)",
            fontSize: 10.5,
            flexShrink: 0,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span className={`pill ${propStrip.tone}`} style={{ fontSize: 9.5, padding: "1px 6px" }}>
              {propStrip.glyph} {propStrip.label}
            </span>
            <span style={{ color: "var(--text-dim)" }}>
              MUF{" "}
              <strong style={{ color: "var(--text-value)" }}>
                {propStrip.mufMhz != null ? `${propStrip.mufMhz.toFixed(1)} MHz` : "—"}
              </strong>
            </span>
            <span style={{ color: "var(--text-dim)" }}>
              Kp{" "}
              <strong
                style={{
                  color:
                    propStrip.kp == null
                      ? "var(--text-value)"
                      : propStrip.kp >= 5
                      ? "var(--err)"
                      : propStrip.kp >= 4
                      ? "var(--warn)"
                      : "var(--ok)",
                }}
              >
                {propStrip.kp != null ? propStrip.kp.toFixed(1) : "—"}
              </strong>
            </span>
            {propStrip.sfi != null && (
              <span style={{ color: "var(--text-dim)" }}>
                SFI <strong style={{ color: "var(--text-value)" }}>{propStrip.sfi}</strong>
              </span>
            )}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <span style={{ color: "var(--text-dim)" }}>
              BEST BAND{" "}
              <strong
                style={{
                  color:
                    propStrip.bestBand?.tone === "ok"
                      ? "var(--ok)"
                      : propStrip.bestBand?.tone === "warn"
                      ? "var(--warn)"
                      : "var(--text-value)",
                }}
              >
                {propStrip.bestBand
                  ? `${propStrip.bestBand.band} (${propStrip.bestBand.freq_mhz} MHz · ${propStrip.bestBand.now})`
                  : "—"}
              </strong>
            </span>
            <span style={{ color: "var(--text-dim)" }}>
              QTH <strong style={{ color: "var(--accent)" }}>{location.grid}</strong>
            </span>
          </div>
        </div>

        {/* Center Main Panel: Session / Packets / Hex / WX_V2 Decoder / Winlink / Saildocs */}
        <div className="panel" style={{ flex: 1.65 }}>
          <div className="panel-head" style={{ flexWrap: "wrap", gap: "4px 6px" }}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
              {streamTab === "wxv2" ? (
                <Binary size={11} />
              ) : streamTab === "winlink" ? (
                <Globe size={11} />
              ) : (
                <Terminal size={11} />
              )}
              {streamTab === "wxv2"
                ? "WX_GRID_V2 OFFLINE RECEIVER RECONSTRUCTOR"
                : streamTab === "winlink"
                ? "WINLINK / SAILDOCS HF WX COMPOSER & CATALOG"
                : `LIVE STREAM — ${activePeer}`}
            </span>
            <div className="bracket-bar" style={{ flexWrap: "wrap" }}>
              <button
                className={`bracket-btn ${streamTab === "session" ? "active" : ""}`}
                onClick={() => setStreamTab("session")}
              >
                [Session]
              </button>
              <button
                className={`bracket-btn ${streamTab === "packets" ? "active" : ""}`}
                onClick={() => setStreamTab("packets")}
              >
                [Packets ({frames.length})]
              </button>
              <button
                className={`bracket-btn ${streamTab === "hex" ? "active" : ""}`}
                onClick={() => setStreamTab("hex")}
              >
                [Hex]
              </button>
              <button
                className={`bracket-btn ${streamTab === "wxv2" ? "ok-active" : ""}`}
                style={
                  streamTab !== "wxv2" && wxV2State.status === "rejected"
                    ? { borderColor: "var(--err)", color: "var(--err)" }
                    : streamTab !== "wxv2" && v2Info?.wire_b64
                    ? { borderColor: "var(--warn)", color: "var(--warn)" }
                    : undefined
                }
                onClick={() => setStreamTab("wxv2")}
              >
                [WX_V2 DECODER]
              </button>
              <button
                className={`bracket-btn ${streamTab === "winlink" ? "active" : ""}`}
                style={
                  streamTab !== "winlink"
                    ? { borderColor: "var(--accent)", color: "var(--accent)" }
                    : undefined
                }
                onClick={() => setStreamTab("winlink")}
              >
                [WINLINK / SAILDOCS]
              </button>
            </div>
          </div>

          <div className="panel-body tight" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {/* Search + Direction Filter Bar (Session & Packets tabs) */}
            {(streamTab === "session" || streamTab === "packets") && (
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  flexWrap: "wrap",
                  paddingBottom: 5,
                  borderBottom: "1px solid var(--border)",
                  flexShrink: 0,
                }}
              >
                <div className="bracket-bar" role="group" aria-label="Filter by direction">
                  {(
                    [
                      { key: "ALL", label: "ALL" },
                      { key: "TX", label: "▲ TX" },
                      { key: "RX", label: "▼ RX" },
                      { key: "SYS", label: "◆ SYS" },
                    ] as { key: DirFilter; label: string }[]
                  ).map((f) => (
                    <button
                      key={f.key}
                      className={`bracket-btn ${dirFilter === f.key ? "active" : ""}`}
                      style={{ fontSize: 9.5, padding: "1.5px 5px" }}
                      onClick={() => setDirFilter(f.key)}
                    >
                      [{f.label}]
                    </button>
                  ))}
                </div>

                <div style={{ position: "relative", flex: "1 1 160px", minWidth: 130, maxWidth: 280 }}>
                  <Search
                    size={11}
                    style={{
                      position: "absolute",
                      left: 6,
                      top: "50%",
                      transform: "translateY(-50%)",
                      color: "var(--text-dim)",
                      pointerEvents: "none",
                    }}
                  />
                  <input
                    className="input-field"
                    style={{ padding: "2.5px 22px 2.5px 22px", fontSize: 10.5 }}
                    placeholder={
                      streamTab === "packets"
                        ? "Filter peer, label, CRC, MCS…"
                        : "Filter text, callsign, meta…"
                    }
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      aria-label="Clear filter text"
                      onClick={() => setSearchQuery("")}
                      style={{
                        position: "absolute",
                        right: 4,
                        top: "50%",
                        transform: "translateY(-50%)",
                        background: "transparent",
                        border: "none",
                        color: "var(--text-dim)",
                        cursor: "pointer",
                        padding: 1,
                        display: "inline-flex",
                      }}
                    >
                      <X size={11} />
                    </button>
                  )}
                </div>

                {(dirFilter !== "ALL" || normalizedQuery) && (
                  <span style={{ fontSize: 9.5, color: "var(--accent)", whiteSpace: "nowrap" }}>
                    {streamTab === "packets"
                      ? `${filteredFrames.length}/${frames.length}`
                      : `${filteredMessages.length}/${messages.length}`}
                  </span>
                )}

                {/* Destructive/reset action clearly muted and separated on far right */}
                <button
                  type="button"
                  onClick={handleClearLog}
                  title="Clear session stream & packet table (click twice to confirm)"
                  style={{
                    marginLeft: "auto",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                    background: clearArmed ? "var(--err-bg)" : "transparent",
                    border: `1px ${clearArmed ? "solid var(--err)" : "dashed var(--border)"}`,
                    color: clearArmed ? "#ffd0cc" : "var(--text-mute)",
                    fontFamily: "var(--font-mono)",
                    fontSize: 9.5,
                    fontWeight: clearArmed ? 700 : 500,
                    padding: "2px 7px",
                    borderRadius: "var(--radius-btn)",
                    cursor: "pointer",
                    whiteSpace: "nowrap",
                  }}
                >
                  <Trash2 size={10} />
                  {clearArmed ? "CONFIRM CLEAR?" : "CLEAR LOG"}
                </button>
              </div>
            )}

            {/* Main Stream Content Area */}
            <div style={{ flex: 1, minHeight: 0, overflowY: "auto", display: "flex", flexDirection: "column", gap: 6 }}>
              {streamTab === "hex" ? (
                <>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, flexShrink: 0 }}>
                    <div className="bracket-bar">
                      <button
                        className={`bracket-btn ${hexSource === "v2" ? "active" : ""}`}
                        style={{ fontSize: 9.5 }}
                        onClick={() => setHexSource("v2")}
                      >
                        [WX_GRID_V2 WIRE ({v2WireBytes ?? 0} B)]
                      </button>
                      <button
                        className={`bracket-btn ${hexSource === "v1" ? "active" : ""}`}
                        style={{ fontSize: 9.5 }}
                        onClick={() => setHexSource("v1")}
                      >
                        [WX_BUNDLE_V1 JSON]
                      </button>
                    </div>
                    <button
                      className="btn-ghost"
                      style={{ fontSize: 9.5, padding: "2px 7px", display: "inline-flex", alignItems: "center", gap: 4 }}
                      onClick={() =>
                        onInspectPayload(
                          hexSource === "v2" ? "WX_GRID_V2 WIRE BASE64" : "WX_BUNDLE_V1 JSON",
                          hexSource === "v2"
                            ? v2Info?.wire_b64 ?? "(none)"
                            : JSON.stringify(bundle?.bundle ?? {}, null, 2)
                        )
                      }
                    >
                      <FileCode2 size={10} />
                      FULL INSPECT
                    </button>
                  </div>
                  <pre className="code-pre" style={{ flex: 1, fontSize: 10.5, lineHeight: 1.45 }}>
                    {hexDump}
                  </pre>
                </>
              ) : streamTab === "wxv2" ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
                  {/* Decoder Action Controls */}
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      flexWrap: "wrap",
                      gap: 6,
                      padding: "5px 7px",
                      background: "var(--panel-alt)",
                      border: "1px solid var(--border)",
                      borderRadius: "var(--radius-btn)",
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <button
                        className="btn-primary"
                        onClick={txAndDecodeWxV2}
                        disabled={!v2Info?.wire_b64 || wxV2State.status === "decoding"}
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 5,
                          fontSize: 10.5,
                          padding: "4px 9px",
                          background: "var(--ok-bg)",
                          borderColor: "var(--ok)",
                          color: "var(--ok)",
                        }}
                      >
                        <Zap size={11} />
                        {wxV2State.status === "decoding"
                          ? "DECODING…"
                          : wxV2State.status === "rejected"
                          ? "RE-TX CLEAN PACKET"
                          : "DECODE LIVE PACKET"}
                      </button>

                      <button
                        className="btn-primary"
                        onClick={ingestAndLoadLiveWxV2}
                        disabled={!v2Info?.wire_b64 || wxV2State.status === "decoding" || ingestingLive}
                        title="Ingest the live wx_grid_v2 wire packet into the off-grid RX store and immediately drive the Weather Station offline"
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 5,
                          fontSize: 10.5,
                          padding: "4px 9px",
                          background: "var(--sel-bg)",
                          borderColor: "var(--accent)",
                          color: "var(--text-value)",
                          fontWeight: 700,
                        }}
                      >
                        <Download size={11} />
                        {ingestingLive ? "INGESTING…" : "INGEST & LOAD INTO WEATHER STATION"}
                      </button>

                      <button
                        className="btn-ghost"
                        onClick={simulateCorruptWxV2}
                        disabled={!v2Info?.wire_b64 || wxV2State.status === "decoding"}
                        title="Flips 1 bit in the base64 wire frame and runs the real backend decoder to prove IEEE 802.3 CRC-32 rejection"
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 5,
                          fontSize: 10.5,
                          padding: "4px 9px",
                          borderColor: "var(--err)",
                          color: "#ffd0cc",
                          background: "var(--err-bg)",
                        }}
                      >
                        <AlertTriangle size={11} />
                        SIMULATE 1-BIT RF CORRUPTION
                      </button>
                    </div>

                    <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
                      {wxV2State.decoded && (
                        <button
                          className="bracket-btn"
                          style={{ fontSize: 9.5 }}
                          onClick={() =>
                            onInspectPayload(
                              `WX_GRID_V2 DECODED JSON (0x${wxV2State.decoded?.crc32_hex})`,
                              JSON.stringify(wxV2State.decoded, null, 2)
                            )
                          }
                        >
                          [JSON]
                        </button>
                      )}
                      {v2Info?.wire_b64 && (
                        <button
                          className="bracket-btn"
                          style={{ fontSize: 9.5 }}
                          onClick={() =>
                            onInspectPayload(
                              `WX_GRID_V2 WIRE PAYLOAD (${v2WireBytes} B)`,
                              `Version: v${v2Info.version}\nRaw bytes: ${v2Info.raw_bytes} B\nWire bytes: ${v2WireBytes} B (${v2Info.compression_ratio}x)\nCRC-32: 0x${v2Info.crc32_hex.toUpperCase()}\nTX @ 4.07 kbps: ${v2Info.tx_time_s_4kbps}s\nTX @ 1200 bps: ${v2Info.tx_time_s_1200bps}s\nGrid dims: ${v2Info.grid_dims[0]}x${v2Info.grid_dims[1]}\n\nbase64:\n${v2Info.wire_b64}`
                            )
                          }
                        >
                          [WIRE B64]
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Simulate Remote HF Peer Broadcast Quick Strip */}
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      flexWrap: "wrap",
                      gap: 5,
                      padding: "5px 7px",
                      background: "var(--bg)",
                      border: "1px solid var(--border)",
                      borderRadius: "var(--radius-btn)",
                    }}
                  >
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 4,
                        fontSize: 9.2,
                        fontWeight: 700,
                        color: "var(--text-head)",
                        letterSpacing: "0.05em",
                        marginRight: 4,
                        whiteSpace: "nowrap",
                      }}
                    >
                      <Radio size={10} color="var(--accent)" />
                      SIMULATE REMOTE HF PEER RX:
                    </span>
                    {REMOTE_PEER_PRESETS.map((p) => {
                      const isBusy = simPeerBusy === p.preset;
                      return (
                        <button
                          key={p.preset}
                          type="button"
                          className="bracket-btn"
                          disabled={simPeerBusy != null}
                          onClick={() => simulateRemotePeer(p)}
                          title={`Simulate receiving a real local-GFS wx_grid_v2 broadcast from ${p.label}`}
                          style={{
                            fontSize: 9.2,
                            padding: "2px 6px",
                            borderColor: isBusy ? "var(--accent)" : undefined,
                            color: isBusy ? "var(--accent)" : undefined,
                            background: isBusy ? "var(--sel-bg)" : undefined,
                            opacity: simPeerBusy != null && !isBusy ? 0.55 : 1,
                          }}
                        >
                          {isBusy ? `RX ${p.callsign}…` : p.label}
                        </button>
                      );
                    })}
                  </div>

                  {/* Collapsible Paste Base64 / Import .wx2 Packet */}
                  <div
                    style={{
                      background: "var(--panel-alt)",
                      border: `1px solid ${importDragOver ? "var(--accent)" : "var(--border)"}`,
                      borderRadius: "var(--radius-btn)",
                      overflow: "hidden",
                    }}
                    onDragOver={(e) => {
                      e.preventDefault();
                      setImportDragOver(true);
                    }}
                    onDragLeave={() => setImportDragOver(false)}
                    onDrop={(e) => {
                      e.preventDefault();
                      setImportDragOver(false);
                      const f = e.dataTransfer.files?.[0];
                      void handleWx2File(f);
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => setImportOpen((o) => !o)}
                      style={{
                        width: "100%",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 6,
                        padding: "4.5px 8px",
                        background: "transparent",
                        border: "none",
                        color: "var(--text-soft)",
                        fontFamily: "var(--font-mono)",
                        fontSize: 9.5,
                        fontWeight: 700,
                        letterSpacing: "0.05em",
                        cursor: "pointer",
                        textAlign: "left",
                      }}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                        {importOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                        <Upload size={10} color="var(--accent)" />
                        PASTE BASE64 / IMPORT .WX2 PACKET
                      </span>
                      <span style={{ fontSize: 8.8, color: "var(--text-dim)", fontWeight: 500 }}>
                        {importB64.trim()
                          ? `${importB64.replace(/\s+/g, "").length} chars staged`
                          : "Drop .wx2 or paste wire_b64"}
                      </span>
                    </button>

                    {importOpen && (
                      <div
                        style={{
                          padding: "6px 8px 8px",
                          borderTop: "1px solid var(--border)",
                          display: "flex",
                          flexDirection: "column",
                          gap: 6,
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <label style={{ fontSize: 9.2, color: "var(--text-dim)", display: "inline-flex", alignItems: "center", gap: 4 }}>
                            CALLSIGN
                            <input
                              className="input-field"
                              style={{ width: 110, padding: "2px 6px", fontSize: 10 }}
                              placeholder={activePeer}
                              value={importCallsign}
                              onChange={(e) => setImportCallsign(e.target.value)}
                            />
                          </label>

                          <input
                            ref={wx2FileInputRef}
                            type="file"
                            accept=".wx2,.b64,.txt,application/octet-stream"
                            style={{ display: "none" }}
                            onChange={(e) => {
                              const f = e.target.files?.[0];
                              e.target.value = "";
                              void handleWx2File(f);
                            }}
                          />
                          <button
                            type="button"
                            className="btn-ghost"
                            style={{ fontSize: 9.5, padding: "3px 8px", display: "inline-flex", alignItems: "center", gap: 4 }}
                            onClick={() => wx2FileInputRef.current?.click()}
                          >
                            <Upload size={10} />
                            UPLOAD .WX2
                          </button>

                          {importB64 && (
                            <button
                              type="button"
                              className="bracket-btn"
                              style={{ fontSize: 9 }}
                              onClick={() => {
                                setImportB64("");
                                setImportError(null);
                              }}
                            >
                              [CLEAR]
                            </button>
                          )}

                          <button
                            type="button"
                            className="btn-primary"
                            disabled={importBusy || !importB64.trim()}
                            onClick={ingestImportedWxV2}
                            style={{
                              marginLeft: "auto",
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 4,
                              fontSize: 10,
                              padding: "3px 10px",
                              background: "var(--ok-bg)",
                              borderColor: "var(--ok)",
                              color: "var(--ok)",
                            }}
                          >
                            <Download size={10} />
                            {importBusy ? "DECODING…" : "DECODE & LOAD"}
                          </button>
                        </div>

                        <textarea
                          className="input-field"
                          rows={2}
                          style={{
                            width: "100%",
                            fontSize: 9.5,
                            fontFamily: "var(--font-mono)",
                            resize: "vertical",
                            lineHeight: 1.35,
                          }}
                          placeholder="Paste external station wx_grid_v2 base64 payload (or drop a .wx2 file anywhere on this box)…"
                          value={importB64}
                          onChange={(e) => {
                            setImportB64(e.target.value);
                            if (importError) setImportError(null);
                          }}
                        />

                        {importError && (
                          <div style={{ fontSize: 9.5, color: "#ff9b95" }}>
                            ✕ {importError}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Verified / Rejected / Idle Status Banner */}
                  {wxV2State.status === "verified" && wxV2State.decoded && (
                    <div
                      role="status"
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        flexWrap: "wrap",
                        gap: 8,
                        padding: "7px 10px",
                        borderRadius: "var(--radius-btn)",
                        background: "var(--ok-bg)",
                        border: "1px solid var(--ok)",
                        borderLeft: "4px solid var(--ok)",
                        color: "var(--text-value)",
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0, flex: "1 1 240px" }}>
                        <ShieldCheck size={16} color="var(--ok)" style={{ flexShrink: 0 }} />
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontWeight: 800, fontSize: 11.2, color: "var(--ok)", letterSpacing: "0.04em" }}>
                            ✓ IEEE 802.3 CRC-32 VERIFIED · 0x{(wxV2State.decoded.crc32_hex || "").toUpperCase()}
                            {wxV2State.sourceCallsign ? ` · ${wxV2State.sourceCallsign}` : ""}
                          </div>
                          <div style={{ fontSize: 9.5, color: "var(--text-soft)" }}>
                            {wxV2State.sourceLabel ? `${wxV2State.sourceLabel} · ` : ""}
                            WX2Z v{wxV2State.decoded.version} @ {wxV2State.receivedAt} ·{" "}
                            {wxV2State.wireBytes} B wire / {wxV2State.rawBytes} B raw (
                            {wxV2State.ratio?.toFixed(1) ?? "—"}x)
                          </div>
                        </div>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <div style={{ textAlign: "right", fontSize: 9.2, color: "var(--text-soft)" }}>
                          <div>
                            4.07k:{" "}
                            <strong style={{ color: "var(--text-value)" }}>
                              {wxV2State.txTime4k?.toFixed(2) ?? "—"}s
                            </strong>
                          </div>
                          <div>
                            1200 bps:{" "}
                            <strong style={{ color: "var(--text-value)" }}>
                              {wxV2State.txTime1200?.toFixed(2) ?? "—"}s
                            </strong>
                          </div>
                        </div>
                        <button
                          type="button"
                          className="btn-primary"
                          disabled={ingestingLive}
                          onClick={loadCurrentDecodedIntoWxStation}
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 4,
                            fontSize: 9.8,
                            padding: "4px 9px",
                            background: wxV2State.loadedIntoWx ? "var(--ok-bg)" : "var(--sel-bg)",
                            borderColor: wxV2State.loadedIntoWx ? "var(--ok)" : "var(--accent)",
                            color: wxV2State.loadedIntoWx ? "var(--ok)" : "var(--text-value)",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {wxV2State.loadedIntoWx ? <CheckCircle2 size={11} /> : <Download size={11} />}
                          {wxV2State.loadedIntoWx
                            ? "LOADED IN WX STATION"
                            : "LOAD INTO WEATHER STATION"}
                        </button>
                      </div>
                    </div>
                  )}

                  {wxV2State.status === "rejected" && (
                    <div
                      role="alert"
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: 6,
                        padding: "8px 10px",
                        borderRadius: "var(--radius-btn)",
                        background: "var(--err-bg)",
                        border: "1px solid var(--err)",
                        borderLeft: "4px solid #ff5c5c",
                        color: "#ffe2df",
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 6 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                          <ShieldAlert size={16} color="#ff857f" style={{ flexShrink: 0 }} />
                          <span style={{ fontWeight: 800, fontSize: 11.5, letterSpacing: "0.04em" }}>
                            ✕ CRC-32 MISMATCH — FRAME REJECTED
                          </span>
                        </div>
                        <span className="pill err" style={{ fontSize: 9 }}>
                          ✕ HARQ NACK → RV1
                        </span>
                      </div>

                      <div
                        style={{
                          display: "grid",
                          gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
                          gap: 6,
                          fontSize: 10,
                          background: "rgba(0,0,0,0.28)",
                          padding: "6px 8px",
                          borderRadius: 3,
                        }}
                      >
                        <div>
                          <span style={{ color: "#ffb8b3" }}>EXPECTED CRC: </span>
                          <strong>0x{wxV2State.expectedCrc ?? "????????"}</strong>
                        </div>
                        <div>
                          <span style={{ color: "#ffb8b3" }}>COMPUTED CRC: </span>
                          <strong style={{ color: "#ff9b95" }}>
                            0x{wxV2State.computedCrc ?? "REJECTED"}
                          </strong>
                        </div>
                        {wxV2State.flipInfo && (
                          <div>
                            <span style={{ color: "#ffb8b3" }}>RF BIT FLIP: </span>
                            <strong>
                              byte #{wxV2State.flipInfo.byteIndex}/{wxV2State.flipInfo.totalBytes - 1} bit{" "}
                              {wxV2State.flipInfo.bit} (0x{wxV2State.flipInfo.origHex}→0x
                              {wxV2State.flipInfo.newHex})
                            </strong>
                          </div>
                        )}
                      </div>

                      <div style={{ fontSize: 9.5, color: "#ffd0cc", wordBreak: "break-word" }}>
                        Backend codec response: {wxV2State.errorDetail}
                      </div>
                      <div style={{ fontSize: 9.5, color: "#ffe2df", opacity: 0.9 }}>
                        Corrupted telemetry was discarded before map/forecast update. Click{" "}
                        <strong>RE-TX CLEAN PACKET</strong> above to retransmit an uncorrupted frame.
                      </div>
                    </div>
                  )}

                  {wxV2State.status === "idle" && (
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        flexWrap: "wrap",
                        gap: 8,
                        padding: "8px 10px",
                        borderRadius: "var(--radius-btn)",
                        background: "var(--sel-bg)",
                        border: "1px dashed var(--border-strong)",
                        fontSize: 10.5,
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                        <Binary size={15} color="var(--accent)" />
                        <div>
                          <div style={{ fontWeight: 700, color: "var(--text-value)" }}>
                            LIVE BINARY FRAME READY ({v2Info ? `${v2WireBytes} B wire · 0x${v2Info.crc32_hex.toUpperCase()}` : "waiting for payload"})
                          </div>
                          <div style={{ fontSize: 9.5, color: "var(--text-soft)" }}>
                            Click <strong>DECODE LIVE PACKET</strong> (or <strong>TX WX_V2 BIN</strong>) to transmit, verify CRC-32, and reconstruct the synoptic field offline.
                          </div>
                        </div>
                      </div>
                      {v2Info && (
                        <span className="pill info">
                          {v2Info.grid_dims[0]}×{v2Info.grid_dims[1]} · ~{v2Info.tx_time_s_4kbps.toFixed(2)}s
                        </span>
                      )}
                    </div>
                  )}

                  {wxV2State.status === "decoding" && (
                    <div
                      style={{
                        padding: "10px",
                        borderRadius: "var(--radius-btn)",
                        background: "var(--warn-bg)",
                        border: "1px solid var(--warn)",
                        color: "var(--warn)",
                        fontSize: 10.5,
                        fontWeight: 700,
                      }}
                    >
                      ▲ DEMODULATING WX2Z FRAME &amp; RUNNING IEEE 802.3 CRC-32 CHECK…
                    </div>
                  )}

                  {/* Tier Byte Budget Bar (shown for matching local v2Info frame) */}
                  {tierBudget &&
                    (wxV2State.status !== "verified" ||
                      !wxV2State.wireB64 ||
                      wxV2State.wireB64 === v2Info?.wire_b64) && (
                    <div
                      style={{
                        background: "var(--panel-alt)",
                        border: "1px solid var(--border)",
                        borderRadius: "var(--radius-btn)",
                        padding: "6px 8px",
                        display: "flex",
                        flexDirection: "column",
                        gap: 4,
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 6, fontSize: 9.5 }}>
                        <span style={{ color: "var(--text-head)", fontWeight: 700, letterSpacing: "0.06em" }}>
                          TIER BYTE BUDGET (UNCOMPRESSED {tierBudget.rawBytes} B → WIRE {tierBudget.wireBytes} B)
                        </span>
                        <span style={{ color: "var(--accent)", fontWeight: 700 }}>
                          {v2Info?.compression_ratio.toFixed(1)}× zlib
                        </span>
                      </div>
                      <div
                        style={{
                          display: "flex",
                          width: "100%",
                          height: 10,
                          borderRadius: 2,
                          overflow: "hidden",
                          background: "var(--meter-weak)",
                          gap: 1,
                        }}
                      >
                        {tierBudget.segments.map((seg) => (
                          <div
                            key={seg.key}
                            title={`${seg.key}: ${seg.bytes} B (${seg.pct}%)`}
                            style={{
                              width: `${Math.max(2, (seg.bytes / tierBudget.total) * 100)}%`,
                              background: seg.color,
                              height: "100%",
                            }}
                          />
                        ))}
                      </div>
                      <div style={{ display: "flex", flexWrap: "wrap", gap: "4px 12px", fontSize: 9.5 }}>
                        {tierBudget.segments.map((seg) => (
                          <span key={seg.key} style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "var(--text-soft)" }}>
                            <span style={{ width: 7, height: 7, borderRadius: 1, background: seg.color, display: "inline-block" }} />
                            {seg.key}: <strong style={{ color: "var(--text-value)" }}>{seg.bytes} B</strong> ({seg.pct}%)
                          </span>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Full Offline Reconstruction (only rendered when CRC-32 passed!) */}
                  {wxV2State.status === "verified" && wxV2State.decoded && (
                    <>
                      {/* Synoptic Heatmap */}
                      {decodedSyn ? (
                        <SynopticHeatmap synoptic={decodedSyn} units={config.units} />
                      ) : (
                        <div
                          style={{
                            padding: 8,
                            background: "var(--panel-alt)",
                            border: "1px dashed var(--border)",
                            borderRadius: "var(--radius-btn)",
                            fontSize: 10,
                            color: "var(--text-dim)",
                          }}
                        >
                          No Tier 3 synoptic grid attached to this frame.
                        </div>
                      )}

                      {/* Tier 1 Reconstructed QTH Obs & Space WX */}
                      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 6 }}>
                        <div
                          style={{
                            background: "var(--panel-alt)",
                            border: "1px solid var(--border)",
                            borderRadius: "var(--radius-btn)",
                            padding: "6px 8px",
                          }}
                        >
                          <div style={{ fontSize: 9.5, fontWeight: 700, color: "var(--accent)", marginBottom: 4, letterSpacing: "0.06em" }}>
                            TIER 1 · RECONSTRUCTED QTH OBS
                          </div>
                          <div className="kv-row">
                            <span className="kv-label">Grid / ICAO</span>
                            <span className="kv-val" style={{ fontSize: 10.5 }}>
                              {wxV2State.decoded.qth.grid || "—"} / {wxV2State.decoded.qth.icao || "—"}
                            </span>
                          </div>
                          <div className="kv-row">
                            <span className="kv-label">Temp / Dewp</span>
                            <span className="kv-val" style={{ fontSize: 10.5 }}>
                              {fmtDecodedTemp(asNum(decodedCur?.temp_c), config.units)} /{" "}
                              {fmtDecodedTemp(asNum(decodedCur?.dewp_c), config.units)}
                            </span>
                          </div>
                          <div className="kv-row">
                            <span className="kv-label">Pressure / 3h</span>
                            <span className="kv-val" style={{ fontSize: 10.5 }}>
                              {fmtBaro(asNum(decodedCur?.baro_hpa), hpaToInHg(asNum(decodedCur?.baro_hpa)), config.units)}
                              {asNum(decodedCur?.baro_trend_3h) != null && (
                                <span style={{ fontSize: 9, color: "var(--text-dim)" }}>
                                  ({(asNum(decodedCur?.baro_trend_3h) ?? 0) >= 0 ? "+" : ""}
                                  {asNum(decodedCur?.baro_trend_3h)?.toFixed(1)})
                                </span>
                              )}
                            </span>
                          </div>
                          <div className="kv-row">
                            <span className="kv-label">Wind / RH</span>
                            <span className="kv-val" style={{ fontSize: 10.5 }}>
                              {fmtDecodedWind(
                                asNum(decodedCur?.wind_dir_deg) != null
                                  ? degToCard(asNum(decodedCur?.wind_dir_deg) as number)
                                  : "—",
                                asNum(decodedCur?.wind_kt),
                                asNum(decodedCur?.gust_kt),
                                config.units
                              )}{" "}
                              · {asNum(decodedCur?.rh) ?? "—"}%
                            </span>
                          </div>
                          <div className="kv-row">
                            <span className="kv-label">Cat / Cond</span>
                            <span className="kv-val" style={{ fontSize: 10.5 }}>
                              <span className="pill info" style={{ fontSize: 8.5, padding: "0 4px" }}>
                                {asStr(decodedCur?.flight_cat) ?? "UNK"}
                              </span>
                              <span>{asStr(decodedCur?.condition_abbr) ?? "—"}</span>
                            </span>
                          </div>
                        </div>

                        <div
                          style={{
                            background: "var(--panel-alt)",
                            border: "1px solid var(--border)",
                            borderRadius: "var(--radius-btn)",
                            padding: "6px 8px",
                          }}
                        >
                          <div style={{ fontSize: 9.5, fontWeight: 700, color: "var(--ok)", marginBottom: 4, letterSpacing: "0.06em" }}>
                            TIER 1 · RECONSTRUCTED SPACE WX
                          </div>
                          <div className="kv-row">
                            <span className="kv-label">SFI / Sunspots</span>
                            <span className="kv-val" style={{ fontSize: 10.5 }}>
                              {asNum(decodedSw?.sfi) ?? "—"} / {asNum(decodedSw?.sunspots) ?? "—"}
                            </span>
                          </div>
                          <div className="kv-row">
                            <span className="kv-label">Kp / A-Index</span>
                            <span className="kv-val" style={{ fontSize: 10.5 }}>
                              {asNum(decodedSw?.kp)?.toFixed(1) ?? "—"} / {asNum(decodedSw?.a_index) ?? "—"}
                            </span>
                          </div>
                          <div className="kv-row">
                            <span className="kv-label">MUF</span>
                            <span className="kv-val" style={{ fontSize: 10.5, color: "var(--accent)" }}>
                              {asNum(decodedSw?.muf_mhz)?.toFixed(1) ?? "—"} MHz
                            </span>
                          </div>
                          <div className="kv-row">
                            <span className="kv-label">Frame UTC</span>
                            <span className="kv-val" style={{ fontSize: 10 }}>
                              {formatUtcTimestamp(wxV2State.decoded.qth.timestamp)}
                            </span>
                          </div>
                          {decodedBands && (
                            <div style={{ display: "flex", flexWrap: "wrap", gap: 3, marginTop: 4 }}>
                              {Object.entries(decodedBands).map(([band, st]) => {
                                const tone = bandToneFromStatus(st);
                                return (
                                  <span
                                    key={band}
                                    className={`pill ${tone}`}
                                    style={{ fontSize: 8.5, padding: "0 4px" }}
                                  >
                                    {band}:{st}
                                  </span>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      </div>

                      {/* Tier 1 Marine Telemetry mini-card (when frame carries marine block) */}
                      {decodedMarine?.available && decodedMarine.current && (() => {
                        const mc = decodedMarine.current;
                        const isMetric = config.units === "metric";
                        const wavePrimary = isMetric
                          ? mc.wave_m != null ? `${mc.wave_m.toFixed(1)} m` : "—"
                          : mc.wave_ft != null ? `${mc.wave_ft.toFixed(1)} ft` : "—";
                        const waveAlt = isMetric
                          ? mc.wave_ft != null ? `${mc.wave_ft.toFixed(1)} ft` : null
                          : mc.wave_m != null ? `${mc.wave_m.toFixed(1)} m` : null;
                        const swellPrimary = isMetric
                          ? mc.swell_m != null ? `${mc.swell_m.toFixed(1)} m` : "—"
                          : mc.swell_ft != null ? `${mc.swell_ft.toFixed(1)} ft` : "—";
                        const swellAlt = isMetric
                          ? mc.swell_ft != null ? `${mc.swell_ft.toFixed(1)} ft` : null
                          : mc.swell_m != null ? `${mc.swell_m.toFixed(1)} m` : null;
                        const swellDir = mc.swell_dir_card || (mc.swell_dir_deg != null ? degToCard(mc.swell_dir_deg) : "—");
                        const sstStr = fmtTemp(mc.sst_f, mc.sst_c, config.units);
                        return (
                          <div
                            style={{
                              background: "var(--panel-alt)",
                              border: "1px solid var(--border)",
                              borderLeft: "3px solid var(--accent)",
                              borderRadius: "var(--radius-btn)",
                              padding: "6px 8px",
                              display: "flex",
                              flexDirection: "column",
                              gap: 4,
                            }}
                          >
                            <div
                              style={{
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "space-between",
                                fontSize: 9.5,
                                fontWeight: 700,
                                color: "var(--accent)",
                                letterSpacing: "0.06em",
                              }}
                            >
                              <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                                <Waves size={11} />
                                MARINE TELEMETRY (WX_V2 BLOCK)
                              </span>
                              <span className="pill info" style={{ fontSize: 8.5, padding: "0 4px" }}>
                                10 B PACKED
                              </span>
                            </div>
                            <div
                              style={{
                                display: "grid",
                                gridTemplateColumns: "repeat(auto-fit, minmax(130px, 1fr))",
                                gap: 6,
                                fontSize: 10,
                              }}
                            >
                              <div style={{ background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 3, padding: "4px 6px" }}>
                                <div style={{ fontSize: 8.6, color: "var(--text-dim)" }}>SIG WAVE HEIGHT</div>
                                <div style={{ fontWeight: 700, color: "var(--text-value)", fontSize: 11.5 }}>
                                  {wavePrimary}
                                  {waveAlt && (
                                    <span style={{ fontSize: 9, color: "var(--text-dim)", fontWeight: 500, marginLeft: 4 }}>
                                      ({waveAlt})
                                    </span>
                                  )}
                                </div>
                              </div>
                              <div style={{ background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 3, padding: "4px 6px" }}>
                                <div style={{ fontSize: 8.6, color: "var(--text-dim)" }}>SWELL · PERIOD · DIR</div>
                                <div style={{ fontWeight: 700, color: "var(--text-value)", fontSize: 10.5 }}>
                                  {swellPrimary}
                                  {swellAlt && <span style={{ fontSize: 8.8, color: "var(--text-dim)", fontWeight: 500 }}> ({swellAlt})</span>}
                                  {" · "}
                                  {mc.swell_period_s != null ? `${mc.swell_period_s.toFixed(1)}s` : "—"}
                                  {" · "}
                                  <span style={{ color: "var(--accent)" }}>{swellDir}</span>
                                </div>
                              </div>
                              <div style={{ background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 3, padding: "4px 6px" }}>
                                <div style={{ fontSize: 8.6, color: "var(--text-dim)" }}>SEA SURFACE TEMP (SST)</div>
                                <div style={{ fontWeight: 700, color: "var(--text-value)", fontSize: 11.5 }}>
                                  {sstStr}
                                  {mc.sst_c != null && mc.sst_f != null && (
                                    <span style={{ fontSize: 9, color: "var(--text-dim)", fontWeight: 500, marginLeft: 4 }}>
                                      ({isMetric ? `${mc.sst_f.toFixed(1)}°F` : `${mc.sst_c.toFixed(1)}°C`})
                                    </span>
                                  )}
                                </div>
                              </div>
                            </div>
                          </div>
                        );
                      })()}

                      {decodedAlerts.length > 0 && (
                        <div
                          style={{
                            display: "flex",
                            flexWrap: "wrap",
                            gap: 4,
                            padding: "5px 7px",
                            borderRadius: "var(--radius-btn)",
                            background: "var(--err-bg)",
                            border: "1px solid var(--err)",
                          }}
                        >
                          <span style={{ fontSize: 9.5, fontWeight: 700, color: "#ffd0cc", marginRight: 4 }}>
                            ▲ RECONSTRUCTED ALERTS ({decodedAlerts.length}):
                          </span>
                          {decodedAlerts.map((a, i) => (
                            <span key={i} className="pill err" style={{ fontSize: 9 }}>
                              {a.severity} · {a.event}
                            </span>
                          ))}
                        </div>
                      )}

                      {/* Tier 2 Reconstructed 48h Forecast Slots */}
                      {decodedF48.length > 0 && (
                        <div
                          style={{
                            background: "var(--panel-alt)",
                            border: "1px solid var(--border)",
                            borderRadius: "var(--radius-btn)",
                            padding: "6px 8px",
                          }}
                        >
                          <div style={{ fontSize: 9.5, fontWeight: 700, color: "var(--ok)", marginBottom: 4, letterSpacing: "0.06em" }}>
                            TIER 2 · RECONSTRUCTED 48H FORECAST ({decodedF48.length} SLOTS)
                          </div>
                          <div style={{ overflowX: "auto" }}>
                            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 10 }}>
                              <thead>
                                <tr style={{ borderBottom: "1px solid var(--border)", color: "var(--text-head)", textAlign: "left" }}>
                                  <th style={{ padding: "2px 5px" }}>Slot</th>
                                  <th style={{ padding: "2px 5px" }}>Cond</th>
                                  <th style={{ padding: "2px 5px" }}>Temp</th>
                                  <th style={{ padding: "2px 5px" }}>Wind</th>
                                  <th style={{ padding: "2px 5px", textAlign: "right" }}>Precip</th>
                                </tr>
                              </thead>
                              <tbody>
                                {decodedF48.map((slot, idx) => {
                                  const rawSlot = slot as unknown as Record<string, unknown>;
                                  const cond = asStr(rawSlot.condition_abbr) ?? asStr(rawSlot.cond_abbr) ?? "—";
                                  const pprob = asNum(rawSlot.precip_prob) ?? 0;
                                  return (
                                    <tr key={idx} style={{ borderBottom: "1px dashed rgba(255,255,255,0.06)" }}>
                                      <td style={{ padding: "2.5px 5px", color: "var(--text-value)", fontWeight: 700 }}>
                                        {slot.label}
                                      </td>
                                      <td style={{ padding: "2.5px 5px", color: "var(--text-soft)" }}>{cond}</td>
                                      <td style={{ padding: "2.5px 5px", color: "var(--text-value)" }}>
                                        {fmtDecodedTemp(slot.temp_c, config.units)}
                                      </td>
                                      <td style={{ padding: "2.5px 5px", color: "var(--text-soft)" }}>
                                        {fmtDecodedWind(slot.wind_dir_card || "—", slot.wind_kt, null, config.units)}
                                      </td>
                                      <td style={{ padding: "2.5px 5px", textAlign: "right", color: pprob >= 40 ? "var(--accent)" : "var(--text-dim)" }}>
                                        {pprob}%
                                      </td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </div>
              ) : streamTab === "winlink" ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  {/* PANEL A: Saildocs / Winlink GRIB Bounding-Box Request Composer */}
                  <div
                    style={{
                      background: "var(--panel-alt)",
                      border: "1px solid var(--border)",
                      borderRadius: "var(--radius-btn)",
                      padding: "7px 9px",
                      display: "flex",
                      flexDirection: "column",
                      gap: 7,
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        flexWrap: "wrap",
                        gap: 6,
                      }}
                    >
                      <span
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 5,
                          fontSize: 10,
                          fontWeight: 700,
                          color: "var(--accent)",
                          letterSpacing: "0.06em",
                        }}
                      >
                        <Globe size={11} />
                        SAILDOCS / WINLINK GRIB REQUEST COMPOSER
                      </span>
                      <button
                        type="button"
                        className="bracket-btn"
                        style={{ fontSize: 9.2, padding: "1.5px 6px" }}
                        onClick={useQthBox}
                        title={`Reset bounding box to ${location.name} ±6° lat / ±8° lon`}
                      >
                        [USE QTH BOX]
                      </button>
                    </div>

                    {/* Bounding Box Inputs */}
                    <div
                      style={{
                        display: "grid",
                        gridTemplateColumns: "repeat(4, minmax(70px, 1fr))",
                        gap: 6,
                      }}
                    >
                      {(
                        [
                          { label: "LAT MIN (°)", value: gribLatMin, setter: setGribLatMin, min: -85, max: 85 },
                          { label: "LAT MAX (°)", value: gribLatMax, setter: setGribLatMax, min: -85, max: 85 },
                          { label: "LON MIN (°)", value: gribLonMin, setter: setGribLonMin, min: -180, max: 180 },
                          { label: "LON MAX (°)", value: gribLonMax, setter: setGribLonMax, min: -180, max: 180 },
                        ] as {
                          label: string;
                          value: string;
                          setter: React.Dispatch<React.SetStateAction<string>>;
                          min: number;
                          max: number;
                        }[]
                      ).map((fld) => (
                        <label
                          key={fld.label}
                          style={{ display: "flex", flexDirection: "column", gap: 2, fontSize: 8.6, color: "var(--text-dim)" }}
                        >
                          {fld.label}
                          <input
                            type="number"
                            step="0.5"
                            min={fld.min}
                            max={fld.max}
                            className="input-field"
                            style={{ padding: "3px 6px", fontSize: 10.5 }}
                            value={fld.value}
                            onChange={(e) => fld.setter(e.target.value)}
                          />
                        </label>
                      ))}
                    </div>

                    {/* Resolution, Hours, and Fields Chips */}
                    <div style={{ display: "flex", flexWrap: "wrap", gap: "6px 14px", alignItems: "center" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
                        <span style={{ fontSize: 8.8, color: "var(--text-dim)", fontWeight: 700, marginRight: 2 }}>
                          RES
                        </span>
                        {SAILDOCS_RES_OPTIONS.map((r) => (
                          <button
                            key={r}
                            type="button"
                            className={`bracket-btn ${gribRes === r ? "active" : ""}`}
                            style={{ fontSize: 9.2, padding: "1.5px 6px" }}
                            onClick={() => setGribRes(r)}
                          >
                            {r.toFixed(r === 0.25 ? 2 : 1)}°
                          </button>
                        ))}
                      </div>

                      <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
                        <span style={{ fontSize: 8.8, color: "var(--text-dim)", fontWeight: 700, marginRight: 2 }}>
                          HOURS
                        </span>
                        {SAILDOCS_HOUR_OPTIONS.map((h) => {
                          const on = gribHours.includes(h);
                          return (
                            <button
                              key={h}
                              type="button"
                              className={`bracket-btn ${on ? "ok-active" : ""}`}
                              style={{ fontSize: 9.2, padding: "1.5px 5.5px" }}
                              onClick={() => toggleGribHour(h)}
                            >
                              +{h}h
                            </button>
                          );
                        })}
                      </div>

                      <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
                        <span style={{ fontSize: 8.8, color: "var(--text-dim)", fontWeight: 700, marginRight: 2 }}>
                          FIELDS
                        </span>
                        {SAILDOCS_FIELD_OPTIONS.map((f) => {
                          const on = gribFields.includes(f);
                          return (
                            <button
                              key={f}
                              type="button"
                              className={`bracket-btn ${on ? "active" : ""}`}
                              style={{ fontSize: 9.2, padding: "1.5px 5.5px" }}
                              onClick={() => toggleGribField(f)}
                            >
                              {f}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    {/* Live Canonical Saildocs Query String */}
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        background: "var(--bg)",
                        border: "1px solid var(--border)",
                        borderRadius: 3,
                        padding: "4px 6px",
                      }}
                    >
                      <code
                        style={{
                          flex: 1,
                          minWidth: 0,
                          fontSize: 10,
                          color: "var(--warn)",
                          overflowX: "auto",
                          whiteSpace: "nowrap",
                          fontFamily: "var(--font-mono)",
                        }}
                      >
                        {saildocsEst?.saildocs_cmd ?? "Calculating Saildocs query…"}
                      </code>
                      <button
                        type="button"
                        className="bracket-btn"
                        disabled={!saildocsEst?.saildocs_cmd}
                        onClick={handleCopySaildocs}
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 4,
                          fontSize: 9,
                          padding: "2px 6px",
                          whiteSpace: "nowrap",
                          borderColor: saildocsCopied ? "var(--ok)" : undefined,
                          color: saildocsCopied ? "var(--ok)" : undefined,
                        }}
                      >
                        {saildocsCopied ? <Check size={10} /> : <Copy size={10} />}
                        {saildocsCopied ? "COPIED ✓" : "COPY QUERY"}
                      </button>
                    </div>

                    {saildocsEstError && (
                      <div style={{ fontSize: 9.2, color: "#ff9b95" }}>
                        ✕ {saildocsEstError}
                      </div>
                    )}

                    {/* Size & Airtime Estimate Matrix */}
                    {saildocsEst && gribAirtime && (
                      <div
                        style={{
                          display: "grid",
                          gridTemplateColumns: "repeat(auto-fit, minmax(120px, 1fr))",
                          gap: 5,
                          fontSize: 9.5,
                        }}
                      >
                        <div style={{ background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 3, padding: "4px 6px" }}>
                          <div style={{ fontSize: 8.3, color: "var(--text-dim)" }}>GRID POINTS</div>
                          <div style={{ fontWeight: 700, color: "var(--text-value)" }}>
                            {saildocsEst.grid_points.toLocaleString()} pts
                            {saildocsEst.ny && saildocsEst.nx && (
                              <span style={{ color: "var(--text-dim)", fontWeight: 500, fontSize: 8.8 }}>
                                {" "}({saildocsEst.ny}×{saildocsEst.nx})
                              </span>
                            )}
                          </div>
                        </div>

                        <div style={{ background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 3, padding: "4px 6px" }}>
                          <div style={{ fontSize: 8.3, color: "var(--text-dim)" }}>GRIB2 → WX_GRID_V2</div>
                          <div style={{ fontWeight: 700, color: "var(--ok)" }}>
                            {fmtBytes(saildocsEst.est_grib_bytes)} → {fmtBytes(saildocsEst.est_wx_grid_v2_bytes)}
                            <span style={{ color: "var(--accent)", fontSize: 8.8 }}>
                              {" "}({saildocsEst.est_compression_ratio.toFixed(1)}×)
                            </span>
                          </div>
                        </div>

                        <div style={{ background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 3, padding: "4px 6px" }}>
                          <div style={{ fontSize: 8.3, color: "var(--text-dim)" }}>FIREBALL MCS 6 (4.07k)</div>
                          <div style={{ fontWeight: 700, color: "var(--text-value)" }}>
                            {fmtDuration(gribAirtime.fireballV2)}
                            {gribAirtime.fireballGrib != null && (
                              <span style={{ color: "var(--text-mute)", fontWeight: 500, fontSize: 8.6 }}>
                                {" "}vs {fmtDuration(gribAirtime.fireballGrib)}
                              </span>
                            )}
                          </div>
                        </div>

                        <div style={{ background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 3, padding: "4px 6px" }}>
                          <div style={{ fontSize: 8.3, color: "var(--text-dim)" }}>VARA HF (2.4k)</div>
                          <div style={{ fontWeight: 700, color: "var(--text-value)" }}>
                            {fmtDuration(gribAirtime.varaV2)}
                            {gribAirtime.varaGrib != null && (
                              <span style={{ color: "var(--text-mute)", fontWeight: 500, fontSize: 8.6 }}>
                                {" "}vs {fmtDuration(gribAirtime.varaGrib)}
                              </span>
                            )}
                          </div>
                        </div>

                        <div style={{ background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 3, padding: "4px 6px" }}>
                          <div style={{ fontSize: 8.3, color: "var(--text-dim)" }}>ROBUST (1.2k)</div>
                          <div style={{ fontWeight: 700, color: "var(--text-value)" }}>
                            {fmtDuration(gribAirtime.robustV2)}
                            {gribAirtime.robustGrib != null && (
                              <span style={{ color: "var(--text-mute)", fontWeight: 500, fontSize: 8.6 }}>
                                {" "}vs {fmtDuration(gribAirtime.robustGrib)}
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                    )}

                    {/* TX Action Row */}
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 6 }}>
                      <button
                        type="button"
                        className="btn-primary"
                        disabled={gribBusy}
                        onClick={txWinlinkGribRequest}
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 5,
                          fontSize: 10.2,
                          padding: "4px 11px",
                          background: "var(--warn-bg)",
                          borderColor: "var(--warn)",
                          color: "var(--warn)",
                          fontWeight: 700,
                        }}
                      >
                        <Zap size={11} />
                        {gribBusy ? "EXCHANGING OVER HF…" : "TX GRIB REQ → RECEIVE & LOAD"}
                      </button>

                      <span style={{ fontSize: 9, color: "var(--text-dim)" }}>
                        Slices local GFS 0.25° · Encodes CRC-32 wx_grid_v2 · Peer {activePeer}
                      </span>
                    </div>

                    {gribError && (
                      <div
                        style={{
                          padding: "5px 8px",
                          borderRadius: 3,
                          background: "var(--err-bg)",
                          border: "1px solid var(--err)",
                          color: "#ffd0cc",
                          fontSize: 9.5,
                        }}
                      >
                        ✕ GRIB Request failed: {gribError}
                      </div>
                    )}

                    {gribResult && (
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          flexWrap: "wrap",
                          gap: 6,
                          padding: "6px 8px",
                          borderRadius: 3,
                          background: "var(--ok-bg)",
                          border: "1px solid var(--ok)",
                          borderLeft: "3px solid var(--ok)",
                        }}
                      >
                        <div style={{ fontSize: 9.5, color: "var(--text-value)" }}>
                          <strong style={{ color: "var(--ok)" }}>
                            ✓ RX WX_GRID_V2 · 0x{gribResult.v2_binary.crc32_hex.toUpperCase()}
                          </strong>{" "}
                          · {gribResult.v2_binary.wire_bytes ?? gribResult.v2_binary.compressed_bytes} B wire /{" "}
                          {gribResult.v2_binary.raw_bytes} B raw ({gribResult.v2_binary.compression_ratio.toFixed(1)}×) ·{" "}
                          {gribResult.v2_binary.tx_time_s_4kbps.toFixed(2)}s @ 4.07k
                        </div>
                        <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
                          <button
                            type="button"
                            className="bracket-btn"
                            style={{ fontSize: 9.2, padding: "2px 6px" }}
                            onClick={openGribResultInWxV2}
                          >
                            [OPEN WX_V2]
                          </button>
                          <button
                            type="button"
                            className="btn-primary"
                            disabled={!gribResult.dashboard}
                            onClick={loadGribResultIntoWxStation}
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 4,
                              fontSize: 9.5,
                              padding: "3px 8px",
                              background: gribLoaded ? "var(--ok-bg)" : "var(--sel-bg)",
                              borderColor: gribLoaded ? "var(--ok)" : "var(--accent)",
                              color: gribLoaded ? "var(--ok)" : "var(--text-value)",
                            }}
                          >
                            {gribLoaded ? <CheckCircle2 size={10} /> : <Download size={10} />}
                            {gribLoaded ? "LOADED" : "LOAD INTO WEATHER STATION"}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* PANEL B: Winlink / NOAA Marine, High Seas, Tropical & Space WX Text Catalog */}
                  <div
                    style={{
                      background: "var(--panel-alt)",
                      border: "1px solid var(--border)",
                      borderRadius: "var(--radius-btn)",
                      padding: "7px 9px",
                      display: "flex",
                      flexDirection: "column",
                      gap: 6,
                      flex: 1,
                      minHeight: 240,
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        flexWrap: "wrap",
                        gap: 6,
                      }}
                    >
                      <span
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 5,
                          fontSize: 10,
                          fontWeight: 700,
                          color: "var(--ok)",
                          letterSpacing: "0.06em",
                        }}
                      >
                        <Mail size={11} />
                        NOAA MARINE / TROPICAL / SPACE WX TEXT CATALOG
                      </span>
                      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        <span className="pill ok" style={{ fontSize: 8.5, padding: "0 5px" }}>
                          {wlCachedCount}/{wlCatalog.length} CACHED
                        </span>
                        <button
                          type="button"
                          className="bracket-btn"
                          style={{ fontSize: 9, padding: "1px 5px", display: "inline-flex", alignItems: "center", gap: 3 }}
                          onClick={loadWinlinkCatalog}
                          disabled={wlCatalogLoading}
                        >
                          <RefreshCw size={9} className={wlCatalogLoading ? "spin" : undefined} />
                          SYNC
                        </button>
                      </div>
                    </div>

                    {/* Category Filter Chips */}
                    <div className="bracket-bar" style={{ flexWrap: "wrap" }}>
                      {WINLINK_CATEGORIES.map((cat) => (
                        <button
                          key={cat}
                          type="button"
                          className={`bracket-btn ${wlCategory === cat ? "active" : ""}`}
                          style={{ fontSize: 9, padding: "1.5px 6px" }}
                          onClick={() => setWlCategory(cat)}
                        >
                          [{cat}]
                        </button>
                      ))}
                    </div>

                    {wlCatalogError && (
                      <div style={{ fontSize: 9.5, color: "#ff9b95" }}>
                        ✕ Failed to load catalog: {wlCatalogError}
                      </div>
                    )}

                    {/* Split Layout: Catalog List + Bulletin Reader */}
                    <div
                      style={{
                        display: "grid",
                        gridTemplateColumns: "minmax(210px, 0.9fr) minmax(260px, 1.3fr)",
                        gap: 7,
                        flex: 1,
                        minHeight: 190,
                      }}
                    >
                      {/* Catalog List */}
                      <div
                        style={{
                          background: "var(--bg)",
                          border: "1px solid var(--border)",
                          borderRadius: 3,
                          padding: 4,
                          overflowY: "auto",
                          maxHeight: 280,
                          display: "flex",
                          flexDirection: "column",
                          gap: 3,
                        }}
                      >
                        {wlCatalogLoading && wlCatalog.length === 0 ? (
                          <div style={{ padding: 10, fontSize: 9.5, color: "var(--text-dim)" }}>
                            Loading NOAA Winlink catalog…
                          </div>
                        ) : filteredWlCatalog.length === 0 ? (
                          <div style={{ padding: 10, fontSize: 9.5, color: "var(--text-dim)" }}>
                            No products in {wlCategory}.
                          </div>
                        ) : (
                          filteredWlCatalog.map((item) => {
                            const active = wlSelectedId === item.id;
                            return (
                              <div
                                key={item.id}
                                className={`list-row ${active ? "active" : ""}`}
                                style={{ padding: "5px 6px", marginBottom: 0, cursor: "pointer" }}
                                onClick={() => void openWinlinkProduct(item.id, false)}
                              >
                                <div style={{ minWidth: 0, flex: 1 }}>
                                  <div className="list-title" style={{ fontSize: 10 }}>
                                    {item.title}
                                  </div>
                                  <div className="list-sub" style={{ fontSize: 8.8, display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap", marginTop: 1 }}>
                                    <span className={`pill ${winlinkCategoryTone(item.category)}`} style={{ fontSize: 7.8, padding: "0 3.5px" }}>
                                      {item.category}
                                    </span>
                                    <span>{item.region}</span>
                                  </div>
                                </div>
                                {item.cached && (
                                  <span
                                    className="pill ok"
                                    style={{ fontSize: 8, padding: "0 4px", flexShrink: 0 }}
                                    title={item.cached_at ? `Cached offline at ${item.cached_at}` : "Cached offline on disk"}
                                  >
                                    CACHED
                                  </span>
                                )}
                              </div>
                            );
                          })
                        )}
                      </div>

                      {/* Bulletin Reader */}
                      <div
                        style={{
                          background: "var(--bg)",
                          border: "1px solid var(--border)",
                          borderRadius: 3,
                          padding: 6,
                          display: "flex",
                          flexDirection: "column",
                          gap: 5,
                          minWidth: 0,
                          maxHeight: 280,
                        }}
                      >
                        {wlProductLoading ? (
                          <div style={{ padding: 14, fontSize: 10, color: "var(--accent)", display: "flex", alignItems: "center", gap: 6 }}>
                            <RefreshCw size={12} className="spin" />
                            Fetching NOAA bulletin…
                          </div>
                        ) : !wlProduct ? (
                          <div style={{ padding: 14, fontSize: 10, color: "var(--text-dim)" }}>
                            Select any NOAA High Seas, Offshore, Tropical, or Space WX product on the left to inspect its bulletin text, zlib compression ratio, and HF modem airtime.
                          </div>
                        ) : (
                          <>
                            <div
                              style={{
                                display: "flex",
                                alignItems: "flex-start",
                                justifyContent: "space-between",
                                flexWrap: "wrap",
                                gap: 5,
                                borderBottom: "1px solid var(--border)",
                                paddingBottom: 4,
                              }}
                            >
                              <div style={{ minWidth: 0, flex: 1 }}>
                                <div style={{ fontSize: 10.5, fontWeight: 700, color: "var(--text-value)", display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
                                  <span>{wlProduct.title}</span>
                                  {wlProduct.ok && (
                                    <span
                                      className={`pill ${wlProduct.from_cache ? "warn" : "ok"}`}
                                      style={{ fontSize: 8, padding: "0 4px" }}
                                    >
                                      {wlProduct.from_cache
                                        ? wlProduct.stale
                                          ? "OFFLINE CACHE · STALE"
                                          : "OFFLINE CACHE"
                                        : "LIVE"}
                                    </span>
                                  )}
                                </div>
                                <div style={{ fontSize: 8.8, color: "var(--text-dim)" }}>
                                  {wlProduct.region}
                                  {wlProduct.fetched_at ? ` · ${formatUtcTimestamp(wlProduct.fetched_at)}` : ""}
                                </div>
                              </div>
                              <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                                <button
                                  type="button"
                                  className="bracket-btn"
                                  style={{ fontSize: 8.8, padding: "1.5px 5px", display: "inline-flex", alignItems: "center", gap: 3 }}
                                  onClick={() => void openWinlinkProduct(wlProduct.id, true)}
                                  title="Force live refresh from NOAA"
                                >
                                  <RefreshCw size={9} />
                                  REFRESH
                                </button>
                                <button
                                  type="button"
                                  className="bracket-btn"
                                  disabled={!wlProduct.body}
                                  style={{
                                    fontSize: 8.8,
                                    padding: "1.5px 5px",
                                    display: "inline-flex",
                                    alignItems: "center",
                                    gap: 3,
                                    borderColor: wlProductCopied ? "var(--ok)" : undefined,
                                    color: wlProductCopied ? "var(--ok)" : undefined,
                                  }}
                                  onClick={handleCopyWinlinkProduct}
                                >
                                  {wlProductCopied ? <Check size={9} /> : <Copy size={9} />}
                                  {wlProductCopied ? "COPIED" : "COPY"}
                                </button>
                                <button
                                  type="button"
                                  className="bracket-btn"
                                  disabled={!wlProduct.body}
                                  style={{ fontSize: 8.8, padding: "1.5px 5px", display: "inline-flex", alignItems: "center", gap: 3 }}
                                  onClick={() =>
                                    wlProduct.body &&
                                    onInspectPayload(
                                      `${wlProduct.title} (${wlProduct.id})`,
                                      wlProduct.body
                                    )
                                  }
                                >
                                  <ExternalLink size={9} />
                                  POP OUT
                                </button>
                              </div>
                            </div>

                            {wlProduct.ok && (
                              <div
                                style={{
                                  display: "flex",
                                  alignItems: "center",
                                  flexWrap: "wrap",
                                  gap: "3px 10px",
                                  fontSize: 9,
                                  color: "var(--text-soft)",
                                  padding: "2px 4px",
                                  background: "var(--panel-alt)",
                                  borderRadius: 2,
                                }}
                              >
                                <span>
                                  <strong style={{ color: "var(--text-value)" }}>
                                    {fmtBytes(wlProduct.raw_bytes)}
                                  </strong>{" "}
                                  →{" "}
                                  <strong style={{ color: "var(--ok)" }}>
                                    {fmtBytes(wlProduct.zlib_bytes)}
                                  </strong>{" "}
                                  ({wlProduct.compression_ratio?.toFixed(2) ?? "—"}×)
                                </span>
                                <span>
                                  4.07k:{" "}
                                  <strong style={{ color: "var(--accent)" }}>
                                    {fmtDuration(wlProduct.tx_time_s_4kbps)}
                                  </strong>
                                </span>
                                <span>
                                  2.4k:{" "}
                                  <strong style={{ color: "var(--text-value)" }}>
                                    {fmtDuration(wlProduct.tx_time_s_2400bps)}
                                  </strong>
                                </span>
                                <span>
                                  1.2k:{" "}
                                  <strong style={{ color: "var(--text-value)" }}>
                                    {fmtDuration(wlProduct.tx_time_s_1200bps)}
                                  </strong>
                                </span>
                              </div>
                            )}

                            {wlProduct.error && (
                              <div style={{ fontSize: 9, color: wlProduct.ok ? "var(--warn)" : "#ff9b95" }}>
                                {wlProduct.ok ? `▲ ${wlProduct.error}` : `✕ ${wlProduct.error}`}
                              </div>
                            )}

                            <pre
                              className="code-pre"
                              style={{
                                flex: 1,
                                minHeight: 80,
                                overflowY: "auto",
                                fontSize: 9.5,
                                lineHeight: 1.4,
                                margin: 0,
                                whiteSpace: "pre-wrap",
                                wordBreak: "break-word",
                              }}
                            >
                              {wlProduct.body || "(No bulletin body available)"}
                            </pre>
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              ) : streamTab === "packets" ? (
                filteredFrames.length === 0 ? (
                  <div style={{ padding: 14, textAlign: "center", color: "var(--text-dim)", fontSize: 10.5 }}>
                    No packets match the current filter.{" "}
                    {(dirFilter !== "ALL" || normalizedQuery) && (
                      <button
                        className="bracket-btn"
                        style={{ marginLeft: 6 }}
                        onClick={() => {
                          setDirFilter("ALL");
                          setSearchQuery("");
                        }}
                      >
                        [RESET FILTERS]
                      </button>
                    )}
                  </div>
                ) : (
                  <div style={{ overflowX: "auto", flex: 1 }}>
                    <table
                      style={{
                        width: "100%",
                        borderCollapse: "collapse",
                        fontSize: 10,
                        fontVariantNumeric: "tabular-nums",
                      }}
                    >
                      <thead>
                        <tr
                          style={{
                            position: "sticky",
                            top: 0,
                            background: "var(--bar)",
                            borderBottom: "1px solid var(--border-strong)",
                            color: "var(--text-head)",
                            textAlign: "left",
                            zIndex: 1,
                          }}
                        >
                          <th style={{ padding: "4px 5px" }}>Seq#</th>
                          <th style={{ padding: "4px 5px" }}>Dir</th>
                          <th style={{ padding: "4px 5px" }}>Label</th>
                          <th style={{ padding: "4px 5px" }}>MCS</th>
                          <th style={{ padding: "4px 5px" }}>Raw→Wire</th>
                          <th style={{ padding: "4px 5px" }}>Ratio</th>
                          <th style={{ padding: "4px 5px" }}>RV</th>
                          <th style={{ padding: "4px 5px" }}>CRC</th>
                          <th style={{ padding: "4px 5px", textAlign: "right" }}>SNR</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredFrames.map((f) => (
                          <tr
                            key={f.seq}
                            title={`${f.ts} · ${f.peer} · ${f.label} — Click to inspect payload`}
                            onClick={() =>
                              onInspectPayload(
                                `ARQ FRAME #${f.seq} (${dirGlyph(f.dir)} · ${f.label})`,
                                `Timestamp: ${f.ts}\nPeer: ${f.peer}\nMCS: ${f.mcs} (${f.rv})\nBytes: ${f.rawBytes} B raw -> ${f.l4Bytes} B wire/L4 (${f.ratio.toFixed(1)}x)\nCRC32: 0x${f.crc32} (${f.ok ? "CRC-OK" : "CRC-ERR"})\nSNR: +${f.snrDb.toFixed(1)} dB\n\nPayload:\n${f.payload}`
                              )
                            }
                            style={{
                              borderBottom: "1px dashed rgba(255,255,255,0.06)",
                              cursor: "pointer",
                              background: !f.ok
                                ? "rgba(248, 81, 73, 0.12)"
                                : f.label === "WX_GRID_V2"
                                ? "rgba(245, 158, 11, 0.1)"
                                : f.dir === "TX"
                                ? "rgba(245, 158, 11, 0.05)"
                                : "transparent",
                            }}
                          >
                            <td style={{ padding: "4px 5px", color: "var(--text-value)", fontWeight: 700 }}>
                              #{f.seq.toString().padStart(2, "0")}
                            </td>
                            <td style={{ padding: "4px 5px" }}>
                              <span
                                className={`pill ${dirTone(f.dir)}`}
                                style={{ fontSize: 8.5, padding: "0px 4px" }}
                              >
                                {dirGlyph(f.dir)}
                              </span>
                            </td>
                            <td
                              style={{
                                padding: "4px 5px",
                                color: !f.ok ? "#ffd0cc" : f.label === "WX_GRID_V2" ? "var(--warn)" : "var(--text-value)",
                                fontWeight: f.label.startsWith("WX_GRID_V2") ? 700 : 500,
                                whiteSpace: "nowrap",
                              }}
                            >
                              {f.label}
                            </td>
                            <td style={{ padding: "4px 5px", color: "var(--text-soft)" }}>{f.mcs}</td>
                            <td style={{ padding: "4px 5px", color: "var(--text-value)", whiteSpace: "nowrap" }}>
                              {f.rawBytes}→{f.l4Bytes}B
                            </td>
                            <td style={{ padding: "4px 5px", color: "var(--accent)", fontWeight: 700 }}>
                              {f.ratio.toFixed(1)}x
                            </td>
                            <td style={{ padding: "4px 5px" }}>
                              <span
                                className={`pill ${f.rv === "RV0" ? "ok" : f.rv === "RV1" ? "warn" : "info"}`}
                                style={{ fontSize: 8.5, padding: "0px 4px" }}
                              >
                                {f.rv}
                              </span>
                            </td>
                            <td style={{ padding: "4px 5px", whiteSpace: "nowrap" }}>
                              <span
                                className={`pill ${f.ok ? "ok" : "err"}`}
                                style={{ fontSize: 8.5, padding: "0px 4px" }}
                                title={`CRC-32: 0x${f.crc32}`}
                              >
                                {f.ok ? "✓ CRC-OK" : "✕ CRC-ERR"}
                              </span>
                            </td>
                            <td
                              style={{
                                padding: "4px 5px",
                                textAlign: "right",
                                color: f.snrDb >= 11 ? "var(--ok)" : f.snrDb >= 8.5 ? "var(--warn)" : "var(--err)",
                                fontWeight: 700,
                                whiteSpace: "nowrap",
                              }}
                            >
                              +{f.snrDb.toFixed(1)} dB
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )
              ) : filteredMessages.length === 0 ? (
                <div style={{ padding: 14, textAlign: "center", color: "var(--text-dim)", fontSize: 10.5 }}>
                  No session messages match the current filter.{" "}
                  {(dirFilter !== "ALL" || normalizedQuery) && (
                    <button
                      className="bracket-btn"
                      style={{ marginLeft: 6 }}
                      onClick={() => {
                        setDirFilter("ALL");
                        setSearchQuery("");
                      }}
                    >
                      [RESET FILTERS]
                    </button>
                  )}
                </div>
              ) : (
                filteredMessages.map((m) => (
                  <div
                    key={m.id}
                    style={{
                      padding: "6px 8px",
                      borderRadius: "var(--radius-btn)",
                      background:
                        m.crcOk === false
                          ? "var(--err-bg)"
                          : m.dir === "TX"
                          ? "var(--sel-bg)"
                          : "var(--panel-alt)",
                      border: `1px solid ${
                        m.crcOk === false
                          ? "var(--err)"
                          : m.dir === "TX"
                          ? "var(--sel-border)"
                          : m.dir === "SYS"
                          ? "var(--warn)"
                          : "var(--border)"
                      }`,
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        flexWrap: "wrap",
                        gap: 4,
                        fontSize: 9.5,
                        marginBottom: 2,
                      }}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                        <span className={`pill ${dirTone(m.dir)}`} style={{ fontSize: 8.5, padding: "0 4px" }}>
                          {dirGlyph(m.dir)}
                        </span>
                        <strong style={{ color: m.crcOk === false ? "#ffd0cc" : "var(--text-value)" }}>
                          {m.from}
                        </strong>
                        <span style={{ color: "var(--text-dim)" }}>{m.ts}</span>
                      </span>
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 5, color: "var(--text-dim)" }}>
                        {m.crcOk === true && (
                          <span className="pill ok" style={{ fontSize: 8.5, padding: "0 4px" }}>
                            ✓ CRC-OK
                          </span>
                        )}
                        {m.crcOk === false && (
                          <span className="pill err" style={{ fontSize: 8.5, padding: "0 4px" }}>
                            ✕ CRC-ERR
                          </span>
                        )}
                        <span>{m.meta}</span>
                      </span>
                    </div>
                    <div style={{ color: m.crcOk === false ? "#ffe2df" : "var(--text-value)", fontSize: 11.2 }}>
                      {m.text}
                    </div>
                  </div>
                ))
              )}
            </div>

            {/* Composer Input Row (hidden on Winlink composer tab) */}
            {streamTab !== "winlink" && (
              <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                <input
                  className="input-field"
                  placeholder={`Transmit message to ${activePeer} (Fireball L4 ARQ simulator)…`}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && handleSend()}
                />
                <button
                  className="btn-primary"
                  onClick={handleSend}
                  style={{ display: "inline-flex", alignItems: "center", gap: 4, whiteSpace: "nowrap" }}
                >
                  <Send size={11} />
                  SEND
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Bottom Center: 16-QAM Constellation + HARQ/FEC Timeline */}
        <div style={{ display: "grid", gridTemplateColumns: "0.9fr 1.1fr", gap: 7, flex: 0.78, minHeight: 0, minWidth: 0 }}>
          <div
            className="panel"
            style={{
              borderColor: txBurstActive
                ? txBurstDir === "RX"
                  ? "var(--accent)"
                  : "var(--warn)"
                : undefined,
            }}
          >
            <div className="panel-head">
              <span>16-QAM CONSTELLATION</span>
              <span
                style={{
                  color: txBurstActive
                    ? txBurstDir === "RX"
                      ? "var(--accent)"
                      : "var(--warn)"
                    : "var(--ok)",
                  fontWeight: 700,
                }}
              >
                {txBurstActive
                  ? `${txBurstDir === "RX" ? "▼ RX" : "▲ TX"} · EVM ${evmReadout.toFixed(1)}%`
                  : `● EVM ${evmReadout.toFixed(1)}%`}
              </span>
            </div>
            <div className="panel-body tight" style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <canvas ref={constRef} style={{ width: "100%", flex: 1, minHeight: 82, borderRadius: 3 }} />
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 9.5, color: "var(--text-dim)" }}>
                <span>PHASE ERR: {phaseErr.toFixed(1)}°</span>
                <span>CFO: +0.35 Hz</span>
              </div>
            </div>
          </div>

          <div
            className="panel"
            style={{
              borderColor: txBurstActive
                ? txBurstDir === "RX"
                  ? "var(--accent)"
                  : "var(--warn)"
                : undefined,
            }}
          >
            <div className="panel-head">
              <span>HARQ &amp; LDPC FEC TIMELINE</span>
              {txBurstActive ? (
                <span className={`pill ${txBurstDir === "RX" ? "info" : "warn"}`}>
                  {txBurstDir === "RX" ? "▼" : "▲"} {txBurstLabel}
                </span>
              ) : (
                <span className="pill ok">✓ 2/3 LDPC</span>
              )}
            </div>
            <div className="panel-body tight" style={{ display: "flex", flexDirection: "column", justifyContent: "space-between", gap: 5 }}>
              <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                {[
                  { rv: "RV0" as const, label: "Primary Block (MCS 6 · 16-QAM)", pct: linkStats.rv0Pct, count: linkStats.rv0Count, tone: "ok" },
                  { rv: "RV1" as const, label: "IR Redundancy #1 (Chase Combine)", pct: linkStats.rv1Pct, count: linkStats.rv1Count, tone: "warn" },
                  { rv: "RV2" as const, label: "IR Redundancy #2 (Deep Fade)", pct: linkStats.rv2Pct, count: linkStats.rv2Count, tone: "info" },
                ].map((r) => {
                  const isActiveBurst =
                    txBurstActive &&
                    (r.rv === "RV0" || (txBurstRv === "RV1" && r.rv === "RV1" && txBurstProgress > 42));
                  const fillPct = isActiveBurst
                    ? r.rv === "RV0"
                      ? Math.min(100, txBurstProgress * (txBurstRv === "RV1" ? 1.8 : 1.0))
                      : Math.min(100, (txBurstProgress - 42) * 1.72)
                    : r.pct;
                  const burstCol = txBurstDir === "RX" ? "var(--accent)" : "var(--warn)";
                  return (
                    <div key={r.rv}>
                      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 9.5, marginBottom: 2 }}>
                        <strong style={{ color: isActiveBurst ? burstCol : "var(--text-value)" }}>
                          {r.rv} — {r.label}
                        </strong>
                        <span style={{ color: isActiveBurst ? burstCol : "var(--text-soft)" }}>
                          {isActiveBurst ? `${txBurstDir} ${Math.round(fillPct)}%` : `${r.pct}% (${r.count})`}
                        </span>
                      </div>
                      <div style={{ height: 6.5, background: "var(--meter-weak)", borderRadius: 2, overflow: "hidden" }}>
                        <div
                          style={{
                            width: `${fillPct}%`,
                            height: "100%",
                            background: isActiveBurst
                              ? burstCol
                              : r.tone === "ok"
                              ? "var(--ok)"
                              : r.tone === "warn"
                              ? "var(--warn)"
                              : "var(--accent)",
                            transition: isActiveBurst ? "width 0.08s linear" : "width 0.25s ease",
                          }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
              <div style={{ fontSize: 9.5, color: "var(--text-dim)", borderTop: "1px solid var(--border)", paddingTop: 3 }}>
                TNC HOOKUP: <strong style={{ color: "var(--accent)" }}>127.0.0.1:8300</strong> (Fireball Phase 2)
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* RIGHT RAIL: Link Performance + Fireball/WX_V2 Codec Metrics + Active Peer & Latest Bulletin + Host */}
      <div className="col-stack">
        <div className="panel" style={{ flex: 0.95 }}>
          <div className="panel-head">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <Activity size={11} />
              LINK PERFORMANCE &amp; PHY
            </span>
            <span className="pill info">SC-FDE</span>
          </div>
          <div className="panel-body tight">
            <div className="kv-row">
              <span className="kv-label">Raw PHY Rate</span>
              <span className="kv-val">4.07 kbps</span>
            </div>
            <div
              className="kv-row"
              style={{ alignItems: "center" }}
              title={`Effective Rate (L4) = Raw PHY (4.07 kbps) × Codec Compression Ratio (${effRatio}x) = ${(4.07 * effRatio).toFixed(1)} kbps`}
            >
              <span className="kv-label" style={{ display: "flex", flexDirection: "column", gap: 1 }}>
                <span>Effective Rate (L4)</span>
                <span style={{ fontSize: 8.5, color: "var(--text-mute)" }}>
                  = 4.07k × {effRatio}x ratio
                </span>
              </span>
              <span className="kv-val" style={{ color: "var(--ok)" }}>
                {(4.07 * effRatio).toFixed(1)} kbps
              </span>
            </div>
            <div className="kv-row">
              <span className="kv-label">Doppler / Multipath</span>
              <span className="kv-val">+0.35 Hz · 1.4 ms</span>
            </div>
            <div className="kv-row">
              <span className="kv-label">Block Error Rate</span>
              <span className="kv-val" style={{ color: linkStats.errCount > 0 ? "var(--warn)" : "var(--ok)" }}>
                {linkStats.errCount > 0
                  ? `✕ ${linkStats.blerPct.toFixed(1)}% (${linkStats.errCount} caught)`
                  : "✓ 0.00% (CRC-32)"}
              </span>
            </div>
            <div className="kv-row">
              <span className="kv-label">QRN Denoiser</span>
              <span className="kv-val" style={{ color: "var(--accent)" }}>CNN-4ms [ACTIVE]</span>
            </div>
          </div>
        </div>

        <div className="panel" style={{ flex: 1.05 }}>
          <div className="panel-head">
            <span>AI &amp; BINARY CODEC METRICS</span>
            <button
              className="bracket-btn"
              style={{ fontSize: 9, padding: "0 5px", color: "var(--warn)", borderColor: "var(--warn)" }}
              onClick={() => setStreamTab("wxv2")}
            >
              [WX_V2]
            </button>
          </div>
          <div className="panel-body tight">
            <div className="kv-row">
              <span className="kv-label">WX_V1 JSON → Zlib</span>
              <span className="kv-val" style={{ fontSize: 10.5 }}>
                {bundle?.metrics.compact_json_bytes ?? "—"}→{bundle?.metrics.zlib_bytes ?? "—"} B
              </span>
            </div>
            <div className="kv-row">
              <span className="kv-label">Fireball L4 Est</span>
              <span className="kv-val" style={{ color: "var(--ok)", fontSize: 10.5 }}>
                {bundle?.metrics.fireball_l4_est_bytes ?? "—"} B ({bundle?.metrics.effective_ratio ?? "—"}x)
              </span>
            </div>
            <div className="kv-row">
              <span className="kv-label">WX_V2 Raw → Wire</span>
              <span className="kv-val" style={{ color: "var(--warn)", fontSize: 10.5 }}>
                {v2Info ? `${v2Info.raw_bytes}→${v2WireBytes} B (${v2Info.compression_ratio.toFixed(1)}x)` : "—"}
              </span>
            </div>
            <div className="kv-row">
              <span className="kv-label">WX_V2 Airtime</span>
              <span className="kv-val" style={{ color: "var(--accent)", fontSize: 10.5 }}>
                {v2Info ? `${v2Info.tx_time_s_4kbps.toFixed(2)}s @ 4k` : "—"}
              </span>
            </div>
            <div className="kv-row">
              <span className="kv-label">WX_V2 CRC-32</span>
              <span className="kv-val" style={{ fontSize: 10.5 }}>
                {wxV2State.status === "verified" ? (
                  <span style={{ color: "var(--ok)", display: "inline-flex", alignItems: "center", gap: 3 }}>
                    <CheckCircle2 size={10} /> 0x{wxV2State.decoded?.crc32_hex.toUpperCase()}
                  </span>
                ) : wxV2State.status === "rejected" ? (
                  <span style={{ color: "var(--err)", display: "inline-flex", alignItems: "center", gap: 3 }}>
                    <ShieldAlert size={10} /> REJECTED
                  </span>
                ) : v2Info ? (
                  `0x${v2Info.crc32_hex.toUpperCase()}`
                ) : (
                  "—"
                )}
              </span>
            </div>
          </div>
        </div>

        {/* Polished Active Peer & Latest Bulletin Quick-Inspect Card */}
        <div className="panel" style={{ flex: 0.9 }}>
          <div className="panel-head">
            <span>ACTIVE PEER &amp; BULLETIN</span>
            <span className="pill ok" style={{ fontSize: 8.5, padding: "0 4px" }}>
              1-CLICK
            </span>
          </div>
          <div className="panel-body tight" style={{ display: "flex", flexDirection: "column", gap: 5 }}>
            {activeContact && (
              <div
                className="list-row active"
                style={{ padding: "5px 6px", marginBottom: 0 }}
                onClick={() => inspectContact(activeContact)}
                title="Click to inspect active peer link details"
              >
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="list-title" style={{ fontSize: 10.5 }}>
                    ● {activeContact.callsign} · {(activeContact.freq_hz / 1e6).toFixed(3)} MHz
                  </div>
                  <div className="list-sub" style={{ fontSize: 9 }}>
                    {activeContact.mode} · {activePeerStats ? `${activePeerStats.lastTs} · ${activePeerStats.totalBytes} B` : "Ready"}
                  </div>
                </div>
                <span className="pill info" style={{ fontSize: 8.5, padding: "0 4px" }}>
                  INFO
                </span>
              </div>
            )}

            {latestBulletin && (
              <div
                className="list-row"
                style={{ padding: "5px 6px", marginBottom: 0 }}
                onClick={() => onInspectPayload(latestBulletin.title, latestBulletin.body)}
                title="Click to inspect latest bulletin"
              >
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="list-title" style={{ fontSize: 10 }}>
                    {latestBulletin.title}
                  </div>
                  <div className="list-sub" style={{ fontSize: 9 }}>
                    {formatUtcTimestamp(latestBulletin.timestamp)} · {byteLen(latestBulletin.body)} B · {latestBulletin.from}
                  </div>
                </div>
                <span className="pill info" style={{ fontSize: 8.5, padding: "0 4px" }}>
                  READ
                </span>
              </div>
            )}
          </div>
        </div>

        <div className="panel" style={{ flex: "0 0 auto" }}>
          <div className="panel-head">
            <span>HOST &amp; PHASE 2 BRIDGE</span>
          </div>
          <div className="panel-body tight">
            <div className="kv-row">
              <span className="kv-label">CPU / RSS</span>
              <span className="kv-val" style={{ fontSize: 10.5 }}>
                {dashboard?.system.cpu_pct ?? 0}% · {dashboard?.system.mem_mb ?? 0} MB
              </span>
            </div>
            <div className="kv-row">
              <span className="kv-label">Rigctld</span>
              <span className="kv-val" style={{ fontSize: 10.5 }}>
                {config.radio.rigctld_host}:{config.radio.rigctld_port}
              </span>
            </div>
            <div className="kv-row">
              <span className="kv-label">Radio State</span>
              <span className="kv-val" style={{ color: "var(--warn)", fontSize: 10.5 }}>
                ▲ DEFERRED (PH 2)
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
