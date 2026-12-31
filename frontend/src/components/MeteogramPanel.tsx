import { chartTime, nearestHour, utc, HOUR } from "../mapForecast";
import { marineSafety } from "../feeds";
import { useWorkspaceState } from "../workspace";
import React, { useEffect, useId, useMemo, useState } from "react";
import { fmtTemp, fmtWind } from "../api";
import type {
  DailyPoint,
  DashboardPayload,
  Grid48Row,
  HourlyPoint,
  MarinePayload,
  UnitSystem,
} from "../types";

interface Props {
  dashboard: DashboardPayload | null;
  units: UnitSystem;
  forecastModel?: string;
  onChangeModel?: (model: string) => void;
  mapTime: number;
  runTime: number;
  mapHours: number[];
  requestMap: (target: number, hour: number) => void;
}

type ChartTab = "24h" | "48h" | "wind" | "precip" | "baro" | "7day" | "marine";
type SpreadRisk = "none" | "dew" | "fog" | "icing";

interface AxisScale {
  min: number;
  max: number;
  step: number;
  ticks: number[];
}

interface BarRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface SpreadBand {
  x: number;
  w: number;
  risk: Exclude<SpreadRisk, "none">;
}

// Primary SVG coordinate system with generous margins so edge labels never clip
const W = 580;
const H = 168;
const padL = 48;
const padR = 48;
const padT = 18;
const padB = 22;
const plotInsetX = 14;
const plotW = W - padL - padR;
const innerPlotW = plotW - plotInsetX * 2;
const plotH = H - padT - padB;
const baseY = padT + plotH;

// Split-panel vertical layout used exclusively on the [BARO] tab
const BARO_TOP = padT;
const BARO_H = 72;
const BARO_BOTTOM = BARO_TOP + BARO_H;
const SPREAD_TOP = 109;
const SPREAD_BOTTOM = baseY;
const SPREAD_H = SPREAD_BOTTOM - SPREAD_TOP;
const SPREAD_RISK_C = 2.5;
const HPA_TO_INHG = 0.0295299831;
const M_TO_FT = 3.280839895;

type MarineHourlyRaw = NonNullable<MarinePayload["hourly_48h"]>[number] & {
  swell_wave_m?: number | null;
  swell_wave_ft?: number | null;
  swell_wave_period_s?: number | null;
  wind_wave_ft?: number | null;
  wave_dir_deg?: number | null;
  wave_dir_card?: string | null;
};

type MarineCurrentRaw = NonNullable<MarinePayload["current"]> & {
  swell_wave_m?: number | null;
  swell_wave_ft?: number | null;
  swell_wave_period_s?: number | null;
  swell_wave_dir_deg?: number | null;
  swell_wave_dir_card?: string | null;
  wind_kt?: number | null;
  gust_kt?: number | null;
};

interface MarinePoint {
  offset_h: number;
  time: string;
  utcMs: number | null;
  waveM: number | null;
  waveFt: number | null;
  waveDisp: number | null;
  swellM: number | null;
  swellFt: number | null;
  swellDisp: number | null;
  periodS: number | null;
  swellPeriodS: number | null;
  windWaveM: number | null;
  windWaveFt: number | null;
  windWaveDisp: number | null;
  sstC: number | null;
  sstF: number | null;
  waveDirCard: string;
}

interface TideMarker {
  x: number;
  type: "H" | "L";
  heightDisp: number;
  heightLabel: string;
  timeUtc: string;
  showLabel: boolean;
}

const EMPTY_HOURLY: HourlyPoint[] = [];
const EMPTY_GRID48: Grid48Row[] = [];
const EMPTY_DAILY: DailyPoint[] = [];
const EMPTY_MARINE_HOURLY: MarineHourlyRaw[] = [];

function finiteOr(v: number | null | undefined, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function hpaToInhg(hpa: number): number {
  return hpa * HPA_TO_INHG;
}

function toBaroDisplay(hpa: number, units: UnitSystem): number {
  return units === "aviation" ? hpaToInhg(hpa) : hpa;
}

function fmtBaroVal(hpa: number | null | undefined, units: UnitSystem): string {
  if (hpa == null || !Number.isFinite(hpa)) return "—";
  return units === "aviation"
    ? `${hpaToInhg(hpa).toFixed(2)} inHg`
    : `${hpa.toFixed(1)} hPa`;
}

function fmtBaroDelta(deltaHpa: number, units: UnitSystem): string {
  if (units === "aviation") {
    const d = hpaToInhg(deltaHpa);
    return `${d >= 0 ? "+" : ""}${d.toFixed(2)} inHg`;
  }
  return `${deltaHpa >= 0 ? "+" : ""}${deltaHpa.toFixed(1)} hPa`;
}

function toTempC(tempC: number | null | undefined, tempF: number | null | undefined): number | null {
  if (typeof tempC === "number" && Number.isFinite(tempC)) return tempC;
  if (typeof tempF === "number" && Number.isFinite(tempF)) return ((tempF - 32) * 5) / 9;
  return null;
}

function spreadRiskKind(spreadC: number, tempC: number | null): SpreadRisk {
  if (!Number.isFinite(spreadC) || spreadC > SPREAD_RISK_C) return "none";
  if (tempC !== null && tempC <= 1.0) return "icing";
  if (spreadC <= 1.2) return "fog";
  return "dew";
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
  const safeMaxRaw = Number.isFinite(rawMax)
    ? rawMax
    : safeMin + fallbackStep * safeIntervals;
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
      Number((i * step).toFixed(3))
    );
    return {
      min: 0,
      max: Math.max(step * safeIntervals, fallbackStep),
      step,
      ticks,
    };
  }

  let chosenStep = allowedSteps[allowedSteps.length - 1] || fallbackStep;
  let lo = 0;
  let matched = false;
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
    matched = true;
    break;
  }

  if (!matched || chosenStep <= 0) {
    chosenStep = chosenStep > 0 ? chosenStep : fallbackStep;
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
    Number((lo + i * chosenStep).toFixed(3))
  );
  return {
    min: lo,
    max: hi > lo ? hi : lo + fallbackStep,
    step: chosenStep,
    ticks,
  };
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

function formatTickVal(v: number, forceDecimals?: number): string {
  if (!Number.isFinite(v)) return "0";
  if (typeof forceDecimals === "number") return v.toFixed(forceDecimals);
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}

function formatOffsetLabel(point: HourlyPoint | undefined, idx: number): string {
  const h = point && Number.isFinite(point.offset_h) ? Math.round(point.offset_h) : idx;
  return h === 0 ? "NOW" : `+${h}h`;
}

function parseStepHour(label: string): number | null {
  const m = label.match(/\+?(\d+)/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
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

function buildAreaPath(xs: number[], ys: number[], baselineY = baseY): string {
  if (!xs.length || !ys.length) return "";
  const validIndices: number[] = [];
  for (let i = 0; i < xs.length && i < ys.length; i++) {
    if (Number.isFinite(xs[i]) && Number.isFinite(ys[i])) validIndices.push(i);
  }
  if (!validIndices.length) return "";
  const line = buildLinePath(xs, ys);
  if (!line) return "";
  const firstX = xs[validIndices[0]];
  const lastX = xs[validIndices[validIndices.length - 1]];
  return `${line} L${lastX.toFixed(1)},${baselineY.toFixed(1)} L${firstX.toFixed(
    1
  )},${baselineY.toFixed(1)} Z`;
}

function wxColor(abbr: string): string {
  const s = (abbr || "").toUpperCase();
  if (s.includes("TS")) return "var(--err)";
  if (s.includes("SN") || s.includes("BL")) return "#c4b5fd";
  if (s.includes("FG") || s.includes("BR") || s.includes("HZ")) return "var(--warn)";
  if (s.includes("RA") || s.includes("DZ") || s.includes("SH")) return "#38bdf8";
  return "var(--ok)";
}

function finiteOrNull(v: number | null | undefined): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function toHeightM(m: number | null | undefined, ft: number | null | undefined): number | null {
  const mv = finiteOrNull(m);
  if (mv !== null) return mv;
  const fv = finiteOrNull(ft);
  if (fv !== null) return fv / M_TO_FT;
  return null;
}

function toHeightFt(m: number | null | undefined, ft: number | null | undefined): number | null {
  const fv = finiteOrNull(ft);
  if (fv !== null) return fv;
  const mv = finiteOrNull(m);
  if (mv !== null) return mv * M_TO_FT;
  return null;
}

function fmtWaveHeight(
  m: number | null | undefined,
  ft: number | null | undefined,
  units: UnitSystem
): string {
  if (units === "metric") {
    const val = toHeightM(m, ft);
    return val !== null ? `${val.toFixed(2)} m` : "—";
  }
  const val = toHeightFt(m, ft);
  return val !== null ? `${val.toFixed(1)} ft` : "—";
}

function fmtWaveCompact(
  m: number | null | undefined,
  ft: number | null | undefined,
  units: UnitSystem
): string {
  if (units === "metric") {
    const val = toHeightM(m, ft);
    return val !== null ? `${val.toFixed(1)}m` : "—";
  }
  const val = toHeightFt(m, ft);
  return val !== null ? `${val.toFixed(1)}ft` : "—";
}

function fmtSst(
  sstC: number | null | undefined,
  sstF: number | null | undefined,
  units: UnitSystem
): string {
  const c = finiteOrNull(sstC);
  const f = finiteOrNull(sstF);
  if (units === "imperial") {
    const val = f !== null ? f : c !== null ? (c * 9) / 5 + 32 : null;
    return val !== null ? `${val.toFixed(1)}°F` : "—";
  }
  const val = c !== null ? c : f !== null ? ((f - 32) * 5) / 9 : null;
  return val !== null ? `${val.toFixed(1)}°C` : "—";
}

function beaufortFromWindKt(windKt: number | null | undefined): { force: number; label: string } | null {
  const w = finiteOrNull(windKt);
  if (w === null || w < 0) return null;
  const thresholds: [number, number, string][] = [
    [1, 0, "Calm"],
    [4, 1, "Light Air"],
    [7, 2, "Light Breeze"],
    [11, 3, "Gentle Breeze"],
    [17, 4, "Moderate Breeze"],
    [22, 5, "Fresh Breeze"],
    [28, 6, "Strong Breeze"],
    [34, 7, "Near Gale"],
    [41, 8, "Gale"],
    [48, 9, "Strong Gale"],
    [56, 10, "Storm"],
    [64, 11, "Violent Storm"],
  ];
  for (const [limit, force, label] of thresholds) {
    if (w < limit) return { force, label };
  }
  return { force: 12, label: "Hurricane" };
}

function douglasFromWaveM(waveM: number | null | undefined): { code: number | null; label: string } | null {
  const h = finiteOrNull(waveM);
  if (h === null || h < 0) return null;
  if (h === 0) return { code: 0, label: "Glassy" };
  const thresholds: [number, number, string][] = [
    [0.1, 1, "Calm"],
    [0.5, 2, "Smooth"],
    [1.25, 3, "Slight"],
    [2.5, 4, "Moderate"],
    [4.0, 5, "Rough"],
    [6.0, 6, "Very Rough"],
    [9.0, 7, "High"],
    [14.0, 8, "Very High"],
  ];
  for (const [limit, code, label] of thresholds) {
    if (h < limit) return { code, label };
  }
  if (h === 14.0) return { code: 8, label: "Very High" };
  return { code: 9, label: "Phenomenal" };
}

function deriveSafetyFallback(
  waveM: number | null,
  periodS: number | null,
  windKt: number | null,
  gustKt: number | null,
  sstC: number | null
): { rating: string; tone: "ok" | "warn" | "err"; summary: string } | null {
  if (waveM === null && periodS === null && windKt === null && sstC === null) return null;
  let level: 0 | 1 | 2 = 0;
  const notes: string[] = [];
  if (waveM !== null) {
    if (waveM >= 2.5) {
      level = 2;
      notes.push(`Heavy seas (${waveM.toFixed(1)} m)`);
    } else if (waveM >= 1.5) {
      if (level < 1) level = 1;
      notes.push(`Moderate seas (${waveM.toFixed(1)} m)`);
    }
  }
  if (windKt !== null) {
    if (windKt >= 25) {
      level = 2;
      notes.push(`High wind (${Math.round(windKt)} kt)`);
    } else if (windKt >= 15) {
      if (level < 1) level = 1;
      notes.push(`Fresh wind (${Math.round(windKt)} kt)`);
    }
  }
  if (gustKt !== null) {
    if (gustKt >= 33) {
      level = 2;
      notes.push(`Gale gusts (${Math.round(gustKt)} kt)`);
    } else if (gustKt >= 20) {
      if (level < 1) level = 1;
      notes.push(`Gusty (${Math.round(gustKt)} kt)`);
    }
  }
  if (periodS !== null && periodS > 0 && periodS < 7 && (waveM === null || waveM >= 0.6)) {
    if (level < 1) level = 1;
    notes.push(`Short period (${periodS.toFixed(1)} s)`);
  }
  if (sstC !== null && sstC < 6) {
    if (level < 1) level = 1;
    notes.push(`Cold water (${sstC.toFixed(1)}°C)`);
  }
  if (level === 2) {
    return { rating: "NO-GO", tone: "err", summary: notes.join(" · ") || "Hazardous sea state." };
  }
  if (level === 1) {
    return { rating: "CAUTION", tone: "warn", summary: notes.join(" · ") || "Marginal marine conditions." };
  }
  return { rating: "INSUFFICIENT DATA", tone: "warn", summary: "Current marine advisory coverage unavailable." };
}

function safetyColors(tone: string | undefined, rating: string | undefined): {
  fg: string;
  bg: string;
  border: string;
} {
  const r = (rating || "").toUpperCase();
  if (tone === "err" || r === "NO-GO") {
    return {
      fg: "var(--err)",
      bg: "rgba(239, 68, 68, 0.16)",
      border: "rgba(239, 68, 68, 0.55)",
    };
  }
  if (tone === "warn" || r === "CAUTION") {
    return {
      fg: "var(--warn)",
      bg: "rgba(245, 158, 11, 0.16)",
      border: "rgba(245, 158, 11, 0.55)",
    };
  }
  return {
    fg: "var(--ok)",
    bg: "rgba(34, 197, 94, 0.15)",
    border: "rgba(34, 197, 94, 0.5)",
  };
}

function parseIsoToUtcMs(iso: string | undefined, utcOffsetSeconds: number): number | null {
  if (typeof iso !== "string" || !iso.trim()) return null;
  const s = iso.trim();
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(s)) {
    const ms = Date.parse(s);
    return Number.isFinite(ms) ? ms : null;
  }
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return null;
  const localAsUtc = Date.UTC(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6] || "0")
  );
  return localAsUtc - utcOffsetSeconds * 1000;
}

function buildNullableLinePath(xs: number[], ys: (number | null)[]): string {
  let d = "";
  let penDown = false;
  for (let i = 0; i < xs.length && i < ys.length; i++) {
    const x = xs[i];
    const y = ys[i];
    if (!Number.isFinite(x) || y === null || !Number.isFinite(y)) {
      penDown = false;
      continue;
    }
    d += `${penDown ? " L" : d.length === 0 ? "M" : " M"}${x.toFixed(1)},${y.toFixed(1)}`;
    penDown = true;
  }
  return d.trim();
}

function buildNullableAreaPath(
  xs: number[],
  ys: (number | null)[],
  baselineY = baseY
): string {
  let d = "";
  let segStartX: number | null = null;
  let segLastX: number | null = null;
  let segLine = "";

  const flush = () => {
    if (segLine && segStartX !== null && segLastX !== null) {
      d += `${d.length ? " " : ""}${segLine} L${segLastX.toFixed(1)},${baselineY.toFixed(
        1
      )} L${segStartX.toFixed(1)},${baselineY.toFixed(1)} Z`;
    }
    segStartX = null;
    segLastX = null;
    segLine = "";
  };

  for (let i = 0; i < xs.length && i < ys.length; i++) {
    const x = xs[i];
    const y = ys[i];
    if (!Number.isFinite(x) || y === null || !Number.isFinite(y)) {
      flush();
      continue;
    }
    if (segStartX === null) {
      segStartX = x;
      segLine = `M${x.toFixed(1)},${y.toFixed(1)}`;
    } else {
      segLine += ` L${x.toFixed(1)},${y.toFixed(1)}`;
    }
    segLastX = x;
  }
  flush();
  return d;
}

function fmtTideUtcShort(iso: string): string {
  if (!iso || iso.length < 16) return iso || "—";
  return `${iso.slice(5, 10)} ${iso.slice(11, 16)}Z`;
}

// Never pass missing measurements to the continuous chart's numeric scales.
function sparseSeries(rows: HourlyPoint[], tab: ChartTab) {
  if (tab === "marine" || tab === "7day") return false;
  return rows.some(p => tab === "wind" ? p.wind_kt == null || p.gust_kt == null
    : tab === "baro" ? p.pressure_hpa == null || p.temp_c == null || p.dewp_c == null
    : tab === "precip" ? p.precip_mm == null || p.snowfall_cm == null || p.precip_prob == null
    : p.temp_c == null || p.dewp_c == null || p.precip_prob == null);
}

function PartialChart({ rows, tab, units, index, select, mapIndex }: {
  mapIndex: number;
  rows: HourlyPoint[]; tab: ChartTab; units: UnitSystem;
  index: number | null; select: (idx: number) => void;
}) {
  const last = rows.length - 1;
  const i = Math.min(index ?? 0, last);
  const point = rows[i];
  const wind = tab === "wind";
  const values = rows.map(p => wind ? (units === "metric" ? p.wind_kmh : p.wind_kt)
    : tab === "baro" ? (units === "aviation" && p.pressure_hpa != null ? hpaToInhg(p.pressure_hpa) : p.pressure_hpa)
    : tab === "precip" ? p.precip_mm : units === "imperial" ? p.temp_f : p.temp_c);
  const valid = values.filter((v): v is number => v != null && Number.isFinite(v));
  const min = Math.floor(Math.min(...valid)) - 1;
  const max = Math.ceil(Math.max(...valid)) + 1;
  const x = (j: number) => 48 + 330 * j / Math.max(1, last);
  const y = (v: number) => 113 - 96 * (v - min) / (max - min);
  const unit = wind ? units === "metric" ? "km/h" : "kt"
    : tab === "baro" ? units === "aviation" ? "inHg" : "hPa"
    : tab === "precip" ? "mm" : units === "imperial" ? "°F" : "°C";
  const desc = `+${point.offset_h}h · ${values[i]?.toFixed(1) ?? "—"} ${unit} · PoP ${point.precip_prob == null ? "—" : point.precip_prob + "%"}`;
  return (
    <div style={{ minHeight: 0, display: "flex", flexDirection: "column", gap: 4, fontSize: 11 }}>
      <strong style={{ color: "var(--text-value)" }}>{desc}</strong>
      {valid.length ? (
        <svg viewBox="0 0 390 140" style={{ minHeight: 0, width: "100%", flex: 1 }}
          role="img" aria-label={`Forecast in ${unit}. Gaps indicate missing values.`}>
          {[max, (max + min) / 2, min].map(v => <g key={v}>
            <text x={42} y={y(v) + 4} textAnchor="end" fill="var(--text-soft)">{v.toFixed(1)}</text>
            <line x1={48} x2={378} y1={y(v)} y2={y(v)} stroke="var(--border-strong)" />
          </g>)}
          {values.map((v, j) => v == null ? null : (
            <g key={j} stroke="var(--accent)" strokeWidth={2}>
              {values[j - 1] != null && <line x1={x(j - 1)} y1={y(values[j - 1]!)} x2={x(j)} y2={y(v)} />}
              <circle cx={x(j)} cy={y(v)} r={i === j ? 4 : 1} fill="var(--text-value)" />
            </g>
          ))}
          {mapIndex >= 0 && <line x1={x(mapIndex)} x2={x(mapIndex)} y1={8} y2={117} stroke="var(--accent)" strokeDasharray="3 2" />}
          <line x1={x(i)} x2={x(i)} y1={8} y2={117} stroke="var(--warn)" />
          <text x={48} y={132} fill="var(--text-soft)">+{rows[0].offset_h}h</text>
          <text x={378} y={132} textAnchor="end" fill="var(--text-soft)">+{rows[last].offset_h}h</text>
        </svg>
      ) : <span>No readings in {unit} for this period.</span>}
      <input type="range" min={0} max={last} value={i} aria-label="Inspect forecast hour"
        aria-valuetext={desc} onChange={e => select(Number(e.target.value))} />
    </div>
  );
}

export const MeteogramPanel: React.FC<Props> = ({
  dashboard,
  units,
  forecastModel,
  onChangeModel,
  mapTime, runTime, mapHours, requestMap,
}) => {
  const rawUid = useId();
  const gid = useMemo(() => rawUid.replace(/[^a-zA-Z0-9_-]/g, ""), [rawUid]);

  const [tab, setTab] = useWorkspaceState<ChartTab>("MeteogramPanel.tab", "24h");
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [pin, setPin] = useState<{ time: number; index: number } | null>(null);
  const [hoveredDayIdx, setHoveredDayIdx] = useState<number | null>(null);

  // Press Escape anywhere to unpin a locked comparison hour
  useEffect(() => {
    if (pin === null) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !document.querySelector(".modal-backdrop,dialog[open]")) {
        setPin(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pin]);

  const hourly = dashboard?.weather.hourly ?? EMPTY_HOURLY;
  const grid48 = dashboard?.weather.grid_48h ?? EMPTY_GRID48;
  const daily = dashboard?.weather.daily ?? EMPTY_DAILY;
  const cur = dashboard?.weather.current;
  const hfRxMeta = dashboard?.hf_rx_meta ?? null;
  const received = Boolean(hfRxMeta?.active);
  const lastHour = hourly.at(-1)?.offset_h ?? 0;
  const packetNotice = !received || tab === "marine" ? null
    : !lastHour ? "Snapshot only. This packet has no usable forecast slots."
    : tab === "7day" ? "This packet has no seven-day outlook."
    : tab === "baro" ? "This packet has no pressure forecast."
    : tab === "precip" ? "No precipitation totals in this packet. See the temperature chart for probability."
    : null;

  useEffect(() => {
    setHoverIdx(null);
    setPin(null);
  }, [hfRxMeta?.packet_id, dashboard?.location.id]);
  const marine = dashboard?.marine ?? null;
  const marineAvailable = Boolean(marine?.available);
  const currentSafety = marineSafety(dashboard);
  const marineCur = (marine?.current ?? null) as MarineCurrentRaw | null;
  const marineHourlyRaw = (marine?.hourly_48h ?? EMPTY_MARINE_HOURLY) as MarineHourlyRaw[];
  const utcOffsetSeconds = finiteOr(dashboard?.weather.utc_offset_seconds, 0);

  const isMarineTab = tab === "marine";
  const is48Tab = tab === "48h" || tab === "baro";
  const isBaroTab = tab === "baro";
  const slice: HourlyPoint[] = useMemo(
    // Live and packet series start at zero. Include the +24h or +48h endpoint.
    () => hourly.slice(0, is48Tab ? 49 : 25),
    [hourly, is48Tab]
  );

  const marinePoints: MarinePoint[] = useMemo(() => {
    if (!marineAvailable || !marineHourlyRaw.length) return [];
    const useMetric = units === "metric";
    return marineHourlyRaw.slice(0, 48).map((row, i) => {
      const waveM = toHeightM(row.wave_m, row.wave_ft);
      const waveFt = toHeightFt(row.wave_m, row.wave_ft);
      const swellM = toHeightM(row.swell_m ?? row.swell_wave_m, row.swell_ft ?? row.swell_wave_ft);
      const swellFt = toHeightFt(row.swell_m ?? row.swell_wave_m, row.swell_ft ?? row.swell_wave_ft);
      const windWaveM = toHeightM(row.wind_wave_m, row.wind_wave_ft);
      const windWaveFt = toHeightFt(row.wind_wave_m, row.wind_wave_ft);
      const swellPeriodS = finiteOrNull(row.swell_period_s ?? row.swell_wave_period_s);
      const periodS = finiteOrNull(row.wave_period_s) ?? swellPeriodS;
      const offsetH =
        typeof row.offset_h === "number" && Number.isFinite(row.offset_h)
          ? row.offset_h
          : i;
      return {
        offset_h: offsetH,
        time: row.time || "",
        utcMs: parseIsoToUtcMs(row.time, utcOffsetSeconds),
        waveM,
        waveFt,
        waveDisp: useMetric ? waveM : waveFt,
        swellM,
        swellFt,
        swellDisp: useMetric ? swellM : swellFt,
        periodS,
        swellPeriodS,
        windWaveM,
        windWaveFt,
        windWaveDisp: useMetric ? windWaveM : windWaveFt,
        sstC: finiteOrNull(row.sst_c),
        sstF: finiteOrNull(row.sst_f),
        waveDirCard: typeof row.wave_dir_card === "string" ? row.wave_dir_card : "",
      };
    });
  }, [marineAvailable, marineHourlyRaw, units, utcOffsetSeconds]);

  const hasMarineHourly = marineAvailable && marinePoints.length > 0;
  const marineHeightUnit = units === "metric" ? "m" : "ft";

  const marineSummary = useMemo(() => {
    const firstPt = marinePoints.length > 0 ? marinePoints[0] : null;
    const waveM = toHeightM(marineCur?.wave_m, marineCur?.wave_ft) ?? firstPt?.waveM ?? null;
    const waveFt = toHeightFt(marineCur?.wave_m, marineCur?.wave_ft) ?? firstPt?.waveFt ?? null;
    const swellM =
      toHeightM(
        marineCur?.swell_m ?? marineCur?.swell_wave_m,
        marineCur?.swell_ft ?? marineCur?.swell_wave_ft
      ) ??
      firstPt?.swellM ??
      null;
    const swellFt =
      toHeightFt(
        marineCur?.swell_m ?? marineCur?.swell_wave_m,
        marineCur?.swell_ft ?? marineCur?.swell_wave_ft
      ) ??
      firstPt?.swellFt ??
      null;
    const swellPeriodS =
      finiteOrNull(marineCur?.swell_period_s ?? marineCur?.swell_wave_period_s) ??
      firstPt?.swellPeriodS ??
      null;
    const wavePeriodS =
      finiteOrNull(marineCur?.wave_period_s) ?? firstPt?.periodS ?? swellPeriodS;
    const windWaveM =
      toHeightM(marineCur?.wind_wave_m, marineCur?.wind_wave_ft) ?? firstPt?.windWaveM ?? null;
    const windWaveFt =
      toHeightFt(marineCur?.wind_wave_m, marineCur?.wind_wave_ft) ?? firstPt?.windWaveFt ?? null;
    const swellDirCard =
      (marineCur?.swell_dir_card || marineCur?.swell_wave_dir_card || "").trim();
    const swellDirDeg = finiteOrNull(marineCur?.swell_dir_deg ?? marineCur?.swell_wave_dir_deg);
    const waveDirCard = (marineCur?.wave_dir_card || firstPt?.waveDirCard || "").trim();
    const sstC = finiteOrNull(marineCur?.sst_c) ?? firstPt?.sstC ?? null;
    const sstF = finiteOrNull(marineCur?.sst_f) ?? firstPt?.sstF ?? null;
    const effWindKt = finiteOrNull(marineCur?.wind_kt) ?? finiteOrNull(cur?.wind_kt);
    const effGustKt = finiteOrNull(marineCur?.gust_kt) ?? finiteOrNull(cur?.gust_kt);

    const beaufort = marineCur?.beaufort ?? beaufortFromWindKt(effWindKt);
    const douglas = marineCur?.douglas ?? douglasFromWaveM(waveM);
    const rawSafety = currentSafety;
    const safety =
      rawSafety && rawSafety.rating && rawSafety.rating !== "N/A"
        ? rawSafety
        : deriveSafetyFallback(waveM, swellPeriodS ?? wavePeriodS, effWindKt, effGustKt, sstC);

    const douglasLabel = douglas
      ? douglas.code != null
        ? `Douglas ${douglas.code}: ${douglas.label}`
        : douglas.label
      : null;

    return {
      waveM,
      waveFt,
      swellM,
      swellFt,
      swellPeriodS,
      wavePeriodS,
      windWaveM,
      windWaveFt,
      swellDirCard,
      swellDirDeg,
      waveDirCard,
      sstC,
      sstF,
      beaufort,
      douglas,
      douglasLabel,
      safety,
    };
  }, [currentSafety, marineCur, marinePoints, cur?.wind_kt, cur?.gust_kt]);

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
    const tempCs: (number | null)[] = [];
    const spreadCs: number[] = [];
    const spreadRisks: SpreadRisk[] = [];
    const barosHpa: number[] = [];
    const barosDisp: number[] = [];
    const winds: number[] = [];
    const gusts: number[] = [];
    const rainMms: number[] = [];
    const snowCms: number[] = [];
    const pops: number[] = [];

    let totalRain = 0;
    let totalSnow = 0;
    let icingHours = 0;
    let fogHours = 0;
    let dewHours = 0;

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
      const tC = toTempC(p?.temp_c, p?.temp_f);
      const tdC = toTempC(p?.dewp_c, p?.dewp_f);
      const spreadC =
        tC !== null && tdC !== null ? Math.max(0, tC - tdC) : 6;
      const risk = spreadRiskKind(spreadC, tC);
      if (risk === "icing") icingHours += 1;
      else if (risk === "fog") fogHours += 1;
      else if (risk === "dew") dewHours += 1;

      const baroHpa = finiteOr(p?.pressure_hpa, 1013);
      const baroDisp = toBaroDisplay(baroHpa, units);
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
      tempCs.push(tC);
      spreadCs.push(spreadC);
      spreadRisks.push(risk);
      barosHpa.push(baroHpa);
      barosDisp.push(baroDisp);
      winds.push(wind);
      gusts.push(gust);
      rainMms.push(rain);
      snowCms.push(snow);
      pops.push(pop);
      totalRain += rain;
      totalSnow += snow;
    }

    // Detect frontal-trough minimum on MSLP series
    let troughIdx: number | null = null;
    let isLocalTrough = false;
    let minBaroHpa = 1013;
    let maxBaroHpa = 1013;
    let baroDeltaTotalHpa = 0;

    if (barosHpa.length > 0) {
      minBaroHpa = barosHpa[0];
      maxBaroHpa = barosHpa[0];
      let minIdx = 0;
      for (let i = 1; i < barosHpa.length; i++) {
        if (barosHpa[i] < minBaroHpa) {
          minBaroHpa = barosHpa[i];
          minIdx = i;
        }
        if (barosHpa[i] > maxBaroHpa) maxBaroHpa = barosHpa[i];
      }
      baroDeltaTotalHpa = barosHpa[barosHpa.length - 1] - barosHpa[0];
      if (maxBaroHpa - minBaroHpa >= 0.8) {
        troughIdx = minIdx;
        if (minIdx > 0 && minIdx < barosHpa.length - 1) {
          const leftMax = Math.max(...barosHpa.slice(0, minIdx));
          const rightMax = Math.max(...barosHpa.slice(minIdx + 1));
          isLocalTrough =
            leftMax - minBaroHpa >= 1.2 && rightMax - minBaroHpa >= 1.2;
        }
      }
    }

    const peakGust = gusts.length ? Math.max(...gusts) : 0;
    const peakWind = winds.length ? Math.max(...winds) : 0;

    return {
      temps,
      dewps,
      tempCs,
      spreadCs,
      spreadRisks,
      barosHpa,
      barosDisp,
      winds,
      gusts,
      rainMms,
      snowCms,
      pops,
      totalRain,
      totalSnow,
      icingHours,
      fogHours,
      dewHours,
      troughIdx,
      isLocalTrough,
      minBaroHpa,
      maxBaroHpa,
      baroDeltaTotalHpa,
      peakGust,
      peakWind,
    };
  }, [slice, units]);

  const { tempScale, baroScale, windScale, precipScale, spreadMaxC } = useMemo(() => {
    const tempScale = slice.length
      ? niceScale(
          Math.min(...series.temps, ...series.dewps),
          Math.max(...series.temps, ...series.dewps),
          4,
          units === "imperial" ? [5, 10, 15, 20, 25] : [2, 5, 10, 15]
        )
      : niceScale(20, 80, 4, [5, 10, 15, 20]);

    const baroScale = slice.length
      ? (() => {
          const bMin = Math.min(...series.barosDisp);
          const bMax = Math.max(...series.barosDisp);
          const bPad =
            units === "aviation"
              ? Math.max(0.02, (bMax - bMin) * 0.1)
              : Math.max(0.8, (bMax - bMin) * 0.1);
          return units === "aviation"
            ? niceScale(bMin - bPad, bMax + bPad, 4, [0.05, 0.1, 0.15, 0.2, 0.25, 0.5])
            : niceScale(bMin - bPad, bMax + bPad, 4, [1, 2, 4, 5, 8, 10]);
        })()
      : units === "aviation"
      ? niceScale(29.6, 30.2, 4, [0.1, 0.15, 0.2])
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

    const rawSpreadMax = series.spreadCs.length
      ? Math.max(...series.spreadCs, 6)
      : 10;
    const spreadMaxC = Math.max(8, Math.ceil(rawSpreadMax / 4) * 4);

    return { tempScale, baroScale, windScale, precipScale, spreadMaxC };
  }, [slice.length, series, units]);

  const chart = useMemo(() => {
    const n = slice.length;
    const xs = Array.from({ length: n }, (_, i) =>
      padL + plotInsetX + (n > 1 ? (i / (n - 1)) * innerPlotW : innerPlotW / 2)
    );

    const tempSpan = Math.max(1, tempScale.max - tempScale.min);
    const baroSpan = Math.max(0.01, baroScale.max - baroScale.min);
    const windSpan = Math.max(1, windScale.max);
    const precipSpan = Math.max(0.5, precipScale.max);

    const yTemp = (v: number) =>
      padT + plotH - ((finiteOr(v, tempScale.min) - tempScale.min) / tempSpan) * plotH;
    const yBaro = (v: number) =>
      BARO_TOP +
      BARO_H -
      ((finiteOr(v, baroScale.min) - baroScale.min) / baroSpan) * BARO_H;
    const yWind = (v: number) =>
      padT + plotH - (finiteOr(v, 0) / windSpan) * plotH;
    const yPrecip = (v: number) =>
      padT + plotH - (finiteOr(v, 0) / precipSpan) * plotH;
    const yPop = (v: number) =>
      padT + plotH - (clamp(finiteOr(v, 0), 0, 100) / 100) * plotH;
    const ySpread = (v: number) =>
      SPREAD_TOP +
      SPREAD_H -
      (clamp(finiteOr(v, 0), 0, spreadMaxC) / spreadMaxC) * SPREAD_H;

    const tempYs = series.temps.map(yTemp);
    const dewpYs = series.dewps.map(yTemp);
    const baroYs = series.barosDisp.map(yBaro);
    const windYs = series.winds.map(yWind);
    const gustYs = series.gusts.map(yWind);
    const popYs = series.pops.map(yPop);
    const spreadYs = series.spreadCs.map(ySpread);

    // POP% bars on 24H/48H accurately scaled to the right-hand 0-100% axis
    const popBarW = Math.max(3, Math.min(13, innerPlotW / Math.max(1, n) - 2.2));
    const tempPopBars: (BarRect & { pop: number })[] = series.pops.map((pop, i) => {
      const topY = yPop(pop);
      const h = pop > 0 ? Math.max(2, baseY - topY) : 0;
      return {
        x: xs[i] - popBarW / 2,
        y: baseY - h,
        w: popBarW,
        h,
        pop,
      };
    });

    // Precip amount bars on PRECIP tab
    const slotW = Math.max(4, Math.min(16, innerPlotW / Math.max(1, n) - 2));
    const precipBars = slice.map((_, i) => {
      const rainVal = series.rainMms[i];
      const snowVal = series.snowCms[i];
      const rainH = rainVal > 0 ? Math.max(2.5, baseY - yPrecip(rainVal)) : 0;
      const snowH = snowVal > 0 ? Math.max(2.5, baseY - yPrecip(snowVal)) : 0;
      const hasBoth = rainVal > 0 && snowVal > 0;
      const barW = hasBoth ? Math.max(2.4, slotW * 0.48) : slotW * 0.74;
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

    // Contiguous Dewpoint Spread risk bands (T - Td <= 2.5°C)
    const spreadBands: SpreadBand[] = [];
    for (let i = 0; i < n; i++) {
      const risk = series.spreadRisks[i];
      if (risk === "none") continue;
      const xLeft = i === 0 ? padL : (xs[i - 1] + xs[i]) / 2;
      const xRight = i === n - 1 ? W - padR : (xs[i] + xs[i + 1]) / 2;
      const prev = spreadBands[spreadBands.length - 1];
      if (prev && prev.risk === risk && Math.abs(prev.x + prev.w - xLeft) < 0.6) {
        prev.w = Math.max(0, xRight - prev.x);
      } else {
        spreadBands.push({ x: xLeft, w: Math.max(0, xRight - xLeft), risk });
      }
    }

    // Collision-free X-axis time ticks with day labels at midnight on 48h/BARO
    const tickStep = is48Tab ? 8 : 4;
    const rawTickIdxs: number[] = [];
    for (let i = 0; i < n; i++) {
      if (i % tickStep === 0 || i === n - 1) rawTickIdxs.push(i);
    }
    const xTicks: { idx: number; x: number; label: string; isDayMark: boolean }[] = [];
    for (const idx of rawTickIdxs) {
      const x = xs[idx];
      const prev = xTicks[xTicks.length - 1];
      if (prev && Math.abs(x - prev.x) < 34) {
        if (idx === n - 1) {
          xTicks.pop();
        } else {
          continue;
        }
      }
      const hhmm = fmtIsoHHMM(slice[idx]?.time, "");
      const isMidnight = idx > 0 && hhmm === "00:00";
      const curDate = fmtIsoMMDD(slice[idx]?.time, "");
      const isDayMark = isMidnight;
      const label = isMidnight ? curDate || hhmm : hhmm;
      xTicks.push({ idx, x, label, isDayMark });
    }

    // Frontal-trough minimum marker geometry on BARO tab
    const troughMarker =
      series.troughIdx !== null &&
      series.troughIdx >= 0 &&
      series.troughIdx < n &&
      Number.isFinite(baroYs[series.troughIdx])
        ? {
            idx: series.troughIdx,
            x: xs[series.troughIdx],
            y: baroYs[series.troughIdx],
            valLabel:
              units === "aviation"
                ? hpaToInhg(series.barosHpa[series.troughIdx]).toFixed(2)
                : series.barosHpa[series.troughIdx].toFixed(1),
            offsetLbl: formatOffsetLabel(slice[series.troughIdx], series.troughIdx),
            tag: series.isLocalTrough ? "TROUGH" : "MIN",
          }
        : null;

    const baroNowDisp = series.barosDisp.length ? series.barosDisp[0] : null;
    const baroNowY = baroNowDisp !== null ? yBaro(baroNowDisp) : null;

    return {
      xs,
      tempYs,
      dewpYs,
      baroYs,
      windYs,
      gustYs,
      popYs,
      spreadYs,
      spreadThresholdY: ySpread(SPREAD_RISK_C),
      baroNowDisp,
      baroNowY,
      tempAreaPath: buildAreaPath(xs, tempYs, baseY),
      tempLinePath: buildLinePath(xs, tempYs),
      dewpLinePath: buildLinePath(xs, dewpYs),
      baroAreaPath: buildAreaPath(xs, baroYs, BARO_BOTTOM),
      baroLinePath: buildLinePath(xs, baroYs),
      windAreaPath: buildAreaPath(xs, windYs, baseY),
      windLinePath: buildLinePath(xs, windYs),
      gustLinePath: buildLinePath(xs, gustYs),
      popAreaPath: buildAreaPath(xs, popYs, baseY),
      popLinePath: buildLinePath(xs, popYs),
      spreadAreaPath: buildAreaPath(xs, spreadYs, SPREAD_BOTTOM),
      spreadLinePath: buildLinePath(xs, spreadYs),
      tempPopBars,
      precipBars,
      spreadBands,
      xTicks,
      troughMarker,
    };
  }, [slice, series, tempScale, baroScale, windScale, precipScale, spreadMaxC, is48Tab, units]);

  const { waveScale, periodScale } = useMemo(() => {
    const heights: number[] = [];
    const periods: number[] = [];
    for (const pt of marinePoints) {
      if (pt.waveDisp !== null && Number.isFinite(pt.waveDisp)) heights.push(pt.waveDisp);
      if (pt.swellDisp !== null && Number.isFinite(pt.swellDisp)) heights.push(pt.swellDisp);
      if (pt.periodS !== null && Number.isFinite(pt.periodS)) periods.push(pt.periodS);
    }
    const maxH = heights.length ? Math.max(...heights) : units === "metric" ? 2 : 6;
    const maxP = periods.length ? Math.max(...periods) : 16;
    return {
      waveScale: niceScale(
        0,
        Math.max(maxH, units === "metric" ? 0.8 : 2),
        4,
        units === "metric" ? [0.25, 0.5, 1, 2, 3, 5] : [0.5, 1, 2, 3, 4, 5, 10],
        true
      ),
      periodScale: niceScale(0, Math.max(maxP, 8), 4, [2, 3, 4, 5, 6, 8, 10], true),
    };
  }, [marinePoints, units]);

  const marineChart = useMemo(() => {
    const n = marinePoints.length;
    const xs = Array.from({ length: n }, (_, i) =>
      padL + plotInsetX + (n > 1 ? (i / (n - 1)) * innerPlotW : innerPlotW / 2)
    );
    const waveSpan = Math.max(0.25, waveScale.max);
    const periodSpan = Math.max(1, periodScale.max);
    const yWave = (v: number | null) =>
      v === null || !Number.isFinite(v)
        ? null
        : padT + plotH - (clamp(v, 0, waveSpan * 1.05) / waveSpan) * plotH;
    const yPeriod = (v: number | null) =>
      v === null || !Number.isFinite(v)
        ? null
        : padT + plotH - (clamp(v, 0, periodSpan * 1.05) / periodSpan) * plotH;

    const waveYs = marinePoints.map((pt) => yWave(pt.waveDisp));
    const swellYs = marinePoints.map((pt) => yWave(pt.swellDisp));
    const periodYs = marinePoints.map((pt) => yPeriod(pt.periodS));

    const tickStep = 8;
    const rawTickIdxs: number[] = [];
    for (let i = 0; i < n; i++) {
      if (i % tickStep === 0 || i === n - 1) rawTickIdxs.push(i);
    }
    const xTicks: { idx: number; x: number; label: string; isDayMark: boolean }[] = [];
    for (const idx of rawTickIdxs) {
      const x = xs[idx];
      const prev = xTicks[xTicks.length - 1];
      if (prev && Math.abs(x - prev.x) < 34) {
        if (idx === n - 1) xTicks.pop();
        else continue;
      }
      const hhmm = fmtIsoHHMM(marinePoints[idx]?.time, "");
      const isMidnight = idx > 0 && hhmm === "00:00";
      const curDate = fmtIsoMMDD(marinePoints[idx]?.time, "");
      xTicks.push({
        idx,
        x,
        label: isMidnight ? curDate || hhmm : hhmm || `+${Math.round(marinePoints[idx].offset_h)}h`,
        isDayMark: isMidnight,
      });
    }

    // NOAA CO-OPS High/Low tide markers interpolated at exact UTC offsets
    const tideMarkers: TideMarker[] = [];
    const preds = marine?.tides?.predictions ?? [];
    if (preds.length > 0 && n > 1) {
      const timePts: { ms: number; x: number }[] = [];
      for (let i = 0; i < n; i++) {
        const ms = marinePoints[i].utcMs;
        if (ms !== null && Number.isFinite(ms)) timePts.push({ ms, x: xs[i] });
      }
      if (timePts.length > 1) {
        const minMs = timePts[0].ms;
        const maxMs = timePts[timePts.length - 1].ms;
        const rawMarkers: TideMarker[] = [];
        for (const p of preds) {
          const ms = parseIsoToUtcMs(p.time_utc, 0);
          if (ms === null || ms < minMs || ms > maxMs) continue;
          let tx = timePts[0].x;
          for (let j = 1; j < timePts.length; j++) {
            if (ms <= timePts[j].ms) {
              const span = timePts[j].ms - timePts[j - 1].ms;
              const frac = span > 0 ? clamp((ms - timePts[j - 1].ms) / span, 0, 1) : 0;
              tx = timePts[j - 1].x + frac * (timePts[j].x - timePts[j - 1].x);
              break;
            }
          }
          const hDisp = units === "metric" ? finiteOr(p.height_m, 0) : finiteOr(p.height_ft, 0);
          rawMarkers.push({
            x: tx,
            type: p.type === "H" ? "H" : "L",
            heightDisp: hDisp,
            heightLabel: units === "metric" ? `${hDisp.toFixed(1)}m` : `${hDisp.toFixed(1)}ft`,
            timeUtc: p.time_utc,
            showLabel: true,
          });
        }
        // Keep H labels and L labels spaced apart to avoid text collisions
        let lastHx = -999;
        let lastLx = -999;
        for (const m of rawMarkers.sort((a, b) => a.x - b.x)) {
          if (m.type === "H") {
            if (m.x - lastHx < 46) m.showLabel = false;
            else lastHx = m.x;
          } else {
            if (m.x - lastLx < 46) m.showLabel = false;
            else lastLx = m.x;
          }
          tideMarkers.push(m);
        }
      }
    }

    return {
      xs,
      waveYs,
      swellYs,
      periodYs,
      waveAreaPath: buildNullableAreaPath(xs, waveYs, baseY),
      waveLinePath: buildNullableLinePath(xs, waveYs),
      swellLinePath: buildNullableLinePath(xs, swellYs),
      periodLinePath: buildNullableLinePath(xs, periodYs),
      xTicks,
      tideMarkers,
    };
  }, [marinePoints, marine?.tides?.predictions, waveScale, periodScale, units]);

  // Daylight / twilight / nighttime vertical background shading bands + sunrise/sunset markers
  const activeXs = isMarineTab ? marineChart.xs : chart.xs;
  const activeTimes = useMemo(
    () => (isMarineTab ? marinePoints.map((p) => p.time) : slice.map((p) => p.time)),
    [isMarineTab, marinePoints, slice]
  );
  const activeInstants = useMemo(() =>
    activeTimes.map(time => chartTime(time, utcOffsetSeconds)),
    [activeTimes, utcOffsetSeconds]
  );
  const activeLen = isMarineTab ? marinePoints.length : slice.length;

  const { dayNightBands, solarMarkers } = useMemo(() => {
    const n = activeTimes.length;
    if (!n || activeXs.length < n) return { dayNightBands: [], solarMarkers: [] };
    const bands: { x: number; w: number; kind: "night" | "twilight" | "day" }[] = [];
    const markers: { x: number; kind: "sunrise" | "sunset"; label: string }[] = [];
    const solarDistinct = Math.abs(sunriseH - sunsetH) > 0.01;
    const crossesMidnight = sunriseH > sunsetH;
    const sunriseLabel = fmtIsoHHMM(cur?.sunrise, "SR");
    const sunsetLabel = fmtIsoHHMM(cur?.sunset, "SS");
    const fallbackKind: "day" | "night" = cur?.is_day ? "day" : "night";

    for (let i = 0; i < n; i++) {
      const h = parseHourOfDay(activeTimes[i], i % 24);
      const xLeft = i === 0 ? padL : (activeXs[i - 1] + activeXs[i]) / 2;
      const xRight = i === n - 1 ? W - padR : (activeXs[i] + activeXs[i + 1]) / 2;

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
        const prevH = parseHourOfDay(activeTimes[i - 1], (i - 1) % 24);
        const delta = (((h - prevH) % 24) + 24) % 24;
        if (delta > 0 && delta <= 6) {
          if (parsedSunrise !== null) {
            const srOff = (((parsedSunrise - prevH) % 24) + 24) % 24;
            if (srOff > 0 && srOff <= delta) {
              const frac = srOff / delta;
              const mx = activeXs[i - 1] + frac * (activeXs[i] - activeXs[i - 1]);
              if (Number.isFinite(mx)) {
                markers.push({ x: mx, kind: "sunrise", label: sunriseLabel });
              }
            }
          }
          if (parsedSunset !== null) {
            const ssOff = (((parsedSunset - prevH) % 24) + 24) % 24;
            if (ssOff > 0 && ssOff <= delta) {
              const frac = ssOff / delta;
              const mx = activeXs[i - 1] + frac * (activeXs[i] - activeXs[i - 1]);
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
    activeTimes,
    activeXs,
    sunriseH,
    sunsetH,
    parsedSunrise,
    parsedSunset,
    cur?.sunrise,
    cur?.sunset,
    cur?.is_day,
  ]);

  // The model lead is relative to its run. The station chart starts at
  // the observation hour and may use a different time zone or model.
  const mapScrubber = useMemo(() => {
    if (received || !Number.isFinite(mapTime) || !activeInstants.length || tab === "7day") return null;
    const label = "MAP " + utc(mapTime, false);
    if (mapTime < activeInstants[0]) return null;
    if (mapTime > activeInstants[activeInstants.length - 1]) {
      return { status: "beyond" as const, x: W - padR, label };
    }
    const i = activeInstants.findIndex(ms => ms >= mapTime);
    if (i < 0) return null;
    const x = i === 0 ? activeXs[0] : activeXs[i - 1] +
      (activeXs[i] - activeXs[i - 1]) * (mapTime - activeInstants[i - 1]) /
      (activeInstants[i] - activeInstants[i - 1]);
    if (!Number.isFinite(x)) return null;
    return { status: "in-range" as const, x, label };
  }, [received, mapTime, activeInstants, activeXs, tab]);

  const refNow = hourly.length > 0 ? hourly[0] : null;
  const marineRefNow = marinePoints.length > 0 ? marinePoints[0] : null;

  const validHoverIdx =
    hoverIdx != null && hoverIdx >= 0 && hoverIdx < activeLen ? hoverIdx : null;
  const hovered = !isMarineTab && validHoverIdx != null ? slice[validHoverIdx] : null;
  const hoveredMarine =
    isMarineTab && validHoverIdx != null ? marinePoints[validHoverIdx] : null;
  const hoverX = validHoverIdx != null ? activeXs[validHoverIdx] : null;
  const hoverPct =
    hoverX != null && Number.isFinite(hoverX) ? (hoverX / W) * 100 : 50;

  // Station feeds roll forward on refresh. Only undated packet slots use a fixed index.
  const pinnedIdx = pin && Number.isFinite(pin.time) ? activeInstants.indexOf(pin.time) : pin?.index;
  const togglePin = (index: number) => {
    const time = isMarineTab ? activeInstants[index] : chartTime(hourly[index]?.time, utcOffsetSeconds);
    setPin(prev => {
      const same = Number.isFinite(time) ? prev?.time === time : prev?.index === index;
      return same ? null : { time, index };
    });
  };
  const validPinnedIdx =
    pinnedIdx != null && pinnedIdx >= 0 && pinnedIdx < activeLen
      ? pinnedIdx
      : null;
  const pinnedPoint =
    !isMarineTab && validPinnedIdx != null ? slice[validPinnedIdx] : null;
  const pinnedMarine =
    isMarineTab && validPinnedIdx != null ? marinePoints[validPinnedIdx] : null;
  const pinTime = validPinnedIdx == null ? NaN : activeInstants[validPinnedIdx];
  const pinHour = nearestHour(mapHours, runTime, pinTime);
  const pinTarget = pinHour == null ? NaN : runTime + pinHour * HOUR;
  const pinX = validPinnedIdx != null ? activeXs[validPinnedIdx] : null;
  const pinPct = pinX != null && Number.isFinite(pinX) ? (pinX / W) * 100 : 50;

  const buildMarineDeltaVsNow = (pt: MarinePoint | null, idx: number | null) => {
    if (!pt || idx === null || !marineRefNow) return null;
    const offsetLbl =
      Math.round(pt.offset_h) === 0 ? "NOW" : `+${Math.round(pt.offset_h)}h`;
    if (idx === 0 && offsetLbl === "NOW") {
      return { isNow: true, offsetLbl, compact: "REF NOW" };
    }
    const parts: string[] = [];
    if (pt.waveDisp !== null && marineRefNow.waveDisp !== null) {
      const dw = pt.waveDisp - marineRefNow.waveDisp;
      const dec = units === "metric" ? 2 : 1;
      parts.push(`${dw >= 0 ? "+" : ""}${dw.toFixed(dec)}${marineHeightUnit}`);
    }
    if (pt.periodS !== null && marineRefNow.periodS !== null) {
      const dp = pt.periodS - marineRefNow.periodS;
      if (Math.abs(dp) >= 0.1) parts.push(`${dp >= 0 ? "+" : ""}${dp.toFixed(1)}s`);
    }
    if (units === "imperial") {
      if (pt.sstF !== null && marineRefNow.sstF !== null) {
        const ds = pt.sstF - marineRefNow.sstF;
        if (Math.abs(ds) >= 0.1) parts.push(`${ds >= 0 ? "+" : ""}${ds.toFixed(1)}°F`);
      }
    } else if (pt.sstC !== null && marineRefNow.sstC !== null) {
      const ds = pt.sstC - marineRefNow.sstC;
      if (Math.abs(ds) >= 0.1) parts.push(`${ds >= 0 ? "+" : ""}${ds.toFixed(1)}°C`);
    }
    return {
      isNow: false,
      offsetLbl,
      compact: parts.length ? `Δ ${parts.join(" · ")}` : "Δ —",
    };
  };

  const marinePinDelta = buildMarineDeltaVsNow(pinnedMarine, validPinnedIdx);
  const marineHoverDelta = buildMarineDeltaVsNow(hoveredMarine, validHoverIdx);

  // Compute formatted delta vs NOW for a given forecast point
  const buildDeltaVsNow = (pt: HourlyPoint | null, idx: number | null) => {
    if (!pt || idx === null || !refNow) return null;
    const offsetLbl = formatOffsetLabel(pt, idx);
    if (idx === 0 && offsetLbl === "NOW") {
      return { isNow: true, offsetLbl, compact: "REF NOW", parts: [] as string[] };
    }
    const parts: string[] = [];
    if (units === "imperial") {
      if (pt.temp_f != null && refNow.temp_f != null) {
        const dt = Math.round(pt.temp_f - refNow.temp_f);
        parts.push(`${dt >= 0 ? "+" : ""}${dt}°F`);
      }
    } else if (pt.temp_c != null && refNow.temp_c != null) {
      const dt = pt.temp_c - refNow.temp_c;
      parts.push(`${dt >= 0 ? "+" : ""}${dt.toFixed(1)}°C`);
    }
    if (pt.pressure_hpa != null && refNow.pressure_hpa != null) {
      const dp = pt.pressure_hpa - refNow.pressure_hpa;
      parts.push(fmtBaroDelta(dp, units));
    }
    if (units === "metric") {
      if (pt.wind_kmh != null && refNow.wind_kmh != null) {
        const dw = Math.round(pt.wind_kmh - refNow.wind_kmh);
        if (dw !== 0) parts.push(`${dw >= 0 ? "+" : ""}${dw} km/h`);
      }
    } else if (pt.wind_kt != null && refNow.wind_kt != null) {
      const dw = Math.round(pt.wind_kt - refNow.wind_kt);
      if (dw !== 0) parts.push(`${dw >= 0 ? "+" : ""}${dw} kt`);
    }
    return {
      isNow: false,
      offsetLbl,
      compact: parts.length ? `Δ ${parts.join(" · ")}` : "Δ —",
      parts,
    };
  };

  const pinDelta = buildDeltaVsNow(pinnedPoint, validPinnedIdx);
  const hoverDelta = buildDeltaVsNow(hovered, validHoverIdx);

  // 7-Day temperature span in °C for consistent cold->warm range bars
  const daySpan = useMemo(() => {
    const mins: number[] = [];
    const maxs: number[] = [];
    for (const d of daily) {
      const lo = toTempC(d.temp_min_c, d.temp_min_f);
      const hi = toTempC(d.temp_max_c, d.temp_max_f);
      if (lo !== null) mins.push(lo);
      if (hi !== null) maxs.push(hi);
    }
    const minC = mins.length ? Math.min(...mins) : 0;
    const maxC = maxs.length ? Math.max(...maxs) : 20;
    return { minC, maxC, spanC: Math.max(1, maxC - minC) };
  }, [daily]);

  const clientEventToIdx = (e: React.MouseEvent<SVGSVGElement>): number | null => {
    if (!activeLen) return null;
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return null;
    const rx = ((e.clientX - rect.left) / rect.width) * W;
    const frac = clamp(
      (rx - (padL + plotInsetX)) / Math.max(1, innerPlotW),
      0,
      1
    );
    return Math.round(frac * (activeLen - 1));
  };

  const tempUnit = units === "imperial" ? "°F" : "°C";
  const windUnit = units === "metric" ? "km/h" : "kt";
  const baroUnit = units === "aviation" ? "inHg" : "hPa";
  const baroDecimals = units === "aviation" ? 2 : 0;

  const { totalRain, totalSnow, icingHours, fogHours, dewHours, baroDeltaTotalHpa } =
    series;
  const baroNowHpa = series.barosHpa.length ? series.barosHpa[0] : 1013;

  // Smart tooltip anchoring hugging the crosshair with a clean gutter, clamped inside plot bounds
  const tipWidthPct = (205 / W) * 100;
  const minLeftPct = ((padL + 2) / W) * 100;
  const maxRightPct = ((W - padR - 2) / W) * 100;
  const gutterPct = (10 / W) * 100;

  const anchorBoxToPct = (pct: number): React.CSSProperties => {
    if (pct > 50) {
      const targetRight = clamp(pct - gutterPct, minLeftPct + tipWidthPct, maxRightPct);
      return { right: `${100 - targetRight}%`, top: 6 };
    }
    const targetLeft = clamp(pct + gutterPct, minLeftPct, maxRightPct - tipWidthPct);
    return { left: `${targetLeft}%`, top: 6 };
  };

  const tooltipPosStyle: React.CSSProperties = anchorBoxToPct(hoverPct);
  const pinCardPosStyle: React.CSSProperties = anchorBoxToPct(pinPct);

  // Collision check so MAP +Xh badge doesn't cover NOW label
  const mapPillY =
    mapScrubber &&
    mapScrubber.status === "in-range" &&
    activeXs.length > 0 &&
    mapScrubber.x - activeXs[0] < 48
      ? padT + 14
      : padT + 2;

  const renderSpreadBadge = (pt: HourlyPoint) => {
    const tC = toTempC(pt.temp_c, pt.temp_f);
    const tdC = toTempC(pt.dewp_c, pt.dewp_f);
    if (tC === null || tdC === null) return null;
    const spC = Math.max(0, tC - tdC);
    const risk = spreadRiskKind(spC, tC);
    const color =
      risk === "icing"
        ? "#22d3ee"
        : risk === "fog"
        ? "#f59e0b"
        : risk === "dew"
        ? "#fbbf24"
        : "var(--text-soft)";
    const tag =
      risk === "icing"
        ? "ICE/FZFG"
        : risk === "fog"
        ? "FOG"
        : risk === "dew"
        ? "DEW"
        : "CLR";
    const spStr =
      units === "imperial"
        ? `${(spC * 1.8).toFixed(1)}°F (${spC.toFixed(1)}°C)`
        : `${spC.toFixed(1)}°C`;
    return (
      <span>
        T−Td <strong style={{ color }}>{spStr}</strong>{" "}
        {risk !== "none" && (
          <strong
            style={{
              color,
              fontSize: 8.5,
              padding: "0 3px",
              borderRadius: 2,
              border: `1px solid ${color}`,
              background:
                risk === "icing"
                  ? "rgba(34,211,238,0.16)"
                  : "rgba(245,158,11,0.16)",
            }}
          >
            {tag}
          </strong>
        )}
      </span>
    );
  };

  return (
    <div className="panel meteo-panel" style={{ flex: 0.94 }}>
      <div className="panel-head">
        <span
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            flexWrap: "wrap",
            minWidth: 0,
          }}
        >
          <span>
            {received && !isMarineTab
              ? lastHour ? `HF FORECAST TO +${lastHour}h` : "HF SNAPSHOT"
              : tab === "7day"
              ? "METEOGRAM & 7-DAY OUTLOOK"
              : tab === "marine"
              ? "METEOGRAM & MARINE SWELL"
              : "Meteogram"}
          </span>
          {hfRxMeta?.active && (
            <span
              title={`${hfRxMeta.mode} · ${hfRxMeta.from_callsign} · ${hfRxMeta.wire_bytes} B · CRC ${hfRxMeta.crc32_hex}`}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 3.5,
                padding: "0.5px 5px",
                borderRadius: 3,
                fontSize: 8.8,
                fontWeight: 700,
                letterSpacing: "0.04em",
                color: "#f5d0fe",
                background: "rgba(217, 70, 239, 0.2)",
                border: "1px solid rgba(232, 121, 249, 0.65)",
                whiteSpace: "nowrap",
                lineHeight: 1.35,
              }}
            >
              <span
                aria-hidden="true"
                style={{
                  width: 5,
                  height: 5,
                  borderRadius: "50%",
                  background: "#e879f9",
                  boxShadow: "0 0 5px rgba(232, 121, 249, 0.9)",
                  flexShrink: 0,
                }}
              />
              HF-RX · {hfRxMeta.from_callsign}
            </span>
          )}
        </span>
        <div
          style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}
        >
          {onChangeModel && !received && (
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
            {(
              [
                "24h",
                "48h",
                "wind",
                "precip",
                "baro",
                "7day",
                "marine",
              ] as ChartTab[]
            ).map((t) => (
              <button
                key={t}
                className={`bracket-btn ${tab === t ? "active" : ""}`}
                title={
                  t === "marine"
                    ? marineAvailable
                      ? "Marine swell, wave height, period & NOAA tides"
                      : "Marine data unavailable for inland QTH"
                    : undefined
                }
                onClick={() => {
                  if ((t === "marine") !== (tab === "marine")) {
                    setPin(null);
                  }
                  setTab(t);
                  setHoverIdx(null);
                }}
              >
                {t === "marine" ? (
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
                    [MARINE]
                    {marineAvailable && (
                      <span
                        aria-hidden="true"
                        style={{
                          width: 5,
                          height: 5,
                          borderRadius: "50%",
                          background: "#22d3ee",
                          boxShadow: "0 0 5px rgba(34, 211, 238, 0.9)",
                          display: "inline-block",
                          flexShrink: 0,
                        }}
                      />
                    )}
                  </span>
                ) : (
                  `[${t.toUpperCase()}]`
                )}
              </button>
            ))}
          </div>
        </div>
      </div>

      {!received && tab !== "7day" && Number.isFinite(pinTime) && (
        <div className="pin-link">
          <strong>Pin {utc(pinTime)}</strong>
          {pinHour != null ? <button className="chrome-btn" onClick={() => requestMap(pinTime, pinHour)}>
            {pinTarget === pinTime ? "Show on map" : "Nearest frame"} · {utc(pinTarget)} (+{pinHour}h)
          </button> : <span>No matching model run</span>}
          <button className="chrome-btn" onClick={() => setPin(null)}>Unpin</button>
        </div>
      )}
      <div
        className="panel-body tight"
        style={{
          display: "grid",
          gridTemplateColumns:
            packetNotice || tab === "7day" || (tab === "marine" && !hasMarineHourly)
              ? "1fr"
              : "1.58fr 1fr",
          gap: 8,
          overflow: "hidden",
        }}
      >
        {packetNotice ? (
          <div role="status" style={{ alignSelf: "center", textAlign: "center", color: "var(--text-soft)" }}>
            {packetNotice}
          </div>
        ) : tab === "marine" ? (
          !marineAvailable ? (
            /* Inland QTH empty state */
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                gap: 8,
                padding: "16px 20px",
                minHeight: 140,
                borderRadius: 4,
                border: "1px dashed color-mix(in srgb, var(--border-strong) 80%, transparent)",
                background: "rgba(6, 182, 212, 0.035)",
                textAlign: "center",
              }}
            >
              <svg
                width="30"
                height="20"
                viewBox="0 0 36 22"
                fill="none"
                aria-hidden="true"
                style={{ opacity: 0.55 }}
              >
                <path
                  d="M2 7.5C5.5 3.5 9 3.5 12.5 7.5C16 11.5 19.5 11.5 23 7.5C26.5 3.5 30 3.5 34 7.5"
                  stroke="#22d3ee"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                />
                <path
                  d="M2 15C5.5 11 9 11 12.5 15C16 19 19.5 19 23 15C26.5 11 30 11 34 15"
                  stroke="#38bdf8"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                  opacity="0.65"
                />
              </svg>
              <div
                style={{
                  fontSize: 10.5,
                  fontWeight: 700,
                  letterSpacing: "0.06em",
                  color: "var(--text-value)",
                }}
              >
                INLAND QTH — NO COASTAL MARINE / SWELL DATA
              </div>
              <div
                style={{
                  fontSize: 10,
                  color: "var(--text-soft)",
                }}
              >
                Switch to a coastal QTH or load a marine HF-RX packet
              </div>
            </div>
          ) : !hasMarineHourly ? (
            /* Marine Snapshot Summary Card (e.g., HF-RX marine packet without 48h series) */
            (() => {
              const sCol = safetyColors(
                marineSummary.safety?.tone,
                marineSummary.safety?.rating
              );
              const swellDirStr = marineSummary.swellDirCard
                ? marineSummary.swellDirDeg !== null
                  ? `${marineSummary.swellDirCard} (${Math.round(marineSummary.swellDirDeg)}°)`
                  : marineSummary.swellDirCard
                : marineSummary.swellDirDeg !== null
                ? `${Math.round(marineSummary.swellDirDeg)}°`
                : "—";
              const metrics: { label: string; value: string; accent?: string; sub?: string }[] = [
                {
                  label: "WAVE HEIGHT",
                  value: fmtWaveHeight(marineSummary.waveM, marineSummary.waveFt, units),
                  accent: "#22d3ee",
                  sub: marineSummary.waveDirCard || "Sig. wave",
                },
                {
                  label: "SWELL HEIGHT",
                  value: fmtWaveHeight(marineSummary.swellM, marineSummary.swellFt, units),
                  accent: "#38bdf8",
                  sub: "Primary swell",
                },
                {
                  label: "SWELL PERIOD",
                  value:
                    marineSummary.swellPeriodS !== null
                      ? `${marineSummary.swellPeriodS.toFixed(1)} s`
                      : "—",
                  accent: "#fbbf24",
                  sub:
                    marineSummary.swellPeriodS !== null && marineSummary.swellPeriodS >= 10
                      ? "Groundswell"
                      : marineSummary.swellPeriodS !== null
                      ? "Wind chop / mix"
                      : "Dominant",
                },
                {
                  label: "SWELL DIR",
                  value: swellDirStr,
                  sub: "Direction from",
                },
                {
                  label: "SST",
                  value: fmtSst(marineSummary.sstC, marineSummary.sstF, units),
                  accent: "#2dd4bf",
                  sub: "Sea surface",
                },
                {
                  label: "BEAUFORT",
                  value: marineSummary.beaufort
                    ? `BF ${marineSummary.beaufort.force}`
                    : "—",
                  sub: marineSummary.beaufort?.label || "Wind scale",
                },
                {
                  label: "DOUGLAS",
                  value: marineSummary.douglas
                    ? marineSummary.douglas.code != null
                      ? `Douglas ${marineSummary.douglas.code}`
                      : marineSummary.douglas.label
                    : "—",
                  sub: marineSummary.douglas?.label || "Sea scale",
                },
                {
                  label: "SAFETY RATING",
                  value: marineSummary.safety?.rating || "—",
                  accent: sCol.fg,
                  sub: "Dive / small craft",
                },
              ];
              return (
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 8,
                    padding: "8px 10px",
                    minHeight: 0,
                    overflowY: "auto",
                    borderRadius: 4,
                    border: "1px solid rgba(34, 211, 238, 0.28)",
                    background:
                      "linear-gradient(180deg, rgba(6, 182, 212, 0.08) 0%, rgba(2, 6, 16, 0.16) 100%)",
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: 8,
                      flexWrap: "wrap",
                      borderBottom: "1px solid color-mix(in srgb, var(--border) 70%, transparent)",
                      paddingBottom: 5,
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0 }}>
                      <span
                        style={{
                          padding: "1px 7px",
                          borderRadius: 999,
                          fontSize: 9.2,
                          fontWeight: 800,
                          letterSpacing: "0.06em",
                          color: sCol.fg,
                          background: sCol.bg,
                          border: `1px solid ${sCol.border}`,
                        }}
                      >
                        {marineSummary.safety?.rating || "SNAPSHOT"}
                      </span>
                      <span
                        style={{
                          fontSize: 10,
                          fontWeight: 700,
                          letterSpacing: "0.05em",
                          color: "#22d3ee",
                        }}
                      >
                        MARINE SNAPSHOT SUMMARY
                      </span>
                      {hfRxMeta?.active && (
                        <span style={{ fontSize: 9.2, color: "#e879f9", fontWeight: 700 }}>
                          · HF-RX {hfRxMeta.from_callsign}
                        </span>
                      )}
                    </div>
                    <span style={{ fontSize: 9, color: "var(--text-soft)" }}>
                      {marine?.fetched_at
                        ? `OBS ${fmtIsoMMDD(marine.fetched_at)} ${fmtIsoHHMM(marine.fetched_at)}Z`
                        : "NO 48H SWELL SERIES"}
                    </span>
                  </div>

                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
                      gap: 6,
                    }}
                  >
                    {metrics.map((m) => (
                      <div
                        key={m.label}
                        style={{
                          padding: "6px 8px",
                          borderRadius: 3,
                          background: "rgba(2, 6, 16, 0.34)",
                          border: "1px solid color-mix(in srgb, var(--border) 75%, transparent)",
                          display: "flex",
                          flexDirection: "column",
                          gap: 2,
                          minWidth: 0,
                        }}
                      >
                        <span
                          style={{
                            fontSize: 8.2,
                            fontWeight: 700,
                            letterSpacing: "0.06em",
                            color: "var(--text-soft)",
                          }}
                        >
                          {m.label}
                        </span>
                        <span
                          style={{
                            fontSize: 13,
                            fontWeight: 700,
                            color: m.accent || "var(--text-value)",
                            whiteSpace: "nowrap",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                          }}
                        >
                          {m.value}
                        </span>
                        {m.sub && (
                          <span
                            style={{
                              fontSize: 8.5,
                              color: "var(--text-soft)",
                              whiteSpace: "nowrap",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                            }}
                          >
                            {m.sub}
                          </span>
                        )}
                      </div>
                    ))}
                  </div>

                  {marineSummary.safety?.summary && (
                    <div
                      style={{
                        fontSize: 9.5,
                        color: "var(--text-soft)",
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                      }}
                    >
                      <strong style={{ color: sCol.fg }}>ASSESSMENT:</strong>
                      <span>{marineSummary.safety.summary}</span>
                      <span style={{ marginLeft: "auto", opacity: 0.78, fontSize: 8.8 }}>
                        Snapshot packet — 48h wave/tide time series unavailable offline
                      </span>
                    </div>
                  )}
                </div>
              );
            })()
          ) : (
            /* Full 48-hour Dual-Axis Marine Swell, Wave Height, Period & NOAA Tide Meteogram */
            <>
              <div
                style={{
                  position: "relative",
                  display: "flex",
                  flexDirection: "column",
                  minHeight: 0,
                }}
              >
                {/* Compact Legend & Safety Status Bar */}
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    fontSize: 9.2,
                    color: "var(--text-soft)",
                    marginBottom: 2,
                    gap: 6,
                    minHeight: 16,
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                  }}
                >
                  <div
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 5,
                      flexShrink: 0,
                    }}
                  >
                    <strong style={{ color: "#22d3ee" }}>━ Wave</strong>
                    <strong style={{ color: "#38bdf8" }}>┄ Swell</strong>
                    <strong style={{ color: "#fbbf24" }}>━ Per</strong>
                  </div>

                  <div
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 5,
                      minWidth: 0,
                      overflow: "hidden",
                    }}
                  >
                    {marineSummary.safety && (() => {
                      const sCol = safetyColors(
                        marineSummary.safety.tone,
                        marineSummary.safety.rating
                      );
                      return (
                        <span
                          title={marineSummary.safety.summary}
                          style={{
                            padding: "0 5px",
                            borderRadius: 999,
                            fontSize: 8.5,
                            fontWeight: 800,
                            letterSpacing: "0.05em",
                            color: sCol.fg,
                            background: sCol.bg,
                            border: `1px solid ${sCol.border}`,
                            lineHeight: 1.4,
                            flexShrink: 0,
                          }}
                        >
                          {marineSummary.safety.rating}
                        </span>
                      );
                    })()}
                    <span
                      style={{ color: "#2dd4bf", fontWeight: 700, flexShrink: 0 }}
                      title="Sea Surface Temperature"
                    >
                      {fmtSst(marineSummary.sstC, marineSummary.sstF, units)}
                    </span>
                    {marineSummary.douglasLabel && (
                      <span
                        title={marineSummary.douglasLabel}
                        style={{
                          color: "var(--text-value)",
                          fontWeight: 600,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                      >
                        {marineSummary.douglasLabel}
                      </span>
                    )}
                    {marineSummary.beaufort && (
                      <span
                        title={`Beaufort ${marineSummary.beaufort.force}: ${marineSummary.beaufort.label}`}
                        style={{
                          padding: "0 4px",
                          borderRadius: 2,
                          fontSize: 8.4,
                          fontWeight: 700,
                          color: "var(--text-value)",
                          background: "var(--panel-alt)",
                          border: "1px solid var(--border)",
                          flexShrink: 0,
                        }}
                      >
                        BF {marineSummary.beaufort.force}
                      </span>
                    )}
                  </div>
                </div>

                {/* Dual-Axis Marine SVG Frame */}
                <div style={{ position: "relative", flex: 1, minHeight: 0 }}>
                  <svg
                    viewBox={`0 0 ${W} ${H}`}
                    tabIndex={0}
                    style={{
                      width: "100%",
                      height: "100%",
                      display: "block",
                      cursor: "crosshair",
                      outline: "none",
                    }}
                    onMouseLeave={() => setHoverIdx(null)}
                    onMouseMove={(e) => {
                      const idx = clientEventToIdx(e);
                      if (idx !== null) setHoverIdx(idx);
                    }}
                    onClick={(e) => {
                      const idx = clientEventToIdx(e);
                      if (idx === null) return;
                      togglePin(idx);
                    }}
                  >
                    <defs>
                      <linearGradient id={`${gid}-waveGrad`} x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor="#06b6d4" stopOpacity="0.34" />
                        <stop offset="55%" stopColor="#0891b2" stopOpacity="0.14" />
                        <stop offset="100%" stopColor="#0e7490" stopOpacity="0.02" />
                      </linearGradient>
                      <filter
                        id={`${gid}-waveGlow`}
                        x="-8%"
                        y="-20%"
                        width="116%"
                        height="140%"
                      >
                        <feGaussianBlur stdDeviation="1.35" result="blur" />
                        <feMerge>
                          <feMergeNode in="blur" />
                          <feMergeNode in="SourceGraphic" />
                        </feMerge>
                      </filter>
                    </defs>

                    {/* 1. Daylight / Twilight / Nighttime vertical shading bands */}
                    {dayNightBands.map((b, idx) => (
                      <rect
                        key={idx}
                        x={b.x}
                        y={padT}
                        width={b.w}
                        height={plotH}
                        fill={
                          b.kind === "night"
                            ? "rgba(2, 6, 16, 0.34)"
                            : b.kind === "twilight"
                            ? "rgba(245, 158, 11, 0.08)"
                            : "rgba(255, 236, 185, 0.032)"
                        }
                      />
                    ))}

                    {/* 2. Dual Y-Axis Unit Micro-Headers */}
                    <text
                      x={padL - 5}
                      y={padT - 6}
                      textAnchor="end"
                      fill="#22d3ee"
                      fontSize="8"
                      fontWeight="700"
                      letterSpacing="0.04em"
                    >
                      WV {marineHeightUnit}
                    </text>
                    <text
                      x={W - padR + 5}
                      y={padT - 6}
                      textAnchor="start"
                      fill="#fbbf24"
                      fontSize="8"
                      fontWeight="700"
                      letterSpacing="0.04em"
                    >
                      PER s
                    </text>

                    {/* 3. Plot Gridlines & Dual Y-Axis Ticks */}
                    {[0, 1, 2, 3, 4].map((idx) => {
                      const frac = idx / 4;
                      const y = padT + frac * plotH;
                      const tickIdx = 4 - idx;
                      const leftVal = waveScale.ticks[tickIdx] ?? 0;
                      const rightVal = periodScale.ticks[tickIdx] ?? 0;
                      return (
                        <g key={idx}>
                          <line
                            x1={padL}
                            x2={W - padR}
                            y1={y}
                            y2={y}
                            stroke="rgba(148,163,184,0.26)"
                            strokeDasharray={idx === 4 ? undefined : "2 3"}
                          />
                          <text
                            x={padL - 5}
                            y={y + 3}
                            textAnchor="end"
                            fill="var(--text-soft)"
                            fontSize="8.8"
                            fontWeight="500"
                          >
                            {formatTickVal(leftVal)}
                          </text>
                          <text
                            x={W - padR + 5}
                            y={y + 3}
                            textAnchor="start"
                            fill="#fbbf24"
                            fontSize="8.6"
                            fontWeight="500"
                            opacity={0.9}
                          >
                            {formatTickVal(rightVal)}s
                          </text>
                        </g>
                      );
                    })}

                    {/* Plot frame left / right / bottom axes */}
                    <line
                      x1={padL}
                      x2={padL}
                      y1={padT}
                      y2={baseY}
                      stroke="var(--border)"
                      strokeWidth="0.9"
                      opacity={0.9}
                    />
                    <line
                      x1={W - padR}
                      x2={W - padR}
                      y1={padT}
                      y2={baseY}
                      stroke="var(--border)"
                      strokeWidth="0.9"
                      opacity={0.9}
                    />
                    <line
                      x1={padL}
                      x2={W - padR}
                      y1={baseY}
                      y2={baseY}
                      stroke="var(--border)"
                      strokeWidth="1"
                    />

                    {/* 4. Sunrise / Sunset vertical markers */}
                    {solarMarkers.map((m, idx) => (
                      <g key={idx}>
                        <line
                          x1={m.x}
                          x2={m.x}
                          y1={padT}
                          y2={baseY}
                          stroke={
                            m.kind === "sunrise"
                              ? "rgba(251, 191, 36, 0.32)"
                              : "rgba(167, 139, 250, 0.32)"
                          }
                          strokeWidth="0.85"
                          strokeDasharray="2 2.5"
                        />
                        <text
                          x={m.x + 2.5}
                          y={padT + 16}
                          fill={
                            m.kind === "sunrise"
                              ? "rgba(251, 191, 36, 0.78)"
                              : "rgba(196, 181, 253, 0.78)"
                          }
                          fontSize="6.8"
                          fontWeight="700"
                        >
                          {m.kind === "sunrise" ? "☀↑" : "☀↓"}
                        </text>
                      </g>
                    ))}

                    {/* 5. Marine Series (Ocean Area -> Period -> Swell -> Glowing Wave) */}
                    {marineChart.waveAreaPath && (
                      <path
                        d={marineChart.waveAreaPath}
                        fill={`url(#${gid}-waveGrad)`}
                      />
                    )}
                    {marineChart.periodLinePath && (
                      <>
                        <path
                          d={marineChart.periodLinePath}
                          fill="none"
                          stroke="var(--bg)"
                          strokeWidth="2.6"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          opacity={0.5}
                        />
                        <path
                          d={marineChart.periodLinePath}
                          fill="none"
                          stroke="#fbbf24"
                          strokeWidth="1.45"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          opacity={0.88}
                        />
                      </>
                    )}
                    {marineChart.swellLinePath && (
                      <>
                        <path
                          d={marineChart.swellLinePath}
                          fill="none"
                          stroke="var(--bg)"
                          strokeWidth="2.8"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          opacity={0.55}
                        />
                        <path
                          d={marineChart.swellLinePath}
                          fill="none"
                          stroke="#38bdf8"
                          strokeWidth="1.65"
                          strokeDasharray="3.5 2.5"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </>
                    )}
                    {marineChart.waveLinePath && (
                      <>
                        <path
                          d={marineChart.waveLinePath}
                          fill="none"
                          stroke="var(--bg)"
                          strokeWidth="4"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          opacity={0.72}
                        />
                        <path
                          d={marineChart.waveLinePath}
                          fill="none"
                          stroke="#22d3ee"
                          strokeWidth="2.2"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          filter={`url(#${gid}-waveGlow)`}
                        />
                      </>
                    )}

                    {/* 6. NOAA CO-OPS High/Low Tide Triangle Markers */}
                    {marineChart.tideMarkers.map((tm, i) => {
                      const isHigh = tm.type === "H";
                      const lbl = `${tm.type} ${tm.heightLabel}`;
                      const pillW = lbl.length * 4.1 + 7;
                      const pillX = clamp(tm.x - pillW / 2, padL + 2, W - padR - pillW - 2);
                      const color = isHigh ? "#67e8f9" : "#94a3b8";
                      const nearNow =
                        marineChart.xs.length > 0 &&
                        Number.isFinite(marineChart.xs[0]) &&
                        Math.abs(pillX - marineChart.xs[0]) < 28;
                      const hPillY = nearNow ? padT + 15 : padT + 5;
                      return (
                        <g key={`${tm.type}-${tm.timeUtc}-${i}`}>
                          <title>
                            {isHigh ? "High Tide" : "Low Tide"} {tm.heightLabel} at {tm.timeUtc}
                          </title>
                          {isHigh ? (
                            <>
                              <line
                                x1={tm.x}
                                x2={tm.x}
                                y1={padT}
                                y2={hPillY + 9}
                                stroke="rgba(103, 232, 249, 0.35)"
                                strokeWidth="0.7"
                                strokeDasharray="1.5 2"
                              />
                              <polygon
                                points={`${tm.x},${padT - 1} ${tm.x - 3.2},${padT + 4} ${
                                  tm.x + 3.2
                                },${padT + 4}`}
                                fill="#22d3ee"
                                stroke="var(--bg)"
                                strokeWidth="0.5"
                              />
                              {tm.showLabel && (
                                <>
                                  <rect
                                    x={pillX}
                                    y={hPillY}
                                    width={pillW}
                                    height={9.5}
                                    rx={2}
                                    fill="var(--bar)"
                                    stroke="rgba(34, 211, 238, 0.55)"
                                    strokeWidth="0.55"
                                    opacity={0.9}
                                  />
                                  <text
                                    x={pillX + pillW / 2}
                                    y={hPillY + 7}
                                    textAnchor="middle"
                                    fill={color}
                                    fontSize="6.6"
                                    fontWeight="700"
                                  >
                                    {lbl}
                                  </text>
                                </>
                              )}
                            </>
                          ) : (
                            <>
                              <polygon
                                points={`${tm.x},${baseY + 1} ${tm.x - 3.2},${baseY - 4} ${
                                  tm.x + 3.2
                                },${baseY - 4}`}
                                fill="#94a3b8"
                                stroke="var(--bg)"
                                strokeWidth="0.5"
                              />
                              {tm.showLabel && (
                                <>
                                  <rect
                                    x={pillX}
                                    y={baseY - 14.5}
                                    width={pillW}
                                    height={9.5}
                                    rx={2}
                                    fill="var(--bar)"
                                    stroke="rgba(148, 163, 184, 0.55)"
                                    strokeWidth="0.55"
                                    opacity={0.9}
                                  />
                                  <text
                                    x={pillX + pillW / 2}
                                    y={baseY - 7.5}
                                    textAnchor="middle"
                                    fill="#cbd5e1"
                                    fontSize="6.6"
                                    fontWeight="700"
                                  >
                                    {lbl}
                                  </text>
                                </>
                              )}
                            </>
                          )}
                        </g>
                      );
                    })}

                    {/* 7. X-axis time ticks */}
                    {marineChart.xTicks.map((tick) => (
                      <text
                        key={tick.idx}
                        x={tick.x}
                        y={H - 6}
                        textAnchor="middle"
                        fill={tick.isDayMark ? "var(--accent-soft)" : "var(--text-soft)"}
                        fontSize="8.6"
                        fontWeight={tick.isDayMark ? "700" : "500"}
                      >
                        {tick.label}
                      </text>
                    ))}

                    {/* 8. NOW vertical anchor line at offset 0 */}
                    {marineChart.xs.length > 0 && Number.isFinite(marineChart.xs[0]) && (
                      <g>
                        <line
                          x1={marineChart.xs[0]}
                          x2={marineChart.xs[0]}
                          y1={padT}
                          y2={baseY}
                          stroke="var(--ok)"
                          strokeWidth="1"
                          strokeDasharray="2 2"
                          opacity={0.78}
                        />
                        <rect
                          x={marineChart.xs[0] + 2}
                          y={padT + 2}
                          width={23}
                          height={10}
                          rx={2}
                          fill="var(--ok-bg)"
                          stroke="var(--ok)"
                          strokeWidth="0.6"
                          opacity={0.94}
                        />
                        <text
                          x={marineChart.xs[0] + 13.5}
                          y={padT + 9.2}
                          textAnchor="middle"
                          fill="var(--ok)"
                          fontSize="7"
                          fontWeight="700"
                        >
                          NOW
                        </text>
                      </g>
                    )}

                    {/* 9. Map Forecast Scrubber Sync Marker (amber dashed line) */}
                    {mapScrubber && mapScrubber.status === "in-range" && (() => {
                      const pillW = mapScrubber.label.length * 4.6 + 9;
                      const pillX = clamp(
                        mapScrubber.x - pillW / 2,
                        padL + 2,
                        W - padR - pillW - 2
                      );
                      return (
                        <g>
                          <line
                            x1={mapScrubber.x}
                            x2={mapScrubber.x}
                            y1={padT}
                            y2={baseY}
                            stroke="var(--warn)"
                            strokeWidth="1.4"
                            strokeDasharray="4 2.5"
                            opacity={0.95}
                          />
                          <polygon
                            points={`${mapScrubber.x},${padT + 4} ${
                              mapScrubber.x - 3.2
                            },${padT - 0.5} ${mapScrubber.x + 3.2},${padT - 0.5}`}
                            fill="var(--warn)"
                          />
                          <rect
                            x={pillX}
                            y={mapPillY}
                            width={pillW}
                            height={10.5}
                            rx={2}
                            fill="var(--warn-bg)"
                            stroke="var(--warn)"
                            strokeWidth="0.75"
                            opacity={0.96}
                          />
                          <text
                            x={pillX + pillW / 2}
                            y={mapPillY + 7.6}
                            textAnchor="middle"
                            fill="var(--warn)"
                            fontSize="7"
                            fontWeight="700"
                          >
                            {mapScrubber.label}
                          </text>
                        </g>
                      );
                    })()}

                    {mapScrubber && mapScrubber.status === "beyond" && (() => {
                      const text = `${mapScrubber.label} →`;
                      const pillW = text.length * 4.6 + 8;
                      const pillX = W - padR - pillW - 2;
                      return (
                        <g>
                          <rect
                            x={pillX}
                            y={padT + 2}
                            width={pillW}
                            height={10.5}
                            rx={2}
                            fill="var(--warn-bg)"
                            stroke="var(--warn)"
                            strokeWidth="0.7"
                          />
                          <text
                            x={pillX + pillW / 2}
                            y={padT + 9.5}
                            textAnchor="middle"
                            fill="var(--warn)"
                            fontSize="7"
                            fontWeight="700"
                          >
                            {text}
                          </text>
                        </g>
                      );
                    })()}

                    {/* 10. Pinned Comparison Hour Marker */}
                    {validPinnedIdx != null && pinX != null && Number.isFinite(pinX) && (
                      <g>
                        <line
                          x1={pinX}
                          x2={pinX}
                          y1={padT}
                          y2={baseY}
                          stroke="#38bdf8"
                          strokeWidth="1.2"
                          strokeDasharray="3 2"
                          opacity={0.9}
                        />
                        <polygon
                          points={`${pinX},${padT - 2.5} ${pinX + 3.5},${
                            padT + 1.5
                          } ${pinX},${padT + 5.5} ${pinX - 3.5},${padT + 1.5}`}
                          fill="#38bdf8"
                          stroke="var(--bg)"
                          strokeWidth="0.7"
                        />
                        {marineChart.periodYs[validPinnedIdx] != null && (
                          <circle
                            cx={pinX}
                            cy={marineChart.periodYs[validPinnedIdx] as number}
                            r={2.8}
                            fill="var(--bg)"
                            stroke="#fbbf24"
                            strokeWidth="1.4"
                          />
                        )}
                        {marineChart.swellYs[validPinnedIdx] != null && (
                          <circle
                            cx={pinX}
                            cy={marineChart.swellYs[validPinnedIdx] as number}
                            r={3}
                            fill="var(--bg)"
                            stroke="#38bdf8"
                            strokeWidth="1.4"
                          />
                        )}
                        {marineChart.waveYs[validPinnedIdx] != null && (
                          <circle
                            cx={pinX}
                            cy={marineChart.waveYs[validPinnedIdx] as number}
                            r={3.7}
                            fill="var(--bg)"
                            stroke="#22d3ee"
                            strokeWidth="1.7"
                          />
                        )}
                      </g>
                    )}

                    {/* 11. Hover Crosshair & Value Dots */}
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
                          opacity={0.82}
                        />
                        {marineChart.periodYs[validHoverIdx] != null && (
                          <circle
                            cx={hoverX}
                            cy={marineChart.periodYs[validHoverIdx] as number}
                            r={2.9}
                            fill="#fbbf24"
                            stroke="var(--bg)"
                            strokeWidth="1"
                          />
                        )}
                        {marineChart.swellYs[validHoverIdx] != null && (
                          <circle
                            cx={hoverX}
                            cy={marineChart.swellYs[validHoverIdx] as number}
                            r={3.1}
                            fill="#38bdf8"
                            stroke="var(--bg)"
                            strokeWidth="1"
                          />
                        )}
                        {marineChart.waveYs[validHoverIdx] != null && (
                          <circle
                            cx={hoverX}
                            cy={marineChart.waveYs[validHoverIdx] as number}
                            r={3.9}
                            fill="#22d3ee"
                            stroke="var(--bg)"
                            strokeWidth="1.1"
                          />
                        )}
                        {(() => {
                          const flagTxt = fmtIsoHHMM(marinePoints[validHoverIdx]?.time, "");
                          if (!flagTxt) return null;
                          const fw = 30;
                          const fx = clamp(hoverX - fw / 2, padL, W - padR - fw);
                          return (
                            <g>
                              <rect
                                x={fx}
                                y={baseY + 2}
                                width={fw}
                                height={12}
                                rx={2}
                                fill="var(--sel-bg)"
                                stroke="#22d3ee"
                                strokeWidth="0.7"
                              />
                              <text
                                x={fx + fw / 2}
                                y={baseY + 10.6}
                                textAnchor="middle"
                                fill="var(--text-value)"
                                fontSize="7.8"
                                fontWeight="700"
                              >
                                {flagTxt}
                              </text>
                            </g>
                          );
                        })()}
                      </g>
                    )}
                  </svg>

                  {/* Smart-Flipped Marine Hover Tooltip */}
                  {hoveredMarine && validHoverIdx !== null && (
                    <div
                      className="meteo-tooltip"
                      style={{
                        ...tooltipPosStyle,
                        background: "var(--bar)",
                        opacity: 0.98,
                        borderColor: "rgba(34, 211, 238, 0.55)",
                        minWidth: 162,
                        maxWidth: 208,
                        padding: "4px 6px",
                        fontSize: 9,
                        lineHeight: 1.32,
                      }}
                    >
                      <div
                        className="meteo-tip-head"
                        style={{ marginBottom: 2, paddingBottom: 1.5 }}
                      >
                        <span>
                          {fmtIsoMMDD(hoveredMarine.time)} {fmtIsoHHMM(hoveredMarine.time)}{" "}
                          <span style={{ color: "var(--text-soft)", fontWeight: 500 }}>
                            (
                            {Math.round(hoveredMarine.offset_h) === 0
                              ? "NOW"
                              : `+${Math.round(hoveredMarine.offset_h)}h`}
                            )
                          </span>
                        </span>
                        <span style={{ color: "#22d3ee" }}>
                          {hoveredMarine.waveDirCard || "MARINE"}
                        </span>
                      </div>
                      <div className="meteo-tip-grid" style={{ gap: 1 }}>
                        <span>
                          WAVE{" "}
                          <strong style={{ color: "#22d3ee" }}>
                            {fmtWaveHeight(hoveredMarine.waveM, hoveredMarine.waveFt, units)}
                          </strong>{" "}
                          · SWELL{" "}
                          <strong style={{ color: "#38bdf8" }}>
                            {fmtWaveHeight(hoveredMarine.swellM, hoveredMarine.swellFt, units)}
                          </strong>
                        </span>
                        <span>
                          PERIOD{" "}
                          <strong style={{ color: "#fbbf24" }}>
                            {hoveredMarine.periodS !== null
                              ? `${hoveredMarine.periodS.toFixed(1)}s`
                              : "—"}
                          </strong>
                          {hoveredMarine.swellPeriodS !== null &&
                          (hoveredMarine.periodS === null ||
                            Math.abs(hoveredMarine.swellPeriodS - hoveredMarine.periodS) >= 0.2)
                            ? ` · SW ${hoveredMarine.swellPeriodS.toFixed(1)}s`
                            : ""}
                        </span>
                        <span>
                          WIND WV{" "}
                          <strong>
                            {fmtWaveHeight(
                              hoveredMarine.windWaveM,
                              hoveredMarine.windWaveFt,
                              units
                            )}
                          </strong>{" "}
                          · SST{" "}
                          <strong style={{ color: "#2dd4bf" }}>
                            {fmtSst(hoveredMarine.sstC, hoveredMarine.sstF, units)}
                          </strong>
                        </span>
                        {marineHoverDelta && !marineHoverDelta.isNow && (
                          <span
                            style={{
                              borderTop: "1px dashed var(--border)",
                              paddingTop: 1.5,
                              marginTop: 1,
                              fontSize: 8.5,
                              color: "var(--accent-soft)",
                            }}
                          >
                            vs NOW: <strong>{marineHoverDelta.compact}</strong>
                          </span>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Idle Pinned Comparison Card (Marine) */}
                  {!hoveredMarine &&
                    pinnedMarine &&
                    validPinnedIdx !== null &&
                    marinePinDelta && (
                      <div
                        className="meteo-tooltip"
                        style={{
                          ...pinCardPosStyle,
                          pointerEvents: "auto",
                          borderColor: "#22d3ee",
                          minWidth: 158,
                          maxWidth: 215,
                        }}
                      >
                        <div className="meteo-tip-head">
                          <span style={{ color: "#22d3ee" }}>
                            PIN {marinePinDelta.offsetLbl} · {fmtIsoHHMM(pinnedMarine.time)}
                          </span>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setPin(null);
                            }}
                            aria-label="Unpin comparison hour"
                            style={{
                              background: "transparent",
                              border: "none",
                              color: "var(--text-soft)",
                              cursor: "pointer",
                              fontSize: 11,
                              lineHeight: 1,
                              fontFamily: "var(--font-mono)",
                            }}
                          >
                            ×
                          </button>
                        </div>
                        <div className="meteo-tip-grid">
                          <span>
                            WV{" "}
                            <strong style={{ color: "#22d3ee" }}>
                              {fmtWaveHeight(pinnedMarine.waveM, pinnedMarine.waveFt, units)}
                            </strong>{" "}
                            · SW{" "}
                            <strong style={{ color: "#38bdf8" }}>
                              {fmtWaveHeight(pinnedMarine.swellM, pinnedMarine.swellFt, units)}
                            </strong>
                          </span>
                          <span>
                            PER{" "}
                            <strong style={{ color: "#fbbf24" }}>
                              {pinnedMarine.periodS !== null
                                ? `${pinnedMarine.periodS.toFixed(1)}s`
                                : "—"}
                            </strong>{" "}
                            · SST{" "}
                            <strong style={{ color: "#2dd4bf" }}>
                              {fmtSst(pinnedMarine.sstC, pinnedMarine.sstF, units)}
                            </strong>
                          </span>
                          <span style={{ color: "var(--accent-soft)", fontWeight: 700 }}>
                            {marinePinDelta.compact}
                          </span>
                        </div>
                      </div>
                    )}
                </div>
              </div>

              {/* Right-hand Marine Summary & NOAA CO-OPS Tides Rail */}
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  minHeight: 0,
                  borderLeft: "1px solid var(--border)",
                  paddingLeft: 8,
                  gap: 5,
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
                    color: "#22d3ee",
                    flexShrink: 0,
                  }}
                >
                  <span>MARINE & TIDES</span>
                  {marinePinDelta ? (
                    <button
                      type="button"
                      onClick={() => setPin(null)}
                      title="Click or press Esc to unpin"
                      style={{
                        background: "var(--sel-bg)",
                        border: "1px solid rgba(34, 211, 238, 0.5)",
                        borderRadius: 3,
                        color: "#22d3ee",
                        fontSize: 8.4,
                        fontWeight: 700,
                        padding: "0 4px",
                        cursor: "pointer",
                        fontFamily: "var(--font-mono)",
                      }}
                    >
                      PIN {marinePinDelta.offsetLbl} ×
                    </button>
                  ) : (
                    <span style={{ color: "var(--text-soft)", fontWeight: 600 }}>
                      {marine?.tides?.datum || "48H SWELL"}
                    </span>
                  )}
                </div>

                {/* Compact Current Sea-State Readout */}
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "1fr 1fr",
                    gap: "3px 6px",
                    fontSize: 9.5,
                    paddingBottom: 4,
                    borderBottom: "1px dashed color-mix(in srgb, var(--border) 65%, transparent)",
                    flexShrink: 0,
                  }}
                >
                  <div style={{ color: "var(--text-soft)" }}>
                    WV{" "}
                    <strong style={{ color: "#22d3ee" }}>
                      {fmtWaveCompact(marineSummary.waveM, marineSummary.waveFt, units)}
                    </strong>
                    {marineSummary.waveDirCard ? ` ${marineSummary.waveDirCard}` : ""}
                  </div>
                  <div style={{ color: "var(--text-soft)", textAlign: "right" }}>
                    SW{" "}
                    <strong style={{ color: "#38bdf8" }}>
                      {fmtWaveCompact(marineSummary.swellM, marineSummary.swellFt, units)}
                    </strong>
                    {marineSummary.swellPeriodS !== null
                      ? ` ${marineSummary.swellPeriodS.toFixed(0)}s`
                      : ""}
                    {marineSummary.swellDirCard ? ` ${marineSummary.swellDirCard}` : ""}
                  </div>
                  <div style={{ color: "var(--text-soft)" }}>
                    WW{" "}
                    <strong style={{ color: "var(--text-value)" }}>
                      {fmtWaveCompact(marineSummary.windWaveM, marineSummary.windWaveFt, units)}
                    </strong>
                  </div>
                  <div style={{ color: "var(--text-soft)", textAlign: "right" }}>
                    {marine?.nearest_buoy ? (
                      <span title={`NDBC Buoy ${marine.nearest_buoy.station_id}`}>
                        B:{marine.nearest_buoy.station_id}{" "}
                        {marine.nearest_buoy.distance_nm != null
                          ? `${marine.nearest_buoy.distance_nm.toFixed(0)}nm`
                          : ""}
                      </span>
                    ) : (
                      <span>
                        {marineSummary.beaufort?.label || "—"}
                      </span>
                    )}
                  </div>
                </div>

                {/* NOAA CO-OPS High/Low Tides Table */}
                <div style={{ overflowY: "auto", flex: 1, minHeight: 0 }}>
                  {marine?.tides?.predictions?.length ? (
                    <>
                      <div
                        style={{
                          fontSize: 8.4,
                          fontWeight: 700,
                          color: "var(--text-soft)",
                          letterSpacing: "0.04em",
                          marginBottom: 2,
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                        title={`NOAA CO-OPS ${marine.tides.station_id} · ${marine.tides.station_name}`}
                      >
                        {marine.tides.station_name} ({marine.tides.station_id})
                      </div>
                      <table
                        style={{
                          width: "100%",
                          borderCollapse: "collapse",
                          fontSize: 9.8,
                        }}
                      >
                        <tbody>
                          {marine.tides.predictions.slice(0, 8).map((pred, i) => {
                            const isHigh = pred.type === "H";
                            const hVal =
                              units === "metric"
                                ? `${finiteOr(pred.height_m, 0).toFixed(2)} m`
                                : `${finiteOr(pred.height_ft, 0).toFixed(2)} ft`;
                            return (
                              <tr
                                key={`${pred.time_utc}-${i}`}
                                style={{
                                  borderBottom: "1px dashed rgba(255,255,255,0.06)",
                                }}
                                title={pred.time_utc}
                              >
                                <td
                                  style={{
                                    padding: "2px 0",
                                    color: isHigh ? "#22d3ee" : "#94a3b8",
                                    fontWeight: 700,
                                    width: 28,
                                  }}
                                >
                                  {isHigh ? "▲ H" : "▼ L"}
                                </td>
                                <td style={{ color: "var(--text-soft)", fontSize: 9.2 }}>
                                  {fmtTideUtcShort(pred.time_utc)}
                                </td>
                                <td
                                  style={{
                                    textAlign: "right",
                                    color: "var(--text-value)",
                                    fontWeight: 600,
                                  }}
                                >
                                  {hVal}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </>
                  ) : (
                    <div style={{ fontSize: 9.5, color: "var(--text-soft)", padding: "6px 0" }}>
                      {marineSummary.safety?.summary ||
                        "No NOAA CO-OPS tide station within range."}
                    </div>
                  )}
                </div>
              </div>
            </>
          )
        ) : tab === "7day" ? (
          /* Compact, zero-clip 7-Day Horizontal Outlook Rows (all 7 days visible) */
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              minHeight: 0,
              overflowY: "auto",
            }}
          >
            <div
              style={{
                display: "grid",
                gridTemplateColumns:
                  "86px minmax(100px, 1.05fr) minmax(144px, 1.75fr) 58px 104px 62px",
                gap: 8,
                alignItems: "center",
                padding: "1px 8px 3px",
                borderBottom: "1px solid var(--border)",
                fontSize: 9,
                fontWeight: 700,
                letterSpacing: "0.06em",
                color: "var(--text-soft)",
                flexShrink: 0,
              }}
            >
              <span>DAY</span>
              <span>CONDITION</span>
              <span style={{ textAlign: "center" }}>7-DAY RANGE</span>
              <span style={{ textAlign: "center" }}>POP</span>
              <span style={{ textAlign: "right" }}>WIND / GUST</span>
              <span style={{ textAlign: "right" }}>UV</span>
            </div>

            {daily.length === 0 ? (
              <div
                style={{
                  padding: 18,
                  textAlign: "center",
                  color: "var(--text-soft)",
                  fontSize: 11,
                }}
              >
                Awaiting 7-day forecast data…
              </div>
            ) : (
              daily.map((d, i) => {
                const dt = new Date(d.date + "T12:00:00");
                const dayLabel =
                  i === 0
                    ? "TODAY"
                    : Number.isNaN(dt.getTime())
                    ? "DAY"
                    : dt
                        .toLocaleDateString("en-US", { weekday: "short" })
                        .toUpperCase();
                const hasRange = d.temp_min_c != null && d.temp_max_c != null;
                const loC = toTempC(d.temp_min_c, d.temp_min_f) ?? daySpan.minC;
                const hiC = toTempC(d.temp_max_c, d.temp_max_f) ?? daySpan.maxC;
                const leftPct = clamp(
                  ((loC - daySpan.minC) / daySpan.spanC) * 100,
                  0,
                  93
                );
                const rawWidthPct = ((hiC - loC) / daySpan.spanC) * 100;
                const widthPct = clamp(rawWidthPct, 7, 100 - leftPct);

                // Cold -> warm color ramp mapped across the 7-day min/max span
                const relColorAt = (tC: number) => {
                  const frac = clamp((tC - daySpan.minC) / daySpan.spanC, 0, 1);
                  const stops: [number, number, number, number][] = [
                    [0.0, 56, 189, 248], // cold sky blue
                    [0.35, 45, 212, 191], // cool teal
                    [0.68, 250, 204, 21], // warm gold
                    [1.0, 249, 115, 22], // warmest orange
                  ];
                  for (let s = 0; s < stops.length - 1; s++) {
                    const [p0, r0, g0, b0] = stops[s];
                    const [p1, r1, g1, b1] = stops[s + 1];
                    if (frac >= p0 && frac <= p1) {
                      const f = (frac - p0) / Math.max(0.001, p1 - p0);
                      return `rgb(${Math.round(r0 + (r1 - r0) * f)}, ${Math.round(
                        g0 + (g1 - g0) * f
                      )}, ${Math.round(b0 + (b1 - b0) * f)})`;
                    }
                  }
                  return "#f97316";
                };
                const midC = (loC + hiC) / 2;

                const curTempC = toTempC(cur?.temp_c, cur?.temp_f);
                const showCurDot =
                  i === 0 &&
                  curTempC !== null &&
                  curTempC >= loC - 0.5 &&
                  curTempC <= hiC + 0.5;
                const curDotPct = showCurDot
                  ? clamp(
                      ((curTempC - daySpan.minC) / daySpan.spanC) * 100,
                      leftPct + 1,
                      leftPct + widthPct - 1
                    )
                  : null;

                const pop = Math.round(clamp(finiteOr(d.precip_prob_max, 0), 0, 100));
                const popLabel = d.precip_prob_max == null ? "—" : pop + "%";
                const precipTitle = `${popLabel} max · Total ${d.precip_sum_mm?.toFixed(1) ?? "—"}mm · Snow ${d.snowfall_sum_cm?.toFixed(1) ?? "—"}cm`;

                const windVal = d.wind_max_kt == null ? null
                  : Math.round(d.wind_max_kt * (units === "metric" ? 1.852 : 1));
                const gustVal =
                  d.gust_max_kt != null
                    ? units === "metric"
                      ? Math.round(d.gust_max_kt * 1.852)
                      : Math.round(d.gust_max_kt)
                    : null;
                const gustDeltaMin = units === "metric" ? 7 : 4;
                const showGust = gustVal !== null && (windVal == null || gustVal > windVal + gustDeltaMin);

                const uv = finiteOr(d.uv_max, 0);
                const uvColor = d.uv_max == null ? "var(--text-soft)" :
                  uv >= 8
                    ? "var(--err)"
                    : uv >= 6
                    ? "var(--warn)"
                    : uv >= 3
                    ? "#facc15"
                    : "var(--ok)";

                const isHovered = hoveredDayIdx === i;
                const rowBg = isHovered
                  ? "var(--sel-bg)"
                  : i % 2 === 0
                  ? "rgba(148, 163, 184, 0.065)"
                  : "transparent";

                return (
                  <div
                    key={d.date}
                    onMouseEnter={() => setHoveredDayIdx(i)}
                    onMouseLeave={() => setHoveredDayIdx(null)}
                    style={{
                      display: "grid",
                      gridTemplateColumns:
                        "86px minmax(100px, 1.05fr) minmax(144px, 1.75fr) 58px 104px 62px",
                      gap: 8,
                      alignItems: "center",
                      padding: "3px 8px",
                      minHeight: 21,
                      flex: "1 0 auto",
                      borderRadius: 3,
                      background: rowBg,
                      borderBottom:
                        i < daily.length - 1
                          ? "1px dashed color-mix(in srgb, var(--border) 55%, transparent)"
                          : "none",
                      borderLeft:
                        i === 0
                          ? "2px solid var(--accent)"
                          : "2px solid transparent",
                      transition: "background 0.12s ease",
                    }}
                  >
                    {/* Day + Date inline */}
                    <div
                      style={{
                        display: "flex",
                        alignItems: "baseline",
                        gap: 5,
                        whiteSpace: "nowrap",
                      }}
                    >
                      <strong
                        style={{
                          fontSize: 10,
                          color: i === 0 ? "var(--accent)" : "var(--text-value)",
                          letterSpacing: "0.03em",
                          minWidth: 34,
                        }}
                      >
                        {dayLabel}
                      </strong>
                      <span style={{ fontSize: 9, color: "var(--text-soft)" }}>
                        {fmtIsoMMDD(d.date, d.date)}
                      </span>
                    </div>

                    {/* Condition Abbr + Description */}
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 5,
                        minWidth: 0,
                      }}
                      title={`${d.condition} · Sunrise ${fmtIsoHHMM(d.sunrise)} · Sunset ${fmtIsoHHMM(d.sunset)}`}
                    >
                      <span
                        style={{
                          fontSize: 9,
                          fontWeight: 700,
                          color: wxColor(d.condition_abbr),
                          padding: "0.5px 4px",
                          borderRadius: 3,
                          border: `1px solid color-mix(in srgb, ${wxColor(
                            d.condition_abbr
                          )} 55%, transparent)`,
                          background: "var(--bar)",
                          flexShrink: 0,
                          letterSpacing: "0.03em",
                          lineHeight: 1.25,
                        }}
                      >
                        {d.condition_abbr}
                      </span>
                      <span
                        style={{
                          fontSize: 9.8,
                          color: "var(--text-soft)",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {d.condition}
                      </span>
                    </div>

                    {/* Cold -> Warm Temp Range Bar */}
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 7,
                        minWidth: 0,
                      }}
                    >
                      <span
                        style={{
                          width: 34,
                          textAlign: "right",
                          fontSize: 10,
                          fontWeight: 600,
                          color: "var(--text-soft)",
                          flexShrink: 0,
                        }}
                      >
                        {fmtTemp(d.temp_min_f, d.temp_min_c, units)}
                      </span>
                      <div
                        style={{
                          position: "relative",
                          flex: 1,
                          height: 6,
                          borderRadius: 999,
                          background: "rgba(140, 165, 195, 0.14)",
                          border: "1px solid rgba(140, 165, 195, 0.18)",
                          minWidth: 48,
                        }}
                      >
                        <div
                          style={{
                            position: "absolute",
                            left: `${leftPct}%`,
                            width: hasRange ? `${widthPct}%` : 0,
                            top: -0.5,
                            bottom: -0.5,
                            borderRadius: 999,
                            background: `linear-gradient(90deg, ${relColorAt(
                              loC
                            )}, ${relColorAt(midC)}, ${relColorAt(hiC)})`,
                          }}
                        />
                        {hasRange && curDotPct !== null && (
                          <div
                            title={`Now: ${fmtTemp(cur?.temp_f, cur?.temp_c, units)}`}
                            style={{
                              position: "absolute",
                              left: `${curDotPct}%`,
                              top: "50%",
                              transform: "translate(-50%, -50%)",
                              width: 7,
                              height: 7,
                              borderRadius: "50%",
                              background: "var(--text-value)",
                              border: "1.5px solid var(--bg)",
                              boxShadow: "0 0 4px rgba(255,255,255,0.7)",
                            }}
                          />
                        )}
                      </div>
                      <span
                        style={{
                          width: 34,
                          textAlign: "left",
                          fontSize: 10,
                          fontWeight: 700,
                          color: "var(--text-value)",
                          flexShrink: 0,
                        }}
                      >
                        {fmtTemp(d.temp_max_f, d.temp_max_c, units)}
                      </span>
                    </div>

                    {/* Severity-Ramped Precip Probability Pill */}
                    <div style={{ display: "flex", justifyContent: "center" }}>
                      <span
                        title={precipTitle}
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 2.5,
                          padding: "0.5px 6px",
                          borderRadius: 999,
                          fontSize: 9.2,
                          fontWeight: 700,
                          background:
                            pop >= 80
                              ? "rgba(2, 132, 199, 0.36)"
                              : pop >= 50
                              ? "rgba(14, 165, 233, 0.22)"
                              : pop >= 25
                              ? "rgba(56, 189, 248, 0.11)"
                              : "var(--panel-alt)",
                          border: `1px solid ${
                            pop >= 80
                              ? "#7dd3fc"
                              : pop >= 50
                              ? "#38bdf8"
                              : pop >= 25
                              ? "rgba(56, 189, 248, 0.42)"
                              : "var(--border)"
                          }`,
                          color:
                            pop >= 80
                              ? "#e0f2fe"
                              : pop >= 50
                              ? "#bae6fd"
                              : pop >= 25
                              ? "#7dd3fc"
                              : "var(--text-soft)",
                          minWidth: 44,
                          justifyContent: "center",
                          lineHeight: 1.35,
                        }}
                      >
                        <svg
                          width="6.5"
                          height="8"
                          viewBox="0 0 8 10"
                          aria-hidden="true"
                          style={{ flexShrink: 0 }}
                        >
                          <path
                            d="M4 0.6 C4 0.6 0.8 4.6 0.8 6.6 A3.2 3.2 0 0 0 7.2 6.6 C7.2 4.6 4 0.6 4 0.6 Z"
                            fill="currentColor"
                            opacity={pop >= 20 ? 0.92 : 0.45}
                          />
                        </svg>
                        {popLabel}
                      </span>
                    </div>

                    {/* Wind + Gust Inline Micro-Readout (unambiguous G prefix) */}
                    <div
                      style={{
                        textAlign: "right",
                        fontSize: 9.5,
                        color: "var(--text-soft)",
                        whiteSpace: "nowrap",
                      }}
                      title={
                        showGust
                          ? `Max wind ${d.wind_dir_card} ${windVal ?? "—"} ${windUnit}, gusts to ${gustVal} ${windUnit}`
                          : `Max wind ${d.wind_dir_card} ${windVal ?? "—"} ${windUnit}`
                      }
                    >
                      <span style={{ color: "var(--text-value)", fontWeight: 600 }}>
                        {d.wind_dir_card} {windVal ?? "—"}
                      </span>
                      <span style={{ fontSize: 8.5, marginLeft: 1 }}>
                        {windUnit}
                      </span>
                      {showGust && (
                        <span
                          style={{
                            fontSize: 8.8,
                            color: "var(--warn)",
                            fontWeight: 700,
                            marginLeft: 3,
                          }}
                        >
                          G{gustVal}
                        </span>
                      )}
                    </div>

                    {/* UV Micro-Readout Inline */}
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "flex-end",
                        gap: 4,
                      }}
                      title={`Peak UV Index: ${d.uv_max?.toFixed(1) ?? "—"} (scale 0–11+)`}
                    >
                      <span
                        style={{
                          fontSize: 9.2,
                          fontWeight: 700,
                          color: uvColor,
                          whiteSpace: "nowrap",
                        }}
                      >
                        UV{d.uv_max == null ? "—" : Math.round(uv)}
                      </span>
                      <div
                        style={{
                          display: "flex",
                          gap: 1,
                          width: 24,
                          height: 4,
                          flexShrink: 0,
                        }}
                      >
                        {[2, 4, 6, 8].map((lvl) => (
                          <span
                            key={lvl}
                            style={{
                              flex: 1,
                              borderRadius: 1,
                              background:
                                uv >= lvl
                                  ? uvColor
                                  : "rgba(148, 163, 184, 0.2)",
                            }}
                          />
                        ))}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        ) : (
          <>
            {received || sparseSeries(slice, tab) ? (
              <PartialChart mapIndex={activeInstants.indexOf(mapTime)} rows={slice} tab={tab} units={units} index={validPinnedIdx} select={togglePin} />
            ) : (
            <div
              style={{
                position: "relative",
                display: "flex",
                flexDirection: "column",
                minHeight: 0,
              }}
            >
              {/* Compact Legend & Status / Pin Strip */}
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  fontSize: 9.5,
                  color: "var(--text-soft)",
                  marginBottom: 2,
                  gap: 6,
                  minHeight: 16,
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                  {tab === "wind" ? (
                    <span>
                      <strong style={{ color: "var(--accent)" }}>━ Wind</strong>{" "}
                      <strong style={{ color: "var(--warn)" }}>┄ Gust</strong>{" "}
                      <span>({windUnit})</span>
                    </span>
                  ) : tab === "precip" ? (
                    <span>
                      <strong style={{ color: "#38bdf8" }}>▮ Rain</strong>{" "}
                      <strong style={{ color: "#c4b5fd" }}>▮ Snow</strong>{" "}
                      <strong style={{ color: "var(--accent)" }}>━ POP%</strong>
                    </span>
                  ) : tab === "baro" ? (
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <span>
                        <strong style={{ color: "var(--accent)" }}>━ MSLP</strong>{" "}
                        <strong style={{ color: "var(--text-value)" }}>━ T−Td</strong>
                      </span>
                      <span
                        style={{
                          fontWeight: 700,
                          color:
                            baroDeltaTotalHpa <= -3
                              ? "var(--warn)"
                              : baroDeltaTotalHpa >= 3
                              ? "var(--ok)"
                              : "var(--text-soft)",
                        }}
                      >
                        Δ48h {fmtBaroDelta(baroDeltaTotalHpa, units)}
                      </span>
                      {(icingHours > 0 || fogHours > 0 || dewHours > 0) ? (
                        <span
                          title="Hours within the next 48h where T − Td ≤ 2.5°C (icing if T ≤ 1°C)"
                          style={{
                            fontWeight: 700,
                            fontSize: 8.6,
                            padding: "0 4px",
                            borderRadius: 3,
                            color: icingHours > 0 ? "#22d3ee" : "#fbbf24",
                            background:
                              icingHours > 0
                                ? "rgba(34,211,238,0.14)"
                                : "rgba(245,158,11,0.14)",
                            border: `1px solid ${
                              icingHours > 0
                                ? "rgba(34,211,238,0.5)"
                                : "rgba(245,158,11,0.5)"
                            }`,
                          }}
                        >
                          {icingHours > 0 ? `ICE ${icingHours}h` : ""}
                          {icingHours > 0 && fogHours > 0 ? " · " : ""}
                          {fogHours > 0 ? `FOG ${fogHours}h` : ""}
                          {icingHours === 0 && fogHours === 0
                            ? `DEW/SAT ${dewHours}h`
                            : ""}
                        </span>
                      ) : (
                        <span style={{ color: "var(--ok)", fontSize: 8.8 }}>
                          CLR
                        </span>
                      )}
                    </span>
                  ) : (
                    <span>
                      <strong style={{ color: "var(--warn)" }}>━ Temp</strong>{" "}
                      <strong style={{ color: "var(--ok)" }}>┄ Dewpt</strong>{" "}
                      <strong style={{ color: "#38bdf8" }}>▮ POP%</strong>
                    </span>
                  )}
                </div>

                {/* Right-hand legend readout: Pin Chip > Hover Quick Readout > Tab Summary */}
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 5,
                    minWidth: 0,
                    overflow: "hidden",
                  }}
                >
                  {pinDelta && pinnedPoint ? (
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 4,
                        padding: "0 5px",
                        borderRadius: 3,
                        background: "var(--sel-bg)",
                        border: "1px solid var(--accent-soft)",
                        color: "var(--text-value)",
                        fontSize: 9,
                        fontWeight: 700,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                      }}
                      title="Click the pinned hour again or press Esc to unpin"
                    >
                      <span style={{ color: "#38bdf8" }}>
                        PIN {pinDelta.offsetLbl}
                      </span>
                      <span style={{ color: "var(--text-soft)" }}>
                        {pinDelta.compact}
                      </span>
                      <button
                        type="button"
                        onClick={() => setPin(null)}
                        aria-label="Unpin hour"
                        style={{
                          background: "transparent",
                          border: "none",
                          color: "var(--text-soft)",
                          cursor: "pointer",
                          fontSize: 10,
                          lineHeight: 1,
                          padding: "0 1px",
                          fontFamily: "var(--font-mono)",
                        }}
                      >
                        ×
                      </button>
                    </span>
                  ) : hovered && validHoverIdx !== null ? (
                    <span
                      style={{
                        color: "var(--accent-soft)",
                        fontSize: 9,
                        fontWeight: 600,
                      }}
                    >
                      {formatOffsetLabel(hovered, validHoverIdx)} · click to pin
                    </span>
                  ) : tab === "precip" ? (
                    <span style={{ color: "var(--text-soft)", fontSize: 9 }}>
                      Σ24h {totalRain.toFixed(1)}mm
                      {totalSnow > 0 ? ` · SN ${totalSnow.toFixed(1)}cm` : ""}
                    </span>
                  ) : tab === "wind" ? (
                    <span style={{ color: "var(--text-soft)", fontSize: 9 }}>
                      PK {Math.round(series.peakWind)}
                      {series.peakGust > series.peakWind + 2
                        ? ` / G${Math.round(series.peakGust)}`
                        : ""}{" "}
                      {windUnit} ({received ? Math.min(24, lastHour) : 24}h)
                    </span>
                  ) : (
                    <span style={{ color: "var(--text-soft)", fontSize: 9 }}>
                      ☀ {fmtIsoHHMM(cur?.sunrise)}–{fmtIsoHHMM(cur?.sunset)}
                    </span>
                  )}
                </div>
              </div>

              <div style={{ position: "relative", flex: 1, minHeight: 0 }}>
                <svg
                  viewBox={`0 0 ${W} ${H}`}
                  tabIndex={0}
                  style={{
                    width: "100%",
                    height: "100%",
                    display: "block",
                    cursor: slice.length ? "crosshair" : "default",
                    outline: "none",
                  }}
                  onMouseLeave={() => setHoverIdx(null)}
                  onMouseMove={(e) => {
                    const idx = clientEventToIdx(e);
                    if (idx !== null) setHoverIdx(idx);
                  }}
                  onClick={(e) => {
                    const idx = clientEventToIdx(e);
                    if (idx === null) return;
                    togglePin(idx);
                  }}
                >
                  <defs>
                    {/* Soft translucent temperature gradient so precip bars read clearly */}
                    <linearGradient id={`${gid}-tempGrad`} x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="var(--warn)" stopOpacity="0.10" />
                      <stop offset="70%" stopColor="var(--warn)" stopOpacity="0.02" />
                      <stop offset="100%" stopColor="var(--warn)" stopOpacity="0.0" />
                    </linearGradient>
                    <linearGradient id={`${gid}-popBarGrad`} x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#38bdf8" stopOpacity="0.48" />
                      <stop offset="100%" stopColor="#0284c7" stopOpacity="0.16" />
                    </linearGradient>
                    <linearGradient id={`${gid}-rainBarGrad`} x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#38bdf8" stopOpacity="0.92" />
                      <stop offset="100%" stopColor="#0369a1" stopOpacity="0.58" />
                    </linearGradient>
                    <linearGradient id={`${gid}-snowBarGrad`} x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#c4b5fd" stopOpacity="0.95" />
                      <stop offset="100%" stopColor="#7c3aed" stopOpacity="0.65" />
                    </linearGradient>
                    <linearGradient id={`${gid}-windGrad`} x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.22" />
                      <stop offset="100%" stopColor="var(--accent)" stopOpacity="0.01" />
                    </linearGradient>
                    <linearGradient id={`${gid}-baroGrad`} x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.20" />
                      <stop offset="100%" stopColor="var(--accent)" stopOpacity="0.01" />
                    </linearGradient>
                    <linearGradient id={`${gid}-popAreaGrad`} x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.12" />
                      <stop offset="100%" stopColor="var(--accent)" stopOpacity="0.01" />
                    </linearGradient>
                    <linearGradient id={`${gid}-spreadGrad`} x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#e2e8f0" stopOpacity="0.12" />
                      <stop offset="100%" stopColor="#38bdf8" stopOpacity="0.02" />
                    </linearGradient>
                  </defs>

                  {/* 1. Daylight / Twilight / Nighttime vertical shading bands */}
                  {dayNightBands.map((b, idx) => (
                    <rect
                      key={idx}
                      x={b.x}
                      y={padT}
                      width={b.w}
                      height={plotH}
                      fill={
                        b.kind === "night"
                          ? "rgba(2, 6, 16, 0.34)"
                          : b.kind === "twilight"
                          ? "rgba(245, 158, 11, 0.08)"
                          : "rgba(255, 236, 185, 0.032)"
                      }
                    />
                  ))}

                  {/* 2. Dual Y-Axis Unit Micro-Headers */}
                  <text
                    x={padL - 5}
                    y={padT - 6}
                    textAnchor="end"
                    fill={
                      isBaroTab || tab === "wind"
                        ? "var(--accent)"
                        : tab === "precip"
                        ? "#38bdf8"
                        : "var(--warn)"
                    }
                    fontSize="8"
                    fontWeight="700"
                    letterSpacing="0.04em"
                  >
                    {isBaroTab
                      ? baroUnit
                      : tab === "wind"
                      ? `WND ${windUnit}`
                      : tab === "precip"
                      ? "mm·cm"
                      : tempUnit}
                  </text>
                  <text
                    x={W - padR + 5}
                    y={padT - 6}
                    textAnchor="start"
                    fill={
                      tab === "wind"
                        ? "var(--warn)"
                        : isBaroTab
                        ? "var(--text-soft)"
                        : "#38bdf8"
                    }
                    fontSize="8"
                    fontWeight="700"
                    letterSpacing="0.04em"
                  >
                    {tab === "wind"
                      ? `GST ${windUnit}`
                      : isBaroTab
                      ? `Δ ${baroUnit}`
                      : "POP %"}
                  </text>

                  {/* 3. Plot Gridlines & Axis Ticks (high-contrast --text-soft) */}
                  {isBaroTab ? (
                    <>
                      {/* Upper MSLP subplot gridlines */}
                      {[0, 1, 2, 3, 4].map((idx) => {
                        const frac = idx / 4;
                        const y = BARO_TOP + frac * BARO_H;
                        const tickIdx = 4 - idx;
                        const val = baroScale.ticks[tickIdx] ?? 1013;
                        const deltaVal = val - toBaroDisplay(baroNowHpa, units);
                        const rightTxt =
                          units === "aviation"
                            ? `${deltaVal >= 0 ? "+" : ""}${deltaVal.toFixed(2)}`
                            : `${deltaVal >= 0 ? "+" : ""}${deltaVal.toFixed(1)}`;
                        return (
                          <g key={idx}>
                            <line
                              x1={padL}
                              x2={W - padR}
                              y1={y}
                              y2={y}
                              stroke="rgba(148,163,184,0.26)"
                              strokeDasharray={idx === 4 ? undefined : "2 3"}
                            />
                            <text
                              x={padL - 5}
                              y={y + 3}
                              textAnchor="end"
                              fill="var(--text-soft)"
                              fontSize="8.5"
                              fontWeight="500"
                            >
                              {formatTickVal(val, baroDecimals)}
                            </text>
                            <text
                              x={W - padR + 5}
                              y={y + 3}
                              textAnchor="start"
                              fill="var(--text-soft)"
                              fontSize="8.2"
                              fontWeight="500"
                            >
                              {rightTxt}
                            </text>
                          </g>
                        );
                      })}

                      {/* Reference line at Δ = 0 (NOW pressure) */}
                      {chart.baroNowY !== null &&
                        Number.isFinite(chart.baroNowY) && (
                          <g>
                            <line
                              x1={padL}
                              x2={W - padR}
                              y1={chart.baroNowY}
                              y2={chart.baroNowY}
                              stroke="var(--accent)"
                              strokeWidth="0.85"
                              strokeDasharray="3 2.5"
                              opacity={0.58}
                            />
                            <text
                              x={padL + 3}
                              y={chart.baroNowY - 2.5}
                              fill="var(--accent-soft)"
                              fontSize="6.6"
                              fontWeight="700"
                              opacity={0.8}
                            >
                              Δ0
                            </text>
                          </g>
                        )}

                      {/* Divider label band between MSLP and Dewpoint Spread */}
                      <text
                        x={padL + 2}
                        y={SPREAD_TOP - 4}
                        fill="var(--text-soft)"
                        fontSize="7.4"
                        fontWeight="700"
                        letterSpacing="0.05em"
                      >
                        DEWPOINT SPREAD (T − Td)
                      </text>
                      <text
                        x={W - padR - 2}
                        y={SPREAD_TOP - 4}
                        textAnchor="end"
                        fill="#fbbf24"
                        fontSize="7.2"
                        fontWeight="700"
                        letterSpacing="0.03em"
                      >
                        <tspan fill="#fbbf24">■ FOG/DEW</tspan>
                        <tspan fill="var(--text-soft)"> · </tspan>
                        <tspan fill="#22d3ee">■ ICE ≤2.5°C</tspan>
                      </text>

                      {/* Spread subplot background frame & horizontal ticks */}
                      <rect
                        x={padL}
                        y={SPREAD_TOP}
                        width={plotW}
                        height={SPREAD_H}
                        fill="rgba(2, 6, 16, 0.24)"
                      />
                      <line
                        x1={padL}
                        x2={W - padR}
                        y1={SPREAD_TOP}
                        y2={SPREAD_TOP}
                        stroke="rgba(140,165,195,0.20)"
                        strokeDasharray="2 3"
                      />
                      <text
                        x={padL - 5}
                        y={SPREAD_TOP + 3.5}
                        textAnchor="end"
                        fill="var(--text-soft)"
                        fontSize="8.2"
                      >
                        {spreadMaxC}°
                      </text>
                      <text
                        x={padL - 5}
                        y={SPREAD_BOTTOM + 2.5}
                        textAnchor="end"
                        fill="var(--text-soft)"
                        fontSize="8.2"
                      >
                        0°
                      </text>
                      <rect
                        x={W - padR + 3}
                        y={Math.min(SPREAD_BOTTOM - 10.5, chart.spreadThresholdY - 5)}
                        width={36}
                        height={10.5}
                        rx={2}
                        fill="var(--warn-bg)"
                        stroke="#fbbf24"
                        strokeWidth="0.65"
                      />
                      <text
                        x={W - padR + 21}
                        y={Math.min(SPREAD_BOTTOM - 2.6, chart.spreadThresholdY + 2.8)}
                        textAnchor="middle"
                        fill="#fbbf24"
                        fontSize="7.4"
                        fontWeight="700"
                      >
                        2.5°C
                      </text>
                    </>
                  ) : (
                    [0, 1, 2, 3, 4].map((idx) => {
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
                        tab === "wind"
                          ? formatTickVal(windScale.ticks[tickIdx] ?? 0)
                          : `${tickIdx * 25}%`;

                      return (
                        <g key={idx}>
                          <line
                            x1={padL}
                            x2={W - padR}
                            y1={y}
                            y2={y}
                            stroke="rgba(148,163,184,0.26)"
                            strokeDasharray={idx === 4 ? undefined : "2 3"}
                          />
                          <text
                            x={padL - 5}
                            y={y + 3}
                            textAnchor="end"
                            fill="var(--text-soft)"
                            fontSize="8.8"
                            fontWeight="500"
                          >
                            {leftLabel}
                          </text>
                          <text
                            x={W - padR + 5}
                            y={y + 3}
                            textAnchor="start"
                            fill="var(--text-soft)"
                            fontSize="8.8"
                            fontWeight="500"
                          >
                            {rightLabel}
                          </text>
                        </g>
                      );
                    })
                  )}

                  {/* Plot frame left / right / bottom axes */}
                  <line
                    x1={padL}
                    x2={padL}
                    y1={padT}
                    y2={baseY}
                    stroke="var(--border)"
                    strokeWidth="0.9"
                    opacity={0.9}
                  />
                  <line
                    x1={W - padR}
                    x2={W - padR}
                    y1={padT}
                    y2={baseY}
                    stroke="var(--border)"
                    strokeWidth="0.9"
                    opacity={0.9}
                  />
                  <line
                    x1={padL}
                    x2={W - padR}
                    y1={baseY}
                    y2={baseY}
                    stroke="var(--border)"
                    strokeWidth="1"
                  />

                  {/* 4. Sunrise / Sunset vertical markers */}
                  {solarMarkers.map((m, idx) => (
                    <g key={idx}>
                      <line
                        x1={m.x}
                        x2={m.x}
                        y1={padT}
                        y2={baseY}
                        stroke={
                          m.kind === "sunrise"
                            ? "rgba(251, 191, 36, 0.38)"
                            : "rgba(167, 139, 250, 0.38)"
                        }
                        strokeWidth="0.9"
                        strokeDasharray="2 2.5"
                      />
                      <text
                        x={m.x + 2.5}
                        y={padT + 8}
                        fill={
                          m.kind === "sunrise"
                            ? "rgba(251, 191, 36, 0.85)"
                            : "rgba(196, 181, 253, 0.85)"
                        }
                        fontSize="7"
                        fontWeight="700"
                      >
                        {m.kind === "sunrise" ? "☀↑" : "☀↓"}
                      </text>
                    </g>
                  ))}

                  {/* 5. Empty State Message */}
                  {slice.length === 0 && (
                    <text
                      x={padL + plotW / 2}
                      y={padT + plotH / 2 + 3}
                      textAnchor="middle"
                      fill="var(--text-soft)"
                      fontSize="10"
                    >
                      Awaiting hourly forecast data…
                    </text>
                  )}

                  {/* 6. Tab-Specific Data Layers (careful z-order!) */}
                  {(tab === "24h" || tab === "48h") && slice.length > 0 && (
                    <>
                      {/* Soft translucent temp fill UNDER precip bars so bars are NEVER obscured */}
                      {chart.tempAreaPath && (
                        <path
                          d={chart.tempAreaPath}
                          fill={`url(#${gid}-tempGrad)`}
                        />
                      )}
                      {/* Crisp blue precipitation probability bars with outline + top cap */}
                      {chart.tempPopBars.map((bar, i) =>
                        bar.pop > 0 && bar.h > 0 ? (
                          <g key={i}>
                            <rect
                              x={bar.x}
                              y={bar.y}
                              width={bar.w}
                              height={bar.h}
                              rx={1}
                              fill={`url(#${gid}-popBarGrad)`}
                              stroke="rgba(56, 189, 248, 0.72)"
                              strokeWidth="0.6"
                            />
                            <line
                              x1={bar.x + 0.3}
                              x2={bar.x + bar.w - 0.3}
                              y1={bar.y}
                              y2={bar.y}
                              stroke="#7dd3fc"
                              strokeWidth="1.4"
                            />
                          </g>
                        ) : null
                      )}
                      {/* Dewpoint dashed curve with subtle dark casing for legibility over bars */}
                      {chart.dewpLinePath && (
                        <>
                          <path
                            d={chart.dewpLinePath}
                            fill="none"
                            stroke="var(--bg)"
                            strokeWidth="2.8"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            opacity={0.55}
                          />
                          <path
                            d={chart.dewpLinePath}
                            fill="none"
                            stroke="var(--ok)"
                            strokeWidth="1.65"
                            strokeDasharray="3.5 2.5"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </>
                      )}
                      {/* Temperature curve with dark casing */}
                      {chart.tempLinePath && (
                        <>
                          <path
                            d={chart.tempLinePath}
                            fill="none"
                            stroke="var(--bg)"
                            strokeWidth="3.8"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            opacity={0.65}
                          />
                          <path
                            d={chart.tempLinePath}
                            fill="none"
                            stroke="var(--warn)"
                            strokeWidth="2.2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </>
                      )}
                    </>
                  )}

                  {tab === "wind" && slice.length > 0 && (
                    <>
                      {chart.windAreaPath && (
                        <path
                          d={chart.windAreaPath}
                          fill={`url(#${gid}-windGrad)`}
                        />
                      )}
                      {chart.gustLinePath && (
                        <>
                          <path
                            d={chart.gustLinePath}
                            fill="none"
                            stroke="var(--bg)"
                            strokeWidth="2.8"
                            opacity={0.5}
                          />
                          <path
                            d={chart.gustLinePath}
                            fill="none"
                            stroke="var(--warn)"
                            strokeWidth="1.6"
                            strokeDasharray="3.5 2.5"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </>
                      )}
                      {chart.windLinePath && (
                        <>
                          <path
                            d={chart.windLinePath}
                            fill="none"
                            stroke="var(--bg)"
                            strokeWidth="3.6"
                            opacity={0.6}
                          />
                          <path
                            d={chart.windLinePath}
                            fill="none"
                            stroke="var(--accent)"
                            strokeWidth="2.2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </>
                      )}
                    </>
                  )}

                  {tab === "precip" && slice.length > 0 && (
                    <>
                      {chart.popAreaPath && (
                        <path
                          d={chart.popAreaPath}
                          fill={`url(#${gid}-popAreaGrad)`}
                        />
                      )}
                      {chart.precipBars.map((bar, i) => {
                        if (!bar.rain && !bar.snow) return null;
                        return (
                          <g key={i}>
                            {bar.rain && (
                              <g>
                                <rect
                                  x={bar.rain.x}
                                  y={bar.rain.y}
                                  width={bar.rain.w}
                                  height={bar.rain.h}
                                  rx={1}
                                  fill={`url(#${gid}-rainBarGrad)`}
                                  stroke="#38bdf8"
                                  strokeWidth="0.7"
                                />
                                <line
                                  x1={bar.rain.x + 0.3}
                                  x2={bar.rain.x + bar.rain.w - 0.3}
                                  y1={bar.rain.y}
                                  y2={bar.rain.y}
                                  stroke="#bae6fd"
                                  strokeWidth="1.3"
                                />
                              </g>
                            )}
                            {bar.snow && (
                              <g>
                                <rect
                                  x={bar.snow.x}
                                  y={bar.snow.y}
                                  width={bar.snow.w}
                                  height={bar.snow.h}
                                  rx={1}
                                  fill={`url(#${gid}-snowBarGrad)`}
                                  stroke="#e0f2fe"
                                  strokeWidth="0.7"
                                />
                                <line
                                  x1={bar.snow.x + 0.3}
                                  x2={bar.snow.x + bar.snow.w - 0.3}
                                  y1={bar.snow.y}
                                  y2={bar.snow.y}
                                  stroke="#f5f3ff"
                                  strokeWidth="1.3"
                                />
                              </g>
                            )}
                          </g>
                        );
                      })}
                      {chart.popLinePath && (
                        <>
                          <path
                            d={chart.popLinePath}
                            fill="none"
                            stroke="var(--bg)"
                            strokeWidth="3.4"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            opacity={0.7}
                          />
                          <path
                            d={chart.popLinePath}
                            fill="none"
                            stroke="var(--accent)"
                            strokeWidth="2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </>
                      )}
                    </>
                  )}

                  {isBaroTab && slice.length > 0 && (
                    <>
                      {/* Dewpoint spread FOG / ICING / DEW risk highlight bands */}
                      {chart.spreadBands.map((b, i) => {
                        const isIce = b.risk === "icing";
                        const isFog = b.risk === "fog";
                        const fill = isIce
                          ? "rgba(34, 211, 238, 0.25)"
                          : isFog
                          ? "rgba(245, 158, 11, 0.26)"
                          : "rgba(251, 191, 36, 0.16)";
                        const stripe = isIce
                          ? "#22d3ee"
                          : isFog
                          ? "#f59e0b"
                          : "#fbbf24";
                        return (
                          <g key={i}>
                            <rect
                              x={b.x}
                              y={SPREAD_TOP}
                              width={b.w}
                              height={SPREAD_H}
                              fill={fill}
                            />
                            <rect
                              x={b.x}
                              y={SPREAD_BOTTOM - 2.5}
                              width={b.w}
                              height={2.5}
                              fill={stripe}
                            />
                          </g>
                        );
                      })}

                      {/* 2.5°C Risk Threshold line */}
                      <line
                        x1={padL}
                        x2={W - padR}
                        y1={chart.spreadThresholdY}
                        y2={chart.spreadThresholdY}
                        stroke="#fbbf24"
                        strokeWidth="0.85"
                        strokeDasharray="3 2.5"
                        opacity={0.85}
                      />

                      {/* MSLP area & curve */}
                      {chart.baroAreaPath && (
                        <path
                          d={chart.baroAreaPath}
                          fill={`url(#${gid}-baroGrad)`}
                        />
                      )}
                      {chart.baroLinePath && (
                        <>
                          <path
                            d={chart.baroLinePath}
                            fill="none"
                            stroke="var(--bg)"
                            strokeWidth="3.6"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            opacity={0.65}
                          />
                          <path
                            d={chart.baroLinePath}
                            fill="none"
                            stroke="var(--accent)"
                            strokeWidth="2.2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </>
                      )}

                      {/* Frontal-trough / minimum MSLP marker */}
                      {chart.troughMarker && (() => {
                        const tm = chart.troughMarker;
                        const labelText = `${tm.tag} ${tm.valLabel} (${tm.offsetLbl})`;
                        const pillW = labelText.length * 4.4 + 9;
                        const pillX = clamp(
                          tm.x - pillW / 2,
                          padL + 3,
                          W - padR - pillW - 3
                        );
                        const placeAbove = tm.y > BARO_BOTTOM - 20;
                        const pillY = placeAbove
                          ? Math.max(BARO_TOP + 2, tm.y - 18)
                          : Math.min(BARO_BOTTOM - 12, tm.y + 7);
                        const color =
                          tm.tag === "TROUGH" ? "var(--err)" : "var(--warn)";
                        return (
                          <g>
                            <line
                              x1={tm.x}
                              x2={tm.x}
                              y1={tm.y}
                              y2={BARO_BOTTOM}
                              stroke={color}
                              strokeWidth="0.8"
                              strokeDasharray="2 2"
                              opacity={0.7}
                            />
                            <polygon
                              points={`${tm.x},${tm.y + 4.5} ${tm.x - 4},${
                                tm.y - 2.5
                              } ${tm.x + 4},${tm.y - 2.5}`}
                              fill={color}
                              stroke="var(--bg)"
                              strokeWidth="0.8"
                            />
                            <rect
                              x={pillX}
                              y={pillY}
                              width={pillW}
                              height={10.5}
                              rx={2}
                              fill="var(--bar)"
                              stroke={color}
                              strokeWidth="0.7"
                              opacity={0.95}
                            />
                            <text
                              x={pillX + pillW / 2}
                              y={pillY + 7.5}
                              textAnchor="middle"
                              fill={color}
                              fontSize="7"
                              fontWeight="700"
                            >
                              {labelText}
                            </text>
                          </g>
                        );
                      })()}

                      {/* Dewpoint spread curve */}
                      {chart.spreadAreaPath && (
                        <path
                          d={chart.spreadAreaPath}
                          fill={`url(#${gid}-spreadGrad)`}
                        />
                      )}
                      {chart.spreadLinePath && (
                        <path
                          d={chart.spreadLinePath}
                          fill="none"
                          stroke="var(--text-value)"
                          strokeWidth="1.45"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      )}
                    </>
                  )}

                  {/* 7. X-axis time ticks (--text-soft, day boundary emphasized) */}
                  {chart.xTicks.map((tick) => (
                    <text
                      key={tick.idx}
                      x={tick.x}
                      y={H - 6}
                      textAnchor="middle"
                      fill={tick.isDayMark ? "var(--accent-soft)" : "var(--text-soft)"}
                      fontSize="8.6"
                      fontWeight={tick.isDayMark ? "700" : "500"}
                    >
                      {tick.label}
                    </text>
                  ))}

                  {/* 8. NOW vertical anchor line at offset 0 */}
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
                        opacity={0.78}
                      />
                      <rect
                        x={chart.xs[0] + 2}
                        y={padT + 2}
                        width={23}
                        height={10}
                        rx={2}
                        fill="var(--ok-bg)"
                        stroke="var(--ok)"
                        strokeWidth="0.6"
                        opacity={0.94}
                      />
                      <text
                        x={chart.xs[0] + 13.5}
                        y={padT + 9.2}
                        textAnchor="middle"
                        fill="var(--ok)"
                        fontSize="7"
                        fontWeight="700"
                      >
                        NOW
                      </text>
                    </g>
                  )}

                  {/* 9. Map Forecast Scrubber Sync Marker (amber dashed line) */}
                  {mapScrubber && mapScrubber.status === "in-range" && (() => {
                    const pillW = mapScrubber.label.length * 4.6 + 9;
                    const pillX = clamp(
                      mapScrubber.x - pillW / 2,
                      padL + 2,
                      W - padR - pillW - 2
                    );
                    return (
                      <g>
                        <line
                          x1={mapScrubber.x}
                          x2={mapScrubber.x}
                          y1={padT}
                          y2={baseY}
                          stroke="var(--warn)"
                          strokeWidth="1.4"
                          strokeDasharray="4 2.5"
                          opacity={0.95}
                        />
                        <polygon
                          points={`${mapScrubber.x},${padT + 4} ${
                            mapScrubber.x - 3.2
                          },${padT - 0.5} ${mapScrubber.x + 3.2},${padT - 0.5}`}
                          fill="var(--warn)"
                        />
                        <rect
                          x={pillX}
                          y={mapPillY}
                          width={pillW}
                          height={10.5}
                          rx={2}
                          fill="var(--warn-bg)"
                          stroke="var(--warn)"
                          strokeWidth="0.75"
                          opacity={0.96}
                        />
                        <text
                          x={pillX + pillW / 2}
                          y={mapPillY + 7.6}
                          textAnchor="middle"
                          fill="var(--warn)"
                          fontSize="7"
                          fontWeight="700"
                        >
                          {mapScrubber.label}
                        </text>
                      </g>
                    );
                  })()}

                  {mapScrubber && mapScrubber.status === "beyond" && (() => {
                    const text = `${mapScrubber.label} →`;
                    const pillW = text.length * 4.6 + 8;
                    const pillX = W - padR - pillW - 2;
                    return (
                      <g
                        style={{ cursor: "pointer" }}
                        onClick={(e) => {
                          e.stopPropagation();
                          setTab("48h");
                        }}
                      >
                        <title>Map scrubber is past 24h — click to switch to [48H]</title>
                        <rect
                          x={pillX}
                          y={padT + 2}
                          width={pillW}
                          height={10.5}
                          rx={2}
                          fill="var(--warn-bg)"
                          stroke="var(--warn)"
                          strokeWidth="0.7"
                        />
                        <text
                          x={pillX + pillW / 2}
                          y={padT + 9.5}
                          textAnchor="middle"
                          fill="var(--warn)"
                          fontSize="7"
                          fontWeight="700"
                        >
                          {text}
                        </text>
                      </g>
                    );
                  })()}

                  {/* 10. Pinned Comparison Hour Marker */}
                  {validPinnedIdx != null &&
                    pinX != null &&
                    Number.isFinite(pinX) && (
                      <g>
                        <line
                          x1={pinX}
                          x2={pinX}
                          y1={padT}
                          y2={baseY}
                          stroke="#38bdf8"
                          strokeWidth="1.2"
                          strokeDasharray="3 2"
                          opacity={0.9}
                        />
                        <polygon
                          points={`${pinX},${padT - 2.5} ${pinX + 3.5},${
                            padT + 1.5
                          } ${pinX},${padT + 5.5} ${pinX - 3.5},${padT + 1.5}`}
                          fill="#38bdf8"
                          stroke="var(--bg)"
                          strokeWidth="0.7"
                        />
                        {tab === "wind" ? (
                          <>
                            <circle
                              cx={pinX}
                              cy={chart.gustYs[validPinnedIdx]}
                              r={3}
                              fill="var(--bg)"
                              stroke="var(--warn)"
                              strokeWidth="1.5"
                            />
                            <circle
                              cx={pinX}
                              cy={chart.windYs[validPinnedIdx]}
                              r={3.5}
                              fill="var(--bg)"
                              stroke="#38bdf8"
                              strokeWidth="1.7"
                            />
                          </>
                        ) : tab === "precip" ? (
                          <circle
                            cx={pinX}
                            cy={chart.popYs[validPinnedIdx]}
                            r={3.5}
                            fill="var(--bg)"
                            stroke="#38bdf8"
                            strokeWidth="1.7"
                          />
                        ) : isBaroTab ? (
                          <>
                            <circle
                              cx={pinX}
                              cy={chart.baroYs[validPinnedIdx]}
                              r={3.6}
                              fill="var(--bg)"
                              stroke="#38bdf8"
                              strokeWidth="1.7"
                            />
                            <circle
                              cx={pinX}
                              cy={chart.spreadYs[validPinnedIdx]}
                              r={3}
                              fill="var(--bg)"
                              stroke="#e2e8f0"
                              strokeWidth="1.4"
                            />
                          </>
                        ) : (
                          <>
                            <circle
                              cx={pinX}
                              cy={chart.dewpYs[validPinnedIdx]}
                              r={2.8}
                              fill="var(--bg)"
                              stroke="var(--ok)"
                              strokeWidth="1.4"
                            />
                            <circle
                              cx={pinX}
                              cy={chart.tempYs[validPinnedIdx]}
                              r={3.6}
                              fill="var(--bg)"
                              stroke="var(--warn)"
                              strokeWidth="1.7"
                            />
                          </>
                        )}
                      </g>
                    )}

                  {/* 11. Hover Crosshair & Value Dots */}
                  {validHoverIdx != null &&
                    hoverX != null &&
                    Number.isFinite(hoverX) && (
                      <g>
                        <line
                          x1={hoverX}
                          x2={hoverX}
                          y1={padT}
                          y2={baseY}
                          stroke="var(--text-value)"
                          strokeWidth="1"
                          strokeDasharray="2 2"
                          opacity={0.82}
                        />
                        {tab === "wind" ? (
                          <>
                            <circle
                              cx={hoverX}
                              cy={chart.gustYs[validHoverIdx]}
                              r={3}
                              fill="var(--warn)"
                              stroke="var(--bg)"
                              strokeWidth="1"
                            />
                            <circle
                              cx={hoverX}
                              cy={chart.windYs[validHoverIdx]}
                              r={3.8}
                              fill="var(--accent)"
                              stroke="var(--bg)"
                              strokeWidth="1.1"
                            />
                          </>
                        ) : tab === "precip" ? (
                          <circle
                            cx={hoverX}
                            cy={chart.popYs[validHoverIdx]}
                            r={3.8}
                            fill="var(--accent)"
                            stroke="var(--bg)"
                            strokeWidth="1.1"
                          />
                        ) : isBaroTab ? (
                          <>
                            <circle
                              cx={hoverX}
                              cy={chart.baroYs[validHoverIdx]}
                              r={3.8}
                              fill="var(--accent)"
                              stroke="var(--bg)"
                              strokeWidth="1.1"
                            />
                            <circle
                              cx={hoverX}
                              cy={chart.spreadYs[validHoverIdx]}
                              r={3.2}
                              fill="var(--text-value)"
                              stroke="var(--bg)"
                              strokeWidth="1"
                            />
                          </>
                        ) : (
                          <>
                            <circle
                              cx={hoverX}
                              cy={chart.dewpYs[validHoverIdx]}
                              r={2.9}
                              fill="var(--ok)"
                              stroke="var(--bg)"
                              strokeWidth="1"
                            />
                            <circle
                              cx={hoverX}
                              cy={chart.tempYs[validHoverIdx]}
                              r={3.8}
                              fill="var(--warn)"
                              stroke="var(--bg)"
                              strokeWidth="1.1"
                            />
                          </>
                        )}
                        {/* X-axis hovered time flag */}
                        {(() => {
                          const flagTxt = fmtIsoHHMM(slice[validHoverIdx]?.time, "");
                          if (!flagTxt) return null;
                          const fw = 30;
                          const fx = clamp(hoverX - fw / 2, padL, W - padR - fw);
                          return (
                            <g>
                              <rect
                                x={fx}
                                y={baseY + 2}
                                width={fw}
                                height={12}
                                rx={2}
                                fill="var(--sel-bg)"
                                stroke="var(--accent-soft)"
                                strokeWidth="0.7"
                              />
                              <text
                                x={fx + fw / 2}
                                y={baseY + 10.6}
                                textAnchor="middle"
                                fill="var(--text-value)"
                                fontSize="7.8"
                                fontWeight="700"
                              >
                                {flagTxt}
                              </text>
                            </g>
                          );
                        })()}
                      </g>
                    )}
                </svg>

                {/* Rich Smart-Flipped Floating Hover Tooltip (compact 5-row, hugs crosshair) */}
                {hovered && validHoverIdx !== null && (
                  <div
                    className="meteo-tooltip"
                    style={{
                      ...tooltipPosStyle,
                      background: "var(--bar)",
                      opacity: 0.98,
                      minWidth: 162,
                      maxWidth: 208,
                      padding: "4px 6px",
                      fontSize: 9,
                      lineHeight: 1.32,
                    }}
                  >
                    <div className="meteo-tip-head" style={{ marginBottom: 2, paddingBottom: 1.5 }}>
                      <span>
                        {fmtIsoMMDD(hovered.time)} {fmtIsoHHMM(hovered.time)}{" "}
                        <span style={{ color: "var(--text-soft)", fontWeight: 500 }}>
                          ({formatOffsetLabel(hovered, validHoverIdx)})
                        </span>
                      </span>
                      <span style={{ color: wxColor(hovered.condition_abbr) }}>
                        {hovered.condition_abbr}
                      </span>
                    </div>
                    <div className="meteo-tip-grid" style={{ gap: 1 }}>
                      <span>
                        T/D{" "}
                        <strong>
                          {fmtTemp(hovered.temp_f, hovered.temp_c, units)}/
                          {fmtTemp(hovered.dewp_f, hovered.dewp_c, units)}
                        </strong>{" "}
                        · {fmtBaroVal(hovered.pressure_hpa, units)}
                      </span>
                      <span>
                        {renderSpreadBadge(hovered)} · RH{" "}
                        <strong>
                          {hovered.humidity != null &&
                          Number.isFinite(hovered.humidity)
                            ? `${Math.round(hovered.humidity)}%`
                            : "—"}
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
                        POP{" "}
                        <strong style={{ color: "#38bdf8" }}>
                          {hovered.precip_prob == null ? "—" : Math.round(hovered.precip_prob) + "%"}
                        </strong>{" "}
                        · RN{" "}
                        <strong>
                          {hovered.precip_mm?.toFixed(1) ?? "—"}mm
                        </strong>
                        {finiteOr(hovered.snowfall_cm, 0) > 0
                          ? ` · SN ${finiteOr(hovered.snowfall_cm, 0).toFixed(1)}cm`
                          : ""}{" "}
                        · UV{" "}
                        <strong>{hovered.uv_index?.toFixed(1) ?? "—"}</strong>
                      </span>
                      {hoverDelta && !hoverDelta.isNow && (
                        <span
                          style={{
                            borderTop: "1px dashed var(--border)",
                            paddingTop: 1.5,
                            marginTop: 1,
                            fontSize: 8.5,
                            color: "var(--accent-soft)",
                          }}
                        >
                          vs NOW: <strong>{hoverDelta.compact}</strong>
                        </span>
                      )}
                    </div>
                  </div>
                )}

                {/* Compact Pinned Comparison Card (shown when idle so it never fights hover) */}
                {!hovered && pinnedPoint && validPinnedIdx !== null && pinDelta && (
                  <div
                    className="meteo-tooltip"
                    style={{
                      ...pinCardPosStyle,
                      pointerEvents: "auto",
                      borderColor: "#38bdf8",
                      minWidth: 158,
                      maxWidth: 215,
                    }}
                  >
                    <div className="meteo-tip-head">
                      <span style={{ color: "#38bdf8" }}>
                        PIN {pinDelta.offsetLbl} · {fmtIsoHHMM(pinnedPoint.time)}
                      </span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setPin(null);
                        }}
                        aria-label="Unpin comparison hour"
                        style={{
                          background: "transparent",
                          border: "none",
                          color: "var(--text-soft)",
                          cursor: "pointer",
                          fontSize: 11,
                          lineHeight: 1,
                          fontFamily: "var(--font-mono)",
                        }}
                      >
                        ×
                      </button>
                    </div>
                    <div className="meteo-tip-grid">
                      <span>
                        <strong>
                          {fmtTemp(pinnedPoint.temp_f, pinnedPoint.temp_c, units)}
                        </strong>{" "}
                        · {fmtBaroVal(pinnedPoint.pressure_hpa, units)}
                      </span>
                      <span style={{ color: "var(--accent-soft)", fontWeight: 700 }}>
                        {pinDelta.compact}
                      </span>
                      {renderSpreadBadge(pinnedPoint)}
                    </div>
                  </div>
                )}
              </div>
            </div>

            )}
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
                <span>{received ? "RX SLOTS" : "48H OUTLOOK"}</span>
                <span style={{ color: "var(--text-soft)", fontWeight: 600 }}>
                  {received ? "Chart interpolated" : "+06h..+48h"}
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
                        color: "var(--text-soft)",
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
                    {grid48.map((r) => {
                      const stepH = parseStepHour(r.label);
                      const rowTime = chartTime(r.time, utcOffsetSeconds);
                      const isMapStep = !received && Number.isFinite(mapTime) && rowTime === mapTime;
                      return (
                        <tr
                          key={r.label}
                          tabIndex={0}
                          aria-label={r.label + " · " + utc(rowTime) + " · Pin forecast"}
                          aria-current={isMapStep ? "time" : undefined}
                          title={"Pin " + r.label + " · " + utc(rowTime)}
                          onKeyDown={e => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              e.currentTarget.click();
                            }
                          }}
                          onClick={() => {
                            if (stepH === null) return;
                            const targetIdx = hourly.findIndex(
                              (h) => Math.round(h.offset_h) === stepH
                            );
                            if (targetIdx < 0) return;
                            const idx = targetIdx;
                            if (idx >= slice.length && !is48Tab) {
                              setTab("48h");
                            }
                            togglePin(idx);
                          }}
                          style={{
                            cursor: "pointer",
                            borderBottom:
                              "1px dashed rgba(255,255,255,0.06)",
                            background: isMapStep
                              ? "rgba(245, 158, 11, 0.12)"
                              : "transparent",
                            boxShadow: isMapStep
                              ? "inset 2px 0 0 var(--warn)"
                              : "none",
                          }}
                        >
                          <td
                            style={{
                              padding: "2.5px 0 2.5px 3px",
                              color: isMapStep
                                ? "var(--warn)"
                                : "var(--text-soft)",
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
                                r.precip_prob != null && r.precip_prob >= 50
                                  ? "#38bdf8"
                                  : "var(--text-soft)",
                              fontWeight: r.precip_prob != null && r.precip_prob >= 50 ? 700 : 500,
                            }}
                          >
                            {r.precip_prob == null ? '—' : r.precip_prob + '%'}
                          </td>
                          <td
                            style={{
                              textAlign: "right",
                              fontWeight: 700,
                              color: wxColor(r.condition_abbr),
                            }}
                            title={r.condition}
                          >
                            {r.condition_abbr}
                          </td>
                        </tr>
                      );
                    })}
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
