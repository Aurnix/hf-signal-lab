import type { MapModel, SynopticPayload } from "./types";

const modelKey = "skywave.map.model.v1";
export function savedModel(): MapModel {
  try {
    const m = localStorage.getItem(modelKey);
    if (m === "hrrr" || m === "rrfs" || m === "gfs") return m;
  } catch { /* WebView storage may be disabled. */ }
  return "auto";
}
export function saveModel(model: MapModel) {
  try { localStorage.setItem(modelKey, model); } catch { /* Keep the session preference. */ }
}

// Live imagery and the terminator age faster than a model run. Bound both
// map caches by time since fetch and by count, even during long sessions.
export class RecentViews<T> {
  private entries = new Map<string, { value: T; until: number }>();
  get(key: string, now = Date.now()) {
    const item = this.entries.get(key);
    if (!item) return;
    this.entries.delete(key);
    if (item.until <= now) return;
    this.entries.set(key, item);
    return item.value;
  }
  set(key: string, value: T, now = Date.now()) {
    this.entries.delete(key);
    this.entries.set(key, { value, until: now + 120_000 });
    if (this.entries.size > 16) this.entries.delete(this.entries.keys().next().value!);
  }
  clear() { this.entries.clear(); }
}

export function cacheableGrid(grid: SynopticPayload, choice: MapModel) {
  // Retry temporary fallbacks on the next visit instead of pinning them.
  return !!grid.model && !grid.hrrr_warming && (choice === "auto" || choice === grid.model);
}
