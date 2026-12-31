import { createContext, useEffect, useRef, useState } from "react";
import { Moon, Sun, Monitor, Tent, X } from "lucide-react";
import "./field.css";

const options = [
  ["desk", Monitor, "Desktop", "Use your normal theme, motion and waterfall layout."],
  ["day", Sun, "Field day", "High contrast, larger primary controls and less motion."],
  ["red", Moon, "Field red", "Red monochrome for low light. Switch to Day for color-coded maps."],
] as const;
export type Display = typeof options[number][0];
export const FieldContext = createContext(false);
const key = "hf-signal-lab.display.v1";
export function useFieldDisplay() {
  const [display, setDisplay] = useState<Display>(() => {
    try {
      const saved = localStorage.getItem(key);
      if (saved === "red" || saved === "day") return saved;
    } catch { /* Session only */ }
    return "desk";
  });
  useEffect(() => {
    try { localStorage.setItem(key, display); } catch { /* Session only */ }
  }, [display]);
  return { display, setDisplay };
}

// Read at the time the operator moves the map, including inside MapLibre callbacks.
export function mapDuration(ms: number) {
  return document.querySelector(".app-shell.field") || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? 0 : ms;
}

export function FieldPicker({ display, setDisplay }: ReturnType<typeof useFieldDisplay>) {
  const ref = useRef<HTMLDialogElement>(null);
  const Icon = display === "red" ? Moon : display === "day" ? Sun : Tent;
  return <>
    <button type="button" className="chrome-btn field-picker" aria-haspopup="dialog" data-help="field"
      title="Field mode · larger controls, reduced motion and night display"
      onClick={() => ref.current?.showModal()}>
      <Icon size={14} />{display === "day" ? "Field day" : display === "red" ? "Field red" : "Field"}
    </button>
    <dialog className="display-dialog" aria-labelledby="field-title" ref={ref} data-help="field">
      <header><h2 id="field-title">Field mode</h2>
        <button className="chrome-btn" aria-label="Close display settings" onClick={() => ref.current?.close()}><X size={16}/></button>
      </header>
      {options.map(([value, Symbol, name, detail]) =>
        <button key={value} type="button" className="display-option" aria-pressed={display === value}
          onClick={() => { setDisplay(value); ref.current?.close(); }}>
          <Symbol size={21}/><span><strong>{name}</strong>{detail}</span>
        </button>)}
      <p>Both field displays hide the waterfall and pause animated diagnostics. Data updates continue. Your theme and panel settings stay saved on Desktop.</p>
      <p>Display choice stays in this browser. Screen brightness is controlled by your device.</p>
    </dialog>
  </>;
}

export function RedFilter() {
  return <svg aria-hidden="true" width="0" height="0" style={{ position: "absolute", pointerEvents: "none" }}>
    <defs><filter id="field-red-channel" colorInterpolationFilters="sRGB" x="0" y="0" width="100%" height="100%">
      <feColorMatrix type="matrix" values="0.32 0.59 0.15 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0"/>
    </filter></defs>
  </svg>;
}
