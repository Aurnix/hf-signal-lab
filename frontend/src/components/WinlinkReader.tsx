import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ArrowLeft, ChevronLeft, ChevronRight, Download, MailOpen, Paperclip, Reply, X } from "lucide-react";
import type { parseB2 } from "../winlinkReader";
import type { MessageDraft } from "../winlink";
import { matchesMail, maxFiles, readMessages, replyDraft, replyExcerpt, type LocalMessage, type MailFilter } from "../mailTools";
import { MessageEditor } from "./MailDraft";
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
  const [files, setFiles] = useState<LocalMessage[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<MailFilter>("all");
  const [selected, setSelected] = useState(0);
  const [replying, setReplying] = useState(false);
  const [drafts, setDrafts] = useState<Partial<Record<number, MessageDraft>>>({});
  const [confirm, setConfirm] = useState(false);
  const activeRow = useRef<HTMLButtonElement>(null);
  const draftCount = Object.keys(drafts).length;
  // Use local indices, never sender-supplied message IDs, as draft keys.
  // Keep a search of large bodies out of the keystroke path while replying.
  const searchable = useMemo(() => files.map((_, i) => i)
    .filter(i => matchesMail(files[i], search, filter === "drafts" ? "all" : filter)), [files, search, filter]);
  const matches = filter === "drafts" ? searchable.filter(i => drafts[i]) : searchable;
  const position = Math.max(0, matches.indexOf(selected));
  const active = matches[position];
  const current = files[active];
  const message = current?.message;
  const excerpt = useMemo(() => message ? replyExcerpt(message.body) : "", [message]);
  const original = useMemo(() => message ? replyDraft(message) : null, [message]);
  useEffect(() => () => { generation.current++; }, []);
  useEffect(() => {
    if (!replying && !confirm) activeRow.current?.scrollIntoView({ block: "nearest" });
  }, [active, replying, confirm]);

  function clear() {
    generation.current++;
    setBusy(false);
    setFiles([]);
    setErrors([]);
    setDrafts({});
    setSelected(0);
    setReplying(false);
    setConfirm(false);
    setSearch("");
    setFilter("all");
  }

  function close() {
    if (draftCount) {
      setConfirm(true);
      dialog.current?.scrollTo(0, 0);
    } else dialog.current?.close();
  }

  async function read(picked: File[]) {
    const token = ++generation.current;
    setBusy(true);
    setErrors([]);
    const result = await readMessages(picked, files, () => token !== generation.current);
    if (!result) return;
    setBusy(false);
    setErrors(result.errors);
    if (result.added.length) {
      setFiles([...files, ...result.added]);
      setSelected(files.length);
      setSearch("");
      setFilter("all");
    }
  }

  function viewReply(value: boolean) {
    setSelected(active);
    setReplying(value);
    dialog.current?.scrollTo(0, 0);
  }

  return <>
    <button type="button" className="chrome-btn" data-help="winlink-reader" aria-haspopup="dialog"
      title="Read and reply to saved Winlink messages" onClick={() => dialog.current?.showModal()}>
      <MailOpen size={13} aria-hidden/> Open B2F
    </button>
    <dialog ref={dialog} className="b2-reader" data-help="winlink-reader" aria-labelledby={title}
      data-list={files.length > 1 && !replying && !confirm} onClose={clear}
      onCancel={e => {
        e.preventDefault();
        if (confirm) setConfirm(false);
        else if (replying) viewReply(false);
        else close();
      }}>
      <header>
        <MailOpen size={17} aria-hidden/>
        <h2 id={title}>{replying ? "Winlink · Reply draft" : "Winlink · Local messages"}</h2>
        <button className="chrome-btn" type="button" aria-label="Close message" onClick={close}><X size={16}/></button>
      </header>
      {confirm ? <section className="b2-confirm" role="alert">
        <h3>Clear all messages and {draftCount} reply {draftCount === 1 ? "draft" : "drafts"}?</h3>
        <p>These drafts are only in the reader. Download or copy them first if you want to keep them.</p>
        <div className="b2-bar">
          <button type="button" autoFocus className="chrome-btn accent" onClick={() => setConfirm(false)}>Keep reviewing</button>
          <button type="button" className="chrome-btn" onClick={() => dialog.current?.close()}>Close and clear</button>
        </div>
      </section> : replying && message && original ? <section className="mail-draft" data-help="mail">
        <button className="chrome-btn" type="button" onClick={() => viewReply(false)}><ArrowLeft size={14}/> Back to message</button>
        <p>From <bdi>{message.from}</bdi> · {original.to ? "Verify the sender before using this address." : "Enter a single recipient manually."}</p>
        <p>Reply to sender only · No email or RF sent · Closing the reader clears replies.</p>
        <MessageEditor key={active} draft={drafts[active] ?? original} excerpt={excerpt}
          onChange={next => setDrafts(prev => ({ ...prev, [active]: next }))}/>
      </section> : <>
        <p>Open uncompressed .b2f or .b2 files. Up to {maxFiles} messages, 8 MiB each and 24 MiB total. Compressed radio captures are unsupported.</p>
        <input type="file" multiple aria-label="Choose B2F message" accept=".b2f,.b2" disabled={busy || files.length >= maxFiles}
          onChange={e => {
            const chosen = Array.from(e.currentTarget.files ?? []);
            e.currentTarget.value = "";
            if (chosen.length) void read(chosen);
          }}/>
        <p role="status">{busy ? "Reading messages…" : "Local only · No upload or automatic save · Close to clear"}</p>
        {!!errors.length && <div className="b2-errors" role="alert">
          {errors.map((error, i) => <p key={i}><bdi>{error}</bdi></p>)}
        </div>}
        {files.length > 1 && <div className="b2-bar b2-filters">
          <input type="search" placeholder="Search mail and filenames" aria-label="Search local messages"
            autoComplete="off" value={search} onChange={e => setSearch(e.target.value)}/>
          <select aria-label="Filter local messages" value={filter} onChange={e => setFilter(e.target.value as MailFilter)}>
            <option value="all">All messages</option>
            <option value="attachments">With files</option>
            <option value="grib">GRIB available</option>
            <option value="drafts">Reply drafts ({draftCount})</option>
          </select>
          <span>{matches.length ? position + 1 : 0} of {matches.length}</span>
          <button className="chrome-btn" type="button" disabled={position === 0} aria-label="Previous message"
            onClick={() => setSelected(matches[position - 1])}><ChevronLeft size={15}/></button>
          <button className="chrome-btn" type="button" disabled={position + 1 >= matches.length} aria-label="Next message"
            onClick={() => setSelected(matches[position + 1])}><ChevronRight size={15}/></button>
        </div>}
        {!!files.length && !matches.length && <p>No matching messages.{" "}
          <button type="button" className="chrome-btn" onClick={() => { setSearch(""); setFilter("all"); }}>Clear filters</button>
        </p>}
        {message && <div className="b2-layout">
          {files.length > 1 && <nav aria-label="Local messages">
            {matches.map(i => {
              const row = files[i].message;
              return <button type="button" key={i} ref={i === active ? activeRow : null}
                aria-current={i === active} onClick={() => setSelected(i)}>
                <span><bdi>{row.from}</bdi>{!!row.attachments.length && <Paperclip size={13} aria-label="Attachment"/>}</span>
                <bdi>{row.subject || "(No subject)"}</bdi>
                <small>{drafts[i] && <em>Draft · </em>}{row.date || files[i].name}</small>
              </button>;
            })}
          </nav>}
          <article key={active}>
            <div className="b2-bar">
              <h3><bdi>{message.subject || "(No subject)"}</bdi></h3>
              <button className="chrome-btn accent" type="button" disabled={busy} onClick={() => viewReply(true)}>
                <Reply size={14}/>{drafts[active] ? "Resume reply" : "Draft reply"}
              </button>
            </div>
            <dl>
              {[
                ["From", message.from], ["To", message.to], ["Cc", message.cc], ["Date (UTC)", message.date],
                ["Message ID", message.id], ["File", current.name],
              ].map(([key, value]) => value && <div key={key}><dt>{key}</dt><dd><bdi>{value}</bdi></dd></div>)}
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
          </article>
        </div>}
      </>}
    </dialog>
  </>;
}
