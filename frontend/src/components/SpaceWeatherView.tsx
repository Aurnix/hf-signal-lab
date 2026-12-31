import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  Compass,
  Globe2,
  Radio,
  ShieldAlert,
  ShieldCheck,
  X,
} from "lucide-react";
import type { DashboardPayload, SavedLocation, SpaceWeatherPayload, UnitSystem } from "../types";
import { fmtDistance } from "../units";

interface Props {
  location: SavedLocation;
  dashboard: DashboardPayload | null;
  units: UnitSystem;
}

interface StormAlert {
  code: string;
  level: "warn" | "err";
  title: string;
  detail: string;
}

interface VhfStatus {
  six_m_es: string;
  aurora: string;
  aurora_tone: "ok" | "warn" | "err";
  detail: string;
}

interface Muf24Point {
  offset_h: number;
  utc_hour: number;
  solar_el_deg: number;
  fof2_mhz: number;
  muf_mhz: number;
}

type SpaceWeatherExt = SpaceWeatherPayload & {
  sfi: number;
  kp: number;
  xray_flux: number;
  propagation: SpaceWeatherPayload["propagation"] & { fof2_mhz: number; muf_mhz: number };
  kp_delta_3h?: number | null;
  xray_peak_6h?: number | null;
  xray_peak_class?: string;
  storm_alerts?: StormAlert[];
  vhf_status?: VhfStatus;
  muf_24h?: Muf24Point[];
};

interface GraylineData {
  subsolar: { lat: number; lon: number };
  terminator_line: number[][];
  night_polygon: number[][];
}

interface DxPreset {
  id: string;
  label: string;
  short: string;
  lat: number;
  lon: number;
}

const DX_PRESETS: DxPreset[] = [
  { id: "nmf", label: "NMF Boston", short: "NMF", lat: 42.36, lon: -71.06 },
  { id: "nmc", label: "NMC Pt. Reyes", short: "NMC", lat: 38.07, lon: -122.95 },
  { id: "dwd", label: "DWD Hamburg", short: "DWD", lat: 53.55, lon: 9.99 },
  { id: "axm", label: "AXM Canberra", short: "AXM", lat: -35.28, lon: 149.13 },
  { id: "jmh", label: "JMH Tokyo", short: "JMH", lat: 35.68, lon: 139.65 },
  { id: "wwv", label: "WWV Ft. Collins", short: "WWV", lat: 40.68, lon: -105.04 },
];

const BAND_META: Record<
  string,
  { range: string; modes: string; role: string; nvis: boolean }
> = {
  "160m": { range: "1.80–2.00 MHz", modes: "CW · FT8 · LSB", role: "Night regional & low-noise DX", nvis: true },
  "80m": { range: "3.50–4.00 MHz", modes: "CW · FT8 · LSB · JS8", role: "Night NVIS & continental", nvis: true },
  "60m": { range: "5.33–5.41 MHz", modes: "USB · CW · FT8 · JS8", role: "Channelized NVIS / EMCOMM", nvis: true },
  "40m": { range: "7.00–7.30 MHz", modes: "CW · FT8 · LSB · JS8", role: "All-around regional & night DX", nvis: true },
  "30m": { range: "10.10–10.15 MHz", modes: "CW · FT8 · WSPR", role: "24h digital/CW grayline bridge", nvis: false },
  "20m": { range: "14.00–14.35 MHz", modes: "CW · FT8 · USB · JS8", role: "Primary daytime & dusk DX band", nvis: false },
  "17m": { range: "18.07–18.17 MHz", modes: "CW · FT8 · USB", role: "Low-crowding daytime DX", nvis: false },
  "15m": { range: "21.00–21.45 MHz", modes: "CW · FT8 · USB", role: "Solar-cycle daytime DX", nvis: false },
  "12m": { range: "24.89–24.99 MHz", modes: "CW · FT8 · USB", role: "High-SFI trans-equatorial DX", nvis: false },
  "10m": { range: "28.00–29.70 MHz", modes: "CW · FT8 · USB · FM", role: "Peak-MUF world DX & Es", nvis: false },
};

const DEG = Math.PI / 180;
const RAD = 180 / Math.PI;

// Equirectangular map geometry (lon -180..+180, lat +90..-90)
const MAP_W = 720;
const MAP_H = 360;

function lonToX(lon: number): number {
  return ((lon + 180) / 360) * MAP_W;
}

function latToY(lat: number): number {
  return ((90 - lat) / 180) * MAP_H;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

// Simplified world continent polygons in [lon, lat] degrees
const WORLD_POLYGONS: number[][][] = [
  // North America + Central America
  [
    [-168, 66], [-164, 70], [-156, 71], [-141, 70], [-128, 70], [-115, 69],
    [-105, 68], [-95, 69], [-88, 66], [-83, 63], [-79, 62], [-80, 56],
    [-85, 55], [-89, 57], [-93, 59], [-95, 63], [-90, 64], [-82, 65],
    [-77, 63], [-70, 61], [-64, 60], [-56, 52], [-60, 46], [-66, 44],
    [-70, 42], [-74, 40], [-76, 35], [-80, 32], [-81, 25], [-82, 26],
    [-84, 30], [-90, 29], [-95, 29], [-97, 26], [-96, 19], [-90, 21],
    [-87, 21], [-88, 16], [-83, 15], [-83, 10], [-78, 8], [-80, 7],
    [-84, 9], [-88, 13], [-93, 15], [-100, 17], [-105, 20], [-109, 25],
    [-112, 31], [-114, 31], [-110, 23], [-114, 27], [-117, 33], [-121, 35],
    [-124, 40], [-125, 49], [-131, 55], [-138, 59], [-146, 61], [-152, 58],
    [-159, 56], [-164, 55], [-162, 59], [-166, 61], [-168, 66],
  ],
  // Greenland
  [
    [-44, 60], [-37, 65], [-23, 70], [-18, 76], [-22, 81], [-35, 83],
    [-55, 82], [-68, 79], [-72, 76], [-58, 74], [-53, 68], [-51, 63],
    [-44, 60],
  ],
  // Baffin Island
  [
    [-82, 70], [-75, 73], [-66, 70], [-63, 66], [-68, 62], [-76, 65],
    [-85, 68], [-82, 70],
  ],
  // Canadian Arctic Archipelago
  [
    [-124, 72], [-115, 74], [-102, 76], [-86, 79], [-72, 82], [-90, 81],
    [-108, 78], [-122, 75], [-124, 72],
  ],
  // Cuba
  [[-85, 22], [-81, 23], [-75, 21], [-74, 20], [-78, 20], [-83, 22], [-85, 22]],
  // South America
  [
    [-78, 9], [-75, 11], [-71, 12], [-64, 10], [-60, 8], [-51, 2],
    [-49, 0], [-42, -3], [-35, -6], [-35, -9], [-39, -14], [-40, -21],
    [-43, -23], [-48, -26], [-52, -33], [-58, -38], [-64, -41], [-66, -46],
    [-68, -51], [-66, -55], [-72, -54], [-75, -49], [-73, -41], [-72, -33],
    [-70, -24], [-71, -18], [-77, -12], [-81, -5], [-79, 2], [-78, 9],
  ],
  // Iceland
  [[-24, 64], [-19, 66], [-14, 65], [-16, 63], [-23, 63], [-24, 64]],
  // Great Britain & Ireland
  [
    [-6, 50], [1, 51], [2, 53], [-2, 58], [-5, 58], [-6, 55], [-5, 52], [-6, 50],
  ],
  [[-10, 52], [-7, 52], [-6, 55], [-9, 55], [-10, 52]],
  // Continental Europe, Asia & Middle East
  [
    [-9, 37], [-9, 43], [-2, 43], [-4, 48], [2, 51], [8, 54], [9, 57],
    [11, 55], [14, 54], [20, 55], [24, 57], [28, 60], [21, 61], [21, 64],
    [25, 66], [20, 64], [18, 60], [16, 56], [12, 56], [11, 59], [5, 60],
    [6, 63], [14, 68], [20, 70], [28, 71], [32, 69], [41, 67], [52, 68],
    [62, 69], [72, 72], [86, 73], [104, 77], [118, 74], [134, 72], [150, 71],
    [168, 69], [178, 67], [176, 65], [164, 61], [162, 56], [157, 51],
    [156, 57], [148, 59], [141, 55], [135, 44], [130, 41], [129, 35],
    [126, 36], [126, 39], [122, 40], [118, 38], [122, 37], [120, 34],
    [122, 31], [120, 26], [114, 22], [109, 20], [108, 16], [109, 12],
    [105, 9], [103, 12], [100, 14], [101, 7], [104, 2], [101, 3],
    [98, 10], [97, 16], [92, 22], [87, 21], [81, 14], [77, 8],
    [73, 17], [69, 23], [65, 25], [58, 25], [54, 26], [51, 29],
    [49, 29], [55, 24], [59, 22], [53, 16], [44, 13], [43, 15],
    [39, 21], [35, 28], [34, 32], [36, 36], [30, 36], [26, 38],
    [27, 41], [23, 38], [20, 40], [14, 46], [13, 44], [18, 40],
    [15, 38], [10, 44], [5, 43], [3, 42], [-1, 37], [-5, 36], [-9, 37],
  ],
  // Africa
  [
    [-17, 15], [-16, 21], [-12, 28], [-6, 36], [3, 37], [10, 37],
    [11, 33], [16, 32], [20, 32], [25, 32], [32, 31], [35, 26],
    [38, 20], [43, 12], [51, 11], [48, 5], [41, -1], [40, -10],
    [40, -16], [35, -20], [33, -26], [28, -33], [18, -34], [15, -27],
    [12, -17], [13, -8], [9, -1], [9, 4], [2, 6], [-4, 5],
    [-8, 5], [-13, 9], [-17, 15],
  ],
  // Madagascar
  [[44, -25], [47, -25], [50, -15], [49, -12], [46, -16], [44, -21], [44, -25]],
  // Sri Lanka
  [[80, 6], [82, 7], [81, 10], [80, 9], [80, 6]],
  // Japan (simplified archipelago)
  [
    [130, 31], [132, 34], [136, 35], [140, 36], [141, 40], [140, 41],
    [136, 37], [131, 34], [130, 31],
  ],
  [[140, 42], [144, 43], [145, 45], [142, 45], [140, 42]],
  // Philippines
  [[120, 14], [122, 18], [124, 15], [126, 7], [122, 7], [120, 14]],
  // Sumatra & Java
  [[95, 5], [100, 1], [105, -6], [102, -4], [96, 3], [95, 5]],
  [[106, -6], [114, -8], [113, -9], [106, -7], [106, -6]],
  // Borneo
  [[109, 1], [115, 5], [119, 1], [116, -3], [110, -2], [109, 1]],
  // New Guinea
  [[132, -2], [141, -3], [148, -6], [150, -10], [143, -9], [135, -5], [132, -2]],
  // Australia & Tasmania
  [
    [114, -22], [122, -18], [129, -15], [132, -12], [137, -12], [136, -16],
    [141, -16], [143, -11], [146, -17], [150, -22], [153, -28], [151, -34],
    [149, -37], [141, -38], [135, -35], [129, -32], [121, -34], [115, -34],
    [114, -27], [114, -22],
  ],
  [[145, -41], [148, -41], [147, -43], [145, -41]],
  // New Zealand
  [[173, -35], [176, -38], [175, -41], [173, -39], [173, -35]],
  [[167, -46], [171, -44], [174, -41], [171, -42], [167, -46]],
  // Antarctica
  [
    [-180, -72], [-150, -73], [-120, -72], [-95, -72], [-70, -68], [-62, -64],
    [-55, -66], [-45, -75], [-20, -72], [0, -70], [30, -69], [60, -68],
    [90, -66], [120, -67], [150, -68], [170, -72], [180, -72],
    [180, -90], [-180, -90], [-180, -72],
  ],
];

const CONTINENT_PATHS: string[] = WORLD_POLYGONS.map((ring) =>
  ring
    .map(([lon, lat], i) => `${i === 0 ? "M" : "L"}${lonToX(lon).toFixed(1)},${latToY(lat).toFixed(1)}`)
    .join(" ") + " Z"
);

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

function fmtUpdatedBanner(iso: string | undefined, nowMs: number): string {
  if (!iso) return "UPDATED —";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return `UPDATED ${fmtUtc(iso)}`;
  const d = new Date(parsed);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  const ageSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  let ageStr = "just now";
  if (ageSec >= 3600) {
    const h = Math.floor(ageSec / 3600);
    const m = Math.floor((ageSec % 3600) / 60);
    ageStr = `${h}h ${m}m ago`;
  } else if (ageSec >= 60) {
    ageStr = `${Math.floor(ageSec / 60)}m ago`;
  } else if (ageSec >= 10) {
    ageStr = `${ageSec}s ago`;
  }
  return `UPDATED ${hh}:${mm}Z (${ageStr})`;
}

function kpToGScale(kp: number): string {
  if (kp >= 9) return "G5";
  if (kp >= 8) return "G4";
  if (kp >= 7) return "G3";
  if (kp >= 6) return "G2";
  if (kp >= 5) return "G1";
  return "G0";
}

function statusCue(status: string): string {
  const s = status.toUpperCase();
  if (s === "OPEN") return "●";
  if (s === "GOOD") return "◐";
  if (s === "FAIR") return "▲";
  return "✕";
}

function toneColor(tone: "ok" | "warn" | "err" | string): string {
  if (tone === "ok") return "var(--ok)";
  if (tone === "warn") return "var(--warn)";
  return "var(--err)";
}

function toneTextColor(tone: "ok" | "warn" | "err" | string): string {
  if (tone === "ok") return "var(--ok)";
  if (tone === "warn") return "var(--warn)";
  return "#ffd0cc";
}

function latLonToMaidenhead(lat: number, lon: number): string {
  const adjLon = clamp(lon, -180, 179.9999) + 180;
  const adjLat = clamp(lat, -90, 89.9999) + 90;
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

function computeSubsolar(now = new Date()): { lat: number; lon: number } {
  let y = now.getUTCFullYear();
  let m = now.getUTCMonth() + 1;
  const d = now.getUTCDate();
  const utHours = now.getUTCHours() + now.getUTCMinutes() / 60 + now.getUTCSeconds() / 3600;
  if (m <= 2) {
    y -= 1;
    m += 12;
  }
  const a = Math.floor(y / 100);
  const b = 2 - a + Math.floor(a / 4);
  const jd =
    Math.floor(365.25 * (y + 4716)) + Math.floor(30.6001 * (m + 1)) + d + b - 1524.5 + utHours / 24;
  const n = jd - 2451545.0;
  const L = ((280.46 + 0.9856474 * n) % 360 + 360) % 360;
  const g = (((357.528 + 0.9856003 * n) % 360) + 360) % 360 * DEG;
  const lam = (L + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * DEG;
  const eps = (23.439 - 0.0000004 * n) * DEG;
  const dec = Math.asin(Math.sin(eps) * Math.sin(lam));
  const ra = Math.atan2(Math.cos(eps) * Math.sin(lam), Math.cos(lam));
  const gmstDeg = ((280.46061837 + 360.98564736629 * n) % 360 + 360) % 360;
  const subLon = ((((ra * RAD - gmstDeg + 180) % 360) + 360) % 360) - 180;
  return { lat: dec * RAD, lon: subLon };
}

function estSolarElevDeg(lat: number, lon: number, now = new Date()): number {
  const sub = computeSubsolar(now);
  const p1 = lat * DEG;
  const p2 = sub.lat * DEG;
  const dl = (lon - sub.lon) * DEG;
  const sinEl = Math.sin(p1) * Math.sin(p2) + Math.cos(p1) * Math.cos(p2) * Math.cos(dl);
  return Math.asin(clamp(sinEl, -1, 1)) * RAD;
}

function computeGraylineFallback(now = new Date()): GraylineData {
  const sub = computeSubsolar(now);
  let decRad = sub.lat * DEG;
  if (Math.abs(decRad) < 1e-3) decRad = decRad >= 0 ? 1e-3 : -1e-3;
  const term: number[][] = [];
  for (let lon = -180; lon <= 180; lon += 3) {
    const ha = (lon - sub.lon) * DEG;
    const latDeg = clamp(Math.atan(-Math.cos(ha) / Math.tan(decRad)) * RAD, -89.5, 89.5);
    term.push([lon, latDeg]);
  }
  const darkPole = sub.lat >= 0 ? -90 : 90;
  const night = [...term, [180, darkPole], [-180, darkPole], term[0]];
  return { subsolar: sub, terminator_line: term, night_polygon: night };
}

function buildAntimeridianSplitPath(pts: [number, number][]): string {
  if (pts.length < 2) return "";
  const segs: string[] = [];
  let [prevLon, prevLat] = pts[0];
  segs.push(`M${lonToX(prevLon).toFixed(1)},${latToY(prevLat).toFixed(1)}`);
  for (let i = 1; i < pts.length; i++) {
    const [lon, lat] = pts[i];
    const diff = lon - prevLon;
    if (Math.abs(diff) > 180) {
      // Split cleanly at +/-180 border with linear latitude interpolation
      if (diff > 180) {
        // Wrapped westward (-180 -> +180)
        const dWest = prevLon + 180;
        const dEast = 180 - lon;
        const t = dWest / Math.max(1e-6, dWest + dEast);
        const crossLat = prevLat + (lat - prevLat) * t;
        segs.push(`L0.0,${latToY(crossLat).toFixed(1)}`);
        segs.push(`M${MAP_W.toFixed(1)},${latToY(crossLat).toFixed(1)}`);
      } else {
        // Wrapped eastward (+180 -> -180)
        const dEast = 180 - prevLon;
        const dWest = lon + 180;
        const t = dEast / Math.max(1e-6, dEast + dWest);
        const crossLat = prevLat + (lat - prevLat) * t;
        segs.push(`L${MAP_W.toFixed(1)},${latToY(crossLat).toFixed(1)}`);
        segs.push(`M0.0,${latToY(crossLat).toFixed(1)}`);
      }
      segs.push(`L${lonToX(lon).toFixed(1)},${latToY(lat).toFixed(1)}`);
    } else {
      segs.push(`L${lonToX(lon).toFixed(1)},${latToY(lat).toFixed(1)}`);
    }
    prevLon = lon;
    prevLat = lat;
  }
  return segs.join(" ");
}

function latLonToVec(lat: number, lon: number): [number, number, number] {
  const phi = lat * DEG;
  const lam = lon * DEG;
  return [Math.cos(phi) * Math.cos(lam), Math.cos(phi) * Math.sin(lam), Math.sin(phi)];
}

function vecToLatLon(v: [number, number, number]): [number, number] {
  const [x, y, z] = v;
  const lat = Math.asin(clamp(z, -1, 1)) * RAD;
  const lon = Math.atan2(y, x) * RAD;
  return [lon, lat];
}

function buildGreatCircleArcs(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): { spPath: string; lpPath: string; midLon: number; midLat: number } {
  const u1 = latLonToVec(lat1, lon1);
  const u2 = latLonToVec(lat2, lon2);
  const dot = clamp(u1[0] * u2[0] + u1[1] * u2[1] + u1[2] * u2[2], -1, 1);
  const d = Math.acos(dot);
  if (d < 1e-4) {
    return { spPath: "", lpPath: "", midLon: lon1, midLat: lat1 };
  }

  // Orthogonal initial tangent vector along short path
  let tx = u2[0] - dot * u1[0];
  let ty = u2[1] - dot * u1[1];
  let tz = u2[2] - dot * u1[2];
  let tLen = Math.hypot(tx, ty, tz);
  if (tLen < 1e-6) {
    // Antipodal fallback tangent
    tx = -u1[1];
    ty = u1[0];
    tz = 0;
    tLen = Math.hypot(tx, ty, tz) || 1;
  }
  tx /= tLen;
  ty /= tLen;
  tz /= tLen;

  const sample = (ang: number, sign: number): [number, number] => {
    const ca = Math.cos(ang);
    const sa = Math.sin(ang) * sign;
    return vecToLatLon([
      ca * u1[0] + sa * tx,
      ca * u1[1] + sa * ty,
      ca * u1[2] + sa * tz,
    ]);
  };

  const spPts: [number, number][] = [];
  const spSteps = 84;
  for (let i = 0; i <= spSteps; i++) {
    spPts.push(sample((i / spSteps) * d, 1));
  }

  const lpPts: [number, number][] = [];
  const lpSteps = 128;
  const lpDist = 2 * Math.PI - d;
  for (let i = 0; i <= lpSteps; i++) {
    lpPts.push(sample((i / lpSteps) * lpDist, -1));
  }

  const [midLon, midLat] = sample(d / 2, 1);
  return {
    spPath: buildAntimeridianSplitPath(spPts),
    lpPath: buildAntimeridianSplitPath(lpPts),
    midLon,
    midLat,
  };
}

interface PathResult {
  targetLabel: string;
  targetGrid: string;
  targetLat: number;
  targetLon: number;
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
  swx: SpaceWeatherExt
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

  const cosZ = Math.max(0.08, Math.sin(Math.max(4, midElDeg + 8) * DEG));
  let midFof2 = (2.8 + 0.048 * clamp(swx.sfi, 65, 280)) * (0.58 + 0.42 * Math.sqrt(cosZ));
  if (swx.kp >= 4) midFof2 *= Math.max(0.55, 1 - 0.08 * (swx.kp - 3));
  const hopLenKm = distKm / Math.max(1, hops);
  const obliquity = distKm < 500 ? 1.15 : Math.min(3.15, 1.15 + (hopLenKm / 3500) * 1.9);
  const pathMufMhz = clamp(Math.round(midFof2 * obliquity * 10) / 10, 4.5, 46);
  const fotMhz = pathMufMhz * 0.85;

  const bands = swx.propagation?.bands ?? [];
  if (bands.length === 0) {
    return {
      targetLabel,
      targetGrid,
      targetLat,
      targetLon,
      distKm,
      distMi,
      spDeg,
      lpDeg,
      hops,
      hopLabel,
      midElDeg,
      pathMufMhz,
      bestBand: "—",
      bestFreqMhz: 0,
      bestTone: "warn",
    };
  }

  const dAbs = midDay && swx.xray_flux >= 1e-5 ? Math.min(3, Math.log10(swx.xray_flux / 1e-5) + 1) : 0;
  let best = bands[3] || bands[0];
  let bestScore = -999;

  for (const b of bands) {
    let score = 0;
    if (distKm < 550) {
      if (b.freq_mhz <= midFof2 * 0.95 && b.freq_mhz >= 3.0) {
        score = 4.2 - Math.abs(b.freq_mhz - Math.min(7.1, midFof2 * 0.72)) * 0.4;
      } else if (b.freq_mhz < 3.0) {
        score = midDay ? 0.6 : 2.8;
      } else {
        score = 0.5;
      }
    } else {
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
      if (midDay && b.freq_mhz <= 5.5) score -= 1.8 + dAbs * 0.6;
      if (b.freq_mhz <= 2.5 && distKm > 2500) score -= 1.2;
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
    targetLat,
    targetLon,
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

function highestOpenBandLabel(mufMhz: number): string {
  if (mufMhz >= 28.4) return "10m";
  if (mufMhz >= 24.9) return "12m";
  if (mufMhz >= 21.1) return "15m";
  if (mufMhz >= 18.1) return "17m";
  if (mufMhz >= 14.1) return "20m";
  if (mufMhz >= 10.1) return "30m";
  if (mufMhz >= 7.1) return "40m";
  return "80m";
}

// Chart geometries
const KP_W = 360;
const KP_H = 160;
const KP_PAD_L = 22;
const KP_PAD_R = 28;
const KP_PAD_T = 12;
const KP_PAD_B = 22;
const KP_PLOT_W = KP_W - KP_PAD_L - KP_PAD_R;
const KP_PLOT_H = KP_H - KP_PAD_T - KP_PAD_B;

function kpY(val: number): number {
  return KP_PAD_T + ((9 - clamp(val, 0, 9)) / 9) * KP_PLOT_H;
}

const XRAY_W = 360;
const XRAY_H = 160;
const XRAY_PAD_L = 22;
const XRAY_PAD_R = 10;
const XRAY_PAD_T = 14;
const XRAY_PAD_B = 22;
const XRAY_PLOT_W = XRAY_W - XRAY_PAD_L - XRAY_PAD_R;
const XRAY_PLOT_H = XRAY_H - XRAY_PAD_T - XRAY_PAD_B;
const XRAY_LOG_MIN = -8;
const XRAY_LOG_MAX = -3;

function xrayXForIdx(i: number, count: number): number {
  if (count <= 1) return XRAY_PAD_L + XRAY_PLOT_W / 2;
  return XRAY_PAD_L + (i / (count - 1)) * XRAY_PLOT_W;
}

function xrayYForFlux(flux: number): number {
  const safe = Number.isFinite(flux) && flux > 0 ? flux : 1e-9;
  const lf = clamp(Math.log10(safe), XRAY_LOG_MIN, XRAY_LOG_MAX);
  return XRAY_PAD_T + ((XRAY_LOG_MAX - lf) / (XRAY_LOG_MAX - XRAY_LOG_MIN)) * XRAY_PLOT_H;
}

const XRAY_LEVELS = [
  { label: "X", val: 1e-4, col: "var(--err)" },
  { label: "M", val: 1e-5, col: "var(--warn)" },
  { label: "C", val: 1e-6, col: "var(--accent)" },
  { label: "B", val: 1e-7, col: "var(--ok)" },
  { label: "A", val: 1e-8, col: "var(--text-soft)" },
] as const;

const MUF_W = 720;
const MUF_H = 162;
const MUF_PAD_L = 34;
const MUF_PAD_R = 42;
const MUF_PAD_T = 16;
const MUF_PAD_B = 22;
const MUF_PLOT_W = MUF_W - MUF_PAD_L - MUF_PAD_R;
const MUF_PLOT_H = MUF_H - MUF_PAD_T - MUF_PAD_B;

const MUF_BAND_REFS = [
  { band: "10m", mhz: 28, col: "#f59e0b" },
  { band: "15m", mhz: 21, col: "#38bdf8" },
  { band: "20m", mhz: 14, col: "#3fb950" },
  { band: "40m", mhz: 7, col: "#9aa8b8" },
] as const;

type ChartFocus = "all" | "kp" | "xray" | "muf";

export const SpaceWeatherView: React.FC<Props> = ({ location, dashboard, units }) => {
  const source = dashboard?.space_weather;
  const swx = source && source.sfi != null && source.kp != null && source.xray_flux != null &&
    source.propagation.bands.length && source.propagation.fof2_mhz != null && source.propagation.muf_mhz != null
    ? source as SpaceWeatherExt : undefined;
  const mapSvgRef = useRef<SVGSVGElement | null>(null);

  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [chartFocus, setChartFocus] = useState<ChartFocus>("all");
  const [hoveredKpIdx, setHoveredKpIdx] = useState<number | null>(null);
  const [hoveredXrayIdx, setHoveredXrayIdx] = useState<number | null>(null);
  const [hoveredMufIdx, setHoveredMufIdx] = useState<number | null>(null);
  const [hoverMapCoord, setHoverMapCoord] = useState<{ lat: number; lon: number; grid: string } | null>(null);
  const [selectedPresetId, setSelectedPresetId] = useState<string>("nmf");
  const [gridInput, setGridInput] = useState<string>("");
  const [selectedBand, setSelectedBand] = useState<string | null>(null);
  const [showAlertsDetail, setShowAlertsDetail] = useState<boolean>(false);

  // Keep UPDATED <age> ago timestamp fresh without refetching
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 15_000);
    return () => window.clearInterval(id);
  }, []);

  const grayline = useMemo<GraylineData>(() => {
    const live = dashboard?.synoptic?.grayline;
    if (
      live &&
      live.subsolar &&
      Array.isArray(live.terminator_line) &&
      live.terminator_line.length > 2
    ) {
      return live;
    }
    return computeGraylineFallback(new Date(nowMs));
  }, [dashboard?.synoptic?.grayline, nowMs]);

  const graylinePaths = useMemo(() => {
    const termPts = grayline.terminator_line.map(
      ([lon, lat]): [number, number] => [lon, clamp(lat, -89.8, 89.8)]
    );
    const termD = termPts
      .map(([lon, lat], i) => `${i === 0 ? "M" : "L"}${lonToX(lon).toFixed(1)},${latToY(lat).toFixed(1)}`)
      .join(" ");

    const rawNight = grayline.night_polygon;
    let nightD = "";
    if (Array.isArray(rawNight) && rawNight.length >= 3) {
      nightD =
        rawNight
          .map(([lon, lat], i) => {
            const adjLat = lat <= -84.9 ? -90 : lat >= 84.9 ? 90 : lat;
            return `${i === 0 ? "M" : "L"}${lonToX(lon).toFixed(1)},${latToY(adjLat).toFixed(1)}`;
          })
          .join(" ") + " Z";
    } else if (termPts.length >= 2) {
      const darkPole = grayline.subsolar.lat >= 0 ? -90 : 90;
      const closed = [...termPts, [180, darkPole], [-180, darkPole], termPts[0]];
      nightD =
        closed
          .map(([lon, lat], i) => `${i === 0 ? "M" : "L"}${lonToX(lon).toFixed(1)},${latToY(lat).toFixed(1)}`)
          .join(" ") + " Z";
    }
    return { termD, nightD };
  }, [grayline]);

  const pathResult = useMemo(() => {
    if (!swx) return null;
    const trimmed = gridInput.trim();
    if (trimmed.length > 0) {
      const parsed = maidenheadToLatLon(trimmed);
      if (!parsed) {
        return {
          error: `Invalid grid "${trimmed.toUpperCase()}" (use 4/6-char Maidenhead, e.g. FN42 or PM95uq)`,
        } as const;
      }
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

  const arcs = useMemo(() => {
    if (!pathResult || "error" in pathResult) return null;
    return buildGreatCircleArcs(
      location.lat,
      location.lon,
      pathResult.targetLat,
      pathResult.targetLon
    );
  }, [pathResult, location.lat, location.lon]);

  const kpBars = useMemo(() => {
    const raw = swx?.kp_history ?? [];
    return raw.slice(-24).filter((b) => b && Number.isFinite(b.kp));
  }, [swx?.kp_history]);

  const kpDelta = useMemo<number | null>(() => {
    if (swx?.kp_delta_3h != null && Number.isFinite(swx.kp_delta_3h)) {
      return swx.kp_delta_3h;
    }
    if (kpBars.length >= 2) {
      return Math.round((kpBars[kpBars.length - 1].kp - kpBars[kpBars.length - 2].kp) * 100) / 100;
    }
    return null;
  }, [swx?.kp_delta_3h, kpBars]);

  const xrayChart = useMemo(() => {
    const pts = (swx?.xray_series ?? []).filter(
      (pt) => pt && Number.isFinite(pt.flux) && pt.flux > 0
    );
    const n = pts.length;
    if (n === 0) {
      return { pts, path: "", area: "", tickIndices: [] as number[], peakIdx: -1 };
    }
    let peakIdx = 0;
    for (let i = 1; i < n; i++) {
      if (pts[i].flux > pts[peakIdx].flux) peakIdx = i;
    }
    const baseY = XRAY_PAD_T + XRAY_PLOT_H;
    const path =
      n >= 2
        ? pts
            .map(
              (pt, i) =>
                `${i === 0 ? "M" : "L"}${xrayXForIdx(i, n).toFixed(1)},${xrayYForFlux(pt.flux).toFixed(1)}`
            )
            .join(" ")
        : "";
    const area =
      n >= 2
        ? `${path} L${xrayXForIdx(n - 1, n).toFixed(1)},${baseY.toFixed(1)} L${xrayXForIdx(0, n).toFixed(1)},${baseY.toFixed(1)} Z`
        : "";
    const tickIndices =
      n > 2
        ? Array.from(new Set([0, Math.floor((n - 1) / 2), n - 1]))
        : n === 2
        ? [0, 1]
        : [0];
    return { pts, path, area, tickIndices, peakIdx };
  }, [swx?.xray_series]);

  const xrayPeakInfo = useMemo(() => {
    if (swx?.xray_peak_6h != null && swx.xray_peak_6h > 0 && swx.xray_peak_class && swx.xray_peak_class !== "—") {
      return { flux: swx.xray_peak_6h, cls: swx.xray_peak_class };
    }
    if (xrayChart.peakIdx >= 0 && xrayChart.pts[xrayChart.peakIdx]) {
      const f = xrayChart.pts[xrayChart.peakIdx].flux;
      return { flux: f, cls: formatXrayClass(f) };
    }
    return null;
  }, [swx?.xray_peak_6h, swx?.xray_peak_class, xrayChart]);

  const mufSeries = useMemo<Muf24Point[]>(() => {
    if (!swx) return [];
    if (Array.isArray(swx.muf_24h) && swx.muf_24h.length >= 6) {
      return swx.muf_24h;
    }
    return [];
  }, [swx]);

  const mufChart = useMemo(() => {
    const n = mufSeries.length;
    if (n === 0) return { minMuf: 4, maxMuf: 36, line: "", area: "", nightRects: [] as { x: number; w: number }[] };
    const vals = mufSeries.map((p) => p.muf_mhz);
    const maxData = Math.max(...vals, 28);
    const minMuf = 4;
    const maxMuf = Math.max(34, Math.ceil((maxData + 2) / 5) * 5);
    const xAt = (i: number) => MUF_PAD_L + (n <= 1 ? MUF_PLOT_W / 2 : (i / (n - 1)) * MUF_PLOT_W);
    const yAt = (v: number) => MUF_PAD_T + ((maxMuf - clamp(v, minMuf, maxMuf)) / (maxMuf - minMuf)) * MUF_PLOT_H;
    const baseY = MUF_PAD_T + MUF_PLOT_H;
    const line = mufSeries
      .map((p, i) => `${i === 0 ? "M" : "L"}${xAt(i).toFixed(1)},${yAt(p.muf_mhz).toFixed(1)}`)
      .join(" ");
    const area = `${line} L${xAt(n - 1).toFixed(1)},${baseY.toFixed(1)} L${xAt(0).toFixed(1)},${baseY.toFixed(1)} Z`;

    const nightRects: { x: number; w: number }[] = [];
    const halfStep = n > 1 ? MUF_PLOT_W / ((n - 1) * 2) : 0;
    let start: number | null = null;
    for (let i = 0; i < n; i++) {
      const isNight = mufSeries[i].solar_el_deg <= -4;
      if (isNight && start === null) start = i;
      if ((!isNight || i === n - 1) && start !== null) {
        const end = isNight ? i : i - 1;
        const x1 = Math.max(MUF_PAD_L, xAt(start) - (start === 0 ? 0 : halfStep));
        const x2 = Math.min(MUF_W - MUF_PAD_R, xAt(end) + (end === n - 1 ? 0 : halfStep));
        if (x2 > x1) nightRects.push({ x: x1, w: x2 - x1 });
        start = null;
      }
    }
    return { minMuf, maxMuf, line, area, nightRects };
  }, [mufSeries]);

  const stormAlerts = useMemo<StormAlert[]>(() => {
    if (!swx) return [];
    if (Array.isArray(swx.storm_alerts)) return swx.storm_alerts;
    return [];
  }, [swx]);

  const vhfStatus = useMemo<VhfStatus>(() => {
    if (swx?.vhf_status) return swx.vhf_status;
    const kp = swx?.kp ?? 0;
    const active = kp >= 5;
    return {
      six_m_es: "MONITOR 50.313",
      aurora: active ? "ELEVATED" : "QUIET",
      aurora_tone: kp >= 7 ? "err" : active ? "warn" : "ok",
      detail: `QTH ${Math.abs(location.lat).toFixed(0)}°${location.lat >= 0 ? "N" : "S"} · Kp ${kp.toFixed(1)}`,
    };
  }, [swx?.vhf_status, swx?.kp, location.lat]);

  if (!swx && source) {
    return (
      <section className="panel solar-partial">
        <div className="panel-head">Space weather · {location.name}</div>
        <div className="panel-body">
          <h2>{dashboard?.hf_rx_meta ? "Packet summary" : "Propagation forecast unavailable"}</h2>
          <p>Path estimates require current solar flux, Kp and X-ray measurements.
            {dashboard?.hf_rx_meta ? " This packet does not contain an X-ray series." : " Check feed status for details."}</p>
          {source.storm_alerts?.map(a => <p key={a.code} className={`pill ${a.level}`}>{a.title}</p>)}
          <div className="solar-values">
            {[["Solar flux", source.sfi], ["Kp", source.kp], ["X-ray", source.xray_class],
              ["Solar wind · km/s", source.solar_wind_kms], ["Bz · nT", source.imf_bz_nt],
              ["MUF · MHz", source.propagation.muf_mhz]].map(([name, value]) =>
              <div key={name}>{name}<strong>{value ?? "—"}</strong></div>)}
          </div>
          {source.propagation.bands.map(b => <span key={b.band} className={`pill ${b.tone}`}>{b.band} {b.now}</span>)}
        </div>
      </section>
    );
  }
  if (!swx) {
    return (
      <div className="panel" style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
        Loading live NOAA SWPC space weather &amp; ionospheric propagation data…
      </div>
    );
  }

  const hasErrAlert = stormAlerts.some((a) => a.level === "err");
  const hasAnyAlert = stormAlerts.length > 0;
  const xrayClass = swx.xray_class || "—";
  const isInvalidGrid = Boolean(pathResult && "error" in pathResult);
  const validPath = pathResult && !("error" in pathResult) ? pathResult : null;
  const recommendedBand = validPath ? validPath.bestBand : null;
  const bands = swx.propagation.bands;
  const activeBandObj =
    bands.find((b) => b.band === (selectedBand ?? recommendedBand ?? "20m")) || bands[5] || bands[0];

  const safeKpIdx = hoveredKpIdx != null && hoveredKpIdx < kpBars.length ? hoveredKpIdx : null;
  const safeXrayIdx = hoveredXrayIdx != null && hoveredXrayIdx < xrayChart.pts.length ? hoveredXrayIdx : null;
  const safeMufIdx = hoveredMufIdx != null && hoveredMufIdx < mufSeries.length ? hoveredMufIdx : null;
  const hoveredKp = safeKpIdx != null ? kpBars[safeKpIdx] : null;
  const hoveredXray = safeXrayIdx != null ? xrayChart.pts[safeXrayIdx] : null;
  const hoveredMuf = safeMufIdx != null ? mufSeries[safeMufIdx] : null;

  const clientPointToLatLon = (clientX: number, clientY: number) => {
    const svg = mapSvgRef.current;
    if (!svg) return null;
    const ctm = svg.getScreenCTM();
    if (!ctm) return null;
    const pt = svg.createSVGPoint();
    pt.x = clientX;
    pt.y = clientY;
    const local = pt.matrixTransform(ctm.inverse());
    if (local.x < 0 || local.x > MAP_W || local.y < 0 || local.y > MAP_H) return null;
    const lon = clamp((local.x / MAP_W) * 360 - 180, -179.9, 179.9);
    const lat = clamp(90 - (local.y / MAP_H) * 180, -85, 85);
    return { lat, lon, grid: latLonToMaidenhead(lat, lon) };
  };

  const handleMapMove = (e: React.MouseEvent<SVGSVGElement>) => {
    setHoverMapCoord(clientPointToLatLon(e.clientX, e.clientY));
  };

  const handleMapClick = (e: React.MouseEvent<SVGSVGElement>) => {
    const res = clientPointToLatLon(e.clientX, e.clientY);
    if (!res) return;
    setGridInput(res.grid);
  };

  const handleXrayMove = (e: React.MouseEvent<SVGSVGElement>) => {
    if (xrayChart.pts.length === 0) return;
    const svg = e.currentTarget;
    const ctm = svg.getScreenCTM();
    if (!ctm) return;
    const pt = svg.createSVGPoint();
    pt.x = e.clientX;
    pt.y = e.clientY;
    const svgX = pt.matrixTransform(ctm.inverse()).x;
    const frac = clamp((svgX - XRAY_PAD_L) / XRAY_PLOT_W, 0, 1);
    const idx = Math.round(frac * (xrayChart.pts.length - 1));
    setHoveredXrayIdx(clamp(idx, 0, xrayChart.pts.length - 1));
  };

  const handleMufMove = (e: React.MouseEvent<SVGSVGElement>) => {
    if (mufSeries.length === 0) return;
    const svg = e.currentTarget;
    const ctm = svg.getScreenCTM();
    if (!ctm) return;
    const pt = svg.createSVGPoint();
    pt.x = e.clientX;
    pt.y = e.clientY;
    const svgX = pt.matrixTransform(ctm.inverse()).x;
    const frac = clamp((svgX - MUF_PAD_L) / MUF_PLOT_W, 0, 1);
    const idx = Math.round(frac * (mufSeries.length - 1));
    setHoveredMufIdx(clamp(idx, 0, mufSeries.length - 1));
  };

  const mufX = (i: number) =>
    MUF_PAD_L + (mufSeries.length <= 1 ? MUF_PLOT_W / 2 : (i / (mufSeries.length - 1)) * MUF_PLOT_W);
  const mufY = (v: number) =>
    MUF_PAD_T +
    ((mufChart.maxMuf - clamp(v, mufChart.minMuf, mufChart.maxMuf)) /
      Math.max(1, mufChart.maxMuf - mufChart.minMuf)) *
      MUF_PLOT_H;

  const isBzSouth = swx.imf_bz_nt != null && swx.imf_bz_nt <= -5;
  const kpDeltaBadge =
    kpDelta == null
      ? null
      : kpDelta > 0.15
      ? { arrow: "↑", text: `+${kpDelta.toFixed(1)}`, col: kpDelta >= 1 ? "var(--err)" : "var(--warn)" }
      : kpDelta < -0.15
      ? { arrow: "↓", text: `${kpDelta.toFixed(1)}`, col: "var(--ok)" }
      : { arrow: "→", text: "0.0", col: "var(--text-soft)" };

  const activeMeta = BAND_META[activeBandObj.band] || {
    range: `${activeBandObj.freq_mhz} MHz`,
    modes: "CW · FT8 · SSB",
    role: "HF propagation band",
    nvis: false,
  };
  const fof2Safe = Math.max(2.0, swx.propagation.fof2_mhz);
  const skipEstimate =
    activeBandObj.freq_mhz <= fof2Safe * 0.92
      ? fmtDistance(0, units, 0) + " (NVIS)"
      : activeBandObj.freq_mhz > swx.propagation.muf_mhz * 1.05
      ? "Wide / >MUF"
      : "~" + fmtDistance(Math.min(2600, Math.round(360 * (activeBandObj.freq_mhz / fof2Safe))), units, 0);

  const pathFitText = validPath
    ? activeBandObj.freq_mhz <= validPath.pathMufMhz
      ? `+${(validPath.pathMufMhz - activeBandObj.freq_mhz).toFixed(1)} MHz below path MUF${
          activeBandObj.band === validPath.bestBand ? " (BEST FIT)" : ""
        }`
      : `${(activeBandObj.freq_mhz - validPath.pathMufMhz).toFixed(1)} MHz above path MUF`
    : `QTH MUF ${swx.propagation.muf_mhz} MHz`;

  // Clamp SVG markers/labels away from edges
  const qthX = lonToX(location.lon);
  const qthY = latToY(location.lat);
  const qthLblAnchor = qthX > MAP_W - 64 ? "end" : "start";
  const qthLblDx = qthX > MAP_W - 64 ? -8 : 8;
  const qthLblDy = qthY < 20 ? 12 : -7;

  const tgtX = validPath ? lonToX(validPath.targetLon) : 0;
  const tgtY = validPath ? latToY(validPath.targetLat) : 0;
  const tgtLblAnchor = tgtX > MAP_W - 64 ? "end" : "start";
  const tgtLblDx = tgtX > MAP_W - 64 ? -8 : 8;
  const tgtLblDy = tgtY > MAP_H - 18 ? -9 : 13;

  const sunX = lonToX(grayline.subsolar.lon);
  const sunY = latToY(grayline.subsolar.lat);

  const renderKpChart = (expanded = false) => (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        minHeight: 0,
        height: "100%",
        background: "var(--panel-alt)",
        border: "1px solid var(--border)",
        borderRadius: "var(--radius-btn)",
        padding: "3px 5px 2px",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 4,
          fontSize: 9.5,
          fontWeight: 700,
          color: "var(--text-head)",
          letterSpacing: "0.04em",
          marginBottom: 1,
          minHeight: 16,
        }}
      >
        <span style={{ whiteSpace: "nowrap" }}>72H PLANETARY Kp</span>
        {hoveredKp ? (
          <span
            className={`pill ${hoveredKp.kp >= 5 ? "err" : hoveredKp.kp >= 4 ? "warn" : "ok"}`}
            style={{ fontSize: 8.5, padding: "0 4px" }}
          >
            {fmtUtc(hoveredKp.time).slice(5, 16)} · Kp {hoveredKp.kp.toFixed(1)} · {kpToGScale(hoveredKp.kp)}
          </span>
        ) : (
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 8.5, fontWeight: 600, color: "var(--text-soft)" }}>
            <span><span style={{ color: "var(--ok)" }}>■</span> &lt;4</span>
            <span><span style={{ color: "var(--warn)" }}>■</span> 4</span>
            <span><span style={{ color: "var(--err)" }}>■</span> 5+</span>
          </span>
        )}
      </div>
      <div style={{ flex: 1, minHeight: 0 }}>
        {kpBars.length === 0 ? (
          <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 10, color: "var(--text-soft)" }}>
            No Kp history available
          </div>
        ) : (
          <svg
            viewBox={`0 0 ${KP_W} ${KP_H}`}
            preserveAspectRatio="xMidYMid meet"
            style={{ width: "100%", height: "100%", display: "block", cursor: "crosshair" }}
            onMouseLeave={() => setHoveredKpIdx(null)}
          >
            {/* Y-axis ticks */}
            {[0, 2, 4, 5, 6, 7, 9].map((tick) => {
              const y = kpY(tick);
              const isThresh = tick === 5 || tick === 6 || tick === 7;
              const tCol = tick >= 7 ? "var(--err)" : tick === 6 ? "#f97316" : tick === 5 ? "var(--warn)" : "var(--border)";
              return (
                <g key={tick}>
                  <line
                    x1={KP_PAD_L}
                    x2={KP_W - KP_PAD_R}
                    y1={y}
                    y2={y}
                    stroke={isThresh ? tCol : "var(--border)"}
                    strokeWidth={isThresh ? 1 : 0.7}
                    strokeDasharray={isThresh ? "3 2" : "1 3"}
                    opacity={isThresh ? 0.74 : 0.48}
                  />
                  <text
                    x={KP_PAD_L - 4}
                    y={y + 3}
                    textAnchor="end"
                    fontSize="8.5"
                    fontWeight={isThresh ? "700" : "500"}
                    fill={isThresh ? "var(--text-value)" : "var(--text-soft)"}
                  >
                    {tick}
                  </text>
                  {isThresh && (
                    <text
                      x={KP_W - KP_PAD_R + 4}
                      y={y + 3}
                      fontSize="8.5"
                      fontWeight="800"
                      fill={tCol}
                    >
                      {tick === 5 ? "G1" : tick === 6 ? "G2" : "G3"}
                    </text>
                  )}
                </g>
              );
            })}

            {/* Bars */}
            {kpBars.map((bar, idx) => {
              const n = kpBars.length;
              const slotW = KP_PLOT_W / n;
              const barW = Math.max(3, slotW - 2.2);
              const x = KP_PAD_L + idx * slotW + 1.1;
              const val = Math.max(0.15, Math.min(9, bar.kp));
              const y = kpY(val);
              const h = Math.max(2, KP_PAD_T + KP_PLOT_H - y);
              const col = bar.kp >= 6 ? "var(--err)" : bar.kp >= 5 ? "#f97316" : bar.kp >= 4 ? "var(--warn)" : "var(--ok)";
              const isHov = safeKpIdx === idx;
              const timeLbl =
                idx === n - 1
                  ? "NOW"
                  : bar.time
                  ? `${bar.time.slice(11, 13)}Z`
                  : "";
              return (
                <g key={`${bar.time}-${idx}`} onMouseEnter={() => setHoveredKpIdx(idx)}>
                  <rect
                    x={KP_PAD_L + idx * slotW}
                    y={KP_PAD_T}
                    width={slotW}
                    height={KP_PLOT_H + 14}
                    fill={isHov ? "rgba(255,255,255,0.08)" : "transparent"}
                  />
                  <rect
                    x={x}
                    y={y}
                    width={barW}
                    height={h}
                    rx={1.5}
                    fill={col}
                    opacity={safeKpIdx != null && !isHov ? 0.5 : 0.95}
                    stroke={isHov ? "var(--text-value)" : "none"}
                    strokeWidth={1}
                  />
                  {(idx % 6 === 0 || idx === n - 1 || isHov) && (
                    <text
                      x={x + barW / 2}
                      y={KP_H - 6}
                      textAnchor="middle"
                      fontSize="8.5"
                      fontWeight={isHov || idx === n - 1 ? "700" : "500"}
                      fill={isHov ? "var(--text-value)" : idx === n - 1 ? "var(--accent)" : "var(--text-soft)"}
                    >
                      {timeLbl}
                    </text>
                  )}
                  {(isHov || (expanded && idx % 2 === 0)) && (
                    <text
                      x={x + barW / 2}
                      y={Math.max(KP_PAD_T + 7, y - 3)}
                      textAnchor="middle"
                      fontSize="7.5"
                      fontWeight="700"
                      fill="var(--text-value)"
                    >
                      {bar.kp.toFixed(1)}
                    </text>
                  )}
                </g>
              );
            })}
          </svg>
        )}
      </div>
    </div>
  );

  const renderXrayChart = (_expanded = false) => {
    const peakPt = xrayChart.peakIdx >= 0 ? xrayChart.pts[xrayChart.peakIdx] : null;
    const peakX = peakPt ? xrayXForIdx(xrayChart.peakIdx, xrayChart.pts.length) : 0;
    const peakY = peakPt ? xrayYForFlux(peakPt.flux) : 0;
    const strokeCol =
      (xrayPeakInfo?.flux ?? swx.xray_flux) >= 1e-4
        ? "var(--err)"
        : (xrayPeakInfo?.flux ?? swx.xray_flux) >= 1e-5
        ? "var(--warn)"
        : "var(--accent)";

    return (
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          minHeight: 0,
          height: "100%",
          background: "var(--panel-alt)",
          border: "1px solid var(--border)",
          borderRadius: "var(--radius-btn)",
          padding: "3px 5px 2px",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 4,
            fontSize: 9.5,
            fontWeight: 700,
            color: "var(--text-head)",
            letterSpacing: "0.04em",
            marginBottom: 1,
            minHeight: 16,
          }}
        >
          <span style={{ whiteSpace: "nowrap" }}>6H GOES X-RAY (W/m²)</span>
          {hoveredXray ? (
            <span
              className={`pill ${hoveredXray.flux >= 1e-5 ? "err" : hoveredXray.flux >= 1e-6 ? "warn" : "ok"}`}
              style={{ fontSize: 8.5, padding: "0 4px" }}
            >
              {fmtUtc(hoveredXray.time).slice(11, 17)} · {formatXrayClass(hoveredXray.flux)} ({hoveredXray.flux.toExponential(1)})
            </span>
          ) : xrayPeakInfo ? (
            <span
              className={`pill ${xrayPeakInfo.flux >= 1e-5 ? "err" : xrayPeakInfo.flux >= 5e-6 ? "warn" : "info"}`}
              style={{ fontSize: 8.5, padding: "0 4px" }}
            >
              PK {xrayPeakInfo.cls}
            </span>
          ) : (
            <span className="pill info" style={{ fontSize: 8.5, padding: "0 4px" }}>
              {xrayClass}
            </span>
          )}
        </div>
        <div style={{ flex: 1, minHeight: 0 }}>
          <svg
            viewBox={`0 0 ${XRAY_W} ${XRAY_H}`}
            preserveAspectRatio="xMidYMid meet"
            style={{ width: "100%", height: "100%", display: "block", cursor: xrayChart.pts.length ? "crosshair" : "default" }}
            onMouseMove={handleXrayMove}
            onMouseLeave={() => setHoveredXrayIdx(null)}
          >
            <defs>
              <linearGradient id="swxXrayGrad" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={strokeCol} stopOpacity="0.32" />
                <stop offset="100%" stopColor={strokeCol} stopOpacity="0.02" />
              </linearGradient>
            </defs>
            {XRAY_LEVELS.map((lvl) => {
              const y = xrayYForFlux(lvl.val);
              const major = lvl.label === "C" || lvl.label === "M" || lvl.label === "X";
              return (
                <g key={lvl.label}>
                  <line
                    x1={XRAY_PAD_L}
                    x2={XRAY_W - XRAY_PAD_R}
                    y1={y}
                    y2={y}
                    stroke={lvl.col}
                    strokeWidth={major ? 1 : 0.7}
                    opacity={major ? 0.52 : 0.28}
                    strokeDasharray="3 2"
                  />
                  <text
                    x={XRAY_PAD_L - 4}
                    y={y + 3}
                    textAnchor="end"
                    fontSize="8.5"
                    fontWeight="700"
                    fill={lvl.col}
                  >
                    {lvl.label}
                  </text>
                </g>
              );
            })}

            {xrayChart.pts.length === 0 && (
              <text
                x={XRAY_PAD_L + XRAY_PLOT_W / 2}
                y={XRAY_H / 2}
                textAnchor="middle"
                fontSize="10"
                fill="var(--text-soft)"
              >
                No GOES X-Ray flux series available
              </text>
            )}

            {xrayChart.area && <path d={xrayChart.area} fill="url(#swxXrayGrad)" />}
            {xrayChart.path && <path d={xrayChart.path} fill="none" stroke={strokeCol} strokeWidth="2" />}

            {/* Peak callout dot & clamped label */}
            {peakPt && xrayPeakInfo && (
              <g pointerEvents="none">
                <circle cx={peakX} cy={peakY} r={4.5} fill={strokeCol} opacity={0.28} />
                <circle cx={peakX} cy={peakY} r={2.5} fill="var(--text-value)" stroke={strokeCol} strokeWidth="1.2" />
                <text
                  x={peakX > XRAY_W - 72 ? peakX - 6 : peakX < XRAY_PAD_L + 46 ? peakX + 6 : peakX}
                  y={peakY < XRAY_PAD_T + 14 ? peakY + 11 : peakY - 7}
                  textAnchor={peakX > XRAY_W - 72 ? "end" : peakX < XRAY_PAD_L + 46 ? "start" : "middle"}
                  fontSize="8.5"
                  fontWeight="800"
                  fill="var(--text-value)"
                  stroke="var(--panel-alt)"
                  strokeWidth="3"
                  paintOrder="stroke"
                >
                  PK {xrayPeakInfo.cls}
                </text>
              </g>
            )}

            {xrayChart.tickIndices.map((idx) => (
              <text
                key={idx}
                x={xrayXForIdx(idx, xrayChart.pts.length)}
                y={XRAY_H - 6}
                textAnchor={
                  xrayChart.pts.length === 1
                    ? "middle"
                    : idx === 0
                    ? "start"
                    : idx === xrayChart.pts.length - 1
                    ? "end"
                    : "middle"
                }
                fontSize="8"
                fill="var(--text-soft)"
              >
                {fmtUtc(xrayChart.pts[idx].time).slice(11, 17)}
              </text>
            ))}

            {hoveredXray && safeXrayIdx != null && (
              <g pointerEvents="none">
                <line
                  x1={xrayXForIdx(safeXrayIdx, xrayChart.pts.length)}
                  x2={xrayXForIdx(safeXrayIdx, xrayChart.pts.length)}
                  y1={XRAY_PAD_T}
                  y2={XRAY_PAD_T + XRAY_PLOT_H}
                  stroke="var(--warn)"
                  strokeWidth="1"
                  strokeDasharray="3 2"
                />
                <circle
                  cx={xrayXForIdx(safeXrayIdx, xrayChart.pts.length)}
                  cy={xrayYForFlux(hoveredXray.flux)}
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
    );
  };

  const renderMufChart = (_expanded = false) => {
    const nowPt = mufSeries[0];
    return (
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          minHeight: 0,
          height: "100%",
          background: "var(--panel-alt)",
          border: "1px solid var(--border)",
          borderRadius: "var(--radius-btn)",
          padding: "3px 6px 2px",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 6,
            fontSize: 9.5,
            fontWeight: 700,
            color: "var(--text-head)",
            letterSpacing: "0.04em",
            marginBottom: 1,
            minHeight: 16,
          }}
        >
          <span style={{ whiteSpace: "nowrap" }}>
            24H QTH MUF(3000) &amp; BAND OPENING CURVE ({location.grid})
          </span>
          {hoveredMuf ? (
            <span className="pill info" style={{ fontSize: 8.5, padding: "0 5px" }}>
              +{hoveredMuf.offset_h}h ({String(hoveredMuf.utc_hour).padStart(2, "0")}Z) · MUF {hoveredMuf.muf_mhz.toFixed(1)} MHz · foF2 {hoveredMuf.fof2_mhz.toFixed(1)} · El {hoveredMuf.solar_el_deg}° · Top {highestOpenBandLabel(hoveredMuf.muf_mhz)}
            </span>
          ) : (
            <span style={{ fontSize: 8.5, color: "var(--text-soft)", fontWeight: 600, whiteSpace: "nowrap" }}>
              NOW {nowPt ? `${nowPt.muf_mhz.toFixed(1)} MHz` : "—"} · NIGHT SHADED
            </span>
          )}
        </div>
        <div style={{ flex: 1, minHeight: 0 }}>
          <svg
            viewBox={`0 0 ${MUF_W} ${MUF_H}`}
            preserveAspectRatio="xMidYMid meet"
            style={{ width: "100%", height: "100%", display: "block", cursor: mufSeries.length ? "crosshair" : "default" }}
            onMouseMove={handleMufMove}
            onMouseLeave={() => setHoveredMufIdx(null)}
          >
            <defs>
              <linearGradient id="swxMufGrad" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--ok)" stopOpacity="0.30" />
                <stop offset="100%" stopColor="var(--ok)" stopOpacity="0.02" />
              </linearGradient>
            </defs>

            {/* Night background shading (strictly inside plot bounds) */}
            {mufChart.nightRects.map((r, i) => (
              <rect
                key={i}
                x={r.x}
                y={MUF_PAD_T}
                width={r.w}
                height={MUF_PLOT_H}
                fill="rgba(2, 6, 20, 0.42)"
              />
            ))}

            {/* Plot frame border */}
            <rect
              x={MUF_PAD_L}
              y={MUF_PAD_T}
              width={MUF_PLOT_W}
              height={MUF_PLOT_H}
              fill="none"
              stroke="var(--border)"
              strokeWidth="0.7"
              opacity={0.7}
            />

            {/* MHz top axis unit */}
            <text x={MUF_PAD_L - 4} y={MUF_PAD_T - 4} textAnchor="end" fontSize="8" fontWeight="700" fill="var(--text-soft)">
              MHz
            </text>

            {/* Band opening reference lines */}
            {MUF_BAND_REFS.map((ref) => {
              if (ref.mhz > mufChart.maxMuf || ref.mhz < mufChart.minMuf) return null;
              const y = mufY(ref.mhz);
              return (
                <g key={ref.band}>
                  <line
                    x1={MUF_PAD_L}
                    x2={MUF_W - MUF_PAD_R}
                    y1={y}
                    y2={y}
                    stroke={ref.col}
                    strokeWidth="0.9"
                    strokeDasharray="4 3"
                    opacity={0.62}
                  />
                  <text
                    x={MUF_PAD_L - 4}
                    y={y + 3}
                    textAnchor="end"
                    fontSize="8.5"
                    fontWeight="600"
                    fill="var(--text-soft)"
                  >
                    {ref.mhz}
                  </text>
                  <text
                    x={MUF_W - MUF_PAD_R + 5}
                    y={y + 3}
                    fontSize="9"
                    fontWeight="800"
                    fill={ref.col}
                  >
                    {ref.band}
                  </text>
                </g>
              );
            })}

            {/* Area & Curve */}
            {mufChart.area && <path d={mufChart.area} fill="url(#swxMufGrad)" />}
            {mufChart.line && <path d={mufChart.line} fill="none" stroke="var(--ok)" strokeWidth="2.2" />}

            {/* NOW marker */}
            {nowPt && (
              <g pointerEvents="none">
                <line
                  x1={mufX(0)}
                  x2={mufX(0)}
                  y1={MUF_PAD_T}
                  y2={MUF_PAD_T + MUF_PLOT_H}
                  stroke="var(--accent)"
                  strokeWidth="1.4"
                  opacity={0.9}
                />
                <circle
                  cx={mufX(0)}
                  cy={mufY(nowPt.muf_mhz)}
                  r={4}
                  fill="var(--accent)"
                  stroke="var(--bg)"
                  strokeWidth="1.2"
                />
                <rect
                  x={mufX(0) + 4}
                  y={MUF_PAD_T + 1}
                  width={26}
                  height={11}
                  rx={2}
                  fill="var(--sel-bg)"
                  stroke="var(--accent)"
                  strokeWidth="0.7"
                />
                <text
                  x={mufX(0) + 17}
                  y={MUF_PAD_T + 9}
                  textAnchor="middle"
                  fontSize="7.5"
                  fontWeight="800"
                  fill="var(--text-value)"
                >
                  NOW
                </text>
              </g>
            )}

            {/* X-axis UTC hour ticks */}
            {mufSeries.map((pt, i) => {
              if (i % 3 !== 0 && i !== mufSeries.length - 1) return null;
              return (
                <text
                  key={pt.offset_h}
                  x={mufX(i)}
                  y={MUF_H - 6}
                  textAnchor={i === 0 ? "start" : i === mufSeries.length - 1 ? "end" : "middle"}
                  fontSize="8.5"
                  fill={i === 0 ? "var(--accent)" : "var(--text-soft)"}
                  fontWeight={i === 0 ? "700" : "500"}
                >
                  {String(pt.utc_hour).padStart(2, "0")}Z
                </text>
              );
            })}

            {/* Hover crosshair */}
            {hoveredMuf && safeMufIdx != null && (
              <g pointerEvents="none">
                <line
                  x1={mufX(safeMufIdx)}
                  x2={mufX(safeMufIdx)}
                  y1={MUF_PAD_T}
                  y2={MUF_PAD_T + MUF_PLOT_H}
                  stroke="var(--warn)"
                  strokeWidth="1"
                  strokeDasharray="3 2"
                />
                <circle
                  cx={mufX(safeMufIdx)}
                  cy={mufY(hoveredMuf.muf_mhz)}
                  r={3.5}
                  fill="var(--warn)"
                  stroke="var(--bg)"
                  strokeWidth="1.2"
                />
              </g>
            )}
          </svg>
        </div>
      </div>
    );
  };

  return (
    <div
      style={{
        display: "grid",
        gridTemplateRows: "auto auto minmax(0, 1fr) auto",
        gap: 6,
        flex: 1,
        minHeight: 0,
        overflow: "hidden",
      }}
    >
      {/* 1. Active Space Weather Status / Alert Banner */}
      <div
        style={{
          position: "relative",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          padding: "4px 9px",
          borderRadius: "var(--radius)",
          border: `1px solid ${hasErrAlert ? "var(--err)" : hasAnyAlert ? "var(--warn)" : "var(--ok)"}`,
          background: hasErrAlert ? "var(--err-bg)" : hasAnyAlert ? "var(--warn-bg)" : "var(--ok-bg)",
          minHeight: 26,
          flexShrink: 0,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, flex: 1, overflow: "hidden" }}>
          {hasErrAlert ? (
            <ShieldAlert size={13} color="#ffd0cc" style={{ flexShrink: 0 }} />
          ) : hasAnyAlert ? (
            <AlertTriangle size={13} color="var(--warn)" style={{ flexShrink: 0 }} />
          ) : (
            <ShieldCheck size={13} color="var(--ok)" style={{ flexShrink: 0 }} />
          )}

          {hasAnyAlert ? (
            <>
              <span
                style={{
                  fontSize: 10,
                  fontWeight: 800,
                  letterSpacing: "0.05em",
                  color: hasErrAlert ? "#ffe2df" : "var(--warn)",
                  whiteSpace: "nowrap",
                  flexShrink: 0,
                }}
              >
                {stormAlerts.length} ACTIVE {stormAlerts.length === 1 ? "ALERT" : "ALERTS"}
              </span>
              <div style={{ display: "flex", alignItems: "center", gap: 5, minWidth: 0, overflow: "hidden" }}>
                {stormAlerts.slice(0, 4).map((a) => (
                  <button
                    key={a.code}
                    type="button"
                    onClick={() => setShowAlertsDetail((v) => !v)}
                    title={a.detail}
                    className={`pill ${a.level === "err" ? "err" : "warn"}`}
                    style={{
                      cursor: "pointer",
                      fontSize: 9,
                      padding: "1px 6px",
                      maxWidth: 230,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                    }}
                  >
                    {a.level === "err" ? "✕" : "▲"} {a.title}
                  </button>
                ))}
                {stormAlerts.length > 4 && (
                  <button
                    type="button"
                    className="pill warn"
                    onClick={() => setShowAlertsDetail((v) => !v)}
                    style={{ cursor: "pointer", fontSize: 9, padding: "1px 5px" }}
                  >
                    +{stormAlerts.length - 4} more
                  </button>
                )}
              </div>
            </>
          ) : (
            <span
              style={{
                fontSize: 10.5,
                fontWeight: 700,
                letterSpacing: "0.05em",
                color: "var(--ok)",
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
              }}
            >
              SOLAR ACTIVITY
              <span style={{ fontWeight: 500, color: "var(--text-value)", marginLeft: 8, opacity: 0.9 }}>
                {swx.scales.R} · {swx.scales.S} · {swx.scales.G}
              </span>
            </span>
          )}
        </div>

        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            flexShrink: 0,
            fontSize: 10,
            fontWeight: 700,
            color: hasErrAlert ? "#ffe2df" : "var(--text-value)",
            letterSpacing: "0.03em",
            whiteSpace: "nowrap",
          }}
        >
          <span>{fmtUpdatedBanner(swx.fetched_at ?? undefined, nowMs)}</span>
        </div>

        {showAlertsDetail && hasAnyAlert && (
          <div
            style={{
              position: "absolute",
              top: "calc(100% + 4px)",
              left: 0,
              right: 0,
              zIndex: 40,
              background: "var(--panel)",
              border: `1px solid ${hasErrAlert ? "var(--err)" : "var(--warn)"}`,
              borderRadius: "var(--radius)",
              padding: "7px 10px",
              boxShadow: "0 12px 30px rgba(0,0,0,0.7)",
              display: "flex",
              flexDirection: "column",
              gap: 5,
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span style={{ fontSize: 10, fontWeight: 800, color: "var(--text-value)", letterSpacing: "0.05em" }}>
                ACTIVE SPACE WEATHER ALERTS
              </span>
              <button
                type="button"
                className="bracket-btn"
                onClick={() => setShowAlertsDetail(false)}
                style={{ fontSize: 9.5, padding: "1px 6px" }}
              >
                CLOSE
              </button>
            </div>
            {stormAlerts.map((a) => (
              <div
                key={a.code}
                style={{
                  display: "flex",
                  alignItems: "baseline",
                  gap: 8,
                  fontSize: 10.5,
                  borderTop: "1px solid var(--border)",
                  paddingTop: 4,
                }}
              >
                <span className={`pill ${a.level === "err" ? "err" : "warn"}`} style={{ flexShrink: 0 }}>
                  {a.code}
                </span>
                <div style={{ minWidth: 0 }}>
                  <strong style={{ color: "var(--text-value)" }}>{a.title}</strong>
                  <span style={{ color: "var(--text-soft)", marginLeft: 8 }}>{a.detail}</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 2. Grouped KPI Strip: SOLAR | GEOMAGNETIC | IONOSPHERE */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 6, flexShrink: 0 }}>
        {/* SOLAR */}
        <div
          className="panel"
          style={{ padding: "3px 7px 5px", borderTop: "2px solid var(--accent)" }}
        >
          <div style={{ fontSize: 8.5, fontWeight: 800, letterSpacing: "0.09em", color: "var(--accent)", marginBottom: 2 }}>
            SOLAR
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 9, fontWeight: 700, color: "var(--text-soft)" }} title="10.7 cm Solar Radio Flux (drives F2-layer ionization)">
                SFI 10.7cm
              </div>
              <div style={{ display: "flex", alignItems: "baseline", gap: 5, whiteSpace: "nowrap" }}>
                <span style={{ fontSize: 17, fontWeight: 700, color: "var(--text-value)", lineHeight: 1.15 }}>
                  {swx.sfi}
                </span>
                <span style={{ fontSize: 9.5, color: "var(--text-soft)" }}>sfu</span>
              </div>
              <div style={{ fontSize: 9.5, color: "var(--text-soft)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }} title="Observed Sunspot Number">
                SSN {swx.sunspots ?? "—"}
              </div>
            </div>
            <div style={{ minWidth: 0, borderLeft: "1px solid var(--border)", paddingLeft: 8 }}>
              <div style={{ fontSize: 9, fontWeight: 700, color: "var(--text-soft)" }} title="GOES Primary 0.1–0.8 nm X-ray Flux (W/m²)">
                GOES X-RAY
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 6, whiteSpace: "nowrap" }}>
                <span
                  style={{
                    fontSize: 17,
                    fontWeight: 700,
                    lineHeight: 1.15,
                    color: xrayClass.startsWith("X")
                      ? "#ffd0cc"
                      : xrayClass.startsWith("M")
                      ? "var(--warn)"
                      : "var(--ok)",
                  }}
                >
                  {xrayClass}
                </span>
                {xrayPeakInfo && (
                  <span
                    className={`pill ${
                      xrayPeakInfo.flux >= 1e-4 ? "err" : xrayPeakInfo.flux >= 1e-5 ? "warn" : "info"
                    }`}
                    style={{ fontSize: 8.5, padding: "0 4px" }}
                    title={`6h Peak Flux: ${xrayPeakInfo.flux.toExponential(2)} W/m²`}
                  >
                    6h {xrayPeakInfo.cls}
                  </span>
                )}
              </div>
              <div style={{ fontSize: 9.5, color: "var(--text-soft)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {swx.xray_state} · {swx.scales.R}
              </div>
            </div>
          </div>
        </div>

        {/* GEOMAGNETIC */}
        <div
          className="panel"
          style={{
            padding: "3px 7px 5px",
            borderTop: `2px solid ${swx.kp >= 5 ? "var(--err)" : swx.kp >= 4 || isBzSouth ? "var(--warn)" : "var(--ok)"}`,
          }}
        >
          <div
            style={{
              fontSize: 8.5,
              fontWeight: 800,
              letterSpacing: "0.09em",
              color: swx.kp >= 5 ? "#ffd0cc" : swx.kp >= 4 ? "var(--warn)" : "var(--ok)",
              marginBottom: 2,
            }}
          >
            GEOMAGNETIC
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1.15fr", gap: 8 }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 9, fontWeight: 700, color: "var(--text-soft)" }} title="Planetary geomagnetic disturbance index (0 quiet – 9 extreme)">
                PLANETARY Kp
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 6, whiteSpace: "nowrap" }}>
                <span
                  style={{
                    fontSize: 17,
                    fontWeight: 700,
                    lineHeight: 1.15,
                    color: swx.kp >= 5 ? "#ffd0cc" : swx.kp >= 4 ? "var(--warn)" : "var(--ok)",
                  }}
                >
                  Kp {swx.kp}
                </span>
                {kpDeltaBadge && (
                  <span
                    style={{
                      fontSize: 9,
                      fontWeight: 800,
                      color: kpDeltaBadge.col,
                      padding: "0 3px",
                      borderRadius: 2,
                      background: "var(--bar)",
                      border: "1px solid var(--border)",
                    }}
                    title="3-hour Kp change vs previous bin"
                  >
                    {kpDeltaBadge.arrow} {kpDeltaBadge.text}
                  </span>
                )}
              </div>
              <div style={{ fontSize: 9.5, color: "var(--text-soft)", whiteSpace: "nowrap" }} title="Daily/running geomagnetic A-index & NOAA G-scale">
                A-Idx {swx.a_index ?? "—"} · {swx.scales.G}
              </div>
            </div>
            <div style={{ minWidth: 0, borderLeft: "1px solid var(--border)", paddingLeft: 8 }}>
              <div style={{ fontSize: 9, fontWeight: 700, color: "var(--text-soft)" }} title="Solar wind speed & Interplanetary Magnetic Field (Bt total, Bz north/south)">
                SOLAR WIND / IMF
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 6, whiteSpace: "nowrap" }}>
                <span
                  style={{
                    fontSize: 17,
                    fontWeight: 700,
                    lineHeight: 1.15,
                    color:
                      swx.solar_wind_kms != null && swx.solar_wind_kms >= 550
                        ? "var(--warn)"
                        : "var(--text-value)",
                  }}
                >
                  {swx.solar_wind_kms ?? "—"}
                </span>
                <span style={{ fontSize: 9, color: "var(--text-soft)" }}>km/s</span>
                {isBzSouth && (
                  <span className="pill warn" style={{ fontSize: 7.5, padding: "0 4px" }}>
                    ↓ SOUTH Bz
                  </span>
                )}
              </div>
              <div
                style={{
                  fontSize: 9.5,
                  color: isBzSouth ? "var(--warn)" : "var(--text-soft)",
                  fontWeight: isBzSouth ? 700 : 400,
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
              >
                Bt {swx.imf_bt_nt ?? "—"} · Bz {swx.imf_bz_nt ?? "—"} nT
              </div>
            </div>
          </div>
        </div>

        {/* IONOSPHERE */}
        <div
          className="panel"
          style={{ padding: "3px 7px 5px", borderTop: "2px solid var(--accent-soft)" }}
        >
          <div style={{ fontSize: 8.5, fontWeight: 800, letterSpacing: "0.09em", color: "var(--accent-soft)", marginBottom: 2 }}>
            IONOSPHERE · {location.grid}
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 9, fontWeight: 700, color: "var(--text-soft)" }} title="Maximum Usable Frequency for a 3,000 km F2 hop at QTH">
                MUF(3000)
              </div>
              <div style={{ display: "flex", alignItems: "baseline", gap: 4, whiteSpace: "nowrap" }}>
                <span style={{ fontSize: 17, fontWeight: 700, color: "var(--ok)", lineHeight: 1.15 }}>
                  {swx.propagation.muf_mhz}
                </span>
                <span style={{ fontSize: 9.5, color: "var(--text-soft)" }}>MHz</span>
              </div>
              <div style={{ fontSize: 9.5, color: "var(--text-soft)", whiteSpace: "nowrap" }} title="F2-layer vertical critical frequency (overhead NVIS ceiling)">
                foF2 {swx.propagation.fof2_mhz} MHz
              </div>
            </div>
            <div style={{ minWidth: 0, borderLeft: "1px solid var(--border)", paddingLeft: 8 }}>
              <div style={{ fontSize: 9, fontWeight: 700, color: "var(--text-soft)" }} title="Sun angle above/below horizon at QTH">
                SOLAR ELEV
              </div>
              <div style={{ display: "flex", alignItems: "baseline", gap: 4, whiteSpace: "nowrap" }}>
                <span
                  style={{
                    fontSize: 17,
                    fontWeight: 700,
                    lineHeight: 1.15,
                    color: swx.propagation.is_grayline ? "var(--warn)" : "var(--accent)",
                  }}
                >
                  {swx.propagation.solar_elevation_deg}°
                </span>
              </div>
              <div style={{ fontSize: 9.5, color: swx.propagation.is_grayline ? "var(--warn)" : "var(--text-soft)", fontWeight: swx.propagation.is_grayline ? 700 : 400, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {swx.propagation.is_grayline
                  ? "GRAYLINE ACTIVE"
                  : swx.propagation.is_day
                  ? "SUNLIT D-LAYER"
                  : "NIGHT F-LAYER"}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* 3. Main Split Stage: World Grayline Map (Left) + Unified 3-Chart Console (Right) */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "minmax(0, 1.08fr) minmax(0, 1fr)",
          gap: 6,
          minHeight: 0,
          overflow: "hidden",
        }}
      >
        {/* Flagship Panel: Interactive World Grayline & Great-Circle DX Map */}
        <div className="panel" style={{ minWidth: 0 }}>
          <div className="panel-head" style={{ padding: "4px 8px", flexWrap: "nowrap" }}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 5, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              <Globe2 size={12} color="var(--accent)" />
              WORLD GRAYLINE &amp; DX PATH
            </span>
            <span style={{ fontSize: 9.5, color: "var(--text-soft)", whiteSpace: "nowrap", flexShrink: 0 }}>
              {hoverMapCoord
                ? `${Math.abs(hoverMapCoord.lat).toFixed(1)}°${hoverMapCoord.lat >= 0 ? "N" : "S"} ${Math.abs(hoverMapCoord.lon).toFixed(1)}°${hoverMapCoord.lon >= 0 ? "E" : "W"} · ${hoverMapCoord.grid}`
                : "CLICK MAP TO SET DX"}
            </span>
          </div>

          <div
            className="panel-body tight"
            style={{ display: "flex", flexDirection: "column", gap: 4, minHeight: 0, overflow: "hidden" }}
          >
            {/* Path Advisor Preset Bar */}
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 6,
                flexShrink: 0,
                flexWrap: "nowrap",
                overflow: "hidden",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 3, minWidth: 0, overflow: "hidden" }}>
                <Compass size={11} color="var(--text-soft)" style={{ flexShrink: 0 }} />
                {DX_PRESETS.map((p) => {
                  const active = gridInput.trim() === "" && selectedPresetId === p.id;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      className={`bracket-btn ${active ? "active" : ""}`}
                      style={{ fontSize: 9, padding: "1px 5px" }}
                      title={p.label}
                      onClick={() => {
                        setSelectedPresetId(p.id);
                        setGridInput("");
                      }}
                    >
                      {p.short}
                    </button>
                  );
                })}
              </div>
              <div style={{ display: "inline-flex", alignItems: "center", gap: 3, flexShrink: 0 }}>
                <input
                  className={`input-field ${isInvalidGrid ? "invalid" : ""}`}
                  style={{ width: 92, padding: "1px 5px", fontSize: 9.5, height: 19 }}
                  placeholder="Grid FN42"
                  value={gridInput}
                  maxLength={6}
                  autoComplete="off"
                  spellCheck={false}
                  aria-invalid={isInvalidGrid}
                  aria-label="Target Maidenhead grid locator"
                  onChange={(e) => setGridInput(e.target.value)}
                  title="Enter 4- or 6-char Maidenhead locator, or click anywhere on the world map"
                />
                {gridInput.length > 0 && (
                  <button
                    type="button"
                    className="bracket-btn"
                    style={{ padding: "1px 4px", height: 19, display: "inline-flex", alignItems: "center" }}
                    onClick={() => setGridInput("")}
                    title="Clear custom grid"
                    aria-label="Clear custom grid"
                  >
                    <X size={10} />
                  </button>
                )}
              </div>
            </div>

            {/* Interactive Equirectangular World Grayline SVG */}
            <div
              style={{
                position: "relative",
                flex: 1,
                minHeight: 0,
                background: "color-mix(in srgb, var(--bg) 92%, var(--accent) 8%)",
                border: "1px solid var(--border)",
                borderRadius: "var(--radius-btn)",
                overflow: "hidden",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <svg
                ref={mapSvgRef}
                viewBox={`0 0 ${MAP_W} ${MAP_H}`}
                preserveAspectRatio="xMidYMid meet"
                style={{ width: "100%", height: "100%", display: "block", cursor: "crosshair" }}
                onMouseMove={handleMapMove}
                onMouseLeave={() => setHoverMapCoord(null)}
                onClick={handleMapClick}
                role="img"
                aria-label="Interactive world grayline and great-circle DX map"
              >
                <defs>
                  <radialGradient id="swxSunGlow" cx="50%" cy="50%" r="50%">
                    <stop offset="0%" stopColor="#fde047" stopOpacity="0.85" />
                    <stop offset="50%" stopColor="#f59e0b" stopOpacity="0.28" />
                    <stop offset="100%" stopColor="#f59e0b" stopOpacity="0" />
                  </radialGradient>
                  <radialGradient id="swxQthGlow" cx="50%" cy="50%" r="50%">
                    <stop offset="0%" stopColor="#3fb950" stopOpacity="0.9" />
                    <stop offset="100%" stopColor="#3fb950" stopOpacity="0" />
                  </radialGradient>
                  <clipPath id="swxMapClip">
                    <rect x={0} y={0} width={MAP_W} height={MAP_H} />
                  </clipPath>
                </defs>

                <g clipPath="url(#swxMapClip)">
                  {/* Ocean backdrop (brighter daylit sea so night shadow reads unmistakably) */}
                  <rect x={0} y={0} width={MAP_W} height={MAP_H} fill="#0f2842" />

                  {/* Subtle lat/lon graticule */}
                  {[-120, -60, 0, 60, 120].map((lon) => (
                    <line
                      key={`lon-${lon}`}
                      x1={lonToX(lon)}
                      y1={0}
                      x2={lonToX(lon)}
                      y2={MAP_H}
                      stroke={lon === 0 ? "#3f6082" : "#1f3c5c"}
                      strokeWidth={lon === 0 ? 0.9 : 0.6}
                    />
                  ))}
                  {[-60, -30, 0, 30, 60].map((lat) => (
                    <line
                      key={`lat-${lat}`}
                      x1={0}
                      y1={latToY(lat)}
                      x2={MAP_W}
                      y2={latToY(lat)}
                      stroke={lat === 0 ? "#3f6082" : "#1f3c5c"}
                      strokeWidth={lat === 0 ? 0.95 : 0.6}
                      strokeDasharray={Math.abs(lat) === 60 ? "3 3" : undefined}
                    />
                  ))}

                  {/* World continents */}
                  {CONTINENT_PATHS.map((d, i) => (
                    <path
                      key={i}
                      d={d}
                      fill="#2c4b69"
                      stroke="#5e87ad"
                      strokeWidth="0.7"
                      strokeLinejoin="round"
                    />
                  ))}

                  {/* Night shadow polygon */}
                  {graylinePaths.nightD && (
                    <path d={graylinePaths.nightD} fill="rgba(2, 5, 16, 0.68)" pointerEvents="none" />
                  )}

                  {/* Solar terminator twilight glow + crisp curve (pale gold, distinct from LP orange) */}
                  {graylinePaths.termD && (
                    <g pointerEvents="none">
                      <path
                        d={graylinePaths.termD}
                        fill="none"
                        stroke="#fde68a"
                        strokeWidth="4.6"
                        opacity="0.18"
                      />
                      <path
                        d={graylinePaths.termD}
                        fill="none"
                        stroke="#fde047"
                        strokeWidth="1.1"
                        opacity="0.82"
                      />
                    </g>
                  )}

                  {/* Reference beacon dots */}
                  {DX_PRESETS.map((p) => {
                    const isSel = gridInput.trim() === "" && selectedPresetId === p.id;
                    return (
                      <g
                        key={p.id}
                        style={{ cursor: "pointer" }}
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedPresetId(p.id);
                          setGridInput("");
                        }}
                      >
                        <circle
                          cx={lonToX(p.lon)}
                          cy={latToY(p.lat)}
                          r={isSel ? 5 : 3.2}
                          fill={isSel ? "transparent" : "rgba(154,168,184,0.45)"}
                          stroke={isSel ? "none" : "#cbd5e1"}
                          strokeWidth="0.5"
                        >
                          <title>{`${p.label} (${latLonToMaidenhead(p.lat, p.lon)})`}</title>
                        </circle>
                      </g>
                    );
                  })}

                  {/* Great-circle Long Path (dashed orange) */}
                  {arcs?.lpPath && (
                    <g pointerEvents="none">
                      <path
                        d={arcs.lpPath}
                        fill="none"
                        stroke="#040912"
                        strokeWidth="3.4"
                        opacity={0.78}
                      />
                      <path
                        d={arcs.lpPath}
                        fill="none"
                        stroke="#fb923c"
                        strokeWidth="1.6"
                        strokeDasharray="6 4"
                        opacity={0.96}
                      />
                    </g>
                  )}

                  {/* Great-circle Short Path (solid cyan) */}
                  {arcs?.spPath && (
                    <g pointerEvents="none">
                      <path
                        d={arcs.spPath}
                        fill="none"
                        stroke="#050b14"
                        strokeWidth="4"
                        opacity={0.78}
                      />
                      <path
                        d={arcs.spPath}
                        fill="none"
                        stroke="#38bdf8"
                        strokeWidth="2.1"
                      />
                    </g>
                  )}

                  {/* Short Path midpoint marker */}
                  {arcs && validPath && (
                    <g pointerEvents="none">
                      <polygon
                        points={`${lonToX(arcs.midLon)},${latToY(arcs.midLat) - 4.5} ${lonToX(arcs.midLon) + 4.5},${latToY(arcs.midLat)} ${lonToX(arcs.midLon)},${latToY(arcs.midLat) + 4.5} ${lonToX(arcs.midLon) - 4.5},${latToY(arcs.midLat)}`}
                        fill="#08111c"
                        stroke="#38bdf8"
                        strokeWidth="1.3"
                      >
                        <title>{`Midpoint · El ${validPath.midElDeg.toFixed(0)}° (${validPath.midElDeg > -4 ? "Day" : "Night"})`}</title>
                      </polygon>
                    </g>
                  )}

                  {/* Subsolar Sun icon */}
                  <g transform={`translate(${sunX.toFixed(1)}, ${sunY.toFixed(1)})`} pointerEvents="none">
                    <circle r={15} fill="url(#swxSunGlow)" />
                    {[0, 45, 90, 135, 180, 225, 270, 315].map((deg) => (
                      <line
                        key={deg}
                        x1={Math.cos(deg * DEG) * 5.2}
                        y1={Math.sin(deg * DEG) * 5.2}
                        x2={Math.cos(deg * DEG) * 8.2}
                        y2={Math.sin(deg * DEG) * 8.2}
                        stroke="#fde047"
                        strokeWidth="1.1"
                        strokeLinecap="round"
                      />
                    ))}
                    <circle r={3.8} fill="#fde047" stroke="#f59e0b" strokeWidth="0.9">
                      <title>{`Subsolar Point: ${grayline.subsolar.lat.toFixed(1)}°, ${grayline.subsolar.lon.toFixed(1)}°`}</title>
                    </circle>
                  </g>

                  {/* DX Target Marker */}
                  {validPath && (
                    <g transform={`translate(${tgtX.toFixed(1)}, ${tgtY.toFixed(1)})`} pointerEvents="none">
                      <circle r={7} fill="none" stroke="#38bdf8" strokeWidth="1.2" opacity={0.75} />
                      <line x1={-9} y1={0} x2={-4} y2={0} stroke="#38bdf8" strokeWidth="1" />
                      <line x1={4} y1={0} x2={9} y2={0} stroke="#38bdf8" strokeWidth="1" />
                      <line x1={0} y1={-9} x2={0} y2={-4} stroke="#38bdf8" strokeWidth="1" />
                      <line x1={0} y1={4} x2={0} y2={9} stroke="#38bdf8" strokeWidth="1" />
                      <circle r={2.8} fill="#38bdf8" stroke="#08111c" strokeWidth="0.9" />
                      <text
                        x={tgtLblDx}
                        y={tgtLblDy}
                        textAnchor={tgtLblAnchor}
                        fontSize="10"
                        fontWeight="800"
                        fill="#7dd3fc"
                        stroke="#060c14"
                        strokeWidth="2.8"
                        paintOrder="stroke"
                      >
                        {validPath.targetLabel}
                      </text>
                    </g>
                  )}

                  {/* Glowing QTH Marker */}
                  <g transform={`translate(${qthX.toFixed(1)}, ${qthY.toFixed(1)})`} pointerEvents="none">
                    <circle r={12} fill="url(#swxQthGlow)" />
                    <circle r={5.5} fill="none" stroke="#3fb950" strokeWidth="1.4" opacity={0.9} />
                    <circle r={3} fill="#eef4fa" stroke="#3fb950" strokeWidth="1.3" />
                    <text
                      x={qthLblDx}
                      y={qthLblDy}
                      textAnchor={qthLblAnchor}
                      fontSize="10"
                      fontWeight="800"
                      fill="#86efac"
                      stroke="#060c14"
                      strokeWidth="2.8"
                      paintOrder="stroke"
                    >
                      QTH {location.grid}
                    </text>
                  </g>

                  {/* Edge degree tick labels */}
                  {[-120, -60, 0, 60, 120].map((lon) => (
                    <text
                      key={`lx-${lon}`}
                      x={lonToX(lon)}
                      y={MAP_H - 5}
                      textAnchor="middle"
                      fontSize="8.5"
                      fontWeight="600"
                      fill="#cbd5e1"
                      stroke="#060c14"
                      strokeWidth="2.4"
                      paintOrder="stroke"
                    >
                      {lon === 0 ? "0°" : lon > 0 ? `${lon}°E` : `${Math.abs(lon)}°W`}
                    </text>
                  ))}
                  {[-60, 0, 60].map((lat) => (
                    <text
                      key={`ly-${lat}`}
                      x={5}
                      y={latToY(lat) - 3}
                      fontSize="8.5"
                      fontWeight="600"
                      fill="#cbd5e1"
                      stroke="#060c14"
                      strokeWidth="2.4"
                      paintOrder="stroke"
                    >
                      {lat === 0 ? "EQ" : lat > 0 ? `${lat}°N` : `${Math.abs(lat)}°S`}
                    </text>
                  ))}
                </g>

                <rect x={0.5} y={0.5} width={MAP_W - 1} height={MAP_H - 1} fill="none" stroke="#3f6082" strokeWidth="1" />
              </svg>

              {/* Subtle floating legend */}
              <div
                style={{
                  position: "absolute",
                  left: 6,
                  bottom: 6,
                  display: "flex",
                  alignItems: "center",
                  gap: 7,
                  padding: "2px 6px",
                  borderRadius: 3,
                  background: "rgba(6, 12, 22, 0.88)",
                  border: "1px solid var(--border)",
                  fontSize: 8.5,
                  color: "var(--text-value)",
                  pointerEvents: "none",
                }}
              >
                <span><strong style={{ color: "#38bdf8" }}>━</strong> SP</span>
                <span><strong style={{ color: "#fb923c" }}>╌</strong> LP</span>
                <span><strong style={{ color: "#fde047" }}>~</strong> TERM</span>
                <span><strong style={{ color: "#38bdf8" }}>◇</strong> MID</span>
                <span><strong style={{ color: "#3fb950" }}>●</strong> QTH</span>
                <span><strong style={{ color: "#fde047" }}>☀</strong> SUN</span>
              </div>
            </div>

            {/* Compact Path Telemetry Footer */}
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 6,
                padding: "3px 6px",
                background: "var(--bar)",
                border: "1px solid var(--border)",
                borderRadius: "var(--radius-btn)",
                fontSize: 9.5,
                flexShrink: 0,
                overflow: "hidden",
                whiteSpace: "nowrap",
              }}
            >
              {pathResult && "error" in pathResult ? (
                <span style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "#ffd0cc", fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis" }}>
                  <AlertCircle size={11} />
                  {pathResult.error}
                </span>
              ) : (
                validPath && (
                  <>
                    <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0, overflow: "hidden" }}>
                      <span style={{ color: "var(--text-value)", fontWeight: 700 }}>
                        {location.grid}→{validPath.targetGrid}
                      </span>
                      <span style={{ color: "var(--text-soft)" }}>
                        {fmtDistance(validPath.distKm, units, 0)}
                      </span>
                      <span style={{ color: "#7dd3fc", fontWeight: 700 }}>
                        SP {Math.round(validPath.spDeg).toString().padStart(3, "0")}°
                      </span>
                      <span style={{ color: "var(--warn)", fontWeight: 700 }}>
                        LP {Math.round(validPath.lpDeg).toString().padStart(3, "0")}°
                      </span>
                      <span style={{ color: "var(--text-soft)" }}>
                        {validPath.hopLabel} · MUF {validPath.pathMufMhz}
                      </span>
                    </div>
                    <span className="pill ok" style={{ fontSize: 8.5, padding: "0 5px", flexShrink: 0 }}>
                      BEST {validPath.bestBand} ({validPath.bestFreqMhz})
                    </span>
                  </>
                )
              )}
            </div>
          </div>
        </div>

        {/* Unified 3-Chart Telemetry Panel */}
        <div className="panel" style={{ minWidth: 0 }}>
          <div className="panel-head" style={{ padding: "4px 8px", flexWrap: "nowrap" }}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 5, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              <Activity size={12} color="var(--accent)" />
              PROPAGATION CHARTS
            </span>
            <div style={{ display: "flex", alignItems: "center", gap: 3, flexShrink: 0 }}>
              {(
                [
                  { id: "all", label: "ALL" },
                  { id: "kp", label: "Kp 72H" },
                  { id: "xray", label: "X-RAY" },
                  { id: "muf", label: "MUF 24H" },
                ] as const
              ).map((t) => (
                <button
                  key={t.id}
                  type="button"
                  className={`bracket-btn ${chartFocus === t.id ? "active" : ""}`}
                  style={{ fontSize: 8.5, padding: "1px 5px" }}
                  onClick={() => setChartFocus(t.id)}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>
          <div
            className="panel-body tight"
            style={{ display: "flex", flexDirection: "column", minHeight: 0, overflow: "hidden" }}
          >
            {chartFocus === "all" ? (
              <div
                style={{
                  display: "grid",
                  gridTemplateRows: "minmax(0, 1fr) minmax(0, 1fr)",
                  gap: 5,
                  flex: 1,
                  minHeight: 0,
                }}
              >
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)",
                    gap: 5,
                    minHeight: 0,
                  }}
                >
                  {renderKpChart(false)}
                  {renderXrayChart(false)}
                </div>
                <div style={{ minHeight: 0 }}>{renderMufChart(false)}</div>
              </div>
            ) : chartFocus === "kp" ? (
              <div style={{ flex: 1, minHeight: 0 }}>{renderKpChart(true)}</div>
            ) : chartFocus === "xray" ? (
              <div style={{ flex: 1, minHeight: 0 }}>{renderXrayChart(true)}</div>
            ) : (
              <div style={{ flex: 1, minHeight: 0 }}>{renderMufChart(true)}</div>
            )}
          </div>
        </div>
      </div>

      {/* 4. Accessible 10-Band HF Matrix + Selected Band Detail Strip + 6m/2m VHF Card */}
      <div className="panel" style={{ flexShrink: 0 }}>
        <div className="panel-head" style={{ padding: "4px 8px", flexWrap: "nowrap" }}>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            <Radio size={12} color="var(--accent)" />
            HF BAND MATRIX — {location.name.toUpperCase()} ({location.grid})
          </span>
          <div style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 9, flexShrink: 0, whiteSpace: "nowrap" }}>
            <span style={{ color: "var(--text-soft)" }}>
              <span style={{ color: "var(--ok)" }}>● OPEN</span> · <span style={{ color: "var(--ok)" }}>◐ GOOD</span> ·{" "}
              <span style={{ color: "var(--warn)" }}>▲ FAIR</span> · <span style={{ color: "#ffd0cc" }}>✕ POOR</span>
            </span>
            <span style={{ color: "var(--text-value)", fontWeight: 700 }}>
              {swx.scales.R} · {swx.scales.S} · {swx.scales.G}
            </span>
          </div>
        </div>

        <div
          className="panel-body tight"
          style={{ display: "flex", flexDirection: "column", gap: 5 }}
        >
          {/* 10 Band Cards + VHF Card */}
          <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) 248px", gap: 6 }}>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(10, minmax(0, 1fr))", gap: 4 }}>
              {bands.map((b) => {
                const isRec = recommendedBand === b.band;
                const isSelected = activeBandObj.band === b.band;
                const bCol = toneColor(b.tone);
                const tCol = toneTextColor(b.tone);
                const bg =
                  b.tone === "ok"
                    ? "var(--ok-bg)"
                    : b.tone === "warn"
                    ? "var(--warn-bg)"
                    : "var(--err-bg)";
                return (
                  <button
                    key={b.band}
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => setSelectedBand(b.band)}
                    title={`${b.band} (${b.freq_mhz} MHz) — Now: ${b.now} · Day: ${b.day} · Night: ${b.night}`}
                    style={{
                      position: "relative",
                      minWidth: 0,
                      fontFamily: "var(--font-mono)",
                      cursor: "pointer",
                      background: isSelected ? "var(--sel-bg)" : bg,
                      // Identical 1px border on all cards so selection NEVER shifts layout
                      border: `1px solid ${bCol}`,
                      outline: isSelected ? "2px solid var(--accent)" : "2px solid transparent",
                      outlineOffset: "-2px",
                      boxShadow: isRec && !isSelected ? "inset 0 0 0 1px var(--accent)" : "none",
                      borderRadius: "var(--radius-btn)",
                      padding: "4px 3px",
                      display: "flex",
                      flexDirection: "column",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: 2,
                      textAlign: "center",
                      minHeight: 74,
                    }}
                  >
                    <div style={{ width: "100%", display: "flex", alignItems: "center", justifyContent: "center", gap: 3 }}>
                      <span style={{ fontWeight: 800, fontSize: 12, color: "var(--text-value)", lineHeight: 1.1 }}>
                        {b.band}
                      </span>
                      {isRec && (
                        <span
                          title="Best band for currently selected DX path"
                          style={{
                            fontSize: 7,
                            fontWeight: 800,
                            padding: "0 3px",
                            borderRadius: 2,
                            background: "var(--accent)",
                            color: "var(--bg)",
                            letterSpacing: "0.02em",
                          }}
                        >
                          DX
                        </span>
                      )}
                    </div>
                    <div style={{ fontSize: 8.5, color: "var(--text-soft)", lineHeight: 1 }}>
                      {b.freq_mhz}
                    </div>
                    <div
                      style={{
                        fontSize: 10,
                        fontWeight: 800,
                        color: tCol,
                        lineHeight: 1.15,
                        whiteSpace: "nowrap",
                      }}
                    >
                      {statusCue(b.now)} {b.now}
                    </div>
                    <div style={{ display: "flex", flexDirection: "column", gap: 1.5, width: "100%" }}>
                      <span
                        style={{
                          fontSize: 7.5,
                          fontWeight: 700,
                          lineHeight: 1.25,
                          borderRadius: 2,
                          padding: "0 3px",
                          background: "rgba(0,0,0,0.28)",
                          color: toneTextColor(b.day_tone),
                          whiteSpace: "nowrap",
                        }}
                      >
                        D: {statusCue(b.day)} {b.day}
                      </span>
                      <span
                        style={{
                          fontSize: 7.5,
                          fontWeight: 700,
                          lineHeight: 1.25,
                          borderRadius: 2,
                          padding: "0 3px",
                          background: "rgba(0,0,0,0.28)",
                          color: toneTextColor(b.night_tone),
                          whiteSpace: "nowrap",
                        }}
                      >
                        N: {statusCue(b.night)} {b.night}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>

            {/* VHF 6m / 2m Es & Aurora Card */}
            <div
              style={{
                background: "var(--panel-alt)",
                border: `1px solid ${
                  vhfStatus.aurora_tone === "err"
                    ? "var(--err)"
                    : vhfStatus.aurora_tone === "warn"
                    ? "var(--warn)"
                    : "var(--border)"
                }`,
                borderRadius: "var(--radius-btn)",
                padding: "5px 7px",
                display: "flex",
                flexDirection: "column",
                justifyContent: "space-between",
                gap: 3,
                minHeight: 74,
              }}
              title={vhfStatus.detail}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 9, fontWeight: 800, color: "var(--accent)", letterSpacing: "0.05em" }}>
                <span>VHF · 6m / 2m</span>
                <span style={{ color: "var(--text-soft)", fontWeight: 600 }}>50 / 144</span>
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 4, fontSize: 9.5 }}>
                <span style={{ color: "var(--text-soft)", fontWeight: 700 }}>6m Es</span>
                <span style={{ color: "var(--text-value)", fontWeight: 700, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                  {vhfStatus.six_m_es}
                </span>
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 4, fontSize: 9.5 }}>
                <span style={{ color: "var(--text-soft)", fontWeight: 700 }}>AURORA</span>
                <span
                  className={`pill ${vhfStatus.aurora_tone}`}
                  style={{ fontSize: 8, padding: "0 4px" }}
                >
                  {vhfStatus.aurora_tone === "err" ? "✕" : vhfStatus.aurora_tone === "warn" ? "▲" : "●"} {vhfStatus.aurora}
                </span>
              </div>
              <div
                style={{
                  fontSize: 8.5,
                  color: "var(--text-soft)",
                  lineHeight: 1.25,
                  overflow: "hidden",
                  display: "-webkit-box",
                  WebkitLineClamp: 3,
                  WebkitBoxOrient: "vertical",
                }}
              >
                {vhfStatus.detail}
              </div>
            </div>
          </div>

          {/* Selected Band Detail Strip */}
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
              padding: "3px 8px",
              background: "var(--bar)",
              border: "1px solid var(--border)",
              borderRadius: "var(--radius-btn)",
              fontSize: 9.5,
              whiteSpace: "nowrap",
              overflow: "hidden",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, overflow: "hidden" }}>
              <span style={{ fontWeight: 800, color: "var(--text-value)" }}>
                {activeBandObj.band} ({activeMeta.range})
              </span>
              <span className={`pill ${activeBandObj.tone}`} style={{ fontSize: 8.5, padding: "0 5px" }}>
                {statusCue(activeBandObj.now)} {activeBandObj.now}
              </span>
              <span style={{ color: "var(--text-soft)" }}>
                MODES: <strong style={{ color: "var(--text-value)" }}>{activeMeta.modes}</strong>
              </span>
              <span style={{ color: "var(--text-soft)" }}>
                SKIP: <strong style={{ color: "var(--text-value)" }}>{skipEstimate}</strong>
              </span>
              <span style={{ color: "var(--text-soft)", overflow: "hidden", textOverflow: "ellipsis" }}>
                · {activeMeta.nvis ? "NVIS / Regional" : "DX"} · {activeMeta.role}
              </span>
            </div>
            <span
              style={{
                fontWeight: 700,
                color:
                  validPath && activeBandObj.band === validPath.bestBand
                    ? "var(--ok)"
                    : "var(--accent)",
                flexShrink: 0,
              }}
            >
              {pathFitText}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
};
