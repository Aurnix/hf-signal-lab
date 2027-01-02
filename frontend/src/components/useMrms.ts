import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Map as RadarMap } from "maplibre-gl";
import { grid, radarTimes, type Palette, type RadarIndex, type Scan } from "../mrms";
import { createMrmsLayer, mrmsLayer } from "../mrmsLayer";

const endpoint = "/api/radar/mrms";

// Only read the local manifest. The backend owns the NOAA polling schedule,
// including when no map is open or several browser tabs are running.
function useRadarIndex(enabled: boolean) {
  const [index, setIndex] = useState<RadarIndex | null>(null);
  const [checking, setChecking] = useState(true);
  useEffect(() => {
    if (!enabled) {
      setIndex(null);
      setChecking(true);
      return;
    }
    let disposed = false;
    let timer: number;
    const controller = new AbortController();
    async function poll() {
      let delay = 10000;
      try {
        const response = await fetch(endpoint, { signal: controller.signal });
        if (!response.ok) throw new Error("Radar index unavailable");
        const data: RadarIndex = await response.json();
        if (disposed) return;
        const now = Date.now() / 1000;
        const times = radarTimes(data, now);
        setIndex(data);
        // Recheck quickly while the server is decoding, even when it just
        // restored an older, still-valid scan from disk.
        if (times.length || data.next_check !== 0) setChecking(false);
        if (data.next_check === null) return;
        delay = Math.max(1500, Math.min(120000, (data.next_check - now + 1) * 1000));
      } catch {
        if (!disposed) setChecking(false);
      }
      if (!disposed) timer = window.setTimeout(poll, delay);
    }
    void poll();
    const grace = window.setTimeout(() => setChecking(false), 4000);
    return () => {
      disposed = true;
      controller.abort();
      window.clearTimeout(timer);
      window.clearTimeout(grace);
    };
  }, [enabled]);
  return { index, checking };
}

export function useMrms(map: RadarMap | null, enabled: boolean, clock: number,
                        looping: boolean, frame: number, palette: Palette) {
  const [failed, setFailed] = useState(false);
  const [scan, setScan] = useState<Scan | null>(null);
  const [badFrame, setBadFrame] = useState(0);
  const layer = useRef<ReturnType<typeof createMrmsLayer> | null>(null);
  const active = enabled && !!map && !failed;
  const { index, checking } = useRadarIndex(active);
  const now = Math.max(clock, Date.now()) / 1000;
  const times = active ? radarTimes(index, now) : [];
  const target = looping ? (times.length > 1 ? times[frame % times.length] : 0) : times.at(-1) ?? 0;
  useEffect(() => {
    if (!enabled) setFailed(false);
  }, [enabled]);
  useEffect(() => { setBadFrame(0); }, [index]);
  useEffect(() => {
    if (!target) { setScan(null); return; }
    if (target === scan?.stamp || target === badFrame) return;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 8000);
    let disposed = false;
    async function load() {
      try {
        const response = await fetch(endpoint + "/" + target, { signal: controller.signal });
        if (!response.ok) throw new Error("Frame unavailable");
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.length !== grid.width * grid.height) throw new Error("Invalid MRMS grid");
        if (!disposed) setScan({ stamp: target, bytes });
      } catch {
        if (!disposed) setBadFrame(target);
      } finally {
        window.clearTimeout(timeout);
      }
    }
    void load();
    return () => {
      disposed = true;
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [target, scan?.stamp, badFrame]);

  // Keep the preceding frame visible during a local read. Never leave a
  // historical scan on the live map when playback stops.
  const current = target && index && scan && times.includes(scan.stamp) &&
    (looping || scan.stamp >= now - index.max_age_s) ? scan : null;
  const visible = !!current;
  useLayoutEffect(() => {
    if (!map || !visible) return;
    return () => {
      if (map.style && map.getLayer(mrmsLayer)) map.removeLayer(mrmsLayer);
      layer.current = null;
    };
  }, [map, visible]);
  useLayoutEffect(() => {
    if (!map || !current) return;
    if (layer.current) {
      layer.current.update(current, palette);
    } else {
      layer.current = createMrmsLayer(map, current, palette, () => setFailed(true));
      const labels = "esri-dark-ref-layer";
      map.addLayer(layer.current.layer, map.getLayer(labels) ? labels : undefined);
    }
  }, [map, current, palette]);
  const pending = active && (checking || (!!target && target !== badFrame && !current));
  return { scan: current, pending, count: times.length };
}
