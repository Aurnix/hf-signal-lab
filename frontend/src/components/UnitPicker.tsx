import { useRef, useState } from "react";
import { Ruler, X } from "lucide-react";
import { choices, display, fields, presetFor, presets, type DisplayUnits, type Preset, type UnitSystem } from "../units";
import "./units.css";

const labels: Record<keyof DisplayUnits, string> = {
  temperature: "Temperature", wind: "Wind & gusts", pressure: "Pressure",
  visibility: "Visibility", distance: "Map & route distance", height: "Waves & tides",
  ceiling: "Cloud ceiling", rain: "Precipitation", snow: "Snowfall",
};

export function UnitPicker({ value, save }: { value: UnitSystem; save: (units: UnitSystem) => Promise<void> }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const current = display(value);
  const [draft, setDraft] = useState<DisplayUnits>(current);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const preset = presetFor(draft);
  const summary = [current.temperature, current.wind, current.pressure].join(" · ");
  const open = () => {
    setError("");
    setDraft(current);
    dialog.current?.showModal();
  };
  const apply = async () => {
    setPending(true);
    setError("");
    try {
      await save(preset ?? draft);
      dialog.current?.close();
    } catch (e) {
      setError(String(e).includes("must be a string")
        ? "Restart the updated local server to save individual units."
        : "Couldn’t save these units. Your previous settings are still active. Check the local server and try again.");
    } finally {
      setPending(false);
    }
  };
  return <>
    <button className="chrome-btn unit-launch" title={"Display units · " + summary} aria-label={"Display units, " + summary}
      aria-haspopup="dialog" onClick={open}><Ruler size={13} /><span>Units</span><span>{summary}</span></button>
    <dialog className="unit-dialog" ref={dialog} aria-labelledby="unit-title"
      onCancel={e => { if (pending) e.preventDefault(); }}>
      <div className="unit-title">
        <Ruler size={16} /><h2 id="unit-title">Display units</h2>
        <button type="button" className="chrome-btn" aria-label="Close units" disabled={pending}
          onClick={() => dialog.current?.close()}><X size={14} /></button>
      </div>
      <div className="unit-body">
        <div className="unit-presets" role="group" aria-label="Start with a preset">
          {(Object.keys(presets) as Preset[]).map(p =>
            <button key={p} disabled={pending} className="chrome-btn" aria-pressed={preset === p}
              onClick={() => setDraft(presets[p])}>{p[0].toUpperCase() + p.slice(1)}</button>)}
          <strong>{!preset && "Custom"}</strong>
        </div>
        <div className="unit-grid">
          {fields.map(field => <fieldset disabled={pending} key={field}>
            <legend>{labels[field]}</legend>
            <div>{choices[field].map(option =>
              <label key={option}><input type="radio" name={field} value={option}
                checked={draft[field] === option}
                onChange={() => setDraft(prev => ({ ...prev, [field]: option }))} />
                <span>{option}</span>
              </label>
            )}</div>
          </fieldset>)}
        </div>
        <p>Pressure applies to map labels and contours. Wind barbs use knots. Raw reports keep their original units.</p>
        {error && <p role="alert">{error}</p>}
      </div>
      <div className="unit-actions">
        <button className="chrome-btn" disabled={pending} onClick={() => dialog.current?.close()}>Cancel</button>
        <button className="chrome-btn accent" disabled={pending || fields.every(k => current[k] === draft[k])}
          onClick={apply}>{pending ? "Saving…" : "Save units"}</button>
      </div>
    </dialog>
  </>;
}
