import type { Map as RadarMap, MapSourceDataEvent } from "maplibre-gl";

export const hdLayer = "nexrad-hd-layer";
export const historyLayer = "radar-layer";
export type RadarDisplay = "nexrad" | "rainviewer" | "loading" | "unavailable";

// Keep both sources eligible for tile loading, but never blend two different
// radar products or fade individual HD tiles in over the lower-resolution scan.
export const radarPaint = {
  "raster-opacity": 0,
  "raster-opacity-transition": { duration: 0, delay: 0 },
  "raster-fade-duration": 0,
};

function coverage(map: RadarMap, id: string) {
  // MapLibre 4 counts failed requests as loaded and can draw a mixture of
  // parent and child tiles. Check the actual tiles for this camera and LOD.
  const cache = map.style.sourceCaches[id];
  if (!cache) return "absent";
  const visible = map.transform.coveringTiles(cache.getSource());
  let complete = visible.length > 0;
  for (const coord of visible) {
    const tile = cache.getTile(coord);
    if (tile?.state === "errored") return "failed";
    if (!tile?.hasData()) complete = false;
  }
  return complete ? "ready" : "pending";
}

export function watchRadar(map: RadarMap, report: (display: RadarDisplay) => void) {
  let previous: RadarDisplay | undefined;
  function update() {
    const hd = coverage(map, hdLayer);
    const rv = hd === "ready" ? "absent" : coverage(map, historyLayer);
    const display = hd === "ready" ? "nexrad" : rv === "ready" ? "rainviewer"
      : hd === "pending" || rv === "pending" ? "loading" : "unavailable";
    if (display === previous) return;
    previous = display;
    // Both paint changes take effect on the same WebGL frame.
    if (map.getLayer(hdLayer)) map.setPaintProperty(hdLayer, "raster-opacity", display === "nexrad" ? 0.68 : 0);
    if (map.getLayer(historyLayer)) map.setPaintProperty(historyLayer, "raster-opacity", display === "rainviewer" ? 0.62 : 0);
    report(display);
  }
  function sourceChanged(e: MapSourceDataEvent) {
    if (e.sourceId === hdLayer || e.sourceId === historyLayer) update();
  }
  // Check before the next frame when the viewport changes. Cached tiles
  // returning to the viewport can skip sourcedata, so recheck at idle too.
  map.on("move", update);
  map.on("resize", update);
  map.on("sourcedata", sourceChanged);
  map.on("idle", update);
  update();
  return () => {
    map.off("move", update);
    map.off("resize", update);
    map.off("sourcedata", sourceChanged);
    map.off("idle", update);
  };
}
