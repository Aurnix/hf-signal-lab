import type {
  AppConfig,
  BootstrapPayload,
  DashboardPayload,
  FeedHealth,
  SagerForecast,
  MapModel,
  MapObservations,
  PwsReading,
  SavedLocation,
  SearchCandidate,
  SynopticPayload,
  ThemePack,
} from "./types";

async function jsonReq<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, init);
  if (!r.ok) {
    if (url === "/api/route/weather") {
      const issue = await r.json().catch(() => null);
      throw new Error(typeof issue?.detail === "string" ? issue.detail : "No route forecast. Check the waypoints and try again.");
    }
    const txt = await r.text();
    throw new Error(`${r.status} ${r.statusText}: ${txt}`);
  }
  return r.json() as Promise<T>;
}

// Geometry is bundled with the server and does not depend on the station,
// forecast time or current viewport. A failed load can be retried.
const geometry = new Map<string, Promise<Record<string, unknown>>>();
function staticGeometry(url: string) {
  let pending = geometry.get(url);
  if (!pending) {
    pending = jsonReq<Record<string, unknown>>(url).catch(error => {
      geometry.delete(url);
      throw error;
    });
    geometry.set(url, pending);
  }
  return pending;
}

export const api = {
  bootstrap: () => jsonReq<BootstrapPayload>("/api/bootstrap"),
  sagerPoint: (lat: number, lon: number, model: string, signal: AbortSignal) => {
    const query = new URLSearchParams({ lat: lat.toFixed(5), lon: lon.toFixed(5), model });
    return jsonReq<{ forecast: SagerForecast | null; health: FeedHealth }>(
      "/api/weather/sager?" + query, { signal });
  },
  dashboard: (locationId?: string, includeSynoptic = true, hfRxId?: string) => {
    const qs = new URLSearchParams();
    if (locationId) qs.set("location_id", locationId);
    qs.set("include_synoptic", String(includeSynoptic));
    if (hfRxId) qs.set("hf_rx_id", hfRxId);
    return jsonReq<DashboardPayload>(`/api/dashboard?${qs.toString()}`);
  },
  synopticViewport: (
    latMin: number,
    latMax: number,
    lonMin: number,
    lonMax: number,
    zoom: number,
    signal?: AbortSignal,
    fhr = 0,
    qthLat?: number,
    qthLon?: number,
    model: MapModel = "auto"
  ) => {
    const qs = new URLSearchParams({
      lat_min: latMin.toFixed(4),
      lat_max: latMax.toFixed(4),
      lon_min: lonMin.toFixed(4),
      lon_max: lonMax.toFixed(4),
      zoom: zoom.toFixed(2),
      model,
      grid_only: "true",
      fhr: String(fhr),
    });
    if (qthLat != null && Number.isFinite(qthLat) && qthLon != null && Number.isFinite(qthLon)) {
      qs.set("qth_lat", qthLat.toFixed(4));
      qs.set("qth_lon", qthLon.toFixed(4));
    }
    return jsonReq<SynopticPayload>(`/api/synoptic/viewport?${qs.toString()}`, {
      signal,
    });
  },
  synopticObservations: (query: string, signal: AbortSignal) =>
    jsonReq<MapObservations>(`/api/synoptic/observations?${query}`, { signal }),
  decodeWxGridV2: (wireB64: string) =>
    jsonReq<import("./types").WxGridV2Decoded>("/api/wx-bundle/decode", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ wire_b64: wireB64 }),
    }),
  ingestWxPacket: (body: {
    wire_b64: string;
    from_callsign?: string;
    freq_hz?: number;
    mode?: string;
    origin?: "import" | "local_weather" | "simulation";
    snr_db?: number;
    station_name?: string;
  }) =>
    jsonReq<{
      packet: import("./types").HfRxPacketRecord;
      decoded: import("./types").WxGridV2Decoded;
      dashboard: DashboardPayload;
    }>("/api/wx-bundle/ingest", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  listHfRxPackets: () =>
    jsonReq<{
      packets: import("./types").HfRxPacketRecord[];
      pins: import("./types").HfRxMapPin[];
    }>("/api/hf-rx"),
  hfRxDashboard: (packetId: string) =>
    jsonReq<DashboardPayload>(`/api/hf-rx/${encodeURIComponent(packetId)}/dashboard`),
  deleteHfRxPacket: (packetId: string) =>
    jsonReq<{ packets: import("./types").HfRxPacketRecord[] }>(
      `/api/hf-rx/${encodeURIComponent(packetId)}`,
      { method: "DELETE" }
    ),
  simulateHfPeer: (body: {
    preset?: string;
    from_callsign?: string;
    station_name?: string;
    lat?: number;
    lon?: number;
    fhr?: number;
  }) =>
    jsonReq<{
      packet: import("./types").HfRxPacketRecord;
      decoded: import("./types").WxGridV2Decoded;
      dashboard: DashboardPayload;
    }>("/api/hf-rx/simulate-peer", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  winlinkCatalog: () =>
    jsonReq<{ products: import("./types").WinlinkCatalogItem[] }>("/api/winlink/catalog"),
  winlinkProduct: (productId: string, refresh = false) =>
    jsonReq<import("./types").WinlinkProductPayload>(
      `/api/winlink/product/${encodeURIComponent(productId)}?refresh=${refresh}`
    ),
  saildocsEstimate: (body: {
    lat_min: number;
    lat_max: number;
    lon_min: number;
    lon_max: number;
    res_deg?: number;
    hours?: number[];
    fields?: string[];
  }) =>
    jsonReq<Record<string, unknown>>("/api/winlink/saildocs-estimate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  winlinkGribRequest: (body: {
    lat_min: number;
    lat_max: number;
    lon_min: number;
    lon_max: number;
    res_deg?: number;
    hours?: number[];
    fields?: string[];
    fhr?: number;
    from_callsign?: string;
    station_name?: string;
    ingest?: boolean;
    expected_wire_b64?: string;
  }) =>
    jsonReq<{
      saildocs_cmd: string;
      fhr: number;
      valid_time: string;
      cycle_label: string;
      v2_binary: import("./types").WxGridV2Info;
      packet?: import("./types").HfRxPacketRecord;
      dashboard?: DashboardPayload;
      bounds: { lat_min: number; lat_max: number; lon_min: number; lon_max: number };
      center_obs?: Record<string, unknown>;
    }>("/api/winlink/grib-request", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  routePresets: () =>
    jsonReq<{ presets: Record<string, import("./types").RoutePreset> }>("/api/route/presets"),
  routeWeather: (body: {
    waypoints: import("./types").RouteWaypoint[];
    speed_kt?: number;
    departure_utc?: string;
  }) =>
    jsonReq<import("./types").RouteWeatherPayload>("/api/route/weather", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  offlineCoastlines: () => staticGeometry("/api/geo/coastlines"),
  offlineGraticule: (step = 15) =>
    staticGeometry(`/api/geo/graticule?step=${step}`),
  offlineReadiness: () =>
    jsonReq<import("./types").OfflineReadiness>("/api/offline/readiness"),
  retryForecastHours: (body: { model: "gfs" | "hrrr"; cycle_utc: string | null; fhrs: number[] }) =>
    jsonReq<{
      status: "changed" | "noop" | "unavailable" | "ok" | "partial" | "failed";
      readiness: import("./types").OfflineReadiness;
      cycle_utc?: string;
      ok?: number[];
      failed?: number[];
      elapsed_s?: number;
    }>("/api/offline/retry", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  prestageOffgrid: (body?: { lat?: number; lon?: number; fhrs?: number[] }) =>
    jsonReq<{
      status: string;
      gfs_ok: number[];
      gfs_failed: number[];
      hrrr_ok: number[];
      hrrr_failed?: number[];
      elapsed_s?: number;
      readiness: import("./types").OfflineReadiness;
    }>("/api/offline/prestage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    }),
  searchLocations: (q: string) =>
    jsonReq<{ query: string; results: SearchCandidate[] }>(
      `/api/locations/search?q=${encodeURIComponent(q)}`
    ),
  addLocation: (loc: Partial<SavedLocation> & { make_active?: boolean }) =>
    jsonReq<{ location: SavedLocation; config: AppConfig }>("/api/locations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(loc),
    }),
  deleteLocation: (id: string) =>
    jsonReq<{ config: AppConfig }>(`/api/locations/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  patchConfig: (patch: Record<string, unknown>) =>
    jsonReq<{
      config: AppConfig;
      active_location: SavedLocation;
      active_theme: ThemePack;
    }>("/api/config", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    }),
  importTheme: (id: string, theme: Record<string, unknown>) =>
    jsonReq<{ theme: ThemePack }>("/api/themes/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, theme }),
    }),
  simulatePws: (body?: Record<string, unknown>) =>
    jsonReq<{ status: string; config: AppConfig; reading: PwsReading }>("/api/pws/simulate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    }),
  clearPws: () =>
    jsonReq<{ status: string; config: AppConfig }>("/api/pws/clear", {
      method: "POST",
    }),
};

export { fmtTemp, fmtWind, fmtBaro, fmtVis } from "./units";

export function fmtFreqMHz(hz: number): string {
  const mhz = hz / 1_000_000;
  const fixed = mhz.toFixed(6);
  const [intPart, decPart] = fixed.split(".");
  return `${intPart}.${decPart.slice(0, 3)}.${decPart.slice(3)}`;
}

export function fmtCoords(lat: number, lon: number): string {
  const ns = lat >= 0 ? "N" : "S";
  const ew = lon >= 0 ? "E" : "W";
  return `${Math.abs(lat).toFixed(2)}°${ns}, ${Math.abs(lon).toFixed(2)}°${ew}`;
}
