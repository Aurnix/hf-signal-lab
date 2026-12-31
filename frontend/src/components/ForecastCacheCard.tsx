import { useState } from "react";
import { formatUtc } from "../inbox";
import type { OfflineReadiness } from "../types";
import "./forecastCache.css";

export type ForecastModel = "gfs" | "hrrr";

const targets = { gfs: [0, 6, 12, 18, 24, 36, 48, 72], hrrr: [0, 6] };

interface Props {
  model: ForecastModel;
  inventory: OfflineReadiness | null;
  disabled: boolean;
  busy: boolean;
  onRetry: (model: ForecastModel, cycle: string | null, hours: number[]) => void;
}

export function ForecastCacheCard({ model, inventory, disabled, busy, onRetry }: Props) {
  const runs = inventory?.[`${model}_runs`];
  const cycle = inventory?.[`${model}_cycle_utc`] ?? null;
  const cached = inventory?.[`${model}_cached_fhrs`] ?? [];
  const hours = [...new Set([...targets[model], ...cached])].sort((a, b) => a - b);
  const missing = targets[model].filter(h => !cached.includes(h));
  const [omitted, setOmitted] = useState<number[]>([]);
  const selected = missing.filter(h => !omitted.includes(h));
  const label = model.toUpperCase();
  const action = cycle ? "Retry" : "Fetch";
  const canRetry = runs !== undefined && missing.length > 0;
  return (
    <div className="readiness-card forecast-cache">
      <div className="readiness-card-head">
        <span>{model === "gfs" ? "GFS 0.25° GLOBAL" : "HRRR 3 KM CONUS"}</span>
        <span className="readiness-card-val">
          {(inventory?.[`${model}_cache_mb`] ?? 0).toFixed(2)} MB
        </span>
      </div>
      <span>{cycle ? formatUtc(Date.parse(cycle)) : cached.length ? "Unknown run" : "No run on disk"}</span>
      <div className="fhr-chip-row">
        {hours.map(h => {
          const saved = cached.includes(h);
          if (saved || !canRetry) {
            return <span key={h} className={`fhr-chip ${saved ? "cached" : "missing"}`}
              aria-label={`${label} +${h}h ${saved ? "cached" : "missing"}`}>
              {saved ? "● " : ""}+{h}h
            </span>;
          }
          const include = selected.includes(h);
          return <button key={h} type="button" disabled={disabled}
            className="fhr-chip" aria-pressed={include} aria-label={`Include ${label} +${h}h in download`}
            title={`${include ? "Omit" : "Include"} +${h}h in download`}
            onClick={() => setOmitted(include ? [...omitted, h] : omitted.filter(hour => hour !== h))}>
            {include ? "✓" : "○"} +{h}h
          </button>;
        })}
      </div>
      {canRetry && (
        <button type="button" className="bracket-btn cache-retry"
          disabled={disabled || selected.length === 0}
          onClick={() => onRetry(model, cycle, selected)}>
          {busy ? `Fetching ${label}…` : `${action} ${label} · ${selected.length}/${missing.length} missing`}
        </button>
      )}
      {runs && !missing.length && <strong>All target hours cached</strong>}
      {runs && runs.length > 1 && (
        <details>
          <summary>Earlier runs ({runs.length - 1})</summary>
          {runs.slice(1).map(run => (
            <div key={run.cycle_utc}>
              {formatUtc(Date.parse(run.cycle_utc))} · {run.cached_fhrs.map(h => `+${h}h`).join(" ")}
            </div>
          ))}
        </details>
      )}
    </div>
  );
}
