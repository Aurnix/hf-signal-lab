import React, { useState } from "react";
import { fmtTemp, fmtWind } from "../api";
import type { DashboardPayload, UnitSystem } from "../types";

interface Props {
  dashboard: DashboardPayload | null;
  units: UnitSystem;
}

type ChartTab = "24h" | "48h" | "wind" | "7day";

export const MeteogramPanel: React.FC<Props> = ({ dashboard, units }) => {
  const [tab, setTab] = useState<ChartTab>("24h");
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const hourly = dashboard?.weather.hourly ?? [];
  const grid48 = dashboard?.weather.grid_48h ?? [];
  const daily = dashboard?.weather.daily ?? [];

  const slice = tab === "48h" ? hourly.slice(0, 48) : hourly.slice(0, 24);

  const W = 560;
  const H = 148;
  const padL = 34;
  const padR = 40;
  const padT = 14;
  const padB = 22;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const temps = slice.map((p) => (units === "imperial" ? p.temp_f ?? 32 : p.temp_c ?? 0));
  const dewps = slice.map((p) => (units === "imperial" ? p.dewp_f ?? 25 : p.dewp_c ?? -2));
  const baros = slice.map((p) => p.pressure_hpa ?? 1013);
  const winds = slice.map((p) => (units === "metric" ? p.wind_kmh ?? 0 : p.wind_kt ?? 0));
  const gusts = slice.map((p) => (units === "metric" ? p.gust_kmh ?? 0 : p.gust_kt ?? 0));

  const tMin = Math.min(...temps, ...dewps, 0) - 3;
  const tMax = Math.max(...temps, ...dewps, 10) + 3;
  const pMin = Math.min(...baros, 1005) - 2;
  const pMax = Math.max(...baros, 1020) + 2;
  const wMax = Math.max(...gusts, ...winds, 15) + 4;

  const xAt = (i: number) =>
    padL + (slice.length > 1 ? (i / (slice.length - 1)) * plotW : 0);
  const yTemp = (v: number) =>
    padT + plotH - ((v - tMin) / Math.max(1, tMax - tMin)) * plotH;
  const yBaro = (v: number) =>
    padT + plotH - ((v - pMin) / Math.max(1, pMax - pMin)) * plotH;
  const yWind = (v: number) =>
    padT + plotH - (v / Math.max(1, wMax)) * plotH;

  const makePath = (vals: number[], yFn: (v: number) => number) =>
    vals
      .map((v, i) => `${i === 0 ? "M" : "L"}${xAt(i).toFixed(1)},${yFn(v).toFixed(1)}`)
      .join(" ");

  const hovered = hoverIdx != null && slice[hoverIdx] ? slice[hoverIdx] : null;

  return (
    <div className="panel" style={{ flex: 0.92 }}>
      <div className="panel-head">
        <span>METEOGRAM &amp; 48H FORECAST GRID</span>
        <div className="bracket-bar">
          {(["24h", "48h", "wind", "7day"] as ChartTab[]).map((t) => (
            <button
              key={t}
              className={`bracket-btn ${tab === t ? "active" : ""}`}
              onClick={() => setTab(t)}
            >
              [{t.toUpperCase()}]
            </button>
          ))}
        </div>
      </div>

      <div
        className="panel-body tight"
        style={{
          display: "grid",
          gridTemplateColumns: tab === "7day" ? "1fr" : "1.55fr 1fr",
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
              const dayName = dt.toLocaleDateString("en-US", { weekday: "short" }).toUpperCase();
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
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <strong style={{ color: "var(--text-value)" }}>{dayName}</strong>
                    <span style={{ fontSize: 10, color: "var(--text-mute)" }}>{d.date.slice(5)}</span>
                  </div>
                  <div style={{ fontSize: 11, color: "var(--accent)", fontWeight: 700 }}>
                    {d.condition_abbr}
                  </div>
                  <div style={{ fontSize: 10, color: "var(--text-soft)" }}>{d.condition}</div>
                  <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 700 }}>
                    <span style={{ color: "var(--warn)" }}>
                      {fmtTemp(d.temp_max_f, d.temp_max_c, units)}
                    </span>
                    <span style={{ color: "var(--text-dim)" }}>
                      {fmtTemp(d.temp_min_f, d.temp_min_c, units)}
                    </span>
                  </div>
                  <div style={{ fontSize: 10, color: "var(--text-dim)" }}>
                    POP {d.precip_prob_max}% · {d.wind_dir_card} {Math.round(d.wind_max_kt ?? 0)}kt
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <>
            {/* Interactive SVG Meteogram */}
            <div style={{ position: "relative", display: "flex", flexDirection: "column", minHeight: 0 }}>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  fontSize: 10,
                  color: "var(--text-dim)",
                  marginBottom: 2,
                }}
              >
                {tab === "wind" ? (
                  <span>
                    <strong style={{ color: "var(--accent)" }}>━ Wind</strong>{" "}
                    <strong style={{ color: "var(--warn)" }}>┄ Gusts</strong>{" "}
                    ({units === "metric" ? "km/h" : "kt"})
                  </span>
                ) : (
                  <span>
                    <strong style={{ color: "var(--warn)" }}>━ Temp</strong>{" "}
                    <strong style={{ color: "var(--ok)" }}>┄ Dewpt</strong>{" "}
                    <strong style={{ color: "var(--accent)" }}>━ Baro</strong>{" "}
                    <strong style={{ color: "rgba(88,166,255,0.55)" }}>▮ Precip%</strong>
                  </span>
                )}
                {hovered && (
                  <span style={{ color: "var(--text-value)", fontWeight: 700 }}>
                    {hovered.time.slice(11, 16)} ·{" "}
                    {fmtTemp(hovered.temp_f, hovered.temp_c, units)} ·{" "}
                    {hovered.pressure_hpa?.toFixed(1)} hPa · POP {hovered.precip_prob}% ·{" "}
                    {hovered.wind_dir_card} {Math.round(hovered.wind_kt ?? 0)}kt
                  </span>
                )}
              </div>

              <svg
                viewBox={`0 0 ${W} ${H}`}
                style={{ width: "100%", height: "100%", display: "block" }}
                onMouseLeave={() => setHoverIdx(null)}
                onMouseMove={(e) => {
                  if (!slice.length) return;
                  const rect = e.currentTarget.getBoundingClientRect();
                  const rx = ((e.clientX - rect.left) / rect.width) * W;
                  const frac = Math.max(0, Math.min(1, (rx - padL) / plotW));
                  setHoverIdx(Math.round(frac * (slice.length - 1)));
                }}
              >
                {/* Horizontal gridlines */}
                {[0, 0.25, 0.5, 0.75, 1].map((frac, idx) => {
                  const y = padT + frac * plotH;
                  const leftVal =
                    tab === "wind"
                      ? Math.round(wMax * (1 - frac))
                      : Math.round(tMax - frac * (tMax - tMin));
                  const rightVal = Math.round(pMax - frac * (pMax - pMin));
                  return (
                    <g key={idx}>
                      <line
                        x1={padL}
                        x2={W - padR}
                        y1={y}
                        y2={y}
                        stroke="rgba(140,165,195,0.14)"
                        strokeDasharray="2 3"
                      />
                      <text
                        x={padL - 4}
                        y={y + 3}
                        textAnchor="end"
                        fill="var(--text-mute)"
                        fontSize="9"
                      >
                        {leftVal}
                        {tab === "wind" ? "" : "°"}
                      </text>
                      {tab !== "wind" && (
                        <text
                          x={W - padR + 4}
                          y={y + 3}
                          textAnchor="start"
                          fill="var(--accent)"
                          opacity={0.75}
                          fontSize="9"
                        >
                          {rightVal}
                        </text>
                      )}
                    </g>
                  );
                })}

                {/* Precip % column bars */}
                {tab !== "wind" &&
                  slice.map((p, i) => {
                    const barH = (p.precip_prob / 100) * plotH * 0.65;
                    const bw = Math.max(3, plotW / Math.max(1, slice.length) - 2);
                    return (
                      <rect
                        key={i}
                        x={xAt(i) - bw / 2}
                        y={padT + plotH - barH}
                        width={bw}
                        height={barH}
                        fill="rgba(56, 189, 248, 0.25)"
                      />
                    );
                  })}

                {tab === "wind" ? (
                  <>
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
                      strokeWidth="2"
                    />
                  </>
                ) : (
                  <>
                    <path
                      d={makePath(baros, yBaro)}
                      fill="none"
                      stroke="var(--accent)"
                      strokeWidth="1.6"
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
                      fontSize="9"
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
                      y2={padT + plotH}
                      stroke="var(--ok)"
                      strokeWidth="1"
                      strokeDasharray="2 2"
                      opacity={0.75}
                    />
                    <text x={xAt(0) + 3} y={padT + 8} fill="var(--ok)" fontSize="8.5" fontWeight="700">
                      NOW
                    </text>
                  </g>
                )}

                {/* Hover Crosshair */}
                {hoverIdx != null && slice[hoverIdx] && (
                  <g>
                    <line
                      x1={xAt(hoverIdx)}
                      x2={xAt(hoverIdx)}
                      y1={padT}
                      y2={padT + plotH}
                      stroke="var(--text-value)"
                      strokeWidth="1"
                      strokeDasharray="2 2"
                      opacity={0.7}
                    />
                    <circle
                      cx={xAt(hoverIdx)}
                      cy={
                        tab === "wind"
                          ? yWind(winds[hoverIdx])
                          : yTemp(temps[hoverIdx])
                      }
                      r={3.5}
                      fill="var(--warn)"
                      stroke="var(--bg)"
                    />
                  </g>
                )}
              </svg>
            </div>

            {/* 48H Forecast Grid Table */}
            <div style={{ overflowY: "auto", borderLeft: "1px solid var(--border)", paddingLeft: 8 }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 10.5 }}>
                <thead>
                  <tr style={{ color: "var(--text-dim)", borderBottom: "1px solid var(--border)" }}>
                    <th style={{ textAlign: "left", paddingBottom: 3 }}>STEP</th>
                    <th style={{ textAlign: "right", paddingBottom: 3 }}>TEMP</th>
                    <th style={{ textAlign: "right", paddingBottom: 3 }}>WIND</th>
                    <th style={{ textAlign: "right", paddingBottom: 3 }}>POP</th>
                    <th style={{ textAlign: "right", paddingBottom: 3 }}>WX</th>
                  </tr>
                </thead>
                <tbody>
                  {grid48.map((r) => (
                    <tr
                      key={r.label}
                      style={{ borderBottom: "1px dashed rgba(255,255,255,0.05)" }}
                    >
                      <td style={{ padding: "2.5px 0", color: "var(--text-soft)", fontWeight: 700 }}>
                        {r.label}
                      </td>
                      <td style={{ textAlign: "right", color: "var(--text-value)", fontWeight: 600 }}>
                        {fmtTemp(r.temp_f, r.temp_c, units)}
                      </td>
                      <td style={{ textAlign: "right", color: "var(--text-soft)" }}>
                        {fmtWind(r.wind_dir_card, r.wind_kt, null, r.wind_kmh, null, units)
                          .replace(" km/h", "")
                          .replace(" kt", "kt")}
                      </td>
                      <td
                        style={{
                          textAlign: "right",
                          color: r.precip_prob >= 50 ? "var(--accent)" : "var(--text-dim)",
                        }}
                      >
                        {r.precip_prob}%
                      </td>
                      <td
                        style={{
                          textAlign: "right",
                          fontWeight: 700,
                          color:
                            r.condition_abbr.includes("SN") || r.condition_abbr.includes("TS")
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
          </>
        )}
      </div>
    </div>
  );
};
