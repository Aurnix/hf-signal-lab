import { useEffect, useId, useRef, useState } from "react";
import { Copy, Download, X } from "lucide-react";
import { useWorkspaceState } from "../workspace";
import { blankMessage, expressTemplate, saildocsMessage } from "../winlink";
import "./mailDraft.css";

interface Props {
  command: string;
  copy?: (value: string) => Promise<boolean>;
}

async function copyPlainText(value: string) {
  await navigator.clipboard.writeText(value);
  return true;
}

export function MailDraft({ command, copy = copyPlainText }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [plain, setPlain] = useWorkspaceState("winlink.message", blankMessage);
  const [request, setRequest] = useState(!!command);
  const saildocs = request && !!command;
  const draft = saildocs ? saildocsMessage(command) : plain;
  const result = expressTemplate(draft, saildocs);
  const [status, setStatus] = useState("");
  const sequence = useRef(0);
  const fields = [["To", "to"], ["Subject", "subject"], ["Body", "body"]] as const;
  const [preview, setPreview] = useState(false);
  const resetFeedback = () => { sequence.current++; setStatus(""); };
  useEffect(() => { if (saildocs) resetFeedback(); }, [command, saildocs]);

  async function transfer(name: string, value: string) {
    const token = ++sequence.current;
    const ok = await copy(value).catch(() => false);
    if (token !== sequence.current) return;
    if (!ok && name === "Template") setPreview(true);
    setStatus(ok ? name + " copied" : "Select the " + name + " text and copy it manually.");
  }

  function download() {
    if (!result.text) return;
    resetFeedback();
    const url = URL.createObjectURL(new Blob([result.text], { type: "text/plain;charset=us-ascii" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = saildocs ? "SignalLab-GRIB.txt" : "SignalLab-Message.txt";
    try {
      anchor.click();
      setStatus("Download requested. Place the .txt file in your callsign’s Templates folder.");
    } finally {
      window.setTimeout(() => URL.revokeObjectURL(url), 15000);
    }
  }

  function choose(query: boolean) {
    resetFeedback();
    setPreview(false);
    setRequest(query);
  }

  return <>
    <button className="chrome-btn" type="button" data-help="mail"
      title="Prepare a Winlink Express template or copy a message" aria-haspopup="dialog"
      onClick={() => { choose(!!command); ref.current?.showModal(); }}>{command ? "Mail draft" : "Winlink draft"}</button>
    <dialog ref={ref} aria-labelledby={titleId} className="display-dialog mail-draft" onClose={resetFeedback}>
      <header><h2 id={titleId}>Winlink Express · Message template</h2>
        <button className="chrome-btn" aria-label="Close mail draft" onClick={() => ref.current?.close()}><X size={15}/></button>
      </header>
      <div className="mail-switch">
        {command && <div role="group" aria-label="Message type">
          <button type="button" className="chrome-btn" aria-pressed={saildocs} onClick={() => choose(true)}>Saildocs</button>
          <button type="button" className="chrome-btn" aria-pressed={!saildocs} onClick={() => choose(false)}>Plain text</button>
        </div>}
        <strong>Draft only · No email or RF sent</strong>
      </div>
      <p>{saildocs
        ? "Check the forecast area and hours. Keep the query on one line without a signature."
        : "One callsign or email address. Your plain-text draft stays in this tab until reload."}</p>
      {fields.map(([name,key]) => {
        const props = {
          value: draft[key], readOnly: saildocs, spellCheck: false, autoComplete: "off",
          onChange: (e: React.ChangeEvent<HTMLTextAreaElement | HTMLInputElement>) => {
            resetFeedback();
            setPlain({ ...plain, [key]: e.target.value });
          },
          onFocus: (e: React.FocusEvent<HTMLTextAreaElement | HTMLInputElement>) => {
            if (saildocs) e.target.select();
          },
        };
        return <div className="mail-line" key={name}>
          <label>{name}
            {key === "body" ? <textarea {...props} rows={saildocs ? 3 : 5}/> : <input type="text" {...props}/>}
          </label>
          <button type="button" className="chrome-btn" disabled={!draft[key]}
            onClick={() => void transfer(name, draft[key])}>Copy {name}</button>
        </div>;
      })}
      <div className="mail-actions">
        <button className="chrome-btn accent" type="button" disabled={!result.text} onClick={download}>
          <Download size={14}/> Download template (.txt)
        </button>
        <button className="chrome-btn" type="button" disabled={!result.text}
          onClick={() => result.text && void transfer("Template", result.text)}>
          <Copy size={13}/> Copy template
        </button>
        {result.text && <span>{result.text.length.toLocaleString()} B file</span>}
      </div>
      {result.error && <p className="mail-error">{result.error}</p>}
      {result.text && <details open={preview} onToggle={e => setPreview(e.currentTarget.open)}>
        <summary>Template preview</summary>
        <textarea readOnly rows={6} aria-label="Template" value={result.text} onFocus={e => e.target.select()}/>
      </details>}
      <div className="mail-guide">
        <strong>Open in Winlink Express</strong>
        <ol>
          <li>Place the .txt file in your callsign’s Templates folder. Or choose Message → Templates → Add, paste the copied template and save.</li>
          <li>Open a new message → Select Template → your callsign. Verify all recipients and the body before posting to the Outbox.</li>
        </ol>
      </div>
      <p role="status">{status || "The exported file contains the message in plain text."}</p>
    </dialog>
  </>;
}
