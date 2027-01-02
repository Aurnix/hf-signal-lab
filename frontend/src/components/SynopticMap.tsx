import { useInbox } from "../inboxContext";
import { FieldContext, mapDuration } from "./FieldMode";
import { useContext as useDisplayContext } from "react";
import "maplibre-gl/dist/maplibre-gl.css";
import "./map.css";
import { MapLayers } from "./MapLayers";
import { MrmsPalette } from "./MrmsPalette";
import { useMrms } from "./useMrms";
import { inMrms, sampleMrms, savedPalette, savePalette } from "../mrms";
import { mrmsLayer } from "../mrmsLayer";
import { useMapObservations } from "./useMapObservations";
import { cacheableGrid, RecentViews, savedModel, saveModel } from "../mapCache";
import { hdLayer, historyLayer, radarPaint, watchRadar, type RadarDisplay } from "../mapRadar";
import { ForecastTimeline } from "./ForecastTimeline";
import { historyStations, replayHours } from "../mapHistory";
import { HistoryReadout, HistoryStatus, ReplayMap, useMapHistory } from "./MapHistory";
import { SynopticLegend, BUOY_CYAN, HF_RX_MAGENTA } from "./SynopticLegend";
import { MapInspector } from "./MapInspector";
import { acceptsFrame, chartTime, frameHours, imageCurrent, radarHistory, inBounds, isobarLimitsHpa, matchesPoint, modelRun, normalizeLon, utc, HOUR } from "../mapForecast";
import { packetLabel } from "../feeds";
import { useWorkspaceState } from "../workspace";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import maplibregl from "maplibre-gl";
import {
  Anchor,
  Loader2,
  LocateFixed,
  Navigation,
  Package,
  Pause,
  Play,
  Radio,
  Route,
  Trash2,
  Waves,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { api } from "../api";
import { display, fmtBaro, fmtDistance, fmtMapPressure, fmtSpeed, fmtTemp, fmtWind, windValue } from "../units";
import type {
  WeatherSnapshot,
  MapProbe,
  HfRxMapPin,
  MapLayerFlags,
  MapModel,
  MarineBuoy,
  RoutePreset,
  RouteWaypoint,
  RouteWeatherPayload,
  SavedLocation,
  SynopticPayload,
  UnitSystem,
} from "../types";

interface Props {
  location: SavedLocation;
  probe: MapProbe | null;
  setProbe: (point: MapProbe | null) => void;
  dashboard: WeatherSnapshot | null;
  layers: MapLayerFlags;
  onLayers: (layers: MapLayerFlags) => void;
  onSavePoint: (point: { name: string; grid: string; lat: number; lon: number }) => Promise<void>;
  units: UnitSystem;
  chartRequest: { target: number; hour: number } | null;
  onForecastChange?: (fhr: number, synoptic: SynopticPayload | null) => void;
  onLoadHfRxPacket?: (packetId: string) => void;
  onPackRouteWx?: (bounds: { lat_min: number; lat_max: number; lon_min: number; lon_max: number }, label?: string) => void;
}

interface HoverInfo {
  x: number;
  y: number;
  title: string;
  lines: string[];
}

type RectBox = { x0: number; y0: number; x1: number; y1: number };

interface DrawnBuoy {
  x: number;
  y: number;
  box: RectBox;
  buoy: MarineBuoy;
}

interface DrawnHfRx {
  x: number;
  y: number;
  box: RectBox;
  pin: HfRxMapPin;
}

const ROUTE_SPEED_PRESETS = [6, 8, 12, 20] as const;

// Keep the route's tenths of a knot. Rounding 33.5 kt to 34 would imply a different wind band.
function fmtRouteWind(kt: number, units: UnitSystem) {
  return Number.isFinite(kt) ? `${windValue(kt, units).toFixed(1)} ${display(units).wind}` : "—";
}

const DEFAULT_NEXRAD_HD_URL =
  "https://iem.weather.im/cache/tile.py/1.0.0/nexrad-n0q-900913/{z}/{x}/{y}.png";

const ZOOM_PRESETS = [
  { label: "REG", zoom: 4.1 },
  { label: "STATE", zoom: 6.8 },
  { label: "LOCAL", zoom: 10.5 },
  { label: "STREET", zoom: 14.5 },
] as const;

const HRRR_WARM_RETRY_MS = 2800;
const HRRR_WARM_MAX_RETRIES = 2;

const DRAG_CLICK_THRESHOLD_PX = 5;
const ANTIMERIDIAN_WRAP_RATIO = 0.45;
const BARB_MIN_SPACING_PX = 34;
const METAR_MIN_DX_PX = 64;
const METAR_MIN_DY_PX = 18;

function traceRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
  ctx.lineTo(x + w, y + h - rr);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
  ctx.lineTo(x + rr, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
  ctx.lineTo(x, y + rr);
  ctx.quadraticCurveTo(x, y, x + rr, y);
  ctx.closePath();
}

function formatValidShortUtc(iso?: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const min = String(d.getUTCMinutes()).padStart(2, "0");
  return `${mm}/${dd} ${hh}:${min}Z`;
}

function traceWrappedPolyline(
  ctx: CanvasRenderingContext2D,
  pts: maplibregl.Point[],
  wrapThresholdX: number
) {
  ctx.beginPath();
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    if (i === 0 || Math.abs(p.x - pts[i - 1].x) > wrapThresholdX) {
      ctx.moveTo(p.x, p.y);
    } else {
      ctx.lineTo(p.x, p.y);
    }
  }
}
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

function latLonToMaidenhead6(lat: number, lon: number): string {
  const clat = Math.max(-89.9999, Math.min(89.9999, lat));
  const clon = ((((lon + 180) % 360) + 360) % 360) - 180;
  const adjLon = clon + 180;
  const adjLat = clat + 90;

  const fieldLon = Math.floor(adjLon / 20);
  const fieldLat = Math.floor(adjLat / 10);
  const remLon = adjLon - fieldLon * 20;
  const remLat = adjLat - fieldLat * 10;

  const sqLon = Math.floor(remLon / 2);
  const sqLat = Math.floor(remLat);
  const subLon = Math.max(0, Math.min(23, Math.floor((remLon - sqLon * 2) * 12)));
  const subLat = Math.max(0, Math.min(23, Math.floor((remLat - sqLat) * 24)));

  return (
    String.fromCharCode(65 + fieldLon) +
    String.fromCharCode(65 + fieldLat) +
    String(sqLon) +
    String(sqLat) +
    String.fromCharCode(97 + subLon) +
    String.fromCharCode(97 + subLat)
  );
}

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371.0088;
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dp = ((lat2 - lat1) * Math.PI) / 180;
  const dl = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dp / 2) * Math.sin(dp / 2) +
    Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) * Math.sin(dl / 2);
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

function initialBearingDeg(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dl = ((lon2 - lon1) * Math.PI) / 180;
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

function bearingToCard(deg: number): string {
  return COMPASS_16[Math.round(deg / 22.5) % 16];
}

function fmtPreciseCoords(lat: number, lon: number): string {
  const normLon = ((((lon + 180) % 360) + 360) % 360) - 180;
  const ns = lat >= 0 ? "N" : "S";
  const ew = normLon >= 0 ? "E" : "W";
  return `${Math.abs(lat).toFixed(4)}°${ns}, ${Math.abs(normLon).toFixed(4)}°${ew}`;
}

function boundsOverlapConus(north: number, south: number, west: number, east: number): boolean {
  const wNorm = ((((west + 180) % 360) + 360) % 360) - 180;
  const eNorm = ((((east + 180) % 360) + 360) % 360) - 180;
  const latOk = north >= 16 && south <= 58;
  if (!latOk) return false;
  if (east - west >= 180) return true;
  if (wNorm <= eNorm) {
    return eNorm >= -134 && wNorm <= -58;
  }
  return wNorm <= -58 || eNorm >= -134;
}

function isSignificantlyOutside(
  latMin: number,
  latMax: number,
  lonMin: number,
  lonMax: number,
  ref: { lat_min: number; lat_max: number; lon_min: number; lon_max: number }
): boolean {
  const refLatSpan = Math.max(0.5, ref.lat_max - ref.lat_min);
  const refLonSpan = Math.max(0.5, ref.lon_max - ref.lon_min);
  const latPad = refLatSpan * 0.12;
  const lonPad = refLonSpan * 0.12;
  return (
    latMin < ref.lat_min - latPad ||
    latMax > ref.lat_max + latPad ||
    lonMin < ref.lon_min - lonPad ||
    lonMax > ref.lon_max + lonPad
  );
}

function drawWindBarb(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  speedKt: number,
  dirDeg: number,
  color: string
) {
  ctx.save();
  ctx.translate(x, y);
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 1.55;

  if (speedKt < 2.5) {
    ctx.beginPath();
    ctx.arc(0, 0, 3.2, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
    return;
  }

  // Meteorological convention: staff points INTO the wind (direction wind comes FROM)
  ctx.rotate((dirDeg * Math.PI) / 180);

  const staffLen = 22;
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(0, -staffLen);
  ctx.stroke();

  // Origin dot
  ctx.beginPath();
  ctx.arc(0, 0, 1.8, 0, Math.PI * 2);
  ctx.fill();

  let rem = Math.round(speedKt / 5) * 5;
  let pos = -staffLen;

  // 50 kt pennants
  while (rem >= 50) {
    ctx.beginPath();
    ctx.moveTo(0, pos);
    ctx.lineTo(9, pos + 2.5);
    ctx.lineTo(0, pos + 5);
    ctx.closePath();
    ctx.fill();
    pos += 6.5;
    rem -= 50;
  }
  // 10 kt full feathers
  while (rem >= 10) {
    ctx.beginPath();
    ctx.moveTo(0, pos);
    ctx.lineTo(9, pos - 3);
    ctx.stroke();
    pos += 3.6;
    rem -= 10;
  }
  // 5 kt half feather
  if (rem >= 5) {
    if (pos === -staffLen) pos += 3.5;
    ctx.beginPath();
    ctx.moveTo(0, pos);
    ctx.lineTo(5, pos - 1.8);
    ctx.stroke();
  }
  ctx.restore();
}

function traceDiamond(ctx: CanvasRenderingContext2D, x: number, y: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x, y - r);
  ctx.lineTo(x + r, y);
  ctx.lineTo(x, y + r);
  ctx.lineTo(x - r, y);
  ctx.closePath();
}

function traceHexagon(ctx: CanvasRenderingContext2D, x: number, y: number, r: number) {
  ctx.beginPath();
  for (let i = 0; i < 6; i++) {
    const a = (Math.PI / 3) * i - Math.PI / 6;
    const px = x + Math.cos(a) * r;
    const py = y + Math.sin(a) * r;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
}

function hitRectBox(mx: number, my: number, b: RectBox, pad = 3): boolean {
  return mx >= b.x0 - pad && mx <= b.x1 + pad && my >= b.y0 - pad && my <= b.y1 + pad;
}

function fmtBuoyWave(b: MarineBuoy, units: UnitSystem): string | null {
  if (display(units).height === "m") {
    const m = b.wave_m ?? (b.wave_ft != null ? b.wave_ft * 0.3048 : null);
    return m != null && Number.isFinite(m) ? `${m.toFixed(1)}m` : null;
  }
  const ft = b.wave_ft ?? (b.wave_m != null ? b.wave_m / 0.3048 : null);
  return ft != null && Number.isFinite(ft) ? `${ft.toFixed(1)}ft` : null;
}

function buoyDistanceKm(b: MarineBuoy) {
  return b.distance_km ?? (b.distance_nm != null ? b.distance_nm * 1.852 : null);
}

function fmtBuoyShortLabel(b: MarineBuoy, units: UnitSystem): string {
  const wave = fmtBuoyWave(b, units);
  if (wave) return `${b.station_id} ${wave}`;
  if (b.wind_kt != null && Number.isFinite(b.wind_kt)) {
    return `${b.station_id} ${fmtSpeed(b.wind_kt, units)}`;
  }
  return b.station_id;
}

function fmtHfRxShortLabel(pin: HfRxMapPin, units: UnitSystem): string {
  const temp = fmtTemp(pin.temp_f, pin.temp_c, units);
  return `◆ ${pin.callsign}${temp === "—" ? "" : ` ${temp}`}`;
}

function hazardToneColor(
  level: "ok" | "warn" | "err" | undefined,
  okColor: string,
  warnColor: string,
  errColor: string
): string {
  if (level === "err") return errColor;
  if (level === "warn") return warnColor;
  return okColor;
}

export const SynopticMap: React.FC<Props> = ({
  location,
  probe,
  setProbe,
  dashboard,
  layers,
  onLayers,
  onSavePoint,
  units,
  chartRequest,
  onForecastChange,
  onLoadHfRxPacket,
  onPackRouteWx,
}) => {
  const mapDivRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const topBarRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const vpTimerRef = useRef<number | null>(null);
  const hrrrTimerRef = useRef<number | null>(null);
  const hrrrRetryRef = useRef<{ key: string; count: number }>({ key: "", count: 0 });
  const abortRef = useRef<AbortController | null>(null);
  const rafIdRef = useRef<number | null>(null);
  const renderOverlayRef = useRef<() => void>(() => {});
  const pointerIdRef = useRef<number | null>(null);
  const pointerDownPosRef = useRef<{ x: number; y: number } | null>(null);
  const dragExceededRef = useRef(false);
  const activeTilesRef = useRef<{
    satUrl: string | null;
    radarUrl: string | null;
    nexradUrl: string | null;
  }>({
    satUrl: null,
    radarUrl: null,
    nexradUrl: null,
  });
  const lastVpKeyRef = useRef<string>("");
  const recentViews = useRef(new RecentViews<SynopticPayload>());
  const [modelChoice, setModelChoice] = useState<MapModel>(savedModel);
  const drawnBarbsRef = useRef<{ x: number; y: number; barb: SynopticPayload["wind_barbs"][number] }[]>([]);
  const drawnMetarsRef = useRef<{ x: number; y: number; metar: SynopticPayload["metar_pins"][number] }[]>([]);
  const drawnBuoysRef = useRef<DrawnBuoy[]>([]);
  const drawnHfRxRef = useRef<DrawnHfRx[]>([]);
  const offlineGeoLoadedRef = useRef(false);
  const lastFittedHfRxIdRef = useRef<string | null>(null);
  const wasHfRxActiveRef = useRef(false);

  const [mapReady, setMapReady] = useState(false);
  const [offlineLayersReady, setOfflineLayersReady] = useState(false);
  const [looping, setLooping] = useState(false);
  const [radarIdx, setRadarIdx] = useState(0);
  const [hover, setHover] = useState<HoverInfo | null>(null);
  useEffect(() => { setHover(null); }, [units]);
  const [pointOnRight, setPointOnRight] = useState(false);
  const [selectedBuoy, setSelectedBuoy] = useState<MarineBuoy | null>(null);
  const selectedBuoyKm = selectedBuoy && buoyDistanceKm(selectedBuoy);
  const { pins, loaded: inboxReady } = useInbox();
  const [selectedHfRx, setSelectedHfRx] = useState<HfRxMapPin | null>(null);
  useEffect(() => {
    if (inboxReady) setSelectedHfRx(prev => prev && (pins.find(p => p.packet_id === prev.packet_id) ?? null));
  }, [pins, inboxReady]);
  const [zoomReadout, setZoomReadout] = useState(4.1);
  const [radarHdMode, setRadarHdMode] = useState(false);
  const [mrmsInView, setMrmsInView] = useState(() => inMrms(location.lat, location.lon));
  const [palette, setPalette] = useState(savedPalette);
  const [radarDisplay, setRadarDisplay] = useState<RadarDisplay>("loading");
  const [viewportSynoptic, setViewportSynoptic] = useState<SynopticPayload | null>(null);
  const [mesoLoading, setMesoLoading] = useState(false);
  const [forecastHour, setForecastHour] = useState<number>(0);
  const [fhrPlaying, setFhrPlaying] = useState(false);
  const fieldDisplay = useDisplayContext(FieldContext);
  useEffect(() => {
    if (fieldDisplay) { setLooping(false); setFhrPlaying(false); }
  }, [fieldDisplay]);
  const [layerOpen, setLayerOpen] = useState(false);
  const [frameError, setFrameError] = useState("");
  const [requestedTime, setRequestedTime] = useState<number | null>(null);
  const [legendOpen, setLegendOpen] = useState(false);
  const [topBarBottom, setTopBarBottom] = useState(42);

  // Passage Route Weather Planner state
  const [routeOpen, setRouteOpen] = useWorkspaceState("SynopticMap.routeOpen", false);
  const [routePresets, setRoutePresets] = useState<Record<string, RoutePreset>>({});
  const [selectedPresetId, setSelectedPresetId] = useWorkspaceState<string>("SynopticMap.selectedPresetId", "");
  const [activeRouteLabel, setActiveRouteLabel] = useWorkspaceState<string>("SynopticMap.activeRouteLabel", "");
  const [routeWaypoints, setRouteWaypoints] = useWorkspaceState<RouteWaypoint[]>("SynopticMap.routeWaypoints", []);
  const [routeSpeedKt, setRouteSpeedKt] = useWorkspaceState<number>("SynopticMap.routeSpeedKt", 8);
  const [departInHours, setDepartInHours] = useState(0);
  const [routeAddWpMode, setRouteAddWpMode] = useState(false);
  const [routeLoading, setRouteLoading] = useState(false);
  const [routeError, setRouteError] = useState<string | null>(null);
  const routeRequest = useRef(0);
  const [routeResult, setRouteResult] = useState<RouteWeatherPayload | null>(null);
  const routeFeedback = useRef<HTMLDivElement>(null);
  const speedValid = Number.isFinite(routeSpeedKt) && routeSpeedKt >= 1 && routeSpeedKt <= 60;
  const canCompute = !routeLoading && speedValid && routeWaypoints.length >= 2;
  const forecastGap = routeResult?.points.reduce((largest, point) => {
    if (!point.forecast_utc) return largest;
    const hours = Math.abs(Date.parse(point.forecast_utc) - Date.parse(point.eta_utc)) / HOUR;
    return Number.isFinite(hours) ? Math.max(largest, hours) : largest;
  }, 0) ?? 0;

  // Scroll only the planner. On shorter maps, controls can fill the whole drawer.
  useEffect(() => {
    const feedback = routeFeedback.current;
    if (feedback?.parentElement) feedback.parentElement.scrollTop = feedback.offsetTop - 8;
  }, [routeError, routeResult]);

  const invalidateRoute = useCallback(() => {
    ++routeRequest.current;
    setRouteLoading(false);
    setRouteResult(null);
    setRouteError(null);
  }, []);
  const changeSpeed = (value: number) => {
    invalidateRoute();
    setRouteSpeedKt(value);
  };
  useEffect(() => () => { ++routeRequest.current; }, []);

  const hfRxMeta = dashboard?.hf_rx_meta ?? null;
  const isHfRxActive = Boolean(hfRxMeta?.active);
  const hfRxPacketId = isHfRxActive ? (hfRxMeta?.packet_id ?? null) : null;
  const showBuoys = layers.buoys !== false;
  const showHfRx = layers.hf_rx !== false;
  const offlineMapEnabled = Boolean(layers.offline_map);
  const offlineModeActive = offlineMapEnabled || isHfRxActive;

  const dashboardSynoptic = dashboard?.synoptic ?? null;
  // Negative slots are completed UTC observation hours in the replay view.
  // Only nonnegative model leads can reach the viewport endpoint.
  const replay = useMapHistory(location, isHfRxActive, forecastHour);
  const [replayPlan, setReplayPlan] = useState<{ cycle: number; hours: number[] }>({ cycle: NaN, hours: [] });
  const replayCycleRef = useRef<number | null>(null);
  replayCycleRef.current = replay.active ? replayPlan.cycle : null;
  const inHistory = !isHfRxActive && forecastHour < 0;
  const stationIds = historyStations(location, dashboardSynoptic?.metar_pins ?? [], dashboard?.weather.metar?.icao);
  const requestedModel = replay.active ? "gfs" : modelChoice;
  const observedGrid = useMapObservations(isHfRxActive || forecastHour !== 0 ? null : viewportSynoptic,
    !!layers.metar_pins || !!probe, showBuoys);
  const candidate = isHfRxActive ? dashboardSynoptic :
    (observedGrid ?? viewportSynoptic ?? (requestedModel === "auto" ? dashboardSynoptic : null));
  // Never paint the last frame under the new lead time while a slice loads.
  const synoptic = isHfRxActive || ((candidate?.forecast_hour ?? 0) === forecastHour && !frameError &&
    !(replay.active && mesoLoading))
    ? candidate : null;
  const packetPins = inboxReady ? pins : synoptic?.hf_rx_pins;
  const availableFhrs = useMemo(() => replay.active ? replayPlan.hours :
    frameHours(candidate), [candidate, replay.active, replayPlan]);
  const [clock, setClock] = useState(Date.now);
  useEffect(() => {
    const id = window.setInterval(() => setClock(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);
  const imagery = synoptic?.rainviewer?.radar.length || synoptic?.rainviewer?.satellite.length
    ? synoptic.rainviewer : dashboardSynoptic?.rainviewer ?? synoptic?.rainviewer;
  const radarFrames = radarHistory(imagery?.radar ?? [], clock);
  const lastPast = radarFrames.filter(f => f.kind === "past").at(-1);
  const satFrames = (imagery?.satellite ?? []).filter(f => imageCurrent(f.time, clock, 90));
  const satellite = satFrames.at(-1);
  const nexradHdUrl = synoptic?.rainviewer?.nexrad_hd_tile_url || DEFAULT_NEXRAD_HD_URL;
  const isForecastMode = !isHfRxActive && forecastHour !== 0;
  const isHrrrTier = synoptic?.model_tier === "HRRR 3km";
  const isHrrrWarming = !isHrrrTier && !isHfRxActive && Boolean(synoptic?.hrrr_warming);

  // Hide live current radar/satellite when scrubbing future GFS forecast hours OR in off-grid HF-RX mode
  const radarEnabled = !isForecastMode && !offlineModeActive && !!layers.radar;
  const mrms = useMrms(mapReady ? mapRef.current : null, radarEnabled && mrmsInView, clock, looping, radarIdx, palette);
  const useTileRadar = radarEnabled && !mrms.scan && !mrms.pending;
  const loopCount = mrms.count >= 2 ? mrms.count : radarFrames.length;
  const useNexradHd = useTileRadar && !looping && radarHdMode;
  const activeSatUrl =
    !isForecastMode && !offlineModeActive && layers.sat_ir && satFrames.length > 0
      ? satFrames[satFrames.length - 1].tile_url
      : null;
  const visibleRadarFrame =
    useTileRadar && radarFrames.length > 0
      ? looping ? radarFrames[Math.min(radarIdx, radarFrames.length - 1)] : lastPast
      : null;
  const activeRadarUrl = visibleRadarFrame?.tile_url ?? null;
  const activeNexradUrl = useNexradHd ? nexradHdUrl : null;
  const hasProbe = probe !== null;
  const retry = () => {
    recentViews.current.clear();
    setFrameError("");
    lastVpKeyRef.current = "";
    triggerViewportFetchRef.current(true);
  };
  const chooseHour = (h: number, target?: number) => {
    if (isHfRxActive) return;
    setFhrPlaying(false);
    setRequestedTime(target ?? (h > 0 && candidate?.valid_time ? modelRun(candidate) + h * HOUR : null));
    if (h === forecastHour && frameError) retry();
    setForecastHour(h);
  };
  useEffect(() => {
    if (chartRequest) {
      if (replay.active) replay.close();
      chooseHour(chartRequest.hour, chartRequest.target);
    }
  }, [chartRequest]);
  useEffect(() => {
    if (!inHistory) return;
    setProbe(null);
    setRouteOpen(false);
    setRouteAddWpMode(false);
    setLayerOpen(false);
    setLegendOpen(false);
    setSelectedHfRx(null);
  }, [inHistory]);
  useEffect(() => {
    if (!radarEnabled || loopCount < 2) setLooping(false);
    if (isForecastMode || !showBuoys) setSelectedBuoy(null);
    if (!showHfRx) setSelectedHfRx(null);
  }, [radarEnabled, showHfRx, showBuoys, loopCount]);

  const dashboardSynRef = useRef<SynopticPayload | null>(dashboardSynoptic);
  const vpSynRef = useRef<SynopticPayload | null>(viewportSynoptic);
  const fhrRef = useRef<number>(forecastHour);
  const locationRef = useRef<SavedLocation>(location);
  const availableFhrsRef = useRef<number[]>(availableFhrs);
  const onForecastChangeRef = useRef(onForecastChange);
  const triggerViewportFetchRef = useRef<(force?: boolean) => void>(() => {});
  const awaitingRegion = useRef(false);
  const isHfRxActiveRef = useRef<boolean>(isHfRxActive);
  const routeAddWpModeRef = useRef<boolean>(routeAddWpMode);
  const showBuoysRef = useRef<boolean>(showBuoys);
  const showHfRxRef = useRef<boolean>(showHfRx);
  dashboardSynRef.current = dashboardSynoptic;
  vpSynRef.current = viewportSynoptic;
  fhrRef.current = forecastHour;
  locationRef.current = location;
  availableFhrsRef.current = availableFhrs;
  onForecastChangeRef.current = onForecastChange;
  isHfRxActiveRef.current = isHfRxActive;
  routeAddWpModeRef.current = routeAddWpMode;
  showBuoysRef.current = showBuoys;
  showHfRxRef.current = showHfRx;

  // Notify parent (e.g. WeatherView) whenever forecastHour or synoptic updates
  useEffect(() => {
    // The station panels and decode queue continue to describe the dashboard.
    onForecastChangeRef.current?.(Math.max(0, forecastHour), synoptic);
  }, [forecastHour, synoptic]);

  // Measure top overlay bar so watermark & legend never collide when toolbar wraps
  useEffect(() => {
    const el = topBarRef.current;
    if (!el) return;
    const update = () => {
      setTopBarBottom(Math.max(38, Math.ceil(el.offsetHeight + 13)));
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Allow Escape to dismiss popovers cleanly in priority order
  useEffect(() => {
    if (!layerOpen && !hasProbe && !legendOpen && !selectedBuoy && !selectedHfRx && !routeAddWpMode && !routeOpen) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !document.querySelector(".modal-backdrop,dialog[open]")) {
        if (layerOpen) {
          setLayerOpen(false);
        } else if (selectedHfRx) {
          setSelectedHfRx(null);
        } else if (selectedBuoy) {
          setSelectedBuoy(null);
        } else if (routeAddWpMode) {
          setRouteAddWpMode(false);
        } else if (legendOpen) {
          setLegendOpen(false);
        } else if (hasProbe) {
          setProbe(null);
        } else if (routeOpen) {
          setRouteOpen(false);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hasProbe, layerOpen, legendOpen, selectedBuoy, selectedHfRx, routeAddWpMode, routeOpen]);

  // Fetch offline vector coastlines + 15° graticule once on map load (silently tolerate errors)
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady || offlineGeoLoadedRef.current) return;
    offlineGeoLoadedRef.current = true;
    let disposed = false;

    Promise.allSettled([api.offlineCoastlines(), api.offlineGraticule(15)]).then(
      ([coastRes, gratRes]) => {
        if (disposed || !mapRef.current || !mapRef.current.getStyle()) return;
        const m = mapRef.current;
        const beforeId = m.getLayer("esri-dark-base-layer") ? "esri-dark-base-layer" : undefined;

        if (coastRes.status === "fulfilled" && coastRes.value) {
          try {
            if (!m.getSource("offline-coast-src")) {
              m.addSource("offline-coast-src", {
                type: "geojson",
                data: coastRes.value as unknown as maplibregl.GeoJSONSourceSpecification["data"],
              });
            }
            if (!m.getLayer("offline-coast-fill")) {
              m.addLayer(
                {
                  id: "offline-coast-fill",
                  type: "fill",
                  source: "offline-coast-src",
                  paint: {
                    "fill-color": "#101a26",
                    "fill-opacity": 0.55,
                  },
                },
                beforeId
              );
            }
            if (!m.getLayer("offline-coast-line")) {
              m.addLayer(
                {
                  id: "offline-coast-line",
                  type: "line",
                  source: "offline-coast-src",
                  paint: {
                    "line-color": "#4f7d99",
                    "line-width": 1.0,
                    "line-opacity": 0.58,
                  },
                },
                beforeId
              );
            }
          } catch {
            // Silently ignore malformed offline GeoJSON
          }
        }

        if (gratRes.status === "fulfilled" && gratRes.value) {
          try {
            if (!m.getSource("offline-graticule-src")) {
              m.addSource("offline-graticule-src", {
                type: "geojson",
                data: gratRes.value as unknown as maplibregl.GeoJSONSourceSpecification["data"],
              });
            }
            if (!m.getLayer("offline-graticule-line")) {
              m.addLayer(
                {
                  id: "offline-graticule-line",
                  type: "line",
                  source: "offline-graticule-src",
                  paint: {
                    "line-color": "#477896",
                    "line-width": 0.7,
                    "line-opacity": 0.22,
                  },
                },
                beforeId
              );
            }
          } catch {
            // Silently ignore malformed graticule GeoJSON
          }
        }

        setOfflineLayersReady(true);
      }
    );

    return () => {
      disposed = true;
    };
  }, [mapReady]);

  // Toggle visibility/contrast of Offline Vector Coastlines + Graticule vs Esri raster tiles
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady || !map.getStyle()) return;

    const vis = offlineModeActive ? "none" : "visible";
    if (map.getLayer("esri-dark-base-layer")) {
      map.setLayoutProperty("esri-dark-base-layer", "visibility", vis);
    }
    if (map.getLayer("esri-dark-ref-layer")) {
      map.setLayoutProperty("esri-dark-ref-layer", "visibility", vis);
    }
    if (map.getLayer("bg")) {
      map.setPaintProperty("bg", "background-color", offlineModeActive ? "#060d18" : "#080c12");
    }

    if (map.getLayer("offline-coast-fill")) {
      map.setPaintProperty(
        "offline-coast-fill",
        "fill-color",
        offlineModeActive ? "#0f1f30" : "#101a26"
      );
      map.setPaintProperty(
        "offline-coast-fill",
        "fill-opacity",
        offlineModeActive ? 0.96 : 0.55
      );
    }
    if (map.getLayer("offline-coast-line")) {
      map.setPaintProperty(
        "offline-coast-line",
        "line-color",
        offlineModeActive ? (isHfRxActive ? "#67e8f9" : "#38bdf8") : "#4f7d99"
      );
      map.setPaintProperty(
        "offline-coast-line",
        "line-width",
        offlineModeActive ? 1.35 : 0.95
      );
      map.setPaintProperty(
        "offline-coast-line",
        "line-opacity",
        offlineModeActive ? 0.88 : 0.58
      );
    }
    if (map.getLayer("offline-graticule-line")) {
      if (offlineModeActive) {
        map.setPaintProperty("offline-graticule-line", "line-color", [
          "case",
          ["coalesce", ["get", "is_equator"], false],
          "#f59e0b",
          ["coalesce", ["get", "is_tropic"], false],
          "#22d3ee",
          ["coalesce", ["get", "major"], false],
          "#60a5fa",
          "#38bdf8",
        ]);
        map.setPaintProperty("offline-graticule-line", "line-width", [
          "case",
          ["coalesce", ["get", "is_equator"], false],
          1.2,
          ["coalesce", ["get", "major"], false],
          0.95,
          0.65,
        ]);
        map.setPaintProperty("offline-graticule-line", "line-opacity", [
          "case",
          ["coalesce", ["get", "is_equator"], false],
          0.55,
          ["coalesce", ["get", "is_tropic"], false],
          0.38,
          ["coalesce", ["get", "major"], false],
          0.36,
          0.2,
        ]);
      } else {
        map.setPaintProperty("offline-graticule-line", "line-color", "#477896");
        map.setPaintProperty("offline-graticule-line", "line-width", 0.7);
        map.setPaintProperty("offline-graticule-line", "line-opacity", 0.22);
      }
    }
  }, [mapReady, offlineLayersReady, offlineModeActive, isHfRxActive]);

  // Lazily load passage route presets when Route Planner opens
  useEffect(() => {
    if (!routeOpen || Object.keys(routePresets).length > 0) return;
    let cancelled = false;
    api
      .routePresets()
      .then((res) => {
        if (!cancelled && res?.presets) {
          setRoutePresets(res.presets);
        }
      })
      .catch(() => {
        // Silently tolerate preset load failure
      });
    return () => {
      cancelled = true;
    };
  }, [routeOpen, routePresets]);

  // Sync map cursor for interactive pin selection & route waypoint placement
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    map.getCanvas().style.cursor = routeAddWpMode ? "crosshair" : "";
  }, [routeAddWpMode, mapReady]);

  // Keyboard forecast scrubbing (ArrowLeft / ArrowRight / Space) when no input or modal is active
  useEffect(() => {
    const isEditable = (el: EventTarget | null) => {
      if (!(el instanceof HTMLElement)) return false;
      const tag = el.tagName;
      return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable;
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (isHfRxActiveRef.current) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isEditable(e.target) || isEditable(document.activeElement)) return;
      if (e.defaultPrevented || document.querySelector(".modal-backdrop,dialog[open]")) return;
      if (e.target instanceof Element && e.target.closest('button,a,summary,[role="button"],[role="separator"],[role="tab"],[role="slider"],tr[tabindex]')) return;

      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        e.stopPropagation();
        const fhrs = availableFhrsRef.current;
        if (fhrs.length === 0) return;
        setFhrPlaying(false);
        setRequestedTime(null);
        setForecastHour((prev) => {
          const idx = fhrs.indexOf(prev);
          if (idx === -1) return fhrs[0];
          const nextIdx =
            e.key === "ArrowRight"
              ? Math.min(fhrs.length - 1, idx + 1)
              : Math.max(0, idx - 1);
          return fhrs[nextIdx];
        });
      } else if (e.code === "Space" || e.key === " ") {
        e.preventDefault();
        e.stopPropagation();
        if (e.repeat) return;
        if (frameError) retry();
        setFhrPlaying((p) => !p);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [frameError]);

  // Radar loop timer
  useEffect(() => {
    if (!looping || loopCount < 2) return;
    const id = window.setInterval(() => {
      setRadarIdx((prev) => (prev + 1) % loopCount);
    }, 750);
    return () => window.clearInterval(id);
  }, [looping, loopCount]);

  // Initialize MapLibre GL with deep zoom (z18) and proper raster maxzoom for crisp overzooming
  useEffect(() => {
    const container = mapDivRef.current;
    if (!container || mapRef.current) return;
    let disposed = false;

    const map = new maplibregl.Map({
      container,
      style: {
        version: 8,
        sources: {
          "esri-dark-base": {
            type: "raster",
            tiles: [
              "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}",
            ],
            tileSize: 256,
            maxzoom: 16,
            attribution: "© Esri · NOAA MRMS · IEM NEXRAD · Open-Meteo · RainViewer",
          },
          "esri-dark-ref": {
            type: "raster",
            tiles: [
              "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}",
            ],
            tileSize: 256,
            maxzoom: 16,
          },
        },
        layers: [
          {
            id: "bg",
            type: "background",
            paint: { "background-color": "#080c12" },
          },
          {
            id: "esri-dark-base-layer",
            type: "raster",
            source: "esri-dark-base",
            paint: {
              "raster-brightness-max": 0.72,
              "raster-contrast": 0.22,
              "raster-saturation": -0.25,
            },
          },
          {
            id: "esri-dark-ref-layer",
            type: "raster",
            source: "esri-dark-ref",
            paint: {
              "raster-opacity": 0.55,
            },
          },
        ],
      },
      center: [location.lon, location.lat],
      zoom: 4.1,
      minZoom: 2,
      maxZoom: 18,
      attributionControl: { compact: true },
    });

    const onPointerDown = (e: PointerEvent) => {
      if (pointerIdRef.current !== null && pointerIdRef.current !== e.pointerId) {
        dragExceededRef.current = true;
        return;
      }
      if (e.pointerType === "mouse" && e.button !== 0) return;
      pointerIdRef.current = e.pointerId;
      pointerDownPosRef.current = { x: e.clientX, y: e.clientY };
      dragExceededRef.current = false;
    };

    const onPointerMove = (e: PointerEvent) => {
      if (pointerIdRef.current !== e.pointerId || !pointerDownPosRef.current) return;
      if (
        Math.hypot(
          e.clientX - pointerDownPosRef.current.x,
          e.clientY - pointerDownPosRef.current.y
        ) > DRAG_CLICK_THRESHOLD_PX
      ) {
        dragExceededRef.current = true;
      }
    };

    const onPointerUp = (e: PointerEvent) => {
      if (pointerIdRef.current !== e.pointerId) return;
      if (
        pointerDownPosRef.current &&
        Math.hypot(
          e.clientX - pointerDownPosRef.current.x,
          e.clientY - pointerDownPosRef.current.y
        ) > DRAG_CLICK_THRESHOLD_PX
      ) {
        dragExceededRef.current = true;
      }
      pointerIdRef.current = null;
    };

    const onPointerCancel = (e: PointerEvent) => {
      if (pointerIdRef.current !== e.pointerId) return;
      dragExceededRef.current = true;
      pointerIdRef.current = null;
      pointerDownPosRef.current = null;
    };

    const onLoad = () => {
      if (disposed) return;
      map.resize();
      setMapReady(true);
    };

    const onClick = (e: maplibregl.MapMouseEvent) => {
      if (fhrRef.current < 0) return;
      const start = pointerDownPosRef.current;
      const exceeded = dragExceededRef.current;
      dragExceededRef.current = false;
      pointerDownPosRef.current = null;
      if (exceeded) return;
      if (start && e.originalEvent) {
        const dist = Math.hypot(
          e.originalEvent.clientX - start.x,
          e.originalEvent.clientY - start.y
        );
        if (dist > DRAG_CLICK_THRESHOLD_PX) return;
      }

      // Route Planner waypoint placement mode intercepts map clicks
      if (routeAddWpModeRef.current) {
        const lat = Number(e.lngLat.lat.toFixed(4));
        const lon = Number(normalizeLon(e.lngLat.lng).toFixed(4));
        setRouteWaypoints((prev) => [
          ...prev,
          { name: `WP${prev.length + 1}`, lat, lon },
        ]);
        invalidateRoute();
        setRouteError(null);
        setSelectedBuoy(null);
        setSelectedHfRx(null);
        setHover(null);
        return;
      }

      // Check interactive HF-RX & NDBC Buoy pin hits before falling back to map probe
      const mx = e.point.x;
      const my = e.point.y;
      if (showHfRxRef.current) {
        for (let i = drawnHfRxRef.current.length - 1; i >= 0; i--) {
          const entry = drawnHfRxRef.current[i];
          if (Math.hypot(entry.x - mx, entry.y - my) < 15 || hitRectBox(mx, my, entry.box, 4)) {
            setSelectedHfRx(entry.pin);
            setSelectedBuoy(null);
            setProbe(null);
            setHover(null);
            return;
          }
        }
      }
      if (showBuoysRef.current) {
        for (let i = drawnBuoysRef.current.length - 1; i >= 0; i--) {
          const entry = drawnBuoysRef.current[i];
          if (Math.hypot(entry.x - mx, entry.y - my) < 14 || hitRectBox(mx, my, entry.box, 4)) {
            setSelectedBuoy(entry.buoy);
            setSelectedHfRx(null);
            setProbe(null);
            setHover(null);
            return;
          }
        }
      }

      setSelectedBuoy(null);
      setSelectedHfRx(null);
      setLayerOpen(false);
      setLegendOpen(false);
      setHover(null);
      setPointOnRight(mx < container.clientWidth / 2);
      setRouteOpen(false);
      const lat = e.lngLat.lat;
      const lon = normalizeLon(e.lngLat.lng);
      setProbe({ lat, lon, grid: latLonToMaidenhead6(lat, lon) });
    };

    container.addEventListener("pointerdown", onPointerDown, { passive: true });
    window.addEventListener("pointermove", onPointerMove, { passive: true });
    window.addEventListener("pointerup", onPointerUp, { passive: true });
    window.addEventListener("pointercancel", onPointerCancel, { passive: true });
    map.on("load", onLoad);
    map.on("click", onClick);

    mapRef.current = map;
    return () => {
      disposed = true;
      container.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerCancel);
      map.off("load", onLoad);
      map.off("click", onClick);
      pointerIdRef.current = null;
      pointerDownPosRef.current = null;
      dragExceededRef.current = false;
      if (vpTimerRef.current !== null) {
        window.clearTimeout(vpTimerRef.current);
        vpTimerRef.current = null;
      }
      if (hrrrTimerRef.current !== null) {
        window.clearTimeout(hrrrTimerRef.current);
        hrrrTimerRef.current = null;
      }
      if (rafIdRef.current !== null) {
        window.cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      abortRef.current?.abort();
      abortRef.current = null;
      activeTilesRef.current = {
        satUrl: null,
        radarUrl: null,
        nexradUrl: null,
      };
      map.remove();
      mapRef.current = null;
      offlineGeoLoadedRef.current = false;
      setOfflineLayersReady(false);
      setMapReady(false);
    };
  }, []);

  // Forecast Scrubber Play/Pause timer (steps through NOW -> +06h -> ... -> +72h)
  useEffect(() => {
    if (!fhrPlaying || isHfRxActive || replay.busy) return;
    const id = window.setInterval(() => {
      if (mesoLoading || frameError) return;
      setRequestedTime(null);
      setForecastHour((prev) => {
        const idx = availableFhrs.indexOf(prev);
        return availableFhrs[(idx + 1) % availableFhrs.length];
      });
    }, 1600);
    return () => window.clearInterval(id);
  }, [fhrPlaying, isHfRxActive, mesoLoading, frameError, availableFhrs, replay.busy]);

  // Immediately re-slice viewport whenever forecastHour changes (locked off during HF-RX)
  useEffect(() => {
    if (!mapReady || isHfRxActiveRef.current) return;
    setFrameError("");
    setHover(null);
    if (forecastHour !== 0) setLooping(false);
    if (forecastHour < 0) setViewportSynoptic(null);
    if (hrrrTimerRef.current !== null) {
      window.clearTimeout(hrrrTimerRef.current);
      hrrrTimerRef.current = null;
    }
    triggerViewportFetchRef.current(true);
  }, [forecastHour, mapReady]);

  // Off-Grid HF-RX Mode Lock: stop viewport fetches, clear overrides, and fly to received packet bounds
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;

    if (isHfRxActive) {
      wasHfRxActiveRef.current = true;
      if (vpTimerRef.current !== null) {
        window.clearTimeout(vpTimerRef.current);
        vpTimerRef.current = null;
      }
      if (hrrrTimerRef.current !== null) {
        window.clearTimeout(hrrrTimerRef.current);
        hrrrTimerRef.current = null;
      }
      abortRef.current?.abort();
      abortRef.current = null;
      lastVpKeyRef.current = "";
      setMesoLoading(false);
      setViewportSynoptic(null);
      setFrameError("");
      setRequestedTime(null);
      setForecastHour(0);
      setFhrPlaying(false);
      setLooping(false);
      setSelectedBuoy(null);
      setSelectedHfRx(null);
      setProbe(null);

      const fitKey = hfRxPacketId || "__active_hfrx__";
      if (lastFittedHfRxIdRef.current !== fitKey && dashboardSynoptic) {
        const b = dashboardSynoptic.bounds;
        const c = dashboardSynoptic.center;
        if (
          b &&
          Number.isFinite(b.lat_min) &&
          Number.isFinite(b.lat_max) &&
          Number.isFinite(b.lon_min) &&
          Number.isFinite(b.lon_max) &&
          b.lat_max > b.lat_min &&
          b.lon_max > b.lon_min
        ) {
          lastFittedHfRxIdRef.current = fitKey;
          const cw = map.getContainer()?.clientWidth || 0;
          const ch = map.getContainer()?.clientHeight || 0;
          const safePad = Math.max(8, Math.min(54, Math.floor(Math.min(cw, ch) * 0.14)));
          const fallbackLon = (b.lon_min + b.lon_max) / 2;
          const fallbackLat = (b.lat_min + b.lat_max) / 2;
          if (cw >= 120 && ch >= 120) {
            try {
              map.fitBounds(
                [
                  [b.lon_min, b.lat_min],
                  [b.lon_max, b.lat_max],
                ],
                { padding: safePad, maxZoom: 7.5, duration: mapDuration(700) }
              );
            } catch {
              map.easeTo({ center: [fallbackLon, fallbackLat], zoom: 5.0, duration: mapDuration(600) });
            }
          } else {
            map.easeTo({ center: [fallbackLon, fallbackLat], zoom: 5.0, duration: mapDuration(600) });
          }
        } else if (c && Number.isFinite(c.lat) && Number.isFinite(c.lon)) {
          lastFittedHfRxIdRef.current = fitKey;
          map.easeTo({ center: [c.lon, c.lat], zoom: 5.5, duration: mapDuration(700) });
        }
      }
      return;
    }

    if (wasHfRxActiveRef.current) {
      wasHfRxActiveRef.current = false;
      lastFittedHfRxIdRef.current = null;
      lastVpKeyRef.current = "";
      map.easeTo({
        center: [locationRef.current.lon, locationRef.current.lat],
        zoom: 4.1,
        duration: mapDuration(600),
      });
    }
  }, [mapReady, isHfRxActive, hfRxPacketId, dashboardSynoptic]);

  // Fly smoothly and reset viewport override when active QTH changes
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    if (vpTimerRef.current !== null) {
      window.clearTimeout(vpTimerRef.current);
      vpTimerRef.current = null;
    }
    if (hrrrTimerRef.current !== null) {
      window.clearTimeout(hrrrTimerRef.current);
      hrrrTimerRef.current = null;
    }
    hrrrRetryRef.current = { key: "", count: 0 };
    abortRef.current?.abort();
    abortRef.current = null;
    lastVpKeyRef.current = "";
    setMesoLoading(false);
    setViewportSynoptic(null);
    setFrameError("");
    setRequestedTime(null);
    setForecastHour(0);
    setFhrPlaying(false);
    setProbe(null);
    setSelectedBuoy(null);
    setSelectedHfRx(null);
    if (isHfRxActiveRef.current) return;
    // The constructor already centers the map. Animating to the same point
    // on mount emitted a second moveend and cancelled the first request.
    const center = map.getCenter();
    if (Math.abs(center.lat - location.lat) > 1e-6 || Math.abs(center.lng - location.lon) > 1e-6 ||
        Math.abs(map.getZoom() - 4.1) > 1e-6) {
      map.easeTo({ center: [location.lon, location.lat], zoom: 4.1, duration: mapDuration(700) });
    }
  }, [location.id, location.lat, location.lon, mapReady]);

  // Viewport slicing across ALL zoom levels (z2.0 global -> z18 street) + forecast hour fhr
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;

    const handleMoveEnd = (force = false) => {
      awaitingRegion.current = false;
      const bnd = map.getBounds();
      const zoom = map.getZoom();
      const latMin = Math.max(-80, bnd.getSouth());
      const latMax = Math.min(80, bnd.getNorth());
      const lonMin = bnd.getWest();
      const lonMax = bnd.getEast();
      const latSpan = Math.max(0.01, latMax - latMin);
      const lonSpan = Math.max(0.01, lonMax - lonMin);
      const activeFhr = fhrRef.current;
      const loc = locationRef.current;

      const zRounded = Math.round(zoom * 10) / 10;
      setZoomReadout((prev) => (prev === zRounded ? prev : zRounded));
      const center = map.getCenter();
      setMrmsInView(inMrms(center.lat, center.lng));
      setRadarHdMode(
        !isHfRxActiveRef.current &&
          zoom >= 6.5 &&
          boundsOverlapConus(latMax, latMin, lonMin, lonMax)
      );

      if (vpTimerRef.current !== null) {
        window.clearTimeout(vpTimerRef.current);
        vpTimerRef.current = null;
      }

      // Packets and historical observations never request a model slice.
      if (isHfRxActiveRef.current || activeFhr < 0) {
        if (hrrrTimerRef.current !== null) {
          window.clearTimeout(hrrrTimerRef.current);
          hrrrTimerRef.current = null;
        }
        abortRef.current?.abort();
        abortRef.current = null;
        setMesoLoading(false);
        return;
      }

      // A pan back into a cached viewport also cancels outstanding work.
      abortRef.current?.abort();
      abortRef.current = null;
      setMesoLoading(false);
      const baseSyn = dashboardSynRef.current;
      const curSyn = vpSynRef.current ?? baseSyn;
      const curFhr = curSyn?.forecast_hour ?? 0;
      const outsideBase = baseSyn
        ? isSignificantlyOutside(latMin, latMax, lonMin, lonMax, baseSyn.bounds)
        : true;
      const outsideCur = curSyn
        ? isSignificantlyOutside(latMin, latMax, lonMin, lonMax, curSyn.bounds)
        : true;
      const curLonSpan = curSyn ? Math.max(0.1, curSyn.bounds.lon_max - curSyn.bounds.lon_min) : 0;
      const curLatSpan = curSyn ? Math.max(0.1, curSyn.bounds.lat_max - curSyn.bounds.lat_min) : 0;
      // Zoomed out wider than currently loaded synoptic box (fixes z2.0-z3.5 hard rectangle cutoff!)
      const widerThanCur = lonSpan > curLonSpan * 1.12 || latSpan > curLatSpan * 1.12;

      // Return to base dashboard slice only when back inside regional zoom & fhr=0 & base covers viewport
      if (
        !force &&
        requestedModel === "auto" &&
        activeFhr === 0 &&
        zoom >= 3.8 &&
        zoom < 5.5 &&
        !outsideBase &&
        baseSyn &&
        lonSpan <= (baseSyn.bounds.lon_max - baseSyn.bounds.lon_min) * 1.05
      ) {
        if (hrrrTimerRef.current !== null) {
          window.clearTimeout(hrrrTimerRef.current);
          hrrrTimerRef.current = null;
        }
        setFrameError("");
        if (vpSynRef.current) {
          setViewportSynoptic(null);
          lastVpKeyRef.current = "";
        }
        return;
      }

      const tier = requestedModel === "auto" ? (zoom >= 7.5 ? "regional" : "global") : requestedModel;
      const refSpan = Math.max(latSpan, lonSpan);
      const quant = refSpan > 40 ? 2.0 : refSpan > 16 ? 1.0 : refSpan >= 6 ? 0.5 : refSpan >= 2 ? 0.2 : 0.1;
      const q = (v: number) => (Math.round(v / quant) * quant).toFixed(2);
      // The dashboard often finishes after the first map request. A late
      // dashboard for the same run should not invalidate those early views.
      const cycle = replayCycleRef.current ?? "live";
      const obsolete = (grid: SynopticPayload) => cycle === "live" && grid.model === "gfs" &&
        baseSyn?.model === "gfs" && modelRun(grid) < modelRun(baseSyn);
      const context = `${loc.lat}:${loc.lon}:${cycle}:f${activeFhr}:${tier}:`;
      const key = context + [latMin, latMax, lonMin, lonMax].map(q).join(":");
      const hit = recentViews.current.get(key);
      if (hit && !obsolete(hit)) {
        if (hrrrTimerRef.current !== null) window.clearTimeout(hrrrTimerRef.current);
        hrrrTimerRef.current = null;
        setFrameError("");
        lastVpKeyRef.current = key;
        setViewportSynoptic(hit);
        return;
      }

      if (
        !force &&
        recentViews.current.get(lastVpKeyRef.current) &&
        vpSynRef.current && !obsolete(vpSynRef.current) && lastVpKeyRef.current.startsWith(context) &&
        curFhr === activeFhr &&
        !outsideCur &&
        !widerThanCur
      ) {
        // The server's smallest padded slice is 0.696° across. Don't
        // stretch a whole state grid over a street-level view.
        if (Math.max(curLatSpan, curLonSpan) <= 0.7) return;
        if (latSpan > curLatSpan * 0.62 && lonSpan > curLonSpan * 0.62) return;
      }

      if (key !== lastVpKeyRef.current && hrrrTimerRef.current !== null) {
        window.clearTimeout(hrrrTimerRef.current);
        hrrrTimerRef.current = null;
      }

      setMesoLoading(true);
      setFrameError("");
      const delayMs = force ? 0 : 120;
      const runFetch = () => {
        if (hrrrTimerRef.current !== null) {
          window.clearTimeout(hrrrTimerRef.current);
          hrrrTimerRef.current = null;
        }
        abortRef.current?.abort();
        const ctrl = new AbortController();
        abortRef.current = ctrl;
        setMesoLoading(true);
        api
          .synopticViewport(
            latMin,
            latMax,
            lonMin,
            lonMax,
            zoom,
            ctrl.signal,
            activeFhr,
            loc.lat,
            loc.lon,
            requestedModel
          )
          .then((data) => {
            if (ctrl.signal.aborted || activeFhr !== fhrRef.current || isHfRxActiveRef.current) return;
            if (!acceptsFrame(data, activeFhr) ||
                (replayCycleRef.current != null && modelRun(data) !== replayCycleRef.current)) {
              throw new Error("Requested frame unavailable");
            }
            setFrameError("");
            if (cacheableGrid(data, requestedModel)) recentViews.current.set(key, data);
            lastVpKeyRef.current = key;
            setViewportSynoptic(data);

            // Auto-upgrade to HRRR 3km once background warmup download completes (max 2 retries per viewport key)
            if (data.hrrr_warming && data.model_tier !== "HRRR 3km") {
              const curRetry = hrrrRetryRef.current;
              const nextCount = (curRetry.key === key ? curRetry.count : 0) + 1;
              if (nextCount <= HRRR_WARM_MAX_RETRIES) {
                hrrrRetryRef.current = { key, count: nextCount };
                hrrrTimerRef.current = window.setTimeout(() => {
                  hrrrTimerRef.current = null;
                  triggerViewportFetchRef.current(true);
                }, HRRR_WARM_RETRY_MS);
              }
            } else if (hrrrRetryRef.current.key === key) {
              hrrrRetryRef.current = { key: "", count: 0 };
            }
          })
          .catch((err) => {
            if (ctrl.signal.aborted || (err as { name?: string })?.name === "AbortError") return;
            lastVpKeyRef.current = "";
            setFrameError(activeFhr ? `+${activeFhr}h grid unavailable` : "Viewport unavailable");
            setFhrPlaying(false);
          })
          .finally(() => {
            if (abortRef.current === ctrl) {
              abortRef.current = null;
              setMesoLoading(false);
            }
          });
      };

      if (delayMs === 0) {
        runFetch();
      } else {
        vpTimerRef.current = window.setTimeout(runFetch, delayMs);
      }
    };

    triggerViewportFetchRef.current = handleMoveEnd;

    const handleZoomLive = () => {
      const zRounded = Math.round(map.getZoom() * 10) / 10;
      setZoomReadout((prev) => (prev === zRounded ? prev : zRounded));
    };

    const onMoveEnd = () => handleMoveEnd(false);
    // At the initial regional zoom the dashboard usually covers the screen.
    // Recheck bounds when it arrives. Pans, zooms and hour changes bypass
    // this wait, and a slow or failed dashboard cannot strand the map.
    const initialBounds = map.getBounds();
    const regionalWidth = 36; // get_synoptic_map covers 18 degrees either side of Home.
    awaitingRegion.current = requestedModel === "auto" && !dashboardSynRef.current && !isHfRxActiveRef.current && fhrRef.current === 0 &&
      initialBounds.getEast() - initialBounds.getWest() <= regionalWidth * 1.05;
    if (!awaitingRegion.current) handleMoveEnd(false);
    const fallback = window.setTimeout(() => {
      if (awaitingRegion.current) handleMoveEnd(false);
    }, 2500);
    map.on("moveend", onMoveEnd);
    map.on("zoom", handleZoomLive);
    return () => {
      window.clearTimeout(fallback);
      awaitingRegion.current = false;
      map.off("moveend", onMoveEnd);
      map.off("zoom", handleZoomLive);
      if (vpTimerRef.current !== null) {
        window.clearTimeout(vpTimerRef.current);
        vpTimerRef.current = null;
      }
      if (hrrrTimerRef.current !== null) {
        window.clearTimeout(hrrrTimerRef.current);
        hrrrTimerRef.current = null;
      }
      abortRef.current?.abort();
      abortRef.current = null;
      setMesoLoading(false);
    };
  }, [mapReady, requestedModel]);

  useEffect(() => {
    if (awaitingRegion.current && dashboard?.wx_bundle) triggerViewportFetchRef.current(false);
  }, [dashboard]);

  // Swap fallback tiles and the WebGL overlay before the next map frame.
  React.useLayoutEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady || !map.getStyle()) return;

    const removeIf = (id: string) => {
      if (map.getLayer(id)) map.removeLayer(id);
      if (map.getSource(id)) map.removeSource(id);
    };

    const refBeforeId = map.getLayer("esri-dark-ref-layer")
      ? "esri-dark-ref-layer"
      : undefined;

    const syncRaster = (
      id: string,
      prevUrl: string | null,
      nextUrl: string | null,
      maxzoom: number,
      paint: maplibregl.RasterLayerSpecification["paint"],
      beforeId: string | undefined
    ): boolean => {
      const layerExists = Boolean(map.getLayer(id));
      if (nextUrl === null) {
        if (prevUrl !== null || layerExists || map.getSource(id)) {
          removeIf(id);
        }
        return false;
      }
      if (prevUrl === nextUrl && layerExists) return true;
      removeIf(id);
      map.addSource(id, {
        type: "raster",
        tiles: [nextUrl],
        tileSize: 256,
        maxzoom,
      });
      map.addLayer(
        {
          id,
          type: "raster",
          source: id,
          paint,
        },
        beforeId
      );
      return true;
    };

    const prev = activeTilesRef.current;

    // Sync top-to-bottom so layer z-order stays strictly: sat-ir < radar < nexrad-hd < esri-dark-ref
    const hasNexrad = syncRaster(hdLayer, prev.nexradUrl, activeNexradUrl, 12, radarPaint, refBeforeId);
    const radarBeforeId = hasNexrad ? hdLayer : refBeforeId;
    const hasRadar = syncRaster(historyLayer, prev.radarUrl, activeRadarUrl, 7, radarPaint, radarBeforeId);
    const satBeforeId = map.getLayer(mrmsLayer) ? mrmsLayer : hasRadar ? historyLayer : radarBeforeId;

    const satMaxZoom =
      activeSatUrl &&
      (activeSatUrl.includes("iem.") || activeSatUrl.includes("mesonet."))
        ? 8
        : 7;
    syncRaster(
      "sat-ir-layer",
      prev.satUrl,
      activeSatUrl,
      satMaxZoom,
      { "raster-saturation": -0.5, "raster-opacity": 0.42 },
      satBeforeId
    );

    activeTilesRef.current = {
      satUrl: activeSatUrl,
      radarUrl: activeRadarUrl,
      nexradUrl: activeNexradUrl,
    };
    if (hasRadar || hasNexrad) return watchRadar(map, setRadarDisplay);
  }, [mapReady, activeSatUrl, activeRadarUrl, activeNexradUrl, !!mrms.scan]);

  // Synchronized High-DPI Meteorological Canvas Overlay
  const renderOverlay = useCallback(() => {
    const map = mapRef.current;
    const canvas = canvasRef.current;
    if (!map || !canvas) return;

    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.floor(rect.width * dpr));
    const h = Math.max(1, Math.floor(rect.height * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }

    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, rect.width, rect.height);

    const cs = getComputedStyle(document.documentElement);
    const accent = cs.getPropertyValue("--accent").trim() || "#58a6ff";
    const okColor = cs.getPropertyValue("--ok").trim() || "#3fb950";
    const warnColor = cs.getPropertyValue("--warn").trim() || "#f59e0b";
    const errColor = cs.getPropertyValue("--err").trim() || "#f85149";

    const zoom = map.getZoom();

    // 0. Zoom-adaptive Tactical Lat/Lon Graticule
    ctx.save();
    ctx.strokeStyle = "rgba(130, 165, 205, 0.11)";
    ctx.fillStyle = "rgba(130, 165, 205, 0.36)";
    ctx.lineWidth = 0.8;
    ctx.font = '500 9px "JetBrains Mono", monospace';
    const bnd = map.getBounds();
    const gratStep =
      zoom >= 13 ? 0.01 : zoom >= 10.5 ? 0.05 : zoom >= 8.5 ? 0.25 : zoom >= 6.5 ? 1 : zoom >= 5.2 ? 2 : 5;
    const gratDec = gratStep < 0.05 ? 2 : gratStep < 1 ? 2 : 0;
    const latStart = Math.floor(bnd.getSouth() / gratStep) * gratStep;
    const latEnd = Math.ceil(bnd.getNorth() / gratStep) * gratStep;
    const lonStart = Math.floor(bnd.getWest() / gratStep) * gratStep;
    const lonEnd = Math.ceil(bnd.getEast() / gratStep) * gratStep;
    for (let lt = latStart; lt <= latEnd + 1e-6; lt += gratStep) {
      if (lt < -80 || lt > 80) continue;
      const p0 = map.project([bnd.getWest(), lt]);
      const p1 = map.project([bnd.getEast(), lt]);
      ctx.beginPath();
      ctx.moveTo(p0.x, p0.y);
      ctx.lineTo(p1.x, p1.y);
      ctx.stroke();
      if (p0.y > 42 && p0.y < rect.height - 46) {
        ctx.fillText(`${Math.abs(lt).toFixed(gratDec)}°${lt >= 0 ? "N" : "S"}`, 6, p0.y - 3);
      }
    }
    for (let ln = lonStart; ln <= lonEnd + 1e-6; ln += gratStep) {
      const p0 = map.project([ln, Math.max(-80, bnd.getSouth())]);
      const p1 = map.project([ln, Math.min(80, bnd.getNorth())]);
      ctx.beginPath();
      ctx.moveTo(p0.x, p0.y);
      ctx.lineTo(p1.x, p1.y);
      ctx.stroke();
    }
    ctx.restore();

    const drawnBarbs: { x: number; y: number; barb: SynopticPayload["wind_barbs"][number] }[] = [];
    const drawnMetars: { x: number; y: number; metar: SynopticPayload["metar_pins"][number] }[] = [];
    const drawnBuoys: DrawnBuoy[] = [];
    const drawnHfRx: DrawnHfRx[] = [];
    const wrapThresholdX = rect.width * ANTIMERIDIAN_WRAP_RATIO;
    const safeTop = Math.max(44, topBarBottom);
    const safeBottom = rect.height - 18; // keep map attribution clear

    // Unified screen-space collision box registry (QTH > Route WPs > H/L > Isobar Pills > HF-RX > Buoys > METARs > Barbs)
    const placedBoxes: RectBox[] = [];
    const hitsPlaced = (b: RectBox, pad = 3) =>
      placedBoxes.some(
        (p) =>
          b.x0 - pad < p.x1 &&
          b.x1 + pad > p.x0 &&
          b.y0 - pad < p.y1 &&
          b.y1 + pad > p.y0
      );
    const reserveBox = (b: RectBox) => {
      placedBoxes.push(b);
    };

    // Reserve Active QTH reticle + tag FIRST so nothing ever overlaps it
    const q = map.project([location.lon, location.lat]);
    const qTag = `${location.grid} · ${location.icao || location.name.split(",")[0]}`;
    ctx.font = '700 10.5px "JetBrains Mono", monospace';
    const qTw = ctx.measureText(qTag).width + 10;
    reserveBox({ x0: q.x - 18, y0: q.y - 18, x1: q.x + 16 + qTw, y1: q.y + 18 });

    // Pre-reserve numbered route waypoint circles so synoptic labels stay crisp around them
    if (routeWaypoints.length > 0) {
      for (const wp of routeWaypoints) {
        if (!Number.isFinite(wp.lat) || !Number.isFinite(wp.lon)) continue;
        const p = map.project([wp.lon, wp.lat]);
        if (p.x >= -16 && p.x <= rect.width + 16 && p.y >= -16 && p.y <= rect.height + 16) {
          reserveBox({ x0: p.x - 11, y0: p.y - 11, x1: p.x + 11, y1: p.y + 11 });
        }
      }
    }

    if (synoptic) {
      // 1. Solar Grayline Terminator & Night Veil tiled seamlessly across world copies (-360, 0, +360)
      if (layers.grayline && synoptic.grayline?.terminator_line?.length > 2) {
        ctx.save();
        for (const lonOffset of [-360, 0, 360]) {
          if (synoptic.grayline.night_polygon?.length > 2) {
            ctx.beginPath();
            synoptic.grayline.night_polygon.forEach(([lon, lat], idx) => {
              const p = map.project([lon + lonOffset, lat]);
              if (idx === 0) ctx.moveTo(p.x, p.y);
              else ctx.lineTo(p.x, p.y);
            });
            ctx.closePath();
            ctx.fillStyle = "rgba(4, 8, 18, 0.24)";
            ctx.fill();
          }

          const termPts = synoptic.grayline.terminator_line.map(([lon, lat]) =>
            map.project([lon + lonOffset, lat])
          );
          traceWrappedPolyline(ctx, termPts, wrapThresholdX);
          ctx.strokeStyle = warnColor;
          ctx.globalAlpha = 0.55;
          ctx.lineWidth = 1.4;
          ctx.setLineDash([5, 4]);
          ctx.stroke();
        }
        ctx.restore();
      }

      // 2. Smooth MSLP Isobars (curves drawn first, pills placed cleanly after H/L centers)
      const pendingIsoLabels: {
        pts: { x: number; y: number }[];
        hpa: number;
        color: string;
      }[] = [];
      if (layers.isobars && synoptic.isobars?.length) {
        ctx.save();
        for (const iso of synoptic.isobars) {
          const isLow = iso.hpa <= isobarLimitsHpa.low;
          const isHigh = iso.hpa >= isobarLimitsHpa.high;
          const isMajor = iso.hpa % 4 === 0;
          ctx.strokeStyle = isLow
            ? isMajor
              ? "rgba(248, 81, 73, 0.80)"
              : "rgba(248, 81, 73, 0.50)"
            : isHigh
            ? isMajor
              ? "rgba(88, 166, 255, 0.84)"
              : "rgba(88, 166, 255, 0.54)"
            : isMajor
            ? "rgba(148, 184, 218, 0.68)"
            : "rgba(148, 184, 218, 0.40)";
          ctx.lineWidth = isMajor ? 1.55 : 0.95;

          for (const line of iso.lines) {
            if (line.length < 2) continue;
            const pts = line.map(([lon, lat]) => map.project([lon, lat]));
            traceWrappedPolyline(ctx, pts, wrapThresholdX);
            ctx.stroke();
            pendingIsoLabels.push({
              pts,
              hpa: iso.hpa,
              color: isLow ? errColor : isHigh ? accent : "#b8d0e8",
            });
          }
        }
        ctx.restore();
      }

      // 3. Contiguous Baroclinic Thermal Fronts
      if (layers.fronts && synoptic.fronts?.length) {
        ctx.save();
        for (const front of synoptic.fronts) {
          const pts = front.coordinates.map(([lon, lat]) => map.project([lon, lat]));
          if (pts.length < 2) continue;
          const color = front.type === "cold" ? "#38bdf8" : "#f85149";
          ctx.strokeStyle = color;
          ctx.fillStyle = color;
          ctx.lineWidth = 2.2;
          ctx.setLineDash([7, 4]);
          // A fixed synoptic front can be much wider than the canvas.
          // Reject jumps across the world seam, not long local segments.
          const halfWorld = 256 * 2 ** zoom;
          traceWrappedPolyline(ctx, pts, halfWorld);
          ctx.stroke();

          for (let i = 0; i < pts.length - 1; i++) {
            const p0 = pts[i];
            const p1 = pts[i + 1];
            if (Math.abs(p1.x - p0.x) > halfWorld) continue;
            if (Math.hypot(p1.x - p0.x, p1.y - p0.y) < 18) continue;
            const mx = (p0.x + p1.x) / 2;
            const my = (p0.y + p1.y) / 2;
            if (mx < -8 || mx > rect.width + 8 || my < -8 || my > rect.height + 8) continue;
            const ang = Math.atan2(p1.y - p0.y, p1.x - p0.x);
            ctx.save();
            ctx.translate(mx, my);
            ctx.rotate(ang);
            if (front.type === "cold") {
              ctx.beginPath();
              ctx.moveTo(-4.5, 0);
              ctx.lineTo(4.5, 0);
              ctx.lineTo(0, 7.5);
              ctx.closePath();
              ctx.fill();
            } else {
              ctx.beginPath();
              ctx.arc(0, 0, 5, 0, Math.PI, true);
              ctx.fill();
            }
            ctx.restore();
          }
        }
        ctx.restore();
      }

      // 4. Real H & L Pressure Centers (collision-checked against QTH & each other)
      if (layers.isobars && synoptic.centers?.length) {
        ctx.save();
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        for (const c of synoptic.centers) {
          const p = map.project([c.lon, c.lat]);
          const pressure = fmtMapPressure(c.hpa, units);
          ctx.font = '700 9.5px "JetBrains Mono", monospace';
          const htw = ctx.measureText(pressure).width + 8;
          const halfWidth = Math.max(24, htw / 2 + 2);
          if (p.x < halfWidth || p.x > rect.width - halfWidth || p.y < safeTop + 20 || p.y > safeBottom - 34)
            continue;
          const box: RectBox = { x0: p.x - halfWidth, y0: p.y - 20, x1: p.x + halfWidth, y1: p.y + 34 };
          if (hitsPlaced(box, 6)) continue;
          reserveBox(box);

          const col = c.type === "H" ? "#38bdf8" : "#f85149";
          // Dark outer halo for crisp legibility over bright radar returns
          ctx.save();
          ctx.shadowColor = "rgba(0, 0, 0, 0.92)";
          ctx.shadowBlur = 9;
          ctx.beginPath();
          ctx.arc(p.x, p.y, 17, 0, Math.PI * 2);
          ctx.strokeStyle = "rgba(2, 6, 12, 0.95)";
          ctx.lineWidth = 4.2;
          ctx.stroke();

          ctx.fillStyle = "rgba(5, 9, 15, 0.93)";
          ctx.beginPath();
          ctx.arc(p.x, p.y, 16, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();

          ctx.beginPath();
          ctx.arc(p.x, p.y, 16, 0, Math.PI * 2);
          ctx.strokeStyle = col;
          ctx.lineWidth = 1.9;
          ctx.stroke();

          ctx.font = '800 17px "JetBrains Mono", monospace';
          ctx.lineJoin = "round";
          ctx.strokeStyle = "rgba(2, 6, 12, 0.94)";
          ctx.lineWidth = 3.2;
          ctx.strokeText(c.type, p.x, p.y - 0.5);
          ctx.fillStyle = col;
          ctx.fillText(c.type, p.x, p.y - 0.5);

          ctx.font = '700 9.5px "JetBrains Mono", monospace';
          traceRoundedRect(ctx, p.x - htw / 2, p.y + 18, htw, 13.5, 3);
          ctx.strokeStyle = "rgba(0, 0, 0, 0.92)";
          ctx.lineWidth = 2.6;
          ctx.stroke();
          ctx.fillStyle = "rgba(5, 9, 15, 0.94)";
          ctx.fill();
          ctx.save();
          ctx.globalAlpha = 0.58;
          ctx.strokeStyle = col;
          ctx.lineWidth = 0.9;
          ctx.stroke();
          ctx.restore();

          ctx.strokeStyle = "rgba(0, 0, 0, 0.85)";
          ctx.lineWidth = 2;
          ctx.strokeText(pressure, p.x, p.y + 25);
          ctx.fillStyle = "#f0f6fc";
          ctx.fillText(pressure, p.x, p.y + 25);
        }
        ctx.restore();
      }

      // 5. Non-overlapping Isobar Pressure Pills (scans along each contour for a clean spot)
      if (pendingIsoLabels.length > 0) {
        ctx.save();
        ctx.font = '700 9.5px "JetBrains Mono", monospace';
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.lineJoin = "round";
        const candidateFracs = [0.5, 0.32, 0.68, 0.18, 0.82];
        for (const item of pendingIsoLabels) {
          const label = fmtMapPressure(item.hpa, units, false);
          const tw = ctx.measureText(label).width + 9;
          for (const frac of candidateFracs) {
            const pt = item.pts[Math.floor((item.pts.length - 1) * frac)];
            if (!pt) continue;
            if (pt.x < 34 || pt.x > rect.width - 34 || pt.y < safeTop + 6 || pt.y > safeBottom - 8)
              continue;
            const box: RectBox = {
              x0: pt.x - tw / 2,
              y0: pt.y - 7.5,
              x1: pt.x + tw / 2,
              y1: pt.y + 7.5,
            };
            if (hitsPlaced(box, 6)) continue;
            reserveBox(box);
            traceRoundedRect(ctx, box.x0, box.y0, tw, 15, 3);
            ctx.strokeStyle = "rgba(0, 0, 0, 0.92)";
            ctx.lineWidth = 2.8;
            ctx.stroke();
            ctx.fillStyle = "rgba(5, 9, 15, 0.94)";
            ctx.fill();
            ctx.save();
            ctx.globalAlpha = 0.5;
            ctx.strokeStyle = item.color;
            ctx.lineWidth = 0.9;
            ctx.stroke();
            ctx.restore();

            ctx.strokeStyle = "rgba(0, 0, 0, 0.88)";
            ctx.lineWidth = 2.1;
            ctx.strokeText(label, pt.x, pt.y + 0.5);
            ctx.fillStyle = item.color;
            ctx.fillText(label, pt.x, pt.y + 0.5);
            break;
          }
        }
        ctx.restore();
      }

      // 5b. Amateur HF-RX Station Pins (glowing violet/magenta hex/diamond markers)
      if (showHfRx && packetPins?.length) {
        ctx.save();
        ctx.font = '700 9.5px "JetBrains Mono", monospace';
        for (const pin of packetPins) {
          if (!Number.isFinite(pin.lat) || !Number.isFinite(pin.lon)) continue;
          const p = map.project([pin.lon, pin.lat]);
          if (p.x < 16 || p.x > rect.width - 28 || p.y < safeTop + 6 || p.y > safeBottom - 6)
            continue;
          const label = fmtHfRxShortLabel(pin, units);
          const tw = ctx.measureText(label).width;
          const box: RectBox = {
            x0: p.x - 9,
            y0: p.y - 9,
            x1: p.x + 15 + tw,
            y1: p.y + 9,
          };
          if (hitsPlaced(box, 3)) continue;
          reserveBox(box);
          drawnHfRx.push({ x: p.x, y: p.y, box, pin });

          const isActivePin = isHfRxActive && hfRxPacketId === pin.packet_id;

          ctx.save();
          ctx.shadowColor = "rgba(232, 121, 249, 0.85)";
          ctx.shadowBlur = isActivePin ? 14 : 9;
          traceHexagon(ctx, p.x, p.y, isActivePin ? 9.5 : 7.5);
          ctx.fillStyle = isActivePin ? "rgba(112, 26, 117, 0.96)" : "rgba(46, 16, 62, 0.94)";
          ctx.fill();
          ctx.strokeStyle = isActivePin ? "#f5d0fe" : HF_RX_MAGENTA;
          ctx.lineWidth = isActivePin ? 2.0 : 1.5;
          ctx.stroke();
          ctx.restore();

          traceDiamond(ctx, p.x, p.y, 3.3);
          ctx.fillStyle = "#f5d0fe";
          ctx.fill();

          if (isActivePin) {
            ctx.beginPath();
            ctx.arc(p.x, p.y, 13, 0, Math.PI * 2);
            ctx.strokeStyle = "rgba(232, 121, 249, 0.65)";
            ctx.lineWidth = 1.1;
            ctx.setLineDash([3, 3]);
            ctx.stroke();
            ctx.setLineDash([]);
          }

          traceRoundedRect(ctx, p.x + 9, p.y - 7.5, tw + 8, 15, 3);
          ctx.fillStyle = "rgba(26, 8, 36, 0.90)";
          ctx.fill();
          ctx.strokeStyle = isActivePin ? "#f5d0fe" : "rgba(232, 121, 249, 0.78)";
          ctx.lineWidth = 1;
          ctx.stroke();
          ctx.fillStyle = "#fae8ff";
          ctx.fillText(label, p.x + 13, p.y + 3.2);
        }
        ctx.restore();
      }

      // 5c. Live NOAA NDBC Offshore Buoy Pins (cyan/teal diamonds, collision-checked)
      if (!isForecastMode && showBuoys && synoptic.buoy_pins?.length) {
        ctx.save();
        ctx.font = '700 9.2px "JetBrains Mono", monospace';
        for (const buoy of synoptic.buoy_pins) {
          if (!Number.isFinite(buoy.lat) || !Number.isFinite(buoy.lon)) continue;
          const p = map.project([buoy.lon, buoy.lat]);
          if (p.x < 16 || p.x > rect.width - 28 || p.y < safeTop + 6 || p.y > safeBottom - 6)
            continue;
          const label = fmtBuoyShortLabel(buoy, units);
          const tw = ctx.measureText(label).width;
          const box: RectBox = {
            x0: p.x - 8,
            y0: p.y - 8,
            x1: p.x + 13 + tw,
            y1: p.y + 8,
          };
          if (hitsPlaced(box, 3)) continue;
          reserveBox(box);
          drawnBuoys.push({ x: p.x, y: p.y, box, buoy });

          const isSelected = selectedBuoy?.station_id === buoy.station_id;

          ctx.save();
          ctx.shadowColor = "rgba(34, 211, 238, 0.7)";
          ctx.shadowBlur = isSelected ? 11 : 6;
          traceDiamond(ctx, p.x, p.y, isSelected ? 6.8 : 5.5);
          ctx.fillStyle = isSelected ? "#0e7490" : "rgba(6, 42, 56, 0.94)";
          ctx.fill();
          ctx.strokeStyle = isSelected ? "#cffafe" : BUOY_CYAN;
          ctx.lineWidth = isSelected ? 1.9 : 1.35;
          ctx.stroke();
          ctx.restore();

          traceRoundedRect(ctx, p.x + 7, p.y - 7, tw + 7, 14, 3);
          ctx.fillStyle = "rgba(4, 20, 28, 0.88)";
          ctx.fill();
          ctx.strokeStyle = isSelected ? "#cffafe" : "rgba(34, 211, 238, 0.65)";
          ctx.lineWidth = 0.9;
          ctx.stroke();
          ctx.fillStyle = "#cffafe";
          ctx.fillText(label, p.x + 10.5, p.y + 3);
        }
        ctx.restore();
      }

      // 6. Zoom-adaptive Screen-Space Decluttered WMO Wind Barbs (kept clear of QTH & H/L badges)
      if (layers.wind_barbs && synoptic.wind_barbs?.length) {
        const minDistSq = BARB_MIN_SPACING_PX * BARB_MIN_SPACING_PX;
        for (const b of synoptic.wind_barbs) {
          const p = map.project([b.lon, b.lat]);
          if (p.x < 16 || p.x > rect.width - 16 || p.y < safeTop + 6 || p.y > safeBottom - 6)
            continue;
          // Keep wind barbs clear of QTH reticle & H/L badges
          const barbBox: RectBox = { x0: p.x - 10, y0: p.y - 10, x1: p.x + 10, y1: p.y + 10 };
          if (hitsPlaced(barbBox, 2)) continue;
          let collides = false;
          for (const prev of drawnBarbs) {
            const dx = p.x - prev.x;
            const dy = p.y - prev.y;
            if (dx * dx + dy * dy < minDistSq) {
              collides = true;
              break;
            }
          }
          if (collides) continue;
          drawnBarbs.push({ x: p.x, y: p.y, barb: b });
          const c =
            b.speed_kt >= 25
              ? warnColor
              : b.speed_kt >= 12
              ? "#9cd3ff"
              : "rgba(195, 222, 248, 0.85)";
          drawWindBarb(ctx, p.x, p.y, b.speed_kt, b.dir_deg, c);
        }
      }

      // 7. Screen-Space Collision-Free Live METAR Station Pins (hidden in future forecast mode)
      if (!isForecastMode && layers.metar_pins && synoptic.metar_pins?.length) {
        ctx.save();
        ctx.font = '600 9.5px "JetBrains Mono", monospace';
        for (const m of synoptic.metar_pins) {
          const p = map.project([m.lon, m.lat]);
          if (p.x < 16 || p.x > rect.width - 54 || p.y < safeTop + 4 || p.y > safeBottom - 6)
            continue;
          const temp = fmtTemp(m.temp_f, m.temp_c, units);
          const stationLabel = m.flt_cat === "UNK" ? `${m.icao} ?` : m.icao;
          const label = temp === "—" ? stationLabel : `${stationLabel} ${temp}`;
          const tw = ctx.measureText(label).width;
          const box: RectBox = {
            x0: p.x - 4,
            y0: p.y - 7,
            x1: p.x + 8 + tw,
            y1: p.y + 7,
          };
          if (hitsPlaced(box, 4)) continue;
          reserveBox(box);
          drawnMetars.push({ x: p.x, y: p.y, metar: m });

          const col =
            m.flt_cat === "LIFR"
              ? "#e879f9"
              : m.flt_cat === "IFR"
              ? errColor
              : m.flt_cat === "MVFR"
              ? accent
              : m.flt_cat === "VFR"
              ? okColor
              : "#a8b0bd";
          ctx.fillStyle = col;
          ctx.beginPath();
          ctx.arc(p.x, p.y, 3.2, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = "#080c12";
          ctx.lineWidth = 1;
          ctx.stroke();

          ctx.fillStyle = "rgba(8, 12, 18, 0.78)";
          ctx.fillRect(p.x + 4, p.y - 6, tw + 4, 12);
          ctx.fillStyle = "rgba(220, 234, 248, 0.94)";
          ctx.fillText(label, p.x + 6, p.y + 3);
        }
        ctx.restore();
      }
    }

    drawnBarbsRef.current = drawnBarbs;
    drawnMetarsRef.current = drawnMetars;
    drawnBuoysRef.current = drawnBuoys;
    drawnHfRxRef.current = drawnHfRx;

    // 7b. Passage Route Track (color-coded per leg by hazard level) + Numbered Waypoints + ETA/Wind Callouts
    if (routeWaypoints.length > 0) {
      ctx.save();

      if (routeResult && routeResult.points.length >= 2) {
        // Draw leg-by-leg using interpolated routeResult.points when aligned to waypoints, else straight leg
        const wpPointIndices: number[] = [];
        for (let i = 0; i < routeResult.points.length; i++) {
          if (routeResult.points[i].is_waypoint) wpPointIndices.push(i);
        }

        const useInterpolated = wpPointIndices.length >= 2;
        if (useInterpolated) {
          for (let li = 0; li < wpPointIndices.length - 1; li++) {
            const leg = routeResult.legs[li];
            const color = hazardToneColor(leg?.hazard_level, okColor, warnColor, errColor);
            const startIdx = wpPointIndices[li];
            const endIdx = wpPointIndices[li + 1];
            const segPts = routeResult.points
              .slice(startIdx, endIdx + 1)
              .map((pt) => map.project([pt.lon, pt.lat]));
            if (segPts.length < 2) continue;

            // Dark casing for sharp legibility over coastlines/radar
            traceWrappedPolyline(ctx, segPts, wrapThresholdX);
            ctx.strokeStyle = "rgba(4, 8, 14, 0.92)";
            ctx.lineWidth = 5.6;
            ctx.lineCap = "round";
            ctx.lineJoin = "round";
            ctx.stroke();

            traceWrappedPolyline(ctx, segPts, wrapThresholdX);
            ctx.strokeStyle = color;
            ctx.lineWidth = 2.8;
            ctx.stroke();

            // Mid-leg ETA / max wind callout (collision-checked)
            const midPt = segPts[Math.floor((segPts.length - 1) / 2)];
            if (
              leg &&
              midPt &&
              midPt.x > 36 &&
              midPt.x < rect.width - 36 &&
              midPt.y > safeTop + 10 &&
              midPt.y < safeBottom - 10
            ) {
              const callout = `${fmtDistance(leg.distance_km, units, 0)} · ${fmtRouteWind(leg.max_wind_kt, units)}`;
              ctx.font = '700 9px "JetBrains Mono", monospace';
              const ctw = ctx.measureText(callout).width + 8;
              const cbox: RectBox = {
                x0: midPt.x - ctw / 2,
                y0: midPt.y - 19,
                x1: midPt.x + ctw / 2,
                y1: midPt.y - 5,
              };
              if (!hitsPlaced(cbox, 3)) {
                reserveBox(cbox);
                traceRoundedRect(ctx, cbox.x0, cbox.y0, ctw, 14, 3);
                ctx.fillStyle = "rgba(6, 12, 20, 0.90)";
                ctx.fill();
                ctx.strokeStyle = color;
                ctx.lineWidth = 0.95;
                ctx.stroke();
                ctx.textAlign = "center";
                ctx.textBaseline = "middle";
                ctx.fillStyle = "#f0f6fc";
                ctx.fillText(callout, midPt.x, cbox.y0 + 7.5);
              }
            }
          }
        } else if (routeWaypoints.length >= 2) {
          for (let li = 0; li < routeWaypoints.length - 1; li++) {
            const p0 = map.project([routeWaypoints[li].lon, routeWaypoints[li].lat]);
            const p1 = map.project([routeWaypoints[li + 1].lon, routeWaypoints[li + 1].lat]);
            if (Math.abs(p1.x - p0.x) > wrapThresholdX) continue;
            const color = hazardToneColor(
              routeResult.legs[li]?.hazard_level,
              okColor,
              warnColor,
              errColor
            );
            ctx.beginPath();
            ctx.moveTo(p0.x, p0.y);
            ctx.lineTo(p1.x, p1.y);
            ctx.strokeStyle = "rgba(4, 8, 14, 0.92)";
            ctx.lineWidth = 5.4;
            ctx.stroke();
            ctx.strokeStyle = color;
            ctx.lineWidth = 2.8;
            ctx.stroke();
          }
        }
      } else if (routeWaypoints.length >= 2) {
        // Dashed preview track before passage weather is computed
        const wpPts = routeWaypoints
          .filter((wp) => Number.isFinite(wp.lat) && Number.isFinite(wp.lon))
          .map((wp) => map.project([wp.lon, wp.lat]));
        traceWrappedPolyline(ctx, wpPts, wrapThresholdX);
        ctx.strokeStyle = "rgba(34, 211, 238, 0.85)";
        ctx.lineWidth = 2.0;
        ctx.setLineDash([6, 4]);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // Numbered Waypoint Pins + compact ETA callout on computed waypoints
      const wpLookup = routeResult?.points.filter((pt) => pt.is_waypoint) ?? [];
      routeWaypoints.forEach((wp, idx) => {
        if (!Number.isFinite(wp.lat) || !Number.isFinite(wp.lon)) return;
        const p = map.project([wp.lon, wp.lat]);
        if (p.x < -20 || p.x > rect.width + 20 || p.y < -20 || p.y > rect.height + 20) return;

        const rPt = wpLookup[idx];
        const pinColor = rPt
          ? hazardToneColor(rPt.hazard_level, okColor, warnColor, errColor)
          : BUOY_CYAN;

        ctx.beginPath();
        ctx.arc(p.x, p.y, 10, 0, Math.PI * 2);
        ctx.fillStyle = "rgba(6, 12, 20, 0.95)";
        ctx.fill();
        ctx.strokeStyle = pinColor;
        ctx.lineWidth = 2.0;
        ctx.stroke();

        ctx.font = '800 9.5px "JetBrains Mono", monospace';
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillStyle = "#f8fafc";
        ctx.fillText(String(idx + 1), p.x, p.y + 0.5);

        if (rPt && p.x > 24 && p.x < rect.width - 70 && p.y > safeTop + 6 && p.y < safeBottom - 6) {
          const wpTag = `+${rPt.eta_h.toFixed(1)}h · ${fmtRouteWind(rPt.wind_kt, units)}`;
          ctx.font = '700 8.8px "JetBrains Mono", monospace';
          const tw = ctx.measureText(wpTag).width + 7;
          const tbox: RectBox = {
            x0: p.x + 12,
            y0: p.y - 7,
            x1: p.x + 12 + tw,
            y1: p.y + 7,
          };
          if (!hitsPlaced(tbox, 2)) {
            reserveBox(tbox);
            traceRoundedRect(ctx, tbox.x0, tbox.y0, tw, 14, 3);
            ctx.fillStyle = "rgba(6, 12, 20, 0.88)";
            ctx.fill();
            ctx.strokeStyle = pinColor;
            ctx.lineWidth = 0.85;
            ctx.stroke();
            ctx.textAlign = "left";
            ctx.fillStyle = "#e2e8f0";
            ctx.fillText(wpTag, tbox.x0 + 3.5, p.y + 0.5);
          }
        }
      });

      ctx.restore();
    }

    // 8. Click Probe Reticle (if active)
    if (probe) {
      const pp = map.project([probe.lon, probe.lat]);
      if (pp.x > -20 && pp.x < rect.width + 20 && pp.y > -20 && pp.y < rect.height + 20) {
        ctx.save();
        ctx.strokeStyle = warnColor;
        ctx.fillStyle = warnColor;
        ctx.lineWidth = 1.4;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.arc(pp.x, pp.y, 10, 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.moveTo(pp.x - 14, pp.y);
        ctx.lineTo(pp.x - 4, pp.y);
        ctx.moveTo(pp.x + 4, pp.y);
        ctx.lineTo(pp.x + 14, pp.y);
        ctx.moveTo(pp.x, pp.y - 14);
        ctx.lineTo(pp.x, pp.y - 4);
        ctx.moveTo(pp.x, pp.y + 4);
        ctx.lineTo(pp.x, pp.y + 14);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(pp.x, pp.y, 2.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
    }

    // 9. Active QTH Target Reticle (drawn on top of all layers)
    ctx.save();
    ctx.strokeStyle = okColor;
    ctx.fillStyle = okColor;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(q.x, q.y, 11, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(q.x - 16, q.y);
    ctx.lineTo(q.x - 6, q.y);
    ctx.moveTo(q.x + 6, q.y);
    ctx.lineTo(q.x + 16, q.y);
    ctx.moveTo(q.x, q.y - 16);
    ctx.lineTo(q.x, q.y - 6);
    ctx.moveTo(q.x, q.y + 6);
    ctx.lineTo(q.x, q.y + 16);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(q.x, q.y, 3.5, 0, Math.PI * 2);
    ctx.fill();

    ctx.font = '700 10.5px "JetBrains Mono", monospace';
    ctx.fillStyle = "rgba(11, 14, 20, 0.92)";
    ctx.fillRect(q.x + 14, q.y - 9, qTw, 18);
    ctx.strokeStyle = okColor;
    ctx.lineWidth = 1;
    ctx.strokeRect(q.x + 14, q.y - 9, qTw, 18);
    ctx.fillStyle = okColor;
    ctx.fillText(qTag, q.x + 19, q.y + 3.5);
    ctx.restore();
  }, [
    location,
    synoptic,
    layers,
    units,
    probe,
    isForecastMode,
    topBarBottom,
    showBuoys,
    showHfRx,
    packetPins,
    isHfRxActive,
    hfRxPacketId,
    selectedBuoy?.station_id,
    routeWaypoints,
    routeResult,
  ]);

  renderOverlayRef.current = renderOverlay;

  const scheduleOverlay = useCallback(() => {
    if (rafIdRef.current !== null) return;
    rafIdRef.current = window.requestAnimationFrame(() => {
      rafIdRef.current = null;
      renderOverlayRef.current();
    });
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    const container = mapDivRef.current;
    if (!map) return;
    const onMove = () => scheduleOverlay();
    map.on("move", onMove);
    map.on("resize", onMove);
    map.on("idle", onMove);
    const ro =
      container && typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            map.resize();
            scheduleOverlay();
          })
        : null;
    if (ro && container) ro.observe(container);
    return () => {
      map.off("move", onMove);
      map.off("resize", onMove);
      map.off("idle", onMove);
      ro?.disconnect();
      if (rafIdRef.current !== null) {
        window.cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, [mapReady, scheduleOverlay]);

  useEffect(() => {
    if (!mapRef.current) return;
    scheduleOverlay();
  }, [mapReady, renderOverlay, scheduleOverlay]);

  // Interactive hover probe against drawn HF-RX pins, NDBC Buoys, METAR pins & wind barbs
  const handleMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    const mapCanvas = mapRef.current?.getCanvas();
    if (probe || layerOpen || (e.target instanceof Element && e.target.closest(".map-sheet,button,select,[role=region]"))) {
      setHover(null);
      return;
    }
    if (!synoptic) {
      if (mapCanvas && !routeAddWpModeRef.current) mapCanvas.style.cursor = "";
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;

    if (showHfRx) {
      for (let i = drawnHfRxRef.current.length - 1; i >= 0; i--) {
        const entry = drawnHfRxRef.current[i];
        if (Math.hypot(entry.x - mx, entry.y - my) < 15 || hitRectBox(mx, my, entry.box, 3)) {
          const pin = entry.pin;
          if (mapCanvas && !routeAddWpModeRef.current) mapCanvas.style.cursor = "pointer";
          setHover({
            x: mx,
            y: my,
            title: `HF-RX · ${pin.callsign} (${pin.grid})`,
            lines: [
              `${pin.name} · CRC ${pin.crc32_hex}`,
              `Temp: ${fmtTemp(pin.temp_f, pin.temp_c, units)} · Wind: ${fmtWind(pin.wind_dir_card, pin.wind_kt, null, null, null, units)}`,
              `Baro: ${fmtBaro(pin.baro_hpa, null, units)} · Click to load packet`,
            ],
          });
          return;
        }
      }
    }

    if (!isForecastMode && showBuoys) {
      for (let i = drawnBuoysRef.current.length - 1; i >= 0; i--) {
        const entry = drawnBuoysRef.current[i];
        if (Math.hypot(entry.x - mx, entry.y - my) < 14 || hitRectBox(mx, my, entry.box, 3)) {
          const b = entry.buoy;
          if (mapCanvas && !routeAddWpModeRef.current) mapCanvas.style.cursor = "pointer";
          const waveTxt = fmtBuoyWave(b, units) ?? "N/A";
          const perTxt = b.dom_period_s != null ? ` @ ${b.dom_period_s.toFixed(0)}s` : "";
          const sstTxt = fmtTemp(b.water_temp_f, b.water_temp_c, units);
          const windTxt =
            b.wind_kt != null
              ? fmtWind(b.wind_dir_card || "", b.wind_kt, b.gust_kt, null, null, units)
              : "N/A";
          const baroTxt = fmtBaro(b.pressure_hpa, null, units);
          const distance = buoyDistanceKm(b);
          const distTxt = distance != null ? ` · ${fmtDistance(distance, units, 0)}` : "";
          setHover({
            x: mx,
            y: my,
            title: `NDBC BUOY ${b.station_id}${distTxt}`,
            lines: [
              `Wave: ${waveTxt}${perTxt} · SST: ${sstTxt}`,
              `Wind: ${windTxt} · Baro: ${baroTxt}`,
              `Click pin for full buoy telemetry`,
            ],
          });
          return;
        }
      }
    }

    if (mapCanvas && !routeAddWpModeRef.current) mapCanvas.style.cursor = "";

    if (!isForecastMode && layers.metar_pins) {
      for (const entry of drawnMetarsRef.current) {
        if (Math.hypot(entry.x - mx, entry.y - my) < 12) {
          const m = entry.metar;
          const direction = m.wind_dir == null || m.wind_kt === 0 ? m.wind_dir_card ?? "" : `${m.wind_dir}°`;
          setHover({
            x: mx,
            y: my,
            title: `${m.icao} — ${m.name} [${m.flt_cat}]`,
            lines: [
              `Temp: ${fmtTemp(m.temp_f, m.temp_c, units)} · Wind: ${fmtWind(direction, m.wind_kt, null, null, null, units)}`,
              m.raw,
            ],
          });
          return;
        }
      }
    }

    if (layers.wind_barbs) {
      for (const entry of drawnBarbsRef.current) {
        if (Math.hypot(entry.x - mx, entry.y - my) < 12) {
          const b = entry.barb;
          setHover({
            x: mx,
            y: my,
            title: `Synoptic Grid ${b.lat.toFixed(2)}°, ${b.lon.toFixed(2)}°`,
            lines: [
              `MSLP: ${fmtBaro(b.pressure_hpa, null, units)} · Temp: ${fmtTemp(b.temp_f, b.temp_c, units)}`,
              `10m Wind: ${b.dir_deg}° @ ${fmtSpeed(b.speed_kt, units)}`,
            ],
          });
          return;
        }
      }
    }
    setHover(null);
  };

  // Route Planner actions
  const computePassage = useCallback(
    async (wps: RouteWaypoint[], speedKt: number, fitMap = true) => {
      if (wps.length < 2) {
        setRouteError("Add at least 2 waypoints to compute a passage.");
        return;
      }
      const clampedSpeed = Math.max(1, Math.min(60, Number.isFinite(speedKt) ? speedKt : 8));
      const request = ++routeRequest.current;
      setRouteResult(null);
      setRouteLoading(true);
      setRouteError(null);
      try {
        const departure = departInHours ? new Date(Date.now() + departInHours * HOUR).toISOString() : undefined;
        const res = await api.routeWeather({ waypoints: wps, speed_kt: clampedSpeed, departure_utc: departure });
        if (request !== routeRequest.current) return;
        setRouteResult(res);
        if (fitMap && mapRef.current && res.summary?.bounds) {
          const b = res.summary.bounds;
          const padLat = Math.max(0.18, (b.lat_max - b.lat_min) * 0.16);
          const padLon = Math.max(0.24, (b.lon_max - b.lon_min) * 0.16);
          const mapW = mapRef.current.getContainer().clientWidth || 800;
          const mapH = mapRef.current.getContainer().clientHeight || 500;
          const padRight = mapW > 520 ? Math.min(348, Math.floor(mapW * 0.45)) : 28;
          const padTop = Math.min(topBarBottom + 16, Math.floor(mapH * 0.25));
          const padBottom = Math.min(88, Math.floor(mapH * 0.28));
          const cw = mapRef.current.getContainer()?.clientWidth || 0;
          const ch = mapRef.current.getContainer()?.clientHeight || 0;
          const safeTop = Math.min(padTop, Math.max(8, Math.floor(ch * 0.2)));
          const safeBot = Math.min(padBottom, Math.max(8, Math.floor(ch * 0.2)));
          const safeRight = Math.min(padRight, Math.max(12, Math.floor(cw * 0.35)));
          const safeLeft = Math.min(28, Math.max(8, Math.floor(cw * 0.1)));
          if (cw >= 120 && ch >= 120) {
            try {
              mapRef.current.fitBounds(
                [
                  [b.lon_min - padLon, b.lat_min - padLat],
                  [b.lon_max + padLon, b.lat_max + padLat],
                ],
                {
                  padding: { top: safeTop, bottom: safeBot, left: safeLeft, right: safeRight },
                  maxZoom: 9.5,
                  duration: mapDuration(650),
                }
              );
            } catch {
              mapRef.current.easeTo({
                center: [(b.lon_min + b.lon_max) / 2, (b.lat_min + b.lat_max) / 2],
                zoom: 6.0,
                duration: mapDuration(600),
              });
            }
          }
        }
      } catch (err) {
        if (request === routeRequest.current) setRouteError(err instanceof Error ? err.message : "Failed to compute passage weather.");
      } finally {
        if (request === routeRequest.current) setRouteLoading(false);
      }
    },
    [topBarBottom, departInHours]
  );

  const handleSelectRoutePreset = (presetId: string) => {
    setSelectedPresetId(presetId);
    if (!presetId) return;
    const preset = routePresets[presetId];
    if (!preset) return;
    const nextWps = preset.waypoints.map((w) => ({ ...w }));
    const nextSpeed = preset.default_speed_kt || 8;
    setRouteWaypoints(nextWps);
    changeSpeed(nextSpeed);
    setActiveRouteLabel(preset.label);
    setRouteAddWpMode(false);
    setRouteError(null);
    void computePassage(nextWps, nextSpeed, true);
  };

  const handleClearRoute = () => {
    setSelectedPresetId("");
    setActiveRouteLabel("");
    setRouteWaypoints([]);
    invalidateRoute();
    setRouteError(null);
    setRouteAddWpMode(false);
  };

  const handlePackRoute = () => {
    if (!routeResult?.summary?.bounds) return;
    const fallbackLabel =
      routeWaypoints.length >= 2
        ? `${routeWaypoints[0].name || "WP1"} → ${routeWaypoints[routeWaypoints.length - 1].name || `WP${routeWaypoints.length}`}`
        : "Passage Route";
    onPackRouteWx?.(routeResult.summary.bounds, activeRouteLabel || fallbackLabel);
  };

  // Click-anywhere probe readout derived from active QTH + nearest synoptic grid point
  const probeReadout = useMemo(() => {
    if (!probe) return null;
    const grid = probe.grid;
    const distKm = haversineKm(location.lat, location.lon, probe.lat, probe.lon);
    const distMi = distKm * 0.621371;
    const bearingDeg = initialBearingDeg(location.lat, location.lon, probe.lat, probe.lon);
    const bearingCard = bearingToCard(bearingDeg);

    let nearest: { barb: SynopticPayload["wind_barbs"][number]; km: number } | null = null;
    if (synoptic?.wind_barbs?.length && inBounds(synoptic.bounds, probe.lat, probe.lon)) {
      for (const b of synoptic.wind_barbs) {
        const d = haversineKm(probe.lat, probe.lon, b.lat, b.lon);
        if (!nearest || d < nearest.km) {
          nearest = { barb: b, km: d };
        }
      }
    }
    let observation: { metar: SynopticPayload["metar_pins"][number]; km: number } | null = null;
    if (!isForecastMode && !isHfRxActive) {
      for (const metar of synoptic?.metar_pins ?? []) {
        const km = haversineKm(probe.lat, probe.lon, metar.lat, metar.lon);
        if (km <= 80 && (!observation || km < observation.km)) observation = { km, metar };
      }
    }
    return {
      observation,
      coords: fmtPreciseCoords(probe.lat, probe.lon),
      grid,
      distKm,
      distMi,
      bearingDeg: Math.round(bearingDeg),
      bearingCard,
      nearest,
    };
  }, [probe, location.lat, location.lon, synoptic, isForecastMode, isHfRxActive]);

  const cur = dashboard?.weather.current;
  const qth = matchesPoint(synoptic) ? synoptic?.qth_forecast : null;
  const activeModelLabel = isHfRxActive && hfRxMeta ? packetLabel(hfRxMeta)
    : synoptic?.model_tier ?? (synoptic ? "Open-Meteo" : "—");
  const fallback = !isHfRxActive && synoptic && requestedModel !== "auto" && synoptic.model !== requestedModel;
  const modelHint = fallback
    ? `${requestedModel.toUpperCase()} unavailable for this area or hour · Showing ${activeModelLabel}`
    : "Auto uses GFS globally and a cached regional model at close zoom. HRRR and RRFS cover the contiguous US through +18h.";
  const run = modelRun(synoptic);
  const stamp = synoptic?.grid_state && synoptic.grid_state !== "fresh" ? synoptic.grid_state : "";
  const source = [activeModelLabel, Number.isFinite(run) ? "run " + utc(run) : null,
    isHfRxActive ? utc(chartTime(dashboard?.weather.fetched_at ?? "")) : null, stamp].filter(Boolean).join(" · ");
  const radarStamp = visibleRadarFrame
    ? utc(visibleRadarFrame.time * 1000, false) + (visibleRadarFrame.kind === "nowcast" ? " nowcast" : "") : "";
  const radarReady = radarEnabled && loopCount > 1;
  const paletteControl = <MrmsPalette value={palette} change={value => {
    setPalette(value);
    savePalette(value);
  }} />;
  const radarNote = mrms.scan ? "MRMS · " + utc(mrms.scan.stamp * 1000, false) + (looping ? " · Replay" : "")
    : mrms.pending ? "Loading MRMS"
    : !activeRadarUrl && !activeNexradUrl
    ? radarFrames.length ? "RainViewer" : imagery?.radar.length ? "Stale · hidden" : "No frames"
    : radarDisplay === "nexrad" ? "NEXRAD HD · latest"
    : radarDisplay === "rainviewer" ? `RainViewer · ${radarStamp}`
    : radarDisplay === "loading" ? "Loading tiles" : "Unavailable";
  const satNote = satellite ? satellite.path === "iem-goes-ir-4km" ? "GOES · latest" : utc(satellite.time * 1000, false)
    : imagery?.satellite.length ? "Stale · hidden" : "No frames";
  const count = (n?: number) => !synoptic ? mesoLoading ? "Loading" : "Unavailable" : n ? String(n) : "None in view";
  const interval = synoptic?.isobar_step_hpa ? fmtMapPressure(synoptic.isobar_step_hpa, units) : null;
  const gridInfo = [source, synoptic?.grid_resolution?.startsWith(activeModelLabel) ? null : synoptic?.grid_resolution, interval].filter(Boolean).join(" · ");
  const openPanel = (which: "layers" | "legend" | "route" | null) => {
    setLayerOpen(which === "layers");
    setLegendOpen(which === "legend");
    setRouteOpen(which === "route");
    if (which !== "route") setRouteAddWpMode(false);
    setHover(null);
    setSelectedBuoy(null);
    setSelectedHfRx(null);
    if (which) setProbe(null);
  };
  const currentZoom = ZOOM_PRESETS.find(p => Math.abs(p.zoom - zoomReadout) < 0.1);
  return (
    <div className="panel synoptic-panel">
      <div className="panel-head map-heading">
        <strong>{inHistory ? "Observation history" : "Synoptic map"}</strong>
        {isHrrrWarming && <span title="Regional model downloading">HRRR pending</span>}
        <span className="map-context" aria-live="polite">
          {mrms.scan && "Radar " + radarNote}
          {inHistory ? <b>{replay.frame && utc(replay.frame.start) + " hour"}</b>
            : frameError ? <b className="map-warn">{frameError}</b>
            : mesoLoading || (!synoptic && !isHfRxActive) ? <><Loader2 size={12} className="spin" /> Loading grid</>
            : fallback ? <b className="map-warn" title={modelHint}>{requestedModel.toUpperCase()} unavailable</b>
            : isHfRxActive ? "Packet locked"
            : isForecastMode ? <b className="map-warn">+{forecastHour}h · Live layers paused</b>
            : mrms.scan ? null
            : radarEnabled ? "Radar " + radarNote
            : synoptic?.pressure_range.min_hpa != null && synoptic.pressure_range.max_hpa != null
              ? `MSLP ${fmtBaro(synoptic.pressure_range.min_hpa, null, units)}–${fmtBaro(synoptic.pressure_range.max_hpa, null, units)}`
              : "No pressure grid"}
        </span>
        <span title={inHistory ? "AviationWeather · Latest METAR in each UTC hour" : gridInfo}
          className={stamp || fallback ? "map-warn map-source" : "map-source"}>
          {inHistory ? (replay.frame?.reports.length ?? 0) + " METARs · Live layers paused" : source}
        </span>
        {!isHfRxActive && !replay.active && <select aria-label="Forecast model" className="map-model"
          title={modelHint} value={modelChoice} onChange={event => {
            const choice = event.target.value as MapModel;
            abortRef.current?.abort();
            lastVpKeyRef.current = "";
            setFrameError("");
            setFhrPlaying(false);
            setViewportSynoptic(null);
            setModelChoice(choice);
            saveModel(choice);
          }}>
          <option value="auto">Auto</option>
          <option value="gfs">GFS</option>
          <option value="hrrr">HRRR</option>
          <option value="rrfs">RRFS</option>
        </select>}
      </div>
      <div
        className="map-stage" data-point-side={pointOnRight ? "right" : "left"}
        onMouseMove={handleMouseMove}
        onMouseLeave={() => setHover(null)}
      >
        <div ref={mapDivRef} style={{ width: "100%", height: "100%" }} />
        <canvas ref={canvasRef} className="map-canvas-overlay" hidden={inHistory} />
        {inHistory && mapReady && mapRef.current && <ReplayMap map={mapRef.current} replay={replay} units={units} top={topBarBottom}/>}

        <div ref={topBarRef} className="map-overlay-top">
          {inHistory ? <HistoryStatus replay={replay} refresh={() => replay.open(stationIds, true)}
            enabled={stationIds.length > 0} /> :
          <MapLayers layers={layers} change={onLayers} packet={isHfRxActive} future={isForecastMode}
            paletteControl={mrmsInView && !offlineModeActive ? paletteControl : undefined}
            open={layerOpen} setOpen={v => openPanel(v ? "layers" : null)} source={gridInfo}
            refresh={retry} details={{
              isobars: count(synoptic?.isobars.length), wind_barbs: count(synoptic?.wind_barbs.length),
              fronts: "Estimated from temperature and wind · " + count(synoptic?.fronts.length),
              radar: radarNote, sat_ir: satNote, metar_pins: count(synoptic?.metar_pins.length),
              buoys: count(synoptic?.buoy_pins?.length), grayline: "Current sun",
              hf_rx: count(packetPins?.length), offline_map: offlineLayersReady ? "Vector coastlines" : "Loading",
            }} />}
          {radarReady && <div className="map-buttons radar-play">
            <button aria-pressed={looping} onClick={() => setLooping(v => !v)}
              aria-label={looping ? "Pause radar" : "Play radar"} title="Animate radar frames independently of model forecasts">
              {looping ? <Pause /> : <Play />} <span>Radar</span>
            </button>
          </div>}
          <div className="map-buttons map-nav">
            <select aria-label="Map zoom preset" value={currentZoom?.label ?? ""}
              onChange={e => {
                const p = ZOOM_PRESETS.find(p => p.label === e.target.value);
                if (p) mapRef.current?.easeTo({ zoom: p.zoom, duration: mapDuration(420) });
              }}>
              <option value="" disabled>z{zoomReadout.toFixed(1)}</option>
              {ZOOM_PRESETS.map(p => <option key={p.label} value={p.label}>{p.label} · {p.zoom}</option>)}
            </select>
            <button onClick={() => mapRef.current?.zoomOut()} title="Zoom out"><ZoomOut /></button>
            <button onClick={() => mapRef.current?.zoomIn()} title="Zoom in"><ZoomIn /></button>
            <button onClick={() => mapRef.current?.easeTo({ center: [location.lon, location.lat], zoom: 4.1, duration: mapDuration(450) })}
              title="Recenter on viewed station"><LocateFixed /></button>
            {!inHistory && <><button aria-expanded={routeOpen} onClick={() => openPanel(routeOpen ? null : "route")}>
              <Route /> Route
            </button>
            <button aria-expanded={legendOpen} onClick={() => openPanel(legendOpen ? null : "legend")}>Legend</button></>}
          </div>
        </div>

        {/* Active Add-Waypoint Banner */}
        {routeAddWpMode && (
          <div
            style={{
              position: "absolute",
              top: topBarBottom,
              left: 7,
              zIndex: 11,
              pointerEvents: "none",
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              padding: "3px 9px",
              borderRadius: "var(--radius-btn)",
              background: "rgba(8, 47, 73, 0.90)",
              border: `1px solid ${BUOY_CYAN}`,
              color: "#a5f3fc",
              fontSize: 10,
              fontWeight: 700,
              letterSpacing: "0.05em",
            }}
          >
            <Navigation size={10} />
            CLICK MAP TO APPEND WAYPOINT ({routeWaypoints.length} SET) · ESC TO EXIT
          </div>
        )}

        {/* Collapsible Time-Aware Passage / Expedition Route Weather Planner Drawer */}
        {routeOpen && (
          <div
            role="region"
            aria-label="Passage route weather planner"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            onWheel={(e) => e.stopPropagation()}
            style={{
              position: "absolute",
              top: topBarBottom,
              right: 7,
              zIndex: 18,
              width: "min(334px, calc(100% - 14px))",
              maxHeight: `calc(100% - ${topBarBottom + 8}px)`,
              overflowY: "auto",
              background: "color-mix(in srgb, var(--bg) 89%, transparent)",
              backdropFilter: "blur(10px)",
              border: `1px solid rgba(34, 211, 238, 0.55)`,
              borderRadius: "var(--radius)",
              boxShadow: "0 14px 36px rgba(0, 0, 0, 0.78)",
              padding: "9px 10px",
              fontSize: 10,
              color: "var(--text)",
              display: "flex",
              flexDirection: "column",
              gap: 7,
            }}
          >
            {/* Header */}
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                borderBottom: "1px solid var(--border)",
                paddingBottom: 5,
              }}
            >
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 5,
                  fontWeight: 800,
                  letterSpacing: "0.06em",
                  color: "#67e8f9",
                  fontSize: 10,
                }}
              >
                <Route size={12} />
                PASSAGE ROUTE WX PLANNER
              </span>
              <button
                onClick={() => {
                  setRouteOpen(false);
                  setRouteAddWpMode(false);
                }}
                title="Close route planner (Esc)"
                aria-label="Close route planner"
                style={{
                  background: "transparent",
                  border: "none",
                  color: "var(--text-dim)",
                  cursor: "pointer",
                  padding: 0,
                  display: "inline-flex",
                  alignItems: "center",
                }}
              >
                <X size={12} />
              </button>
            </div>

            {/* Preset Selector */}
            <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
              <label
                htmlFor="passage-preset-select"
                style={{ fontSize: 9, fontWeight: 700, color: "var(--text-dim)", letterSpacing: "0.05em" }}
              >
                PASSAGE PRESET
              </label>
              <select
                id="passage-preset-select"
                value={selectedPresetId}
                onChange={(e) => handleSelectRoutePreset(e.target.value)}
                style={{
                  background: "rgba(9, 14, 22, 0.92)",
                  color: "var(--text-value)",
                  border: "1px solid var(--border-strong)",
                  borderRadius: "var(--radius-btn)",
                  padding: "4px 6px",
                  fontSize: 10,
                  fontFamily: "var(--font-mono)",
                  outline: "none",
                }}
              >
                <option value="">Select preset or click map…</option>
                {Object.values(routePresets).map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    {preset.label} ({preset.default_speed_kt} kt)
                  </option>
                ))}
              </select>
            </div>

            {/* Vessel Speed Controls */}
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
              <span style={{ fontSize: 9, fontWeight: 700, color: "var(--text-dim)", letterSpacing: "0.05em" }}>
                SPEED
              </span>
              <div style={{ display: "flex", alignItems: "center", gap: 3, flexWrap: "wrap" }}>
                {ROUTE_SPEED_PRESETS.map((spd) => (
                  <button
                    key={spd}
                    className={`bracket-btn ${routeSpeedKt === spd ? "active" : ""}`}
                    onClick={() => changeSpeed(spd)}
                    style={{ padding: "1px 5px", fontSize: 9.5 }}
                  >
                    {spd}kt
                  </button>
                ))}
                <input
                  type="number"
                  min={1}
                  max={60}
                  step={0.5}
                  value={routeSpeedKt}
                  onChange={(e) => {
                    const n = parseFloat(e.target.value);
                    if (Number.isFinite(n)) changeSpeed(n);
                  }}
                  aria-label="Custom vessel speed in knots"
                  aria-invalid={!speedValid}
                  style={{
                    width: 44,
                    background: "rgba(9, 14, 22, 0.92)",
                    color: "var(--text-value)",
                    border: "1px solid var(--border)",
                    borderRadius: "var(--radius-btn)",
                    padding: "1px 4px",
                    fontSize: 9.5,
                    fontFamily: "var(--font-mono)",
                    textAlign: "right",
                  }}
                />
              </div>
            </div>

            {!speedValid && <span role="alert" style={{ color: "var(--warn)" }}>Enter a speed from 1 to 60 kt.</span>}
            <label style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
              <span>Depart</span>
              <select
                value={departInHours}
                onChange={(e) => { invalidateRoute(); setDepartInHours(Number(e.target.value)); }}
                style={{ background: "var(--panel)", color: "var(--text-value)", padding: "3px 6px", fontSize: 11 }}
              >
                {[0, 3, 6, 12, 24, 36, 48].map((h) => (
                  <option key={h} value={h}>{h ? `In ${h} hours` : "Now"}</option>
                ))}
              </select>
            </label>

            {/* Waypoint Actions */}
            <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
              <button
                className={`bracket-btn ${routeAddWpMode ? "ok-active" : ""}`}
                onClick={() => setRouteAddWpMode((v) => !v)}
                style={{
                  fontSize: 9.5,
                  padding: "2px 6px",
                  borderColor: routeAddWpMode ? BUOY_CYAN : undefined,
                  color: routeAddWpMode ? "#a5f3fc" : undefined,
                }}
              >
                {routeAddWpMode ? "[✓ ADDING WPs ON MAP]" : "[+ CLICK MAP TO ADD WP]"}
              </button>
              <button
                className="bracket-btn"
                onClick={handleClearRoute}
                disabled={routeWaypoints.length === 0 && !routeResult}
                style={{
                  fontSize: 9.5,
                  padding: "2px 6px",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 3,
                  opacity: routeWaypoints.length === 0 && !routeResult ? 0.45 : 1,
                }}
              >
                <Trash2 size={9} />
                [CLEAR]
              </button>
            </div>

            {/* Active Waypoint Chips */}
            {routeWaypoints.length > 0 && (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 3 }}>
                {routeWaypoints.map((wp, idx) => (
                  <span
                    key={`${wp.lat}-${wp.lon}-${idx}`}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 3,
                      padding: "1px 5px",
                      borderRadius: "var(--radius-btn)",
                      background: "rgba(15, 23, 42, 0.85)",
                      border: "1px solid var(--border)",
                      fontSize: 9,
                      color: "var(--text-soft)",
                    }}
                    title={`${wp.lat.toFixed(3)}, ${wp.lon.toFixed(3)}`}
                  >
                    <strong style={{ color: "#67e8f9" }}>{idx + 1}</strong>
                    <span>{wp.name || `WP${idx + 1}`}</span>
                    <button
                      onClick={() => {
                        setRouteWaypoints((prev) => prev.filter((_, i) => i !== idx).map((wp, i) =>
                          /^WP\d+$/.test(wp.name ?? "") ? { ...wp, name: `WP${i + 1}` } : wp));
                        invalidateRoute();
                      }}
                      aria-label={`Remove waypoint ${idx + 1}`}
                      style={{
                        background: "transparent",
                        border: "none",
                        color: "var(--text-mute)",
                        cursor: "pointer",
                        padding: 0,
                        display: "inline-flex",
                      }}
                    >
                      <X size={8} />
                    </button>
                  </span>
                ))}
              </div>
            )}

            {/* Compute Passage CTA */}
            <button
              className="bracket-btn active"
              disabled={!canCompute}
              onClick={() => void computePassage(routeWaypoints, routeSpeedKt, true)}
              style={{
                width: "100%",
                justifyContent: "center",
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                padding: "4px 8px",
                fontWeight: 800,
                fontSize: 10,
                borderColor: routeWaypoints.length >= 2 ? BUOY_CYAN : undefined,
                color: routeWaypoints.length >= 2 ? "#cffafe" : undefined,
                background:
                  routeWaypoints.length >= 2
                    ? "rgba(8, 51, 68, 0.72)"
                    : "rgba(15, 23, 42, 0.45)",
                opacity: canCompute ? 1 : 0.55,
                cursor: canCompute ? "pointer" : "not-allowed",
              }}
            >
              {routeLoading ? <Loader2 size={11} className="spin" /> : <Navigation size={11} />}
              {routeLoading ? "COMPUTING PASSAGE…" : "[COMPUTE PASSAGE]"}
            </button>

            {/* Error Notice */}
            {routeError && (
              <div
                ref={routeFeedback}
                role="alert"
                style={{
                  padding: "4px 7px",
                  borderRadius: "var(--radius-btn)",
                  background: "rgba(127, 29, 29, 0.42)",
                  border: "1px solid var(--err)",
                  color: "#fca5a5",
                  fontSize: 11,
                  lineHeight: 1.45,
                }}
              >
                {routeError}
              </div>
            )}

            {/* Computed Summary + Leg/Point Rows */}
            {routeResult && (
              <div ref={routeFeedback} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <div
                  style={{
                    padding: "6px 8px",
                    borderRadius: "var(--radius-btn)",
                    background: "rgba(8, 16, 26, 0.88)",
                    border: `1px solid ${
                      routeResult.summary.hazard_level === "err"
                        ? "var(--err)"
                        : routeResult.summary.hazard_level === "warn"
                        ? "var(--warn)"
                        : "var(--ok)"
                    }`,
                    display: "flex",
                    flexDirection: "column",
                    gap: 4,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                    <span style={{ fontWeight: 800, color: "var(--text-value)", fontSize: 10 }}>
                      {fmtDistance(routeResult.summary.total_km, units)} · {routeResult.summary.total_hours.toFixed(1)}h
                    </span>
                    <button className="bracket-btn" onClick={() => {
                      const drawer = routeFeedback.current?.parentElement;
                      drawer?.scrollTo(0, 0);
                      drawer?.querySelector("select")?.focus({ preventScroll: true });
                    }}>Edit route</button>
                    <span
                      style={{
                        fontSize: 9,
                        fontWeight: 800,
                        padding: "0 5px",
                        borderRadius: "var(--radius-btn)",
                        color:
                          routeResult.summary.hazard_level === "err"
                            ? "var(--err)"
                            : routeResult.summary.hazard_level === "warn"
                            ? "var(--warn)"
                            : "var(--ok)",
                        border: "1px solid currentColor",
                        textTransform: "uppercase",
                      }}
                    >
                      {routeResult.summary.hazard_level === "err"
                        ? "HIGH WIND"
                        : routeResult.summary.hazard_level === "warn"
                        ? "WIND CAUTION"
                        : `WIND < ${fmtRouteWind(20, units)}`}
                    </span>
                  </div>
                  <div style={{ display: "flex", gap: 10, color: "var(--text-soft)", fontSize: 9.5, flexWrap: "wrap" }}>
                    <span>
                      MAX <strong style={{ color: "var(--text-value)" }}>{fmtRouteWind(routeResult.summary.max_wind_kt, units)}</strong>
                    </span>
                    <span>
                      BF <strong style={{ color: "var(--text-value)" }}>{routeResult.summary.max_beaufort}</strong>
                    </span>
                    <span>
                      Avg {routeResult.summary.avg_headwind_kt < 0 ? "tailwind" : "headwind"}{" "}
                      <strong style={{ color: "var(--text-value)" }}>{fmtSpeed(Math.abs(routeResult.summary.avg_headwind_kt), units)}</strong>
                    </span>
                  </div>
                  {routeResult.summary.coverage_start_utc && routeResult.summary.coverage_end_utc && (
                    <div role="status" style={{ fontSize: 10.5, lineHeight: 1.45, color: "var(--text)" }}>
                      GFS window · {formatValidShortUtc(routeResult.summary.coverage_start_utc)} – {formatValidShortUtc(routeResult.summary.coverage_end_utc)}
                      <br />Nearest forecast for each ETA · UTC
                      {forecastGap > 3 && <div style={{ color: "var(--warn)" }}>Largest forecast gap from ETA · {forecastGap.toFixed(1)} h</div>}
                    </div>
                  )}
                  {routeResult.offline_fallback && (
                    <div style={{ fontSize: 8.8, color: "var(--warn)", fontWeight: 700 }}>
                      OFFLINE FALLBACK GRID{routeResult.cycle_label ? ` · ${routeResult.cycle_label}` : ""}
                    </div>
                  )}
                </div>

                {/* Scrollable Leg / Point Weather Table */}
                <div
                  style={{
                    maxHeight: 185,
                    overflowY: "auto",
                    border: "1px solid var(--border)",
                    borderRadius: "var(--radius-btn)",
                    background: "rgba(6, 11, 18, 0.84)",
                  }}
                >
                  {routeResult.points.map((pt) => {
                    const rowColor =
                      pt.hazard_level === "err"
                        ? "var(--err)"
                        : pt.hazard_level === "warn"
                        ? "var(--warn)"
                        : "var(--ok)";
                    const hdTwLabel =
                      pt.headwind_kt >= 0
                        ? `HD ${fmtSpeed(pt.headwind_kt, units)}`
                        : `TW ${fmtSpeed(-pt.headwind_kt, units)}`;
                    return (
                      <div
                        key={pt.index}
                        onClick={() =>
                          mapRef.current?.easeTo({ center: [pt.lon, pt.lat], duration: mapDuration(350) })
                        }
                        title="Click to center map on this point"
                        style={{
                          display: "grid",
                          gridTemplateColumns: "1fr auto",
                          gap: "2px 6px",
                          padding: "4px 7px",
                          borderBottom: "1px solid rgba(148, 163, 184, 0.12)",
                          borderLeft: `2.5px solid ${rowColor}`,
                          background: pt.is_waypoint ? "rgba(30, 41, 59, 0.42)" : "transparent",
                          cursor: "pointer",
                          fontSize: 9.2,
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: 4, minWidth: 0 }}>
                          <span
                            style={{
                              fontWeight: pt.is_waypoint ? 800 : 600,
                              color: pt.is_waypoint ? "#cffafe" : "var(--text)",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {pt.name}
                          </span>
                          <span style={{ color: "var(--text-mute)", fontSize: 8.5, whiteSpace: "nowrap" }}>
                            F+{String(pt.fhr).padStart(2, "0")}
                          </span>
                        </div>
                        <div style={{ fontWeight: 700, color: rowColor, whiteSpace: "nowrap" }}>
                          {pt.wind_dir_card} {fmtRouteWind(pt.wind_kt, units)} · BF{pt.beaufort}
                        </div>
                        <div style={{ color: "var(--text-soft)", fontSize: 10.5 }}>
                          ETA {formatValidShortUtc(pt.eta_utc)} (+{pt.eta_h.toFixed(1)}h)
                          {pt.forecast_utc && <div>Forecast {formatValidShortUtc(pt.forecast_utc)}</div>}
                        </div>
                        <div style={{ color: "var(--text-soft)", fontSize: 8.6, whiteSpace: "nowrap", textAlign: "right" }}>
                          {pt.point_of_sail} · {hdTwLabel}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* 1-Click Pack Route WX_V2 */}
                <button
                  className="bracket-btn ok-active"
                  onClick={handlePackRoute}
                  title="Save a single local GFS f00 snapshot of this area. This excludes the waypoint timeline."
                  style={{
                    width: "100%",
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 5,
                    padding: "4px 8px",
                    fontWeight: 800,
                    fontSize: 9.8,
                    borderColor: HF_RX_MAGENTA,
                    color: "#fae8ff",
                    background: "rgba(88, 28, 135, 0.55)",
                  }}
                >
                  <Package size={11} />
                  [SAVE AREA · GFS f00]
                </button>
              </div>
            )}
          </div>
        )}

        {legendOpen && <SynopticLegend topBarBottom={topBarBottom} onClose={() => setLegendOpen(false)}
          paletteControl={mrms.scan ? paletteControl : undefined}
          activeModelLabel={activeModelLabel} isHrrrTier={isHrrrTier} isHrrrWarming={isHrrrWarming}
          units={units} interval={interval} />}

        {/* Hover Tooltip */}
        {hover && (
          <div
            className="map-tooltip"
            style={{
              left: Math.min(hover.x + 14, 480),
              top: Math.max(topBarBottom, hover.y - 12),
            }}
          >
            <div style={{ fontWeight: 700, color: "var(--accent)", marginBottom: 2 }}>
              {hover.title}
            </div>
            {hover.lines.map((line, idx) => (
              <div key={idx} style={{ color: "var(--text)", fontSize: 10 }}>
                {line}
              </div>
            ))}
          </div>
        )}

        {probe && probeReadout && <MapInspector key={probe.lat + "," + probe.lon}
          radar={mrms.scan ? radarNote + " · " + sampleMrms(mrms.scan, probe.lat, probe.lon) : undefined}
          readout={probeReadout} point={probe} grid={synoptic} source={source}
          unit={units} from={location.grid} pending={mesoLoading} error={frameError}
          onClose={() => setProbe(null)}
          onSave={name => onSavePoint({ ...probe, name })}
          onWaypoint={() => {
            invalidateRoute();
            setRouteWaypoints(prev => [...prev, { lat: probe.lat, lon: probe.lon, name: `WP${prev.length + 1}` }]);
            openPanel("route");
          }} />}

        {/* Floating HF-RX Station Card */}
        {selectedHfRx && (
          <div
            role="dialog"
            aria-label={`HF-RX station ${selectedHfRx.callsign}`}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            style={{
              position: "absolute",
              left: 7,
              bottom: 12,
              maxHeight: `calc(100% - ${topBarBottom + 16}px)`,
              overflowY: "auto",
              zIndex: 19,
              pointerEvents: "auto",
              minWidth: 256,
              maxWidth: 320,
              padding: "8px 10px",
              borderRadius: "var(--radius)",
              background: "rgba(28, 10, 38, 0.94)",
              border: `1px solid ${HF_RX_MAGENTA}`,
              backdropFilter: "blur(10px)",
              boxShadow: "0 0 18px rgba(232, 121, 249, 0.28), 0 10px 28px rgba(0, 0, 0, 0.78)",
              fontSize: 10,
              color: "#fae8ff",
              display: "flex",
              flexDirection: "column",
              gap: 5,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 800, color: "#f0abfc", fontSize: 11 }}>
                <Radio size={12} color={HF_RX_MAGENTA} />
                {selectedHfRx.callsign}
                <span style={{ fontSize: 9.5, color: "#d8b4fe", fontWeight: 700 }}>
                  {selectedHfRx.grid}
                </span>
              </span>
              <button
                onClick={() => setSelectedHfRx(null)}
                title="Close HF-RX card (Esc)"
                aria-label="Close HF-RX card"
                style={{
                  background: "transparent",
                  border: "none",
                  color: "#d8b4fe",
                  cursor: "pointer",
                  padding: 0,
                  display: "inline-flex",
                }}
              >
                <X size={12} />
              </button>
            </div>
            <div style={{ fontSize: 10, color: "#f5d0fe", fontWeight: 600 }}>
              {selectedHfRx.name}
            </div>
            <div style={{ fontSize: 9.2, color: "rgba(233, 213, 255, 0.76)" }}>
              {fmtPreciseCoords(selectedHfRx.lat, selectedHfRx.lon)}
              {selectedHfRx.condition ? ` · ${selectedHfRx.condition}` : ""}
            </div>
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "1fr 1fr 1fr",
                gap: 5,
                padding: "5px 6px",
                borderRadius: "var(--radius-btn)",
                background: "rgba(15, 6, 22, 0.78)",
                border: "1px solid rgba(232, 121, 249, 0.35)",
                fontSize: 9.5,
              }}
            >
              <div>
                <div style={{ fontSize: 8.2, color: "#d8b4fe" }}>TEMP</div>
                <strong style={{ color: "#ffffff" }}>
                  {fmtTemp(selectedHfRx.temp_f, selectedHfRx.temp_c, units)}
                </strong>
              </div>
              <div>
                <div style={{ fontSize: 8.2, color: "#d8b4fe" }}>WIND</div>
                <strong style={{ color: "#ffffff" }}>
                  {selectedHfRx.wind_kt != null
                    ? fmtWind(selectedHfRx.wind_dir_card, selectedHfRx.wind_kt, null, null, null, units)
                    : "—"}
                </strong>
              </div>
              <div>
                <div style={{ fontSize: 8.2, color: "#d8b4fe" }}>BARO</div>
                <strong style={{ color: "#ffffff" }}>
                  {fmtBaro(selectedHfRx.baro_hpa, null, units)}
                </strong>
              </div>
            </div>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                gap: 8,
                fontSize: 9,
                color: "#d8b4fe",
                fontFamily: "var(--font-mono)",
              }}
            >
              <span>CRC-32: <strong style={{ color: "#f0abfc" }}>{selectedHfRx.crc32_hex}</strong></span>
              <span>RX: {formatValidShortUtc(selectedHfRx.received_at) || selectedHfRx.received_at}</span>
            </div>
            <button
              className="bracket-btn active"
              onClick={() => {
                onLoadHfRxPacket?.(selectedHfRx.packet_id);
                setSelectedHfRx(null);
              }}
              style={{
                width: "100%",
                padding: "5px 8px",
                fontSize: 9.8,
                fontWeight: 800,
                letterSpacing: "0.04em",
                borderColor: HF_RX_MAGENTA,
                background: "rgba(134, 25, 143, 0.72)",
                color: "#ffffff",
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                gap: 5,
              }}
            >
              <Radio size={11} />
              {isHfRxActive && hfRxPacketId === selectedHfRx.packet_id
                ? "[RELOAD ACTIVE HF-RX PACKET]"
                : "[LOAD INTO WEATHER STATION]"}
            </button>
          </div>
        )}

        {/* Floating NDBC Offshore Buoy Telemetry Card */}
        {selectedBuoy && (
          <div
            role="dialog"
            aria-label={`NDBC buoy ${selectedBuoy.station_id}`}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            style={{
              position: "absolute",
              left: 7,
              bottom: 12,
              maxHeight: `calc(100% - ${topBarBottom + 16}px)`,
              overflowY: "auto",
              zIndex: 19,
              pointerEvents: "auto",
              minWidth: 252,
              maxWidth: 320,
              padding: "8px 10px",
              borderRadius: "var(--radius)",
              background: "rgba(5, 22, 32, 0.94)",
              border: `1px solid ${BUOY_CYAN}`,
              backdropFilter: "blur(10px)",
              boxShadow: "0 0 16px rgba(34, 211, 238, 0.24), 0 10px 28px rgba(0, 0, 0, 0.78)",
              fontSize: 10,
              color: "#ecfeff",
              display: "flex",
              flexDirection: "column",
              gap: 5,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 800, color: "#67e8f9", fontSize: 11 }}>
                <Anchor size={12} color={BUOY_CYAN} />
                NDBC {selectedBuoy.station_id}
                {selectedBuoyKm != null && (
                  <span style={{ fontSize: 9.2, color: "#a5f3fc", fontWeight: 600 }}>
                    · {fmtDistance(selectedBuoyKm, units)}
                  </span>
                )}
              </span>
              <button
                onClick={() => setSelectedBuoy(null)}
                title="Close buoy card (Esc)"
                aria-label="Close buoy card"
                style={{
                  background: "transparent",
                  border: "none",
                  color: "#a5f3fc",
                  cursor: "pointer",
                  padding: 0,
                  display: "inline-flex",
                }}
              >
                <X size={12} />
              </button>
            </div>
            <div style={{ fontSize: 9.2, color: "rgba(165, 243, 252, 0.75)" }}>
              {fmtPreciseCoords(selectedBuoy.lat, selectedBuoy.lon)}
              {selectedBuoy.obs_time ? ` · ${formatValidShortUtc(selectedBuoy.obs_time) || selectedBuoy.obs_time}` : ""}
            </div>
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "1fr 1fr",
                gap: "5px 8px",
                padding: "5px 7px",
                borderRadius: "var(--radius-btn)",
                background: "rgba(4, 14, 22, 0.80)",
                border: "1px solid rgba(34, 211, 238, 0.30)",
                fontSize: 9.5,
              }}
            >
              <div>
                <div style={{ fontSize: 8.2, color: "#67e8f9", display: "inline-flex", alignItems: "center", gap: 3 }}>
                  <Waves size={9} /> SIG WAVE
                </div>
                <div style={{ fontWeight: 700, color: "#ffffff" }}>
                  {fmtBuoyWave(selectedBuoy, units) ?? "—"}
                  {selectedBuoy.dom_period_s != null ? ` @ ${selectedBuoy.dom_period_s.toFixed(1)}s` : ""}
                </div>
              </div>
              <div>
                <div style={{ fontSize: 8.2, color: "#67e8f9" }}>SST / AIR</div>
                <div style={{ fontWeight: 700, color: "#ffffff" }}>
                  {fmtTemp(selectedBuoy.water_temp_f, selectedBuoy.water_temp_c, units)}
                  {selectedBuoy.air_temp_f != null || selectedBuoy.air_temp_c != null
                    ? ` / ${fmtTemp(selectedBuoy.air_temp_f, selectedBuoy.air_temp_c, units)}`
                    : ""}
                </div>
              </div>
              <div>
                <div style={{ fontSize: 8.2, color: "#67e8f9" }}>WIND / GUST</div>
                <div style={{ fontWeight: 700, color: "#ffffff" }}>
                  {selectedBuoy.wind_kt != null
                    ? fmtWind(selectedBuoy.wind_dir_card || "", selectedBuoy.wind_kt, selectedBuoy.gust_kt, null, null, units)
                    : "—"}
                </div>
              </div>
              <div>
                <div style={{ fontSize: 8.2, color: "#67e8f9" }}>PRESSURE</div>
                <div style={{ fontWeight: 700, color: "#ffffff" }}>
                  {fmtBaro(selectedBuoy.pressure_hpa, null, units)}
                </div>
              </div>
            </div>
          </div>
        )}

      </div>

      <div className="map-readout">
        {inHistory ? <HistoryReadout units={units} replay={replay} /> : <>
        <strong>{location.grid}</strong>
        {isForecastMode ? qth && synoptic ? (
          <>
            <b className="map-warn">{qth.source || activeModelLabel} +{forecastHour}h</b>
            <span>{fmtTemp(qth.temp_f, qth.temp_c, units)}</span>
            <span>{fmtWind(qth.wind_dir_card, qth.wind_kt, null, qth.wind_kmh, null, units)}</span>
            <span>{fmtBaro(qth.pressure_hpa, qth.pressure_inhg, units)}</span>
          </>
        ) : <span>{frameError || (mesoLoading ? "Loading forecast…" : "No matching station forecast")}</span>
        : cur && <>
          <span>{isHfRxActive ? "Snapshot" : "Current"}</span>
          <span>{fmtTemp(cur.temp_f, cur.temp_c, units)}</span>
          <span>{fmtWind(cur.wind_dir_card, cur.wind_kt, cur.gust_kt, cur.wind_kmh, cur.gust_kmh, units)}</span>
          <span>{fmtBaro(cur.baro_hpa, cur.baro_inhg, units)} {cur.baro_trend_arrow}</span>
          <span>{cur.condition}</span>
        </>}
        <span className="map-hint">Click map to inspect</span>
        </>}
      </div>
      {!isHfRxActive && <ForecastTimeline grid={synoptic} selected={forecastHour} requested={requestedTime}
        replay={replay} toggleHistory={() => {
          if (replay.active) { replay.close(); chooseHour(0); }
          else {
            const base = dashboardSynoptic ?? candidate;
            const cycle = modelRun(base);
            setReplayPlan({ cycle, hours: replayHours(frameHours(base), cycle, Date.now()) });
            replay.open(stationIds, !offlineMapEnabled);
            chooseHour(-1);
          }
        }}
        hours={availableFhrs} playing={fhrPlaying} loading={mesoLoading} error={frameError}
        select={chooseHour} toggle={() => {
          if (frameError) retry();
          setFhrPlaying(v => !v);
        }} retry={retry} />}
    </div>
  );
};
