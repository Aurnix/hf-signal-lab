import type { ForecastSymbol } from "../weatherSymbol";
import "./outlook.css";

function Sun() {
  return <g stroke="var(--sun)" strokeWidth="2.2">
    <circle cx="14" cy="12" r="5.8" fill="var(--sun)" stroke="none" />
    <path d="M14 1.4v2.3m0 16.6v2.3M3.4 12h2.3m16.6 0h2.3M6.5 4.5l1.7 1.7m11.6 11.6 1.7 1.7M6.5 19.5l1.7-1.7M19.8 6.2l1.7-1.7" />
  </g>;
}

function Cloud() {
  return <g>
    <path d="M7 16a5.5 5.5 0 0 1 0-11A8.3 8.3 0 0 1 22 7a4.5 4.5 0 0 1 0 9Z"
      fill="var(--cloud)" stroke="var(--panel)" strokeWidth="1.1" />
    <path d="M4.5 10.7A3.1 3.1 0 0 1 8 7.6q2.1-5.1 7.7-4" stroke="white" strokeWidth="1.7" opacity=".8" />
  </g>;
}

function IceCrystal() {
  return <path d="M0 -3.7v7.4M-3.2 -1.85l6.4 3.7m0-3.7-6.4 3.7" stroke="var(--ice)" strokeWidth="1.7" />;
}

// The accompanying condition button supplies the accessible name and visible text.
export function WeatherSymbol({ kind }: Pick<ForecastSymbol, "kind">) {
  const showSun = ["mostlyClear", "partlyCloudy", "showers", "snowShowers"].includes(kind);
  const wet = kind === "showers" || kind === "rain";
  const snow = kind === "snow" || kind === "snowShowers";
  return <svg className="weather-symbol" viewBox="0 0 28 24" fill="none" aria-hidden="true"
    focusable="false" strokeLinecap="round" strokeLinejoin="round">
    {kind === "unknown" ? <g stroke="currentColor" strokeWidth="2.2">
      <circle cx="14" cy="12" r="9.5" strokeDasharray="2 4" /><path d="M10 12h8" />
    </g> : kind === "sun" ? <Sun /> : <>
      {showSun && <g transform={kind === "mostlyClear" ? "translate(-1 0) scale(.8)" : "translate(0 .3) scale(.62)"}><Sun /></g>}
      <g transform={kind === "mostlyClear" ? "translate(9 12) scale(.68)"
        : kind === "partlyCloudy" ? "translate(2 7) scale(.94)"
        : kind === "cloud" ? "translate(0 3.5)" : showSun ? "translate(5 3) scale(.81)" : undefined}>
        <Cloud />
      </g>
      {wet && <path d="M9 18 7 22m8-4-2 4m8-4-2 4" stroke="var(--rain)" strokeWidth="2.5" />}
      {kind === "drizzle" && <path d="M8 19h.1M14 21h.1M20 19h.1" stroke="var(--rain)" strokeWidth="3" />}
      {(snow || kind === "ice" || kind === "rime") && <g transform="translate(19 19)"><IceCrystal /></g>}
      {snow && <g transform="translate(9 19)"><IceCrystal /></g>}
      {kind === "ice" && <path d="M7 18 5 22m7-4-2 4" stroke="var(--rain)" strokeWidth="2.3" />}
      {(kind === "fog" || kind === "rime") && <path stroke="var(--cloud)" strokeWidth="2"
        d={kind === "rime" ? "M3 18h9m-7 4h9" : "M2 18h20M6 22h20"} />}
      {(kind === "storm" || kind === "hail") && <>
        <path d="M13 9h6l-4 6h4l-9 8 2-6H9Z" fill="var(--sun)" stroke="var(--panel)" strokeWidth="1.3" paintOrder="stroke" />
        {kind === "hail" && <path d="M6 19h.1M22 20h.1" stroke="var(--ice)" strokeWidth="3.5" />}
      </>}
    </>}
  </svg>;
}
