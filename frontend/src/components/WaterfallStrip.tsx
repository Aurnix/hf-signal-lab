import React, { useEffect, useMemo, useRef, useState } from "react";
import { Pause, Play } from "lucide-react";
import type { HFStation, ThemePack } from "../types";

interface Props {
  station: HFStation;
  theme: ThemePack;
  bwHz: number;
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace("#", "").trim();
  const full =
    clean.length === 3
      ? clean
          .split("")
          .map((c) => c + c)
          .join("")
      : clean.padEnd(6, "0").slice(0, 6);
  const n = parseInt(full, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function buildWaterfallLut(stops: string[]): Uint8ClampedArray {
  const lut = new Uint8ClampedArray(256 * 3);
  const rgbs = (
    stops.length >= 2 ? stops : ["#060912", "#1a87b8", "#f59e0b", "#ffffff"]
  ).map(hexToRgb);
  for (let i = 0; i < 256; i++) {
    const t = (i / 255) * (rgbs.length - 1);
    const lo = Math.floor(t);
    const hi = Math.min(rgbs.length - 1, lo + 1);
    const f = t - lo;
    lut[i * 3] = Math.round(rgbs[lo][0] + (rgbs[hi][0] - rgbs[lo][0]) * f);
    lut[i * 3 + 1] = Math.round(rgbs[lo][1] + (rgbs[hi][1] - rgbs[lo][1]) * f);
    lut[i * 3 + 2] = Math.round(rgbs[lo][2] + (rgbs[hi][2] - rgbs[lo][2]) * f);
  }
  return lut;
}

function synthRow(
  bins: number,
  tick: number,
  profile: HFStation["signal_profile"],
  smooth: Float32Array
): Float32Array {
  const row = new Float32Array(bins);
  const t = tick * 0.08;
  const qrnBurst = Math.sin(t * 1.7) > 0.95 ? 0.14 : 0;

  for (let i = 0; i < bins; i++) {
    const fHz = (i / bins) * 3200;
    let v =
      0.16 +
      Math.random() * 0.07 +
      0.03 * Math.sin(t * 0.4 + i * 0.06) +
      qrnBurst * Math.random();

    if (profile === "wefax") {
      // WEFAX 1900 Hz center ±400 Hz analog gray-level FSK modulation
      const tone = 1900 + 380 * Math.sin(t * 2.2 + Math.sin(t * 0.45) * 3.4);
      const d = Math.abs(fHz - tone);
      if (d < 110) v += 0.76 * Math.exp(-(d * d) / 1600);
      v += 0.24 * Math.exp(-Math.pow((fHz - 1500) / 65, 2));
      v += 0.24 * Math.exp(-Math.pow((fHz - 2300) / 65, 2));
    } else if (profile === "rtty") {
      const markOn = Math.sin(t * 5.6 + Math.cos(t * 2.3) * 4) > 0;
      const mAmp = markOn ? 0.82 : 0.28;
      const sAmp = markOn ? 0.28 : 0.82;
      v += mAmp * Math.exp(-Math.pow((fHz - 1275) / 42, 2));
      v += sAmp * Math.exp(-Math.pow((fHz - 1725) / 42, 2));
    } else if (profile === "fireball") {
      if (fHz > 340 && fHz < 2680) {
        v += 0.56 + 0.13 * Math.sin(fHz * 0.014 + t) + Math.random() * 0.11;
      }
      for (const pHz of [600, 1200, 1800, 2400]) {
        v += 0.24 * Math.exp(-Math.pow((fHz - pHz) / 26, 2));
      }
    } else {
      v += 0.84 * Math.exp(-Math.pow((fHz - 1500) / 34, 2));
      const tickPulse = tick % 30 < 3 ? 0.58 : 0.08;
      v += tickPulse * Math.exp(-Math.pow((fHz - 1000) / 26, 2));
      v += tickPulse * Math.exp(-Math.pow((fHz - 2000) / 26, 2));
    }

    // Weak adjacent channel carrier
    v += 0.3 * Math.exp(-Math.pow((fHz - 2940) / 36, 2));
    v = Math.max(0, Math.min(1, v));
    smooth[i] = smooth[i] * 0.55 + v * 0.45;
    row[i] = smooth[i];
  }
  return row;
}

export const WaterfallStrip: React.FC<Props> = ({ station, theme, bwHz }) => {
  const specRef = useRef<HTMLCanvasElement | null>(null);
  const wfRef = useRef<HTMLCanvasElement | null>(null);
  const [paused, setPaused] = useState(false);
  const [hoverHz, setHoverHz] = useState<number | null>(null);

  const lut = useMemo(() => buildWaterfallLut(theme.waterfall), [theme.waterfall]);

  useEffect(() => {
    const spec = specRef.current;
    const wf = wfRef.current;
    if (!spec || !wf) return;

    const sCtx = spec.getContext("2d");
    const wCtx = wf.getContext("2d");
    if (!sCtx || !wCtx) return;

    const bins = 480;
    const wfRows = 54;
    wf.width = bins;
    wf.height = wfRows;

    const smooth = new Float32Array(bins).fill(0.16);
    const imgData = wCtx.createImageData(bins, wfRows);
    const pix = imgData.data;
    const rowBytes = bins * 4;
    let tick = 0;

    const stampRow = (row: Float32Array) => {
      // Scroll pixel buffer down by 1 row in-place (immune to drawImage(self) quirks)
      pix.copyWithin(rowBytes, 0, pix.length - rowBytes);
      for (let x = 0; x < bins; x++) {
        const idx = Math.min(255, Math.max(0, Math.floor(row[x] * 255))) * 3;
        const off = x * 4;
        pix[off] = lut[idx];
        pix[off + 1] = lut[idx + 1];
        pix[off + 2] = lut[idx + 2];
        pix[off + 3] = 255;
      }
    };

    // Pre-seed full waterfall history immediately so Frame 1 is rich and alive!
    let lastRow: Float32Array = smooth;
    for (let r = 0; r < wfRows; r++) {
      tick += 1;
      lastRow = synthRow(bins, tick, station.signal_profile, smooth);
      stampRow(lastRow);
    }

    const paint = (row: Float32Array) => {
      const sW = Math.max(300, spec.clientWidth || 1200);
      const sH = 38;
      if (spec.width !== sW || spec.height !== sH) {
        spec.width = sW;
        spec.height = sH;
      }

      sCtx.fillStyle = theme.css["--bg"] || "#0b0e14";
      sCtx.fillRect(0, 0, sW, sH);

      // Passband filter shading (300 .. 300+bwHz)
      const pbStart = (300 / 3200) * sW;
      const pbEnd = (Math.min(3200, 300 + bwHz) / 3200) * sW;
      sCtx.fillStyle = "rgba(88, 166, 255, 0.10)";
      sCtx.fillRect(pbStart, 0, pbEnd - pbStart, sH);
      sCtx.strokeStyle = theme.css["--vfo-line"] || "#f59e0b";
      sCtx.globalAlpha = 0.45;
      sCtx.beginPath();
      sCtx.moveTo(pbStart, 0);
      sCtx.lineTo(pbStart, sH);
      sCtx.moveTo(pbEnd, 0);
      sCtx.lineTo(pbEnd, sH);
      sCtx.stroke();
      sCtx.globalAlpha = 1;

      // Graticule + frequency labels
      sCtx.strokeStyle = "rgba(255,255,255,0.08)";
      sCtx.fillStyle = theme.css["--text-mute"] || "#6b7888";
      sCtx.font = '600 9px "JetBrains Mono", monospace';
      for (const hz of [500, 1000, 1500, 2000, 2500, 3000]) {
        const gx = (hz / 3200) * sW;
        sCtx.beginPath();
        sCtx.moveTo(gx, 0);
        sCtx.lineTo(gx, sH);
        sCtx.stroke();
        sCtx.fillText(`${(hz / 1000).toFixed(1)}k`, gx + 3, 10);
      }

      // Spectrum phosphor curve + gradient fill
      const accent = theme.css["--accent-soft"] || theme.css["--accent"] || "#38bdf8";
      sCtx.beginPath();
      for (let i = 0; i < bins; i++) {
        const x = (i / (bins - 1)) * sW;
        const y = sH - row[i] * (sH - 6) - 2;
        if (i === 0) sCtx.moveTo(x, y);
        else sCtx.lineTo(x, y);
      }
      sCtx.strokeStyle = accent;
      sCtx.lineWidth = 1.5;
      sCtx.stroke();
      sCtx.lineTo(sW, sH);
      sCtx.lineTo(0, sH);
      sCtx.closePath();
      sCtx.fillStyle = "rgba(56, 189, 248, 0.16)";
      sCtx.fill();

      // Blit updated waterfall buffer
      wCtx.putImageData(imgData, 0, 0);
    };

    // Paint initial pre-seeded frame synchronously
    paint(lastRow);

    const step = () => {
      if (paused) return;
      tick += 1;
      const row = synthRow(bins, tick, station.signal_profile, smooth);
      stampRow(row);
      paint(row);
    };

    // 25 fps interval works cleanly in both active WebView2 and backgrounded tabs
    const timer = window.setInterval(step, 40);
    return () => window.clearInterval(timer);
  }, [paused, station.signal_profile, theme, lut, bwHz]);

  const handleMove = (e: React.MouseEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    setHoverHz(Math.round(frac * 3200));
  };

  return (
    <div className="waterfall-dock">
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "2px 10px",
          borderBottom: "1px solid var(--border)",
          fontSize: 10,
          color: "var(--text-dim)",
          height: 21,
          flexShrink: 0,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <strong style={{ color: "var(--text-head)" }}>
            WATERFALL SPECTRUM — {station.name.toUpperCase()} ({station.service})
          </strong>
          <span>PASSBAND: 300–{300 + bwHz} Hz ({station.mode})</span>
          {hoverHz != null && (
            <span style={{ color: "var(--accent)", fontWeight: 700 }}>
              CURSOR: {hoverHz} Hz ({((station.freq_hz + hoverHz) / 1e6).toFixed(6)} MHz)
            </span>
          )}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <span style={{ color: "var(--warn)" }}>
            SIMULATED RF AUDIO · RIGCTLD / SOUNDCARD PHASE 2
          </span>
          <button
            className="bracket-btn"
            style={{
              padding: "0px 6px",
              fontSize: 10,
              display: "inline-flex",
              alignItems: "center",
              gap: 3,
            }}
            onClick={() => setPaused((p) => !p)}
          >
            {paused ? <Play size={9} /> : <Pause size={9} />}
            {paused ? "RESUME" : "HOLD"}
          </button>
        </div>
      </div>

      <div
        style={{
          flex: 1,
          display: "flex",
          flexDirection: "column",
          position: "relative",
          minHeight: 0,
        }}
        onMouseMove={handleMove}
        onMouseLeave={() => setHoverHz(null)}
      >
        <canvas
          ref={specRef}
          style={{ width: "100%", height: "38px", display: "block", flexShrink: 0 }}
        />
        <canvas
          ref={wfRef}
          style={{
            width: "100%",
            height: "52px",
            display: "block",
            imageRendering: "auto",
          }}
        />
      </div>
    </div>
  );
};
