// Matches the daily WMO_CODES supplied by backend/providers/weather.py.
type SymbolKind = "sun" | "mostlyClear" | "partlyCloudy" | "cloud" | "fog" | "rime" |
  "drizzle" | "ice" | "rain" | "snow" | "showers" | "snowShowers" | "storm" | "hail" | "unknown";

function condition(kind: SymbolKind, abbr: string, label: string, compact = label) {
  return { kind, abbr, label, compact };
}
export type ForecastSymbol = ReturnType<typeof condition>;

const byCode = new Map<number, ForecastSymbol>([
  [0, condition("sun", "CLR", "Clear sky")],
  [1, condition("mostlyClear", "FEW", "Mainly clear")],
  [2, condition("partlyCloudy", "SCT", "Partly cloudy")],
  [3, condition("cloud", "OVC", "Overcast")],
  [45, condition("fog", "FG", "Fog")],
  [48, condition("rime", "FZFG", "Rime fog")],
  [51, condition("drizzle", "DZ-", "Light drizzle")],
  [53, condition("drizzle", "DZ", "Moderate drizzle", "Drizzle")],
  [55, condition("drizzle", "DZ+", "Dense drizzle")],
  [56, condition("ice", "FZDZ", "Light freezing drizzle", "Ice drizzle")],
  [57, condition("ice", "FZDZ+", "Heavy freezing drizzle", "Ice drizzle +")],
  [61, condition("rain", "RA-", "Light rain")],
  [63, condition("rain", "RA", "Moderate rain")],
  [65, condition("rain", "RA+", "Heavy rain")],
  [66, condition("ice", "FZRA", "Light freezing rain", "Freezing rain")],
  [67, condition("ice", "FZRA+", "Heavy freezing rain", "Heavy ice")],
  [71, condition("snow", "SN-", "Light snow")],
  [73, condition("snow", "SN", "Moderate snow")],
  [75, condition("snow", "SN+", "Heavy snow")],
  [77, condition("snow", "SG", "Snow grains")],
  [80, condition("showers", "SHRA-", "Light rain showers", "Light showers")],
  [81, condition("showers", "SHRA", "Rain showers")],
  [82, condition("showers", "SHRA+", "Heavy rain showers", "Heavy showers")],
  [85, condition("snowShowers", "SHSN-", "Light snow showers", "Snow showers")],
  [86, condition("snowShowers", "SHSN+", "Heavy snow showers", "Snow showers +")],
  [95, condition("storm", "TSRA", "Thunderstorm")],
  [96, condition("hail", "TSGR", "Thunderstorm with hail", "Storm + hail")],
  [99, condition("hail", "TSGR+", "Severe thunderstorm", "Severe storm")],
]);
const byAbbr = new Map(Array.from(byCode.values(), s => [s.abbr, s]));
const unknown = condition("unknown", "UNK", "Unavailable");

export function forecastSymbol(code?: number | null, abbr?: string | null): ForecastSymbol {
  // Never coerce a missing value to WMO 0 (clear).
  if (code != null) return byCode.get(code) ?? unknown;
  return byAbbr.get(abbr?.trim().toUpperCase() ?? "") ?? unknown;
}

export function stationDate(now: number, zone?: string | null, offsetSeconds?: number | null) {
  if (!Number.isFinite(now)) return null;
  if (zone) {
    try {
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
      }).formatToParts(now);
      return ["year", "month", "day"].map(key => parts.find(p => p.type === key)?.value).join("-");
    } catch { /* Fall through to the provider's station offset. */ }
  }
  return offsetSeconds != null && Number.isFinite(offsetSeconds) && Math.abs(offsetSeconds) <= 14 * 3600
    ? new Date(now + offsetSeconds * 1000).toISOString().slice(0, 10) : null;
}

export function dayCaption(date: string, today: string | null) {
  const ms = Date.parse(date + "T12:00Z");
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== date) return "—";
  return date === today ? "Today" : ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][new Date(ms).getUTCDay()];
}
