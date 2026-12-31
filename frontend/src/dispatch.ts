import type { HfRxPacketRecord } from "./types";

export type StagedRequest = { command: string; created: string };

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
