import type { Coordinates } from "./grayline";

export type Site = Coordinates & { name: string; grid: string };
export const entryKinds = ["Plan", "Heard", "Contact"] as const;
export const attemptResults = ["Heard", "No reception", "Skipped"] as const;
export type Attempt = {
  at: number;
  result: typeof attemptResults[number];
  band: string;
  note: string;
};
export type Entry = {
  id: string;
  station: Site;
  target: Site;
  recorded: number;
  kind: typeof entryKinds[number];
  label: string;
  band: string;
  notes: string;
  attempts?: Attempt[];
};
type Book = { entries: Entry[]; source: string | null; raw: string | null; error?: string };
const legacyKey = "hf-signal-lab.dx-notebook.v1";
const key = "hf-signal-lab.dx-notebook.v2";

// Older editors rebuild a plan without its listening log. Read their copy
// until the first successful save, then keep the two notebooks independent.
function snapshot(local: Pick<Storage, "getItem">) {
  const raw = local.getItem(key);
  return raw === null ? { source: legacyKey, raw: local.getItem(legacyKey) } : { source: key, raw };
}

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

function validAttempt(a: Attempt) {
  return a && attemptResults.includes(a.result) &&
    Number.isSafeInteger(a.at) && Number.isFinite(new Date(a.at).getTime()) &&
    typeof a.band === "string" && a.band.length <= 40 &&
    typeof a.note === "string" && a.note.length <= 280;
}

function valid(e: Entry) {
  return e && typeof e.id === "string" && e.id.length > 0 && e.id.length <= 64 &&
    validSite(e.station) && validSite(e.target) && /^[a-r]{2}\d{2}(?:[a-x]{2})?$/i.test(e.target.grid) &&
    Number.isSafeInteger(e.recorded) && Number.isFinite(new Date(e.recorded).getTime()) &&
    entryKinds.includes(e.kind) && typeof e.label === "string" && e.label.trim() && e.label.length <= 64 &&
    typeof e.band === "string" && e.band.length <= 40 && typeof e.notes === "string" && e.notes.length <= 1200 &&
    (e.attempts === undefined || (Array.isArray(e.attempts) && (!e.attempts.length || e.kind === "Plan") &&
      e.attempts.every(validAttempt)));
}

// The input is a UTC wall time. Reject normalized dates such as February 30.
export function recordAttempt(plan: Entry, result: Attempt["result"], utc: string, note: string, now = Date.now()): Entry {
  if (plan.kind !== "Plan") throw new Error("Select a saved plan first.");
  const at = Date.parse(utc + "Z");
  if (!Number.isFinite(at) || new Date(at).toISOString().slice(0, 16) !== utc || at > now) {
    throw new Error("Use a valid UTC date and time up to the current minute.");
  }
  const item: Attempt = { at, result, band: plan.band, note: note.trim() };
  if (!validAttempt(item)) throw new Error("Choose an outcome and use up to 280 characters for the note.");
  const previous = plan.attempts ?? [];
  if (previous.some(a => a.at === at && a.result === result && a.band === item.band && a.note === item.note)) {
    throw new Error("This result is already in the log.");
  }
  return { ...plan, attempts: [item, ...previous].sort((a, b) => b.at - a.at) };
}

export function attemptCounts(attempts: Attempt[]) {
  const heard = attempts.filter(a => a.result === "Heard").length;
  const skipped = attempts.filter(a => a.result === "Skipped").length;
  return { heard, tried: attempts.length - skipped, skipped };
}

export function readBook(storage?: Pick<Storage, "getItem">): Book {
  try {
    const { source, raw } = snapshot(storage ?? window.localStorage);
    if (raw === null) return { entries: [], source, raw };
    const items = JSON.parse(raw);
    if (!Array.isArray(items)) throw new Error();
    const seen = new Set<string>();
    const entries = items.filter(e => valid(e) && !seen.has(e.id) && seen.add(e.id));
    return { entries, source, raw, error: entries.length !== items.length
      ? "Some entries are damaged. Showing readable entries only. Changes are blocked to protect your original data."
      : undefined };
  } catch {
    return { entries: [], source: null, raw: null, error: "Cannot read this browser’s notebook. Storage may be blocked or damaged." };
  }
}

export function writeBook(previous: Book, entries: Entry[], storage?: Pick<Storage, "getItem" | "setItem">): Book {
  if (previous.error) throw new Error(previous.error);
  if (!entries.every(valid)) throw new Error("Check the station, destination and label before saving.");
  const raw = JSON.stringify(entries);
  try {
    const local = storage ?? window.localStorage;
    // Another tab can create the new copy even if its contents are identical.
    const current = snapshot(local);
    if (current.source === previous.source && current.raw === previous.raw) {
      local.setItem(key, raw);
      return { entries, source: key, raw };
    }
  } catch {
    throw new Error("Could not save. Check browser storage permissions and free space.");
  }
  throw new Error("Notebook changed in another tab. Copy any edits and reopen the notebook before saving.");
}

export function findEntries(entries: Entry[], query: string) {
  const q = query.toLowerCase().trim();
  const matches = (value: string) => value.toLowerCase().includes(q);
  return entries.filter(e => [e.station.name, e.station.grid, e.target.name, e.target.grid,
    e.kind, e.label, e.band, e.notes].some(matches) ||
    e.attempts?.some(a => [a.note, a.band, a.result].some(matches)));
}
