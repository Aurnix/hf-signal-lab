export type UnitSystem = "imperial" | "metric" | "aviation";
export type AppMode = "weather" | "comms" | "space" | "pws";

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
  wind_kt: number;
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
  precip_prob: number;
  precip_mm: number;
  snowfall_cm: number;
  pressure_hpa: number | null;
  cloud_cover: number;
  visibility_sm: number | null;
  wind_kmh: number | null;
  wind_kt: number | null;
  gust_kmh: number | null;
  gust_kt: number | null;
  wind_dir_deg: number | null;
  wind_dir_card: string;
  uv_index: number;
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
  precip_prob: number;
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
  precip_prob_max: number;
  precip_sum_mm: number;
  snowfall_sum_cm: number;
  wind_max_kt: number | null;
  gust_max_kt: number | null;
  wind_dir_card: string;
  sunrise: string;
  sunset: string;
  uv_max: number;
}

export interface WeatherPayload {
  fetched_at: string;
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
    wind_kt: number;
    wind_kmh: number;
    gust_kt: number | null;
    gust_kmh: number | null;
    precip_prob: number;
    precip_type: string;
    precip_mm: number;
    snowfall_cm: number;
    ceiling_ft: number | null;
    cloud_cover: number;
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
  fetched_at: string;
  sfi: number;
  sunspots: number;
  kp: number;
  a_index: number;
  xray_flux: number;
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
  kp_history: { time: string; kp: number; a: number }[];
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
    fof2_mhz: number;
    muf_mhz: number;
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
  hrrr_warming?: boolean;
  hrrr_status?: Record<string, unknown>;
  qth_forecast?: {
    lat: number;
    lon: number;
    pressure_hpa: number;
    pressure_inhg: number;
    temp_c: number;
    temp_f: number;
    wind_kt: number;
    wind_kmh: number;
    wind_dir_deg: number;
    wind_dir_card: string;
    valid_time?: string;
    fhr?: number;
    source?: string;
  } | null;
  pressure_range: { min_hpa: number; max_hpa: number };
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
    wind_kt: number;
    wind_dir: number;
    flt_cat: string;
    raw: string;
  }[];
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
    precip_prob: number;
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

export interface DashboardPayload {
  location: SavedLocation;
  weather: WeatherPayload;
  space_weather: SpaceWeatherPayload;
  synoptic: SynopticPayload | null;
  wx_bundle: WxBundlePayload;
  bulletins: BulletinItem[];
  system: {
    cpu_pct: number;
    mem_mb: number;
    latency_ms: number;
  };
}
