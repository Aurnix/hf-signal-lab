import type { Coordinates } from "./grayline";

export type Site = Coordinates & { name: string; grid: string };
export const entryKinds = ["Plan", "Heard", "Contact"] as const;
export type Entry = {
  id: string;
  station: Site;
  target: Site;
  recorded: number;
  kind: typeof entryKinds[number];
  label: string;
  band: string;
  notes: string;
};
type Book = { entries: Entry[]; raw: string | null; error?: string };
const key = "hf-signal-lab.dx-notebook.v1";

// Explicit fields keep unrelated station settings out of saved entries.
export function site({ lat, lon, grid, name }: Site): Site {
  return { lat, lon, grid, name: name.slice(0, 160) };
}

export function samePoint(a: Coordinates, b: Coordinates) {
  return a.lat === b.lat && a.lon === b.lon;
}

function validSite(s: Site) {
  return s && Number.isFinite(s.lat) && Math.abs(s.lat) <= 90 &&
    Number.isFinite(s.lon) && Math.abs(s.lon) <= 180 &&
    typeof s.name === "string" && s.name.length <= 160 &&
    typeof s.grid === "string" && s.grid.length <= 12;
}

function valid(e: Entry) {
  return e && typeof e.id === "string" && e.id.length > 0 && e.id.length <= 64 &&
    validSite(e.station) && validSite(e.target) && /^[a-r]{2}\d{2}(?:[a-x]{2})?$/i.test(e.target.grid) &&
    Number.isSafeInteger(e.recorded) && Number.isFinite(new Date(e.recorded).getTime()) &&
    entryKinds.includes(e.kind) && typeof e.label === "string" && e.label.trim() && e.label.length <= 64 &&
    typeof e.band === "string" && e.band.length <= 40 && typeof e.notes === "string" && e.notes.length <= 1200;
}

export function readBook(storage?: Pick<Storage, "getItem">): Book {
  try {
    const raw = (storage ?? window.localStorage).getItem(key);
    if (raw === null) return { entries: [], raw };
    const items = JSON.parse(raw);
    if (!Array.isArray(items)) throw new Error();
    const seen = new Set<string>();
    const entries = items.filter(e => valid(e) && !seen.has(e.id) && seen.add(e.id));
    return { entries, raw, error: entries.length !== items.length
      ? "Some entries are damaged. Showing readable entries only. Changes are blocked to protect your original data."
      : undefined };
  } catch {
    return { entries: [], raw: null, error: "Cannot read this browser’s notebook. Storage may be blocked or damaged." };
  }
}

export function writeBook(previous: Book, entries: Entry[], storage?: Pick<Storage, "getItem" | "setItem">): Book {
  if (previous.error) throw new Error(previous.error);
  if (!entries.every(valid)) throw new Error("Check the station, destination and label before saving.");
  const raw = JSON.stringify(entries);
  try {
    const local = storage ?? window.localStorage;
    if (local.getItem(key) === previous.raw) {
      local.setItem(key, raw);
      return { entries, raw };
    }
  } catch {
    throw new Error("Could not save. Check browser storage permissions and free space.");
  }
  throw new Error("Notebook changed in another tab. Copy any edits and reopen the notebook before saving.");
}

export function findEntries(entries: Entry[], query: string) {
  const q = query.toLowerCase().trim();
  return entries.filter(e => [e.station.name, e.station.grid, e.target.name, e.target.grid,
    e.kind, e.label, e.band, e.notes].some(value => value.toLowerCase().includes(q)));
}
