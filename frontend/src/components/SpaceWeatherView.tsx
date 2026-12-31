import React, { useMemo, useState } from "react";
import { Compass } from "lucide-react";
import type { DashboardPayload, SavedLocation, SpaceWeatherPayload } from "../types";

interface Props {
  location: SavedLocation;
  dashboard: DashboardPayload | null;
}

interface DxPreset {
  id: string;
  label: string;
  lat: number;
  lon: number;
}

const DX_PRESETS: DxPreset[] = [
  { id: "nmf", label: "NMF Boston", lat: 42.36, lon: -71.06 },
  { id: "nmc", label: "NMC Pt. Reyes", lat: 38.07, lon: -122.95 },
  { id: "dwd", label: "DWD Hamburg", lat: 53.55, lon: 9.99 },
  { id: "axm", label: "AXM Canberra", lat: -35.28, lon: 149.13 },
  { id: "jmh", label: "JMH Tokyo", lat: 35.68, lon: 139.65 },
  { id: "wwv", label: "WWV Ft. Collins", lat: 40.68, lon: -105.04 },
];

const DEG = Math.PI / 180;
const RAD = 180 / Math.PI;

function formatXrayClass(flux: number): string {
  if (!Number.isFinite(flux) || flux <= 0) return "A0.0";
  if (flux < 1e-7) return `A${(flux / 1e-8).toFixed(1)}`;
  if (flux < 1e-6) return `B${(flux / 1e-7).toFixed(1)}`;
  if (flux < 1e-5) return `C${(flux / 1e-6).toFixed(1)}`;
  if (flux < 1e-4) return `M${(flux / 1e-5).toFixed(1)}`;
  return `X${(flux / 1e-4).toFixed(1)}`;
}

function fmtUtc(raw: string): string {
  if (!raw) return "—";
  const cleaned = raw.replace("T", " ").replace(/\.\d+$/, "").replace(/Z$/i, "").trim();
  const short = cleaned.length >= 16 ? cleaned.slice(0, 16) : cleaned;
  return `${short}Z`;
}

function latLonToMaidenhead(lat: number, lon: number): string {
  const adjLon = Math.max(-180, Math.min(179.9999, lon)) + 180;
  const adjLat = Math.max(-90, Math.min(89.9999, lat)) + 90;
  const fLon = Math.floor(adjLon / 20);
  const fLat = Math.floor(adjLat / 10);
  const sLon = Math.floor((adjLon % 20) / 2);
  const sLat = Math.floor(adjLat % 10);
  const subLon = Math.floor(((adjLon % 2) / 2) * 24);
  const subLat = Math.floor((adjLat % 1) * 24);
  return (
    String.fromCharCode(65 + fLon) +
    String.fromCharCode(65 + fLat) +
    String(sLon) +
    String(sLat) +
    String.fromCharCode(97 + subLon) +
    String.fromCharCode(97 + subLat)
  );
}

function maidenheadToLatLon(raw: string): { lat: number; lon: number; grid: string } | null {
  const s = raw.trim();
  const m = /^([A-Ra-r]{2})(\d{2})([A-Xa-x]{2})?$/.exec(s);
  if (!m) return null;
  const fLon = m[1][0].toUpperCase().charCodeAt(0) - 65;
  const fLat = m[1][1].toUpperCase().charCodeAt(0) - 65;
  const sqLon = parseInt(m[2][0], 10);
  const sqLat = parseInt(m[2][1], 10);
  let lon = fLon * 20 - 180 + sqLon * 2;
  let lat = fLat * 10 - 90 + sqLat * 1;
  let norm = m[1].toUpperCase() + m[2];
  if (m[3]) {
    const subLon = m[3][0].toLowerCase().charCodeAt(0) - 97;
    const subLat = m[3][1].toLowerCase().charCodeAt(0) - 97;
    lon += subLon * (2 / 24) + 1 / 24;
    lat += subLat * (1 / 24) + 1 / 48;
    norm += m[3].toLowerCase();
  } else {
    lon += 1.0;
    lat += 0.5;
  }
  return { lat, lon, grid: norm };
}

function estSolarElevDeg(lat: number, lon: number, now = new Date()): number {
  const startOfYear = Date.UTC(now.getUTCFullYear(), 0, 0);
  const doy = (now.getTime() - startOfYear) / 86_400_000;
  const decl = 23.44 * Math.sin(((2 * Math.PI) / 365) * (284 + doy)) * DEG;
  const utcHours = now.getUTCHours() + now.getUTCMinutes() / 60;
  const hourAngle = (utcHours + lon / 15 - 12) * 15 * DEG;
  const latR = lat * DEG;
  const sinEl =
    Math.sin(latR) * Math.sin(decl) + Math.cos(latR) * Math.cos(decl) * Math.cos(hourAngle);
  return Math.asin(Math.max(-1, Math.min(1, sinEl))) * RAD;
}

interface PathResult {
  targetLabel: string;
  targetGrid: string;
  distKm: number;
  distMi: number;
  spDeg: number;
  lpDeg: number;
  hops: number;
  hopLabel: string;
  midElDeg: number;
  pathMufMhz: number;
  bestBand: string;
  bestFreqMhz: number;
  bestTone: "ok" | "warn" | "err";
}

function computeGreatCirclePath(
  qthLat: number,
  qthLon: number,
  targetLat: number,
  targetLon: number,
  targetLabel: string,
  targetGrid: string,
  swx: SpaceWeatherPayload
): PathResult {
  const lat1 = qthLat * DEG;
  const lon1 = qthLon * DEG;
  const lat2 = targetLat * DEG;
  const lon2 = targetLon * DEG;
  const dLat = lat2 - lat1;
  const dLon = lon2 - lon1;

  const sinDLat = Math.sin(dLat / 2);
  const sinDLon = Math.sin(dLon / 2);
  const a = sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLon * sinDLon;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
  const distKm = 6371 * c;
  const distMi = distKm * 0.621371;

  let spDeg = 0;
  if (distKm >= 1) {
    const y = Math.sin(dLon) * Math.cos(lat2);
    const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
    spDeg = (Math.atan2(y, x) * RAD + 360) % 360;
  }
  const lpDeg = (spDeg + 180) % 360;

  let hops = 1;
  let hopLabel = "1F2";
  if (distKm < 60) {
    hopLabel = "LOCAL";
  } else if (distKm < 550) {
    hopLabel = "1 NVIS";
  } else {
    hops = Math.max(1, Math.ceil(distKm / 3500));
    hopLabel = `${hops}F2`;
  }

  // Midpoint solar elevation drives path foF2/MUF adjustment relative to QTH
  const bx = Math.cos(lat2) * Math.cos(dLon);
  const by = Math.cos(lat2) * Math.sin(dLon);
  const midLat =
    Math.atan2(
      Math.sin(lat1) + Math.sin(lat2),
      Math.sqrt((Math.cos(lat1) + bx) ** 2 + by ** 2)
    ) * RAD;
  const midLon = (lon1 + Math.atan2(by, Math.cos(lat1) + bx)) * RAD;
  const midElDeg = estSolarElevDeg(midLat, midLon);
  const midDay = midElDeg > -4;

  // Empirical foF2 at midpoint & obliquity factor M(d) for hop geometry
  const cosZ = Math.max(0.08, Math.sin(Math.max(4, midElDeg + 8) * DEG));
  let midFof2 = (2.8 + 0.048 * Math.max(65, Math.min(280, swx.sfi))) * (0.58 + 0.42 * Math.sqrt(cosZ));
  if (swx.kp >= 4) midFof2 *= Math.max(0.55, 1 - 0.08 * (swx.kp - 3));
  const hopLenKm = distKm / Math.max(1, hops);
  const obliquity = distKm < 500 ? 1.15 : Math.min(3.15, 1.15 + (hopLenKm / 3500) * 1.9);
  const pathMufMhz = Math.max(4.5, Math.min(46, Math.round(midFof2 * obliquity * 10) / 10));
  const fotMhz = pathMufMhz * 0.85;

  // Score every band in the live matrix for this exact path distance & illumination
  const dAbs = midDay && swx.xray_flux >= 1e-5 ? Math.min(3, Math.log10(swx.xray_flux / 1e-5) + 1) : 0;
  let best = swx.propagation.bands[3] || swx.propagation.bands[0];
  let bestScore = -999;

  for (const b of swx.propagation.bands) {
    let score = 0;
    if (distKm < 550) {
      // NVIS / regional favors 80m-40m (60m) below foF2
      if (b.freq_mhz <= midFof2 * 0.95 && b.freq_mhz >= 3.0) {
        score = 4.2 - Math.abs(b.freq_mhz - Math.min(7.1, midFof2 * 0.72)) * 0.4;
      } else if (b.freq_mhz < 3.0) {
        score = midDay ? 0.6 : 2.8;
      } else {
        score = 0.5;
      }
    } else {
      // DX favors highest frequency safely under FOT (lower D-layer loss & fewer losses per hop)
      const ratio = pathMufMhz / b.freq_mhz;
      if (ratio >= 1.15 && ratio <= 1.65) {
        score = 4.5 + b.freq_mhz * 0.05;
      } else if (ratio >= 1.0 && ratio < 1.15) {
        score = 3.5;
      } else if (ratio > 1.65) {
        score = 3.0 - (midDay ? (ratio - 1.65) * 0.65 : (ratio - 1.65) * 0.25);
      } else {
        score = 0.8 - (1 - ratio) * 4;
      }
      // Low bands struggle on sunlit multi-hop paths due to D-layer absorption
      if (midDay && b.freq_mhz <= 5.5) score -= 1.8 + dAbs * 0.6;
      if (b.freq_mhz <= 2.5 && distKm > 2500) score -= 1.2;
      // Reward proximity to FOT
      score -= Math.abs(b.freq_mhz - fotMhz) * 0.06;
    }
    if (swx.kp >= 5 && b.freq_mhz >= 18) score -= 0.7;

    if (score > bestScore) {
      bestScore = score;
      best = b;
    }
  }

  return {
    targetLabel,
    targetGrid,
    distKm,
    distMi,
    spDeg,
    lpDeg,
    hops,
    hopLabel,
    midElDeg,
    pathMufMhz,
    bestBand: best.band,
    bestFreqMhz: best.freq_mhz,
    bestTone: best.tone,
  };
}

export const SpaceWeatherView: React.FC<Props> = ({ location, dashboard }) => {
  const swx = dashboard?.space_weather;
  const [hoveredKpIdx, setHoveredKpIdx] = useState<number | null>(null);
  const [hoveredXrayIdx, setHoveredXrayIdx] = useState<number | null>(null);
  const [selectedPresetId, setSelectedPresetId] = useState<string>("nmf");
  const [gridInput, setGridInput] = useState<string>("");

  const pathResult = useMemo(() => {
    if (!swx) return null;
    const trimmed = gridInput.trim();
    if (trimmed.length > 0) {
      const parsed = maidenheadToLatLon(trimmed);
      if (!parsed) return { error: "Use 4/6-char grid (e.g. FN42, PM95uq)" as const };
      return computeGreatCirclePath(
        location.lat,
        location.lon,
        parsed.lat,
        parsed.lon,
        parsed.grid,
        parsed.grid,
        swx
      );
    }
    const preset = DX_PRESETS.find((p) => p.id === selectedPresetId) || DX_PRESETS[0];
    const pGrid = latLonToMaidenhead(preset.lat, preset.lon);
    return computeGreatCirclePath(
      location.lat,
      location.lon,
      preset.lat,
      preset.lon,
      preset.label,
      pGrid,
      swx
    );
  }, [swx, location.lat, location.lon, selectedPresetId, gridInput]);

  if (!swx) {
    return (
      <div className="panel" style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
        Loading live NOAA SWPC space weather &amp; ionospheric propagation data…
      </div>
    );
  }

  const kpBars = swx.kp_history.slice(-24);
  const xrayPts = swx.xray_series;
  const hoveredKp = hoveredKpIdx != null ? kpBars[hoveredKpIdx] : null;
  const hoveredXray = hoveredXrayIdx != null ? xrayPts[hoveredXrayIdx] : null;

  // Log10 X-Ray plot mapping: 1e-8 (A) .. 1e-3 (X10)
  const xW = 540;
  const xH = 165;
  const padL = 36;
  const padR = 12;
  const plotW = xW - padL - padR;
  const logMin = -8;
  const logMax = -3;
  const xForIdx = (i: number) =>
    padL + (xrayPts.length > 1 ? (i / (xrayPts.length - 1)) * plotW : 0);
  const yForFlux = (f: number) => {
    const lf = Math.max(logMin, Math.min(logMax, Math.log10(Math.max(1e-9, f))));
    return 14 + ((logMax - lf) / (logMax - logMin)) * (xH - 34);
  };
  const xrayPath = xrayPts
    .map((pt, i) => `${i === 0 ? "M" : "L"}${xForIdx(i).toFixed(1)},${yForFlux(pt.flux).toFixed(1)}`)
    .join(" ");
  const xrayArea =
    xrayPts.length > 1
      ? `${xrayPath} L${xForIdx(xrayPts.length - 1).toFixed(1)},${(xH - 20).toFixed(1)} L${xForIdx(0).toFixed(1)},${(xH - 20).toFixed(1)} Z`
      : "";

  const handleXrayMove = (e: React.MouseEvent<SVGSVGElement>) => {
    if (xrayPts.length === 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const svgX = ((e.clientX - rect.left) / rect.width) * xW;
    const frac = Math.max(0, Math.min(1, (svgX - padL) / plotW));
    const idx = Math.round(frac * Math.max(0, xrayPts.length - 1));
    setHoveredXrayIdx(Math.max(0, Math.min(xrayPts.length - 1, idx)));
  };

  const recommendedBand =
    pathResult && !("error" in pathResult) ? pathResult.bestBand : null;

  return (
    <div style={{ display: "grid", gridTemplateRows: "auto 1fr 1.08fr", gap: 7, flex: 1, minHeight: 0 }}>
      {/* Top KPI Strip */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(6, 1fr)", gap: 7 }}>
        {[
          { label: "SOLAR FLUX (10.7cm)", val: `${swx.sfi} sfu`, sub: `Sunspots: ${swx.sunspots}`, col: "var(--accent)" },
          {
            label: "PLANETARY Kp / A",
            val: `Kp ${swx.kp}`,
            sub: `A-Index: ${swx.a_index} · ${swx.scales.G}`,
            col: swx.kp >= 5 ? "var(--err)" : swx.kp >= 4 ? "var(--warn)" : "var(--ok)",
          },
          {
            label: "GOES X-RAY FLUX",
            val: swx.xray_class,
            sub: `${swx.xray_state} · ${swx.scales.R}`,
            col: swx.xray_class.startsWith("M") || swx.xray_class.startsWith("X") ? "var(--err)" : "var(--ok)",
          },
          {
            label: "SOLAR WIND / IMF",
            val: `${swx.solar_wind_kms ?? "—"} km/s`,
            sub: `Bt ${swx.imf_bt_nt ?? "—"} nT · Bz ${swx.imf_bz_nt ?? "—"} nT`,
            col: (swx.imf_bz_nt ?? 0) <= -5 ? "var(--warn)" : "var(--text-value)",
          },
          {
            label: `EST MUF (${location.grid})`,
            val: `${swx.propagation.muf_mhz} MHz`,
            sub: `foF2: ${swx.propagation.fof2_mhz} MHz`,
            col: "var(--ok)",
          },
          {
            label: "QTH SOLAR ELEV",
            val: `${swx.propagation.solar_elevation_deg}°`,
            sub: swx.propagation.is_grayline
              ? "GRAYLINE WINDOW ACTIVE"
              : swx.propagation.is_day
              ? "SUNLIT D-LAYER"
              : "NIGHTTIME F-LAYER",
            col: swx.propagation.is_grayline ? "var(--warn)" : "var(--accent)",
          },
        ].map((kpi) => (
          <div key={kpi.label} className="panel" style={{ padding: "7px 9px" }}>
            <div style={{ fontSize: 9.5, color: "var(--text-dim)", fontWeight: 700 }}>{kpi.label}</div>
            <div style={{ fontSize: 18, fontWeight: 700, color: kpi.col, marginTop: 2 }}>{kpi.val}</div>
            <div style={{ fontSize: 10, color: "var(--text-soft)", marginTop: 2 }}>{kpi.sub}</div>
          </div>
        ))}
      </div>

      {/* Middle Row: 72h Kp Chart + 6h GOES X-Ray Chart */}
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 7, minHeight: 0 }}>
        <div className="panel">
          <div className="panel-head">
            <span>72-HOUR PLANETARY Kp GEOMAGNETIC INDEX (NOAA SWPC)</span>
            {hoveredKp ? (
              <span
                className={`pill ${hoveredKp.kp >= 5 ? "err" : hoveredKp.kp >= 4 ? "warn" : "ok"}`}
                style={{ fontVariantNumeric: "tabular-nums" }}
              >
                {fmtUtc(hoveredKp.time)} · Kp {hoveredKp.kp.toFixed(1)} · A={hoveredKp.a}
              </span>
            ) : (
              <span className="pill ok">LIVE</span>
            )}
          </div>
          <div
            className="panel-body tight"
            style={{ display: "flex", alignItems: "flex-end", gap: 4, paddingTop: 10 }}
            onMouseLeave={() => setHoveredKpIdx(null)}
          >
            {kpBars.map((bar, idx) => {
              const pct = Math.max(6, Math.min(100, (bar.kp / 9) * 100));
              const col =
                bar.kp >= 5 ? "var(--err)" : bar.kp >= 4 ? "var(--warn)" : "var(--ok)";
              const isHov = hoveredKpIdx === idx;
              const dimmed = hoveredKpIdx != null && !isHov;
              return (
                <div
                  key={idx}
                  style={{
                    flex: 1,
                    height: "100%",
                    display: "flex",
                    flexDirection: "column",
                    justifyContent: "flex-end",
                    alignItems: "center",
                    gap: 3,
                    cursor: "crosshair",
                    borderRadius: 2,
                    background: isHov ? "rgba(255,255,255,0.06)" : "transparent",
                    transition: "background 0.08s ease",
                    paddingTop: 2,
                  }}
                  onMouseEnter={() => setHoveredKpIdx(idx)}
                >
                  <span
                    style={{
                      fontSize: 9,
                      color: isHov ? "var(--text-value)" : "var(--text-dim)",
                      fontWeight: isHov ? 800 : 400,
                    }}
                  >
                    {bar.kp.toFixed(1)}
                  </span>
                  <div
                    style={{
                      width: "100%",
                      height: `${pct}%`,
                      background: col,
                      borderRadius: "2px 2px 0 0",
                      opacity: dimmed ? 0.52 : 1,
                      border: isHov ? "1px solid var(--text-value)" : "1px solid transparent",
                      boxShadow: isHov ? `0 0 8px ${col}` : "none",
                      transition: "opacity 0.08s ease",
                    }}
                  />
                  <span style={{ fontSize: 8.5, color: isHov ? "var(--text-value)" : "var(--text-mute)" }}>
                    {idx % 4 === 0 || isHov ? bar.time.slice(11, 16) : ""}
                  </span>
                </div>
              );
            })}
          </div>
        </div>

        <div className="panel">
          <div className="panel-head">
            <span>GOES PRIMARY 6-HOUR X-RAY FLUX (0.1–0.8 nm)</span>
            {hoveredXray ? (
              <span
                className={`pill ${
                  hoveredXray.flux >= 1e-5
                    ? "err"
                    : hoveredXray.flux >= 1e-6
                    ? "warn"
                    : "ok"
                }`}
                style={{ fontVariantNumeric: "tabular-nums" }}
              >
                {fmtUtc(hoveredXray.time)} · {formatXrayClass(hoveredXray.flux)} ({hoveredXray.flux.toExponential(1)})
              </span>
            ) : (
              <span className="pill info">{swx.xray_class}</span>
            )}
          </div>
          <div className="panel-body tight">
            <svg
              viewBox={`0 0 ${xW} ${xH}`}
              style={{ width: "100%", height: "100%", cursor: "crosshair", display: "block" }}
              onMouseMove={handleXrayMove}
              onMouseLeave={() => setHoveredXrayIdx(null)}
            >
              <defs>
                <linearGradient id="xrayAreaGrad" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.28" />
                  <stop offset="100%" stopColor="var(--accent)" stopOpacity="0.02" />
                </linearGradient>
              </defs>
              {[
                { label: "X", val: 1e-4, col: "var(--err)" },
                { label: "M", val: 1e-5, col: "var(--warn)" },
                { label: "C", val: 1e-6, col: "var(--accent)" },
                { label: "B", val: 1e-7, col: "var(--ok)" },
                { label: "A", val: 1e-8, col: "var(--text-mute)" },
              ].map((lvl) => {
                const y = yForFlux(lvl.val);
                return (
                  <g key={lvl.label}>
                    <line
                      x1={padL}
                      x2={xW - padR}
                      y1={y}
                      y2={y}
                      stroke={lvl.col}
                      opacity={0.28}
                      strokeDasharray="3 3"
                    />
                    <text x={28} y={y + 3} textAnchor="end" fontSize="10" fontWeight="700" fill={lvl.col}>
                      {lvl.label}
                    </text>
                  </g>
                );
              })}

              {xrayArea && <path d={xrayArea} fill="url(#xrayAreaGrad)" />}
              {xrayPath && (
                <path d={xrayPath} fill="none" stroke="var(--accent)" strokeWidth="2.2" />
              )}

              {/* Subtle UTC x-axis ticks */}
              {xrayPts.length > 2 &&
                [0, Math.floor((xrayPts.length - 1) / 2), xrayPts.length - 1].map((idx) => (
                  <text
                    key={idx}
                    x={xForIdx(idx)}
                    y={xH - 5}
                    textAnchor={idx === 0 ? "start" : idx === xrayPts.length - 1 ? "end" : "middle"}
                    fontSize="9"
                    fill="var(--text-mute)"
                  >
                    {fmtUtc(xrayPts[idx].time).slice(11, 17)}
                  </text>
                ))}

              {/* Hover crosshair + dot */}
              {hoveredXray && hoveredXrayIdx != null && (
                <g pointerEvents="none">
                  <line
                    x1={xForIdx(hoveredXrayIdx)}
                    x2={xForIdx(hoveredXrayIdx)}
                    y1={10}
                    y2={xH - 20}
                    stroke="var(--warn)"
                    strokeWidth="1"
                    strokeDasharray="3 2"
                    opacity={0.85}
                  />
                  <circle
                    cx={xForIdx(hoveredXrayIdx)}
                    cy={yForFlux(hoveredXray.flux)}
                    r={6}
                    fill="var(--warn)"
                    opacity={0.24}
                  />
                  <circle
                    cx={xForIdx(hoveredXrayIdx)}
                    cy={yForFlux(hoveredXray.flux)}
                    r={3.2}
                    fill="var(--warn)"
                    stroke="var(--bg)"
                    strokeWidth="1.2"
                  />
                </g>
              )}
            </svg>
          </div>
        </div>
      </div>

      {/* Bottom Row: HF Great-Circle Path & Band Advisor + Complete 10-Band Propagation Matrix */}
      <div className="panel">
        <div className="panel-head">
          <span>
            10-BAND HF PROPAGATION MATRIX — CALIBRATED FOR {location.name.toUpperCase()} ({location.grid})
          </span>
          <span style={{ color: "var(--text-soft)" }}>
            NOAA SCALES: {swx.scales.R} ({swx.scales.R_text}) · {swx.scales.S} ({swx.scales.S_text}) ·{" "}
            {swx.scales.G} ({swx.scales.G_text})
          </span>
        </div>
        <div
          className="panel-body tight"
          style={{ display: "flex", flexDirection: "column", gap: 6, minHeight: 0 }}
        >
          {/* Interactive HF Great-Circle Path & Band Advisor */}
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              padding: "5px 7px",
              background: "var(--bar)",
              border: "1px solid var(--border)",
              borderRadius: "var(--radius-btn)",
              flexWrap: "wrap",
              flexShrink: 0,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 4,
                  fontSize: 9.5,
                  fontWeight: 700,
                  color: "var(--text-head)",
                  marginRight: 3,
                }}
              >
                <Compass size={11} />
                PATH ADVISOR
              </span>
              {DX_PRESETS.map((p) => {
                const active = gridInput.trim() === "" && selectedPresetId === p.id;
                return (
                  <button
                    key={p.id}
                    className={`bracket-btn ${active ? "active" : ""}`}
                    style={{ fontSize: 9.5, padding: "1px 5px" }}
                    onClick={() => {
                      setSelectedPresetId(p.id);
                      setGridInput("");
                    }}
                  >
                    {p.label}
                  </button>
                );
              })}
              <input
                className="input-field"
                style={{
                  width: 118,
                  padding: "2px 6px",
                  fontSize: 10,
                  height: 20,
                  marginLeft: 2,
                }}
                placeholder="Grid e.g. PM95uq"
                value={gridInput}
                maxLength={6}
                onChange={(e) => setGridInput(e.target.value)}
                title="Enter any 4- or 6-character Maidenhead locator"
              />
            </div>

            {pathResult && "error" in pathResult ? (
              <span style={{ fontSize: 10, color: "var(--warn)" }}>{pathResult.error}</span>
            ) : (
              pathResult && (
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", fontSize: 10 }}>
                  <span style={{ color: "var(--text-dim)" }}>
                    {location.grid}→<strong style={{ color: "var(--text-value)" }}>{pathResult.targetGrid}</strong>
                  </span>
                  <span className="pill">
                    {Math.round(pathResult.distKm).toLocaleString()} km ({Math.round(pathResult.distMi).toLocaleString()} mi)
                  </span>
                  <span className="pill info">
                    SP {Math.round(pathResult.spDeg).toString().padStart(3, "0")}° · LP{" "}
                    {Math.round(pathResult.lpDeg).toString().padStart(3, "0")}°
                  </span>
                  <span className="pill">
                    {pathResult.hopLabel} · MUF {pathResult.pathMufMhz} MHz
                  </span>
                  <span
                    className="pill ok"
                    title={`Midpoint solar elevation: ${pathResult.midElDeg.toFixed(0)}°`}
                  >
                    BEST: {pathResult.bestBand} ({pathResult.bestFreqMhz} MHz)
                  </span>
                </div>
              )
            )}
          </div>

          {/* 10-Band Grid */}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(10, 1fr)", gap: 6, flex: 1, minHeight: 0 }}>
            {swx.propagation.bands.map((b) => {
              const isRec = recommendedBand === b.band;
              const borderCol =
                b.tone === "ok"
                  ? "var(--ok)"
                  : b.tone === "warn"
                  ? "var(--warn)"
                  : "var(--err)";
              return (
                <div
                  key={b.band}
                  style={{
                    position: "relative",
                    background: isRec ? "var(--sel-bg)" : "var(--panel-alt)",
                    border: `${isRec ? "2px" : "1px"} solid ${isRec ? "var(--accent)" : borderCol}`,
                    borderRadius: "var(--radius-btn)",
                    padding: "7px 6px",
                    display: "flex",
                    flexDirection: "column",
                    justifyContent: "space-between",
                    textAlign: "center",
                    boxShadow: isRec ? "0 0 12px rgba(255,255,255,0.08) inset" : "none",
                  }}
                >
                  {isRec && (
                    <span
                      style={{
                        position: "absolute",
                        top: 2,
                        right: 3,
                        fontSize: 7.5,
                        fontWeight: 800,
                        color: "var(--accent)",
                        letterSpacing: "0.04em",
                      }}
                    >
                      BEST
                    </span>
                  )}
                  <div>
                    <div style={{ fontWeight: 700, fontSize: 13, color: "var(--text-value)" }}>
                      {b.band}
                    </div>
                    <div style={{ fontSize: 9.5, color: "var(--text-mute)" }}>{b.freq_mhz} MHz</div>
                  </div>
                  <div
                    style={{
                      fontSize: 12,
                      fontWeight: 800,
                      color: borderCol,
                    }}
                  >
                    {b.now}
                  </div>
                  <div style={{ fontSize: 9.5, color: "var(--text-dim)" }}>
                    DAY: {b.day}
                    <br />
                    NGT: {b.night}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
};
