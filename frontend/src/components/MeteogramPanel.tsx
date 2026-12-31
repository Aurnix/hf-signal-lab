import React, { useEffect, useId, useMemo, useState } from "react";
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
  activeForecastHour?: number;
}

type ChartTab = "24h" | "48h" | "wind" | "precip" | "baro" | "7day";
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

const EMPTY_HOURLY: HourlyPoint[] = [];
const EMPTY_GRID48: Grid48Row[] = [];
const EMPTY_DAILY: DailyPoint[] = [];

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

export const MeteogramPanel: React.FC<Props> = ({
  dashboard,
  units,
  forecastModel,
  onChangeModel,
  activeForecastHour = 0,
}) => {
  const rawUid = useId();
  const gid = useMemo(() => rawUid.replace(/[^a-zA-Z0-9_-]/g, ""), [rawUid]);

  const [tab, setTab] = useState<ChartTab>("24h");
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [pinnedIdx, setPinnedIdx] = useState<number | null>(null);
  const [hoveredDayIdx, setHoveredDayIdx] = useState<number | null>(null);

  // Press Escape anywhere to unpin a locked comparison hour
  useEffect(() => {
    if (pinnedIdx === null) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setPinnedIdx(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pinnedIdx]);

  const hourly = dashboard?.weather.hourly ?? EMPTY_HOURLY;
  const grid48 = dashboard?.weather.grid_48h ?? EMPTY_GRID48;
  const daily = dashboard?.weather.daily ?? EMPTY_DAILY;
  const cur = dashboard?.weather.current;

  const is48Tab = tab === "48h" || tab === "baro";
  const isBaroTab = tab === "baro";
  const slice: HourlyPoint[] = useMemo(
    () => (is48Tab ? hourly.slice(0, 48) : hourly.slice(0, 24)),
    [hourly, is48Tab]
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

  // Synoptic map forecast scrubber sync marker (MAP +Xh)
  const mapScrubber = useMemo(() => {
    const fhr = finiteOr(activeForecastHour, 0);
    if (fhr <= 0 || slice.length === 0 || tab === "7day") return null;

    const offsets = slice.map((p, i) =>
      p && Number.isFinite(p.offset_h) ? p.offset_h : i
    );
    const firstOff = offsets[0];
    const lastOff = offsets[offsets.length - 1];
    const label = `MAP +${Math.round(fhr)}h`;

    if (fhr < firstOff) return null;
    if (fhr > lastOff) {
      return { status: "beyond" as const, x: W - padR, label };
    }

    let x = chart.xs[0];
    for (let i = 1; i < offsets.length; i++) {
      if (fhr <= offsets[i]) {
        const span = offsets[i] - offsets[i - 1];
        const frac = span > 0 ? clamp((fhr - offsets[i - 1]) / span, 0, 1) : 0;
        x = chart.xs[i - 1] + frac * (chart.xs[i] - chart.xs[i - 1]);
        break;
      }
    }
    if (!Number.isFinite(x)) return null;
    return { status: "in-range" as const, x, label };
  }, [activeForecastHour, slice, chart.xs, tab]);

  const refNow = hourly.length > 0 ? hourly[0] : null;

  const validHoverIdx =
    hoverIdx != null && hoverIdx >= 0 && hoverIdx < slice.length ? hoverIdx : null;
  const hovered = validHoverIdx != null ? slice[validHoverIdx] : null;
  const hoverX = validHoverIdx != null ? chart.xs[validHoverIdx] : null;
  const hoverPct =
    hoverX != null && Number.isFinite(hoverX) ? (hoverX / W) * 100 : 50;

  const validPinnedIdx =
    pinnedIdx != null && pinnedIdx >= 0 && pinnedIdx < slice.length
      ? pinnedIdx
      : null;
  const pinnedPoint = validPinnedIdx != null ? slice[validPinnedIdx] : null;
  const pinX = validPinnedIdx != null ? chart.xs[validPinnedIdx] : null;
  const pinPct = pinX != null && Number.isFinite(pinX) ? (pinX / W) * 100 : 50;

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
    if (!slice.length) return null;
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return null;
    const rx = ((e.clientX - rect.left) / rect.width) * W;
    const frac = clamp(
      (rx - (padL + plotInsetX)) / Math.max(1, innerPlotW),
      0,
      1
    );
    return Math.round(frac * (slice.length - 1));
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
    chart.xs.length > 0 &&
    mapScrubber.x - chart.xs[0] < 48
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
    <div className="panel" style={{ flex: 0.94 }}>
      <div className="panel-head">
        <span>
          {tab === "7day"
            ? "METEOGRAM & 7-DAY OUTLOOK"
            : "METEOGRAM & 48H FORECAST GRID"}
        </span>
        <div
          style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}
        >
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
            {(["24h", "48h", "wind", "precip", "baro", "7day"] as ChartTab[]).map(
              (t) => (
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
              )
            )}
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
                const precipSum = finiteOr(d.precip_sum_mm, 0);
                const snowSum = finiteOr(d.snowfall_sum_cm, 0);
                const precipTitle =
                  snowSum > 0
                    ? `${pop}% max · Rain ${precipSum.toFixed(1)}mm · Snow ${snowSum.toFixed(1)}cm`
                    : `${pop}% max · Total ${precipSum.toFixed(1)}mm`;

                const windVal =
                  units === "metric"
                    ? Math.round(finiteOr(d.wind_max_kt, 0) * 1.852)
                    : Math.round(finiteOr(d.wind_max_kt, 0));
                const gustVal =
                  d.gust_max_kt != null
                    ? units === "metric"
                      ? Math.round(d.gust_max_kt * 1.852)
                      : Math.round(d.gust_max_kt)
                    : null;
                const gustDeltaMin = units === "metric" ? 7 : 4;
                const showGust = gustVal !== null && gustVal > windVal + gustDeltaMin;

                const uv = finiteOr(d.uv_max, 0);
                const uvColor =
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
                            width: `${widthPct}%`,
                            top: -0.5,
                            bottom: -0.5,
                            borderRadius: 999,
                            background: `linear-gradient(90deg, ${relColorAt(
                              loC
                            )}, ${relColorAt(midC)}, ${relColorAt(hiC)})`,
                          }}
                        />
                        {curDotPct !== null && (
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
                        {pop}%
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
                          ? `Max wind ${d.wind_dir_card} ${windVal} ${windUnit}, gusts to ${gustVal} ${windUnit}`
                          : `Max wind ${d.wind_dir_card} ${windVal} ${windUnit}`
                      }
                    >
                      <span style={{ color: "var(--text-value)", fontWeight: 600 }}>
                        {d.wind_dir_card} {windVal}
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
                      title={`Peak UV Index: ${uv.toFixed(1)} (scale 0–11+)`}
                    >
                      <span
                        style={{
                          fontSize: 9.2,
                          fontWeight: 700,
                          color: uvColor,
                          whiteSpace: "nowrap",
                        }}
                      >
                        UV{Math.round(uv)}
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
            {/* Interactive SVG Meteogram */}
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
                        onClick={() => setPinnedIdx(null)}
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
                      {windUnit} (24h)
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
                    setPinnedIdx((prev) => (prev === idx ? null : idx));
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
                          {Math.round(finiteOr(hovered.precip_prob, 0))}%
                        </strong>{" "}
                        · RN{" "}
                        <strong>
                          {finiteOr(hovered.precip_mm, 0).toFixed(1)}mm
                        </strong>
                        {finiteOr(hovered.snowfall_cm, 0) > 0
                          ? ` · SN ${finiteOr(hovered.snowfall_cm, 0).toFixed(1)}cm`
                          : ""}{" "}
                        · UV{" "}
                        <strong>{finiteOr(hovered.uv_index, 0).toFixed(1)}</strong>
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
                          setPinnedIdx(null);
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
                <span style={{ color: "var(--text-soft)", fontWeight: 600 }}>
                  +06h..+48h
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
                      const isMapStep =
                        activeForecastHour > 0 &&
                        stepH !== null &&
                        Math.abs(stepH - activeForecastHour) <= 2;
                      return (
                        <tr
                          key={r.label}
                          title="Click to pin this forecast hour on the chart"
                          onClick={() => {
                            if (stepH === null) return;
                            const targetIdx = hourly.findIndex(
                              (h) => Math.round(h.offset_h) === stepH
                            );
                            const idx =
                              targetIdx >= 0
                                ? targetIdx
                                : Math.min(stepH, Math.max(0, hourly.length - 1));
                            if (idx >= 24 && !is48Tab) {
                              setTab("48h");
                            }
                            setPinnedIdx((prev) => (prev === idx ? null : idx));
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
                                r.precip_prob >= 50
                                  ? "#38bdf8"
                                  : "var(--text-soft)",
                              fontWeight: r.precip_prob >= 50 ? 700 : 500,
                            }}
                          >
                            {r.precip_prob}%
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
