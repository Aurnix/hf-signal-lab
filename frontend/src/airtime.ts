export interface Area {
  lat_min: number;
  lat_max: number;
  lon_min: number;
  lon_max: number;
}

export interface RequestShape {
  resolution: number;
  hours: number[];
}

export const rates = [300, 600, 1200, 2400, 4070];

export function secondsFor(bytes: number | undefined, bps: number) {
  if (bytes == null || !Number.isSafeInteger(bytes) || bytes <= 0 || !Number.isFinite(bps) || bps <= 0) return null;
  return bytes * 8 / bps;
}

export function byteLimit(seconds: number, bps: number) {
  if (!Number.isSafeInteger(seconds) || seconds < 1 || !rates.includes(bps)) return null;
  const limit = Math.floor(seconds * bps / 8);
  return Number.isSafeInteger(limit) ? limit : null;
}

export interface TransferSample {
  bytes: number;
  elapsed: number;
}

export function measuredBps({ bytes, elapsed }: TransferSample) {
  if (!Number.isSafeInteger(bytes) || bytes < 1 || !Number.isFinite(elapsed) || elapsed <= 0 || elapsed > Number.MAX_SAFE_INTEGER) return null;
  const bps = bytes * 8 / elapsed;
  return Number.isFinite(bps) && bps > 0 ? bps : null;
}

// The reserve is fixed per transfer. Only the payload uses the measured rate.
// Invalid active samples must not silently revert to a faster nominal rate.
export function airtimeBudget(limit: number, reserve: number, nominalBps: number, sample?: TransferSample) {
  const nominalCapacity = byteLimit(limit, nominalBps);
  const bps = sample ? measuredBps(sample) : nominalBps;
  if (nominalCapacity == null || bps == null || !Number.isSafeInteger(reserve) || reserve < 0) return null;
  const available = Math.max(0, limit - reserve);
  // Scale the original byte count before division so exact whole-byte fits
  // aren't rounded down by a fractional intermediate rate.
  const capacity = sample ? Math.floor(available * sample.bytes / sample.elapsed)
    : Math.floor(available * nominalBps / 8);
  if (!Number.isSafeInteger(capacity)) return null;
  return { nominalCapacity, capacity, available, bps };
}

// Match Python's round-to-even at half steps, including fractional grid spacing.
function roundEven(n: number) {
  const floor = Math.floor(n);
  return n - floor === 0.5 && floor % 2 === 0 ? floor : Math.round(n);
}

// Match build_saildocs_query in backend/providers/winlink_catalog.py for the
// validated Dispatch bounds. Only alternatives use this local approximation.
export function replyBytes(area: Area, resolution: number, count: number, fields: string[]) {
  const latSpan = Math.abs(area.lat_max - area.lat_min);
  const width = area.lon_max - area.lon_min;
  const lonSpan = width < -180 ? width + 360 : Math.abs(width);
  const rows = Math.max(2, roundEven(latSpan / resolution) + 1);
  const cols = Math.max(2, roundEven(lonSpan / resolution) + 1);
  const components = [...new Set(fields)].reduce((n, field) => n + (field === "WIND" ? 2 : 1), 0);
  return roundEven(count * components * (128 + rows * cols * 1.15));
}

export function fitOptions(
  area: Area, current: RequestShape, fields: string[], capacity: number
): (RequestShape & { bytes: number })[] {
  const options: (RequestShape & { bytes: number })[] = [];
  const times = [...new Set(current.hours)].sort((a, b) => a - b);
  let kept = 0;
  for (const resolution of [0.25, 0.5, 1]) {
    if (resolution < current.resolution) continue;
    // Skip coarser grids unless they let us retain more forecast times.
    for (let count = times.length; count > kept; count--) {
      const bytes = replyBytes(area, resolution, count, fields);
      if (!(bytes > 0 && bytes <= capacity)) continue;
      if (count === times.length && resolution === current.resolution) return [];
      // Preserve the first and last selected leads when at least two fit.
      const hours = count === 1 ? [times[0]] : Array.from({ length: count }, (_, i) =>
        times[Math.round(i * (times.length - 1) / (count - 1))]);
      options.push({ resolution, hours, bytes });
      kept = count;
      break;
    }
  }
  return options.reverse();
}
