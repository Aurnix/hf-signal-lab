import { useEffect, useRef, useState } from "react";
import { Download, Paperclip, X } from "lucide-react";
import { stationRequest } from "./api";
import { formatBytes } from "./shared";
import { useStation } from "./station";
import { copyMailFiles, decodeFile, saveMailFile, type MailImport } from "./mailFiles";
import { fileSize, newMail } from "./mailModel";
import type { Content, Message } from "./types";

export function MailImportReview({ value, close, approve }: {
  value: MailImport;
  close: () => void;
  approve: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  const { content, warnings } = value;
  return <dialog className="sm-contacts sm-review" ref={ref} aria-label="Review imported message" onClose={close}>
    <div className="sm-pane-top">
      <h2>Review imported message</h2>
      <button aria-label="Close import" onClick={close}><X/></button>
    </div>
    <p>Check the recipient and files. Creating a local draft leaves your existing drafts intact.</p>
    <p>To · <strong>{content.to || "Choose a station in the editor"}</strong></p>
    <p>Subject · <strong><bdi>{content.subject || "(No subject)"}</bdi></strong></p>
    {!!warnings.length && <div className="sm-notice" role="status">{warnings.map((w,i) => <bdi key={i}>{w}</bdi>)}</div>}
    <pre tabIndex={0}>{content.body || "(No body)"}</pre>
    {content.files?.map((f,i) => <p key={i}><Paperclip/> <bdi>{f.name}</bdi> · {formatBytes(fileSize(f))}</p>)}
    <div className="sm-replies">
      <button className="sm-primary" onClick={approve}>Create draft</button>
      <button onClick={close}>Cancel</button>
    </div>
  </dialog>;
}

export function MailExport({ source }: { source: Message | Content }) {
  const api = useStation();
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  async function download() {
    setBusy(true);
    try {
      let sender = api.station.callsign;
      let input: Content & { created?: number };
      if ("sender" in source) {
        sender = source.sender;
        const files = await copyMailFiles(source, api.fileUrl);
        input = { ...newMail({ to: source.to, body: source.body, subject: source.subject,
          priority: source.priority, files }), created: source.created };
      } else input = source;
      const result = await stationRequest<{ data: string }>(api.station.callsign, "build_eml", { sender, input });
      if (mounted.current) saveMailFile("Skywave-Message.eml", decodeFile(result.data));
    } catch (err) {
      if (mounted.current) api.notify(err instanceof Error ? err.message : "Could not save the email.", "err");
    } finally { if (mounted.current) setBusy(false); }
  }
  return <button type="button" disabled={busy} title="Save text and files with CALL@fireball.invalid addresses"
    onClick={() => void download()}><Download/>{busy ? "Preparing…" : "Save .eml"}</button>;
}
