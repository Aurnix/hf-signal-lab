import { X } from "lucide-react";
import { isobarLimitsHpa } from "../mapForecast";
import { display, fmtMapPressure, type UnitSystem } from "../units";

export const BUOY_CYAN = "#22d3ee";
export const HF_RX_MAGENTA = "#e879f9";

interface Props {
  topBarBottom: number;
  onClose: () => void;
  activeModelLabel: string;
  isHrrrTier: boolean;
  isHrrrWarming: boolean;
  units: UnitSystem;
  interval: string | null;
  paletteControl?: React.ReactNode;
}

export function SynopticLegend({ topBarBottom, onClose, activeModelLabel, isHrrrTier, isHrrrWarming, units, interval, paletteControl }: Props) {
  return (
    <div
      role="region"
      aria-label="Synoptic map legend"
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      style={{
        position: "absolute",
        top: topBarBottom,
        right: 7,
        zIndex: 18,
        width: 248,
        maxHeight: `calc(100% - ${topBarBottom + 8}px)`,
        overflowY: "auto",
        background: "color-mix(in srgb, var(--bg) 86%, transparent)",
        backdropFilter: "blur(10px)",
        border: "1px solid var(--border-strong)",
        borderRadius: "var(--radius)",
        boxShadow: "0 12px 32px rgba(0, 0, 0, 0.74)",
        padding: "8px 10px",
        fontSize: 10,
        color: "var(--text)",
        display: "flex",
        flexDirection: "column",
        gap: 7,
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          borderBottom: "1px solid var(--border)",
          paddingBottom: 4,
        }}
      >
        <span
          style={{
            fontWeight: 800,
            letterSpacing: "0.07em",
            color: "var(--accent)",
            fontSize: 10,
          }}
        >
          MAP LEGEND
        </span>
        <button
          onClick={onClose}
          title="Close legend (Esc)"
          aria-label="Close legend"
          style={{
            background: "transparent",
            border: "none",
            color: "var(--text-dim)",
            cursor: "pointer",
            padding: 0,
            display: "inline-flex",
            alignItems: "center",
          }}
        >
          <X size={12} />
        </button>
      </div>

      {/* Active Model Tier */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          padding: "3px 6px",
          borderRadius: "var(--radius-btn)",
          background: isHrrrTier
            ? "rgba(8, 51, 68, 0.65)"
            : "color-mix(in srgb, var(--panel-alt) 85%, transparent)",
          border: `1px solid ${isHrrrTier ? "#22d3ee" : "var(--border)"}`,
        }}
      >
        <span style={{ color: "var(--text-dim)", fontWeight: 700, fontSize: 9 }}>
          MODEL TIER
        </span>
        <span
          style={{
            fontWeight: 800,
            color: isHrrrTier ? "#67e8f9" : "var(--accent)",
            fontSize: 10,
          }}
        >
          {activeModelLabel}
        </span>
      </div>
      {isHrrrWarming && (
        <div style={{ fontSize: 9, color: "#67e8f9", marginTop: -4 }}>
          HRRR 3km downloading in background…
        </div>
      )}

      {paletteControl}
      {/* Isobars */}
      <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
        <div style={{ color: "var(--text-soft)", fontWeight: 700, fontSize: 9.5, letterSpacing: "0.05em" }}>
          ISOBARS · {interval ? `Every ${interval}` : display(units).pressure}
        </div>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 4 }}>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
            <svg width="20" height="8" aria-hidden="true">
              <line x1="0" y1="4" x2="20" y2="4" stroke="#f85149" strokeWidth="1.8" />
            </svg>
            <span style={{ color: "var(--text-dim)" }}>≤{fmtMapPressure(isobarLimitsHpa.low, units, false)}</span>
          </span>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
            <svg width="20" height="8" aria-hidden="true">
              <line x1="0" y1="4" x2="20" y2="4" stroke="#94b8da" strokeWidth="1.5" />
            </svg>
            <span style={{ color: "var(--text-dim)" }}>Std</span>
          </span>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
            <svg width="20" height="8" aria-hidden="true">
              <line x1="0" y1="4" x2="20" y2="4" stroke="#58a6ff" strokeWidth="1.8" />
            </svg>
            <span style={{ color: "var(--text-dim)" }}>≥{fmtMapPressure(isobarLimitsHpa.high, units, false)}</span>
          </span>
        </div>
      </div>

      {/* Fronts */}
      <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
        <div style={{ color: "var(--text-soft)", fontWeight: 700, fontSize: 9.5, letterSpacing: "0.05em" }}>
          DERIVED FRONTS
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
          <svg width="36" height="12" aria-hidden="true" style={{ flexShrink: 0 }}>
            <line x1="0" y1="4" x2="36" y2="4" strokeDasharray="5 3" stroke="#38bdf8" strokeWidth="2" />
            <polygon points="6,4 14,4 10,11" fill="#38bdf8" />
            <polygon points="22,4 30,4 26,11" fill="#38bdf8" />
          </svg>
          <span>Derived front · cold</span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
          <svg width="36" height="12" aria-hidden="true" style={{ flexShrink: 0 }}>
            <line x1="0" y1="9" x2="36" y2="9" strokeDasharray="5 3" stroke="#f85149" strokeWidth="2" />
            <path d="M 6 9 A 4.5 4.5 0 0 1 15 9 Z" fill="#f85149" />
            <path d="M 21 9 A 4.5 4.5 0 0 1 30 9 Z" fill="#f85149" />
          </svg>
          <span>Derived front · warm</span>
        </div>
      </div>

      {/* Pressure Centers */}
      <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
        <div style={{ color: "var(--text-soft)", fontWeight: 700, fontSize: 9.5, letterSpacing: "0.05em" }}>
          PRESSURE CENTERS
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
            <span
              style={{
                width: 18,
                height: 18,
                borderRadius: "50%",
                background: "rgba(5, 9, 15, 0.94)",
                border: "1.6px solid #38bdf8",
                color: "#38bdf8",
                fontWeight: 800,
                fontSize: 10.5,
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              H
            </span>
            <span>High (ridge)</span>
          </span>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
            <span
              style={{
                width: 18,
                height: 18,
                borderRadius: "50%",
                background: "rgba(5, 9, 15, 0.94)",
                border: "1.6px solid #f85149",
                color: "#f85149",
                fontWeight: 800,
                fontSize: 10.5,
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              L
            </span>
            <span>Low (trough)</span>
          </span>
        </div>
      </div>

      {/* METAR Flight Categories */}
      <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
        <div style={{ color: "var(--text-soft)", fontWeight: 700, fontSize: 9.5, letterSpacing: "0.05em" }}>
          METAR FLIGHT CATEGORIES
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "3px 8px" }}>
          {[
            { label: "VFR", color: "var(--ok)" },
            { label: "MVFR", color: "var(--accent)" },
            { label: "IFR", color: "var(--err)" },
            { label: "LIFR", color: "#e879f9" },
          ].map((cat) => (
            <span
              key={cat.label}
              style={{ display: "inline-flex", alignItems: "center", gap: 5 }}
            >
              <span
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: "50%",
                  background: cat.color,
                  border: "1px solid #080c12",
                  flexShrink: 0,
                }}
              />
              <span style={{ fontWeight: 700 }}>{cat.label}</span>
            </span>
          ))}
        </div>
      </div>

      {/* Marine, Off-Grid & Route Stations */}
      <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
        <div style={{ color: "var(--text-soft)", fontWeight: 700, fontSize: 9.5, letterSpacing: "0.05em" }}>
          MARINE &amp; OFF-GRID STATIONS
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <span style={{ color: BUOY_CYAN, fontSize: 12, lineHeight: 1 }}>◆</span>
            <span>NDBC Buoys (wave / wind / SST)</span>
          </span>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <span
              style={{
                color: HF_RX_MAGENTA,
                fontSize: 12,
                lineHeight: 1,
                textShadow: `0 0 6px ${HF_RX_MAGENTA}`,
              }}
            >
              ◆
            </span>
            <span>HF-RX Stations (click to load)</span>
          </span>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 9.2, color: "var(--text-dim)" }}>
            <svg width="28" height="6" aria-hidden="true" style={{ flexShrink: 0 }}>
              <line x1="0" y1="3" x2="9" y2="3" stroke="var(--ok)" strokeWidth="2.4" />
              <line x1="9" y1="3" x2="19" y2="3" stroke="var(--warn)" strokeWidth="2.4" />
              <line x1="19" y1="3" x2="28" y2="3" stroke="var(--err)" strokeWidth="2.4" />
            </svg>
            <span>Passage Track (OK / Caution / Hazard)</span>
          </span>
        </div>
      </div>

      {/* Wind Barb Scale */}
      <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
        <div style={{ color: "var(--text-soft)", fontWeight: 700, fontSize: 9.5, letterSpacing: "0.05em" }}>
          WIND BARB SCALE (KT)
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 4 }}>
          <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 1 }}>
            <svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
              <line x1="9" y1="21" x2="9" y2="5" stroke="#9cd3ff" strokeWidth="1.6" />
              <circle cx="9" cy="21" r="1.8" fill="#9cd3ff" />
              <line x1="9" y1="8.5" x2="14" y2="6.7" stroke="#9cd3ff" strokeWidth="1.6" />
            </svg>
            <span style={{ color: "var(--text-dim)", fontSize: 9.5 }}>5 kt</span>
          </div>
          <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 1 }}>
            <svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
              <line x1="9" y1="21" x2="9" y2="5" stroke="#9cd3ff" strokeWidth="1.6" />
              <circle cx="9" cy="21" r="1.8" fill="#9cd3ff" />
              <line x1="9" y1="5" x2="18" y2="2" stroke="#9cd3ff" strokeWidth="1.6" />
            </svg>
            <span style={{ color: "var(--text-dim)", fontSize: 9.5 }}>10 kt</span>
          </div>
          <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 1 }}>
            <svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
              <line x1="9" y1="21" x2="9" y2="5" stroke="var(--warn)" strokeWidth="1.6" />
              <circle cx="9" cy="21" r="1.8" fill="var(--warn)" />
              <polygon points="9,5 18,7.5 9,10" fill="var(--warn)" />
            </svg>
            <span style={{ color: "var(--text-dim)", fontSize: 9.5 }}>50 kt</span>
          </div>
        </div>
        <div style={{ fontSize: 8.8, color: "var(--text-mute)", lineHeight: 1.3 }}>
          Staff points into wind · Calm &lt;3 kt = ring · Amber ≥25 kt · ←/→ &amp; Space scrub
        </div>
      </div>
    </div>
  );
}
