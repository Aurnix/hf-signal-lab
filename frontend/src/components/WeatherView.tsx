import { chartTime, matchesPoint, modelRun, frameHours } from "../mapForecast";
import { Divider, WeatherLayout, type Desk } from "./WeatherLayout";
import { useWorkspaceState } from "../workspace";
import { alertStatus, feedSummary, marineSafety, packetLabel } from "../feeds";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Compass, FileText, Plus, Radio, Search, Tv, Waves, X } from "lucide-react";
import { fmtBaro, fmtFreqMHz, fmtTemp, fmtVis, fmtWind } from "../api";
import type {
  AppConfig,
  DashboardPayload,
  HfRxPacketRecord,
  HFStation,
  MapLayerFlags,
  MarineBuoy,
  MarinePayload,
  MarineTidePrediction,
  SavedLocation,
  SynopticPayload,
  UnitSystem,
  WeatherAlert,
} from "../types";
import { MeteogramPanel } from "./MeteogramPanel";
import { SynopticMap } from "./SynopticMap";

interface Props {
  desk: Desk;
  config: AppConfig;
  activeLocation: SavedLocation;
  activeStation: HFStation;
  stations: HFStation[];
  dashboard: DashboardPayload | null;
  units: UnitSystem;
  layers: MapLayerFlags;
  onLayers: (layers: MapLayerFlags) => void;
  onSavePoint: (point: { name: string; grid: string; lat: number; lon: number }) => Promise<void>;
  onSelectLocation: (locId: string) => void;
  onSelectStation: (station: HFStation) => void;
  onStepFreq: (deltaHz: number) => void;
  onChangeBw: (bwHz: number) => void;
  onChangeModel: (model: string) => void;
  onOpenLocations: () => void;
  onOpenX6100Preview: () => void;
  onInspectPayload: (title: string, content: string) => void;
  onLoadHfRxPacket?: (packetId: string) => void;
  onPackRouteWx?: (
    bounds: { lat_min: number; lat_max: number; lon_min: number; lon_max: number },
    label?: string
  ) => void;
  onOpenOffline?: () => void;
  bwHz: number;
}

function srcBadge(src: string | undefined): { label: string; cls: string } {
  if (!src) return { label: "—", cls: "" };
  if (src.startsWith("HF-RX:")) return { label: "HF-RX", cls: "pws" };
  if (src.startsWith("PWS:")) return { label: "PWS", cls: "pws" };
  if (src.startsWith("METAR:")) return { label: src.replace("METAR:", ""), cls: "metar" };
  return { label: "MODEL", cls: "" };
}

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

function alertSeverityClass(severity: string): "sev-severe" | "sev-moderate" | "sev-minor" {
  const s = (severity || "").toLowerCase();
  if (s === "extreme" || s === "severe") return "sev-severe";
  if (s === "moderate") return "sev-moderate";
  return "sev-minor";
}

function formatExpiresCountdown(expiresIso: string | undefined, nowMs: number): string | null {
  if (!expiresIso) return null;
  const expMs = Date.parse(expiresIso);
  if (!Number.isFinite(expMs)) return null;
  const diffMin = Math.round((expMs - nowMs) / 60_000);
  if (diffMin <= 0) return "expiring";
  if (diffMin < 60) return `exp in ${diffMin}m`;
  const days = Math.floor(diffMin / 1440);
  const hours = Math.floor((diffMin % 1440) / 60);
  const mins = diffMin % 60;
  if (days > 0) return `exp in ${days}d ${hours}h`;
  return `exp in ${hours}h ${mins}m`;
}

function formatModelTier(syn: SynopticPayload | null): string {
  if (!syn) return "SYNCING";
  const tier = (syn.model_tier || "").toLowerCase();
  const src = (syn.data_source || "").toLowerCase();
  if (tier.includes("hrrr") || src.includes("hrrr")) return "HRRR 3km";
  if (tier.includes("gfs") || src.includes("gfs")) return "GFS 0.25°";
  if (src.includes("open") || src.includes("meteo")) return "Open-Meteo";
  if (syn.model_tier) return syn.model_tier;
  return "Synoptic";
}

function formatSst(
  sstF: number | null | undefined,
  sstC: number | null | undefined,
  units: UnitSystem
): string {
  if (units === "imperial") {
    if (sstF != null) return `${sstF.toFixed(1)}°F`;
    if (sstC != null) return `${((sstC * 9) / 5 + 32).toFixed(1)}°F`;
    return "—";
  }
  if (sstC != null) return `${sstC.toFixed(1)}°C`;
  if (sstF != null) return `${(((sstF - 32) * 5) / 9).toFixed(1)}°C`;
  return "—";
}

function formatPacketTemp(pkt: HfRxPacketRecord, units: UnitSystem): string {
  const tc = pkt.summary?.temp_c;
  const tf = pkt.summary?.temp_f ?? (tc != null ? (tc * 9) / 5 + 32 : null);
  return fmtTemp(tf, tc, units);
}

function formatPacketBaro(pkt: HfRxPacketRecord, units: UnitSystem): string {
  const hpa = pkt.summary?.baro_hpa;
  const inhg = hpa != null ? hpa * 0.02953 : null;
  return fmtBaro(hpa, inhg, units);
}

function formatBuoyDistance(buoy: MarineBuoy, units: UnitSystem): string {
  if (units === "metric") {
    const km = buoy.distance_km ?? (buoy.distance_nm != null ? buoy.distance_nm * 1.852 : null);
    return km != null ? `${km.toFixed(1)} km` : "—";
  }
  const nm = buoy.distance_nm ?? (buoy.distance_km != null ? buoy.distance_km * 0.539957 : null);
  return nm != null ? `${nm.toFixed(1)} nm` : "—";
}

function formatTideTimeUtc(iso: string | undefined): string {
  if (!iso) return "—";
  const m = iso.match(/(\d{2}:\d{2})/);
  return m ? `${m[1]}Z` : iso;
}

function formatTideFullUtc(iso: string | undefined): string {
  if (!iso) return "—";
  return iso.replace("T", " ").replace(/:\d{2}Z$/, "Z");
}

function formatWaveHeight(
  ft: number | null | undefined,
  m: number | null | undefined,
  units: UnitSystem
): string {
  if (units === "metric") {
    if (m != null) return `${m.toFixed(1)} m`;
    if (ft != null) return `${(ft * 0.3048).toFixed(1)} m`;
    return "—";
  }
  if (ft != null) return `${ft.toFixed(1)} ft`;
  if (m != null) return `${(m / 0.3048).toFixed(1)} ft`;
  return "—";
}

function formatWaveSummary(
  marineCur: NonNullable<MarinePayload["current"]>,
  units: UnitSystem
): { text: string; title: string } {
  const hasWave = marineCur.wave_ft != null || marineCur.wave_m != null;
  const height = hasWave
    ? formatWaveHeight(marineCur.wave_ft, marineCur.wave_m, units)
    : formatWaveHeight(marineCur.swell_ft, marineCur.swell_m, units);
  const period = hasWave
    ? marineCur.wave_period_s ?? marineCur.swell_period_s
    : marineCur.swell_period_s ?? marineCur.wave_period_s;
  const dir = hasWave
    ? marineCur.wave_dir_card || marineCur.swell_dir_card || ""
    : marineCur.swell_dir_card || marineCur.wave_dir_card || "";

  const parts = [height];
  if (period != null) parts.push(`@ ${Math.round(period)}s`);
  if (dir) parts.push(dir);
  const core = parts.join(" ");
  const douglasLabel = marineCur.douglas?.label;
  const text = douglasLabel ? `${core} · ${douglasLabel}` : core;

  const waveLine = `Waves: ${formatWaveHeight(marineCur.wave_ft, marineCur.wave_m, units)}${
    marineCur.wave_period_s != null ? ` @ ${Math.round(marineCur.wave_period_s)}s` : ""
  }${marineCur.wave_dir_card ? ` ${marineCur.wave_dir_card}` : ""}`;
  const swellLine = `Swell: ${formatWaveHeight(marineCur.swell_ft, marineCur.swell_m, units)}${
    marineCur.swell_period_s != null ? ` @ ${Math.round(marineCur.swell_period_s)}s` : ""
  }${marineCur.swell_dir_card ? ` ${marineCur.swell_dir_card}` : ""}`;
  const windWaveLine =
    marineCur.wind_wave_ft != null || marineCur.wind_wave_m != null
      ? ` | Wind Wave: ${formatWaveHeight(marineCur.wind_wave_ft, marineCur.wind_wave_m, units)}`
      : "";
  const douglasLine = marineCur.douglas
    ? ` | Douglas ${marineCur.douglas.code ?? "—"} (${marineCur.douglas.label})`
    : "";

  return { text, title: `${waveLine} | ${swellLine}${windWaveLine}${douglasLine}` };
}

function getNextTide(
  tides: MarinePayload["tides"],
  nowMs: number
): MarineTidePrediction | null {
  if (!tides) return null;
  if (tides.next_tide) return tides.next_tide;
  const preds = tides.predictions ?? [];
  for (const p of preds) {
    const t = Date.parse(p.time_utc);
    if (Number.isFinite(t) && t >= nowMs - 60_000) return p;
  }
  return preds[0] ?? null;
}

function safetyPillTone(
  safety: NonNullable<MarinePayload["safety"]>
): "ok" | "warn" | "err" {
  if (safety.tone === "ok" || safety.tone === "warn" || safety.tone === "err") {
    return safety.tone;
  }
  const r = (safety.rating || "").toUpperCase();
  if (r === "NO-GO") return "err";
  if (r === "CAUTION") return "warn";
  return "ok";
}

function buildMarineInspectorText(
  marine: MarinePayload,
  location: SavedLocation,
  units: UnitSystem
): string {
  const lines: string[] = [];
  lines.push(`MARINE, BUOY & TIDE TELEMETRY — ${location.name.toUpperCase()} (${location.grid})`);
  lines.push(`FETCHED: ${marine.fetched_at || "—"}`);
  lines.push("");

  if (marine.safety) {
    lines.push(`SAFETY RATING: ${marine.safety.rating}`);
    if (marine.safety.summary) lines.push(`SUMMARY: ${marine.safety.summary}`);
    if (marine.safety.reasons?.length) {
      lines.push("FACTORS:");
      for (const r of marine.safety.reasons) lines.push(`  - ${r}`);
    }
    lines.push("");
  }

  const mc = marine.current;
  if (mc) {
    lines.push("CURRENT SEA STATE");
    lines.push(
      `  Waves:     ${formatWaveHeight(mc.wave_ft, mc.wave_m, units)}${
        mc.wave_period_s != null ? ` @ ${mc.wave_period_s}s` : ""
      }${mc.wave_dir_card ? ` ${mc.wave_dir_card}` : ""}`
    );
    lines.push(
      `  Swell:     ${formatWaveHeight(mc.swell_ft, mc.swell_m, units)}${
        mc.swell_period_s != null ? ` @ ${mc.swell_period_s}s` : ""
      }${mc.swell_dir_card ? ` ${mc.swell_dir_card}` : ""}`
    );
    lines.push(
      `  Wind Wave: ${formatWaveHeight(mc.wind_wave_ft, mc.wind_wave_m, units)}`
    );
    lines.push(`  SST:       ${formatSst(mc.sst_f, mc.sst_c, units)}`);
    lines.push(
      `  Beaufort:  ${mc.beaufort ? `BF ${mc.beaufort.force} (${mc.beaufort.label})` : "—"}`
    );
    lines.push(
      `  Douglas:   ${
        mc.douglas ? `${mc.douglas.code ?? "—"} (${mc.douglas.label})` : "—"
      }`
    );
    lines.push("");
  }

  const buoys = marine.buoys?.length
    ? marine.buoys
    : marine.nearest_buoy
    ? [marine.nearest_buoy]
    : [];
  if (buoys.length) {
    lines.push(`OFFSHORE NDBC BUOYS (${buoys.length})`);
    for (const b of buoys) {
      const wind =
        b.wind_kt != null
          ? `${b.wind_dir_card || ""} ${Math.round(b.wind_kt)}${
              b.gust_kt != null ? ` G${Math.round(b.gust_kt)}` : ""
            } kt`.trim()
          : "—";
      const wave =
        b.wave_ft != null || b.wave_m != null
          ? `${formatWaveHeight(b.wave_ft, b.wave_m, units)}${
              b.dom_period_s != null ? ` @ ${Math.round(b.dom_period_s)}s` : ""
            }`
          : "—";
      const wtmp =
        b.water_temp_f != null || b.water_temp_c != null
          ? formatSst(b.water_temp_f, b.water_temp_c, units)
          : "—";
      const pres = b.pressure_hpa != null ? `${b.pressure_hpa.toFixed(1)} hPa` : "—";
      lines.push(
        `  ${b.station_id.padEnd(7)} ${formatBuoyDistance(b, units).padStart(8)}  WIND ${wind.padEnd(12)}  WAVE ${wave.padEnd(14)}  SST ${wtmp.padEnd(7)}  ${pres}${
          b.obs_time ? `  (${formatTideFullUtc(b.obs_time)})` : ""
        }`
      );
    }
    lines.push("");
  }

  if (marine.tides) {
    lines.push(
      `NOAA TIDES — ${marine.tides.station_name} (${marine.tides.station_id}) · ${marine.tides.distance_km.toFixed(1)} km · Datum ${marine.tides.datum}`
    );
    if (marine.tides.predictions.length) {
      for (const p of marine.tides.predictions) {
        const label = p.type === "H" ? "▲ HIGH" : "▼ LOW ";
        const h =
          units === "metric"
            ? `${p.height_m.toFixed(2)} m`
            : `${p.height_ft.toFixed(2)} ft`;
        const alt =
          units === "metric"
            ? `${p.height_ft.toFixed(2)} ft`
            : `${p.height_m.toFixed(2)} m`;
        lines.push(`  ${formatTideFullUtc(p.time_utc).padEnd(18)}  ${label}  ${h.padStart(8)}  (${alt})`);
      }
    } else {
      lines.push("  (No tide predictions returned)");
    }
    lines.push("");
  }

  if (marine.hourly_48h?.length) {
    lines.push(`48H MARINE FORECAST (${marine.hourly_48h.length} PTS)`);
    for (const h of marine.hourly_48h.slice(0, 24)) {
      const wave = formatWaveHeight(h.wave_ft, h.wave_m, units);
      const swell = formatWaveHeight(h.swell_ft, h.swell_m, units);
      const per =
        h.swell_period_s != null
          ? `${Math.round(h.swell_period_s)}s`
          : h.wave_period_s != null
          ? `${Math.round(h.wave_period_s)}s`
          : "—";
      const sst = formatSst(h.sst_f, h.sst_c, units);
      lines.push(
        `  +${String(h.offset_h).padStart(2, "0")}h  ${formatTideTimeUtc(h.time).padEnd(6)}  WV ${wave.padEnd(8)}  SW ${swell.padEnd(8)} @ ${per.padEnd(4)}  SST ${sst}`
      );
    }
  }

  return lines.join("\n");
}

export const WeatherView: React.FC<Props> = ({
  desk,
  config,
  activeLocation,
  activeStation,
  stations,
  dashboard,
  units,
  layers,
  onLayers,
  onSavePoint,
  onSelectLocation,
  onSelectStation,
  onStepFreq,
  onChangeBw,
  onChangeModel,
  onOpenLocations,
  onOpenX6100Preview,
  onInspectPayload,
  onLoadHfRxPacket,
  onPackRouteWx,
  onOpenOffline,
  bwHz,
}) => {
  const [leftTab, setLeftTab] = useWorkspaceState<"locations" | "stations" | "hfrx">("WeatherView.leftTab", "locations");
  const [listFilter, setListFilter] = useWorkspaceState("WeatherView.listFilter", "");
  const [chartRequest, setChartRequest] = useState<{ target: number; hour: number } | null>(null);
  const [activeFhr, setActiveFhr] = useState(0);
  const [activeSynoptic, setActiveSynoptic] = useState<SynopticPayload | null>(null);
  const [rfGain, setRfGain] = useWorkspaceState("WeatherView.rfGain", 14); // 0..18 LEDs
  const [vol, setVol] = useWorkspaceState("WeatherView.vol", 11);
  const [agc, setAgc] = useWorkspaceState("WeatherView.agc", "FAST");
  const [nrOn, setNrOn] = useWorkspaceState("WeatherView.nrOn", true);
  const [nbOn, setNbOn] = useWorkspaceState("WeatherView.nbOn", false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [showListFade, setShowListFade] = useState(false);

  const listScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setActiveSynoptic(null);
  }, [activeLocation.id]);

  useEffect(() => {
    setListFilter("");
  }, [leftTab]);

  const handleForecastChange = useCallback(
    (fhr: number, synoptic: SynopticPayload | null) => {
      setActiveFhr(fhr);
      setActiveSynoptic(synoptic);
    },
    []
  );

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const updateListFade = useCallback(() => {
    const el = listScrollRef.current;
    if (!el) return;
    const hasMoreBelow = el.scrollHeight - el.scrollTop - el.clientHeight > 6;
    setShowListFade(hasMoreBelow);
  }, []);

  const cur = dashboard?.weather.current;
  const metar = dashboard?.weather.metar;
  const aqi = dashboard?.weather.aqi;
  const alertInfo = alertStatus(dashboard, nowMs);
  const viewed = dashboard?.location ?? activeLocation;
  const alerts: WeatherAlert[] = dashboard?.weather.alerts ?? [];
  const swx = dashboard?.space_weather;
  const bundle = dashboard?.wx_bundle;
  const marine = useMemo(() => dashboard?.marine
    ? { ...dashboard.marine, safety: marineSafety(dashboard, nowMs) } : null, [dashboard, nowMs]);
  const hfRxPackets = useMemo(() => dashboard?.hf_rx_packets ?? [], [dashboard?.hf_rx_packets]);
  const activeHfRxPacketId = dashboard?.hf_rx_meta?.active ? dashboard.hf_rx_meta.packet_id : null;
  const liveSyn = activeSynoptic ?? (activeFhr === 0 ? dashboard?.synoptic ?? null : null);

  useEffect(() => {
    updateListFade();
    const el = listScrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => updateListFade());
    ro.observe(el);
    return () => ro.disconnect();
  }, [
    updateListFade,
    leftTab,
    listFilter,
    config.locations.length,
    stations.length,
    hfRxPackets.length,
  ]);

  const showFilter =
    (leftTab === "locations"
      ? config.locations.length
      : leftTab === "stations"
      ? stations.length
      : hfRxPackets.length) > 5;

  const filteredLocations = useMemo(() => {
    const q = listFilter.trim().toLowerCase();
    if (!q) return config.locations;
    return config.locations.filter(
      (l) =>
        l.name.toLowerCase().includes(q) ||
        l.grid.toLowerCase().includes(q) ||
        (l.icao || "").toLowerCase().includes(q)
    );
  }, [config.locations, listFilter]);

  const filteredStations = useMemo(() => {
    const q = listFilter.trim().toLowerCase();
    if (!q) return stations;
    return stations.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.callsign.toLowerCase().includes(q) ||
        s.service.toLowerCase().includes(q) ||
        s.region.toLowerCase().includes(q)
    );
  }, [stations, listFilter]);

  const filteredHfRxPackets = useMemo(() => {
    const q = listFilter.trim().toLowerCase();
    if (!q) return hfRxPackets;
    return hfRxPackets.filter(
      (p) =>
        p.from_callsign.toLowerCase().includes(q) ||
        p.station_name.toLowerCase().includes(q) ||
        (p.qth?.grid || "").toLowerCase().includes(q) ||
        (p.crc32_hex || "").toLowerCase().includes(q)
    );
  }, [hfRxPackets, listFilter]);

  const coreBands = useMemo(
    () =>
      (swx?.propagation.bands ?? []).filter((b) =>
        ["80m", "40m", "30m", "20m", "15m", "10m"].includes(b.band)
      ),
    [swx?.propagation.bands]
  );

  // Geographically nearest HF WX station to activeLocation
  const nearestSuggestion = useMemo(() => {
    if (!stations.length) return null;
    const wxPool = stations.filter((s) => s.signal_profile !== "fireball");
    const candidates = wxPool.length ? wxPool : stations;
    let best: HFStation | null = null;
    let bestKm = Infinity;
    for (const st of candidates) {
      const d = haversineKm(activeLocation.lat, activeLocation.lon, st.lat, st.lon);
      if (d < bestKm) {
        bestKm = d;
        best = st;
      }
    }
    if (!best) return null;
    const activeKm = haversineKm(
      activeLocation.lat,
      activeLocation.lon,
      activeStation.lat,
      activeStation.lon
    );
    const shouldSuggest =
      best.id !== activeStation.id &&
      activeStation.region !== best.region &&
      activeKm > bestKm + 250;
    return {
      station: best,
      distKm: Math.round(bestKm),
      shouldSuggest,
    };
  }, [stations, activeLocation, activeStation]);

  // Live Feed / Decode Queue artifacts (payloads serialized lazily on click)
  const queueItems = useMemo(() => {
    const modelLabel = formatModelTier(liveSyn);
    const isoCount = liveSyn?.isobars.length ?? 0;
    const barbCount = liveSyn?.wind_barbs.length ?? 0;
    const centerCount = liveSyn?.centers.length ?? 0;
    const v2 = bundle?.v2_binary ?? null;
    const v2Bytes = v2 ? v2.wire_bytes ?? v2.compressed_bytes : null;
    const isHfRx = Boolean(dashboard?.hf_rx_meta?.active);
    const rxCall = dashboard?.hf_rx_meta?.from_callsign || "HF-RX";
    const displayGrid = (isHfRx && dashboard?.location?.grid) || activeLocation.grid;

    return [
      {
        name: isHfRx
          ? `HF_RX_${rxCall}_OBS.txt`
          : `METAR_${metar?.icao || activeLocation.icao || "OBS"}_OBS.txt`,
        tag: isHfRx ? "HF-RX" : metar ? "METAR" : cur?.sources.temp || "—",
        tone: isHfRx ? "warn" : "ok",
        detail: isHfRx
          ? `Decoded from ${rxCall} · ${dashboard?.location?.name || displayGrid}`
          : metar
          ? `${metar.flight_cat} · ${(metar.raw_metar || "").slice(0, 26)}…`
          : cur?.sources.temp || "No surface observation",
        getPayload: () =>
          metar
            ? `${metar.raw_metar || ""}\n\n${metar.raw_taf || "(No TAF available)"}`
            : JSON.stringify(cur ?? {}, null, 2),
      },
      {
        name: `SYNOPTIC_${displayGrid}_GRID.json`,
        tag: activeFhr > 0 ? `+${activeFhr}H` : `${isoCount} ISO`,
        tone: activeFhr > 0 ? "warn" : "info",
        detail: `${modelLabel} · ${isoCount} iso · ${barbCount}b · ${centerCount} H/L`,
        getPayload: () =>
          JSON.stringify(
            {
              forecast_hour: liveSyn?.forecast_hour ?? activeFhr,
              valid_time: liveSyn?.valid_time,
              model_tier: liveSyn?.model_tier,
              data_source: liveSyn?.data_source,
              qth_forecast: liveSyn?.qth_forecast,
              pressure_range: liveSyn?.pressure_range,
              centers: liveSyn?.centers,
              fronts: liveSyn?.fronts,
              metar_count: liveSyn?.metar_pins.length,
            },
            null,
            2
          ),
      },
      {
        name: v2 ? "WX_GRID_V2_HF.bin" : "WX_BUNDLE_V1_L4.cbor",
        tag: v2
          ? `${v2Bytes} B`
          : bundle
          ? `${bundle.metrics.effective_ratio}x`
          : "—",
        tone: "ok",
        detail: v2
          ? `CRC ${v2.crc32_hex} · ${v2.tx_time_s_4kbps}s @ MCS 6 · ${v2.grid_dims[0]}×${v2.grid_dims[1]}`
          : bundle
          ? `${bundle.metrics.fireball_l4_est_bytes} B est · TX ${bundle.metrics.hf_tx_time_s_4kbps}s`
          : "Encoding...",
        getPayload: () =>
          JSON.stringify(
            v2
              ? {
                  v1_metrics: bundle?.metrics ?? null,
                  v1_bundle: bundle?.bundle ?? null,
                  v2_binary: v2,
                }
              : bundle ?? {},
            null,
            2
          ),
      },
      {
        name: `SWPC_SOLAR_${swx?.xray_class || "XRAY"}.json`,
        tag: swx ? `SFI ${swx.sfi == null ? "—" : Math.round(swx.sfi)}` : "SYNC",
        tone: swx?.kp != null && swx.kp >= 5 ? "err" : swx?.kp != null && swx.kp >= 4 ? "warn" : "ok",
        detail: swx ? `Kp ${swx.kp ?? "—"} · MUF ${swx.propagation.muf_mhz ?? "—"} MHz` : "NOAA SWPC",
        getPayload: () => JSON.stringify(swx ?? {}, null, 2),
      },
    ];
  }, [activeFhr, activeLocation.grid, activeLocation.icao, bundle, cur, liveSyn, metar, swx]);

  const kpTone = swx?.kp == null ? "" : swx.kp >= 5 ? "err" : swx.kp >= 4 ? "warn" : "ok";
  const isSevereBaroDrop = cur?.baro_trend_3h != null && cur.baro_trend_3h <= -6.0;
  const isGaleBaroDrop =
    cur?.baro_trend_3h != null && cur.baro_trend_3h <= -3.0 && !isSevereBaroDrop;
  const nextTide = useMemo(
    () => getNextTide(marine?.tides, nowMs),
    [marine?.tides, nowMs]
  );
  const waveSummary = useMemo(
    () => (marine?.current ? formatWaveSummary(marine.current, units) : null),
    [marine?.current, units]
  );
  const handleInspectMarine = useCallback(() => {
    if (!marine) return;
    onInspectPayload(
      `MARINE, BUOYS & TIDES — ${viewed.name}`,
      buildMarineInspectorText(marine, viewed, units)
    );
  }, [viewed, marine, onInspectPayload, units]);

  return (
    <WeatherLayout desk={desk}>
      {/* LEFT RAIL: Locations / HF Stations / HF-RX + RF Controls + Decode Queue */}
      <div className="col-stack directory-rail">
        {/* Saved Locations / HF Station / HF-RX Selector */}
        <div className="panel" style={{ flex: "1.15 1 0", minHeight: 0 }}>
          <div className="panel-head">
            <div className="bracket-bar" style={{ gap: 3 }}>
              <button
                className={`bracket-btn ${leftTab === "locations" ? "active" : ""}`}
                title="QTH locations"
                aria-pressed={leftTab === "locations"}
                onClick={() => setLeftTab("locations")}
                style={{ fontSize: 9.5, padding: "2px 5px" }}
              >
                QTH
              </button>
              <button
                className={`bracket-btn ${leftTab === "stations" ? "active" : ""}`}
                title="HF stations"
                aria-pressed={leftTab === "stations"}
                onClick={() => setLeftTab("stations")}
                style={{ fontSize: 9.5, padding: "2px 5px" }}
              >
                Stations
              </button>
              <button
                className={`bracket-btn ${leftTab === "hfrx" ? "active" : ""}`}
                title="HF-RX packets"
                aria-pressed={leftTab === "hfrx"}
                onClick={() => setLeftTab("hfrx")}
                style={{
                  fontSize: 9.5,
                  padding: "2px 5px",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 3,
                }}
              >
                <span>HF-RX</span>
                {hfRxPackets.length > 0 && (
                  <span
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      justifyContent: "center",
                      minWidth: 14,
                      height: 13,
                      padding: "0 3px",
                      borderRadius: 999,
                      fontSize: 8.5,
                      fontWeight: 700,
                      lineHeight: 1,
                      background: activeHfRxPacketId ? "var(--warn)" : "var(--accent)",
                      color: "var(--bg)",
                    }}
                  >
                    {hfRxPackets.length}
                  </span>
                )}
              </button>
            </div>
            {leftTab === "locations" && (
              <button
                className="bracket-btn ok-active"
                onClick={onOpenLocations}
                title="Add any City, Maidenhead Grid, ICAO, or Coordinates (L)"
                style={{ display: "inline-flex", alignItems: "center", gap: 2 }}
              >
                <Plus size={10} />
                ADD
              </button>
            )}
            {leftTab === "hfrx" && (
              <button
                className="bracket-btn ok-active"
                onClick={() => onOpenOffline?.()}
                title="Import, inspect, or simulate off-grid HF-RX packets (O)"
                style={{ fontSize: 9.5, padding: "2px 5px" }}
              >
                Import
              </button>
            )}
          </div>

          {showFilter && (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 5,
                padding: "4px 7px",
                borderBottom: "1px solid var(--border)",
                background: "var(--bar)",
                flexShrink: 0,
              }}
            >
              <Search size={10} style={{ color: "var(--text-dim)", flexShrink: 0 }} />
              <input
                type="text"
                value={listFilter}
                onChange={(e) => setListFilter(e.target.value)}
                placeholder={
                  leftTab === "locations"
                    ? "Filter city, grid, ICAO…"
                    : leftTab === "stations"
                    ? "Filter callsign, service…"
                    : "Filter callsign, grid, CRC…"
                }
                aria-label={
                  leftTab === "locations"
                    ? "Filter locations"
                    : leftTab === "stations"
                    ? "Filter HF stations"
                    : "Filter HF-RX packets"
                }
                style={{
                  flex: 1,
                  minWidth: 0,
                  background: "transparent",
                  border: "none",
                  outline: "none",
                  color: "var(--text-value)",
                  fontFamily: "var(--font-mono)",
                  fontSize: 10,
                }}
              />
              {listFilter && (
                <button
                  type="button"
                  onClick={() => setListFilter("")}
                  title="Clear filter"
                  aria-label="Clear filter"
                  style={{
                    background: "transparent",
                    border: "none",
                    padding: 0,
                    cursor: "pointer",
                    color: "var(--text-dim)",
                    display: "inline-flex",
                    alignItems: "center",
                  }}
                >
                  <X size={10} />
                </button>
              )}
            </div>
          )}

          <div className="list-scroll-wrap">
            <div
              ref={listScrollRef}
              className="panel-body tight"
              onScroll={updateListFade}
              style={{ height: "100%" }}
            >
              {leftTab === "locations" ? (
                filteredLocations.length > 0 ? (
                  filteredLocations.map((loc) => {
                    const isActive = loc.id === activeLocation.id;
                    return (
                      <div
                        key={loc.id}
                        className={`list-row ${isActive ? "active" : ""}`}
                        onClick={() => onSelectLocation(loc.id)}
                        role="button"
                        tabIndex={0}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            onSelectLocation(loc.id);
                          }
                        }}
                        title={`${loc.name} (${loc.grid}) — click to set active QTH`}
                      >
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div
                            className="list-title"
                            style={{ display: "flex", alignItems: "center", gap: 5 }}
                          >
                            <span
                              aria-hidden="true"
                              style={{
                                width: 6,
                                height: 6,
                                borderRadius: "50%",
                                flexShrink: 0,
                                background: isActive ? "var(--ok)" : "var(--border)",
                                boxShadow: isActive ? "0 0 6px var(--ok)" : "none",
                              }}
                            />
                            <span
                              style={{
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {loc.name}
                            </span>
                          </div>
                          <div className="list-sub" style={{ paddingLeft: 11 }}>
                            {loc.grid} · {loc.icao || "AUTO-METAR"} ·{" "}
                            {loc.lat.toFixed(2)}, {loc.lon.toFixed(2)}
                          </div>
                        </div>
                        <span
                          className={`pill ${isActive ? "ok" : ""}`}
                          style={{ flexShrink: 0 }}
                        >
                          {isActive ? "ACTIVE" : "QTH"}
                        </span>
                      </div>
                    );
                  })
                ) : (
                  <div style={{ color: "var(--text-dim)", fontSize: 10, padding: "8px 6px" }}>
                    No locations match “{listFilter}”.
                  </div>
                )
              ) : leftTab === "stations" ? (
                filteredStations.length > 0 ? (
                  filteredStations.map((st) => {
                    const isActive = st.id === activeStation.id;
                    const isNearest = nearestSuggestion?.station.id === st.id;
                    return (
                      <div
                        key={st.id}
                        className={`list-row ${isActive ? "active" : ""}`}
                        onClick={() => onSelectStation(st)}
                        role="button"
                        tabIndex={0}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            onSelectStation(st);
                          }
                        }}
                        title={st.notes || `${st.name} — click to tune`}
                      >
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div
                            className="list-title"
                            style={{ display: "flex", alignItems: "center", gap: 5 }}
                          >
                            <span
                              aria-hidden="true"
                              style={{
                                width: 6,
                                height: 6,
                                borderRadius: "50%",
                                flexShrink: 0,
                                background: isActive ? "var(--ok)" : "var(--border)",
                                boxShadow: isActive ? "0 0 6px var(--ok)" : "none",
                              }}
                            />
                            <span
                              style={{
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {st.name}
                            </span>
                          </div>
                          <div className="list-sub" style={{ paddingLeft: 11 }}>
                            {(st.freq_hz / 1e6).toFixed(4)} MHz · {st.service}
                          </div>
                        </div>
                        <span
                          className={`pill ${
                            isActive
                              ? "ok"
                              : isNearest
                              ? "info"
                              : st.status === "STANDBY"
                              ? "info"
                              : ""
                          }`}
                          style={{ flexShrink: 0 }}
                        >
                          {isActive ? "ACTIVE" : isNearest ? "NEAREST" : st.status}
                        </span>
                      </div>
                    );
                  })
                ) : (
                  <div style={{ color: "var(--text-dim)", fontSize: 10, padding: "8px 6px" }}>
                    No stations match “{listFilter}”.
                  </div>
                )
              ) : filteredHfRxPackets.length > 0 ? (
                filteredHfRxPackets.map((pkt) => {
                  const isActive = activeHfRxPacketId === pkt.id;
                  const tempStr = formatPacketTemp(pkt, units);
                  const baroStr = formatPacketBaro(pkt, units);
                  return (
                    <div
                      key={pkt.id}
                      className={`list-row ${isActive ? "active" : ""}`}
                      onClick={() => onLoadHfRxPacket?.(pkt.id)}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onLoadHfRxPacket?.(pkt.id);
                        }
                      }}
                      title={`${pkt.from_callsign} · ${pkt.station_name} (${pkt.qth?.grid || "—"}) · CRC ${pkt.crc32_hex} — click to load into Weather Station`}
                    >
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div
                          className="list-title"
                          style={{ display: "flex", alignItems: "center", gap: 5 }}
                        >
                          <span
                            aria-hidden="true"
                            style={{
                              width: 6,
                              height: 6,
                              borderRadius: "50%",
                              flexShrink: 0,
                              background: isActive ? "var(--warn)" : "var(--accent)",
                              boxShadow: isActive ? "0 0 6px var(--warn)" : "none",
                            }}
                          />
                          <span
                            style={{
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {packetLabel(pkt)} · {pkt.from_callsign} · {pkt.station_name || pkt.qth?.icao || "HF-RX"}
                          </span>
                        </div>
                        <div className="list-sub" style={{ paddingLeft: 11 }}>
                          {pkt.qth?.grid || "—"} · {tempStr} · {baroStr}
                        </div>
                        <div className="list-sub" style={{ paddingLeft: 11 }}>
                          {pkt.wire_bytes} B · CRC {pkt.crc32_hex}
                        </div>
                      </div>
                      <span
                        className={`pill ${isActive ? "warn" : "info"}`}
                        style={{ flexShrink: 0 }}
                      >
                        {isActive ? "ACTIVE" : "LOAD"}
                      </span>
                    </div>
                  );
                })
              ) : (
                <div
                  style={{
                    color: "var(--text-dim)",
                    fontSize: 10,
                    padding: "10px 6px",
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "flex-start",
                    gap: 8,
                  }}
                >
                  <span>
                    {listFilter
                      ? `No HF-RX packets match “${listFilter}”.`
                      : "No off-grid HF-RX packets stored yet."}
                  </span>
                  {!listFilter && (
                    <button
                      type="button"
                      className="bracket-btn ok-active"
                      onClick={() => onOpenOffline?.()}
                      style={{ fontSize: 10, padding: "3px 8px" }}
                    >
                      Import
                    </button>
                  )}
                </div>
              )}
            </div>
            {showListFade && <div className="list-scroll-fade" aria-hidden="true" />}
          </div>
        </div>

        {/* RF & RX Controls (Simulated — Phase 2 Rigctld Ready) */}
        <div className="panel" style={{ flex: "0 0 auto" }}>
          <div className="panel-head">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
              <Radio size={11} />
              RF &amp; RX CONTROLS
            </span>
            {nearestSuggestion?.shouldSuggest ? (
              <button
                className="nearest-chip"
                onClick={() => onSelectStation(nearestSuggestion.station)}
                title={`Nearest HF WX station to ${activeLocation.name}: ${nearestSuggestion.station.name} (${nearestSuggestion.distKm} km) — click to tune`}
              >
                <Compass size={10} />
                [Tune Nearest: {nearestSuggestion.station.callsign}]
              </button>
            ) : (
              <span style={{ color: "var(--warn)", fontSize: 9.5 }}>
                {activeStation.callsign} · SIM
              </span>
            )}
          </div>
          <div
            className="panel-body tight"
            style={{ display: "flex", flexDirection: "column", gap: 5 }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 4,
              }}
            >
              <span style={{ fontSize: 15, fontWeight: 700, color: "var(--vfo)" }}>
                {fmtFreqMHz(activeStation.freq_hz)}
              </span>
              <div style={{ display: "flex", gap: 3 }}>
                <button
                  className="bracket-btn"
                  onClick={() => onStepFreq(-1000)}
                  title="-1 kHz"
                >
                  -1k
                </button>
                <button
                  className="bracket-btn"
                  onClick={() => onStepFreq(1000)}
                  title="+1 kHz"
                >
                  +1k
                </button>
              </div>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 5 }}>
              <div>
                <div
                  style={{ fontSize: 9.5, color: "var(--text-dim)", marginBottom: 2 }}
                >
                  FILTER BW
                </div>
                <select
                  className="chrome-select"
                  style={{ width: "100%" }}
                  value={bwHz}
                  onChange={(e) => onChangeBw(Number(e.target.value))}
                >
                  <option value={500}>500 Hz (CW/RTTY)</option>
                  <option value={1200}>1.2 kHz (NARROW)</option>
                  <option value={2400}>2.4 kHz (DATA)</option>
                  <option value={3000}>3.0 kHz (WIDE)</option>
                </select>
              </div>
              <div>
                <div
                  style={{ fontSize: 9.5, color: "var(--text-dim)", marginBottom: 2 }}
                >
                  AGC / DSP
                </div>
                <div style={{ display: "flex", gap: 3 }}>
                  <button
                    className="bracket-btn active"
                    style={{ flex: 1 }}
                    onClick={() =>
                      setAgc((prev) => (prev === "FAST" ? "SLOW" : prev === "SLOW" ? "MED" : "FAST"))
                    }
                  >
                    {agc}
                  </button>
                  <button
                    className={`bracket-btn ${nrOn ? "ok-active" : ""}`}
                    onClick={() => setNrOn((v) => !v)}
                  >
                    NR
                  </button>
                  <button
                    className={`bracket-btn ${nbOn ? "active" : ""}`}
                    onClick={() => setNbOn((v) => !v)}
                  >
                    NB
                  </button>
                </div>
              </div>
            </div>

            <div>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  fontSize: 10,
                  color: "var(--text-dim)",
                }}
              >
                <span>RF GAIN</span>
                <span style={{ color: "var(--text-value)" }}>
                  {Math.round((rfGain / 18) * 100)}%
                </span>
              </div>
              <div className="led-bar">
                {Array.from({ length: 18 }).map((_, i) => (
                  <div
                    key={i}
                    className={`led-cell ${i < rfGain ? "on" : ""} ${
                      i >= 15 ? "err" : i >= 12 ? "warn" : ""
                    }`}
                    onClick={() => setRfGain(i + 1)}
                  />
                ))}
              </div>
            </div>

            <div>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  fontSize: 10,
                  color: "var(--text-dim)",
                }}
              >
                <span>AF VOLUME</span>
                <span style={{ color: "var(--text-value)" }}>
                  {Math.round((vol / 18) * 100)}%
                </span>
              </div>
              <div className="led-bar">
                {Array.from({ length: 18 }).map((_, i) => (
                  <div
                    key={i}
                    className={`led-cell ${i < vol ? "on" : ""}`}
                    onClick={() => setVol(i + 1)}
                  />
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* Live Feed & Decode Queue */}
        <div className="panel" style={{ flex: "0 1 auto", maxHeight: "45%", minHeight: 0 }}>
          <div className="panel-head">
            <span>DECODE &amp; SYNC QUEUE</span>
            <span style={{ color: activeFhr > 0 ? "var(--warn)" : "var(--ok)" }}>
              {activeFhr > 0 ? `MAP +${activeFhr}H` : feedSummary(dashboard, false, nowMs)}
            </span>
          </div>
          <div className="panel-body tight">
            {queueItems.map((item) => (
              <div
                key={item.name}
                className="list-row"
                onClick={() => onInspectPayload(item.name, item.getPayload())}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onInspectPayload(item.name, item.getPayload());
                  }
                }}
                title={`${item.detail} — click to inspect raw decoded payload`}
              >
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="list-title" style={{ fontSize: 10.5 }}>
                    {item.name}
                  </div>
                  <div className="list-sub">{item.detail}</div>
                </div>
                <span className={`pill ${item.tone}`} style={{ flexShrink: 0 }}>
                  {item.tag}
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* CENTER STAGE: Interactive Synoptic Map + 24h/48h Meteogram */}
      <div className="col-stack desk-center">
        <SynopticMap
          location={
            dashboard?.hf_rx_meta?.active && dashboard.location
              ? dashboard.location
              : activeLocation
          }
          dashboard={dashboard}
          layers={layers}
          onLayers={onLayers}
          onSavePoint={onSavePoint}
          chartRequest={chartRequest}
          units={units}
          onForecastChange={handleForecastChange}
          onLoadHfRxPacket={onLoadHfRxPacket}
          onPackRouteWx={onPackRouteWx}
        />
        <Divider desk={desk} side="split" />
        <MeteogramPanel
          dashboard={dashboard}
          units={units}
          forecastModel={config.forecast_model}
          onChangeModel={onChangeModel}
          mapTime={activeFhr > 0 || chartRequest ? chartTime(liveSyn?.valid_time) : NaN}
          runTime={modelRun(liveSyn)}
          mapHours={frameHours(liveSyn)}
          requestMap={(target, hour) => setChartRequest({ target, hour })}
        />
      </div>

      {/* RIGHT RAIL: METAR/Surface Telemetry + Marine/Buoys/Tides + Space Weather + NWS Alerts & X6100 Bundle */}
      <div
        className="col-stack conditions-rail"
        style={marine?.available ? { overflowY: "auto", paddingRight: 2 } : undefined}
      >
        {/* METAR & Surface Telemetry */}
        <div
          className="panel"
          style={marine?.available ? { flex: "0 0 auto" } : { flex: 1.12, minHeight: 0 }}
        >
          <div className="panel-head">
            <span>METAR &amp; SURFACE TELEMETRY</span>
            <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
              {cur && (
                <span
                  className={`pill ${
                    cur.flight_cat === "VFR"
                      ? "ok"
                      : cur.flight_cat === "MVFR" || cur.flight_cat === "UNK"
                      ? "info"
                      : "err"
                  }`}
                >
                  {cur.flight_cat}
                </span>
              )}
              {metar && (
                <button
                  className="bracket-btn"
                  style={{
                    fontSize: 9.5,
                    padding: "1px 4px",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 2,
                  }}
                  onClick={() =>
                    onInspectPayload(
                      `METAR / TAF — ${metar.icao}`,
                      `METAR:\n${metar.raw_metar}\n\nTAF:\n${
                        metar.raw_taf || "(No TAF issued)"
                      }`
                    )
                  }
                >
                  <FileText size={9} />
                  RAW
                </button>
              )}
            </div>
          </div>
          <div className="panel-body tight">
            {activeFhr > 0 &&
              liveSyn?.qth_forecast &&
              matchesPoint(liveSyn) && liveSyn.forecast_hour === activeFhr && (
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  padding: "3px 6px",
                  marginBottom: 4,
                  borderRadius: "var(--radius-btn)",
                  background: "var(--warn-bg)",
                  border: "1px solid var(--warn)",
                  color: "var(--warn)",
                  fontSize: 9.5,
                  fontWeight: 700,
                  letterSpacing: "0.02em",
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
                title={
                  liveSyn.qth_forecast.valid_time
                    ? `Map forecast valid ${liveSyn.qth_forecast.valid_time} (${
                        liveSyn.qth_forecast.source || formatModelTier(liveSyn)
                      })`
                    : `Map +${activeFhr}h forecast at ${activeLocation.name}`
                }
              >
                <span
                  style={{
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  MAP +{activeFhr}h FCST:{" "}
                  {fmtTemp(
                    liveSyn.qth_forecast.temp_f,
                    liveSyn.qth_forecast.temp_c,
                    units
                  )}{" "}
                  ·{" "}
                  {fmtWind(
                    liveSyn.qth_forecast.wind_dir_card,
                    liveSyn.qth_forecast.wind_kt,
                    null,
                    liveSyn.qth_forecast.wind_kmh,
                    null,
                    units
                  )}{" "}
                  ·{" "}
                  {fmtBaro(
                    liveSyn.qth_forecast.pressure_hpa,
                    liveSyn.qth_forecast.pressure_inhg,
                    units
                  )}
                </span>
              </div>
            )}
            {cur ? (
              <>
                <div className="kv-row">
                  <span className="kv-label">Temp / Dewpt</span>
                  <span className="kv-val">
                    {fmtTemp(cur.temp_f, cur.temp_c, units)} /{" "}
                    {fmtTemp(cur.dewp_f, cur.dewp_c, units)}
                    <span className={`src-tag ${srcBadge(cur.sources?.temp).cls}`}>
                      {srcBadge(cur.sources?.temp).label}
                    </span>
                  </span>
                </div>
                <div className="kv-row">
                  <span className="kv-label">Feels Like / RH</span>
                  <span className="kv-val">
                    {fmtTemp(cur.feels_f, cur.feels_c, units)} · {cur.humidity ?? "—"}%
                  </span>
                </div>
                <div className="kv-row">
                  <span className="kv-label">Barometer</span>
                  <span
                    className="kv-val"
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      justifyContent: "flex-end",
                      flexWrap: "wrap",
                      gap: 3,
                    }}
                  >
                    <span style={{ color: "var(--accent)" }}>
                      {fmtBaro(cur.baro_hpa, cur.baro_inhg, units)}
                    </span>
                    <span
                      style={{
                        color: isSevereBaroDrop
                          ? "var(--err)"
                          : isGaleBaroDrop
                          ? "var(--warn)"
                          : cur.baro_trend_3h == null
                          ? "var(--text-dim)"
                          : cur.baro_trend_3h < -0.8
                          ? "var(--warn)"
                          : cur.baro_trend_3h > 0.8
                          ? "var(--ok)"
                          : "var(--text-dim)",
                        fontSize: 10.5,
                        fontWeight: isSevereBaroDrop || isGaleBaroDrop ? 700 : undefined,
                      }}
                    >
                      (
                      {cur.baro_trend_3h != null
                        ? `${cur.baro_trend_3h > 0 ? "+" : ""}${cur.baro_trend_3h}`
                        : "—"}
                      /3h {cur.baro_trend_arrow})
                    </span>
                    {isSevereBaroDrop && (
                      <span
                        className="pill err"
                        style={{
                          fontSize: 8.5,
                          padding: "0 4px",
                          lineHeight: "14px",
                          letterSpacing: "0.04em",
                        }}
                        title={`Severe rapid barometric drop (${cur.baro_trend_3h} hPa / 3h ≤ -6.0)`}
                      >
                        SEVERE DROP
                      </span>
                    )}
                    {isGaleBaroDrop && (
                      <span
                        className="pill warn"
                        style={{
                          fontSize: 8.5,
                          padding: "0 4px",
                          lineHeight: "14px",
                          letterSpacing: "0.04em",
                        }}
                        title={`Rapid barometric drop (${cur.baro_trend_3h} hPa / 3h ≤ -3.0)`}
                      >
                        GALE DROP
                      </span>
                    )}
                    <span className={`src-tag ${srcBadge(cur.sources?.baro).cls}`}>
                      {srcBadge(cur.sources?.baro).label}
                    </span>
                  </span>
                </div>
                <div className="kv-row">
                  <span className="kv-label">Wind / Gusts</span>
                  <span className="kv-val">
                    {fmtWind(
                      cur.wind_dir_card,
                      cur.wind_kt,
                      cur.gust_kt,
                      cur.wind_kmh,
                      cur.gust_kmh,
                      units
                    )}
                    <span className={`src-tag ${srcBadge(cur.sources?.wind).cls}`}>
                      {srcBadge(cur.sources?.wind).label}
                    </span>
                  </span>
                </div>
                <div className="kv-row">
                  <span className="kv-label">Precip / Type</span>
                  <span className="kv-val">
                    {cur.precip_prob == null ? "—" : `${cur.precip_prob}% (${cur.precip_type})`}
                  </span>
                </div>
                <div className="kv-row">
                  <span className="kv-label">Ceiling / Sky</span>
                  <span className="kv-val">
                    {cur.ceiling_ft != null ? `${cur.ceiling_ft.toLocaleString()} ft` : ["CLR", "SKC", "CAVOK", "FEW", "SCT"].includes(cur.cloud_cover_str) ? "UNL" : "—"} ·{" "}
                    {cur.cloud_cover_str}
                  </span>
                </div>
                <div className="kv-row">
                  <span className="kv-label">Visibility</span>
                  <span className="kv-val">
                    {fmtVis(cur.visibility_sm, cur.visibility_km, units)}
                  </span>
                </div>
                <div className="kv-row">
                  <span className="kv-label">Air Quality (US AQI)</span>
                  <span className="kv-val">
                    <span
                      style={{
                        color:
                          aqi?.us_aqi == null
                            ? "var(--text-dim)"
                            : aqi.us_aqi <= 50
                            ? "var(--ok)"
                            : aqi.us_aqi <= 100
                            ? "var(--warn)"
                            : "var(--err)",
                      }}
                    >
                      {aqi?.us_aqi ?? "—"}
                    </span>
                    <span style={{ color: "var(--text-dim)", fontSize: 10 }}>
                      PM2.5 {aqi?.pm2_5 != null ? `${aqi.pm2_5} µg` : "—"}
                    </span>
                  </span>
                </div>
                <div className="kv-row">
                  <span className="kv-label">Sunrise / Sunset</span>
                  <span className="kv-val" style={{ fontSize: 10.5 }}>
                    {cur.sunrise ? cur.sunrise.slice(11, 16) : "—"} /{" "}
                    {cur.sunset ? cur.sunset.slice(11, 16) : "—"}
                  </span>
                </div>
              </>
            ) : (
              <div style={{ color: "var(--text-dim)", padding: 12 }}>
                Fetching live METAR &amp; Open-Meteo…
              </div>
            )}
          </div>
        </div>

        {/* Marine, Offshore Buoys & NOAA Tides */}
        {marine?.available && (
          <div className="panel" style={{ flex: "0 0 auto" }}>
            <div className="panel-head" style={{ padding: "4px 8px" }}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                <Waves size={11} />
                MARINE · BUOYS · TIDES
              </span>
              <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
                {marine.safety && (
                  <span
                    className={`pill ${safetyPillTone(marine.safety)}`}
                    style={{ fontSize: 9, padding: "0 5px", lineHeight: "15px" }}
                    title={[
                      marine.safety.summary,
                      ...(marine.safety.reasons ?? []),
                    ]
                      .filter(Boolean)
                      .join("\n")}
                  >
                    {marine.safety.rating}
                  </span>
                )}
                <button
                  type="button"
                  className="bracket-btn"
                  style={{ fontSize: 9, padding: "1px 4px" }}
                  onClick={handleInspectMarine}
                  title="Inspect full 48h NOAA tide schedule, buoys, and sea state"
                >
                  [TIDES]
                </button>
              </div>
            </div>
            <div className="panel-body tight" style={{ padding: "4px 7px" }}>
              <div className="kv-row" style={{ padding: "2px 0" }}>
                <span className="kv-label" style={{ fontSize: 10.5 }}>
                  Waves / Swell
                </span>
                <span
                  className="kv-val"
                  style={{
                    fontSize: 10.5,
                    maxWidth: 185,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                  title={waveSummary?.title || "Wave & swell state"}
                >
                  {waveSummary ? waveSummary.text : "—"}
                </span>
              </div>
              <div className="kv-row" style={{ padding: "2px 0" }}>
                <span className="kv-label" style={{ fontSize: 10.5 }}>
                  Sea Surface Temp
                </span>
                <span className="kv-val" style={{ fontSize: 10.5, color: "var(--accent)" }}>
                  {marine.current
                    ? formatSst(marine.current.sst_f, marine.current.sst_c, units)
                    : "—"}
                </span>
              </div>
              <div className="kv-row" style={{ padding: "2px 0" }}>
                <span className="kv-label" style={{ fontSize: 10.5 }}>
                  Beaufort Force
                </span>
                <span className="kv-val" style={{ fontSize: 10.5 }}>
                  {marine.current?.beaufort
                    ? `BF ${marine.current.beaufort.force} · ${marine.current.beaufort.label}`
                    : "—"}
                </span>
              </div>
              <div
                className="kv-row"
                style={{ padding: "2px 0", cursor: "pointer" }}
                onClick={handleInspectMarine}
                title={
                  marine.nearest_buoy
                    ? `Click to inspect buoy ${marine.nearest_buoy.station_id} & offshore obs`
                    : "Click to inspect marine observations"
                }
              >
                <span className="kv-label" style={{ fontSize: 10.5 }}>
                  Nearest Buoy
                </span>
                <span className="kv-val" style={{ fontSize: 10.5 }}>
                  {marine.nearest_buoy
                    ? `${marine.nearest_buoy.station_id} · ${formatBuoyDistance(
                        marine.nearest_buoy,
                        units
                      )}`
                    : "—"}
                </span>
              </div>
              <div
                className="kv-row"
                style={{ padding: "2px 0", cursor: "pointer" }}
                onClick={handleInspectMarine}
                title={
                  marine.tides
                    ? `${marine.tides.station_name} (${marine.tides.station_id}) — click for full 48h schedule`
                    : "Click to inspect tide schedule"
                }
              >
                <span className="kv-label" style={{ fontSize: 10.5 }}>
                  Next NOAA Tide
                </span>
                <span className="kv-val" style={{ fontSize: 10.5 }}>
                  {nextTide ? (
                    <>
                      <span
                        style={{
                          color: nextTide.type === "H" ? "var(--accent)" : "var(--warn)",
                          fontWeight: 700,
                        }}
                      >
                        {nextTide.type === "H" ? "▲ HIGH" : "▼ LOW"}
                      </span>{" "}
                      {units === "metric"
                        ? `${nextTide.height_m.toFixed(2)} m`
                        : `${nextTide.height_ft.toFixed(2)} ft`}{" "}
                      @ {formatTideTimeUtc(nextTide.time_utc)}
                    </>
                  ) : (
                    "—"
                  )}
                </span>
              </div>
            </div>
          </div>
        )}

        {/* Space Weather & HF Propagation */}
        <div
          className="panel"
          style={marine?.available ? { flex: "0 0 auto" } : { flex: 0.94, minHeight: 0 }}
        >
          <div className="panel-head">
            <span>SPACE WEATHER &amp; HF PROP</span>
            <span className={`pill ${kpTone}`}>
              {swx ? `MUF ${swx.propagation.muf_mhz ?? "—"} MHz` : "SWPC"}
            </span>
          </div>
          <div className="panel-body tight">
            {swx ? (
              <>
                <div className="kv-row">
                  <span className="kv-label">Solar Flux / SN</span>
                  <span className="kv-val">
                    SFI <strong style={{ color: "var(--accent)" }}>{swx.sfi == null ? "—" : Math.round(swx.sfi)}</strong>{" "}
                    · SN {swx.sunspots ?? "—"}
                  </span>
                </div>
                <div className="kv-row">
                  <span className="kv-label">Geomagnetic</span>
                  <span className="kv-val">
                    <span
                      style={{
                        color:
                          swx.kp == null ? "var(--text-dim)" : swx.kp >= 5
                            ? "var(--err)"
                            : swx.kp >= 4
                            ? "var(--warn)"
                            : "var(--ok)",
                      }}
                    >
                      Kp {swx.kp ?? "—"}
                    </span>{" "}
                    · A-Idx {swx.a_index ?? "—"} · {swx.scales.G}
                  </span>
                </div>
                <div className="kv-row">
                  <span className="kv-label">X-Ray / Wind / Bz</span>
                  <span className="kv-val" style={{ fontSize: 10.5 }}>
                    <span
                      style={{
                        color:
                          (swx.xray_class || "").startsWith("M") ||
                          (swx.xray_class || "").startsWith("X")
                            ? "var(--err)"
                            : "var(--ok)",
                      }}
                    >
                      {swx.xray_class || "—"}
                    </span>
                    · {swx.solar_wind_kms ?? "—"} km/s · Bz{" "}
                    <span
                      style={{
                        color:
                          swx.imf_bz_nt != null && swx.imf_bz_nt <= -5
                            ? "var(--warn)"
                            : "var(--text-value)",
                      }}
                    >
                      {swx.imf_bz_nt ?? "—"}
                    </span>
                  </span>
                </div>

                <div className="band-grid">
                  {coreBands.map((b) => (
                    <div key={b.band} className={`band-cell ${b.tone}`}>
                      <span className="band-name">{b.band}</span>
                      <span className="band-status">{b.now}</span>
                    </div>
                  ))}
                </div>
              </>
            ) : (
              <div style={{ color: "var(--text-dim)", padding: 10 }}>
                Querying NOAA SWPC…
              </div>
            )}
          </div>
        </div>

        {/* NWS Alerts & X6100 Companion Bundle */}
        <div
          className="panel"
          style={marine?.available ? { flex: "1 0 110px", minHeight: 110 } : { flex: 0.94, minHeight: 0 }}
        >
          <div className="panel-head">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <AlertTriangle size={11} />
              NWS ALERTS &amp; X6100 BUNDLE
            </span>
            <span className={`pill ${alerts.length > 0 ? "err" : alertInfo.clear ? "ok" : "warn"}`}>
              {alertInfo.label}
            </span>
          </div>
          <div
            className="panel-body tight"
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 6,
              overflow: "hidden",
            }}
          >
            <div style={{ overflowY: "auto", flex: 1, minHeight: 0, paddingRight: 2 }}>
              {alerts.length > 0 ? (
                alerts.map((a, idx) => {
                  const sevCls = alertSeverityClass(a.severity);
                  const expLabel = formatExpiresCountdown(a.expires, nowMs);
                  const evText = (a.event || "ALERT").toUpperCase();
                  const sevText = (a.severity || "INFO").toUpperCase();
                  return (
                    <button
                      key={a.id || `${evText}-${idx}`}
                      className={`alert-pill ${sevCls}`}
                      onClick={() =>
                        onInspectPayload(
                          `${a.event} (${a.severity})`,
                          `${a.headline}\n\nAREA: ${a.area || viewed.name}\nEXPIRES: ${
                            a.expires || "—"
                          }\n\n${a.description}\n\n${a.instruction}`
                        )
                      }
                      title={`${a.headline || a.event}${
                        expLabel ? ` (${expLabel})` : ""
                      }`}
                    >
                      <div className="alert-main">
                        <span className="alert-event">{evText}</span>
                        <span className="alert-meta">
                          <span className="alert-sev">{sevText}</span>
                          {expLabel && <span className="alert-exp">· {expLabel}</span>}
                        </span>
                      </div>
                    </button>
                  );
                })
              ) : (
                <div
                  style={{
                    padding: "6px 8px",
                    borderRadius: "var(--radius-btn)",
                    background: alertInfo.clear ? "var(--ok-bg)" : "var(--warn-bg)",
                    border: "1px solid currentColor",
                    color: alertInfo.clear ? "var(--ok)" : "var(--warn)",
                    fontSize: 10.5,
                    fontWeight: 700,
                  }}
                >
                  {alertInfo.text}
                </div>
              )}
            </div>

            <div
              style={{
                borderTop: "1px solid var(--border)",
                paddingTop: 6,
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 6,
                flexShrink: 0,
              }}
            >
              <div style={{ fontSize: 10, color: "var(--text-dim)" }}>
                {bundle?.v2_binary ? `WX2 · ${bundle.v2_binary.wire_bytes ?? bundle.v2_binary.compressed_bytes} B` : "WX2 UNAVAILABLE"}
              </div>
              <button
                className="btn-primary"
                style={{
                  padding: "3px 7px",
                  fontSize: 10,
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 4,
                }}
                onClick={onOpenX6100Preview}
                title="Open 800×480 X6100 Weather UI Simulator (X)"
              >
                <Tv size={11} />
                800×480 SIM
              </button>
            </div>
          </div>
        </div>
      </div>
    </WeatherLayout>
  );
};
