import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { RecentViews } from "../mapCache";
import type { MapObservations, SynopticPayload } from "../types";

// Station reports are independent of the selected forecast model.
export function useMapObservations(grid: SynopticPayload | null, metars: boolean, buoys: boolean) {
  const recent = useRef(new RecentViews<MapObservations>());
  const [live, setLive] = useState<{ key: string; data: MapObservations } | null>(null);
  const b = grid?.bounds;
  const key = b && !grid?.forecast_hour ? new URLSearchParams({
    lat_min: String(b.lat_min), lat_max: String(b.lat_max),
    lon_min: String(b.lon_min), lon_max: String(b.lon_max),
    zoom: String(grid?.viewport_zoom ?? 6),
    metars: String(metars), buoys: String(buoys),
  }).toString() : "";
  useEffect(() => {
    if (!key) { setLive(null); return; }
    const cache = recent.current;
    const hit = cache.get(key);
    if (hit) { setLive({ key, data: hit }); return; }
    const ctrl = new AbortController();
    api.synopticObservations(key, ctrl.signal).then(data => {
      if (ctrl.signal.aborted) return;
      cache.set(key, data);
      setLive({ key, data });
    }).catch(() => { /* A failed observation must not discard the model. */ });
    return () => ctrl.abort();
  }, [key, grid]);
  return useMemo(() => grid && key && live?.key === key ? { ...grid, ...live.data } : grid, [grid, key, live]);
}
