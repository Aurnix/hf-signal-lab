const DEG = Math.PI / 180;
const RAD = 180 / Math.PI;
export type Coordinates = { lat: number; lon: number };

export function computeSubsolar(now = new Date()): { lat: number; lon: number } {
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

export function estSolarElevDeg(lat: number, lon: number, now = new Date()): number {
  return elevation(lat, lon, computeSubsolar(now));
}

function elevation(lat: number, lon: number, sub: Coordinates) {
  const p1 = lat * DEG;
  const p2 = sub.lat * DEG;
  const dl = (lon - sub.lon) * DEG;
  const sinEl = Math.sin(p1) * Math.sin(p2) + Math.cos(p1) * Math.cos(p2) * Math.cos(dl);
  return Math.asin(Math.max(-1, Math.min(1, sinEl))) * RAD;
}

export const MINUTE = 60_000;
export const DAY = 24 * 60;
export function utcLabel(ms: number) {
  const iso = new Date(ms).toISOString();
  return iso.slice(5, 10) + " " + iso.slice(11, 16) + "Z";
}

export function light(degrees: number) {
  return degrees > 0 ? "Day" : degrees >= -6 ? "Twilight" : "Night";
}

// Minute-indexed, half-open intervals. The extra point draws the right edge.
export function intervals(mask: boolean[]) {
  const spans: { start: number; end: number }[] = [];
  for (let i = 0; i < mask.length;) {
    if (!mask[i]) { i++; continue; }
    const start = i;
    while (mask[i]) i++;
    spans.push({ start, end: i });
  }
  return spans;
}

export function compareLight(startMs: number, station: Coordinates, target: Coordinates) {
  const local: number[] = [], dx: number[] = [];
  for (let i = 0; i <= DAY; i++) {
    const sub = computeSubsolar(new Date(startMs + i * MINUTE));
    local.push(elevation(station.lat, station.lon, sub));
    dx.push(elevation(target.lat, target.lon, sub));
  }
  const twilight = (series: number[]) => series.slice(0, DAY).map(v => light(v) === "Twilight");
  const a = twilight(local), b = twilight(dx);
  return { local, dx, localWindows: intervals(a), dxWindows: intervals(b),
    shared: intervals(a.map((v, i) => v && b[i])) };
}

