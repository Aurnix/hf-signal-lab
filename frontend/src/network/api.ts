import { newId } from "./shared.ts";
import type { ExchangeTarget, Station, StationActions } from "./types";

export interface StationInfo extends Station {
  relay: boolean;
  routes: Record<string, string>;
  transit: number;
  receipts: number;
  events: {seq: number; ts: number; peer: string; id: string; event: string; detail: string}[];
}
export interface StationSnapshot { station: StationInfo | null; profiles: string[]; modem: boolean }
export interface LinkSettings { snr_db: number; turnaround_ms: number }
export interface TransferState { files: number; bytes: number; total: number }
export interface PartialTransfers { incoming: TransferState; outgoing: TransferState }
export interface Report extends Partial<PartialTransfers> {
  peer: string; sent: number; received: number; receipts: number; duplicates: number; relayed: number;
  wire_bytes: number; seconds: number; attempts: number; chunks: number; errors: string[]; more: boolean;
  mcs?: string | number;
  saved_bursts?: number; standalone_seconds?: number | null; saved_seconds?: number | null;
  transport_bytes?: number; rounds?:number; acked?:number;
}
export interface FileInfo {
  sender: string; recipient: string; records: number; chunks: number; acks: number;
  wire_bytes: number; payload_bytes: number;
}
export interface ImportReport {
  sender: string; received: number; relayed: number; receipts: number; acked: number;
  duplicates: number; partial_bytes: number; partial_total_bytes: number; partial_files: number;
  errors: string[];
}

export async function stationRequest<T>(station: string, op: string, data: Record<string, unknown> = {}): Promise<T> {
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), op==="sync" ? 450000 :
    op==="speed" ? 165000 : op==="mailbox_poll" || op==="mailbox_link_poll" ? 65000 : 30000);
  try {
    const response = await fetch("/api/network/station", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Signal-Lab": "network" },
      body: JSON.stringify({...data, station, op}), cache: "no-store", signal:abort.signal,
    });
    const parsed = await response.json().catch(() => null);
    if (!response.ok || !parsed || typeof parsed!=="object" || !("result" in parsed))
      throw new Error(typeof parsed?.detail === "string" ? parsed.detail : "Station unavailable. Try again.");
    return parsed.result;
  } catch (err) {
    if (abort.signal.aborted) throw new Error("Station took too long. Check Activity before retrying.");
    throw err;
  } finally { clearTimeout(timeout); }
}

// Keep a draft's callbacks bound to the profile that created it, even across view switches.
export function stationActions(call: string, refresh: () => Promise<void>, settings: () => LinkSettings) {
  async function change<T>(op: string, data: Record<string, unknown>): Promise<T> {
    const result = await stationRequest<T>(call, op, data);
    // The write has committed. A failed refresh must never turn it into a failed send.
    await refresh();
    return result;
  }
  const actions: Omit<StationActions, "station" | "sync" | "openMail" | "openDM" | "target" | "clearTarget" | "notify"> = {
    send: ({id = newId(), draft_id, draft_version, ...input}) =>
      change("queue", {id, draft_id, draft_version, input}),
    saveDraft: ({id, version, ...input}) => change("save", {id, version, input}),
    deleteDraft: (id, version) => change("delete", {id, version}),
    flag: (ids, flags) => change("flag", {ids, flags}),
    contact: (call, name, note) => change("contact", {call, name, note}),
    forgetContact: call => change("contact", {call, name: null}),
    join: (topic, description) => change("topic", {topic, description, join: true}),
    leave: topic => change("topic", {topic, join: false}),
    retry: id => change("retry", {id}),
    estimate: input => stationRequest(call, "estimate", {input, ...settings()}),
    fileUrl: (id, index) => "/api/network/attachment?" + new URLSearchParams({
      station: call, id, index: String(index),
    }),
  };
  return actions;
}

export function newest(current: StationSnapshot | null, update: StationSnapshot, call: string): StationSnapshot {
  const previous = current?.station?.callsign === call ? current.station : null;
  const candidate = update.station?.callsign === call ? update.station : null;
  const station = previous && (!candidate || previous.revision > candidate.revision) ? previous : candidate;
  return { ...update, station };
}

export function suggestPeer(station: StationInfo, profiles: string[], selected?: ExchangeTarget) {
  const candidate = selected ?? station.messages.find(m => m.to && !m.trashed && (m.status === "queued" || m.status === "failed"));
  if (candidate?.to) {
    if (candidate.hop_limit === 0) return candidate.to;
    return station.routes[candidate.to] || station.routes["*"] || candidate.to;
  }
  return profiles.find(call => call !== station.callsign) || station.contacts[0]?.call || "";
}

export function errorText(err: unknown) {
  return err instanceof Error ? err.message : "Station update failed. Try again.";
}
