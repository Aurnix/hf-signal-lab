import { useId, useRef, useState } from "react";
import { Download, MailOpen, X } from "lucide-react";
import { maxMessageBytes, parseB2 } from "../winlinkReader";
import "./winlinkReader.css";

type Message = ReturnType<typeof parseB2>;

function saveAttachment(attachment: Message["attachments"][number]) {
  if (!attachment.download) return;
  const url = URL.createObjectURL(new Blob([attachment.data.slice()], { type: "application/octet-stream" }));
  const link = document.createElement("a");
  link.download = attachment.download;
  link.href = url;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 10000);
}

export function WinlinkReader() {
  const dialog = useRef<HTMLDialogElement>(null);
  const generation = useRef(0);
  const title = useId();
  const [message, setMessage] = useState<Message | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const clear = () => {
    generation.current++;
    setBusy(false);
    setMessage(null);
    setError("");
  };

  async function read(file: File) {
    clear();
    const token = generation.current;
    if (file.size > maxMessageBytes) return setError("Choose a message up to 8 MiB.");
    setBusy(true);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (token === generation.current) setMessage(parseB2(bytes));
    } catch (err) {
      if (token === generation.current) setError(err instanceof Error ? err.message : "Unable to read this message.");
    } finally {
      if (token === generation.current) setBusy(false);
    }
  }

  return <>
    <button type="button" className="chrome-btn" data-help="winlink-reader" aria-haspopup="dialog"
      title="Read a local, uncompressed Winlink message" onClick={() => dialog.current?.showModal()}>
      <MailOpen size={13} aria-hidden/> Open B2F
    </button>
    <dialog ref={dialog} className="b2-reader" data-help="winlink-reader" aria-labelledby={title} onClose={clear}>
      <header>
        <MailOpen size={17} aria-hidden/>
        <h2 id={title}>Winlink · Local message</h2>
        <button className="chrome-btn" type="button" aria-label="Close message" onClick={() => dialog.current?.close()}><X size={16}/></button>
      </header>
      <p>Choose an uncompressed .b2f or .b2 message up to 8 MiB. Compressed radio captures are unsupported.</p>
      <input type="file" aria-label="Choose B2F message" accept=".b2f,.b2" onChange={e => {
        const file = e.currentTarget.files?.[0];
        e.currentTarget.value = "";
        if (file) void read(file);
      }}/>
      <p role="status">{busy ? "Reading message…" : "Read locally · No upload or automatic save · Close to clear"}</p>
      {error && <p role="alert">{error}</p>}
      {message && <article>
        <h3>{message.subject || "(No subject)"}</h3>
        <dl>
          {[
            ["From", message.from], ["To", message.to], ["Cc", message.cc],
            ["Date (UTC)", message.date], ["Message ID", message.id],
          ].map(([key, value]) => value && <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}
        </dl>
        <h4>Plain text · {message.bodyLength.toLocaleString()} B</h4>
        <pre tabIndex={0}>{message.body || "(No body)"}</pre>
        <h4>Attachments · {message.attachments.length}</h4>
        {message.attachments.map((f, i) => <div className="b2-attachment" key={i}>
          <bdi>{f.name}</bdi><span>{f.data.length.toLocaleString()} B</span>
          {f.download ? <button type="button" className="chrome-btn" title={f.download}
            aria-label={"Save GRIB · " + f.name} onClick={() => saveAttachment(f)}>
            <Download size={13} aria-hidden/> Save GRIB</button> : <span>View name only</span>}
        </div>)}
        {!!message.attachments.length && <p>Save is available for GRIB filenames with a matching file signature. The reader does not verify the sender or decode the forecast.</p>}
      </article>}
    </dialog>
  </>;
}
