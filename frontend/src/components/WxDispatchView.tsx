import "./dispatch.css";
import { DispatchSetups } from "./DispatchSetups";
import { WxImport } from "./WxImport";
import { deletionAllowed, packetMatches, extractErrorMessage } from "../dispatch";
import { bulletinBody, filterBulletins, updateBulletinCache } from "../bulletin";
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
  onLoadHfRxPacket: (packetId: string) => void;
  onOpenOffline: () => void;
  onStageRequest?: (command: string) => void;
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
  est_grib_bytes: number;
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
  bounds: BoxCoords;
}

interface PeerSimToast {
  packet: HfRxPacketRecord;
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
  { id: "qth", label: "Home" },
  { id: "ca", label: "CA offshore", bounds: { lat_min: 30, lat_max: 42, lon_min: -130, lon_max: -117 } },
  { id: "nw", label: "NW Pacific", bounds: { lat_min: 40, lat_max: 55, lon_min: -140, lon_max: -122 } },
  { id: "ne", label: "New England", bounds: { lat_min: 38, lat_max: 46, lon_min: -75, lon_max: -63 } },
  { id: "gulf", label: "Gulf", bounds: { lat_min: 20, lat_max: 31, lon_min: -98, lon_max: -81 } },
  { id: "hawaii", label: "Hawaii", bounds: { lat_min: 15, lat_max: 27, lon_min: -165, lon_max: -150 } },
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
  const airtime =
    raw.airtime && typeof raw.airtime === "object"
      ? (raw.airtime as Record<string, { grib_s?: number; v2_s?: number }>)
      : {};
  return {
    saildocs_cmd: typeof raw.saildocs_cmd === "string" ? raw.saildocs_cmd : "",
    ny: numField(raw, "ny"),
    nx: numField(raw, "nx"),
    est_grib_bytes: numField(raw, "est_grib_bytes"),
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



export function WxDispatchView({
  config,
  location,
  dashboard,
  units,
  onInspectPayload,
  onLoadHfRxPacket,
  onOpenOffline,
  onStageRequest,
}: WxDispatchViewProps) {
  const [task, setTask] = useWorkspaceState<"compose" | "bulletins">("dispatch.task", "compose");
  const [inboxSearch, setInboxSearch] = useWorkspaceState("dispatch.inboxSearch", "");
  const [importOpen, setImportOpen] = useWorkspaceState("dispatch.importOpen", false);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const inboxSeq = useRef(0);
  const [copyFailed, setCopyFailed] = useState(false);
  // --- Left: NOAA Catalog + Peer Sim ---
  const [catalog, setCatalog] = useState<WinlinkCatalogItem[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogErr, setCatalogErr] = useState<string | null>(null);
  const [category, setCategory] = useWorkspaceState<CatalogCategory>("WxDispatchView.category", "ALL");

  const [search, setSearch] = useWorkspaceState("dispatch.bulletinSearch", "");
  const [selectedId, setSelectedId] = useWorkspaceState<string | null>("dispatch.bulletinId", null);
  const initialSelection = useRef(selectedId);
  const catalogReqSeq = useRef(0);
  const copySeq = useRef(0);
  const [product, setProduct] = useState<WinlinkProductPayload | null>(null);
  const [productLoading, setProductLoading] = useState(false);
  const [productErr, setProductErr] = useState<string | null>(null);
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">("idle");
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
  const resultRef = useRef<HTMLDivElement>(null);
  const [failedPreview, setFailedPreview] = useState<{ key: string; message: string } | null>(null);
  const [saved, setSaved] = useWorkspaceState<LocalResult | null>("dispatch.localPreview", null);

  const [coastPaths, setCoastPaths] = useState<string[]>(() => _coastlinePathsCache ?? []);

  // --- Right: HF-RX Inbox + Import .wx2 ---
  const [packets, setPackets] = useState<HfRxPacketRecord[]>(
    dashboard?.hf_rx_packets ?? []
  );
  const [inboxLoading, setInboxLoading] = useState(false);
  const [inboxErr, setInboxErr] = useState<string | null>(null);
  const [busyDeleteId, setBusyDeleteId] = useState<string | null>(null);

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
    const id = ++inboxSeq.current;
    setConfirmId(null);
    setInboxLoading(true);
    setInboxErr(null);
    try {
      const res = await api.listHfRxPackets();
      if (id !== inboxSeq.current) return;
      setPackets(res.packets || []);
    } catch (e) {
      if (id === inboxSeq.current) setInboxErr(extractErrorMessage(e));
    } finally {
      if (id === inboxSeq.current) setInboxLoading(false);
    }
  }, []);

  const loadProduct = useCallback(async (productId: string, forceRefresh = false) => {
    const seq = ++productReqSeq.current;
    setSelectedId(productId);
    setProductLoading(true);
    setProductErr(null);
    setProduct(null);
    copySeq.current++;
    setCopyStatus("idle");
    try {
      const res = await api.winlinkProduct(productId, forceRefresh);
      if (seq !== productReqSeq.current) return;
      if (res.id !== productId) throw new Error("Unexpected bulletin returned. Refresh to retry.");
      setCatalog(items => updateBulletinCache(items, res));
      if (!bulletinBody(productId, res)) throw new Error(res.error || "No bulletin text available.");
      setProduct(res);
    } catch (e) {
      if (seq !== productReqSeq.current) return;
      setProductErr(extractErrorMessage(e));
    } finally {
      if (seq === productReqSeq.current) setProductLoading(false);
    }
  }, []);

  const loadCatalog = useCallback(async () => {
    const seq = ++catalogReqSeq.current;
    setCatalogLoading(true);
    setCatalogErr(null);
    try {
      const res = await api.winlinkCatalog();
      if (seq !== catalogReqSeq.current) return;
      setCatalog(res.products || []);
      // Fetch only an explicit selection, including one restored from this session.
      if (initialSelection.current) {
        void loadProduct(initialSelection.current);
        initialSelection.current = null;
      }
    } catch (e) {
      if (seq === catalogReqSeq.current) setCatalogErr(extractErrorMessage(e));
    } finally {
      if (seq === catalogReqSeq.current) setCatalogLoading(false);
    }
  }, [loadProduct]);

  useEffect(() => {
    void loadCatalog();
    void refreshInbox();
    return () => { catalogReqSeq.current++; productReqSeq.current++; copySeq.current++; inboxSeq.current++; };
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
    setCopyFailed(false);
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
  const gribErr = failedPreview?.key === inputKey ? failedPreview.message : null;

  useEffect(() => {
    if (!gribBusy && (gribResult || gribErr)) resultRef.current?.scrollIntoView({ block: "nearest" });
  }, [gribBusy, gribResult, gribErr]);

  const applyPreset = (preset: OceanPreset) => {
    const b = preset.id === "qth" ? makeQthBox(location) : preset.bounds;
    if (!b) return;
    setLatMinStr(String(b.lat_min));
    setLatMaxStr(String(b.lat_max));
    setLonMinStr(String(b.lon_min));
    setLonMaxStr(String(b.lon_max));
    setFailedPreview(null);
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
    setCopyFailed(!ok);
    if (ok) {
      setCopied(displayCmd);
      window.setTimeout(() => setCopied(""), 1800);
    }
  };

  const selectedItem = catalog.find(item => item.id === selectedId);
  const readerText = productLoading || productErr ? "" : bulletinBody(selectedId, product);
  const readerTitle = product?.title || selectedItem?.title || selectedId || "NOAA Bulletin Reader";
  const handleCopyReader = async () => {
    if (!readerText) return;
    const seq = ++copySeq.current;
    const ok = await copyText(readerText);
    if (seq !== copySeq.current) return;
    setCopyStatus(ok ? "copied" : "failed");
    window.setTimeout(() => {
      if (seq === copySeq.current) setCopyStatus("idle");
    }, 2200);
  };

  const handleLocal = async (preview?: LocalResult) => {
    if (!parsedBox.box) {
      setFailedPreview({ key: inputKey, message: parsedBox.error || "Invalid bounding box." });
      return;
    }
    const box = parsedBox.box;
    const callsign = config.callsign?.trim().toUpperCase() || "LOCAL";
    const label = `GFS f${String(localHour).padStart(2, "0")} ${fmtLatShort(box.lat_min)}–${fmtLatShort(box.lat_max)} ${fmtLonShort(box.lon_min)}–${fmtLonShort(box.lon_max)}`;
    setGribBusy(true);
    setFailedPreview(null);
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
        bounds: res.bounds,
      });
      if (preview) {
        setInboxSearch("");
        void refreshInbox();
      }
    } catch (e) {
      setFailedPreview({ key: inputKey, message: extractErrorMessage(e) });
    } finally {
      setGribBusy(false);
    }
  };

  const handleSimulatePeer = async (preset: string) => {
    setSimBusyPreset(preset);
    setSimErr(null);
    try {
      const res = await api.simulateHfPeer({ preset });
      setSimToast({ packet: res.packet });
      setInboxSearch("");
      void refreshInbox();
    } catch (e) {
      setSimErr(extractErrorMessage(e));
    } finally {
      setSimBusyPreset(null);
    }
  };

  const handleDeletePacket = async (pktId: string) => {
    if (!deletionAllowed(pktId, activeHfRxId, confirmId, !!busyDeleteId)) return;
    setConfirmId(null);
    setBusyDeleteId(pktId);
    setInboxErr(null);
    try {
      const res = await api.deleteHfRxPacket(pktId);
      setPackets(res.packets || []);
      if (simToast?.packet.id === pktId) setSimToast(null);
      if (saved?.packet?.id === pktId) setSaved(null);
      void refreshInbox();
    } catch (e) {
      setInboxErr(extractErrorMessage(e));
    } finally {
      setBusyDeleteId(null);
    }
  };

  // --- Derived display state ---
  const cachedCount = useMemo(() => catalog.filter((c) => c.cached).length, [catalog]);
  const filteredCatalog = useMemo(
    () => filterBulletins(catalog, category, search),
    [catalog, category, search]
  );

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

  const visiblePackets = packets.filter(pkt => packetMatches(pkt, inboxSearch));

  return (
    <div className="wxd-grid">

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
                onClick={() => void loadCatalog()}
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
            <input type="search" className="input-field wxd-cat-search" aria-label="Search NOAA bulletins"
              placeholder="Search region, title or ID" value={search} onChange={e => setSearch(e.target.value)} />
            <div className="wxd-chip-row">
              {CATALOG_CATEGORIES.map((cat) => (
                <button
                  key={cat}
                  type="button"
                  className={`bracket-btn wxd-chip ${category === cat ? "active" : ""}`}
                  aria-pressed={category === cat}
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
              <div className="wxd-empty">No matching bulletins.{" "}
                <button className="bracket-btn wxd-chip" onClick={() => { setSearch(""); setCategory("ALL"); }}>
                  Clear filters
                </button></div>
            ) : (
              <div className="wxd-catalog-list">
                {filteredCatalog.map((item) => {
                  const isActive = selectedId === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className={`wxd-cat-item ${isActive ? "active" : ""}`}
                      aria-current={isActive ? "true" : undefined}
                      onClick={() => { initialSelection.current = null; setTask("bulletins"); void loadProduct(item.id); }}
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
                            <span className="pill info wxd-mini-pill" title={fmtUtcStamp(item.cached_at)}>
                              CACHE {fmtUtcAge(item.cached_at, nowMs)}
                            </span>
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
                    onClick={() => onLoadHfRxPacket(simToast.packet.id)}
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

      <div className="wxd-col wxd-center">
        <nav className="wxd-nav" aria-label="Dispatch task">
          <button aria-pressed={task === "compose"} onClick={() => setTask("compose")}>
            <Send size={12} /> Request builder
          </button>
          <button aria-pressed={task === "bulletins"} onClick={() => setTask("bulletins")}>
            <FileText size={12} /> Bulletin reader
          </button>
          <span title={location.name}>Home · {location.grid}</span>
        </nav>
        {task === "compose" && <section className="panel wxd-panel-grow wxd-builder">
          <div className="panel-body">
            <div className="wxd-section">
              <strong>Forecast area</strong>
              <DispatchSetups setup={parsedBox.box ? {
                area: [latMinStr, latMaxStr, lonMinStr, lonMaxStr], resolution: resDeg, hours, fields, localHour,
              } : null} restore={({ area, resolution, hours, fields, localHour }) => {
                setLatMinStr(area[0]);
                setLatMaxStr(area[1]);
                setLonMinStr(area[2]);
                setLonMaxStr(area[3]);
                setResDeg(resolution);
                setHours(hours);
                setFields(fields);
                setLocalHour(localHour);
                setFailedPreview(null);
              }} />
            </div>
            <div className="wxd-composer-split">
              <div className="wxd-comp-left">
                <div className="wxd-chip-row">
                  {OCEAN_PRESETS.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      className={`bracket-btn wxd-chip amber ${isPresetActive(p) ? "active" : ""}`}
                      aria-pressed={isPresetActive(p)} onClick={() => applyPreset(p)}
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

                {parsedBox.error && (
                  <div className="wxd-inline-err">
                    <AlertTriangle size={10} style={{ flexShrink: 0, marginTop: 1 }} />
                    <span>{parsedBox.error}</span>
                  </div>
                )}

                <div className="wxd-section"><strong>Saildocs query</strong><span>Text only · No email sent</span></div>
                <div className="wxd-opts-row">
                  <div className="wxd-opt-group">
                    <span className="wxd-field-lbl">RESOLUTION</span>
                    <div className="wxd-chip-row">
                      {RES_OPTIONS.map((r) => (
                        <button
                          key={r}
                          type="button"
                          className={`bracket-btn wxd-chip ${resDeg === r ? "active" : ""}`}
                          aria-pressed={resDeg === r} onClick={() => setResDeg(r)}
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
                          aria-pressed={hours.includes(h)} onClick={() => toggleHour(h)}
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
                          aria-pressed={fields.includes(f)} onClick={() => toggleField(f)}
                        >
                          {f}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="wxd-cmd-bar">
                  <span className="wxd-field-lbl">To · query@saildocs.com</span>
                  <code className="wxd-cmd-text">{displayCmd || "Check area bounds"}</code>
                  <div className="wxd-tx-row">
                    <button type="button" className="chrome-btn accent" onClick={() => void handleCopyCmd()} disabled={!displayCmd}>
                      {cmdCopied ? <Check size={12}/> : <Copy size={12}/>} {cmdCopied ? "Copied" : "Copy query"}
                    </button>
                    {onStageRequest && <button type="button" className="chrome-btn" disabled={!displayCmd}
                      title="Review in the simulator before adding to a peer draft"
                      onClick={() => onStageRequest(displayCmd)}>Review in Comms</button>}
                  </div>
                  {copyFailed && <span role="alert">Copy failed. Select the query above.</span>}
                </div>
              </div>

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

                <div className="wxd-est-box">
                  <div className="wxd-section"><strong>GRIB reply</strong><span>Estimated airtime</span></div>
                  {estimate ? <>
                    <div className="wxd-est-top">
                      <strong>{fmtBytes(estimate.est_grib_bytes)}</strong>
                      <span>{estimate.ny}×{estimate.nx} · {hours.length} times · {fields.length} fields</span>
                    </div>
                    <div className="wxd-modem-grid">
                      {([["4.07 kbps", estimate.grib_tx_time_s_4kbps], ["2.4 kbps", estimate.grib_tx_time_s_2400bps],
                        ["1.2 kbps", estimate.grib_tx_time_s_1200bps]] as const).map(([rate, seconds]) =>
                        <div className="wxd-modem-cell" key={rate}>
                          <span className="wxd-modem-lbl">{rate}</span>
                          <span className="wxd-modem-val">{fmtAirtime(seconds)}</span>
                        </div>)}
                    </div>
                  </> : <span>{estLoading ? "Estimating…" : parsedBox.error ? "Check area bounds" : "Estimate unavailable"}</span>}
                </div>
              </div>
            </div>
            <section className="wxd-local">
              <div className="wxd-section"><strong>Local GFS → WX2</strong><span>Single frame · No RF</span></div>
              <p>Uses the area above with fixed pressure, wind and temperature fields on a 13×17 grid.</p>
                <div className="wxd-tx-row">
                  <span>Forecast hour</span>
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
                        : "Preview WX2"}
                    </span>
                  </button>
                </div>

                <div ref={resultRef} aria-live="polite">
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
                        Save to inbox
                      </button>
                    ) : <button
                      type="button"
                      className="btn-primary wxd-chip"
                      onClick={() => gribResult.packet && onLoadHfRxPacket(gribResult.packet.id)}
                    >
                      Open in Weather
                    </button>}
                  </div>
                )}
                </div>
            </section>
          </div>
        </section>}

        {task === "bulletins" && <section className="panel wxd-panel-grow">
          <div className="panel-head">
            <span className="wxd-head-group">
              <FileText size={12} color="var(--accent)" />
              <span
                className="wxd-head-title"
                title={readerTitle}
              >
                {readerTitle}
              </span>
              {product && (
                product.stale ? (
                  <span className="pill warn wxd-mini-pill">STALE · OFFLINE CACHE</span>
                ) : product.from_cache ? (
                  <span className="pill info wxd-mini-pill">CACHED</span>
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
                className={`bracket-btn wxd-chip ${copyStatus === "copied" ? "ok-active" : ""}`}
                onClick={() => void handleCopyReader()}
                disabled={!readerText}
                style={{ display: "inline-flex", alignItems: "center", gap: 3 }}
              >
                {copyStatus === "copied" ? <Check size={9} /> : <Copy size={9} />}
                <span>{copyStatus === "copied" ? "COPIED ✓" : copyStatus === "failed" ? "COPY FAILED" : "[COPY]"}</span>
              </button>
              <button
                type="button"
                className="bracket-btn wxd-chip"
                onClick={() => {
                  if (readerText) onInspectPayload(readerTitle, readerText);
                }}
                disabled={!readerText}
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

          {productLoading ? (
            <div className="panel-body">
              <div role="status" className="wxd-empty">Fetching NOAA bulletin…</div>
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
              {readerText}
            </pre>
          ) : (
            <div className="panel-body">
              <div className="wxd-empty">Select a NOAA marine, tropical, or space-wx product.</div>
            </div>
          )}
        </section>}
      </div>

      {/* ==================== RIGHT COLUMN ==================== */}
      <div className="wxd-col">
        <div className="wxd-nav">
          <button aria-pressed={!importOpen} onClick={() => setImportOpen(false)}>Inbox · {packets.length}</button>
          <button aria-pressed={importOpen} onClick={() => { setConfirmId(null); setImportOpen(true); }}>Import WX2</button>
        </div>
        <section className="panel wxd-panel-grow" style={{ display: importOpen ? "flex" : "none" }}>
          <div className="panel-head">Import WX2 · Local verification</div>
          <div className="panel-body"><WxImport open={onLoadHfRxPacket} saved={() => {
            setInboxSearch("");
            void refreshInbox();
          }} /></div>
        </section>
        {!importOpen && <>
        <section className="panel wxd-panel-grow">
          <div className="panel-head">
            <span className="wxd-head-group">
              <Radio size={12} color="var(--ok)" />
              <span className="wxd-head-title">WX2 packets</span>
            </span>
            <span className="wxd-head-actions">
              <button className="bracket-btn wxd-chip" aria-label="Refresh inbox" disabled={inboxLoading}
                onClick={() => void refreshInbox()}><RefreshCw size={11} className={inboxLoading ? "spin" : ""}/></button>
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

          <div className="wxd-cat-bar">
            <input type="search" className="input-field wxd-cat-search" aria-label="Search packet inbox"
              placeholder="Callsign, grid, source or CRC" value={inboxSearch}
              onChange={e => { setConfirmId(null); setInboxSearch(e.target.value); }} />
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
            ) : !visiblePackets.length ? (
              <div className="wxd-empty">No matching packets. <button className="chrome-btn" onClick={() => setInboxSearch("")}>Clear search</button></div>
            ) : (
              <div className="wxd-inbox-list">
                {visiblePackets.map((pkt) => {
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
                          <span>Open in Weather</span>
                        </button>
                        <button
                          type="button"
                          className="btn-ghost wxd-pkt-del"
                          onClick={() => setConfirmId(confirmId === pkt.id ? null : pkt.id)}
                          disabled={isActive || !!busyDeleteId}
                          title={isActive ? "Leave packet view before deleting" : "Delete stored packet"}
                          aria-label={"Delete packet " + pkt.crc32_hex + " received " + pkt.received_at}
                          aria-expanded={confirmId === pkt.id}
                        >
                          <Trash2 size={11} />
                        </button>
                      </div>
                      {confirmId === pkt.id && !isActive && <div className="wxd-confirm">
                        Delete {pkt.from_callsign} · {pkt.crc32_hex}?
                        <button className="chrome-btn" onClick={() => setConfirmId(null)}>Cancel</button>
                        <button className="chrome-btn" onClick={() => void handleDeletePacket(pkt.id)}>Delete</button>
                      </div>}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </section>

        </>}
      </div>
    </div>
  );
}
