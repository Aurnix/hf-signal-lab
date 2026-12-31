import { useRef, useState } from "react";
import { X } from "lucide-react";

export function MailDraft({ command, copy }: { command: string; copy: (value: string) => Promise<boolean> }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [status, setStatus] = useState("");
  const sequence = useRef(0);
  const fields = [["To", "query@saildocs.com"], ["Subject", "GRIB"], ["Body", command]];
  async function transfer(name: string, value: string) {
    const request = ++sequence.current;
    const ok = await copy(value).catch(() => false);
    if (request === sequence.current) setStatus(ok ? name + " copied" : "Select the " + name + " field and copy it manually.");
  }
  return <>
    <button className="chrome-btn" type="button" disabled={!command}
      title="Review and copy fields to Winlink or another mail client" aria-haspopup="dialog"
      onClick={() => { setStatus(""); ref.current?.showModal(); }}>Mail draft</button>
    <dialog ref={ref} aria-labelledby="mail-title" className="display-dialog mail-draft" onClose={() => sequence.current++}>
      <header><h2 id="mail-title">Saildocs · Winlink handoff</h2>
        <button className="chrome-btn" aria-label="Close mail draft" onClick={() => ref.current?.close()}><X size={15}/></button>
      </header>
      <strong>Draft only · No email or RF sent</strong>
      <p>Start a new plain-text message in Winlink or your mail client. Copy each field separately. Keep the request on one line without a signature.</p>
      {fields.map(([name,value]) => <div className="mail-line" key={name}>
        <label>{name}
          <textarea readOnly value={value} rows={name === "Body" ? 4 : 1} onFocus={e => e.target.select()}/>
        </label>
        <button type="button" className="chrome-btn" onClick={() => void transfer(name,value)}>Copy {name}</button>
      </div>)}
      <p role="status">{status || "Check the recipient and area before sending in your mail client."}</p>
    </dialog>
  </>;
}
