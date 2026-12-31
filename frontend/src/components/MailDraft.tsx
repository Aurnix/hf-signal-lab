import { useId, useRef, useState } from "react";
import { CheckCircle2, Copy, Download, Undo2, X } from "lucide-react";
import { useWorkspaceState } from "../workspace";
import { blankMessage, expressTemplate, saildocsMessage, type MessageDraft } from "../winlink";
import { nextPrompt, plainPunctuation, starters, startMessage } from "../mailTools";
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
  const [open, setOpen] = useState(false);
  const saildocs = request && !!command;
  const draft = saildocs ? saildocsMessage(command) : plain;
  return <>
    <button className="chrome-btn" type="button" data-help="mail"
      title="Prepare a Winlink Express template or copy a message" aria-haspopup="dialog"
      onClick={() => { setOpen(true); setRequest(!!command); ref.current?.showModal(); }}>{command ? "Mail draft" : "Winlink draft"}</button>
    <dialog ref={ref} aria-labelledby={titleId} className="display-dialog mail-draft" onClose={() => setOpen(false)}>
      <header><h2 id={titleId}>Winlink Express · Message template</h2>
        <button className="chrome-btn" type="button" aria-label="Close mail draft" onClick={() => ref.current?.close()}><X size={15}/></button>
      </header>
      <div className="mail-switch">
        {command && <div role="group" aria-label="Message type">
          <button type="button" className="chrome-btn" aria-pressed={saildocs} onClick={() => setRequest(true)}>Saildocs</button>
          <button type="button" className="chrome-btn" aria-pressed={!saildocs} onClick={() => setRequest(false)}>Plain text</button>
        </div>}
        <strong>Draft only · No email or RF sent</strong>
      </div>
      <p>{saildocs
        ? "Check the forecast area and hours. Keep the query on one line without a signature."
        : "One callsign or email address. Your plain-text draft stays in this tab until reload."}</p>
      {open && <MessageEditor key={saildocs ? command : "plain"} draft={draft} onChange={setPlain}
        saildocs={saildocs} copy={copy}/>}
    </dialog>
  </>;
}

interface EditorProps {
  draft: MessageDraft;
  onChange: (draft: MessageDraft) => void;
  saildocs?: boolean;
  copy?: Props["copy"];
  excerpt?: string;
}

// The reader supplies its own in-memory draft. Imported mail never enters
// the independent workspace draft used by Comms and Dispatch.
export function MessageEditor({ draft, onChange, saildocs = false, copy = copyPlainText, excerpt }: EditorProps) {
  const body = useRef<HTMLTextAreaElement>(null);
  const prompt = nextPrompt(draft.body);
  const result = prompt ? { text: null, error: "Replace each [fill in] prompt or remove its line." }
    : expressTemplate(draft, saildocs);
  const ascii = plainPunctuation(draft);
  const [clearRequested, setClearRequested] = useState(false);
  const [undo, setUndo] = useState<MessageDraft | null>(null);
  const [status, setStatus] = useState("");
  const sequence = useRef(0);
  const fields = [["To", "to"], ["Subject", "subject"], ["Body", "body"]] as const;
  const [preview, setPreview] = useState(false);
  const resetFeedback = () => { sequence.current++; setStatus(""); };
  function update(next: MessageDraft, reversible = false) {
    resetFeedback();
    setClearRequested(false);
    setUndo(reversible ? draft : null);
    onChange(next);
  }

  function focusPrompt(value: string) {
    const range = nextPrompt(value);
    if (!range) return;
    requestAnimationFrame(() => {
      body.current?.focus();
      body.current?.setSelectionRange(range.start, range.end);
    });
  }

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
    anchor.download = saildocs ? "Skywave-GRIB.txt" : excerpt !== undefined ? "Skywave-Reply.txt" : "Skywave-Message.txt";
    try {
      anchor.click();
      setStatus("Download requested. Place the .txt file in your callsign’s Templates folder.");
    } finally {
      window.setTimeout(() => URL.revokeObjectURL(url), 15000);
    }
  }

  return <div className="mail-editor">
      {!saildocs && <div className="mail-tools">
        {!draft.body && excerpt === undefined && <>
          <span>Start with</span>
          {starters.map(starter => <button key={starter.name} type="button" className="chrome-btn" onClick={() => {
            const next = startMessage(draft, starter);
            update(next, true);
            focusPrompt(next.body);
          }}>{starter.name}</button>)}
        </>}
        {prompt && <button className="chrome-btn" type="button" onClick={() => focusPrompt(draft.body)}>Next blank</button>}
        {undo && <button className="chrome-btn" type="button" onClick={() => update(undo)}><Undo2 size={13}/>Undo</button>}
        {!undo && excerpt === undefined && (draft.body || draft.subject || draft.to) && (clearRequested ? <>
          <span className="mail-new">Clear this draft?</span>
          <button className="chrome-btn" type="button" onClick={() => setClearRequested(false)}>Keep</button>
          <button className="chrome-btn" type="button" onClick={() => update(blankMessage, true)}>Clear draft</button>
        </> : <button className="chrome-btn mail-new" type="button" onClick={() => setClearRequested(true)}>New draft</button>)}
      </div>}
      {excerpt && <details>
        <summary>Review original excerpt</summary>
        <pre>{excerpt}</pre>
        <button className="chrome-btn" type="button" disabled={draft.body.includes(excerpt)}
          onClick={() => update({ ...draft, body: draft.body ? draft.body + "\n\n" + excerpt : excerpt }, true)}>
          Append excerpt to reply
        </button>
      </details>}
      {fields.map(([name,key]) => {
        const props = {
          value: draft[key], readOnly: saildocs, spellCheck: false, autoComplete: "off",
          onChange: (e: React.ChangeEvent<HTMLTextAreaElement | HTMLInputElement>) => {
            update({ ...draft, [key]: e.target.value });
          },
          onFocus: (e: React.FocusEvent<HTMLTextAreaElement | HTMLInputElement>) => {
            if (saildocs) e.target.select();
          },
        };
        return <div className="mail-line" key={name}>
          <label>{name}
            {key === "body" ? <textarea ref={body} {...props} rows={saildocs ? 3 : 6}/> : <input type="text" {...props}/>}
          </label>
          <button type="button" className="chrome-btn" disabled={!draft[key]}
            onClick={() => void transfer(name, draft[key])}>Copy {name}</button>
        </div>;
      })}
      <div className="mail-check">
        <span>{new TextEncoder().encode(draft.body).length.toLocaleString()} B body · UTF-8</span>
        {result.text && <span className="mail-ready"><CheckCircle2 size={13}/> Ready · {result.text.length.toLocaleString()} B file</span>}
      </div>
      {result.error && <p className="mail-error">{result.error}</p>}
      {!saildocs && (ascii.body !== draft.body || ascii.subject !== draft.subject) &&
        <button type="button" className="chrome-btn" onClick={() => update(ascii, true)}>Use plain punctuation</button>}
      <div className="mail-actions">
        <button className="chrome-btn accent" type="button" disabled={!result.text} onClick={download}>
          <Download size={14}/> Download template (.txt)
        </button>
        <button className="chrome-btn" type="button" disabled={!result.text}
          onClick={() => result.text && void transfer("Template", result.text)}>
          <Copy size={13}/> Copy template
        </button>
      </div>
      {result.text && <details open={preview} onToggle={e => setPreview(e.currentTarget.open)}>
        <summary>Template preview</summary>
        <textarea readOnly rows={6} aria-label="Template" value={result.text} onFocus={e => e.target.select()}/>
      </details>}
      <details className="mail-guide">
        <summary>Open in Winlink Express</summary>
        <ol>
          <li>Place the .txt file in your callsign’s Templates folder. Or choose Message → Templates → Add, paste the copied template and save.</li>
          <li>Open a new message → Select Template → your callsign. Verify all recipients and the body before posting to the Outbox.</li>
        </ol>
      </details>
      <p role="status">{status || "The exported file contains the message in plain text."}</p>
  </div>;
}
