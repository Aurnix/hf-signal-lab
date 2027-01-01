import { useSyncExternalStore } from "react";

const key = "hf-signal-lab.single-key-shortcuts.v1";
const listeners = new Set<() => void>();
function read() {
  try { return localStorage.getItem(key) !== "off"; }
  catch { return true; }
}
let enabled = read();
const notify = () => listeners.forEach(fn => fn());
function changed(event: StorageEvent) {
  if (event.key === key || event.key === null) {
    enabled = read();
    notify();
  }
}
function subscribe(fn: () => void) {
  if (!listeners.size) window.addEventListener("storage", changed);
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
    if (!listeners.size) window.removeEventListener("storage", changed);
  };
}
export function useStationShortcuts() {
  return useSyncExternalStore(subscribe, () => enabled);
}
export function ShortcutSetting() {
  const active = useStationShortcuts();
  return <label className="sky-shortcut-setting">
    <input type="checkbox" checked={active}
      onChange={event => {
        enabled = event.currentTarget.checked;
        try { localStorage.setItem(key, enabled ? "on" : "off"); } catch { /* session only */ }
        notify();
      }}/>
    <span>Single-key shortcuts<small>Letters, numbers and ? across the app. F1 and Esc stay available.</small></span>
  </label>;
}
