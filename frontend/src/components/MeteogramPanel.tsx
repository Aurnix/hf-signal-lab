import React, { useMemo, useState } from "react";
import { fmtTemp, fmtWind } from "../api";
import type { DashboardPayload, HourlyPoint, UnitSystem } from "../types";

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

function niceScale(
  rawMin: number,
  rawMax: number,
  intervals: number,
  allowedSteps: number[],
  clampZeroMin = false
): AxisScale {
  const safeMin = Number.isFinite(rawMin) ? rawMin : 0;
  const safeMax = Number.isFinite(rawMax) ? rawMax : 10;
  const span = Math.max(safeMax - safeMin, allowedSteps[0] * 0.5);

  if (clampZeroMin) {
    let step = allowedSteps[allowedSteps.length - 1];
    for (const s of allowedSteps) {
      if (s * intervals >= Math.max(safeMax * 1.12, s * intervals * 0.35)) {
        step = s;
        break;
      }
    }
    const ticks = Array.from({ length: intervals + 1 }, (_, i) =>
      Number((i * step).toFixed(2))
    );
    return { min: 0, max: step * intervals, step, ticks };
  }

  let chosenStep = allowedSteps[allowedSteps.length - 1];
  let lo = 0;
  for (const s of allowedSteps) {
    const total = s * intervals;
    if (total < span + s * 0.35) continue;
    const mid = (safeMin + safeMax) / 2;
    let candidateLo = Math.floor((mid - total / 2) / s) * s;
    if (candidateLo > safeMin - s * 0.15) candidateLo -= s;
    if (candidateLo + total < safeMax + s * 0.15) continue;
    chosenStep = s;
    lo = candidateLo;
    break;
  }

  if (lo + chosenStep * intervals < safeMax) {
    lo = Math.floor(safeMin / chosenStep) * chosenStep;
    while (lo + chosenStep * intervals < safeMax) {
      chosenStep = chosenStep * 2;
      lo = Math.floor(safeMin / chosenStep) * chosenStep;
    }
  }

  const hi = lo + chosenStep * intervals;
  const ticks = Array.from({ length: intervals + 1 }, (_, i) =>
    Number((lo + i * chosenStep).toFixed(2))
  );
  return { min: lo, max: hi, step: chosenStep, ticks };
}

function parseHourOfDay(iso: string | undefined, fallback: number): number {
  if (!iso || iso.length < 16) return fallback;
  const hh = Number(iso.slice(11, 13));
  const mm = Number(iso.slice(14, 16));
  if (!Number.isFinite(hh) || !Number.isFinite(mm)) return fallback;
  return hh + mm / 60;
}

function formatTickVal(v: number): string {
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}

export const MeteogramPanel: React.FC<Props> = ({
  dashboard,
  units,
  forecastModel,
  onChangeModel,
}) => {
  const [tab, setTab] = useState<ChartTab>("24h");
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const hourly = dashboard?.weather.hourly ?? [];
  const grid48 = dashboard?.weather.grid_48h ?? [];
  const daily = dashboard?.weather.daily ?? [];
  const cur = dashboard?.weather.current;

  const slice: HourlyPoint[] = useMemo(
    () => (tab === "48h" ? hourly.slice(0, 48) : hourly.slice(0, 24)),
    [hourly, tab]
  );

  const sunriseH = parseHourOfDay(cur?.sunrise, 6.5);
  const sunsetH = parseHourOfDay(cur?.sunset, 18.5);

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

  const temps = slice.map((p) =>
    units === "imperial" ? p.temp_f ?? 32 : p.temp_c ?? 0
  );
  const dewps = slice.map((p) =>
    units === "imperial" ? p.dewp_f ?? 25 : p.dewp_c ?? -2
  );
  const baros = slice.map((p) => p.pressure_hpa ?? 1013);
  const winds = slice.map((p) =>
    units === "metric" ? p.wind_kmh ?? 0 : p.wind_kt ?? 0
  );
  const gusts = slice.map((p) =>
    units === "metric" ? p.gust_kmh ?? 0 : p.gust_kt ?? 0
  );
  const rainMms = slice.map((p) => Math.max(0, p.precip_mm ?? 0));
  const snowCms = slice.map((p) => Math.max(0, p.snowfall_cm ?? 0));
  const pops = slice.map((p) => Math.max(0, Math.min(100, p.precip_prob ?? 0)));

  const tempScale = useMemo(() => {
    if (!slice.length) return niceScale(20, 80, 4, [5, 10, 15, 20]);
    const rawMin = Math.min(...temps, ...dewps);
    const rawMax = Math.max(...temps, ...dewps);
    return niceScale(
      rawMin,
      rawMax,
      4,
      units === "imperial" ? [5, 10, 15, 20, 25] : [2, 5, 10, 15]
    );
  }, [slice.length, temps, dewps, units]);

  const baroScale = useMemo(() => {
    if (!slice.length) return niceScale(1004, 1024, 4, [4, 5, 8, 10]);
    const rawMin = Math.min(...baros);
    const rawMax = Math.max(...baros);
    return niceScale(rawMin, rawMax, 4, [2, 4, 5, 8, 10]);
  }, [slice.length, baros]);

  const windScale = useMemo(() => {
    const rawMax = slice.length ? Math.max(...gusts, ...winds, 8) : 20;
    return niceScale(0, rawMax, 4, [2, 5, 10, 15, 20, 25], true);
  }, [slice.length, gusts, winds]);

  const precipScale = useMemo(() => {
    const rawMax = slice.length
      ? Math.max(...rainMms, ...snowCms, 1.5)
      : 4;
    return niceScale(0, rawMax, 4, [0.5, 1, 2, 5, 10, 20, 50], true);
  }, [slice.length, rainMms, snowCms]);

  const xAt = (i: number) =>
    padL +
    plotInsetX +
    (slice.length > 1
      ? (i / (slice.length - 1)) * innerPlotW
      : innerPlotW / 2);

  const yTemp = (v: number) =>
    padT +
    plotH -
    ((v - tempScale.min) / Math.max(1, tempScale.max - tempScale.min)) * plotH;
  const yBaro = (v: number) =>
    padT +
    plotH -
    ((v - baroScale.min) / Math.max(1, baroScale.max - baroScale.min)) * plotH;
  const yWind = (v: number) =>
    padT + plotH - (v / Math.max(1, windScale.max)) * plotH;
  const yPrecip = (v: number) =>
    padT + plotH - (v / Math.max(0.5, precipScale.max)) * plotH;
  const yPop = (v: number) => padT + plotH - (v / 100) * plotH;

  const makePath = (vals: number[], yFn: (v: number) => number) =>
    vals
      .map(
        (v, i) => `${i === 0 ? "M" : "L"}${xAt(i).toFixed(1)},${yFn(v).toFixed(1)}`
      )
      .join(" ");

  const makeAreaPath = (vals: number[], yFn: (v: number) => number) => {
    if (!vals.length) return "";
    const line = makePath(vals, yFn);
    return `${line} L${xAt(vals.length - 1).toFixed(1)},${baseY.toFixed(
      1
    )} L${xAt(0).toFixed(1)},${baseY.toFixed(1)} Z`;
  };

  // Daylight / twilight / nighttime vertical background shading bands + sunrise/sunset markers
  const { dayNightBands, solarMarkers } = useMemo(() => {
    if (!slice.length) return { dayNightBands: [], solarMarkers: [] };
    const bands: { x: number; w: number; kind: "night" | "twilight" | "day" }[] = [];
    const markers: { x: number; kind: "sunrise" | "sunset"; label: string }[] = [];

    for (let i = 0; i < slice.length; i++) {
      const h = parseHourOfDay(slice[i].time, i % 24);
      const xLeft = i === 0 ? padL : (xAt(i - 1) + xAt(i)) / 2;
      const xRight = i === slice.length - 1 ? W - padR : (xAt(i) + xAt(i + 1)) / 2;

      const nearSunrise = Math.abs(h - sunriseH) <= 0.6;
      const nearSunset = Math.abs(h - sunsetH) <= 0.6;
      let kind: "night" | "twilight" | "day";
      if (nearSunrise || nearSunset) {
        kind = "twilight";
      } else if (h > sunriseH && h < sunsetH) {
        kind = "day";
      } else {
        kind = "night";
      }

      const prev = bands[bands.length - 1];
      if (prev && prev.kind === kind) {
        prev.w = xRight - prev.x;
      } else {
        bands.push({ x: xLeft, w: Math.max(0, xRight - xLeft), kind });
      }

      if (i > 0) {
        const prevH = parseHourOfDay(slice[i - 1].time, (i - 1) % 24);
        // Handle normal same-day transition (not midnight wrap)
        if (h > prevH) {
          if (prevH <= sunriseH && sunriseH < h) {
            const frac = (sunriseH - prevH) / Math.max(0.01, h - prevH);
            const mx = xAt(i - 1) + frac * (xAt(i) - xAt(i - 1));
            markers.push({
              x: mx,
              kind: "sunrise",
              label: cur?.sunrise ? cur.sunrise.slice(11, 16) : "SR",
            });
          }
          if (prevH <= sunsetH && sunsetH < h) {
            const frac = (sunsetH - prevH) / Math.max(0.01, h - prevH);
            const mx = xAt(i - 1) + frac * (xAt(i) - xAt(i - 1));
            markers.push({
              x: mx,
              kind: "sunset",
              label: cur?.sunset ? cur.sunset.slice(11, 16) : "SS",
            });
          }
        }
      }
    }

    return { dayNightBands: bands, solarMarkers: markers };
  }, [slice, sunriseH, sunsetH, cur?.sunrise, cur?.sunset, innerPlotW]);

  const totalRain24 = useMemo(
    () => rainMms.reduce((acc, v) => acc + v, 0),
    [rainMms]
  );
  const totalSnow24 = useMemo(
    () => snowCms.reduce((acc, v) => acc + v, 0),
    [snowCms]
  );

  const hovered = hoverIdx != null && slice[hoverIdx] ? slice[hoverIdx] : null;
  const hoverPct =
    hoverIdx != null && slice.length > 1
      ? (xAt(hoverIdx) / W) * 100
      : 50;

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
              const dayName = dt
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
                    {hovered.time.slice(11, 16)} ·{" "}
                    {fmtTemp(hovered.temp_f, hovered.temp_c, units)} ·{" "}
                    {hovered.pressure_hpa?.toFixed(1) ?? "—"} hPa · POP{" "}
                    {hovered.precip_prob}%
                  </span>
                ) : tab === "precip" ? (
                  <span style={{ color: "var(--text-soft)", fontSize: 9.5 }}>
                    24H Σ {totalRain24.toFixed(1)}mm · Snow{" "}
                    {totalSnow24.toFixed(1)}cm
                  </span>
                ) : (
                  <span style={{ color: "var(--text-mute)", fontSize: 9.5 }}>
                    ☀ {cur?.sunrise ? cur.sunrise.slice(11, 16) : "—"}–
                    {cur?.sunset ? cur.sunset.slice(11, 16) : "—"}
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
                    const rx = ((e.clientX - rect.left) / rect.width) * W;
                    const frac = Math.max(
                      0,
                      Math.min(1, (rx - (padL + plotInsetX)) / Math.max(1, innerPlotW))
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
                    slice.map((p, i) => {
                      const barH = (p.precip_prob / 100) * plotH * 0.58;
                      const bw = Math.max(
                        2.5,
                        innerPlotW / Math.max(1, slice.length) - 2
                      );
                      return (
                        <rect
                          key={i}
                          x={xAt(i) - bw / 2}
                          y={baseY - barH}
                          width={bw}
                          height={barH}
                          rx={1}
                          fill="rgba(56, 189, 248, 0.24)"
                        />
                      );
                    })}

                  {/* Tab-specific curves & fills */}
                  {tab === "wind" && slice.length > 0 && (
                    <>
                      <path
                        d={makeAreaPath(winds, yWind)}
                        fill="url(#meteoWindGrad)"
                      />
                      <path
                        d={makePath(gusts, yWind)}
                        fill="none"
                        stroke="var(--warn)"
                        strokeWidth="1.5"
                        strokeDasharray="3 2"
                      />
                      <path
                        d={makePath(winds, yWind)}
                        fill="none"
                        stroke="var(--accent)"
                        strokeWidth="2.1"
                      />
                    </>
                  )}

                  {tab === "precip" && slice.length > 0 && (
                    <>
                      <path
                        d={makeAreaPath(pops, yPop)}
                        fill="url(#meteoPopGrad)"
                      />
                      {slice.map((p, i) => {
                        const slotW = Math.max(
                          4,
                          innerPlotW / Math.max(1, slice.length) - 2
                        );
                        const rainVal = Math.max(0, p.precip_mm ?? 0);
                        const snowVal = Math.max(0, p.snowfall_cm ?? 0);
                        const rainH = Math.max(
                          rainVal > 0 ? 2 : 0,
                          baseY - yPrecip(rainVal)
                        );
                        const snowH = Math.max(
                          snowVal > 0 ? 2 : 0,
                          baseY - yPrecip(snowVal)
                        );
                        const hasBoth = rainVal > 0 && snowVal > 0;
                        const barW = hasBoth ? Math.max(2, slotW * 0.48) : slotW * 0.72;
                        return (
                          <g key={i}>
                            {rainVal > 0 && (
                              <rect
                                x={
                                  hasBoth
                                    ? xAt(i) - barW - 0.5
                                    : xAt(i) - barW / 2
                                }
                                y={baseY - rainH}
                                width={barW}
                                height={rainH}
                                rx={1}
                                fill="rgba(56, 189, 248, 0.8)"
                              />
                            )}
                            {snowVal > 0 && (
                              <rect
                                x={
                                  hasBoth
                                    ? xAt(i) + 0.5
                                    : xAt(i) - barW / 2
                                }
                                y={baseY - snowH}
                                width={barW}
                                height={snowH}
                                rx={1}
                                fill="rgba(196, 181, 253, 0.9)"
                                stroke="rgba(224, 242, 254, 0.85)"
                                strokeWidth="0.6"
                              />
                            )}
                          </g>
                        );
                      })}
                      <path
                        d={makePath(pops, yPop)}
                        fill="none"
                        stroke="var(--accent)"
                        strokeWidth="1.9"
                      />
                    </>
                  )}

                  {(tab === "24h" || tab === "48h") && slice.length > 0 && (
                    <>
                      <path
                        d={makeAreaPath(temps, yTemp)}
                        fill="url(#meteoTempGrad)"
                      />
                      <path
                        d={makePath(baros, yBaro)}
                        fill="none"
                        stroke="var(--accent)"
                        strokeWidth="1.5"
                        opacity={0.9}
                      />
                      <path
                        d={makePath(dewps, yTemp)}
                        fill="none"
                        stroke="var(--ok)"
                        strokeWidth="1.2"
                        strokeDasharray="3 3"
                        opacity={0.85}
                      />
                      <path
                        d={makePath(temps, yTemp)}
                        fill="none"
                        stroke="var(--warn)"
                        strokeWidth="2.1"
                      />
                    </>
                  )}

                  {/* X-axis time ticks */}
                  {slice.map((p, i) => {
                    const step = tab === "48h" ? 8 : 4;
                    if (i % step !== 0 && i !== slice.length - 1) return null;
                    return (
                      <text
                        key={i}
                        x={xAt(i)}
                        y={H - 5}
                        textAnchor="middle"
                        fill="var(--text-dim)"
                        fontSize="8.8"
                      >
                        {p.time.slice(11, 16)}
                      </text>
                    );
                  })}

                  {/* NOW vertical anchor line at offset 0 */}
                  {slice.length > 0 && (
                    <g>
                      <line
                        x1={xAt(0)}
                        x2={xAt(0)}
                        y1={padT}
                        y2={baseY}
                        stroke="var(--ok)"
                        strokeWidth="1"
                        strokeDasharray="2 2"
                        opacity={0.75}
                      />
                      <text
                        x={xAt(0) + 3}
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
                  {hoverIdx != null && slice[hoverIdx] && (
                    <g>
                      <line
                        x1={xAt(hoverIdx)}
                        x2={xAt(hoverIdx)}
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
                            cx={xAt(hoverIdx)}
                            cy={yWind(gusts[hoverIdx])}
                            r={2.8}
                            fill="var(--warn)"
                            stroke="var(--bg)"
                          />
                          <circle
                            cx={xAt(hoverIdx)}
                            cy={yWind(winds[hoverIdx])}
                            r={3.5}
                            fill="var(--accent)"
                            stroke="var(--bg)"
                          />
                        </>
                      ) : tab === "precip" ? (
                        <circle
                          cx={xAt(hoverIdx)}
                          cy={yPop(pops[hoverIdx])}
                          r={3.5}
                          fill="var(--accent)"
                          stroke="var(--bg)"
                        />
                      ) : (
                        <>
                          <circle
                            cx={xAt(hoverIdx)}
                            cy={yTemp(dewps[hoverIdx])}
                            r={2.6}
                            fill="var(--ok)"
                            stroke="var(--bg)"
                          />
                          <circle
                            cx={xAt(hoverIdx)}
                            cy={yBaro(baros[hoverIdx])}
                            r={2.6}
                            fill="var(--accent)"
                            stroke="var(--bg)"
                          />
                          <circle
                            cx={xAt(hoverIdx)}
                            cy={yTemp(temps[hoverIdx])}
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
                        {hovered.time.slice(5, 10)} {hovered.time.slice(11, 16)}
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
                        <strong>{(hovered.precip_mm ?? 0).toFixed(1)}mm</strong>
                        {(hovered.snowfall_cm ?? 0) > 0
                          ? ` · SN ${(hovered.snowfall_cm ?? 0).toFixed(1)}cm`
                          : ""}
                      </span>
                      <span>
                        RH{" "}
                        <strong>
                          {hovered.humidity != null
                            ? `${Math.round(hovered.humidity)}%`
                            : "—"}
                        </strong>{" "}
                        · CLD <strong>{Math.round(hovered.cloud_cover ?? 0)}%</strong>{" "}
                        · UV <strong>{(hovered.uv_index ?? 0).toFixed(1)}</strong>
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
