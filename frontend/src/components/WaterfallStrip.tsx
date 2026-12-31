import React, { useEffect, useMemo, useRef, useState } from "react";
import { Crosshair, Pause, Play, X } from "lucide-react";
import type { HFStation, ThemePack } from "../types";

interface Props {
  station: HFStation;
  theme: ThemePack;
  bwHz: number;
}

const MAX_HZ = 3200;
const DB_MIN = -120;
const DB_MAX = -60;
const GAIN_STEPS = [-6, 0, 6] as const;
type GainDb = (typeof GAIN_STEPS)[number];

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
  if (!Number.isFinite(n)) return [56, 189, 248];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function hexToRgba(hex: string, alpha: number): string {
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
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
    const fHz = (i / bins) * MAX_HZ;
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
  const [speed, setSpeed] = useState<1 | 2>(1);
  const [gainDb, setGainDb] = useState<GainDb>(0);
  const [hoverHz, setHoverHz] = useState<number | null>(null);
  const [hoverDbm, setHoverDbm] = useState<number | null>(null);
  const [notchHz, setNotchHz] = useState<number | null>(null);

  const lut = useMemo(() => buildWaterfallLut(theme.waterfall), [theme.waterfall]);

  // Persistent refs so toggling Speed/Gain/Pause/Theme/BW never wipes history
  const pausedRef = useRef(paused);
  const speedRef = useRef(speed);
  const gainRef = useRef(gainDb);
  const bwRef = useRef(bwHz);
  const themeRef = useRef(theme);
  const lutRef = useRef(lut);
  const profileRef = useRef(station.signal_profile);

  const bins = 480;
  const wfRows = 54;
  const smoothRef = useRef<Float32Array>(new Float32Array(bins).fill(0.16));
  const peakRef = useRef<Float32Array>(new Float32Array(bins).fill(0.16));
  const histRef = useRef<Float32Array>(new Float32Array(bins * wfRows));
  const lastRowRef = useRef<Float32Array>(new Float32Array(bins).fill(0.16));
  const tickRef = useRef(0);
  const imgDataRef = useRef<ImageData | null>(null);
  const paintFnRef = useRef<(() => void) | null>(null);
  const paintCacheRef = useRef<{
    ctx: CanvasRenderingContext2D;
    key: string;
    traceColor: string;
    bgColor: string;
    muteColor: string;
    softColor: string;
    vfoLine: string;
    passbandFill: string;
    peakStroke: string;
    labelBg: string;
    fillGrad: CanvasGradient;
    dbLabelWidths: number[];
  } | null>(null);

  pausedRef.current = paused;
  speedRef.current = speed;
  gainRef.current = gainDb;
  bwRef.current = bwHz;
  themeRef.current = theme;
  lutRef.current = lut;
  profileRef.current = station.signal_profile;

  // Clear tracking notch when switching stations
  useEffect(() => {
    setNotchHz(null);
  }, [station.id]);

  // Main waterfall/spectrum render engine (re-seeds only when signal profile changes)
  useEffect(() => {
    const spec = specRef.current;
    const wf = wfRef.current;
    if (!spec || !wf) return;

    const sCtx = spec.getContext("2d");
    const wCtx = wf.getContext("2d");
    if (!sCtx || !wCtx) return;

    paintCacheRef.current = null;
    wf.width = bins;
    wf.height = wfRows;

    const smooth = smoothRef.current;
    const peak = peakRef.current;
    const hist = histRef.current;
    smooth.fill(0.16);
    peak.fill(0.16);
    hist.fill(0.16);
    tickRef.current = 0;

    if (!imgDataRef.current || imgDataRef.current.width !== bins || imgDataRef.current.height !== wfRows) {
      imgDataRef.current = wCtx.createImageData(bins, wfRows);
    }

    const pushRow = (row: Float32Array) => {
      hist.copyWithin(bins, 0, hist.length - bins);
      hist.set(row, 0);
      lastRowRef.current = row;
      for (let i = 0; i < bins; i++) {
        peak[i] = Math.max(row[i], peak[i] - 0.0045);
      }
    };

    // Pre-seed full waterfall history immediately so Frame 1 is rich and alive
    for (let r = 0; r < wfRows; r++) {
      tickRef.current += 1;
      const row = synthRow(bins, tickRef.current, profileRef.current, smooth);
      pushRow(row);
    }

    const dbRefs = [
      { label: "-60", y: 5, textY: 9 },
      { label: "-90", y: 19, textY: 22 },
      { label: "-120 dBm", y: 34, textY: 35 },
    ];

    const paint = () => {
      const sW = Math.max(300, spec.clientWidth || 1200);
      const sH = 38;
      if (spec.width !== sW || spec.height !== sH) {
        spec.width = sW;
        spec.height = sH;
      }

      const activeTheme = themeRef.current;
      const activeLut = lutRef.current;
      const gainShift = gainRef.current / 50; // ±0.12 for ±6 dB on 50-60 dB display span
      const activeBw = bwRef.current;

      // Harmonize spectrum trace with active OpenX6X00 theme (avoid purple --accent-soft on warm themes)
      const traceColor =
        activeTheme.css["--accent"] || activeTheme.css["--warn"] || "#38bdf8";
      const bgColor = activeTheme.css["--bg"] || "#0b0e14";
      const muteColor = activeTheme.css["--text-mute"] || "#6b7888";
      const softColor = activeTheme.css["--text-soft"] || "#9aa8b8";
      const vfoLine = activeTheme.css["--vfo-line"] || "#f59e0b";

      const cacheKey = `${activeTheme.id}|${traceColor}|${bgColor}|${muteColor}|${softColor}|${vfoLine}|${sW}|${sH}`;
      let cache = paintCacheRef.current;
      if (!cache || cache.ctx !== sCtx || cache.key !== cacheKey) {
        const fillGrad = sCtx.createLinearGradient(0, 0, 0, sH);
        fillGrad.addColorStop(0, hexToRgba(traceColor, 0.28));
        fillGrad.addColorStop(1, hexToRgba(traceColor, 0.03));
        sCtx.font = '600 8px "JetBrains Mono", monospace';
        const dbLabelWidths = dbRefs.map((ref) => sCtx.measureText(ref.label).width);
        cache = {
          ctx: sCtx,
          key: cacheKey,
          traceColor,
          bgColor,
          muteColor,
          softColor,
          vfoLine,
          passbandFill: hexToRgba(traceColor, 0.09),
          peakStroke: hexToRgba(traceColor, 0.32),
          labelBg: hexToRgba(bgColor, 0.72),
          fillGrad,
          dbLabelWidths,
        };
        paintCacheRef.current = cache;
      }

      sCtx.fillStyle = cache.bgColor;
      sCtx.fillRect(0, 0, sW, sH);

      // Passband filter shading (300 .. 300+bwHz), synced to active theme
      const pbStart = (300 / MAX_HZ) * sW;
      const pbEnd = Math.max(
        pbStart,
        (Math.min(MAX_HZ, Math.max(300, 300 + activeBw)) / MAX_HZ) * sW
      );
      sCtx.fillStyle = cache.passbandFill;
      sCtx.fillRect(pbStart, 0, pbEnd - pbStart, sH);
      sCtx.strokeStyle = cache.vfoLine;
      sCtx.globalAlpha = 0.45;
      sCtx.beginPath();
      sCtx.moveTo(pbStart, 0);
      sCtx.lineTo(pbStart, sH);
      sCtx.moveTo(pbEnd, 0);
      sCtx.lineTo(pbEnd, sH);
      sCtx.stroke();
      sCtx.globalAlpha = 1;

      // Horizontal dB reference lines (-60 / -90 / -120 dBm)
      sCtx.save();
      sCtx.setLineDash([2, 4]);
      sCtx.strokeStyle = "rgba(255,255,255,0.08)";
      for (const ref of dbRefs) {
        sCtx.beginPath();
        sCtx.moveTo(0, ref.y);
        sCtx.lineTo(sW, ref.y);
        sCtx.stroke();
      }
      sCtx.restore();

      // Vertical graticule + frequency labels
      sCtx.strokeStyle = "rgba(255,255,255,0.07)";
      sCtx.fillStyle = cache.muteColor;
      sCtx.font = '600 9px "JetBrains Mono", monospace';
      for (const hz of [500, 1000, 1500, 2000, 2500, 3000]) {
        const gx = (hz / MAX_HZ) * sW;
        sCtx.beginPath();
        sCtx.moveTo(gx, 0);
        sCtx.lineTo(gx, sH);
        sCtx.stroke();
        sCtx.fillText(`${(hz / 1000).toFixed(1)}k`, gx + 3, 10);
      }

      const row = lastRowRef.current;

      // Subtle peak-hold trace
      sCtx.beginPath();
      for (let i = 0; i < bins; i++) {
        const pv = Math.max(0, Math.min(1, peak[i] + gainShift));
        const x = (i / (bins - 1)) * sW;
        const y = sH - pv * (sH - 6) - 2;
        if (i === 0) sCtx.moveTo(x, y);
        else sCtx.lineTo(x, y);
      }
      sCtx.strokeStyle = cache.peakStroke;
      sCtx.lineWidth = 1;
      sCtx.stroke();

      // Live spectrum curve + theme-synced translucent vertical gradient fill
      sCtx.beginPath();
      for (let i = 0; i < bins; i++) {
        const v = Math.max(0, Math.min(1, row[i] + gainShift));
        const x = (i / (bins - 1)) * sW;
        const y = sH - v * (sH - 6) - 2;
        if (i === 0) sCtx.moveTo(x, y);
        else sCtx.lineTo(x, y);
      }
      sCtx.strokeStyle = cache.traceColor;
      sCtx.lineWidth = 1.6;
      sCtx.stroke();

      sCtx.lineTo(sW, sH);
      sCtx.lineTo(0, sH);
      sCtx.closePath();
      sCtx.fillStyle = cache.fillGrad;
      sCtx.fill();

      // Subtle dB scale labels on left edge (drawn above trace with dark halo for legibility)
      sCtx.font = '600 8px "JetBrains Mono", monospace';
      for (let idx = 0; idx < dbRefs.length; idx++) {
        const ref = dbRefs[idx];
        const tw = cache.dbLabelWidths[idx];
        sCtx.fillStyle = cache.labelBg;
        sCtx.fillRect(2, ref.textY - 7, tw + 4, 9);
        sCtx.fillStyle = cache.softColor;
        sCtx.globalAlpha = 0.85;
        sCtx.fillText(ref.label, 4, ref.textY);
      }
      sCtx.globalAlpha = 1;

      // Render waterfall buffer with current LUT + Gain offset
      const imgData = imgDataRef.current!;
      const pix = imgData.data;
      const total = bins * wfRows;
      for (let p = 0; p < total; p++) {
        const v = Math.max(0, Math.min(1, hist[p] + gainShift));
        const idx = Math.min(255, Math.max(0, Math.floor(v * 255))) * 3;
        const off = p * 4;
        pix[off] = activeLut[idx];
        pix[off + 1] = activeLut[idx + 1];
        pix[off + 2] = activeLut[idx + 2];
        pix[off + 3] = 255;
      }
      wCtx.putImageData(imgData, 0, 0);
    };

    paintFnRef.current = paint;
    paint();

    const step = () => {
      if (pausedRef.current || document.hidden) return;
      const steps = speedRef.current;
      for (let s = 0; s < steps; s++) {
        tickRef.current += 1;
        const row = synthRow(bins, tickRef.current, profileRef.current, smooth);
        pushRow(row);
      }
      paint();
    };

    let timer: number | null = null;
    const startTimer = () => {
      if (timer !== null || document.hidden) return;
      timer = window.setInterval(step, 40);
    };
    const stopTimer = () => {
      if (timer === null) return;
      window.clearInterval(timer);
      timer = null;
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        stopTimer();
      } else {
        startTimer();
        paint();
      }
    };

    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            if (!document.hidden) paint();
          })
        : null;
    ro?.observe(spec);

    document.addEventListener("visibilitychange", onVisibilityChange);
    startTimer();

    return () => {
      stopTimer();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      ro?.disconnect();
      paintFnRef.current = null;
      paintCacheRef.current = null;
    };
  }, [station.signal_profile]);

  // Repaint immediately when theme, bw, or gain change (even while paused)
  useEffect(() => {
    paintFnRef.current?.();
  }, [theme, lut, bwHz, gainDb]);

  const hzFromEvent = (e: React.MouseEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    if (r.width <= 0) return 0;
    const frac = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    return Math.max(0, Math.min(MAX_HZ, Math.round(frac * MAX_HZ)));
  };

  const handleMove = (e: React.MouseEvent<HTMLDivElement>) => {
    const hz = hzFromEvent(e);
    setHoverHz(hz);
    const binIdx = Math.min(bins - 1, Math.max(0, Math.round((hz / MAX_HZ) * (bins - 1))));
    const norm = Math.max(0, Math.min(1, lastRowRef.current[binIdx] + gainDb / 50));
    setHoverDbm(Math.round(DB_MIN + norm * (DB_MAX - DB_MIN)));
  };

  const handleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const hz = hzFromEvent(e);
    // Clicking again near the active notch clears it; clicking elsewhere locks/moves it
    if (notchHz !== null && Math.abs(notchHz - hz) <= 75) {
      setNotchHz(null);
    } else {
      setNotchHz(hz);
    }
  };

  const handleContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setNotchHz(null);
  };

  const hoverPct =
    hoverHz != null ? Math.max(0, Math.min(100, (hoverHz / MAX_HZ) * 100)) : null;
  const notchPct =
    notchHz != null ? Math.max(0, Math.min(100, (notchHz / MAX_HZ) * 100)) : null;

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
          gap: 8,
          overflow: "hidden",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            minWidth: 0,
            overflow: "hidden",
            whiteSpace: "nowrap",
          }}
        >
          <strong style={{ color: "var(--text-head)" }}>
            WF — {station.name.toUpperCase()} ({station.service})
          </strong>
          <span>
            PB: 300–{300 + bwHz} Hz ({station.mode})
          </span>
          {notchHz != null && (
            <button
              className="bracket-btn"
              onClick={() => setNotchHz(null)}
              title="Click to clear tracking notch (or right-click waterfall)"
              style={{
                padding: "0px 5px",
                fontSize: 9.5,
                lineHeight: "15px",
                display: "inline-flex",
                alignItems: "center",
                gap: 3,
                flexShrink: 0,
                color: "#fbbf24",
                borderColor: "rgba(245, 158, 11, 0.7)",
                background: "rgba(245, 158, 11, 0.14)",
                fontWeight: 700,
              }}
            >
              <Crosshair size={9} />
              NOTCH: {notchHz} Hz · {((station.freq_hz + notchHz) / 1e6).toFixed(6)} MHz
              <X size={9} />
            </button>
          )}
          {hoverHz != null && (
            <span style={{ color: "var(--accent)", fontWeight: 700 }}>
              {hoverHz} Hz
              {hoverDbm != null ? ` (${hoverDbm} dBm)` : ""} ·{" "}
              {((station.freq_hz + hoverHz) / 1e6).toFixed(6)} MHz
            </span>
          )}
        </div>

        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            flexShrink: 0,
            whiteSpace: "nowrap",
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 2 }}>
            <span style={{ color: "var(--text-mute)", fontSize: 9, marginRight: 2 }}>SPD</span>
            {([1, 2] as const).map((s) => (
              <button
                key={s}
                className={`bracket-btn ${speed === s ? "active" : ""}`}
                style={{ padding: "0px 4px", fontSize: 9.5, lineHeight: "15px" }}
                onClick={() => setSpeed(s)}
                title={`Waterfall scroll speed ${s}x`}
              >
                {s}x
              </button>
            ))}
          </span>

          <span style={{ display: "inline-flex", alignItems: "center", gap: 2 }}>
            <span style={{ color: "var(--text-mute)", fontSize: 9, marginRight: 2 }}>GAIN</span>
            {GAIN_STEPS.map((g) => (
              <button
                key={g}
                className={`bracket-btn ${gainDb === g ? "active" : ""}`}
                style={{ padding: "0px 4px", fontSize: 9.5, lineHeight: "15px" }}
                onClick={() => setGainDb(g)}
                title={`Display gain ${g > 0 ? `+${g}` : g} dB`}
              >
                {g > 0 ? `+${g}` : g}
              </button>
            ))}
            <span style={{ color: "var(--text-mute)", fontSize: 9, marginLeft: 1 }}>dB</span>
          </span>

          <span style={{ color: "var(--warn)", fontSize: 9.5 }} title="Phase 2: rigctld / soundcard RF">
            SIM RF
          </span>

          <button
            className="bracket-btn"
            style={{
              padding: "0px 6px",
              fontSize: 9.5,
              lineHeight: "15px",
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
          overflow: "hidden",
          cursor: "crosshair",
          userSelect: "none",
        }}
        title="Click to lock tracking notch · Click again or right-click to clear"
        onMouseMove={handleMove}
        onMouseLeave={() => {
          setHoverHz(null);
          setHoverDbm(null);
        }}
        onClick={handleClick}
        onContextMenu={handleContextMenu}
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

        {/* Subtle hover hairline cursor */}
        {hoverPct != null && (
          <div
            style={{
              position: "absolute",
              top: 0,
              bottom: 0,
              left: `${hoverPct}%`,
              width: 1,
              background: "rgba(255,255,255,0.22)",
              pointerEvents: "none",
              transform: "translateX(-0.5px)",
            }}
          />
        )}

        {/* Glowing amber click-to-lock tracking notch */}
        {notchPct != null && (
          <div
            style={{
              position: "absolute",
              top: 0,
              bottom: 0,
              left: `clamp(1px, ${notchPct}%, calc(100% - 1px))`,
              width: 2,
              background: "#fbbf24",
              boxShadow: "0 0 7px #f59e0b, 0 0 14px rgba(245, 158, 11, 0.65)",
              pointerEvents: "none",
              transform: "translateX(-1px)",
            }}
          >
            <div
              style={{
                position: "absolute",
                top: 0,
                left: "50%",
                transform: "translateX(-50%)",
                width: 0,
                height: 0,
                borderLeft: "5px solid transparent",
                borderRight: "5px solid transparent",
                borderTop: "6px solid #fbbf24",
              }}
            />
            <div
              style={{
                position: "absolute",
                bottom: 0,
                left: "50%",
                transform: "translateX(-50%)",
                width: 0,
                height: 0,
                borderLeft: "5px solid transparent",
                borderRight: "5px solid transparent",
                borderBottom: "6px solid #fbbf24",
              }}
            />
          </div>
        )}
      </div>
    </div>
  );
};
