import React from "react";
import type { DashboardPayload, SavedLocation } from "../types";

interface Props {
  location: SavedLocation;
  dashboard: DashboardPayload | null;
}

export const SpaceWeatherView: React.FC<Props> = ({ location, dashboard }) => {
  const swx = dashboard?.space_weather;

  if (!swx) {
    return (
      <div className="panel" style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
        Loading live NOAA SWPC space weather &amp; ionospheric propagation data…
      </div>
    );
  }

  const kpBars = swx.kp_history.slice(-24);
  const xrayPts = swx.xray_series;

  // Log10 X-Ray plot mapping: 1e-8 (A) .. 1e-3 (X10)
  const xW = 540;
  const xH = 165;
  const logMin = -8;
  const logMax = -3;
  const yForFlux = (f: number) => {
    const lf = Math.max(logMin, Math.min(logMax, Math.log10(Math.max(1e-9, f))));
    return 14 + ((logMax - lf) / (logMax - logMin)) * (xH - 32);
  };
  const xrayPath = xrayPts
    .map((pt, i) => {
      const x = 36 + (xrayPts.length > 1 ? (i / (xrayPts.length - 1)) * (xW - 48) : 0);
      return `${i === 0 ? "M" : "L"}${x.toFixed(1)},${yForFlux(pt.flux).toFixed(1)}`;
    })
    .join(" ");

  return (
    <div style={{ display: "grid", gridTemplateRows: "auto 1fr 1fr", gap: 7, flex: 1, minHeight: 0 }}>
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
            <span className="pill ok">LIVE</span>
          </div>
          <div className="panel-body tight" style={{ display: "flex", alignItems: "flex-end", gap: 4, paddingTop: 12 }}>
            {kpBars.map((bar, idx) => {
              const pct = Math.max(6, Math.min(100, (bar.kp / 9) * 100));
              const col =
                bar.kp >= 5 ? "var(--err)" : bar.kp >= 4 ? "var(--warn)" : "var(--ok)";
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
                  }}
                  title={`${bar.time} UTC — Kp ${bar.kp} (A=${bar.a})`}
                >
                  <span style={{ fontSize: 9, color: "var(--text-dim)" }}>{bar.kp.toFixed(1)}</span>
                  <div
                    style={{
                      width: "100%",
                      height: `${pct}%`,
                      background: col,
                      borderRadius: "2px 2px 0 0",
                      opacity: 0.88,
                    }}
                  />
                  <span style={{ fontSize: 8.5, color: "var(--text-mute)" }}>
                    {idx % 4 === 0 ? bar.time.slice(11, 16) : ""}
                  </span>
                </div>
              );
            })}
          </div>
        </div>

        <div className="panel">
          <div className="panel-head">
            <span>GOES PRIMARY 6-HOUR X-RAY FLUX (0.1–0.8 nm)</span>
            <span className="pill info">{swx.xray_class}</span>
          </div>
          <div className="panel-body tight">
            <svg viewBox={`0 0 ${xW} ${xH}`} style={{ width: "100%", height: "100%" }}>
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
                      x1={36}
                      x2={xW - 10}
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
              {xrayPath && (
                <path d={xrayPath} fill="none" stroke="var(--accent-soft)" strokeWidth="2.2" />
              )}
            </svg>
          </div>
        </div>
      </div>

      {/* Bottom Row: Complete 10-Band HF Propagation Matrix */}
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
        <div className="panel-body tight">
          <div style={{ display: "grid", gridTemplateColumns: "repeat(10, 1fr)", gap: 6, height: "100%" }}>
            {swx.propagation.bands.map((b) => (
              <div
                key={b.band}
                style={{
                  background: "var(--panel-alt)",
                  border: `1px solid ${
                    b.tone === "ok"
                      ? "var(--ok)"
                      : b.tone === "warn"
                      ? "var(--warn)"
                      : "var(--err)"
                  }`,
                  borderRadius: "var(--radius-btn)",
                  padding: "7px 6px",
                  display: "flex",
                  flexDirection: "column",
                  justifyContent: "space-between",
                  textAlign: "center",
                }}
              >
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
                    color:
                      b.tone === "ok"
                        ? "var(--ok)"
                        : b.tone === "warn"
                        ? "var(--warn)"
                        : "var(--err)",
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
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};
