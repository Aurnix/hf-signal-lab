import React, { useMemo, useState } from "react";
import { fmtTemp, fmtWind } from "../api";
import type {
  DailyPoint,
  DashboardPayload,
  Grid48Row,
  HourlyPoint,
  UnitSystem,
} from "../types";

interface Props {
  dashboard: DashboardPayload | null;
  units: UnitSystem;
  forecastModel?: string;
  onChangeModel?: (model: string) => void;
}

type ChartTab = "24h" | "48h" | "wind" | "precip" | "7day";

interface AxisScale {
  min: number;
  max: number;
  step: number;
  ticks: number[];
}

const W = 560;
const H = 152;
const padL = 36;
const padR = 40;
const padT = 14;
const padB = 22;
const plotInsetX = 8;
const plotW = W - padL - padR;
const innerPlotW = plotW - plotInsetX * 2;
const plotH = H - padT - padB;
const baseY = padT + plotH;

const EMPTY_HOURLY: HourlyPoint[] = [];
const EMPTY_GRID48: Grid48Row[] = [];
const EMPTY_DAILY: DailyPoint[] = [];

function finiteOr(v: number | null | undefined, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function niceScale(
  rawMin: number,
  rawMax: number,
  intervals: number,
  allowedSteps: number[],
  clampZeroMin = false
): AxisScale {
  const safeIntervals = Math.max(1, Math.floor(intervals));
  const fallbackStep = allowedSteps[0] > 0 ? allowedSteps[0] : 1;
  const safeMin = Number.isFinite(rawMin) ? rawMin : 0;
  const safeMaxRaw = Number.isFinite(rawMax) ? rawMax : safeMin + fallbackStep * safeIntervals;
  const safeMax = safeMaxRaw >= safeMin ? safeMaxRaw : safeMin + fallbackStep;
  const span = Math.max(safeMax - safeMin, fallbackStep * 0.5);

  if (clampZeroMin) {
    const posMax = Math.max(0, safeMax);
    let step = allowedSteps[allowedSteps.length - 1] || fallbackStep;
    for (const s of allowedSteps) {
      if (s <= 0) continue;
      if (s * safeIntervals >= Math.max(posMax * 1.12, s * safeIntervals * 0.35)) {
        step = s;
        break;
      }
    }
    while (step * safeIntervals < posMax && step < 1e9) {
      step = step * 2;
    }
    const ticks = Array.from({ length: safeIntervals + 1 }, (_, i) =>
      Number((i * step).toFixed(2))
    );
    return { min: 0, max: Math.max(step * safeIntervals, fallbackStep), step, ticks };
  }

  let chosenStep = allowedSteps[allowedSteps.length - 1] || fallbackStep;
  let lo = 0;
  for (const s of allowedSteps) {
    if (s <= 0) continue;
    const total = s * safeIntervals;
    if (total < span + s * 0.35) continue;
    const mid = (safeMin + safeMax) / 2;
    let candidateLo = Math.floor((mid - total / 2) / s) * s;
    if (candidateLo > safeMin - s * 0.15) candidateLo -= s;
    if (candidateLo + total < safeMax + s * 0.15) continue;
    chosenStep = s;
    lo = candidateLo;
    break;
  }

  if (chosenStep <= 0) chosenStep = fallbackStep;
  if (lo + chosenStep * safeIntervals < safeMax) {
    lo = Math.floor(safeMin / chosenStep) * chosenStep;
    let guard = 0;
    while (lo + chosenStep * safeIntervals < safeMax && guard < 40) {
      chosenStep = chosenStep * 2;
      lo = Math.floor(safeMin / chosenStep) * chosenStep;
      guard += 1;
    }
  }

  const hi = lo + chosenStep * safeIntervals;
  const ticks = Array.from({ length: safeIntervals + 1 }, (_, i) =>
    Number((lo + i * chosenStep).toFixed(2))
  );
  return { min: lo, max: hi > lo ? hi : lo + fallbackStep, step: chosenStep, ticks };
}

function parseStrictHourOfDay(iso: string | undefined): number | null {
  if (typeof iso !== "string" || iso.length < 16 || iso[13] !== ":") return null;
  const hh = Number(iso.slice(11, 13));
  const mm = Number(iso.slice(14, 16));
  if (!Number.isFinite(hh) || !Number.isFinite(mm)) return null;
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
  return hh + mm / 60;
}

function parseHourOfDay(iso: string | undefined, fallback: number): number {
  const parsed = parseStrictHourOfDay(iso);
  return parsed !== null ? parsed : fallback;
}

function circularHourDist(a: number, b: number): number {
  const d = (((a - b) % 24) + 24) % 24;
  return Math.min(d, 24 - d);
}

function fmtIsoHHMM(iso: string | undefined, fallback = "—"): string {
  return typeof iso === "string" && iso.length >= 16 ? iso.slice(11, 16) : fallback;
}

function fmtIsoMMDD(iso: string | undefined, fallback = ""): string {
  return typeof iso === "string" && iso.length >= 10 ? iso.slice(5, 10) : fallback;
}

function formatTickVal(v: number): string {
  if (!Number.isFinite(v)) return "0";
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}

function buildLinePath(xs: number[], ys: number[]): string {
  let d = "";
  for (let i = 0; i < xs.length && i < ys.length; i++) {
    const x = xs[i];
    const y = ys[i];
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    d += `${d.length === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
    if (i < xs.length - 1) d += " ";
  }
  return d.trim();
}

function buildAreaPath(xs: number[], ys: number[]): string {
  if (!xs.length || !ys.length) return "";
  const line = buildLinePath(xs, ys);
  if (!line) return "";
  const lastX = xs[xs.length - 1];
  const firstX = xs[0];
  if (!Number.isFinite(lastX) || !Number.isFinite(firstX)) return "";
  return `${line} L${lastX.toFixed(1)},${baseY.toFixed(1)} L${firstX.toFixed(
    1
  )},${baseY.toFixed(1)} Z`;
}

export const MeteogramPanel: React.FC<Props> = ({
  dashboard,
  units,
  forecastModel,
  onChangeModel,
}) => {
  const [tab, setTab] = useState<ChartTab>("24h");
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const hourly = dashboard?.weather.hourly ?? EMPTY_HOURLY;
  const grid48 = dashboard?.weather.grid_48h ?? EMPTY_GRID48;
  const daily = dashboard?.weather.daily ?? EMPTY_DAILY;
  const cur = dashboard?.weather.current;

  const slice: HourlyPoint[] = useMemo(
    () => (tab === "48h" ? hourly.slice(0, 48) : hourly.slice(0, 24)),
    [hourly, tab]
  );

  const parsedSunrise = useMemo(
    () => parseStrictHourOfDay(cur?.sunrise),
    [cur?.sunrise]
  );
  const parsedSunset = useMemo(
    () => parseStrictHourOfDay(cur?.sunset),
    [cur?.sunset]
  );
  const sunriseH = parsedSunrise ?? 6.5;
  const sunsetH = parsedSunset ?? 18.5;

  const series = useMemo(() => {
    const temps: number[] = [];
    const dewps: number[] = [];
    const baros: number[] = [];
    const winds: number[] = [];
    const gusts: number[] = [];
    const rainMms: number[] = [];
    const snowCms: number[] = [];
    const pops: number[] = [];
    let totalRain24 = 0;
    let totalSnow24 = 0;

    for (let i = 0; i < slice.length; i++) {
      const p = slice[i];
      const temp =
        units === "imperial"
          ? finiteOr(p?.temp_f, 32)
          : finiteOr(p?.temp_c, 0);
      const dewp =
        units === "imperial"
          ? finiteOr(p?.dewp_f, 25)
          : finiteOr(p?.dewp_c, -2);
      const baro = finiteOr(p?.pressure_hpa, 1013);
      const wind =
        units === "metric"
          ? finiteOr(p?.wind_kmh, 0)
          : finiteOr(p?.wind_kt, 0);
      const gust =
        units === "metric"
          ? finiteOr(p?.gust_kmh, 0)
          : finiteOr(p?.gust_kt, 0);
      const rain = Math.max(0, finiteOr(p?.precip_mm, 0));
      const snow = Math.max(0, finiteOr(p?.snowfall_cm, 0));
      const pop = clamp(finiteOr(p?.precip_prob, 0), 0, 100);

      temps.push(temp);
      dewps.push(dewp);
      baros.push(baro);
      winds.push(wind);
      gusts.push(gust);
      rainMms.push(rain);
      snowCms.push(snow);
      pops.push(pop);
      totalRain24 += rain;
      totalSnow24 += snow;
    }

    return {
      temps,
      dewps,
      baros,
      winds,
      gusts,
      rainMms,
      snowCms,
      pops,
      totalRain24,
      totalSnow24,
    };
  }, [slice, units]);

  const { tempScale, baroScale, windScale, precipScale } = useMemo(() => {
    const tempScale = slice.length
      ? niceScale(
          Math.min(...series.temps, ...series.dewps),
          Math.max(...series.temps, ...series.dewps),
          4,
          units === "imperial" ? [5, 10, 15, 20, 25] : [2, 5, 10, 15]
        )
      : niceScale(20, 80, 4, [5, 10, 15, 20]);

    const baroScale = slice.length
      ? niceScale(
          Math.min(...series.baros),
          Math.max(...series.baros),
          4,
          [2, 4, 5, 8, 10]
        )
      : niceScale(1004, 1024, 4, [4, 5, 8, 10]);

    const windScale = niceScale(
      0,
      slice.length ? Math.max(...series.gusts, ...series.winds, 8) : 20,
      4,
      [2, 5, 10, 15, 20, 25],
      true
    );

    const precipScale = niceScale(
      0,
      slice.length ? Math.max(...series.rainMms, ...series.snowCms, 1.5) : 4,
      4,
      [0.5, 1, 2, 5, 10, 20, 50],
      true
    );

    return { tempScale, baroScale, windScale, precipScale };
  }, [slice.length, series, units]);

  const chart = useMemo(() => {
    const n = slice.length;
    const xs = Array.from({ length: n }, (_, i) =>
      padL + plotInsetX + (n > 1 ? (i / (n - 1)) * innerPlotW : innerPlotW / 2)
    );

    const tempSpan = Math.max(1, tempScale.max - tempScale.min);
    const baroSpan = Math.max(1, baroScale.max - baroScale.min);
    const windSpan = Math.max(1, windScale.max);
    const precipSpan = Math.max(0.5, precipScale.max);

    const yTemp = (v: number) =>
      padT + plotH - ((finiteOr(v, tempScale.min) - tempScale.min) / tempSpan) * plotH;
    const yBaro = (v: number) =>
      padT + plotH - ((finiteOr(v, baroScale.min) - baroScale.min) / baroSpan) * plotH;
    const yWind = (v: number) =>
      padT + plotH - (finiteOr(v, 0) / windSpan) * plotH;
    const yPrecip = (v: number) =>
      padT + plotH - (finiteOr(v, 0) / precipSpan) * plotH;
    const yPop = (v: number) =>
      padT + plotH - (clamp(finiteOr(v, 0), 0, 100) / 100) * plotH;

    const tempYs = series.temps.map(yTemp);
    const dewpYs = series.dewps.map(yTemp);
    const baroYs = series.baros.map(yBaro);
    const windYs = series.winds.map(yWind);
    const gustYs = series.gusts.map(yWind);
    const popYs = series.pops.map(yPop);

    const popBarW = Math.max(2.5, innerPlotW / Math.max(1, n) - 2);
    const tempPopBars = series.pops.map((pop, i) => {
      const h = (pop / 100) * plotH * 0.58;
      return {
        x: xs[i] - popBarW / 2,
        y: baseY - h,
        w: popBarW,
        h,
      };
    });

    const slotW = Math.max(4, innerPlotW / Math.max(1, n) - 2);
    const precipBars = slice.map((_, i) => {
      const rainVal = series.rainMms[i];
      const snowVal = series.snowCms[i];
      const rainH = rainVal > 0 ? Math.max(2, baseY - yPrecip(rainVal)) : 0;
      const snowH = snowVal > 0 ? Math.max(2, baseY - yPrecip(snowVal)) : 0;
      const hasBoth = rainVal > 0 && snowVal > 0;
      const barW = hasBoth ? Math.max(2, slotW * 0.48) : slotW * 0.72;
      return {
        rain:
          rainVal > 0
            ? {
                x: hasBoth ? xs[i] - barW - 0.5 : xs[i] - barW / 2,
                y: baseY - rainH,
                w: barW,
                h: rainH,
              }
            : null,
        snow:
          snowVal > 0
            ? {
                x: hasBoth ? xs[i] + 0.5 : xs[i] - barW / 2,
                y: baseY - snowH,
                w: barW,
                h: snowH,
              }
            : null,
      };
    });

    const tickStep = tab === "48h" ? 8 : 4;
    const xTicks: { idx: number; x: number; label: string }[] = [];
    for (let i = 0; i < n; i++) {
      if (i % tickStep === 0 || i === n - 1) {
        xTicks.push({ idx: i, x: xs[i], label: fmtIsoHHMM(slice[i]?.time, "") });
      }
    }

    return {
      xs,
      tempYs,
      dewpYs,
      baroYs,
      windYs,
      gustYs,
      popYs,
      tempAreaPath: buildAreaPath(xs, tempYs),
      tempLinePath: buildLinePath(xs, tempYs),
      dewpLinePath: buildLinePath(xs, dewpYs),
      baroLinePath: buildLinePath(xs, baroYs),
      windAreaPath: buildAreaPath(xs, windYs),
      windLinePath: buildLinePath(xs, windYs),
      gustLinePath: buildLinePath(xs, gustYs),
      popAreaPath: buildAreaPath(xs, popYs),
      popLinePath: buildLinePath(xs, popYs),
      tempPopBars,
      precipBars,
      xTicks,
    };
  }, [slice, series, tempScale, baroScale, windScale, precipScale, tab]);

  // Daylight / twilight / nighttime vertical background shading bands + sunrise/sunset markers
  const { dayNightBands, solarMarkers } = useMemo(() => {
    const n = slice.length;
    if (!n) return { dayNightBands: [], solarMarkers: [] };
    const bands: { x: number; w: number; kind: "night" | "twilight" | "day" }[] = [];
    const markers: { x: number; kind: "sunrise" | "sunset"; label: string }[] = [];
    const { xs } = chart;
    const solarDistinct = Math.abs(sunriseH - sunsetH) > 0.01;
    const crossesMidnight = sunriseH > sunsetH;
    const sunriseLabel = fmtIsoHHMM(cur?.sunrise, "SR");
    const sunsetLabel = fmtIsoHHMM(cur?.sunset, "SS");
    const fallbackKind: "day" | "night" = cur?.is_day ? "day" : "night";

    for (let i = 0; i < n; i++) {
      const h = parseHourOfDay(slice[i]?.time, i % 24);
      const xLeft = i === 0 ? padL : (xs[i - 1] + xs[i]) / 2;
      const xRight = i === n - 1 ? W - padR : (xs[i] + xs[i + 1]) / 2;

      let kind: "night" | "twilight" | "day";
      if (!solarDistinct) {
        kind = fallbackKind;
      } else {
        const nearSunrise = circularHourDist(h, sunriseH) <= 0.6;
        const nearSunset = circularHourDist(h, sunsetH) <= 0.6;
        if (nearSunrise || nearSunset) {
          kind = "twilight";
        } else if (
          crossesMidnight ? h > sunriseH || h < sunsetH : h > sunriseH && h < sunsetH
        ) {
          kind = "day";
        } else {
          kind = "night";
        }
      }

      if (Number.isFinite(xLeft) && Number.isFinite(xRight)) {
        const prev = bands[bands.length - 1];
        if (prev && prev.kind === kind) {
          prev.w = Math.max(0, xRight - prev.x);
        } else {
          bands.push({ x: xLeft, w: Math.max(0, xRight - xLeft), kind });
        }
      }

      if (i > 0 && solarDistinct) {
        const prevH = parseHourOfDay(slice[i - 1]?.time, (i - 1) % 24);
        const delta = (((h - prevH) % 24) + 24) % 24;
        if (delta > 0 && delta <= 6) {
          if (parsedSunrise !== null) {
            const srOff = (((parsedSunrise - prevH) % 24) + 24) % 24;
            if (srOff > 0 && srOff <= delta) {
              const frac = srOff / delta;
              const mx = xs[i - 1] + frac * (xs[i] - xs[i - 1]);
              if (Number.isFinite(mx)) {
                markers.push({ x: mx, kind: "sunrise", label: sunriseLabel });
              }
            }
          }
          if (parsedSunset !== null) {
            const ssOff = (((parsedSunset - prevH) % 24) + 24) % 24;
            if (ssOff > 0 && ssOff <= delta) {
              const frac = ssOff / delta;
              const mx = xs[i - 1] + frac * (xs[i] - xs[i - 1]);
              if (Number.isFinite(mx)) {
                markers.push({ x: mx, kind: "sunset", label: sunsetLabel });
              }
            }
          }
        }
      }
    }

    return { dayNightBands: bands, solarMarkers: markers };
  }, [
    slice,
    chart,
    sunriseH,
    sunsetH,
    parsedSunrise,
    parsedSunset,
    cur?.sunrise,
    cur?.sunset,
    cur?.is_day,
  ]);

  const { totalRain24, totalSnow24 } = series;

  const validHoverIdx =
    hoverIdx != null && hoverIdx >= 0 && hoverIdx < slice.length ? hoverIdx : null;
  const hovered = validHoverIdx != null ? slice[validHoverIdx] : null;
  const hoverX = validHoverIdx != null ? chart.xs[validHoverIdx] : null;
  const hoverPct =
    hoverX != null && Number.isFinite(hoverX) ? (hoverX / W) * 100 : 50;

  return (
    <div className="panel" style={{ flex: 0.94 }}>
      <div className="panel-head">
        <span>METEOGRAM &amp; 48H FORECAST GRID</span>
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          {onChangeModel && (
            <label
              className="model-picker-wrap"
              title="Switch NWP Forecast Model (Open-Meteo)"
            >
              <span className="model-picker-label">NWP</span>
              <select
                className="chrome-select model-select"
                value={forecastModel || "best_match"}
                onChange={(e) => onChangeModel(e.target.value)}
                aria-label="NWP Forecast Model"
              >
                <option value="best_match">Best Match</option>
                <option value="gfs_seamless">GFS</option>
                <option value="ecmwf_ifs025">ECMWF</option>
              </select>
            </label>
          )}
          <div className="bracket-bar">
            {(["24h", "48h", "wind", "precip", "7day"] as ChartTab[]).map((t) => (
              <button
                key={t}
                className={`bracket-btn ${tab === t ? "active" : ""}`}
                onClick={() => {
                  setTab(t);
                  setHoverIdx(null);
                }}
              >
                [{t.toUpperCase()}]
              </button>
            ))}
          </div>
        </div>
      </div>

      <div
        className="panel-body tight"
        style={{
          display: "grid",
          gridTemplateColumns: tab === "7day" ? "1fr" : "1.58fr 1fr",
          gap: 8,
          overflow: "hidden",
        }}
      >
        {tab === "7day" ? (
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(7, minmax(0, 1fr))",
              gap: 6,
              alignItems: "stretch",
            }}
          >
            {daily.map((d) => {
              const dt = new Date(d.date + "T12:00:00");
              const dayName = Number.isNaN(dt.getTime())
                ? "DAY"
                : dt
                    .toLocaleDateString("en-US", { weekday: "short" })
                    .toUpperCase();
              return (
                <div
                  key={d.date}
                  style={{
                    background: "var(--panel-alt)",
                    border: "1px solid var(--border)",
                    borderRadius: "var(--radius-btn)",
                    padding: "6px 7px",
                    display: "flex",
                    flexDirection: "column",
                    justifyContent: "space-between",
                    gap: 4,
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                    }}
                  >
                    <strong style={{ color: "var(--text-value)" }}>{dayName}</strong>
                    <span style={{ fontSize: 10, color: "var(--text-mute)" }}>
                      {d.date.slice(5)}
                    </span>
                  </div>
                  <div
                    style={{ fontSize: 11, color: "var(--accent)", fontWeight: 700 }}
                  >
                    {d.condition_abbr}
                  </div>
                  <div style={{ fontSize: 10, color: "var(--text-soft)" }}>
                    {d.condition}
                  </div>
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      fontWeight: 700,
                    }}
                  >
                    <span style={{ color: "var(--warn)" }}>
                      {fmtTemp(d.temp_max_f, d.temp_max_c, units)}
                    </span>
                    <span style={{ color: "var(--text-dim)" }}>
                      {fmtTemp(d.temp_min_f, d.temp_min_c, units)}
                    </span>
                  </div>
                  <div style={{ fontSize: 10, color: "var(--text-dim)" }}>
                    POP {d.precip_prob_max}% · {d.wind_dir_card}{" "}
                    {Math.round(d.wind_max_kt ?? 0)}kt
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <>
            {/* Interactive SVG Meteogram */}
            <div
              style={{
                position: "relative",
                display: "flex",
                flexDirection: "column",
                minHeight: 0,
              }}
            >
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  fontSize: 10,
                  color: "var(--text-dim)",
                  marginBottom: 2,
                  gap: 6,
                  minHeight: 15,
                }}
              >
                {tab === "wind" ? (
                  <span>
                    <strong style={{ color: "var(--accent)" }}>━ Wind</strong>{" "}
                    <strong style={{ color: "var(--warn)" }}>┄ Gusts</strong> (
                    {units === "metric" ? "km/h" : "kt"})
                  </span>
                ) : tab === "precip" ? (
                  <span>
                    <strong style={{ color: "#38bdf8" }}>▮ Rain mm</strong>{" "}
                    <strong style={{ color: "#c4b5fd" }}>▮ Snow cm</strong>{" "}
                    <strong style={{ color: "var(--accent)" }}>━ POP%</strong>
                  </span>
                ) : (
                  <span>
                    <strong style={{ color: "var(--warn)" }}>━ Temp</strong>{" "}
                    <strong style={{ color: "var(--ok)" }}>┄ Dewpt</strong>{" "}
                    <strong style={{ color: "var(--accent)" }}>━ Baro</strong>{" "}
                    <strong style={{ color: "rgba(56,189,248,0.75)" }}>
                      ▮ POP%
                    </strong>
                  </span>
                )}

                {hovered ? (
                  <span
                    style={{
                      color: "var(--text-value)",
                      fontWeight: 700,
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                    }}
                  >
                    {fmtIsoHHMM(hovered.time)} ·{" "}
                    {fmtTemp(hovered.temp_f, hovered.temp_c, units)} ·{" "}
                    {hovered.pressure_hpa != null && Number.isFinite(hovered.pressure_hpa)
                      ? hovered.pressure_hpa.toFixed(1)
                      : "—"}{" "}
                    hPa · POP {Math.round(finiteOr(hovered.precip_prob, 0))}%
                  </span>
                ) : tab === "precip" ? (
                  <span style={{ color: "var(--text-soft)", fontSize: 9.5 }}>
                    24H Σ {totalRain24.toFixed(1)}mm · Snow{" "}
                    {totalSnow24.toFixed(1)}cm
                  </span>
                ) : (
                  <span style={{ color: "var(--text-mute)", fontSize: 9.5 }}>
                    ☀ {fmtIsoHHMM(cur?.sunrise)}–{fmtIsoHHMM(cur?.sunset)}
                  </span>
                )}
              </div>

              <div style={{ position: "relative", flex: 1, minHeight: 0 }}>
                <svg
                  viewBox={`0 0 ${W} ${H}`}
                  style={{ width: "100%", height: "100%", display: "block" }}
                  onMouseLeave={() => setHoverIdx(null)}
                  onMouseMove={(e) => {
                    if (!slice.length) return;
                    const rect = e.currentTarget.getBoundingClientRect();
                    if (rect.width <= 0) return;
                    const rx = ((e.clientX - rect.left) / rect.width) * W;
                    const frac = clamp(
                      (rx - (padL + plotInsetX)) / Math.max(1, innerPlotW),
                      0,
                      1
                    );
                    setHoverIdx(Math.round(frac * (slice.length - 1)));
                  }}
                >
                  <defs>
                    <linearGradient id="meteoTempGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="var(--warn)" stopOpacity="0.25" />
                      <stop offset="100%" stopColor="var(--warn)" stopOpacity="0.01" />
                    </linearGradient>
                    <linearGradient id="meteoWindGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.24" />
                      <stop offset="100%" stopColor="var(--accent)" stopOpacity="0.01" />
                    </linearGradient>
                    <linearGradient id="meteoPopGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.18" />
                      <stop offset="100%" stopColor="var(--accent)" stopOpacity="0.01" />
                    </linearGradient>
                  </defs>

                  {/* Daylight / Twilight / Nighttime vertical shading bands */}
                  {dayNightBands.map((b, idx) => (
                    <rect
                      key={idx}
                      x={b.x}
                      y={padT}
                      width={b.w}
                      height={plotH}
                      fill={
                        b.kind === "night"
                          ? "rgba(2, 6, 16, 0.36)"
                          : b.kind === "twilight"
                          ? "rgba(245, 158, 11, 0.085)"
                          : "rgba(255, 236, 185, 0.038)"
                      }
                    />
                  ))}

                  {/* Sunrise / Sunset vertical markers */}
                  {solarMarkers.map((m, idx) => (
                    <g key={idx}>
                      <line
                        x1={m.x}
                        x2={m.x}
                        y1={padT}
                        y2={baseY}
                        stroke={
                          m.kind === "sunrise"
                            ? "rgba(251, 191, 36, 0.45)"
                            : "rgba(167, 139, 250, 0.45)"
                        }
                        strokeWidth="1"
                        strokeDasharray="2 2"
                      />
                      <text
                        x={m.x + 2.5}
                        y={padT + 8.5}
                        fill={
                          m.kind === "sunrise"
                            ? "rgba(251, 191, 36, 0.85)"
                            : "rgba(196, 181, 253, 0.85)"
                        }
                        fontSize="7.5"
                        fontWeight="700"
                      >
                        {m.kind === "sunrise" ? "☀↑" : "☀↓"}
                      </text>
                    </g>
                  ))}

                  {/* Plot frame subtle left/right/bottom axes */}
                  <line
                    x1={padL}
                    x2={padL}
                    y1={padT}
                    y2={baseY}
                    stroke="var(--border)"
                    strokeWidth="0.9"
                    opacity={0.75}
                  />
                  <line
                    x1={W - padR}
                    x2={W - padR}
                    y1={padT}
                    y2={baseY}
                    stroke="var(--border)"
                    strokeWidth="0.9"
                    opacity={0.75}
                  />
                  <line
                    x1={padL}
                    x2={W - padR}
                    y1={baseY}
                    y2={baseY}
                    stroke="var(--border)"
                    strokeWidth="0.9"
                    opacity={0.85}
                  />

                  {/* Clean, even horizontal gridlines & axis labels */}
                  {[0, 1, 2, 3, 4].map((idx) => {
                    const frac = idx / 4;
                    const y = padT + frac * plotH;
                    const tickIdx = 4 - idx;
                    const leftLabel =
                      tab === "wind"
                        ? formatTickVal(windScale.ticks[tickIdx] ?? 0)
                        : tab === "precip"
                        ? formatTickVal(precipScale.ticks[tickIdx] ?? 0)
                        : `${formatTickVal(tempScale.ticks[tickIdx] ?? 0)}°`;

                    const rightLabel =
                      tab === "precip"
                        ? `${tickIdx * 25}%`
                        : tab !== "wind"
                        ? formatTickVal(baroScale.ticks[tickIdx] ?? 1013)
                        : null;

                    return (
                      <g key={idx}>
                        <line
                          x1={padL}
                          x2={W - padR}
                          y1={y}
                          y2={y}
                          stroke="rgba(140,165,195,0.16)"
                          strokeDasharray={idx === 4 ? undefined : "2 3"}
                        />
                        <text
                          x={padL - 4}
                          y={y + 3}
                          textAnchor="end"
                          fill="var(--text-dim)"
                          fontSize="8.8"
                        >
                          {leftLabel}
                        </text>
                        {rightLabel != null && (
                          <text
                            x={W - padR + 4}
                            y={y + 3}
                            textAnchor="start"
                            fill="var(--accent)"
                            opacity={0.8}
                            fontSize="8.8"
                          >
                            {rightLabel}
                          </text>
                        )}
                      </g>
                    );
                  })}

                  {/* Precip % subtle background bars on Temp tabs */}
                  {(tab === "24h" || tab === "48h") &&
                    chart.tempPopBars.map((bar, i) => (
                      <rect
                        key={i}
                        x={bar.x}
                        y={bar.y}
                        width={bar.w}
                        height={bar.h}
                        rx={1}
                        fill="rgba(56, 189, 248, 0.24)"
                      />
                    ))}

                  {/* Tab-specific curves & fills */}
                  {tab === "wind" && slice.length > 0 && (
                    <>
                      {chart.windAreaPath && (
                        <path
                          d={chart.windAreaPath}
                          fill="url(#meteoWindGrad)"
                        />
                      )}
                      {chart.gustLinePath && (
                        <path
                          d={chart.gustLinePath}
                          fill="none"
                          stroke="var(--warn)"
                          strokeWidth="1.5"
                          strokeDasharray="3 2"
                        />
                      )}
                      {chart.windLinePath && (
                        <path
                          d={chart.windLinePath}
                          fill="none"
                          stroke="var(--accent)"
                          strokeWidth="2.1"
                        />
                      )}
                    </>
                  )}

                  {tab === "precip" && slice.length > 0 && (
                    <>
                      {chart.popAreaPath && (
                        <path
                          d={chart.popAreaPath}
                          fill="url(#meteoPopGrad)"
                        />
                      )}
                      {chart.precipBars.map((bar, i) => {
                        if (!bar.rain && !bar.snow) return null;
                        return (
                          <g key={i}>
                            {bar.rain && (
                              <rect
                                x={bar.rain.x}
                                y={bar.rain.y}
                                width={bar.rain.w}
                                height={bar.rain.h}
                                rx={1}
                                fill="rgba(56, 189, 248, 0.8)"
                              />
                            )}
                            {bar.snow && (
                              <rect
                                x={bar.snow.x}
                                y={bar.snow.y}
                                width={bar.snow.w}
                                height={bar.snow.h}
                                rx={1}
                                fill="rgba(196, 181, 253, 0.9)"
                                stroke="rgba(224, 242, 254, 0.85)"
                                strokeWidth="0.6"
                              />
                            )}
                          </g>
                        );
                      })}
                      {chart.popLinePath && (
                        <path
                          d={chart.popLinePath}
                          fill="none"
                          stroke="var(--accent)"
                          strokeWidth="1.9"
                        />
                      )}
                    </>
                  )}

                  {(tab === "24h" || tab === "48h") && slice.length > 0 && (
                    <>
                      {chart.tempAreaPath && (
                        <path
                          d={chart.tempAreaPath}
                          fill="url(#meteoTempGrad)"
                        />
                      )}
                      {chart.baroLinePath && (
                        <path
                          d={chart.baroLinePath}
                          fill="none"
                          stroke="var(--accent)"
                          strokeWidth="1.5"
                          opacity={0.9}
                        />
                      )}
                      {chart.dewpLinePath && (
                        <path
                          d={chart.dewpLinePath}
                          fill="none"
                          stroke="var(--ok)"
                          strokeWidth="1.2"
                          strokeDasharray="3 3"
                          opacity={0.85}
                        />
                      )}
                      {chart.tempLinePath && (
                        <path
                          d={chart.tempLinePath}
                          fill="none"
                          stroke="var(--warn)"
                          strokeWidth="2.1"
                        />
                      )}
                    </>
                  )}

                  {/* X-axis time ticks */}
                  {chart.xTicks.map((tick) => (
                    <text
                      key={tick.idx}
                      x={tick.x}
                      y={H - 5}
                      textAnchor="middle"
                      fill="var(--text-dim)"
                      fontSize="8.8"
                    >
                      {tick.label}
                    </text>
                  ))}

                  {/* NOW vertical anchor line at offset 0 */}
                  {chart.xs.length > 0 && Number.isFinite(chart.xs[0]) && (
                    <g>
                      <line
                        x1={chart.xs[0]}
                        x2={chart.xs[0]}
                        y1={padT}
                        y2={baseY}
                        stroke="var(--ok)"
                        strokeWidth="1"
                        strokeDasharray="2 2"
                        opacity={0.75}
                      />
                      <text
                        x={chart.xs[0] + 3}
                        y={padT + 8.5}
                        fill="var(--ok)"
                        fontSize="8"
                        fontWeight="700"
                      >
                        NOW
                      </text>
                    </g>
                  )}

                  {/* Hover Crosshair & Value Dots */}
                  {validHoverIdx != null && hoverX != null && Number.isFinite(hoverX) && (
                    <g>
                      <line
                        x1={hoverX}
                        x2={hoverX}
                        y1={padT}
                        y2={baseY}
                        stroke="var(--text-value)"
                        strokeWidth="1"
                        strokeDasharray="2 2"
                        opacity={0.75}
                      />
                      {tab === "wind" ? (
                        <>
                          <circle
                            cx={hoverX}
                            cy={chart.gustYs[validHoverIdx]}
                            r={2.8}
                            fill="var(--warn)"
                            stroke="var(--bg)"
                          />
                          <circle
                            cx={hoverX}
                            cy={chart.windYs[validHoverIdx]}
                            r={3.5}
                            fill="var(--accent)"
                            stroke="var(--bg)"
                          />
                        </>
                      ) : tab === "precip" ? (
                        <circle
                          cx={hoverX}
                          cy={chart.popYs[validHoverIdx]}
                          r={3.5}
                          fill="var(--accent)"
                          stroke="var(--bg)"
                        />
                      ) : (
                        <>
                          <circle
                            cx={hoverX}
                            cy={chart.dewpYs[validHoverIdx]}
                            r={2.6}
                            fill="var(--ok)"
                            stroke="var(--bg)"
                          />
                          <circle
                            cx={hoverX}
                            cy={chart.baroYs[validHoverIdx]}
                            r={2.6}
                            fill="var(--accent)"
                            stroke="var(--bg)"
                          />
                          <circle
                            cx={hoverX}
                            cy={chart.tempYs[validHoverIdx]}
                            r={3.5}
                            fill="var(--warn)"
                            stroke="var(--bg)"
                          />
                        </>
                      )}
                    </g>
                  )}
                </svg>

                {/* Rich Floating Hover Tooltip */}
                {hovered && (
                  <div
                    className="meteo-tooltip"
                    style={
                      hoverPct > 55
                        ? { left: 42, top: 6 }
                        : { right: 44, top: 6 }
                    }
                  >
                    <div className="meteo-tip-head">
                      <span>
                        {fmtIsoMMDD(hovered.time)} {fmtIsoHHMM(hovered.time)}
                      </span>
                      <span style={{ color: "var(--accent)" }}>
                        {hovered.condition_abbr}
                      </span>
                    </div>
                    <div className="meteo-tip-grid">
                      <span>
                        T/D{" "}
                        <strong>
                          {fmtTemp(hovered.temp_f, hovered.temp_c, units)}/
                          {fmtTemp(hovered.dewp_f, hovered.dewp_c, units)}
                        </strong>
                      </span>
                      <span>
                        WIND{" "}
                        <strong>
                          {fmtWind(
                            hovered.wind_dir_card,
                            hovered.wind_kt,
                            hovered.gust_kt,
                            hovered.wind_kmh,
                            hovered.gust_kmh,
                            units
                          )}
                        </strong>
                      </span>
                      <span>
                        RAIN{" "}
                        <strong>{finiteOr(hovered.precip_mm, 0).toFixed(1)}mm</strong>
                        {finiteOr(hovered.snowfall_cm, 0) > 0
                          ? ` · SN ${finiteOr(hovered.snowfall_cm, 0).toFixed(1)}cm`
                          : ""}
                      </span>
                      <span>
                        RH{" "}
                        <strong>
                          {hovered.humidity != null && Number.isFinite(hovered.humidity)
                            ? `${Math.round(hovered.humidity)}%`
                            : "—"}
                        </strong>{" "}
                        · CLD <strong>{Math.round(finiteOr(hovered.cloud_cover, 0))}%</strong>{" "}
                        · UV <strong>{finiteOr(hovered.uv_index, 0).toFixed(1)}</strong>
                      </span>
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* 48H Outlook Forecast Grid Table (+06h .. +48h) */}
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                minHeight: 0,
                borderLeft: "1px solid var(--border)",
                paddingLeft: 8,
              }}
            >
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  fontSize: 9.5,
                  fontWeight: 700,
                  letterSpacing: "0.06em",
                  color: "var(--text-head)",
                  marginBottom: 3,
                  flexShrink: 0,
                }}
              >
                <span>48H OUTLOOK</span>
                <span style={{ color: "var(--text-dim)", fontWeight: 600 }}>
                  +06h..+48h (6H)
                </span>
              </div>
              <div style={{ overflowY: "auto", flex: 1, minHeight: 0 }}>
                <table
                  style={{
                    width: "100%",
                    borderCollapse: "collapse",
                    fontSize: 10.5,
                  }}
                >
                  <thead>
                    <tr
                      style={{
                        color: "var(--text-dim)",
                        borderBottom: "1px solid var(--border)",
                      }}
                    >
                      <th style={{ textAlign: "left", paddingBottom: 3 }}>
                        STEP
                      </th>
                      <th style={{ textAlign: "right", paddingBottom: 3 }}>
                        TEMP
                      </th>
                      <th style={{ textAlign: "right", paddingBottom: 3 }}>
                        WIND
                      </th>
                      <th style={{ textAlign: "right", paddingBottom: 3 }}>
                        POP
                      </th>
                      <th style={{ textAlign: "right", paddingBottom: 3 }}>
                        WX
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {grid48.map((r) => (
                      <tr
                        key={r.label}
                        style={{
                          borderBottom: "1px dashed rgba(255,255,255,0.05)",
                        }}
                      >
                        <td
                          style={{
                            padding: "2.5px 0",
                            color: "var(--text-soft)",
                            fontWeight: 700,
                          }}
                        >
                          {r.label}
                        </td>
                        <td
                          style={{
                            textAlign: "right",
                            color: "var(--text-value)",
                            fontWeight: 600,
                          }}
                        >
                          {fmtTemp(r.temp_f, r.temp_c, units)}
                        </td>
                        <td
                          style={{
                            textAlign: "right",
                            color: "var(--text-soft)",
                          }}
                        >
                          {fmtWind(
                            r.wind_dir_card,
                            r.wind_kt,
                            null,
                            r.wind_kmh,
                            null,
                            units
                          )
                            .replace(" km/h", "")
                            .replace(" kt", "kt")}
                        </td>
                        <td
                          style={{
                            textAlign: "right",
                            color:
                              r.precip_prob >= 50
                                ? "var(--accent)"
                                : "var(--text-dim)",
                          }}
                        >
                          {r.precip_prob}%
                        </td>
                        <td
                          style={{
                            textAlign: "right",
                            fontWeight: 700,
                            color:
                              r.condition_abbr.includes("SN") ||
                              r.condition_abbr.includes("TS")
                                ? "var(--warn)"
                                : r.condition_abbr.includes("RA")
                                ? "var(--accent)"
                                : "var(--ok)",
                          }}
                          title={r.condition}
                        >
                          {r.condition_abbr}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
};
