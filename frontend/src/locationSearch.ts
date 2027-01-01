import type { SearchCandidate } from "./types";

type SearchView = {
  query: string;
  results: SearchCandidate[];
  phase: "idle" | "waiting" | "searching" | "ready" | "saving";
  error: string | null;
};

export const emptyLocationSearch: SearchView = {
  query: "", results: [], phase: "idle", error: null,
};

// Each edit immediately replaces the snapshot, even before a debounced request
// starts. A response or click must belong to the exact snapshot that created it.
export function createLocationSearch(
  lookup: (query: string) => Promise<{ results: SearchCandidate[] }>,
  publish: (next: SearchView) => void,
) {
  let current = emptyLocationSearch;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function update(next: SearchView) {
    current = next;
    publish(next);
  }

  async function search() {
    const query = current.query;
    const q = query.trim();
    if (q.length < 2 || current.phase === "searching" || current.phase === "saving") return;
    clearTimeout(timer);
    const pending: SearchView = { ...emptyLocationSearch, query, phase: "searching" };
    update(pending);
    try {
      const { results } = await lookup(q);
      if (current !== pending) return;
      update({
        query, results, phase: "ready",
        error: results.length ? null : "No matching city, ICAO station, Maidenhead grid, or coordinates found.",
      });
    } catch (error) {
      if (current === pending) update({ ...pending, phase: "idle", error: String(error) });
    }
  }

  function edit(query: string, immediate = false) {
    if (current.phase === "saving") return;
    clearTimeout(timer);
    const canSearch = query.trim().length >= 2;
    update({ ...emptyLocationSearch, query, phase: canSearch ? "waiting" : "idle" });
    if (!canSearch) return;
    if (immediate) void search();
    else timer = setTimeout(search, 350);
  }

  async function choose(view: SearchView, row: SearchCandidate, save: (row: SearchCandidate) => Promise<void>) {
    if (current !== view || view.phase !== "ready" || !view.results.includes(row)) return;
    // Lock before awaiting the write. A second event can arrive before React renders.
    const saving: SearchView = { ...view, phase: "saving", error: null };
    update(saving);
    try {
      await save(row); // The modal closes on success.
    } catch (error) {
      if (current === saving) update({ ...view, error: String(error) });
    }
  }

  return {
    edit, search, choose,
    isCurrent: (view: SearchView) => current === view,
    cancel() {
      clearTimeout(timer);
      current = emptyLocationSearch;
    },
  };
}
