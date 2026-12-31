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
import { api, fmtBaro, fmtTemp, fmtWind } from "../api";
import type {
  DashboardPayload,
  HfRxMapPin,
  MapLayerFlags,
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
  dashboard: DashboardPayload | null;
  layers: MapLayerFlags;
  onToggleLayer: (key: keyof MapLayerFlags) => void;
  units: UnitSystem;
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

interface ProbeCoords {
  lat: number;
  lon: number;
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
const BUOY_CYAN = "#22d3ee";
const HF_RX_MAGENTA = "#e879f9";

const DEFAULT_NEXRAD_HD_URL =
  "https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/nexrad-n0q-900913/{z}/{x}/{y}.png";

const ZOOM_PRESETS = [
  { label: "REG", zoom: 4.1 },
  { label: "STATE", zoom: 6.8 },
  { label: "LOCAL", zoom: 10.5 },
  { label: "STREET", zoom: 14.5 },
] as const;

const DEFAULT_FHRS = [0, 6, 12, 18, 24, 36, 48, 72];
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

function chooseIsobarStep(latSpan: number, lonSpan: number): number {
  const span = Math.max(latSpan, lonSpan);
  if (span > 16) return 4;
  if (span >= 6) return 2;
  return 1;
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
  if (units === "metric") {
    const m = b.wave_m ?? (b.wave_ft != null ? b.wave_ft * 0.3048 : null);
    return m != null && Number.isFinite(m) ? `${m.toFixed(1)}m` : null;
  }
  const ft = b.wave_ft ?? (b.wave_m != null ? b.wave_m * 3.28084 : null);
  return ft != null && Number.isFinite(ft) ? `${ft.toFixed(1)}ft` : null;
}

function fmtBuoyShortLabel(b: MarineBuoy, units: UnitSystem): string {
  const wave = fmtBuoyWave(b, units);
  if (wave) return `${b.station_id} ${wave}`;
  if (b.wind_kt != null && Number.isFinite(b.wind_kt)) {
    return `${b.station_id} ${Math.round(b.wind_kt)}kt`;
  }
  return b.station_id;
}

function fmtHfRxShortLabel(pin: HfRxMapPin, units: UnitSystem): string {
  const temp =
    units === "imperial"
      ? pin.temp_f != null
        ? `${Math.round(pin.temp_f)}°F`
        : pin.temp_c != null
        ? `${Math.round((pin.temp_c * 9) / 5 + 32)}°F`
        : ""
      : pin.temp_c != null
      ? `${Math.round(pin.temp_c)}°C`
      : pin.temp_f != null
      ? `${Math.round(((pin.temp_f - 32) * 5) / 9)}°C`
      : "";
  return `◆ ${pin.callsign}${temp ? ` ${temp}` : ""}`;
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
  dashboard,
  layers,
  onToggleLayer,
  units,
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
    radarOpacity: number | null;
    nexradUrl: string | null;
  }>({
    satUrl: null,
    radarUrl: null,
    radarOpacity: null,
    nexradUrl: null,
  });
  const lastVpKeyRef = useRef<string>("");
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
  const [probe, setProbe] = useState<ProbeCoords | null>(null);
  const [selectedBuoy, setSelectedBuoy] = useState<MarineBuoy | null>(null);
  const [selectedHfRx, setSelectedHfRx] = useState<HfRxMapPin | null>(null);
  const [zoomReadout, setZoomReadout] = useState(4.1);
  const [radarHdMode, setRadarHdMode] = useState(false);
  const [viewportSynoptic, setViewportSynoptic] = useState<SynopticPayload | null>(null);
  const [mesoLoading, setMesoLoading] = useState(false);
  const [forecastHour, setForecastHour] = useState<number>(0);
  const [fhrPlaying, setFhrPlaying] = useState(false);
  const [legendOpen, setLegendOpen] = useState(false);
  const [topBarBottom, setTopBarBottom] = useState(42);

  // Passage Route Weather Planner state
  const [routeOpen, setRouteOpen] = useWorkspaceState("SynopticMap.routeOpen", false);
  const [routePresets, setRoutePresets] = useState<Record<string, RoutePreset>>({});
  const [selectedPresetId, setSelectedPresetId] = useWorkspaceState<string>("SynopticMap.selectedPresetId", "");
  const [activeRouteLabel, setActiveRouteLabel] = useWorkspaceState<string>("SynopticMap.activeRouteLabel", "");
  const [routeWaypoints, setRouteWaypoints] = useWorkspaceState<RouteWaypoint[]>("SynopticMap.routeWaypoints", []);
  const [routeSpeedKt, setRouteSpeedKt] = useWorkspaceState<number>("SynopticMap.routeSpeedKt", 8);
  const [routeAddWpMode, setRouteAddWpMode] = useState(false);
  const [routeLoading, setRouteLoading] = useState(false);
  const [routeError, setRouteError] = useState<string | null>(null);
  const routeRequest = useRef(0);
  const [routeResult, setRouteResult] = useState<RouteWeatherPayload | null>(null);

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
  const synoptic = isHfRxActive ? dashboardSynoptic : (viewportSynoptic ?? dashboardSynoptic);
  const availableFhrs = useMemo(
    () => (synoptic?.available_fhrs?.length ? synoptic.available_fhrs : DEFAULT_FHRS),
    [synoptic?.available_fhrs]
  );
  const cachedFhrs = new Set(synoptic?.cached_fhrs ?? [0]);
  const radarFrames = synoptic?.rainviewer?.radar ?? [];
  const satFrames = synoptic?.rainviewer?.satellite ?? [];
  const nexradHdUrl = synoptic?.rainviewer?.nexrad_hd_tile_url || DEFAULT_NEXRAD_HD_URL;
  const isMesoActive = !isHfRxActive && viewportSynoptic !== null;
  const isForecastMode = !isHfRxActive && forecastHour > 0;
  const isHrrrTier = synoptic?.model_tier === "HRRR 3km";
  const isHrrrWarming = !isHrrrTier && !isHfRxActive && Boolean(synoptic?.hrrr_warming);

  // Hide live current radar/satellite when scrubbing future GFS forecast hours OR in off-grid HF-RX mode
  const useNexradHd = !isForecastMode && !isHfRxActive && layers.radar && !looping && radarHdMode;
  const activeSatUrl =
    !isForecastMode && !isHfRxActive && layers.sat_ir && satFrames.length > 0
      ? satFrames[satFrames.length - 1].tile_url
      : null;
  const visibleRadarFrame =
    !isForecastMode && !isHfRxActive && layers.radar && radarFrames.length > 0
      ? radarFrames[Math.min(radarIdx, radarFrames.length - 1)]
      : null;
  const activeRadarUrl = visibleRadarFrame?.tile_url ?? null;
  const activeRadarOpacity = useNexradHd ? 0.32 : 0.62;
  const activeNexradUrl = useNexradHd ? nexradHdUrl : null;
  const hasProbe = probe !== null;

  const dashboardSynRef = useRef<SynopticPayload | null>(dashboardSynoptic);
  const vpSynRef = useRef<SynopticPayload | null>(viewportSynoptic);
  const fhrRef = useRef<number>(forecastHour);
  const locationRef = useRef<SavedLocation>(location);
  const availableFhrsRef = useRef<number[]>(availableFhrs);
  const onForecastChangeRef = useRef(onForecastChange);
  const triggerViewportFetchRef = useRef<(force?: boolean) => void>(() => {});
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
    onForecastChangeRef.current?.(forecastHour, synoptic);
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
    if (!hasProbe && !legendOpen && !selectedBuoy && !selectedHfRx && !routeAddWpMode && !routeOpen) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !document.querySelector(".modal-backdrop,dialog[open]")) {
        if (selectedHfRx) {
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
  }, [hasProbe, legendOpen, selectedBuoy, selectedHfRx, routeAddWpMode, routeOpen]);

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
      if (e.target instanceof Element && e.target.closest('button,a,[role="separator"],[role="tab"],[role="slider"]')) return;

      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        e.stopPropagation();
        const fhrs = availableFhrsRef.current;
        if (fhrs.length === 0) return;
        setFhrPlaying(false);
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
        setFhrPlaying((p) => !p);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  // Keep latest frame selected when frames refresh and not looping
  useEffect(() => {
    if (radarFrames.length > 0 && !looping) {
      const pastCount = radarFrames.filter((f) => f.kind === "past").length;
      setRadarIdx(Math.max(0, pastCount - 1));
    }
  }, [radarFrames.length, looping]);

  // Radar loop timer
  useEffect(() => {
    if (!looping || radarFrames.length < 2) return;
    const id = window.setInterval(() => {
      setRadarIdx((prev) => (prev + 1) % radarFrames.length);
    }, 750);
    return () => window.clearInterval(id);
  }, [looping, radarFrames.length]);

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
            attribution: "© Esri · NOAA · IEM NEXRAD · Open-Meteo · RainViewer",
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
      preserveDrawingBuffer: true,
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
        const lon = Number(e.lngLat.lng.toFixed(4));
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
      setProbe({ lat: e.lngLat.lat, lon: e.lngLat.lng });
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
        radarOpacity: null,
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
    if (!fhrPlaying || isHfRxActive) return;
    const id = window.setInterval(() => {
      if (mesoLoading) return;
      setForecastHour((prev) => {
        const idx = availableFhrs.indexOf(prev);
        return availableFhrs[(idx + 1) % availableFhrs.length];
      });
    }, 1600);
    return () => window.clearInterval(id);
  }, [fhrPlaying, isHfRxActive, mesoLoading, availableFhrs]);

  // Immediately re-slice viewport whenever forecastHour changes (locked off during HF-RX)
  useEffect(() => {
    if (!mapReady || isHfRxActiveRef.current) return;
    if (forecastHour > 0) setLooping(false);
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
                { padding: safePad, maxZoom: 7.5, duration: 700 }
              );
            } catch {
              map.easeTo({ center: [fallbackLon, fallbackLat], zoom: 5.0, duration: 600 });
            }
          } else {
            map.easeTo({ center: [fallbackLon, fallbackLat], zoom: 5.0, duration: 600 });
          }
        } else if (c && Number.isFinite(c.lat) && Number.isFinite(c.lon)) {
          lastFittedHfRxIdRef.current = fitKey;
          map.easeTo({ center: [c.lon, c.lat], zoom: 5.5, duration: 700 });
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
        duration: 600,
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
    setForecastHour(0);
    setFhrPlaying(false);
    setProbe(null);
    setSelectedBuoy(null);
    setSelectedHfRx(null);
    if (isHfRxActiveRef.current) return;
    map.easeTo({ center: [location.lon, location.lat], zoom: 4.1, duration: 700 });
  }, [location.id, location.lat, location.lon, mapReady]);

  // Viewport slicing across ALL zoom levels (z2.0 global -> z18 street) + forecast hour fhr
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;

    const handleMoveEnd = (force = false) => {
      const bnd = map.getBounds();
      const zoom = map.getZoom();
      const latMin = Math.max(-80, bnd.getSouth());
      const latMax = Math.min(80, bnd.getNorth());
      const lonMin = bnd.getWest();
      const lonMax = bnd.getEast();
      const latSpan = Math.max(0.01, latMax - latMin);
      const lonSpan = Math.max(0.01, lonMax - lonMin);
      const activeFhr = fhrRef.current;

      const zRounded = Math.round(zoom * 10) / 10;
      setZoomReadout((prev) => (prev === zRounded ? prev : zRounded));
      setRadarHdMode(
        !isHfRxActiveRef.current &&
          zoom >= 6.5 &&
          boundsOverlapConus(latMax, latMin, lonMin, lonMax)
      );

      if (vpTimerRef.current !== null) {
        window.clearTimeout(vpTimerRef.current);
        vpTimerRef.current = null;
      }

      // Off-Grid HF-RX Mode Lock: never overwrite received HF packet synoptic chart with internet fetches
      if (isHfRxActiveRef.current) {
        if (hrrrTimerRef.current !== null) {
          window.clearTimeout(hrrrTimerRef.current);
          hrrrTimerRef.current = null;
        }
        abortRef.current?.abort();
        abortRef.current = null;
        setMesoLoading(false);
        return;
      }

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
        if (vpSynRef.current) {
          abortRef.current?.abort();
          abortRef.current = null;
          setMesoLoading(false);
          setViewportSynoptic(null);
          lastVpKeyRef.current = "";
        }
        return;
      }

      const step = chooseIsobarStep(latSpan, lonSpan);
      const refSpan = Math.max(latSpan, lonSpan);
      const quant = refSpan > 40 ? 2.0 : refSpan > 16 ? 1.0 : refSpan >= 6 ? 0.5 : refSpan >= 2 ? 0.2 : 0.1;
      const q = (v: number) => (Math.round(v / quant) * quant).toFixed(2);
      const key = `${q(latMin)}:${q(latMax)}:${q(lonMin)}:${q(lonMax)}:${step}:f${activeFhr}`;

      if (!force && key === lastVpKeyRef.current && vpSynRef.current && curFhr === activeFhr) {
        return;
      }
      if (
        !force &&
        vpSynRef.current &&
        curFhr === activeFhr &&
        vpSynRef.current.isobar_step_hpa === step &&
        !outsideCur &&
        !widerThanCur
      ) {
        // Once we already have a 1 hPa local mesoscale grid covering this viewport,
        // zooming deeper (z10..z18) doesn't need new fetches.
        if (step === 1 && refSpan < 2.2) return;
        if (latSpan > curLatSpan * 0.62) return;
      }

      if (key !== lastVpKeyRef.current && hrrrTimerRef.current !== null) {
        window.clearTimeout(hrrrTimerRef.current);
        hrrrTimerRef.current = null;
      }

      const delayMs = force ? 0 : 220;
      const runFetch = () => {
        if (hrrrTimerRef.current !== null) {
          window.clearTimeout(hrrrTimerRef.current);
          hrrrTimerRef.current = null;
        }
        abortRef.current?.abort();
        const ctrl = new AbortController();
        abortRef.current = ctrl;
        const loc = locationRef.current;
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
            loc.lon
          )
          .then((data) => {
            if (ctrl.signal.aborted) return;
            const hasGrid =
              (data.wind_barbs?.length ?? 0) > 0 || (data.isobars?.length ?? 0) > 0;
            if (!hasGrid) return;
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
            if ((err as { name?: string })?.name === "AbortError") return;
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
    handleMoveEnd(false);
    map.on("moveend", onMoveEnd);
    map.on("zoom", handleZoomLive);
    return () => {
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
  }, [mapReady]);

  // Sync RainViewer Radar + IEM NEXRAD HD + GOES IR Satellite raster layers (only rebuild when URL/visibility changes)
  useEffect(() => {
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
      prevOpacity: number | null,
      nextUrl: string | null,
      nextOpacity: number,
      maxzoom: number,
      extraPaint: Record<string, number>,
      beforeId: string | undefined
    ): boolean => {
      const layerExists = Boolean(map.getLayer(id));
      if (nextUrl === null) {
        if (prevUrl !== null || layerExists || map.getSource(id)) {
          removeIf(id);
        }
        return false;
      }
      if (prevUrl === nextUrl && layerExists) {
        if (prevOpacity !== nextOpacity) {
          map.setPaintProperty(id, "raster-opacity", nextOpacity);
        }
        return true;
      }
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
          paint: {
            ...extraPaint,
            "raster-opacity": nextOpacity,
          },
        },
        beforeId
      );
      return true;
    };

    const prev = activeTilesRef.current;

    // Sync top-to-bottom so layer z-order stays strictly: sat-ir < radar < nexrad-hd < esri-dark-ref
    const hasNexrad = syncRaster(
      "nexrad-hd-layer",
      prev.nexradUrl,
      null,
      activeNexradUrl,
      0.68,
      12,
      {},
      refBeforeId
    );
    const radarBeforeId = hasNexrad ? "nexrad-hd-layer" : refBeforeId;

    const hasRadar = syncRaster(
      "radar-layer",
      prev.radarUrl,
      prev.radarOpacity,
      activeRadarUrl,
      activeRadarOpacity,
      7,
      {},
      radarBeforeId
    );
    const satBeforeId = hasRadar ? "radar-layer" : radarBeforeId;

    const satMaxZoom =
      activeSatUrl &&
      (activeSatUrl.includes("iem.") || activeSatUrl.includes("mesonet."))
        ? 8
        : 7;
    syncRaster(
      "sat-ir-layer",
      prev.satUrl,
      null,
      activeSatUrl,
      0.42,
      satMaxZoom,
      { "raster-saturation": -0.5 },
      satBeforeId
    );

    activeTilesRef.current = {
      satUrl: activeSatUrl,
      radarUrl: activeRadarUrl,
      radarOpacity: activeRadarUrl ? activeRadarOpacity : null,
      nexradUrl: activeNexradUrl,
    };
  }, [mapReady, activeSatUrl, activeRadarUrl, activeRadarOpacity, activeNexradUrl]);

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
    const safeBottom = rect.height - 76; // clear both GFS scrubber bar and bottom telemetry strip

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
        const step = synoptic.isobar_step_hpa ?? 4;

        for (const iso of synoptic.isobars) {
          const isLow = iso.hpa <= 1004;
          const isHigh = iso.hpa >= 1024;
          const isMajor = step >= 4 ? iso.hpa % 8 === 0 : iso.hpa % 4 === 0;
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
          traceWrappedPolyline(ctx, pts, wrapThresholdX);
          ctx.stroke();

          for (let i = 0; i < pts.length - 1; i++) {
            const p0 = pts[i];
            const p1 = pts[i + 1];
            if (Math.abs(p1.x - p0.x) > wrapThresholdX) continue;
            if (Math.hypot(p1.x - p0.x, p1.y - p0.y) < 18) continue;
            const mx = (p0.x + p1.x) / 2;
            const my = (p0.y + p1.y) / 2;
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
          if (p.x < 24 || p.x > rect.width - 24 || p.y < safeTop + 14 || p.y > safeBottom - 26)
            continue;
          const box: RectBox = { x0: p.x - 24, y0: p.y - 20, x1: p.x + 24, y1: p.y + 32 };
          if (hitsPlaced(box, 6)) continue;
          reserveBox(box);

          const col = c.type === "H" ? "#38bdf8" : "#f85149";
          // Dark outer halo for crisp legibility over bright NEXRAD/RainViewer returns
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

          const hpaTxt = `${Math.round(c.hpa)} hPa`;
          ctx.font = '700 9.5px "JetBrains Mono", monospace';
          const htw = ctx.measureText(hpaTxt).width + 8;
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
          ctx.strokeText(hpaTxt, p.x, p.y + 25);
          ctx.fillStyle = "#f0f6fc";
          ctx.fillText(hpaTxt, p.x, p.y + 25);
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
          const label = `${item.hpa}`;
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
      if (showHfRx && synoptic.hf_rx_pins?.length) {
        ctx.save();
        ctx.font = '700 9.5px "JetBrains Mono", monospace';
        for (const pin of synoptic.hf_rx_pins) {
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
          const tStr =
            units === "imperial"
              ? m.temp_f != null
                ? `${Math.round(m.temp_f)}°`
                : ""
              : m.temp_c != null
              ? `${Math.round(m.temp_c)}°`
              : "";
          const label = `${m.icao} ${tStr}`.trim();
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
              : okColor;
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
              const callout = `${Math.round(leg.distance_nm)}nm · ${Math.round(leg.max_wind_kt)}kt`;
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
          const wpTag = `+${rPt.eta_h.toFixed(1)}h · ${Math.round(rPt.wind_kt)}kt`;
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
              `Temp: ${fmtTemp(pin.temp_f, pin.temp_c, units)} · Wind: ${fmtWind(
                pin.wind_dir_card,
                pin.wind_kt,
                null,
                pin.wind_kt != null ? pin.wind_kt * 1.852 : null,
                null,
                units
              )}`,
              `Baro: ${fmtBaro(
                pin.baro_hpa,
                pin.baro_hpa != null ? pin.baro_hpa * 0.02953 : null,
                units
              )} · Click to load packet`,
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
              ? fmtWind(
                  b.wind_dir_card || "",
                  b.wind_kt,
                  b.gust_kt,
                  b.wind_kt * 1.852,
                  b.gust_kt != null ? b.gust_kt * 1.852 : null,
                  units
                )
              : "N/A";
          const baroTxt = fmtBaro(
            b.pressure_hpa,
            b.pressure_hpa != null ? b.pressure_hpa * 0.02953 : null,
            units
          );
          const distTxt = b.distance_nm != null ? ` · ${b.distance_nm.toFixed(0)} nm` : "";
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
          setHover({
            x: mx,
            y: my,
            title: `${m.icao} — ${m.name} [${m.flt_cat}]`,
            lines: [
              `Temp: ${fmtTemp(m.temp_f, m.temp_c, units)} · Wind: ${m.wind_dir}° @ ${m.wind_kt} kt`,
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
              `MSLP: ${b.pressure_hpa} hPa · Temp: ${fmtTemp(b.temp_f, b.temp_c, units)}`,
              `10m Wind: ${b.dir_deg}° @ ${b.speed_kt} kt`,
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
        const res = await api.routeWeather({ waypoints: wps, speed_kt: clampedSpeed });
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
                  duration: 650,
                }
              );
            } catch {
              mapRef.current.easeTo({
                center: [(b.lon_min + b.lon_max) / 2, (b.lat_min + b.lat_max) / 2],
                zoom: 6.0,
                duration: 600,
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
    [topBarBottom]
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
    const grid = latLonToMaidenhead6(probe.lat, probe.lon);
    const distKm = haversineKm(location.lat, location.lon, probe.lat, probe.lon);
    const distMi = distKm * 0.621371;
    const bearingDeg = initialBearingDeg(location.lat, location.lon, probe.lat, probe.lon);
    const bearingCard = bearingToCard(bearingDeg);

    let nearest: { barb: SynopticPayload["wind_barbs"][number]; km: number } | null = null;
    if (synoptic?.wind_barbs?.length) {
      for (const b of synoptic.wind_barbs) {
        const d = haversineKm(probe.lat, probe.lon, b.lat, b.lon);
        if (!nearest || d < nearest.km) {
          nearest = { barb: b, km: d };
        }
      }
    }
    return {
      coords: fmtPreciseCoords(probe.lat, probe.lon),
      grid,
      distKm,
      distMi,
      bearingDeg: Math.round(bearingDeg),
      bearingCard,
      nearest,
    };
  }, [probe, location.lat, location.lon, synoptic]);

  const cur = dashboard?.weather.current;
  const metrics = dashboard?.wx_bundle.metrics;
  const v2 = dashboard?.wx_bundle.v2_binary ?? null;
  const v2WireBytes = v2 ? (v2.wire_bytes ?? v2.compressed_bytes) : null;
  const qthFc = synoptic?.qth_forecast ?? null;
  const qthFcMatchesFhr =
    qthFc !== null &&
    (synoptic?.forecast_hour === undefined ||
      synoptic.forecast_hour === forecastHour ||
      qthFc.fhr === forecastHour);
  const showQthForecast = isForecastMode && qthFcMatchesFhr;
  const padFhr = String(forecastHour).padStart(2, "0");
  const fcstValidShort = formatValidShortUtc(qthFc?.valid_time ?? synoptic?.valid_time);
  const fcstBadgeText = isHrrrTier
    ? `HRRR 3km +${padFhr}h`
    : `GFS +${padFhr}h FCST`;
  const watermarkText = isHrrrTier
    ? `HRRR 3km +${padFhr}h${fcstValidShort ? ` · VALID ${fcstValidShort}` : ""}`
    : `GFS FORECAST +${padFhr}h${fcstValidShort ? ` · VALID ${fcstValidShort}` : ""}`;
  const deltaHpa =
    qthFc &&
    cur?.baro_hpa != null &&
    Number.isFinite(qthFc.pressure_hpa) &&
    Number.isFinite(cur.baro_hpa)
      ? qthFc.pressure_hpa - cur.baro_hpa
      : null;

  const activeRadarFrame = radarFrames[Math.min(radarIdx, Math.max(0, radarFrames.length - 1))];
  const radarStamp = activeRadarFrame
    ? new Date(activeRadarFrame.time * 1000).toISOString().slice(11, 16) +
      "Z" +
      (activeRadarFrame.kind === "nowcast" ? " FCST" : "")
    : "";

  const activePreset = ZOOM_PRESETS.reduce(
    (best, p) => (Math.abs(p.zoom - zoomReadout) < Math.abs(best.zoom - zoomReadout) ? p : best),
    ZOOM_PRESETS[0]
  );

  const validStamp = synoptic?.valid_time
    ? new Date(synoptic.valid_time).toUTCString().slice(5, 22).toUpperCase() + "Z"
    : "";

  const gridBadgeText = isHfRxActive
    ? `HF-RX · ${hfRxMeta?.from_callsign || "OFF-GRID"}`
    : synoptic?.grid_state === "unavailable" ? "GRID UNAVAILABLE"
    : synoptic?.grid_state === "stale" ? "STALE GRID"
    : synoptic?.grid_state === "partial" ? "PARTIAL GRID"
    : synoptic
    ? mesoLoading
      ? forecastHour > 0
        ? `LOADING +${padFhr}h...`
        : "SLICING GRID..."
      : isHrrrTier
      ? `${forecastHour > 0 ? `+${padFhr}h · ` : ""}${synoptic.isobar_step_hpa ?? 1} hPa`
      : synoptic.data_source === "gfs_0p25_global"
      ? `GFS 0.25° ${synoptic.gfs_cycle_short || "LIVE"}${
          forecastHour > 0 ? ` +${padFhr}h` : ""
        } · ${synoptic.isobar_step_hpa ?? 4} hPa`
      : isMesoActive
      ? `MESO GRID · ${synoptic.grid_points ?? 143}-PT · ${synoptic.isobar_step_hpa ?? 2} hPa`
      : `HD ${synoptic.grid_points ?? 221}-PT · ${synoptic.isobar_step_hpa ?? 4} hPa`
    : "LOADING GRID...";

  const activeModelLabel = isHfRxActive
    ? "WX-GRID V2 (HF-RX)"
    : isHrrrTier
    ? "HRRR 3km"
    : synoptic?.model_tier ||
      (synoptic?.data_source === "gfs_0p25_global" ? "GFS 0.25°" : "Open-Meteo");

  return (
    <div className="panel" style={{ flex: 1.55 }}>
      <div className="panel-head" style={{ gap: 8 }}>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0, flexWrap: "wrap" }}>
          <span>SYNOPTIC CHART · WIND / RADAR</span>
          {isHrrrTier && (
            <span
              style={{
                fontSize: 9.5,
                fontWeight: 800,
                letterSpacing: "0.06em",
                padding: "1px 7px",
                borderRadius: "var(--radius-btn)",
                border: "1px solid #22d3ee",
                color: "#67e8f9",
                background: "rgba(8, 51, 68, 0.82)",
                boxShadow:
                  "0 0 10px rgba(34, 211, 238, 0.42), inset 0 0 6px rgba(34, 211, 238, 0.18)",
                whiteSpace: "nowrap",
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
              }}
              title={synoptic?.data_source || "NOAA HRRR 3km CONUS mesoscale grid active"}
            >
              <span
                style={{
                  width: 5,
                  height: 5,
                  borderRadius: "50%",
                  background: "#22d3ee",
                  boxShadow: "0 0 6px #22d3ee",
                }}
              />
              HRRR 3km MESO
            </span>
          )}
          {isHrrrWarming && (
            <span
              style={{
                fontSize: 9.5,
                fontWeight: 700,
                letterSpacing: "0.05em",
                padding: "1px 6px",
                borderRadius: "var(--radius-btn)",
                border: "1px solid rgba(34, 211, 238, 0.55)",
                color: "#67e8f9",
                background: "rgba(8, 51, 68, 0.46)",
                whiteSpace: "nowrap",
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
              }}
              title="Downloading NOAA HRRR 3km CONUS mesoscale grid in background; auto-upgrades when ready"
            >
              <Loader2 size={9} className="spin" />
              HRRR 3km WARMING…
            </span>
          )}
          <span
            style={{
              fontSize: 9.5,
              fontWeight: 700,
              padding: "1px 6px",
              borderRadius: "var(--radius-btn)",
              border: `1px solid ${
                isHfRxActive
                  ? HF_RX_MAGENTA
                  : mesoLoading
                  ? "var(--warn)"
                  : isHrrrTier
                  ? "rgba(34, 211, 238, 0.65)"
                  : isMesoActive
                  ? "var(--ok)"
                  : "var(--accent)"
              }`,
              color: isHfRxActive
                ? "#f5d0fe"
                : mesoLoading
                ? "var(--warn)"
                : isHrrrTier
                ? "#a5f3fc"
                : isMesoActive
                ? "var(--ok)"
                : "var(--accent)",
              background: isHfRxActive ? "rgba(46, 16, 62, 0.85)" : "rgba(11, 14, 20, 0.75)",
              whiteSpace: "nowrap",
            }}
          >
            {gridBadgeText}
          </span>
        </span>
        <span style={{ color: "var(--text-dim)", fontWeight: 500, whiteSpace: "nowrap" }}>
          {synoptic
            ? synoptic.pressure_range.min_hpa == null ? "Pressure grid unavailable"
                  : `${synoptic.grid_state && synoptic.grid_state !== "fresh" ? synoptic.grid_state.toUpperCase() + " · " : ""}MSLP ${synoptic.pressure_range.min_hpa}–${synoptic.pressure_range.max_hpa} hPa · ${synoptic.isobars.length} ISOBARS · ${synoptic.centers.length} H/L`
            : "LOADING SYNOPTIC GRID..."}
        </span>
      </div>

      <div
        className="map-stage"
        onMouseMove={handleMouseMove}
        onMouseLeave={() => setHover(null)}
      >
        <div ref={mapDivRef} style={{ width: "100%", height: "100%" }} />
        <canvas ref={canvasRef} className="map-canvas-overlay" />

        {/* Top Bracket Layer Controls & Zoom Presets */}
        <div ref={topBarRef} className="map-overlay-top" style={{ flexWrap: "wrap" }}>
          <div className="bracket-bar" style={{ flexWrap: "wrap" }}>
            <button
              className={`bracket-btn ${layers.radar ? "ok-active" : ""}`}
              onClick={() => onToggleLayer("radar")}
            >
              [{layers.radar && !looping && radarHdMode ? "Radar HD" : "Radar"}]
            </button>
            <button
              className={`bracket-btn ${layers.isobars ? "active" : ""}`}
              onClick={() => onToggleLayer("isobars")}
            >
              [Isobars]
            </button>
            <button
              className={`bracket-btn ${layers.wind_barbs ? "active" : ""}`}
              onClick={() => onToggleLayer("wind_barbs")}
            >
              [Wind Barbs]
            </button>
            <button
              className={`bracket-btn ${layers.fronts ? "active" : ""}`}
              onClick={() => onToggleLayer("fronts")}
            >
              [Fronts]
            </button>
            <button
              className={`bracket-btn ${layers.sat_ir ? "active" : ""}`}
              onClick={() => onToggleLayer("sat_ir")}
            >
              [Sat IR]
            </button>
            <button
              className={`bracket-btn ${layers.grayline ? "active" : ""}`}
              onClick={() => onToggleLayer("grayline")}
            >
              [Grayline]
            </button>
            <button
              className={`bracket-btn ${layers.metar_pins ? "active" : ""}`}
              onClick={() => onToggleLayer("metar_pins")}
            >
              [METARs]
            </button>
            <button
              className={`bracket-btn ${showBuoys ? "active" : ""}`}
              onClick={() => onToggleLayer("buoys")}
              title="Toggle live NOAA NDBC offshore buoy pins"
              style={
                showBuoys
                  ? { borderColor: BUOY_CYAN, color: "#67e8f9" }
                  : undefined
              }
            >
              [Buoys]
            </button>
            <button
              className={`bracket-btn ${showHfRx ? "active" : ""}`}
              onClick={() => onToggleLayer("hf_rx")}
              title="Toggle received amateur HF-RX weather station pins"
              style={
                showHfRx
                  ? { borderColor: HF_RX_MAGENTA, color: "#f5d0fe" }
                  : undefined
              }
            >
              [HF-RX]
            </button>
            <button
              className={`bracket-btn ${offlineModeActive ? "ok-active" : ""}`}
              onClick={() => onToggleLayer("offline_map")}
              title={
                isHfRxActive
                  ? "Offline vector coastlines & graticule forced active in Off-Grid HF-RX mode"
                  : "Toggle zero-network offline vector coastlines & 15° lat/lon graticule"
              }
            >
              [Offline]
            </button>
            {layers.radar && !isHfRxActive && radarFrames.length > 1 && (
              <button
                className={`bracket-btn ${looping ? "ok-active" : ""}`}
                onClick={() => setLooping((v) => !v)}
                style={{ display: "inline-flex", alignItems: "center", gap: 3 }}
              >
                {looping ? <Pause size={10} /> : <Play size={10} />}
                Loop {radarStamp}
              </button>
            )}
          </div>

          <div className="bracket-bar" style={{ alignItems: "center", flexWrap: "wrap" }}>
            {ZOOM_PRESETS.map((preset) => (
              <button
                key={preset.label}
                className={`bracket-btn ${
                  Math.abs(activePreset.zoom - preset.zoom) < 0.01 &&
                  Math.abs(zoomReadout - preset.zoom) < 1.2
                    ? "active"
                    : ""
                }`}
                onClick={() => mapRef.current?.easeTo({ zoom: preset.zoom, duration: 550 })}
                title={`Zoom to ${preset.label} (z${preset.zoom})`}
              >
                [{preset.label}]
              </button>
            ))}
            <span
              style={{
                fontFamily: "var(--font-mono)",
                fontSize: 10,
                fontWeight: 700,
                color: "var(--text-soft)",
                background: "rgba(11, 14, 20, 0.85)",
                border: "1px solid var(--border)",
                borderRadius: "var(--radius-btn)",
                padding: "2px 5px",
                minWidth: 36,
                textAlign: "center",
              }}
              title="Current Map Zoom Level (max z18)"
            >
              z{zoomReadout.toFixed(1)}
            </span>
            <button
              className="bracket-btn"
              onClick={() => mapRef.current?.zoomIn()}
              title="Zoom In"
            >
              <ZoomIn size={11} />
            </button>
            <button
              className="bracket-btn"
              onClick={() => mapRef.current?.zoomOut()}
              title="Zoom Out"
            >
              <ZoomOut size={11} />
            </button>
            <button
              className="bracket-btn"
              onClick={() =>
                mapRef.current?.easeTo({
                  center: [location.lon, location.lat],
                  zoom: 4.1,
                  duration: 500,
                })
              }
              title="Recenter on Active QTH"
            >
              <LocateFixed size={11} />
            </button>
            <button
              className={`bracket-btn ${routeOpen ? "ok-active" : ""}`}
              onClick={() => {
                setRouteOpen((v) => {
                  const next = !v;
                  if (next) setLegendOpen(false);
                  else setRouteAddWpMode(false);
                  return next;
                });
              }}
              title="Toggle Time-Aware Passage Route Weather Planner"
              aria-expanded={routeOpen}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 3,
                borderColor: routeOpen ? BUOY_CYAN : undefined,
                color: routeOpen ? "#67e8f9" : undefined,
              }}
            >
              <Route size={10} />
              [ROUTE]
            </button>
            <button
              className={`bracket-btn ${legendOpen ? "active" : ""}`}
              onClick={() => {
                setLegendOpen((v) => {
                  const next = !v;
                  if (next) setRouteOpen(false);
                  return next;
                });
              }}
              title="Toggle map symbol & model legend (Esc to close)"
              aria-expanded={legendOpen}
            >
              [LEGEND]
            </button>
          </div>
        </div>

        {/* Off-Grid HF-RX Mode Badge */}
        {isHfRxActive && hfRxMeta && (
          <div
            style={{
              position: "absolute",
              top: topBarBottom,
              left: 7,
              zIndex: 11,
              pointerEvents: "none",
              display: "inline-flex",
              alignItems: "center",
              gap: 7,
              padding: "4px 10px",
              borderRadius: "var(--radius-btn)",
              background: "rgba(46, 16, 62, 0.90)",
              border: `1px solid ${HF_RX_MAGENTA}`,
              backdropFilter: "blur(6px)",
              boxShadow: "0 0 14px rgba(232, 121, 249, 0.38), 0 4px 16px rgba(0, 0, 0, 0.55)",
              color: "#fae8ff",
              fontSize: 10,
              fontWeight: 800,
              letterSpacing: "0.06em",
              textTransform: "uppercase",
              whiteSpace: "nowrap",
            }}
          >
            <span
              style={{
                width: 6,
                height: 6,
                borderRadius: "50%",
                background: HF_RX_MAGENTA,
                boxShadow: `0 0 8px ${HF_RX_MAGENTA}`,
                flexShrink: 0,
              }}
            />
            <span>OFF-GRID HF-RX</span>
            <span style={{ color: "rgba(245, 208, 254, 0.5)" }}>|</span>
            <span style={{ color: "#f0abfc" }}>{hfRxMeta.from_callsign}</span>
            <span style={{ color: "rgba(245, 208, 254, 0.5)" }}>|</span>
            <span style={{ fontFamily: "var(--font-mono)", color: "#e879f9" }}>
              CRC {hfRxMeta.crc32_hex}
            </span>
          </div>
        )}

        {/* Active Add-Waypoint Banner */}
        {routeAddWpMode && (
          <div
            style={{
              position: "absolute",
              top: isHfRxActive || isForecastMode ? topBarBottom + 30 : topBarBottom,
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

        {/* On-Map Forecast Watermark */}
        {isForecastMode && (
          <div
            style={{
              position: "absolute",
              top: topBarBottom,
              left: 7,
              zIndex: 9,
              pointerEvents: "none",
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              padding: "3px 9px",
              borderRadius: "var(--radius-btn)",
              background: "color-mix(in srgb, var(--warn-bg) 78%, rgba(8, 12, 18, 0.72))",
              border: "1px solid color-mix(in srgb, var(--warn) 82%, transparent)",
              backdropFilter: "blur(6px)",
              boxShadow: "0 4px 16px rgba(0, 0, 0, 0.55)",
              color: "var(--warn)",
              fontSize: 10.5,
              fontWeight: 800,
              letterSpacing: "0.06em",
              textTransform: "uppercase",
              whiteSpace: "nowrap",
            }}
          >
            <span
              style={{
                width: 6,
                height: 6,
                borderRadius: "50%",
                background: "var(--warn)",
                boxShadow: "0 0 7px var(--warn)",
                flexShrink: 0,
              }}
            />
            <span>{watermarkText}</span>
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
              maxHeight: `calc(100% - ${topBarBottom + 78}px)`,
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
                        setRouteWaypoints((prev) => prev.filter((_, i) => i !== idx));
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
              disabled={routeLoading || routeWaypoints.length < 2}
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
                opacity: routeLoading || routeWaypoints.length < 2 ? 0.55 : 1,
                cursor: routeLoading || routeWaypoints.length < 2 ? "not-allowed" : "pointer",
              }}
            >
              {routeLoading ? <Loader2 size={11} className="spin" /> : <Navigation size={11} />}
              {routeLoading ? "COMPUTING PASSAGE…" : "[COMPUTE PASSAGE]"}
            </button>

            {/* Error Notice */}
            {routeError && (
              <div
                style={{
                  padding: "4px 7px",
                  borderRadius: "var(--radius-btn)",
                  background: "rgba(127, 29, 29, 0.42)",
                  border: "1px solid var(--err)",
                  color: "#fca5a5",
                  fontSize: 9.5,
                }}
              >
                {routeError}
              </div>
            )}

            {/* Computed Summary + Leg/Point Rows */}
            {routeResult && (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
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
                      {routeResult.summary.total_nm.toFixed(1)} nm · {routeResult.summary.total_hours.toFixed(1)}h
                    </span>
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
                        ? "HAZARD"
                        : routeResult.summary.hazard_level === "warn"
                        ? "CAUTION"
                        : "CLEAR"}
                    </span>
                  </div>
                  <div style={{ display: "flex", gap: 10, color: "var(--text-soft)", fontSize: 9.5, flexWrap: "wrap" }}>
                    <span>
                      MAX <strong style={{ color: "var(--text-value)" }}>{Math.round(routeResult.summary.max_wind_kt)} kt</strong>
                    </span>
                    <span>
                      BF <strong style={{ color: "var(--text-value)" }}>{routeResult.summary.max_beaufort}</strong>
                    </span>
                    <span>
                      AVG HD <strong style={{ color: "var(--text-value)" }}>{Math.round(routeResult.summary.avg_headwind_kt)} kt</strong>
                    </span>
                  </div>
                  <div style={{ fontSize: 9.2, color: "var(--text-soft)", lineHeight: 1.3 }}>
                    {routeResult.summary.hazard_summary}
                  </div>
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
                        ? `HD ${Math.round(pt.headwind_kt)}kt`
                        : `TW ${Math.round(-pt.headwind_kt)}kt`;
                    return (
                      <div
                        key={pt.index}
                        onClick={() =>
                          mapRef.current?.easeTo({ center: [pt.lon, pt.lat], duration: 350 })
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
                          {pt.wind_dir_card} {Math.round(pt.wind_kt)}kt · BF{pt.beaufort}
                        </div>
                        <div style={{ color: "var(--text-dim)", fontSize: 8.6, whiteSpace: "nowrap" }}>
                          +{pt.eta_h.toFixed(1)}h · {formatValidShortUtc(pt.eta_utc)}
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

        {/* Collapsible Floating Glassmorphic Map Legend */}
        {legendOpen && (
          <div
            role="region"
            aria-label="Synoptic map legend"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            style={{
              position: "absolute",
              top: topBarBottom,
              right: 7,
              zIndex: 18,
              width: 248,
              maxHeight: `calc(100% - ${topBarBottom + 78}px)`,
              overflowY: "auto",
              background: "color-mix(in srgb, var(--bg) 86%, transparent)",
              backdropFilter: "blur(10px)",
              border: "1px solid var(--border-strong)",
              borderRadius: "var(--radius)",
              boxShadow: "0 12px 32px rgba(0, 0, 0, 0.74)",
              padding: "8px 10px",
              fontSize: 10,
              color: "var(--text)",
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
                borderBottom: "1px solid var(--border)",
                paddingBottom: 4,
              }}
            >
              <span
                style={{
                  fontWeight: 800,
                  letterSpacing: "0.07em",
                  color: "var(--accent)",
                  fontSize: 10,
                }}
              >
                MAP LEGEND
              </span>
              <button
                onClick={() => setLegendOpen(false)}
                title="Close legend (Esc)"
                aria-label="Close legend"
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

            {/* Active Model Tier */}
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 6,
                padding: "3px 6px",
                borderRadius: "var(--radius-btn)",
                background: isHrrrTier
                  ? "rgba(8, 51, 68, 0.65)"
                  : "color-mix(in srgb, var(--panel-alt) 85%, transparent)",
                border: `1px solid ${isHrrrTier ? "#22d3ee" : "var(--border)"}`,
              }}
            >
              <span style={{ color: "var(--text-dim)", fontWeight: 700, fontSize: 9 }}>
                MODEL TIER
              </span>
              <span
                style={{
                  fontWeight: 800,
                  color: isHrrrTier ? "#67e8f9" : "var(--accent)",
                  fontSize: 10,
                }}
              >
                {activeModelLabel}
                {synoptic?.isobar_step_hpa ? ` · ${synoptic.isobar_step_hpa} hPa` : ""}
              </span>
            </div>
            {isHrrrWarming && (
              <div style={{ fontSize: 9, color: "#67e8f9", marginTop: -4 }}>
                HRRR 3km downloading in background…
              </div>
            )}

            {/* Isobars */}
            <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
              <div style={{ color: "var(--text-soft)", fontWeight: 700, fontSize: 9.5, letterSpacing: "0.05em" }}>
                ISOBARS (hPa)
              </div>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 4 }}>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                  <svg width="20" height="8" aria-hidden="true">
                    <line x1="0" y1="4" x2="20" y2="4" stroke="#f85149" strokeWidth="1.8" />
                  </svg>
                  <span style={{ color: "var(--text-dim)" }}>≤1004</span>
                </span>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                  <svg width="20" height="8" aria-hidden="true">
                    <line x1="0" y1="4" x2="20" y2="4" stroke="#94b8da" strokeWidth="1.5" />
                  </svg>
                  <span style={{ color: "var(--text-dim)" }}>Std</span>
                </span>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                  <svg width="20" height="8" aria-hidden="true">
                    <line x1="0" y1="4" x2="20" y2="4" stroke="#58a6ff" strokeWidth="1.8" />
                  </svg>
                  <span style={{ color: "var(--text-dim)" }}>≥1024</span>
                </span>
              </div>
            </div>

            {/* Fronts */}
            <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
              <div style={{ color: "var(--text-soft)", fontWeight: 700, fontSize: 9.5, letterSpacing: "0.05em" }}>
                THERMAL FRONTS
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                <svg width="36" height="12" aria-hidden="true" style={{ flexShrink: 0 }}>
                  <line x1="0" y1="4" x2="36" y2="4" stroke="#38bdf8" strokeWidth="2" />
                  <polygon points="6,4 14,4 10,11" fill="#38bdf8" />
                  <polygon points="22,4 30,4 26,11" fill="#38bdf8" />
                </svg>
                <span>Cold Front (blue triangles)</span>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                <svg width="36" height="12" aria-hidden="true" style={{ flexShrink: 0 }}>
                  <line x1="0" y1="9" x2="36" y2="9" stroke="#f85149" strokeWidth="2" />
                  <path d="M 6 9 A 4.5 4.5 0 0 1 15 9 Z" fill="#f85149" />
                  <path d="M 21 9 A 4.5 4.5 0 0 1 30 9 Z" fill="#f85149" />
                </svg>
                <span>Warm Front (red semicircles)</span>
              </div>
            </div>

            {/* Pressure Centers */}
            <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
              <div style={{ color: "var(--text-soft)", fontWeight: 700, fontSize: 9.5, letterSpacing: "0.05em" }}>
                PRESSURE CENTERS
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                  <span
                    style={{
                      width: 18,
                      height: 18,
                      borderRadius: "50%",
                      background: "rgba(5, 9, 15, 0.94)",
                      border: "1.6px solid #38bdf8",
                      color: "#38bdf8",
                      fontWeight: 800,
                      fontSize: 10.5,
                      display: "inline-flex",
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    H
                  </span>
                  <span>High (ridge)</span>
                </span>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                  <span
                    style={{
                      width: 18,
                      height: 18,
                      borderRadius: "50%",
                      background: "rgba(5, 9, 15, 0.94)",
                      border: "1.6px solid #f85149",
                      color: "#f85149",
                      fontWeight: 800,
                      fontSize: 10.5,
                      display: "inline-flex",
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    L
                  </span>
                  <span>Low (trough)</span>
                </span>
              </div>
            </div>

            {/* METAR Flight Categories */}
            <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
              <div style={{ color: "var(--text-soft)", fontWeight: 700, fontSize: 9.5, letterSpacing: "0.05em" }}>
                METAR FLIGHT CATEGORIES
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "3px 8px" }}>
                {[
                  { label: "VFR", color: "var(--ok)" },
                  { label: "MVFR", color: "var(--accent)" },
                  { label: "IFR", color: "var(--err)" },
                  { label: "LIFR", color: "#e879f9" },
                ].map((cat) => (
                  <span
                    key={cat.label}
                    style={{ display: "inline-flex", alignItems: "center", gap: 5 }}
                  >
                    <span
                      style={{
                        width: 7,
                        height: 7,
                        borderRadius: "50%",
                        background: cat.color,
                        border: "1px solid #080c12",
                        flexShrink: 0,
                      }}
                    />
                    <span style={{ fontWeight: 700 }}>{cat.label}</span>
                  </span>
                ))}
              </div>
            </div>

            {/* Marine, Off-Grid & Route Stations */}
            <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
              <div style={{ color: "var(--text-soft)", fontWeight: 700, fontSize: 9.5, letterSpacing: "0.05em" }}>
                MARINE &amp; OFF-GRID STATIONS
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <span style={{ color: BUOY_CYAN, fontSize: 12, lineHeight: 1 }}>◆</span>
                  <span>NDBC Buoys (wave / wind / SST)</span>
                </span>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <span
                    style={{
                      color: HF_RX_MAGENTA,
                      fontSize: 12,
                      lineHeight: 1,
                      textShadow: `0 0 6px ${HF_RX_MAGENTA}`,
                    }}
                  >
                    ◆
                  </span>
                  <span>HF-RX Stations (click to load)</span>
                </span>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 9.2, color: "var(--text-dim)" }}>
                  <svg width="28" height="6" aria-hidden="true" style={{ flexShrink: 0 }}>
                    <line x1="0" y1="3" x2="9" y2="3" stroke="var(--ok)" strokeWidth="2.4" />
                    <line x1="9" y1="3" x2="19" y2="3" stroke="var(--warn)" strokeWidth="2.4" />
                    <line x1="19" y1="3" x2="28" y2="3" stroke="var(--err)" strokeWidth="2.4" />
                  </svg>
                  <span>Passage Track (OK / Caution / Hazard)</span>
                </span>
              </div>
            </div>

            {/* Wind Barb Scale */}
            <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
              <div style={{ color: "var(--text-soft)", fontWeight: 700, fontSize: 9.5, letterSpacing: "0.05em" }}>
                WIND BARB SCALE (KT)
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 4 }}>
                <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 1 }}>
                  <svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
                    <line x1="9" y1="21" x2="9" y2="5" stroke="#9cd3ff" strokeWidth="1.6" />
                    <circle cx="9" cy="21" r="1.8" fill="#9cd3ff" />
                    <line x1="9" y1="8.5" x2="14" y2="6.7" stroke="#9cd3ff" strokeWidth="1.6" />
                  </svg>
                  <span style={{ color: "var(--text-dim)", fontSize: 9.5 }}>5 kt</span>
                </div>
                <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 1 }}>
                  <svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
                    <line x1="9" y1="21" x2="9" y2="5" stroke="#9cd3ff" strokeWidth="1.6" />
                    <circle cx="9" cy="21" r="1.8" fill="#9cd3ff" />
                    <line x1="9" y1="5" x2="18" y2="2" stroke="#9cd3ff" strokeWidth="1.6" />
                  </svg>
                  <span style={{ color: "var(--text-dim)", fontSize: 9.5 }}>10 kt</span>
                </div>
                <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 1 }}>
                  <svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
                    <line x1="9" y1="21" x2="9" y2="5" stroke="var(--warn)" strokeWidth="1.6" />
                    <circle cx="9" cy="21" r="1.8" fill="var(--warn)" />
                    <polygon points="9,5 18,7.5 9,10" fill="var(--warn)" />
                  </svg>
                  <span style={{ color: "var(--text-dim)", fontSize: 9.5 }}>50 kt</span>
                </div>
              </div>
              <div style={{ fontSize: 8.8, color: "var(--text-mute)", lineHeight: 1.3 }}>
                Staff points into wind · Calm &lt;3 kt = ring · Amber ≥25 kt · ←/→ &amp; Space scrub
              </div>
            </div>
          </div>
        )}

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

        {/* Click-Anywhere Tactical Probe Chip */}
        {probeReadout && (
          <div
            className="map-tooltip"
            style={{
              left: 7,
              bottom: 74,
              top: "auto",
              pointerEvents: "auto",
              borderColor: "var(--warn)",
              maxWidth: 320,
              minWidth: 225,
              padding: "6px 9px",
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                marginBottom: 3,
              }}
            >
              <span style={{ fontWeight: 700, color: "var(--warn)", fontSize: 10.5 }}>
                MAP PROBE · {probeReadout.grid}
              </span>
              <button
                onClick={() => setProbe(null)}
                title="Dismiss probe (Esc)"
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
            <div style={{ fontSize: 10, color: "var(--text-value)", marginBottom: 2 }}>
              {probeReadout.coords}
            </div>
            <div style={{ fontSize: 10, color: "var(--text-soft)", marginBottom: 2 }}>
              From {location.grid}:{" "}
              <strong style={{ color: "var(--ok)" }}>
                {probeReadout.distKm.toFixed(1)} km ({probeReadout.distMi.toFixed(1)} mi)
              </strong>{" "}
              · Brg{" "}
              <strong style={{ color: "var(--accent)" }}>
                {String(probeReadout.bearingDeg).padStart(3, "0")}° {probeReadout.bearingCard}
              </strong>
            </div>
            {probeReadout.nearest && (
              <div
                style={{
                  fontSize: 9.8,
                  color: "var(--text)",
                  borderTop: "1px solid var(--border)",
                  paddingTop: 3,
                  marginTop: 3,
                }}
              >
                Grid ({probeReadout.nearest.km.toFixed(0)} km):{" "}
                <strong>{fmtBaro(probeReadout.nearest.barb.pressure_hpa, probeReadout.nearest.barb.pressure_hpa * 0.02953, units)}</strong>
                {" · "}
                {fmtTemp(probeReadout.nearest.barb.temp_f, probeReadout.nearest.barb.temp_c, units)}
                {" · "}
                {probeReadout.nearest.barb.dir_deg}° @ {probeReadout.nearest.barb.speed_kt} kt
              </div>
            )}
          </div>
        )}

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
              bottom: 74,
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
                    ? fmtWind(
                        selectedHfRx.wind_dir_card,
                        selectedHfRx.wind_kt,
                        null,
                        selectedHfRx.wind_kt * 1.852,
                        null,
                        units
                      )
                    : "—"}
                </strong>
              </div>
              <div>
                <div style={{ fontSize: 8.2, color: "#d8b4fe" }}>BARO</div>
                <strong style={{ color: "#ffffff" }}>
                  {fmtBaro(
                    selectedHfRx.baro_hpa,
                    selectedHfRx.baro_hpa != null ? selectedHfRx.baro_hpa * 0.02953 : null,
                    units
                  )}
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
              bottom: 74,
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
                {selectedBuoy.distance_nm != null && (
                  <span style={{ fontSize: 9.2, color: "#a5f3fc", fontWeight: 600 }}>
                    · {selectedBuoy.distance_nm.toFixed(1)} nm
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
                    ? fmtWind(
                        selectedBuoy.wind_dir_card || "",
                        selectedBuoy.wind_kt,
                        selectedBuoy.gust_kt,
                        selectedBuoy.wind_kt * 1.852,
                        selectedBuoy.gust_kt != null ? selectedBuoy.gust_kt * 1.852 : null,
                        units
                      )
                    : "—"}
                </div>
              </div>
              <div>
                <div style={{ fontSize: 8.2, color: "#67e8f9" }}>PRESSURE</div>
                <div style={{ fontWeight: 700, color: "#ffffff" }}>
                  {fmtBaro(
                    selectedBuoy.pressure_hpa,
                    selectedBuoy.pressure_hpa != null ? selectedBuoy.pressure_hpa * 0.02953 : null,
                    units
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* GFS Global Forecast Time Scrubber Bar */}
        <div
          style={{
            position: "absolute",
            left: 7,
            right: 7,
            bottom: 39,
            zIndex: 10,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            padding: "3px 8px",
            background: "color-mix(in srgb, var(--bg) 88%, transparent)",
            border: `1px solid ${
              isHfRxActive ? HF_RX_MAGENTA : isForecastMode ? "var(--warn)" : "var(--border)"
            }`,
            borderRadius: "var(--radius-btn)",
            backdropFilter: "blur(6px)",
            fontSize: 10,
            flexWrap: "wrap",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
            <button
              className={`bracket-btn ${fhrPlaying ? "ok-active" : ""}`}
              disabled={isHfRxActive}
              onClick={() => setFhrPlaying((p) => !p)}
              title={
                isHfRxActive
                  ? "Scrubber locked while displaying an off-grid HF-RX packet"
                  : "Animate forecast (Space) · Step backward/forward with ← / →"
              }
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 3,
                padding: "1px 6px",
                fontSize: 10,
                opacity: isHfRxActive ? 0.45 : 1,
                cursor: isHfRxActive ? "not-allowed" : "pointer",
              }}
            >
              {fhrPlaying ? <Pause size={9} /> : <Play size={9} />}
              {isHfRxActive ? "HF-RX LOCK" : isHrrrTier ? "HRRR FCST" : "GFS FCST"}
            </button>
            {availableFhrs.map((h) => {
              const active = forecastHour === h;
              const isCached = cachedFhrs.has(h);
              return (
                <button
                  key={h}
                  disabled={isHfRxActive}
                  className={`bracket-btn ${active ? (h === 0 ? "ok-active" : "active") : ""}`}
                  onClick={() => {
                    setFhrPlaying(false);
                    setForecastHour(h);
                  }}
                  title={
                    isHfRxActive
                      ? "Locked to received HF-RX packet"
                      : h === 0
                      ? "Current GFS 0.25° Analysis + Live Radar & METARs"
                      : `Scrub to GFS +${h}h global forecast${isCached ? " (cached locally)" : " (downloads ~3.5 MB once)"}`
                  }
                  style={{
                    padding: "1px 6px",
                    fontSize: 10,
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 3,
                    borderColor: active && h > 0 ? "var(--warn)" : undefined,
                    color: active && h > 0 ? "var(--warn)" : undefined,
                    opacity: isHfRxActive ? 0.4 : 1,
                    cursor: isHfRxActive ? "not-allowed" : "pointer",
                  }}
                >
                  {h === 0 ? "NOW" : `+${String(h).padStart(2, "0")}h`}
                  {isCached && (
                    <span
                      style={{
                        width: 4,
                        height: 4,
                        borderRadius: "50%",
                        background: active ? "currentColor" : "var(--ok)",
                        opacity: 0.85,
                      }}
                    />
                  )}
                </button>
              );
            })}
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--text-soft)" }}>
            {isHfRxActive && (
              <span style={{ color: "#f0abfc", fontWeight: 700 }}>
                OFF-GRID PACKET LOCKED
              </span>
            )}
            {isForecastMode && (
              <span style={{ color: "var(--warn)", fontWeight: 700 }}>
                FCST MODE · LIVE RADAR/METAR PAUSED
              </span>
            )}
            {validStamp && (
              <span style={{ color: isForecastMode ? "var(--text-value)" : "var(--text-dim)" }}>
                VALID: <strong>{validStamp}</strong>
              </span>
            )}
          </div>
        </div>

        {/* Bottom Floating Telemetry Strip */}
        <div
          className="map-overlay-bottom"
          style={
            showQthForecast
              ? {
                  borderColor: "var(--warn)",
                  background:
                    "color-mix(in srgb, var(--warn-bg) 42%, color-mix(in srgb, var(--bg) 90%, transparent))",
                  boxShadow: "0 0 12px color-mix(in srgb, var(--warn) 18%, transparent)",
                }
              : undefined
          }
        >
          {showQthForecast && qthFc ? (
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span
                style={{
                  fontSize: 9.5,
                  fontWeight: 800,
                  letterSpacing: "0.05em",
                  color: "var(--warn)",
                  background: "color-mix(in srgb, var(--warn-bg) 82%, transparent)",
                  border: "1px solid var(--warn)",
                  borderRadius: "var(--radius-btn)",
                  padding: "0 5px",
                  whiteSpace: "nowrap",
                }}
              >
                [{fcstBadgeText}]
              </span>
              <span style={{ color: "var(--warn)", fontWeight: 700, fontSize: 10.5 }}>
                QTH FORECAST
              </span>
              <strong style={{ color: "var(--text-value)" }}>{location.grid}</strong>
              <span style={{ color: "var(--text-mute)" }}>|</span>
              <strong style={{ color: "var(--text-value)" }}>
                {fmtTemp(qthFc.temp_f, qthFc.temp_c, units)}
              </strong>
              <span style={{ color: "var(--text-mute)" }}>|</span>
              <span>
                {fmtWind(
                  qthFc.wind_dir_card,
                  qthFc.wind_kt,
                  null,
                  qthFc.wind_kmh,
                  null,
                  units
                )}
              </span>
              <span style={{ color: "var(--text-mute)" }}>|</span>
              <span style={{ color: "var(--accent)" }}>
                {fmtBaro(qthFc.pressure_hpa, qthFc.pressure_inhg, units)}
                {deltaHpa !== null && (
                  <span
                    style={{
                      marginLeft: 4,
                      fontWeight: 600,
                      color:
                        deltaHpa < -0.5
                          ? "var(--err)"
                          : deltaHpa > 0.5
                          ? "var(--ok)"
                          : "var(--text-dim)",
                    }}
                  >
                    ({deltaHpa >= 0.05 ? "+" : ""}
                    {Math.abs(deltaHpa) < 0.05 ? "0.0" : deltaHpa.toFixed(1)} hPa)
                  </span>
                )}
              </span>
              {fcstValidShort && (
                <>
                  <span style={{ color: "var(--text-mute)" }}>|</span>
                  <span style={{ color: "var(--warn)", fontWeight: 700 }}>
                    VALID {fcstValidShort}
                  </span>
                </>
              )}
            </div>
          ) : (
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <strong style={{ color: "var(--ok)" }}>{location.grid}</strong>
              <span style={{ color: "var(--text-mute)" }}>|</span>
              <strong style={{ color: "var(--text-value)" }}>
                {fmtTemp(cur?.temp_f, cur?.temp_c, units)}
              </strong>
              <span style={{ color: "var(--text-dim)" }}>
                (FL {fmtTemp(cur?.feels_f, cur?.feels_c, units)})
              </span>
              <span style={{ color: "var(--text-mute)" }}>|</span>
              <span>
                {cur
                  ? fmtWind(
                      cur.wind_dir_card,
                      cur.wind_kt,
                      cur.gust_kt,
                      cur.wind_kmh,
                      cur.gust_kmh,
                      units
                    )
                  : "—"}
              </span>
              <span style={{ color: "var(--text-mute)" }}>|</span>
              <span style={{ color: "var(--accent)" }}>
                {fmtBaro(cur?.baro_hpa, cur?.baro_inhg, units)}{" "}
                {cur?.baro_trend_arrow || ""}
              </span>
              <span style={{ color: "var(--text-mute)" }}>|</span>
              <span style={{ color: "var(--warn)", fontWeight: 700 }}>
                {(cur?.condition || "—").toUpperCase()}
              </span>
            </div>
          )}

          {v2 && v2WireBytes !== null ? (
            <div
              style={{ color: "var(--text-soft)", fontSize: 10.5, whiteSpace: "nowrap" }}
              title={`WX-GRID V2 · ${v2.raw_bytes} B raw → ${v2WireBytes} B wire (${v2.compression_ratio}x) · CRC32 ${v2.crc32_hex} · ${v2.tx_time_s_1200bps.toFixed(1)}s @ 1200 bps`}
            >
              WX-V2 [
              <strong style={{ color: "var(--ok)" }}>
                {v2WireBytes} B · {v2.tx_time_s_4kbps.toFixed(1)}s
              </strong>
              ]
            </div>
          ) : (
            <div style={{ color: "var(--text-soft)", fontSize: 10.5, whiteSpace: "nowrap" }}>
              WX-BUNDLE [
              <strong style={{ color: "var(--ok)" }}>
                {metrics
                  ? `${(metrics.fireball_l4_est_bytes / 1024).toFixed(2)} KB, ${metrics.effective_ratio}x`
                  : "—"}
              </strong>
              ]
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
