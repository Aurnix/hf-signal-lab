import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { ChevronLeft, Clock3, Download, ImagePlus, Paperclip, Save, Send, Trash2, X } from "lucide-react";
import { nextPrompt, starters, startMessage } from "../mailTools";
import { expressTemplate } from "../winlink";
import { useStation } from "./station";
import { AttachWeather } from "./WeatherAttachment";
import { formatBytes, readUploads, validCall } from "./shared";
import { bytes, dateLabel, draftDifferences, fileError, fileSize, isDraftSaveKey, queueError, type DraftSession } from "./mailModel";
import { decodeFile, saveMailFile } from "./mailFiles";
import { photoName, photoRoom } from "./channelPhotoTools";
import { MailPhotoPicker } from "./MailPhoto";
import { hfLimitExceeded, mailWithPhoto, pastedMailText, splitMailFiles, type MailPhoto } from "./mailPhotos";
import { MailExport } from "./MailTransfer";
import type { Content, Draft, Estimate, Priority, Upload } from "./types";

interface Props {
  session: DraftSession;
  busy: boolean;
  onBusy: (value: boolean) => void;
  onQueue: () => void;
  onClose: () => void;
  onCopy: () => void;
  onDiscard: () => void;
}

function Airtime({ mail, valid }: { mail: Content; valid: boolean }) {
  const { estimate } = useStation();
  const [value, setValue] = useState<Estimate | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    setValue(null);
    setError("");
    if (!valid) return;
    let active = true;
    const timer = setTimeout(() => {
      estimate(mail).then(v => { if (active) setValue(v); })
        .catch(err => { if (active) setError(err instanceof Error ? err.message : "Estimate unavailable"); });
    }, 400);
    return () => { active = false; clearTimeout(timer); };
  }, [mail, valid, estimate]);
  if (!valid) return null;
  return <><span className="sm-estimate" title={error || (value ?
    "One-way estimate including the Direct link ACK, excluding the Network return receipt. " +
    value.snr_db + " dB · MCS " + value.mcs + " · " + value.turnaround_ms + " ms turnaround" : "")}>
    <Clock3 size={14}/>{value ? <>~{value.seconds.toFixed(1)} s air · {formatBytes(value.wire_bytes)} ·
      {" "}{value.chunks} {value.chunks === 1 ? "chunk" : "chunks"}</> : error || "Estimating airtime…"}
  </span>
  {value && hfLimitExceeded(value.wire_bytes) && <small role="status" className="sm-hf-warning">
    Over 32 KiB for a single HF run. Use HF resume, wideband, local copy or Files.
  </small>}</>;
}

function NewerDraft({ local, saved }: { local: Content; saved: Draft }) {
  const fields = draftDifferences(local, saved);
  return <details className="sm-compare">
    <summary>Review saved version · {dateLabel(saved.updated, true)}</summary>
    <div>
      <p>Changed fields · {fields.join(", ")}</p>
      <p>To · <bdi>{saved.to || "No recipient"}</bdi></p>
      <strong><bdi>{saved.subject || "(No subject)"}</bdi></strong>
      <pre tabIndex={0}>{saved.body || "(No body)"}</pre>
      {saved.files?.map((file, i) => <p key={i}><Paperclip/> <bdi>{file.name}</bdi> · {formatBytes(fileSize(file))}</p>)}
      <small>{["Low", "Normal", "High"][saved.priority ?? 1]} priority · {saved.ttl_days ?? 14} days ·
        {" "}Hop limit {saved.hop_limit ?? 5}</small>
    </div>
  </details>;
}

export function MailEditor({ session, busy, onBusy, onQueue, onClose, onCopy, onDiscard }: Props) {
  const { station, notify } = useStation();
  const { content: mail, version, saving, dirty, error } = useSyncExternalStore(session.subscribe, session.get);
  const attachment = useRef<HTMLInputElement>(null);
  const photoInput = useRef<HTMLInputElement>(null);
  const [photos, setPhotos] = useState<MailPhoto[]>([]);
  const [dropping, setDropping] = useState(false);
  const photo = photos[0];
  useEffect(() => {
    if (!photo) return;
    onBusy(true);
    return () => onBusy(false);
  }, [photo, onBusy]);
  const body = useRef<HTMLTextAreaElement>(null);
  const recovery = useRef<HTMLDivElement>(null);
  const contacts = useId();
  const [confirm, setConfirm] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const text = { to: mail.to ?? "", subject: mail.subject ?? "", body: mail.body };
  const prompt = nextPrompt(mail.body);
  const problem = queueError(mail, station.callsign, validCall);
  const latest = station.drafts.find(d => d.id === session.id);
  const newer = session.hasNewerDraft(latest);
  const missing = session.missingFromList(latest);
  const blocked = newer || missing;
  const retry = !busy && !blocked && !confirm && !!session.pendingMessage;
  // Opening a newer version can keep the same React key. Confirmation for
  // local edits must never carry across to deletion of the saved version.
  useEffect(() => { setConfirm(false); setAttempted(false); }, [session]);
  useEffect(() => { session.observe(latest); }, [session, latest, saving, busy, version]);
  function review() {
    recovery.current?.focus({ preventScroll: true });
    recovery.current?.scrollIntoView({ block: "start" });
  }
  function saveNow() {
    if (busy) return;
    if (blocked || confirm) return review();
    if (!dirty && !saving) {
      notify(version ? "Already saved to Drafts." : "Start writing to save a draft.", "info");
      return;
    }
    void session.flush().catch(() => requestAnimationFrame(review));
  }
  const original = mail.parent ? station.messages.find(m => m.id === mail.parent) : null;
  const files = mail.files ?? [];
  const update = (patch: Partial<Content>) => {
    setConfirm(false);
    session.change({ ...session.get().content, ...patch }, latest);
  };
  function selectPrompt(value: string) {
    const range = nextPrompt(value);
    if (!range) return;
    requestAnimationFrame(() => {
      body.current?.focus();
      body.current?.setSelectionRange(range.start, range.end);
    });
  }
  async function attach(chosen: File[], photosOnly = false) {
    if (!chosen.length || busy || photo || session.get().busy) return;
    onBusy(true);
    try {
      const incoming = splitMailFiles(files, chosen, photosOnly);
      if (incoming.files.length) {
        const uploads = await readUploads(incoming.files);
        const merged = [...(session.get().content.files ?? []), ...uploads];
        const validation = fileError(merged);
        if (validation) throw Error(validation);
        update({ files: merged });
      }
      if (incoming.photos.length) setPhotos(incoming.photos);
    } catch (e) { notify(e instanceof Error ? e.message : "Unable to attach files.", "err"); }
    finally { onBusy(false); }
  }
  function finishPhoto(upload?: Upload) {
    try {
      if (upload) update(mailWithPhoto(session.get().content, photo, upload));
      if (photos.length > 1 && !photoRoom(session.get().content.files ?? [])) {
        notify("No space left for more photos. Remove an attachment and try again.", "err");
        setPhotos([]);
      } else setPhotos(photos.slice(1));
    } catch (e) { notify(e instanceof Error ? e.message : "Unable to attach photo.", "err"); }
  }
  function exportTemplate() {
    const result = expressTemplate(text);
    if (result.error !== null || prompt) {
      notify(result.error || "Complete the blanks first.", "err");
      return;
    }
    saveMailFile("Skywave-Message.txt", new TextEncoder().encode(result.text));
  }
  return <section className="sm-editor" aria-label="Compose message" data-dropping={dropping}
    onDragOver={e => {
      if (!e.dataTransfer.types.includes("Files")) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = busy ? "none" : "copy";
      if (!busy) setDropping(true);
    }}
    onDragLeave={e => {
      if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) setDropping(false);
    }}
    onDrop={e => {
      setDropping(false);
      if (!e.dataTransfer.files.length) return;
      e.preventDefault();
      void attach(Array.from(e.dataTransfer.files));
    }}
    onKeyDown={event => {
    if (isDraftSaveKey(event.nativeEvent)) {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) saveNow();
    } else if (event.key === "Escape" && confirm && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      setConfirm(false);
      body.current?.focus();
    }
  }}>
    <div className="sm-pane-top">
      <button disabled={busy} onClick={blocked && dirty ? review : onClose}
        title={blocked && dirty ? "Review unsaved edits" : "Save and return to mail"}
        aria-label={blocked && dirty ? "Review unsaved edits" : "Close composer"}><ChevronLeft/></button>
      <h2>{mail.parent ? "Reply" : "Compose"}</h2>
      <span className="sm-from">From <bdi>{station.callsign}</bdi></span>
      <button className={"sm-save-state" + (blocked || error ? " sm-danger" : "")}
        disabled={busy} aria-keyshortcuts="Control+s Meta+s"
        title={blocked || error ? "Review draft recovery" : "Save draft now (Ctrl+S or ⌘S)"}
        onClick={blocked || error ? review : saveNow}>
        <span role="status">{blocked ? "Review draft" : error ? "Save failed" : saving ? "Saving…" :
          dirty ? "Save now" : version ? "Saved to Drafts" : "New draft"}</span>
      </button>
      {!newer && <button disabled={busy} title="Discard draft" aria-label="Discard draft"
        onClick={() => { setConfirm(true); requestAnimationFrame(review); }}><Trash2/></button>}
    </div>
    {(confirm || blocked || error) && <div className="sm-recovery" ref={recovery} tabIndex={-1}>
    {confirm && <div className="sm-notice" role="alert">
      {newer ? "Discard your local edits and open the newer saved version?" : missing ? "Discard this local copy?" : "Discard this draft?"}
      <button disabled={busy} onClick={() => setConfirm(false)}>Keep editing</button>
      <button disabled={busy} onClick={() => { setConfirm(false); onDiscard(); }}>
        {newer ? "Open newer draft" : "Discard"}
      </button>
    </div>}
    {missing && !confirm ? <div className="sm-notice" role="alert">
      Autosave paused. This draft may have been queued or deleted elsewhere.
      Your copy is still here. Check Outbox and Sent before queuing a new copy.
      <button disabled={busy} onClick={onCopy}>Save as new</button>
    </div> : newer && !confirm ? <div className="sm-notice" role="alert">
      Autosave paused. Another editor saved changes. Keep both to save your version as a separate draft.
      {latest && <NewerDraft local={mail} saved={latest}/>}
      <button className="sm-primary" disabled={busy} onClick={onCopy}>Keep both</button>
      <button disabled={busy} onClick={() => setConfirm(true)}>Use newer draft</button>
    </div> : !newer && !missing && !confirm && error && <div className="sm-notice" role="alert">
      Your edits are still in this editor. {error}
      <button disabled={busy} onClick={() => void session.flush().catch(() => {})}>Retry save</button>
      <button disabled={busy} onClick={onCopy}>Save as new</button>
    </div>}
    </div>}
    <fieldset className="sm-write" disabled={busy}>
      <label className="sm-line">To
        <input list={contacts} value={text.to} readOnly={!!mail.parent} autoComplete="off" autoFocus={!text.to} placeholder="Station callsign"
          autoCapitalize="characters" spellCheck={false}
          onChange={e => update({ to: e.target.value.trim().toUpperCase() })}/>
      </label>
      <datalist id={contacts}>{station.contacts.filter(c => c.call !== station.callsign)
        .map(c => <option key={c.call} value={c.call}>{c.name}</option>)}</datalist>
      <label className="sm-line">Subject
        <input value={text.subject} placeholder="What’s this about?" autoComplete="off"
          onChange={e => update({ subject: e.target.value })}/>
      </label>
      <div className="sm-write-tools">
        <button onClick={() => attachment.current?.click()} disabled={files.length >= 4} title="Up to 4 files, 1 MiB combined">
          <Paperclip/>Attach
        </button>
        <button onClick={() => photoInput.current?.click()} disabled={!photoRoom(files)}
          title="JPEG or PNG · preview, HF photo or original" aria-label="Attach photo">
          <ImagePlus/>Photo
        </button>
        <input hidden type="file" aria-label="Choose JPEG or PNG photos" multiple accept="image/jpeg,image/png" ref={photoInput} onChange={e => {
          const chosen = Array.from(e.currentTarget.files ?? []);
          e.currentTarget.value = "";
          void attach(chosen, true);
        }}/>
        <AttachWeather disabled={busy || files.length >= 4} add={file=>{
          const merged=[...files,file];
          const problem=fileError(merged);
          if (problem) notify(problem,"err");
          else update({files:merged});
        }}/>
        <input hidden type="file" aria-label="Choose attachments" multiple ref={attachment} onChange={e => {
          const chosen = Array.from(e.currentTarget.files ?? []);
          e.currentTarget.value = "";
          void attach(chosen);
        }}/>
        <select aria-label="Priority" value={mail.priority ?? 1} onChange={e => update({ priority: Number(e.target.value) as Priority })}>
          <option value={0}>Low priority</option><option value={1}>Normal priority</option><option value={2}>High priority</option>
        </select>
        {!mail.body && !mail.parent && <select aria-label="Start with a template" value="" onChange={e => {
          const starter = starters.find(item => item.name === e.target.value);
          if (!starter) return;
          const next = startMessage(text, starter);
          update(next);
          selectPrompt(next.body);
        }}>
          <option value="">Start with…</option>
          {starters.map(item => <option key={item.name}>{item.name}</option>)}
        </select>}
        {prompt && <button onClick={() => selectPrompt(mail.body)}>Next blank</button>}
      </div>
      {!!files.length && <div className="sm-files">{files.map((f,i) => <div key={i}>
        <button onClick={() => saveMailFile(f.name, decodeFile(f.data))} title={"Download " + f.name}>
          <Download/><bdi>{f.name}</bdi> <small>{formatBytes(fileSize(f))}</small>
        </button>
        {photoName(f.name) && <button aria-label={"Photo options for " + f.name} title="Choose a smaller copy or keep this file"
          onClick={() => setPhotos([{ file: new File([decodeFile(f.data).slice()], f.name), replace: f }])}>
          <ImagePlus/>
        </button>}
        <button aria-label={"Remove " + f.name} onClick={() => update({ files: files.filter((_, index) => index !== i) })}><X/></button>
      </div>)}</div>}
      <textarea ref={body} aria-label="Message body" value={mail.body} autoFocus={!!text.to}
        placeholder="Write a message, drop files or paste a photo…" onChange={e => update({ body: e.target.value })}
        onPaste={e => {
          if (!e.clipboardData.files.length) return;
          e.preventDefault();
          if (busy || photo) return;
          const { value, selectionStart, selectionEnd } = e.currentTarget;
          const pasted = pastedMailText(value, selectionStart, selectionEnd, e.clipboardData.getData("text/plain"));
          if (pasted) {
            update({ body: pasted.body });
            requestAnimationFrame(() => body.current?.setSelectionRange(pasted.cursor, pasted.cursor));
          }
          void attach(Array.from(e.clipboardData.files));
        }}/>
      {original && <details className="sm-original">
        <summary>Original message · {original.sender}</summary><p>{original.body}</p>
      </details>}
      <div className="sm-compose-meta">
        <span>{formatBytes(bytes(mail.body))} body</span>
        <Airtime mail={mail} valid={!problem || (!!files.length && validCall(text.to) && text.to !== station.callsign)}/>
      </div>
      <details className="sm-options">
        <summary>Delivery options &amp; export</summary>
        <div>
          <label>Expires after <select value={mail.ttl_days ?? 14} onChange={e => update({ ttl_days: Number(e.target.value) })}>
            {[1, 3, 7, 14, 30, 60, 90].map(n => <option key={n} value={n}>{n} {n === 1 ? "day" : "days"}</option>)}
          </select></label>
          <label>Hop limit <select value={mail.hop_limit ?? 5} onChange={e => update({ hop_limit: Number(e.target.value) })}>
            {Array.from({ length: 9 }, (_,i) => <option key={i}>{i}</option>)}
          </select></label>
          <button onClick={exportTemplate}><Download/>Winlink .txt · text only</button>
          <MailExport source={mail}/>
        </div>
        <small>EML includes attachments and uses CALL@fireball.invalid addresses.</small>
      </details>
    </fieldset>
    {problem && (attempted || !!prompt || bytes(mail.body) > 32768 || bytes(text.subject) > 180) &&
      <div className="sm-notice" role="alert">{problem}</div>}
    {retry && <div className="sm-notice" role="status">
      Queue unconfirmed. Retry unchanged to avoid a duplicate. Editing creates a new message.
    </div>}
    <div className="sm-actions">
      <button className="sm-primary" disabled={busy || blocked || confirm} onClick={() => {
        setAttempted(true);
        if (!problem) onQueue();
      }}><Send/>{retry ? "Retry queue" : "Queue message"}</button>
      {blocked || error || confirm ? <button disabled={busy} onClick={review}>Review draft</button>
        : <button disabled={busy} onClick={onClose}><Save/>Save &amp; close</button>}
      <small>Exchange separately to transfer mail.</small>
    </div>
    {photo && <MailPhotoPicker key={photos.length} photo={photo} mail={mail}
      close={() => finishPhoto()} attach={finishPhoto}/>}
  </section>;
}
