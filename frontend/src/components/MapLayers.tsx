import { useRef, useState } from "react";
import { Check, Layers, Pin, RotateCw, X } from "lucide-react";
import { groups, layerEnabled, layerLock, layerNames, presets, presetLayers, type Layer } from "../mapForecast";
import type { MapLayerFlags } from "../types";
import { useWorkspaceState } from "../workspace";

interface Props {
  layers: MapLayerFlags;
  change: (value: MapLayerFlags) => void;
  open: boolean;
  setOpen: (v: boolean) => void;
  packet: boolean;
  future: boolean;
  details: Partial<Record<Layer, string>>;
  refresh: () => void;
  source: string;
  paletteControl?: React.ReactNode;
}

export function MapLayers({ layers, change, open, setOpen, packet, future, details, refresh, source, paletteControl }: Props) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [pins, setPins] = useWorkspaceState<Layer[]>("map.pins", ["radar", "wind_barbs"]);
  const [custom, setCustom] = useWorkspaceState<MapLayerFlags | null>("map.custom", null);
  const [hint, setHint] = useState("");
  const lock = (k: Layer) => layerLock(k, packet, future, !!layers.offline_map);
  const on = (k: Layer) => (k === "offline_map" && packet) || layerEnabled(layers, k);
  const toggle = (k: Layer) => {
    const next = { ...layers, [k]: !on(k) };
    setCustom(next);
    change(next);
  };
  const preset = Object.keys(presets).find(name => {
    const next = presetLayers(layers, presets[name]);
    return Object.keys(layerNames).every(k => layerEnabled(next, k as Layer) === layerEnabled(layers, k as Layer));
  });
  const apply = (name: string) => {
    if (!preset) setCustom(layers);
    change(presetLayers(layers, presets[name]));
    setHint(name + " layers selected");
  };
  const close = () => { setOpen(false); trigger.current?.focus(); };
  return <>
    <div className="map-buttons map-favorites">
      <button ref={trigger} aria-expanded={open} aria-controls="layer-sheet" onClick={() => setOpen(!open)}>
        <Layers /> Layers <span>{groups.flatMap(([, keys]) => [...keys]).filter(k => !lock(k) && on(k)).length}</span>
      </button>
      {pins.map(k => <button key={k} disabled={!!lock(k)} title={lock(k) || details[k] || layerNames[k]}
        onClick={() => toggle(k)} aria-pressed={!lock(k) && on(k)}>{layerNames[k]}</button>)}
    </div>
    {open && <section id="layer-sheet" aria-label="Map layers" className="map-sheet layer-sheet"
      onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); close(); } }}>
      <header><strong>Layers · {preset ?? "Custom"}</strong>
        <button aria-label="Close layers" onClick={close}><X /></button></header>
      <div className="layer-presets">
        {Object.keys(presets).map(name => <button key={name} aria-pressed={preset === name}
          onClick={() => apply(name)}>{name}</button>)}
        <button disabled={!custom} onClick={() => { if (custom) change({ ...custom, offline_map: layers.offline_map }); }}
          title="Restore last manual edits">Custom</button>
      </div>
      <div className="layer-note">{source}</div>
      {paletteControl}
      {groups.map(([title, keys]) => <div key={title} className="layer-group">
        <h4>{title}</h4>
        {keys.map(k => {
          const reason = lock(k);
          return <div key={k} className="layer-item">
            <button className="layer-toggle" disabled={!!reason} aria-pressed={on(k)} aria-label={layerNames[k]}
              onClick={() => toggle(k)}>
              <span className="layer-check">{on(k) && <Check />}</span>{layerNames[k]}
              <small>{reason || details[k]}</small>
            </button>
            <button aria-label={"Pin " + layerNames[k]} title="Pin to map toolbar · up to three"
              aria-pressed={pins.includes(k)} onClick={() => {
                const pinned = pins.includes(k);
                setPins(old => pinned ? old.filter(p => p !== k) : [...old.slice(-2), k]);
                setHint(layerNames[k] + (pinned ? " unpinned" : " pinned"));
              }}><Pin /></button>
          </div>;
        })}
      </div>)}
      <div className="layer-note" role="status">{hint || "Pin up to three shortcuts. Dimmed layers resume when available."}</div>
      {!packet && <button onClick={refresh}><RotateCw /> Refresh viewport</button>}
    </section>}
  </>;
}
