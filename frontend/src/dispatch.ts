import type { HfRxPacketRecord } from "./types";

export type StagedRequest = { command: string; created: string };
export type DispatchTask = "compose" | "bulletins";

export function fmtAirtime(sec?: number): string {
  if (!sec || !Number.isFinite(sec) || sec < 0) return "—";
  if (sec < 0.1) return "<0.1s";
  if (sec < 10) return sec.toFixed(1) + "s";
  const seconds = Math.round(sec);
  return seconds < 60 ? seconds + "s" : Math.floor(seconds / 60) + "m " + String(seconds % 60).padStart(2, "0") + "s";
}

export function reviewRequest(draft: string, command: string) {
  const bytes = new TextEncoder().encode(command).length;
  const duplicate = draft.split(/\r?\n/).some(line => line.trim() === command);
  return {
    bytes, duplicate,
    seconds: (bytes * 8 / 4070).toFixed(2),
    merged: duplicate ? draft : draft + (draft && !draft.endsWith("\n") ? "\n" : "") + command,
  };
}

export function packetMatches(packet: HfRxPacketRecord, term: string) {
  const haystack = [packet.from_callsign, packet.station_name, packet.qth?.grid,
    packet.qth?.icao, packet.crc32_hex, packet.origin?.replaceAll("_", " ")]
    .join(" ").toLowerCase();
  return term.toLowerCase().trim().split(/\s+/).every(word => haystack.includes(word));
}

export function deletionAllowed(id: string, active: string | null, confirm: string | null, busy: boolean) {
  return !!id && id !== active && id === confirm && !busy;
}

export function extractErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const braceIdx = raw.indexOf("{");
  if (braceIdx !== -1) {
    try {
      const parsed = JSON.parse(raw.slice(braceIdx)) as { detail?: unknown; error?: unknown };
      if (typeof parsed.detail === "string" && parsed.detail.trim()) return parsed.detail.trim();
      if (typeof parsed.error === "string" && parsed.error.trim()) return parsed.error.trim();
    } catch {
      // fall back to raw message
    }
  }
  return raw;
}
