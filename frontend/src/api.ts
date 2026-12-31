import type {
  AppConfig,
  BootstrapPayload,
  DashboardPayload,
  SavedLocation,
  SearchCandidate,
  SynopticPayload,
  ThemePack,
  UnitSystem,
} from "./types";

async function jsonReq<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, init);
  if (!r.ok) {
    const txt = await r.text();
    throw new Error(`${r.status} ${r.statusText}: ${txt}`);
  }
  return r.json() as Promise<T>;
}

export const api = {
  bootstrap: () => jsonReq<BootstrapPayload>("/api/bootstrap"),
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
    qthLon?: number
  ) => {
    const qs = new URLSearchParams({
      lat_min: latMin.toFixed(4),
      lat_max: latMax.toFixed(4),
      lon_min: lonMin.toFixed(4),
      lon_max: lonMax.toFixed(4),
      zoom: zoom.toFixed(2),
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
    origin?: "import" | "local_weather";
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
  offlineCoastlines: () => jsonReq<Record<string, unknown>>("/api/geo/coastlines"),
  offlineGraticule: (step = 15) =>
    jsonReq<Record<string, unknown>>(`/api/geo/graticule?step=${step}`),
  offlineReadiness: () =>
    jsonReq<import("./types").OfflineReadiness>("/api/offline/readiness"),
  prestageOffgrid: (body?: { lat?: number; lon?: number; fhrs?: number[] }) =>
    jsonReq<{
      status: string;
      gfs_ok: number[];
      gfs_failed: number[];
      hrrr_ok: number[];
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
    jsonReq<{ status: string; config: AppConfig }>("/api/pws/simulate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    }),
  clearPws: () =>
    jsonReq<{ status: string; config: AppConfig }>("/api/pws/clear", {
      method: "POST",
    }),
};

export function fmtTemp(
  tempF: number | null | undefined,
  tempC: number | null | undefined,
  units: UnitSystem
): string {
  if (units === "imperial") {
    return tempF != null ? `${Math.round(tempF)}°F` : "—";
  }
  return tempC != null ? `${tempC.toFixed(1)}°C` : "—";
}

export function fmtWind(
  dirCard: string,
  windKt: number | null | undefined,
  gustKt: number | null | undefined,
  windKmh: number | null | undefined,
  gustKmh: number | null | undefined,
  units: UnitSystem
): string {
  if (units === "metric") {
    if (windKmh == null) return "—";
    const w = Math.round(windKmh);
    const g = gustKmh != null && gustKmh > w + 4 ? ` G${Math.round(gustKmh)}` : "";
    return `${dirCard} ${w}${g} km/h`;
  }
  if (windKt == null) return "—";
  const w = Math.round(windKt);
  const g = gustKt != null && gustKt > w + 3 ? ` G${Math.round(gustKt)}` : "";
  return `${dirCard} ${w}${g} kt`;
}

export function fmtBaro(
  hpa: number | null | undefined,
  inhg: number | null | undefined,
  units: UnitSystem
): string {
  if (units === "aviation") {
    return inhg != null ? `${inhg.toFixed(2)} inHg` : "—";
  }
  return hpa != null ? `${hpa.toFixed(1)} hPa` : "—";
}

export function fmtVis(
  sm: number | null | undefined,
  km: number | null | undefined,
  units: UnitSystem
): string {
  if (units === "metric") {
    return km != null ? `${km.toFixed(1)} km` : "—";
  }
  return sm != null ? `${sm.toFixed(1)} sm` : "—";
}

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
