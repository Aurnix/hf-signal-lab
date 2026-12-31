import { FileText, X } from "lucide-react";
import { reviewRequest, type StagedRequest } from "../dispatch";
export type { StagedRequest } from "../dispatch";

interface Props {
  request: StagedRequest;
  draft: string;
  peer: string;
  insert: (draft: string) => void;
  dismiss: () => void;
}

export function DispatchTransfer({ request, draft, peer, insert, dismiss }: Props) {
  const { bytes, duplicate, seconds, merged } = reviewRequest(draft, request.command);
  return <section aria-label="Review staged request" style={{
    margin: "4px 7px", padding: "6px 8px", background: "var(--sel-bg)",
    border: "1px solid var(--accent)", borderRadius: "var(--radius)", fontSize: 11,
    overflowY: "auto", maxHeight: 126, flexShrink: 0,
  }}>
    <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
      <FileText size={12} /><strong>WX Dispatch · Saildocs</strong>
      <span>{request.created.slice(11, 19)}Z · {bytes} B · ~{seconds}s at Fireball 4.07 kbps nominal</span>
      <button className="btn-ghost" style={{ marginLeft: "auto" }} aria-label="Dismiss request" onClick={dismiss}><X size={12} /></button>
    </div>
    <code style={{ display: "block", overflowWrap: "anywhere", marginBlock: 5, color: "var(--text-value)" }}>{request.command}</code>
    <button className="btn-primary" disabled={duplicate || !peer} onClick={() => { insert(merged); dismiss(); }}>
      {duplicate ? "Already in draft" : draft ? "Append to draft" : "Insert into draft"} · {peer}
    </button>{" "} Simulator only · No email or RF
  </section>;
}
