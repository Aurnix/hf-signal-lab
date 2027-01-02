import React, { useEffect, useMemo, useRef, useState } from "react";
import { Crosshair, Pause, Play, X } from "lucide-react";
import type { HFStation, ThemePack } from "../types";

export interface Props {
  station: HFStation;
  theme: ThemePack;
  bwHz: number;
  compact: boolean;
  setCompact: (value: boolean) => void;
}

const COMPACT_STORAGE_KEY = "hf_waterfall_compact";
const SPAN_HZ = 3200; // -1600 Hz .. VFO-A (0) .. +1600 Hz
const HALF_SPAN_HZ = SPAN_HZ / 2;
const RULER_TICKS_HZ = [-1500, -1000, -500, 0, 500, 1000, 1500] as const;
const DB_MIN = -120;
const DB_MAX = -60;
const GAIN_STEPS = [-6, 0, 6] as const;
type GainDb = (typeof GAIN_STEPS)[number];

function getSignalModeBadge(profile: HFStation["signal_profile"]): {
  label: string;
  desc: string;
  tone: "info" | "ok" | "warn";
} {
  switch (profile) {
    case "wefax":
      return {
        label: "WEFAX 120 LPM",
        desc: "120 LPM Analog Gray-Level Facsimile (±400 Hz FSK centered on VFO-A)",
        tone: "info",
      };
    case "fireball":
      return {
        label: "FIREBALL OFDM",
        desc: "Multi-Carrier HF OFDM Telemetry (~2.2 kHz passband)",
        tone: "ok",
      };
    case "rtty":
      return {
        label: "RTTY 50Bd",
        desc: "50 Baud FSK Radioteletype (450 Hz shift centered on VFO-A)",
        tone: "warn",
      };
    case "wwv":
    default:
      return {
        label: "WWV TIME",
        desc: "AM Time & Frequency Standard Carrier with ±1 kHz Tick Sidebands",
        tone: "info",
      };
  }
}

function fmtOffsetHz(offsetHz: number): string {
  const sign = offsetHz > 0 ? "+" : "";
  return `${sign}${offsetHz} Hz`;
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
  if (!Number.isFinite(n)) return [56, 189, 248];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function hexToRgba(hex: string, alpha: number): string {
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/**
 * Build a 256-entry RGB waterfall LUT from the active theme stops,
 * with a gentle soft-knee luminance ceiling so bright cyan/white peaks
 * complement the synoptic map instead of competing with it visually.
 */
function buildWaterfallLut(stops: string[], bgHex?: string): Uint8ClampedArray {
  const lut = new Uint8ClampedArray(256 * 3);
  const rgbs = (
    stops.length >= 2 ? stops : ["#060912", "#1a87b8", "#f59e0b", "#fff6cc"]
  ).map(hexToRgb);
  const [bgR, bgG, bgB] = hexToRgb(bgHex || "#0b0e14");

  for (let i = 0; i < 256; i++) {
    const t = (i / 255) * (rgbs.length - 1);
    const lo = Math.floor(t);
    const hi = Math.min(rgbs.length - 1, lo + 1);
    const f = t - lo;
    let r = rgbs[lo][0] + (rgbs[hi][0] - rgbs[lo][0]) * f;
    let g = rgbs[lo][1] + (rgbs[hi][1] - rgbs[lo][1]) * f;
    let b = rgbs[lo][2] + (rgbs[hi][2] - rgbs[lo][2]) * f;

    // Slight blend near noise floor so low bins sit calmly in the panel base
    if (i < 48) {
      const floorBlend = (1 - i / 48) * 0.25;
      r = r * (1 - floorBlend) + bgR * floorBlend;
      g = g * (1 - floorBlend) + bgG * floorBlend;
      b = b * (1 - floorBlend) + bgB * floorBlend;
    }

    // Soft-knee roll-off for harsh raw white / bright cyan ceilings
    const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const maxLuma = 196;
    if (luma > 132) {
      const excess = (luma - 132) / (255 - 132);
      const targetLuma = 132 + (maxLuma - 132) * (1 - Math.exp(-excess * 1.9));
      const scale = targetLuma / luma;
      r *= scale;
      g *= scale;
      b *= scale;
    }
    // Calm electric cyan overshoot slightly without killing hue identity
    if (g > 150 && b > 165 && r < 110) {
      r = r + (g - r) * 0.08;
      g *= 0.9;
      b *= 0.9;
    }

    lut[i * 3] = Math.min(228, Math.max(0, Math.round(r)));
    lut[i * 3 + 1] = Math.min(224, Math.max(0, Math.round(g)));
    lut[i * 3 + 2] = Math.min(220, Math.max(0, Math.round(b)));
  }
  return lut;
}

/** Synthesize a single RF spectrum row centered on offset 0 Hz (VFO-A). */
function synthRow(
  bins: number,
  tick: number,
  profile: HFStation["signal_profile"],
  smooth: Float32Array
): Float32Array {
  const t = tick * 0.08;
  const qrnBurst = Math.sin(t * 1.7) > 0.95 ? 0.12 : 0;

  for (let i = 0; i < bins; i++) {
    const offHz = (i / (bins - 1)) * SPAN_HZ - HALF_SPAN_HZ;
    let v =
      0.15 +
      Math.random() * 0.065 +
      0.025 * Math.sin(t * 0.4 + i * 0.06) +
      qrnBurst * Math.random();

    if (profile === "wefax") {
      // WEFAX ±400 Hz analog gray-level FSK modulation centered on VFO-A
      const tone = 380 * Math.sin(t * 2.2 + Math.sin(t * 0.45) * 3.4);
      const d = Math.abs(offHz - tone);
      if (d < 110) v += 0.68 * Math.exp(-(d * d) / 1600);
      v += 0.22 * Math.exp(-Math.pow((offHz + 400) / 60, 2));
      v += 0.22 * Math.exp(-Math.pow((offHz - 400) / 60, 2));
    } else if (profile === "rtty") {
      // 450 Hz shift FSK centered symmetrically at ±225 Hz
      const markOn = Math.sin(t * 5.6 + Math.cos(t * 2.3) * 4) > 0;
      const mAmp = markOn ? 0.72 : 0.25;
      const sAmp = markOn ? 0.25 : 0.72;
      v += mAmp * Math.exp(-Math.pow((offHz + 225) / 42, 2));
      v += sAmp * Math.exp(-Math.pow((offHz - 225) / 42, 2));
    } else if (profile === "fireball") {
      // ~2.2 kHz OFDM ensemble centered on VFO-A with pilot carriers
      if (offHz > -1120 && offHz < 1120) {
        v += 0.5 + 0.11 * Math.sin(offHz * 0.014 + t) + Math.random() * 0.09;
      }
      for (const pHz of [-900, -300, 300, 900]) {
        v += 0.22 * Math.exp(-Math.pow((offHz - pHz) / 26, 2));
      }
    } else {
      // WWV carrier at 0 Hz (VFO-A) + symmetric ±1000 Hz / ±500 Hz AM sideband ticks
      v += 0.72 * Math.exp(-Math.pow(offHz / 34, 2));
      const tickPulse = tick % 30 < 3 ? 0.52 : 0.07;
      v += tickPulse * Math.exp(-Math.pow((offHz + 1000) / 28, 2));
      v += tickPulse * Math.exp(-Math.pow((offHz - 1000) / 28, 2));
      v += tickPulse * 0.4 * Math.exp(-Math.pow((offHz + 500) / 24, 2));
      v += tickPulse * 0.4 * Math.exp(-Math.pow((offHz - 500) / 24, 2));
    }

    // Weak adjacent channel carrier near +1.34 kHz
    v += 0.26 * Math.exp(-Math.pow((offHz - 1340) / 34, 2));
    v = Math.max(0, Math.min(0.92, v));
    smooth[i] = smooth[i] * 0.55 + v * 0.45;
  }
  // The caller copies this row into history before the next tick.
  return smooth;
}

export const WaterfallStrip: React.FC<Props> = ({ station, theme, bwHz, compact, setCompact }) => {
  const specRef = useRef<HTMLCanvasElement | null>(null);
  const wfRef = useRef<HTMLCanvasElement | null>(null);
  const sparkRef = useRef<HTMLCanvasElement | null>(null);

  const [paused, setPaused] = useState(false);
  const [speed, setSpeed] = useState<1 | 2>(1);
  const [gainDb, setGainDb] = useState<GainDb>(0);
  const [hoverOffsetHz, setHoverOffsetHz] = useState<number | null>(null);
  const [hoverDbm, setHoverDbm] = useState<number | null>(null);
  const [notchOffsetHz, setNotchOffsetHz] = useState<number | null>(null);

  const lut = useMemo(
    () => buildWaterfallLut(theme.waterfall, theme.css["--bg"]),
    [theme.waterfall, theme.css]
  );
  const modeBadge = useMemo(
    () => getSignalModeBadge(station.signal_profile),
    [station.signal_profile]
  );

  // Persist compact mode & expose attribute so toast stack tracks dock height cleanly
  useEffect(() => {
    try {
      window.localStorage.setItem(COMPACT_STORAGE_KEY, compact ? "1" : "0");
    } catch {
      // ignore storage errors
    }
    document.documentElement.dataset.waterfall = compact ? "compact" : "expanded";
    return () => {
      if (document.documentElement.dataset.waterfall) {
        delete document.documentElement.dataset.waterfall;
      }
    };
  }, [compact]);

  // Persistent refs so toggling Compact/Speed/Gain/Pause/Theme/BW never wipes history
  const compactRef = useRef(compact);
  const pausedRef = useRef(paused);
  const speedRef = useRef(speed);
  const gainRef = useRef(gainDb);
  const bwRef = useRef(bwHz);
  const themeRef = useRef(theme);
  const lutRef = useRef(lut);
  const profileRef = useRef(station.signal_profile);
  const notchRef = useRef(notchOffsetHz);

  const bins = 480;
  const wfRows = 48;
  const [{smooth, peak, hist}] = useState(() => ({
    smooth: new Float32Array(bins).fill(0.15),
    peak: new Float32Array(bins).fill(0.15),
    hist: new Float32Array(bins * wfRows),
  }));
  const tickRef = useRef(0);
  const seededProfileRef = useRef<string | null>(null);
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

  compactRef.current = compact;
  pausedRef.current = paused;
  speedRef.current = speed;
  gainRef.current = gainDb;
  bwRef.current = bwHz;
  themeRef.current = theme;
  lutRef.current = lut;
  profileRef.current = station.signal_profile;
  notchRef.current = notchOffsetHz;

  // Clear tracking notch when switching stations
  useEffect(() => {
    setNotchOffsetHz(null);
  }, [station.id]);

  // Main render engine: only re-seeds history when signal profile changes
  useEffect(() => {
    let newRows = wfRows;
    let previousLut: typeof lut | undefined;
    let previousGain: number | undefined;

    const pushRow = (row: Float32Array) => {
      hist.copyWithin(bins, 0, hist.length - bins);
      hist.set(row, 0);
      newRows = Math.min(newRows + 1, wfRows);
      for (let i = 0; i < bins; i++) {
        peak[i] = Math.max(row[i], peak[i] - 0.0045);
      }
    };

    if (seededProfileRef.current !== station.signal_profile) {
      seededProfileRef.current = station.signal_profile;
      smooth.fill(0.15);
      peak.fill(0.15);
      hist.fill(0.15);
      tickRef.current = 0;
      for (let r = 0; r < wfRows; r++) {
        tickRef.current += 1;
        pushRow(synthRow(bins, tickRef.current, profileRef.current, smooth));
      }
    }

    const dbRefs = [
      { label: "-60", y: 5, textY: 9 },
      { label: "-90", y: 17, textY: 20 },
      { label: "-120 dBm", y: 29, textY: 30 },
    ];

    const paintCompact = () => {
      const spark = sparkRef.current;
      if (!spark) return;
      const ctx = spark.getContext("2d");
      if (!ctx) return;

      const w = 156;
      const h = 18;
      if (spark.width !== w || spark.height !== h) {
        spark.width = w;
        spark.height = h;
      }

      const activeTheme = themeRef.current;
      const traceColor =
        activeTheme.css["--accent"] || activeTheme.css["--warn"] || "#58a6ff";
      const bgColor = activeTheme.css["--bg"] || "#0b0e14";
      const vfoLine = activeTheme.css["--vfo-line"] || "#f59e0b";
      const gainShift = gainRef.current / 50;

      ctx.fillStyle = bgColor;
      ctx.fillRect(0, 0, w, h);

      // Faint passband window around VFO-A center
      const halfBw = Math.min(HALF_SPAN_HZ, Math.max(100, bwRef.current / 2));
      const pbL = ((HALF_SPAN_HZ - halfBw) / SPAN_HZ) * w;
      const pbR = ((HALF_SPAN_HZ + halfBw) / SPAN_HZ) * w;
      ctx.fillStyle = hexToRgba(traceColor, 0.11);
      ctx.fillRect(pbL, 0, pbR - pbL, h);

      // VFO-A center tick
      ctx.strokeStyle = hexToRgba(vfoLine, 0.45);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(w / 2, 0);
      ctx.lineTo(w / 2, h);
      ctx.stroke();

      // Miniature live spectrum sparkline
      const row = smooth;
      ctx.beginPath();
      for (let x = 0; x < w; x++) {
        const bi = Math.min(bins - 1, Math.round((x / (w - 1)) * (bins - 1)));
        const v = Math.max(0, Math.min(0.95, row[bi] + gainShift));
        const y = h - 1 - v * (h - 3);
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = hexToRgba(traceColor, 0.85);
      ctx.lineWidth = 1.2;
      ctx.stroke();

      ctx.lineTo(w, h);
      ctx.lineTo(0, h);
      ctx.closePath();
      ctx.fillStyle = hexToRgba(traceColor, 0.18);
      ctx.fill();

      // Active lock-offset marker
      const lockOff = notchRef.current;
      if (lockOff != null) {
        const lx = ((lockOff + HALF_SPAN_HZ) / SPAN_HZ) * w;
        ctx.fillStyle = "#f59e0b";
        ctx.fillRect(lx - 1, 0, 2, h);
      }
    };

    const paintExpanded = () => {
      const spec = specRef.current;
      const wf = wfRef.current;
      if (!spec || !wf) return;

      const sCtx = spec.getContext("2d");
      const wCtx = wf.getContext("2d");
      if (!sCtx || !wCtx) return;

      if (wf.width !== bins || wf.height !== wfRows) {
        wf.width = bins;
        wf.height = wfRows;
      }
      if (
        !imgDataRef.current ||
        imgDataRef.current.width !== bins ||
        imgDataRef.current.height !== wfRows
      ) {
        imgDataRef.current = wCtx.createImageData(bins, wfRows);
      }

      const sW = Math.max(300, spec.clientWidth || 1200);
      const sH = Math.max(28, spec.clientHeight || 34);
      if (spec.width !== sW || spec.height !== sH) {
        spec.width = sW;
        spec.height = sH;
      }

      const activeTheme = themeRef.current;
      const activeLut = lutRef.current;
      const gainShift = gainRef.current / 50;
      const activeBw = bwRef.current;

      const traceColor =
        activeTheme.css["--accent"] || activeTheme.css["--warn"] || "#58a6ff";
      const bgColor = activeTheme.css["--bg"] || "#0b0e14";
      const muteColor = activeTheme.css["--text-dim"] || "#8c9aab";
      const softColor = activeTheme.css["--text-soft"] || "#9aa8b8";
      const vfoLine = activeTheme.css["--vfo-line"] || "#f59e0b";

      const cacheKey = `${activeTheme.id}|${traceColor}|${bgColor}|${muteColor}|${softColor}|${vfoLine}|${sW}|${sH}`;
      let cache = paintCacheRef.current;
      if (!cache || cache.ctx !== sCtx || cache.key !== cacheKey) {
        const fillGrad = sCtx.createLinearGradient(0, 0, 0, sH);
        fillGrad.addColorStop(0, hexToRgba(traceColor, 0.21));
        fillGrad.addColorStop(1, hexToRgba(traceColor, 0.02));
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
          passbandFill: hexToRgba(traceColor, 0.085),
          peakStroke: hexToRgba(traceColor, 0.26),
          labelBg: hexToRgba(bgColor, 0.78),
          fillGrad,
          dbLabelWidths,
        };
        paintCacheRef.current = cache;
      }

      sCtx.fillStyle = cache.bgColor;
      sCtx.fillRect(0, 0, sW, sH);

      // Symmetric passband filter shading & top bracket matching bwHz centered on VFO-A
      const halfBw = Math.min(HALF_SPAN_HZ, Math.max(100, activeBw / 2));
      const pbStart = ((HALF_SPAN_HZ - halfBw) / SPAN_HZ) * sW;
      const pbEnd = ((HALF_SPAN_HZ + halfBw) / SPAN_HZ) * sW;

      sCtx.fillStyle = cache.passbandFill;
      sCtx.fillRect(pbStart, 0, pbEnd - pbStart, sH);

      // Dashed vertical passband walls
      sCtx.save();
      sCtx.setLineDash([2, 3]);
      sCtx.strokeStyle = hexToRgba(cache.vfoLine, 0.48);
      sCtx.lineWidth = 1;
      sCtx.beginPath();
      sCtx.moveTo(pbStart, 2);
      sCtx.lineTo(pbStart, sH);
      sCtx.moveTo(pbEnd, 2);
      sCtx.lineTo(pbEnd, sH);
      sCtx.stroke();
      sCtx.restore();

      // Crisp passband filter bracket [───────] at top edge
      sCtx.save();
      sCtx.strokeStyle = hexToRgba(cache.vfoLine, 0.85);
      sCtx.lineWidth = 1.5;
      sCtx.beginPath();
      sCtx.moveTo(pbStart, 7);
      sCtx.lineTo(pbStart, 2);
      sCtx.lineTo(pbEnd, 2);
      sCtx.lineTo(pbEnd, 7);
      sCtx.stroke();
      sCtx.restore();

      // Horizontal dB reference lines (-60 / -90 / -120 dBm)
      sCtx.save();
      sCtx.setLineDash([2, 4]);
      sCtx.strokeStyle = "rgba(255,255,255,0.065)";
      for (const ref of dbRefs) {
        sCtx.beginPath();
        sCtx.moveTo(0, ref.y);
        sCtx.lineTo(sW, ref.y);
        sCtx.stroke();
      }
      sCtx.restore();

      // Vertical RF offset graticule aligned to -1.5 .. 0 (VFO-A) .. +1.5 kHz
      for (const offHz of RULER_TICKS_HZ) {
        const gx = ((offHz + HALF_SPAN_HZ) / SPAN_HZ) * sW;
        if (offHz === 0) {
          sCtx.save();
          sCtx.setLineDash([2, 2]);
          sCtx.strokeStyle = hexToRgba(cache.vfoLine, 0.65);
          sCtx.lineWidth = 1;
          sCtx.beginPath();
          sCtx.moveTo(gx, 0);
          sCtx.lineTo(gx, sH);
          sCtx.stroke();
          sCtx.restore();
        } else {
          sCtx.strokeStyle = "rgba(255,255,255,0.065)";
          sCtx.beginPath();
          sCtx.moveTo(gx, 0);
          sCtx.lineTo(gx, sH);
          sCtx.stroke();
        }
      }

      const row = smooth;

      // Subtle peak-hold trace
      sCtx.beginPath();
      for (let i = 0; i < bins; i++) {
        const pv = Math.max(0, Math.min(0.96, peak[i] + gainShift));
        const x = (i / (bins - 1)) * sW;
        const y = sH - pv * (sH - 6) - 2;
        if (i === 0) sCtx.moveTo(x, y);
        else sCtx.lineTo(x, y);
      }
      sCtx.strokeStyle = cache.peakStroke;
      sCtx.lineWidth = 1;
      sCtx.stroke();

      // Live spectrum curve + calmer translucent vertical gradient fill
      sCtx.beginPath();
      for (let i = 0; i < bins; i++) {
        const v = Math.max(0, Math.min(0.96, row[i] + gainShift));
        const x = (i / (bins - 1)) * sW;
        const y = sH - v * (sH - 6) - 2;
        if (i === 0) sCtx.moveTo(x, y);
        else sCtx.lineTo(x, y);
      }
      sCtx.strokeStyle = hexToRgba(cache.traceColor, 0.88);
      sCtx.lineWidth = 1.35;
      sCtx.stroke();

      sCtx.lineTo(sW, sH);
      sCtx.lineTo(0, sH);
      sCtx.closePath();
      sCtx.fillStyle = cache.fillGrad;
      sCtx.fill();

      // Subtle dB scale labels on left edge
      sCtx.font = '600 8px "JetBrains Mono", monospace';
      for (let idx = 0; idx < dbRefs.length; idx++) {
        const ref = dbRefs[idx];
        const tw = cache.dbLabelWidths[idx];
        sCtx.fillStyle = cache.labelBg;
        sCtx.fillRect(2, ref.textY - 7, tw + 4, 9);
        sCtx.fillStyle = cache.softColor;
        sCtx.globalAlpha = 0.88;
        sCtx.fillText(ref.label, 4, ref.textY);
      }
      sCtx.globalAlpha = 1;

      // Existing colors move down with their samples. A palette or gain
      // change must still recolor the entire history, even while paused.
      const imgData = imgDataRef.current;
      const pix = imgData.data;
      if (activeLut !== previousLut || gainShift !== previousGain) newRows = wfRows;
      if (!newRows) return;
      const total = bins * newRows;
      if (newRows < wfRows) pix.copyWithin(total * 4, 0, pix.length - total * 4);
      for (let p = 0; p < total; p++) {
        const v = Math.max(0, Math.min(0.96, hist[p] + gainShift));
        const idx = Math.min(255, Math.max(0, Math.floor(v * 255))) * 3;
        const off = p * 4;
        pix[off] = activeLut[idx];
        pix[off + 1] = activeLut[idx + 1];
        pix[off + 2] = activeLut[idx + 2];
        pix[off + 3] = 255;
      }
      wCtx.putImageData(imgData, 0, 0);
      previousLut = activeLut;
      previousGain = gainShift;
      newRows = 0;
    };

    const paint = () => {
      if (compactRef.current) {
        paintCompact();
      } else {
        paintExpanded();
      }
    };

    paintFnRef.current = paint;
    paint();

    const step = () => {
      if (pausedRef.current || document.hidden) return;
      const steps = speedRef.current;
      for (let s = 0; s < steps; s++) {
        tickRef.current += 1;
        pushRow(synthRow(bins, tickRef.current, profileRef.current, smooth));
      }
      paint();
    };

    let timer: number | null = null;
    const startTimer = () => {
      if (timer !== null || document.hidden || pausedRef.current) return;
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
    if (specRef.current) ro?.observe(specRef.current);

    document.addEventListener("visibilitychange", onVisibilityChange);
    startTimer();

    return () => {
      stopTimer();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      ro?.disconnect();
      paintFnRef.current = null;
      paintCacheRef.current = null;
    };
  }, [station.signal_profile, compact, paused]);

  // Repaint immediately when theme, bw, gain, or lock offset change
  useEffect(() => {
    paintFnRef.current?.();
  }, [theme, lut, bwHz, gainDb, notchOffsetHz]);

  const offsetFromEvent = (e: React.MouseEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    if (r.width <= 0) return 0;
    const frac = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    return Math.round(frac * SPAN_HZ - HALF_SPAN_HZ);
  };

  const handleMove = (e: React.MouseEvent<HTMLDivElement>) => {
    const offHz = offsetFromEvent(e);
    setHoverOffsetHz(offHz);
    const binIdx = Math.min(
      bins - 1,
      Math.max(0, Math.round(((offHz + HALF_SPAN_HZ) / SPAN_HZ) * (bins - 1)))
    );
    const norm = Math.max(0, Math.min(1, smooth[binIdx] + gainDb / 50));
    setHoverDbm(Math.round(DB_MIN + norm * (DB_MAX - DB_MIN)));
  };

  const handleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const offHz = offsetFromEvent(e);
    if (notchOffsetHz !== null && Math.abs(notchOffsetHz - offHz) <= 75) {
      setNotchOffsetHz(null);
    } else {
      setNotchOffsetHz(offHz);
    }
  };

  const handleContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setNotchOffsetHz(null);
  };

  const hoverPct =
    hoverOffsetHz != null
      ? Math.max(0, Math.min(100, ((hoverOffsetHz + HALF_SPAN_HZ) / SPAN_HZ) * 100))
      : null;
  const notchPct =
    notchOffsetHz != null
      ? Math.max(0, Math.min(100, ((notchOffsetHz + HALF_SPAN_HZ) / SPAN_HZ) * 100))
      : null;

  const vfoMhzShort = (station.freq_hz / 1e6).toFixed(4);

  if (compact) {
    return (
      <div className="waterfall-dock compact">
        <div className="wf-compact-row">
          <div className="wf-head-left">
            <span className={`pill wf-mode-badge ${modeBadge.tone}`} title={modeBadge.desc}>
              {modeBadge.label}
            </span>
            <strong className="wf-station-name">
              {station.name.toUpperCase()} · {vfoMhzShort} MHz
            </strong>
            <canvas
              ref={sparkRef}
              className="wf-sparkline"
              width={156}
              height={18}
              aria-label="Simulated HF activity sparkline"
            />
            {notchOffsetHz != null ? (
              <button
                type="button"
                className="bracket-btn wf-notch-btn"
                onClick={() => setNotchOffsetHz(null)}
                title="Click to clear tracking lock"
              >
                <Crosshair size={9} />
                LOCK {fmtOffsetHz(notchOffsetHz)}
                <X size={9} />
              </button>
            ) : (
              <span className="wf-meta-text">
                LOCK: <strong style={{ color: "var(--text-soft)" }}>VFO-A (0 Hz)</strong>
              </span>
            )}
          </div>

          <div className="wf-head-right">
            <span className="wf-meta-text wf-hide-narrow">
              BW {(bwHz / 1000).toFixed(1)} kHz
            </span>
            <span
              className="wf-sim-tag"
              title="Simulated spectrum · independent of radio snapshots"
            >
              SIM RF
            </span>
            <button
              type="button"
              className="bracket-btn wf-ctrl-btn"
              onClick={() => setPaused((p) => !p)}
            >
              {paused ? <Play size={9} /> : <Pause size={9} />}
              {paused ? "RESUME" : "HOLD"}
            </button>
            <button
              type="button"
              className="bracket-btn wf-ctrl-btn wf-toggle-btn"
              onClick={() => setCompact(false)}
              title="Expand full HF spectrum and waterfall"
              aria-expanded={false}
            >
              [▲ EXPAND]
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="waterfall-dock">
      <div className="wf-header-bar">
        <div className="wf-head-left">
          <span className={`pill wf-mode-badge ${modeBadge.tone}`} title={modeBadge.desc}>
            {modeBadge.label}
          </span>
          <strong className="wf-station-name">
            {station.name.toUpperCase()} ({station.service})
          </strong>
          <span className="wf-meta-text wf-hide-narrow">
            BW {(bwHz / 1000).toFixed(1)} kHz ({station.mode})
          </span>
          {notchOffsetHz != null && (
            <button
              type="button"
              className="bracket-btn wf-notch-btn"
              onClick={() => setNotchOffsetHz(null)}
              title="Click to clear tracking notch (or right-click waterfall)"
            >
              <Crosshair size={9} />
              LOCK {fmtOffsetHz(notchOffsetHz)} ·{" "}
              {((station.freq_hz + notchOffsetHz) / 1e6).toFixed(6)} MHz
              <X size={9} />
            </button>
          )}
          {hoverOffsetHz != null && (
            <span className="wf-hover-readout">
              {fmtOffsetHz(hoverOffsetHz)}
              {hoverDbm != null ? ` (${hoverDbm} dBm)` : ""} ·{" "}
              {((station.freq_hz + hoverOffsetHz) / 1e6).toFixed(6)} MHz
            </span>
          )}
        </div>

        <div className="wf-head-right">
          <span className="wf-ctrl-group">
            <span className="wf-ctrl-lbl">SPD</span>
            {([1, 2] as const).map((s) => (
              <button
                type="button"
                key={s}
                className={`bracket-btn wf-mini-btn ${speed === s ? "active" : ""}`}
                onClick={() => setSpeed(s)}
                title={`Waterfall scroll speed ${s}x`}
              >
                {s}x
              </button>
            ))}
          </span>

          <span className="wf-ctrl-group">
            <span className="wf-ctrl-lbl">GAIN</span>
            {GAIN_STEPS.map((g) => (
              <button
                type="button"
                key={g}
                className={`bracket-btn wf-mini-btn ${gainDb === g ? "active" : ""}`}
                onClick={() => setGainDb(g)}
                title={`Display gain ${g > 0 ? `+${g}` : g} dB`}
              >
                {g > 0 ? `+${g}` : g}
              </button>
            ))}
            <span className="wf-ctrl-lbl">dB</span>
          </span>

          <span className="wf-sim-tag" title="Simulated spectrum · independent of radio snapshots">
            SIM RF
          </span>

          <button
            type="button"
            className="bracket-btn wf-ctrl-btn"
            onClick={() => setPaused((p) => !p)}
          >
            {paused ? <Play size={9} /> : <Pause size={9} />}
            {paused ? "RESUME" : "HOLD"}
          </button>

          <button
            type="button"
            className="bracket-btn wf-ctrl-btn wf-toggle-btn"
            onClick={() => setCompact(true)}
            title="Collapse waterfall to compact 32px strip for extra map height"
            aria-expanded={true}
          >
            [▼ COMPACT]
          </button>
        </div>
      </div>

      <div
        className="wf-plot-stage"
        title="Click to lock tracking offset · Click again or right-click to clear"
        onMouseMove={handleMove}
        onMouseLeave={() => {
          setHoverOffsetHz(null);
          setHoverDbm(null);
        }}
        onClick={handleClick}
        onContextMenu={handleContextMenu}
      >
        <canvas ref={specRef} className="wf-spec-canvas" />
        <canvas ref={wfRef} className="wf-heat-canvas" />

        {/* Subtle hover hairline cursor */}
        {hoverPct != null && (
          <div
            className="wf-hover-line"
            style={{ left: `${hoverPct}%` }}
          />
        )}

        {/* Glowing amber click-to-lock tracking notch */}
        {notchPct != null && (
          <div
            className="wf-notch-line"
            style={{ left: `clamp(1px, ${notchPct}%, calc(100% - 1px))` }}
          >
            <div className="wf-notch-cap top" />
            <div className="wf-notch-cap bottom" />
          </div>
        )}
      </div>

      {/* Crisp VFO-A synced RF kHz scale ruler */}
      <div className="wf-ruler" aria-hidden="true">
        {RULER_TICKS_HZ.map((offHz) => {
          const pct = ((offHz + HALF_SPAN_HZ) / SPAN_HZ) * 100;
          const isCenter = offHz === 0;
          const label = isCenter
            ? `VFO-A · ${vfoMhzShort} MHz`
            : `${offHz > 0 ? "+" : ""}${(offHz / 1000).toFixed(1)} kHz`;
          return (
            <span
              key={offHz}
              className={`wf-ruler-tick ${isCenter ? "center" : ""}`}
              style={{ left: `${pct}%` }}
            >
              {label}
            </span>
          );
        })}
      </div>
    </div>
  );
};
