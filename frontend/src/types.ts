import type { UnitSystem } from "./units";
export type { UnitSystem } from "./units";
export type AppMode = "weather" | "comms" | "space" | "dispatch" | "pws" | "mail" | "channels";

export interface SavedLocation {
  id: string;
  name: string;
  lat: number;
  lon: number;
  grid: string;
  icao: string | null;
  timezone: string;
  country_code: string;
  region: string;
}

export interface SearchCandidate {
  name: string;
  lat: number;
  lon: number;
  grid: string;
  icao: string | null;
  timezone: string;
  country_code: string;
  region: string;
  match_type: string;
}

export interface ThemePack {
  id: string;
  name: string;
  source: string;
  ops_room: boolean;
  radius: number;
  radius_btn: number;
  waterfall: string[];
  css: Record<string, string>;
}

export interface HFStation {
  id: string;
  callsign: string;
  name: string;
  region: string;
  service: string;
  freq_hz: number;
  alt_freqs_hz: number[];
  mode: string;
  bw_hz: number;
  signal_profile: "wefax" | "rtty" | "fireball" | "wwv";
  lat: number;
  lon: number;
  status: string;
  notes: string;
}

export interface CommsContact {
  callsign: string;
  mode: string;
  freq_hz: number;
  status: string;
  tone: string;
}

export interface PwsConfig {
  enabled: boolean;
  mode: "ecowitt_push" | "ambient_cloud" | "wu_pws" | "custom_json";
  station_name: string;
  prefer_local_surface: boolean;
  ambient_api_key: string;
  ambient_app_key: string;
  ambient_mac: string;
  wu_station_id: string;
  wu_api_key: string;
  custom_url: string;
  poll_interval_s: number;
}

export interface MapLayerFlags {
  radar: boolean;
  isobars: boolean;
  wind_barbs: boolean;
  sat_ir: boolean;
  grayline: boolean;
  fronts: boolean;
  metar_pins: boolean;
  buoys?: boolean;
  hf_rx?: boolean;
  offline_map?: boolean;
}

export interface AppConfig {
  callsign: string;
  theme_id: string;
  units: UnitSystem;
  forecast_model: string;
  active_location_id: string;
  locations: SavedLocation[];
  pws: PwsConfig;
  radio: {
    mode: string;
    rig_model: string;
    rigctld_host: string;
    rigctld_port: number;
    active_station_id: string;
    vfo_a_hz: number;
    vfo_b_hz: number;
    rig_mode: string;
    filter_hz: number;
  };
  map_layers: MapLayerFlags;
}

export interface BootstrapPayload {
  config: AppConfig;
  active_location: SavedLocation;
  themes: ThemePack[];
  active_theme: ThemePack;
  stations: HFStation[];
  comms_contacts: CommsContact[];
  pws_latest: PwsReading | null;
}

export interface PwsReading {
  source: string;
  station_name: string;
  received_at: string;
  temp_c: number | null;
  temp_f: number | null;
  dewp_c: number | null;
  dewp_f: number | null;
  humidity: number | null;
  baro_hpa: number | null;
  baro_inhg: number | null;
  wind_kt: number | null;
  gust_kt: number | null;
  wind_dir_deg: number | null;
  rain_rate_mm_hr?: number | null;
  daily_rain_mm?: number | null;
  solar_wm2?: number | null;
  uv?: number | null;
  indoor_temp_f?: number | null;
  indoor_humidity?: number | null;
}

export interface MetarData {
  icao: string;
  name: string;
  lat: number | null;
  lon: number | null;
  obs_time: string | null;
  raw_metar: string;
  raw_taf: string;
  temp_c: number | null;
  temp_f: number | null;
  dewp_c: number | null;
  dewp_f: number | null;
  baro_hpa: number | null;
  altim_inhg: number | null;
  wind_dir_deg: number | null;
  wind_dir_card: string;
  wind_kt: number | null;
  gust_kt: number | null;
  ceiling_ft: number | null;
  cloud_cover: string;
  visibility_sm: number | null;
  flight_cat: string;
  wx_string: string;
}

export interface WeatherAlert {
  id: string;
  event: string;
  severity: string;
  urgency: string;
  headline: string;
  description: string;
  instruction: string;
  area?: string;
  onset?: string;
  expires?: string;
  sender: string;
  source: string;
}

export interface HourlyPoint {
  offset_h: number;
  time: string;
  temp_c: number | null;
  temp_f: number | null;
  dewp_c: number | null;
  dewp_f: number | null;
  humidity: number | null;
  precip_prob: number | null;
  precip_mm: number | null;
  snowfall_cm: number | null;
  pressure_hpa: number | null;
  cloud_cover: number | null;
  visibility_sm: number | null;
  wind_kmh: number | null;
  wind_kt: number | null;
  gust_kmh: number | null;
  gust_kt: number | null;
  wind_dir_deg: number | null;
  wind_dir_card: string;
  uv_index: number | null;
  weather_code: number;
  condition: string;
  condition_abbr: string;
}

export interface Grid48Row {
  label: string;
  time: string;
  temp_f: number | null;
  temp_c: number | null;
  wind_dir_card: string;
  wind_kt: number | null;
  wind_kmh: number | null;
  precip_prob: number | null;
  condition_abbr: string;
  condition: string;
}

export interface DailyPoint {
  date: string;
  weather_code: number;
  condition: string;
  condition_abbr: string;
  temp_max_c: number | null;
  temp_min_c: number | null;
  temp_max_f: number | null;
  temp_min_f: number | null;
  precip_prob_max: number | null;
  precip_sum_mm: number | null;
  snowfall_sum_cm: number | null;
  wind_max_kt: number | null;
  gust_max_kt: number | null;
  wind_dir_card: string;
  sunrise: string;
  sunset: string;
  uv_max: number | null;
}

export interface FeedHealth {
  origin: string;
  state: "fresh" | "stale" | "unavailable" | "unsupported";
  received_at: string | null;
  observed_at: string | null;
  expires_at: string | null;
}

export type MapProbe = Pick<SavedLocation, "lat" | "lon" | "grid">;

export interface SagerForecast {
  outlook: string;
  wind: string;
  speed: string;
  as_of: string;
}

export interface WeatherPayload {
  sager?: SagerForecast | null;
  health?: Record<string, FeedHealth>;
  fetched_at: string | null;
  location: SavedLocation;
  timezone: string;
  utc_offset_seconds: number;
  model: string;
  current: {
    temp_c: number | null;
    temp_f: number | null;
    dewp_c: number | null;
    dewp_f: number | null;
    feels_c: number | null;
    feels_f: number | null;
    humidity: number | null;
    baro_hpa: number | null;
    baro_inhg: number | null;
    baro_trend_3h: number | null;
    baro_trend_arrow: string;
    wind_dir_deg: number | null;
    wind_dir_card: string;
    wind_kt: number | null;
    wind_kmh: number | null;
    gust_kt: number | null;
    gust_kmh: number | null;
    precip_prob: number | null;
    precip_type: string;
    precip_mm: number | null;
    snowfall_cm: number | null;
    ceiling_ft: number | null;
    cloud_cover: number | null;
    cloud_cover_str: string;
    visibility_sm: number | null;
    visibility_km: number | null;
    condition: string;
    condition_abbr: string;
    flight_cat: string;
    is_day: boolean;
    sunrise: string;
    sunset: string;
    sources: Record<string, string>;
  };
  metar: MetarData | null;
  pws: PwsReading | null;
  aqi: {
    us_aqi: number | null;
    pm2_5: number | null;
    pm10: number | null;
    ozone: number | null;
    dust: number | null;
  } | null;
  alerts: WeatherAlert[];
  hourly: HourlyPoint[];
  grid_48h: Grid48Row[];
  daily: DailyPoint[];
}

export interface SpaceWeatherPayload {
  fetched_at: string | null;
  health?: Record<string, FeedHealth>;
  sfi: number | null;
  sunspots: number | null;
  kp: number | null;
  a_index: number | null;
  xray_flux: number | null;
  xray_class: string;
  xray_state: string;
  solar_wind_kms: number | null;
  imf_bz_nt: number | null;
  imf_bt_nt: number | null;
  scales: {
    R: string;
    S: string;
    G: string;
    R_text: string;
    S_text: string;
    G_text: string;
  };
  kp_history: { time: string; kp: number; a: number | null }[];
  xray_series: { time: string; flux: number }[];
  kp_delta_3h?: number | null;
  xray_peak_6h?: number | null;
  xray_peak_class?: string;
  storm_alerts?: {
    code: string;
    level: "warn" | "err";
    title: string;
    detail: string;
  }[];
  vhf_status?: {
    six_m_es: string;
    aurora: string;
    aurora_tone: "ok" | "warn" | "err";
    detail: string;
  };
  muf_24h?: {
    offset_h: number;
    utc_hour: number;
    solar_el_deg: number;
    fof2_mhz: number;
    muf_mhz: number;
  }[];
  propagation: {
    solar_elevation_deg: number;
    is_day: boolean;
    is_grayline: boolean;
    fof2_mhz: number | null;
    muf_mhz: number | null;
    bands: {
      band: string;
      freq_mhz: number;
      now: string;
      tone: "ok" | "warn" | "err";
      day: string;
      day_tone: "ok" | "warn" | "err";
      night: string;
      night_tone: "ok" | "warn" | "err";
    }[];
  };
}

export type MapModel = "auto" | "gfs" | "hrrr" | "rrfs";
export type MapObservations = Partial<Pick<SynopticPayload, "metar_pins" | "buoy_pins" | "hf_rx_pins" | "rainviewer">>;

export interface SynopticPayload {
  fetched_at: string;
  center: { lat: number; lon: number };
  bounds: { lat_min: number; lat_max: number; lon_min: number; lon_max: number };
  grid_resolution?: string;
  grid_points?: number;
  isobar_step_hpa?: number;
  data_source?: string;
  gfs_cycle?: string;
  gfs_cycle_short?: string;
  forecast_hour?: number;
  valid_time?: string;
  available_fhrs?: number[];
  cached_fhrs?: number[];
  model_tier?: string;
  model?: Exclude<MapModel, "auto">;
  viewport_zoom?: number;
  rrfs_cached_fhrs?: number[];
  rrfs_available_fhrs?: number[];
  hrrr_warming?: boolean;
  hrrr_available_fhrs?: number[];
  hrrr_cached_fhrs?: number[];
  hrrr_cycle?: string;
  hrrr_status?: Record<string, unknown>;
  qth_forecast?: {
    lat: number;
    lon: number;
    pressure_hpa: number;
    pressure_inhg: number;
    temp_c: number;
    temp_f: number;
    wind_kt: number | null;
    wind_kmh: number | null;
    wind_dir_deg: number;
    wind_dir_card: string;
    valid_time?: string;
    fhr?: number;
    source?: string;
  } | null;
  grid_state?: "fresh" | "stale" | "partial" | "unavailable";
  pressure_range: { min_hpa: number | null; max_hpa: number | null };
  isobars: { hpa: number; lines: number[][][] }[];
  centers: { type: "H" | "L"; lat: number; lon: number; hpa: number }[];
  fronts: { type: "cold" | "warm"; coordinates: number[][] }[];
  wind_barbs: {
    lat: number;
    lon: number;
    speed_kt: number;
    dir_deg: number;
    pressure_hpa: number;
    temp_c: number;
    temp_f: number | null;
  }[];
  metar_pins: {
    icao: string;
    name: string;
    lat: number;
    lon: number;
    temp_c: number | null;
    temp_f: number | null;
    wind_kt: number | null;
    wind_dir: number | null;
    wind_dir_card?: string;
    flt_cat: string;
    raw: string;
  }[];
  buoy_pins?: MarineBuoy[];
  hf_rx_pins?: HfRxMapPin[];
  rainviewer: {
    host: string;
    radar: { time: number; path: string; kind: string; tile_url: string }[];
    satellite: { time: number; path: string; tile_url: string }[];
    nexrad_hd_tile_url?: string;
  };
  grayline: {
    subsolar: { lat: number; lon: number };
    terminator_line: number[][];
    night_polygon: number[][];
  };
}

export interface WxGridV2Info {
  version: number;
  wire_b64: string;
  raw_bytes: number;
  compressed_bytes: number;
  wire_bytes?: number;
  crc32_hex: string;
  tx_time_s_4kbps: number;
  tx_time_s_1200bps: number;
  compression_ratio: number;
  tier_bytes: {
    header_obs: number;
    forecast_48h: number;
    synoptic_grid: number;
    alerts?: number;
  };
  grid_dims: [number, number];
}

export interface WxGridV2Decoded {
  version: number;
  crc_ok: boolean;
  crc32_hex: string;
  wire_bytes: number;
  raw_bytes: number;
  qth: {
    lat: number;
    lon: number;
    grid: string;
    icao: string;
    timestamp: number;
  };
  current: Record<string, unknown>;
  space_weather: Record<string, unknown>;
  alerts?: { severity: string; event: string; expires: number }[];
  forecast_48h: {
    label: string;
    temp_c: number | null;
    wind_kt: number;
    wind_dir_card: string;
    precip_prob: number | null;
    cond_abbr: string;
  }[];
  synoptic: {
    bounds: { lat_min: number; lat_max: number; lon_min: number; lon_max: number };
    ny: number;
    nx: number;
    lats: number[];
    lons: number[];
    pressure_hpa: number[][];
    temp_c: number[][];
    wind_kt: number[][];
    wind_dir_deg: number[][];
    centers: { type: "H" | "L"; lat: number; lon: number; hpa: number }[];
  } | null;
}

export interface WxBundlePayload {
  bundle: Record<string, unknown>;
  metrics: {
    pretty_bytes: number;
    compact_json_bytes: number;
    zlib_bytes: number;
    fireball_l4_est_bytes: number;
    effective_ratio: number;
    zlib_ratio: number;
    hf_tx_time_s_4kbps: number;
    codec_label: string;
  };
  v2_binary?: WxGridV2Info | null;
}

export interface BulletinItem {
  id: string;
  title: string;
  timestamp: string;
  from: string;
  body: string;
}

export interface MarineBuoy {
  station_id: string;
  lat: number;
  lon: number;
  distance_km?: number;
  distance_nm?: number;
  obs_time?: string | null;
  wind_dir_deg?: number | null;
  wind_dir_card?: string;
  wind_kt?: number | null;
  gust_kt?: number | null;
  wave_m?: number | null;
  wave_ft?: number | null;
  dom_period_s?: number | null;
  pressure_hpa?: number | null;
  air_temp_c?: number | null;
  air_temp_f?: number | null;
  water_temp_c?: number | null;
  water_temp_f?: number | null;
}

export interface MarineTidePrediction {
  time_utc: string;
  height_ft: number;
  height_m: number;
  type: "H" | "L";
}

export interface MarinePayload {
  available: boolean;
  wave_health?: FeedHealth;
  fetched_at?: string | null;
  current?: {
    wave_m: number | null;
    wave_ft: number | null;
    wave_period_s?: number | null;
    wave_dir_deg?: number | null;
    wave_dir_card?: string;
    swell_m: number | null;
    swell_ft: number | null;
    swell_period_s: number | null;
    swell_dir_deg: number | null;
    swell_dir_card: string;
    wind_wave_m?: number | null;
    wind_wave_ft?: number | null;
    sst_c: number | null;
    sst_f: number | null;
    beaufort?: { force: number; label: string };
    douglas?: { code: number | null; label: string };
  } | null;
  safety?: {
    rating: "GO" | "CAUTION" | "NO-GO" | string;
    tone: "ok" | "warn" | "err";
    summary: string;
    reasons: string[];
  } | null;
  nearest_buoy?: MarineBuoy | null;
  buoys?: MarineBuoy[];
  tides?: {
    station_id: string;
    station_name: string;
    distance_km: number;
    datum: string;
    predictions: MarineTidePrediction[];
    next_tide?: MarineTidePrediction | null;
  } | null;
  hourly_48h?: {
    offset_h: number;
    time: string;
    wave_m: number | null;
    wave_ft: number | null;
    wave_period_s: number | null;
    swell_m: number | null;
    swell_ft: number | null;
    swell_period_s: number | null;
    wind_wave_m: number | null;
    sst_c: number | null;
    sst_f: number | null;
  }[];
}

export interface HfRxPacketRecord {
  id: string;
  from_callsign: string;
  station_name: string;
  received_at: string;
  origin?: "import" | "simulation" | "local_gfs" | "local_weather" | "legacy";
  freq_hz: number | null;
  mode: string;
  snr_db: number | null;
  wire_b64: string;
  wire_bytes: number;
  raw_bytes: number;
  crc32_hex: string;
  qth: { lat: number; lon: number; grid: string; icao: string; timestamp?: number };
  summary?: {
    temp_c?: number | null;
    temp_f?: number | null;
    baro_hpa?: number | null;
    wind_kt?: number | null;
    wind_dir_card?: string;
    condition?: string;
    grid_dims?: [number, number];
    has_marine?: boolean;
  };
}

export interface HfRxMapPin {
  packet_id: string;
  callsign: string;
  name: string;
  grid: string;
  lat: number;
  lon: number;
  temp_c: number | null;
  temp_f: number | null;
  wind_kt: number | null;
  wind_dir_deg: number | null;
  wind_dir_card: string;
  baro_hpa: number | null;
  condition: string;
  received_at: string;
  crc32_hex: string;
}

export interface HfRxMeta {
  active: boolean;
  packet_id: string;
  from_callsign: string;
  received_at: string;
  origin?: "import" | "simulation" | "local_gfs" | "local_weather" | "legacy";
  freq_hz: number | null;
  mode: string;
  snr_db: number | null;
  wire_bytes: number;
  crc32_hex: string;
}

export interface ForecastRun {
  cycle_utc: string;
  cached_fhrs: number[];
}

export interface OfflineReadiness {
  gfs_runs?: ForecastRun[];
  hrrr_runs?: ForecastRun[];
  gfs_cycle_utc?: string | null;
  hrrr_cycle_utc?: string | null;
  gfs_cached_fhrs: number[];
  gfs_cache_mb: number;
  hrrr_cached_fhrs: number[];
  hrrr_cache_mb: number;
  hf_rx_packets: number;
  winlink_cached_products: number;
  total_cache_mb: number;
  ready_score_pct: number;
  summary: string;
}

export interface WinlinkCatalogItem {
  id: string;
  category: string;
  region: string;
  title: string;
  summary: string;
  cached: boolean;
  cached_at: string | null;
}

export interface WinlinkProductPayload {
  ok: boolean;
  id: string;
  title: string;
  region: string;
  category: string;
  source_url?: string;
  fetched_at?: string;
  from_cache?: boolean;
  stale?: boolean;
  error?: string;
  raw_bytes?: number;
  zlib_bytes?: number;
  compression_ratio?: number;
  tx_time_s_4kbps?: number;
  tx_time_s_2400bps?: number;
  tx_time_s_1200bps?: number;
  body?: string;
}

export interface RouteWaypoint {
  name?: string;
  lat: number;
  lon: number;
}

export interface RoutePreset {
  id: string;
  label: string;
  description: string;
  default_speed_kt: number;
  waypoints: RouteWaypoint[];
}

export interface RouteWeatherPayload {
  offline_fallback?: boolean;
  cycle_label?: string;
  used_fhrs?: number[];
  summary: {
    total_nm: number;
    total_km: number;
    total_hours: number;
    speed_kt: number;
    departure_utc: string;
    arrival_utc: string;
    coverage_start_utc?: string;
    coverage_end_utc?: string;
    max_wind_kt: number;
    max_beaufort: number;
    min_pressure_hpa: number;
    max_pressure_hpa: number;
    avg_headwind_kt: number;
    hazard_level: "ok" | "warn" | "err";
    hazard_summary: string;
    bounds: { lat_min: number; lat_max: number; lon_min: number; lon_max: number };
  };
  legs: {
    index: number;
    from_name: string;
    to_name: string;
    distance_nm: number;
    distance_km: number;
    bearing_deg: number;
    bearing_card: string;
    eta_start_h: number;
    eta_end_h: number;
    max_wind_kt: number;
    hazard_level: "ok" | "warn" | "err";
  }[];
  points: {
    index: number;
    name: string;
    is_waypoint: boolean;
    lat: number;
    lon: number;
    cumulative_nm: number;
    eta_h: number;
    eta_utc: string;
    forecast_utc?: string;
    fhr: number;
    course_deg: number;
    pressure_hpa: number;
    temp_c: number;
    temp_f: number;
    wind_kt: number;
    wind_dir_deg: number;
    wind_dir_card: string;
    beaufort: number;
    headwind_kt: number;
    crosswind_kt: number;
    point_of_sail: string;
    hazard_level: "ok" | "warn" | "err";
  }[];
}

// Only the weather views can display an in-progress report. Packet builders,
// mail, briefings and radio tools still require the complete DashboardPayload.
export type StationReport = Pick<DashboardPayload, "location" | "weather">;
export type WeatherSnapshot = StationReport & Partial<DashboardPayload>;

export interface DashboardPayload {
  location: SavedLocation;
  weather: WeatherPayload;
  space_weather: SpaceWeatherPayload;
  synoptic: SynopticPayload | null;
  marine?: MarinePayload | null;
  wx_bundle: WxBundlePayload;
  bulletins: BulletinItem[];
  hf_rx_meta?: HfRxMeta | null;
  hf_rx_packets?: HfRxPacketRecord[];
  offline_readiness?: OfflineReadiness | null;
  system: {
    cpu_pct: number;
    mem_mb: number;
    latency_ms: number;
  };
}
