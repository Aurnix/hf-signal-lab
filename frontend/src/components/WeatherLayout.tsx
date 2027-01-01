import { FieldContext } from "./FieldMode";
import { useStationShortcuts } from "../shortcuts";
import React, { useEffect, useRef, useState } from "react";
import { Maximize2, Minimize2, PanelLeft, PanelRight, RotateCcw } from "lucide-react";
import { clamp, geometry, presets, restoreLayout, standard, weatherLayout, type Dock, type Layout } from "../layout";
import "./easyWeather.css";

const key = "hf-signal-lab.weather-layout.v1";
const easyKey = "hf-signal-lab.weather-easy.v1";
const overviewKey = "hf-signal-lab.weather-overview.v1";

export function useWeatherLayout() {
  const shortcuts = useStationShortcuts();
  const [prefs, setPrefs] = useState<Layout>(() => {
    try { return restoreLayout(localStorage.getItem(key), localStorage.getItem("hf_waterfall_compact")); }
    catch { return standard; }
  });
  const [easy, setEasy] = useState(() => {
    try { return localStorage.getItem(easyKey) === "1"; } catch { return false; }
  });
  const [preferOverview, setPreferOverview] = useState(() => {
    try { return localStorage.getItem(overviewKey) === "1"; } catch { return false; }
  });
  useEffect(() => {
    try { localStorage.setItem(overviewKey, preferOverview ? "1" : "0"); } catch { /* session only */ }
  }, [preferOverview]);
  useEffect(() => {
    try { localStorage.setItem(easyKey, easy ? "1" : "0"); } catch { /* session only */ }
  }, [easy]);
  const [easySizes, setEasySizes] = useState<Partial<Pick<Layout, "right" | "split">>>({});
  const [fullFocus, setFullFocus] = useState(false);
  const [easyFocus, setEasyFocus] = useState(false);
  const focus = easy ? easyFocus : fullFocus;
  const setFocus = easy ? setEasyFocus : setFullFocus;
  const [width, setWidth] = useState(() => typeof window === "undefined" ? 1440 : window.innerWidth);
  useEffect(() => {
    const onResize = () => setWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  useEffect(() => {
    const save = () => {
      try { localStorage.setItem(key, JSON.stringify(prefs)); } catch { /* session only */ }
    };
    const timer = window.setTimeout(save, 150);
    window.addEventListener("pagehide", save);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pagehide", save);
    };
  }, [prefs]);
  const update = (patch: Partial<Layout>) => setPrefs(p => ({ ...p, ...patch }));
  const layout = weatherLayout(prefs, easy, easySizes);
  const resize = (side: DividerProps["side"], value: number) => {
    if (!easy) update({ [side]: value });
    else if (side !== "left") setEasySizes(p => ({ ...p, [side]: value }));
  };
  // Map focus is temporary. Restoring panels returns to the same view, even from Overview.
  const startOverview = () => { setFocus(false); setPreferOverview(true); };
  const chooseLayout = (simple: boolean) => {
    if (preferOverview) { setFullFocus(false); setEasyFocus(false); }
    setPreferOverview(false);
    setEasy(simple);
  };
  return { startEasy: () => { chooseLayout(true); setEasyFocus(false); }, shortcuts, prefs, update, resize, split: layout.split,
    overview: preferOverview && !focus, startOverview, easy, setEasy: chooseLayout, focus, setFocus, ...geometry(layout, width, focus) };
}

export type Desk = ReturnType<typeof useWeatherLayout>;

export function WeatherModes({ desk }: { desk: Desk }) {
  return <div className="desk-modes" role="group" aria-label="Weather controls">
    <button type="button" className="chrome-btn" aria-pressed={desk.overview}
      title="See current readings, forecast highlights and the age of each source"
      onClick={desk.startOverview}>Overview</button>
    <button type="button" className="chrome-btn" aria-pressed={desk.easy && !desk.overview}
      title="Focus on conditions, forecasts and alerts. Your full layout stays saved."
      onClick={() => desk.setEasy(true)}>Easy mode</button>
    <button type="button" className="chrome-btn" aria-pressed={!desk.easy && !desk.overview}
      title="Use your saved panels and waterfall"
      onClick={() => desk.setEasy(false)}>Full controls</button>
  </div>;
}

type DividerProps = { desk: Desk; side: "left" | "right" | "split" };
export function Divider({ desk, side }: DividerProps) {
  const drag = useRef<{ at: number; start: number; scale: number } | null>(null);
  const horizontal = side === "split";
  const reverse = side === "right" ? -1 : 1;
  const min = horizontal ? 40 : side === "left" ? 252 : 280;
  const max = horizontal ? 72 : side === "left" ? desk.leftLimit : desk.rightLimit;
  const value = horizontal ? desk.split : desk[side];
  const name = horizontal ? "Map height" : side === "left" ? "Directory width" : "Conditions width";
  const change = (n: number) => desk.resize(side, clamp(Math.round(n), min, max));
  if (desk.focus || !value) return null;

  return <div role="separator" tabIndex={0} aria-label={name}
    aria-valuemin={min} aria-valuemax={max} aria-valuenow={value}
    aria-valuetext={value + (horizontal ? "%" : " px")}
    aria-orientation={horizontal ? "horizontal" : "vertical"}
    title={name + " · Drag or use arrow keys · Double-click to reset"}
    className={"desk-divider " + side}
    onPointerDown={e => {
      if (e.button !== 0) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      const height = e.currentTarget.parentElement?.clientHeight || 1;
      drag.current = { start: value, at: horizontal ? e.clientY : e.clientX, scale: horizontal ? 100 / height : reverse };
    }}
    onPointerMove={e => {
      if (!drag.current || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
      const { start, at, scale } = drag.current;
      change(start + ((horizontal ? e.clientY : e.clientX) - at) * scale);
    }}
    onLostPointerCapture={() => { drag.current = null; }}
    onDoubleClick={() => change((desk.easy ? presets.Forecast : standard)[side])}
    onKeyDown={e => {
      const inc = horizontal ? 2 : 8 * reverse;
      if (e.key === "Home") change(min);
      else if (e.key === "End") change(max);
      else if (e.key === (horizontal ? "ArrowDown" : "ArrowRight")) change(value + inc);
      else if (e.key === (horizontal ? "ArrowUp" : "ArrowLeft")) change(value - inc);
      else return;
      e.preventDefault();
      e.stopPropagation();
    }}
  />;
}

export function WeatherLayout({ desk, children, easyActions }: {
  desk: Desk; children: React.ReactNode; easyActions: React.ReactNode;
}) {
  const { prefs, update, focus, setFocus, directory, conditions, left, right } = desk;
  const [directoryColumn, centerColumn, conditionsColumn] = React.Children.toArray(children);
  const field = React.useContext(FieldContext);
  const reset = () => { update(standard); setFocus(false); };
  return <>
    <div className="desk-controls" role="group" aria-label="Weather layout">
      <WeatherModes desk={desk} />
      <span className="desk-rule" />
      {desk.easy ? easyActions : <>
      <button type="button" className="chrome-btn" title="Show locations, stations and packets"
        aria-pressed={directory} disabled={focus} onClick={() => update({ directory: !directory })}>
        <PanelLeft size={13} /> Directory
      </button>
      <button type="button" className="chrome-btn" aria-pressed={conditions} disabled={focus}
        onClick={() => update({ conditions: !conditions })}>
        <PanelRight size={13} /> Conditions
      </button>
      <span className="desk-rule" />
      {Object.entries(presets).map(([name, preset]) =>
        <button type="button" className="chrome-btn" key={name}
          title={`Apply ${name} layout`}
          onClick={() => { update(preset); setFocus(false); }}>{name === "Standard" ? name : name + " layout"}</button>
      )}
      {field ? <span title="Switch Field to Desktop to restore your saved waterfall">Waterfall paused</span> : <label className="desk-dock">Waterfall
        <select className="chrome-select" value={focus ? "hidden" : prefs.dock} disabled={focus}
          onChange={e => update({ dock: e.target.value as Dock })}>
          <option value="hidden">Hidden</option><option value="compact">Compact</option>
          <option value="expanded">Expanded</option>
        </select>
      </label>}
      <button type="button" className="chrome-btn" title="Restore standard layout" aria-label="Reset layout" onClick={reset}>
        <RotateCcw size={12} />
      </button>
      </>}
      <button type="button" aria-pressed={focus} className="chrome-btn desk-focus" aria-keyshortcuts={desk.shortcuts ? "M" : undefined}
        onClick={() => setFocus(!focus)}>
        {focus ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
        {focus ? "Restore panels" : "Focus map"}{desk.shortcuts && " · M"}
      </button>
    </div>
    <div className="grid-3col weather-desk" data-focus={focus} data-left={directory} data-right={conditions}
      style={{
        gridTemplateColumns: `${left}px ${directory ? 9 : 0}px minmax(0, 1fr) ${conditions ? 9 : 0}px ${right}px`,
        "--map-split": desk.split + "%",
      } as React.CSSProperties}>
      {directoryColumn}
      <Divider side="left" desk={desk} />
      {centerColumn}
      <Divider side="right" desk={desk} />
      {conditionsColumn}
    </div>
  </>;
}
