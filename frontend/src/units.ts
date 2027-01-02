// Only presentation uses these choices. Protocol, model and alert thresholds stay in source units.
export const choices = {
  temperature: ["°F", "°C"],
  wind: ["kt", "km/h", "mph", "m/s"],
  pressure: ["hPa", "inHg"],
  visibility: ["sm", "km", "nm"],
  distance: ["nm", "km", "mi"],
  height: ["ft", "m"],
  ceiling: ["ft", "m"],
  rain: ["mm", "in"],
  snow: ["cm", "in"],
} as const;
export type DisplayUnits = { [K in keyof typeof choices]: (typeof choices)[K][number] };
export const presets = {
  imperial: { temperature: "°F", wind: "kt", pressure: "hPa", visibility: "sm", distance: "nm", height: "ft", ceiling: "ft", rain: "mm", snow: "cm" },
  metric: { temperature: "°C", wind: "km/h", pressure: "hPa", visibility: "km", distance: "km", height: "m", ceiling: "m", rain: "mm", snow: "cm" },
  aviation: { temperature: "°C", wind: "kt", pressure: "inHg", visibility: "sm", distance: "nm", height: "ft", ceiling: "ft", rain: "mm", snow: "cm" },
} as const satisfies Record<string, DisplayUnits>;
export type Preset = keyof typeof presets;
export type UnitSystem = Preset | DisplayUnits;
export const fields = Object.keys(choices) as (keyof DisplayUnits)[];

export function display(u: UnitSystem): DisplayUnits {
  if (typeof u === "string") return Object.hasOwn(presets, u) ? presets[u] : presets.imperial;
  return u;
}

// Sanitize manually edited or older configuration once when loading.
export function normalizeUnits(raw: unknown): UnitSystem {
  if (typeof raw === "string" && Object.hasOwn(presets, raw)) return raw as Preset;
  if (!raw || typeof raw !== "object") return "imperial";
  const units: DisplayUnits = { ...presets.imperial };
  for (const k of fields) {
    const v = (raw as Record<string, unknown>)[k];
    if (choices[k].some(choice => choice === v)) Object.assign(units, { [k]: v });
  }
  return units;
}

export function presetFor(u: DisplayUnits): Preset | undefined {
  return (Object.keys(presets) as Preset[]).find(p => fields.every(k => presets[p][k] === u[k]));
}

type Reading = number | null | undefined;
const valid = (n: Reading): n is number => n != null && Number.isFinite(n);
const speeds = { kt: 1, "km/h": 1.852, mph: 1.852 / 1.609344, "m/s": 1.852 / 3.6 };
export function windValue(kt: number, u: UnitSystem) {
  return kt * speeds[display(u).wind];
}
export function speed(kt: number, u: UnitSystem) {
  return windValue(kt, u).toFixed(display(u).wind === "m/s" ? 1 : 0);
}
export function fmtSpeed(kt: Reading, u: UnitSystem) {
  return valid(kt) ? `${speed(kt, u)} ${display(u).wind}` : "—";
}
// Sager uses mph ranges, including an open-ended upper category.
export function fmtSagerSpeed(text: string, units: UnitSystem) {
  const convert = (mph: string) => speed(Number(mph) / speeds.mph, units);
  return text.replace(/(\d+)(?:-(\d+))? mph/g, (_, from, to) =>
    convert(from) + (to ? "–" + convert(to) : "") + " " + display(units).wind);
}
function knots(kt: Reading, kmh: Reading) {
  return valid(kt) ? kt : valid(kmh) ? kmh / 1.852 : null;
}
export function fmtWind(dir: string, kt: Reading, gust: Reading, kmh: Reading, gustKmh: Reading, u: UnitSystem) {
  const w = knots(kt, kmh), g = knots(gust, gustKmh);
  if (w == null) return "—";
  const extra = g != null && g > w + 3 ? " G" + speed(g, u) : "";
  return `${dir} ${speed(w, u)}${extra} ${display(u).wind}`.trim();
}
export function fmtTemp(f: Reading, c: Reading, u: UnitSystem) {
  if (!valid(f) && !valid(c)) return "—";
  return display(u).temperature === "°F"
    ? Math.round(valid(f) ? f : c! * 1.8 + 32) + "°F"
    : (valid(c) ? c : (f! - 32) / 1.8).toFixed(1) + "°C";
}
const HPA_TO_INHG = 0.0295299831;
export function hpaToInhg(hpa: number) {
  return hpa * HPA_TO_INHG;
}
// Contour values share their unit with the legend. Centers and intervals stand alone.
export function fmtMapPressure(hpa: Reading, u: UnitSystem, withUnit = true) {
  if (!valid(hpa)) return "—";
  const unit = display(u).pressure;
  const value = unit === "inHg" ? hpaToInhg(hpa).toFixed(2) : String(Math.round(hpa));
  return withUnit ? `${value} ${unit}` : value;
}
export function fmtBaro(hpa: Reading, inches: Reading, u: UnitSystem) {
  if (!valid(hpa) && !valid(inches)) return "—";
  return display(u).pressure === "inHg"
    ? (valid(inches) ? inches : hpaToInhg(hpa!)).toFixed(2) + " inHg"
    : (valid(hpa) ? hpa : inches! / HPA_TO_INHG).toFixed(1) + " hPa";
}
export function fmtVis(sm: Reading, km: Reading, u: UnitSystem) {
  if (!valid(sm) && !valid(km)) return "—";
  const unit = display(u).visibility;
  const distance = valid(km) ? km : sm! * 1.609344;
  const value = unit === "sm" ? (valid(sm) ? sm : distance / 1.609344) : unit === "nm" ? distance / 1.852 : distance;
  return value.toFixed(1) + " " + unit;
}
export function fmtDistance(km: Reading, u: UnitSystem, decimals = 1) {
  if (!valid(km)) return "—";
  const unit = display(u).distance;
  return (km / { nm: 1.852, mi: 1.609344, km: 1 }[unit]).toFixed(decimals) + " " + unit;
}
export function fmtCeiling(ft: number, u: UnitSystem) {
  const unit = display(u).ceiling;
  return Math.round(unit === "m" ? ft * 0.3048 : ft).toLocaleString() + " " + unit;
}
export function depth(value: number, kind: "rain" | "snow", u: UnitSystem) {
  return display(u)[kind] === "in" ? value / (kind === "rain" ? 25.4 : 2.54) : value;
}
export function fmtDepth(value: Reading, kind: "rain" | "snow", u: UnitSystem) {
  if (!valid(value)) return "—";
  const unit = display(u)[kind];
  return depth(value, kind, u).toFixed(unit === "in" ? 2 : 1) + " " + unit;
}
