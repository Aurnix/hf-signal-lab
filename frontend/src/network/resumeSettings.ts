import type { LinkSettings } from "./api";

// Only remember operator-selected simulation settings while the pair has
// work in flight. The byte offsets and receipts always come from SQLite.
type Pending = LinkSettings & { rounds: number };
const key = (station:string,peer:string) => "skywave.hf.pending.v1."+station+"."+peer;

export function pendingHF(station:string,peer:string):Pending|null {
  try {
    const raw = localStorage.getItem(key(station,peer));
    if (!raw) return null;
    const {snr_db,turnaround_ms,rounds} = JSON.parse(raw);
    if (![5,10,15,20].includes(snr_db) || !Number.isInteger(turnaround_ms)
      || turnaround_ms<0 || turnaround_ms>5000 || ![1,2,3,4].includes(rounds)) return null;
    return {snr_db,turnaround_ms,rounds};
  } catch { return null; }
}

export function savePendingHF(station:string,peer:string,pending:Pending|null) {
  try {
    const name=key(station,peer);
    if (pending) {
      const {snr_db,turnaround_ms,rounds}=pending;
      localStorage.setItem(name,JSON.stringify({snr_db,turnaround_ms,rounds}));
    } else localStorage.removeItem(name);
  } catch { /* The station still records its own checkpoints. */ }
}
