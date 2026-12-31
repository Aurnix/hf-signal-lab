const encoder = new TextEncoder();

export function prepareMessage(draft: string) {
  const text = draft.trim();
  const rawBytes = encoder.encode(text).length;
  const estimatedBytes = rawBytes ? Math.max(8, Math.round(rawBytes / 2.6)) : 0;
  return { text, rawBytes, estimatedBytes, seconds: estimatedBytes * 8 / 4070 };
}

export function inScope(item: { peer?: string; dir: string }, peer: string | null, dir: string) {
  return (!peer || item.peer === peer) && (dir === "ALL" || item.dir === dir);
}

export function linkSummary(frames: readonly { rv: "RV0" | "RV1" | "RV2"; ok: boolean }[]) {
  const counts = { RV0: 0, RV1: 0, RV2: 0 };
  let errCount = 0;
  for (const f of frames) {
    counts[f.rv]++;
    if (!f.ok) errCount++;
  }
  const percent = (n: number) => Math.round(n * 100 / Math.max(1, frames.length));
  return {
    rv0Count: counts.RV0, rv1Count: counts.RV1, rv2Count: counts.RV2,
    rv0Pct: percent(counts.RV0), rv1Pct: percent(counts.RV1), rv2Pct: percent(counts.RV2),
    errCount, blerPct: frames.length ? errCount * 100 / frames.length : null,
  };
}

export function crcMismatch(detail?: string | null) {
  return !!detail && /CRC-32 mismatch|crc_ok=false/i.test(detail);
}
