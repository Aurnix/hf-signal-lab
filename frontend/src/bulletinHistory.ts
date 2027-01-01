import type { WinlinkProductPayload } from "./types";
import { bulletinBody } from "./bulletin.ts";

export type Issue = WinlinkProductPayload & { body: string };
export type SectionPin = { id: string; title: string };
export type BulletinHistory = { latest: Issue; previous?: Issue; pin?: SectionPin };
export type HistoryResult = {
  history: BulletinHistory;
  status: "first" | "changed" | "unchanged" | "stale" | "older";
};

const key = (id: string) => "hf-signal-lab.bulletin.v1." + id;
const maxChars = 160_000;
type StorageAccess = Pick<Storage, "getItem" | "setItem">;
export const normalizeText = (s: string) => s.replace(/\s+/g, " ").trim();
function time(issue: Issue) {
  const value = Date.parse(issue.fetched_at ?? "");
  return Number.isFinite(value) ? value : -Infinity;
}

export function newestHistory(stored?: BulletinHistory, active?: BulletinHistory) {
  if (!stored || !active) return stored ?? active;
  return time(stored.latest) > time(active.latest) ? stored : active;
}

// Compare retrieval times only. The bulletin's own issue and validity times
// remain in the two unmodified originals.
export function acceptBulletin(
  id: string, prior: BulletinHistory | undefined, result: WinlinkProductPayload,
): HistoryResult {
  const body = bulletinBody(id, result);
  if (!body) throw new Error(result.error || "No bulletin text available.");
  const latest = { ...result, body };
  if (!prior || prior.latest.id !== id) {
    return { history: { latest }, status: latest.stale ? "stale" : "first" };
  }
  if (latest.stale) return { history: prior, status: "stale" };
  if (time(latest) < time(prior.latest)) {
    return { history: prior, status: "older" };
  }
  if (normalizeText(latest.body) === normalizeText(prior.latest.body)) {
    return { history: { ...prior, latest }, status: "unchanged" };
  }
  return { history: { latest, previous: prior.latest, pin: prior.pin }, status: "changed" };
}

function isIssue(id: string, value: Issue | undefined) {
  return value?.id === id && value.ok === true && typeof value.body === "string" && !!value.body.trim() &&
    typeof value.title === "string" && typeof value.region === "string" &&
    (value.fetched_at == null || typeof value.fetched_at === "string") &&
    [value.raw_bytes, value.zlib_bytes, value.compression_ratio].every(n => n == null || Number.isFinite(n));
}

// A catalog item gets just two snapshots. Invalid browser data is never
// promoted into a comparison and a blocked store need not stop the reader.
export function readHistory(id: string, storage?: StorageAccess): BulletinHistory | undefined {
  try {
    const raw = (storage ?? window.localStorage).getItem(key(id));
    if (!raw || raw.length > maxChars) return;
    const pair: BulletinHistory = JSON.parse(raw);
    if (!isIssue(id, pair.latest)) return;
    const { latest, previous, pin } = pair;
    return {
      latest,
      previous: previous && isIssue(id, previous) && time(previous) <= time(latest)
        && normalizeText(previous.body) !== normalizeText(latest.body) ? previous : undefined,
      pin: pin && typeof pin.title === "string" && typeof pin.id === "string" && pin.id ? pin : undefined,
    };
  } catch {
    return;
  }
}

export function saveHistory(history: BulletinHistory, storage?: StorageAccess): boolean {
  try {
    const target = storage ?? window.localStorage;
    const id = history.latest.id;
    const stored = readHistory(id, target);
    if (stored && time(stored.latest) > time(history.latest)) return false;
    const value = JSON.stringify(history);
    // Ten catalog products share the origin with layouts and the DX notebook.
    if (value.length > maxChars) return false;
    target.setItem(key(id), value);
    return true;
  } catch {
    return false;
  }
}
