import { useEffect, useRef, useState } from "react";
import { Archive, ArchiveRestore, CheckCheck, ChevronLeft, CircleAlert, Clock3, Download, Forward,
  Image, Inbox, Mail, MailOpen, MessageCircle, RefreshCw, Reply, Star, Trash2, Undo2, UserRoundPlus } from "lucide-react";
import { conversation, dateLabel, label, peer, respond, statusNames } from "./mailModel";
import { useStation } from "./station";
import { formatBytes, lastLink } from "./shared";
import { MailExport } from "./MailTransfer";
import { WeatherAttachment } from "./WeatherAttachment";
import { PhotoViewer, type PhotoTarget } from "./ChannelPhoto";
import { photoCopy, photoName } from "./channelPhotoTools";
import { hfLimitExceeded, originalPhotoReply } from "./mailPhotos";
import type { Content, Message } from "./types";

interface Props {
  message: Message;
  busy: boolean;
  onBack: () => void;
  onCompose: (input: Content, source?: Message) => void;
  onContact: (call: string) => void;
  perform: (fn: () => Promise<void>) => void;
}

function MessageText({ row, onCompose }: { row: Message; onCompose: Props["onCompose"] }) {
  const { fileUrl, station } = useStation();
  const [photo, setPhoto] = useState<PhotoTarget>();
  const request = photo && originalPhotoReply(row, station.callsign, photo.index);
  return <>
    <p className="sm-message-body">{row.body}</p>
    {!!row.files.length && <div className="sm-files">
      {row.files.map((f,i) => photoName(f.name) ? <div key={i}>
        <button title={"View photo · " + f.name} aria-label={"View photo " + f.name}
          onClick={() => setPhoto({ message: row, index: i })}>
          <Image/><bdi>{photoCopy(f.name) || "View photo"} · {f.name}</bdi><small>{formatBytes(f.size)}</small>
        </button>
        <a href={fileUrl(row.id, i)} download={f.name} aria-label={"Download " + f.name} title={"Save " + f.name}>
          <Download/>
        </a>
      </div> : <a key={i} href={fileUrl(row.id, i)} download={f.name} title={"Save " + f.name}>
        <Download/><bdi>{f.name}</bdi><small>{formatBytes(f.size)}</small>
      </a>)}
      {row.files.map((f,i) => /\.wx2$/i.test(f.name) && <WeatherAttachment key={"wx"+i} message={row} index={i}/>)}
    </div>}
    {photo && <PhotoViewer target={photo} close={() => setPhoto(undefined)}
      request={request ? () => onCompose(request) : undefined}/>}
  </>;
}

export function MailReader({ message: row, onBack, onCompose, onContact, perform, busy }: Props) {
  const { station, flag, retry, sync, openDM, notify } = useStation();
  const [forwarding, setForwarding] = useState(false);
  const decision = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!forwarding) return;
    decision.current?.focus({ preventScroll: true });
    decision.current?.scrollIntoView({ block: "nearest" });
  }, [forwarding]);
  const reply = () => onCompose(respond(row, station.callsign, false));
  const forward = (include: boolean) => onCompose(respond(row, station.callsign, true), include ? row : undefined);
  const other = peer(row, station.callsign);
  const history = conversation(row, station);
  const contact = station.contacts.find(c => c.call === other);
  const modify = (flags: Parameters<typeof flag>[1]) => perform(() => flag([row.id], flags));
  const readLabel = row.read ? "Mark unread" : "Mark read";
  const archiveLabel = row.archived ? "Unarchive" : "Archive";
  const trashLabel = row.trashed ? "Restore message" : "Move to trash";
  const state = row.status;
  const warnings = state === "failed" || state === "expired";
  return <section className="sm-reader" aria-label="Read mail">
    <div className="sm-pane-top">
      <button disabled={busy} aria-label="Back to messages" title="Back to messages" onClick={onBack}><ChevronLeft/></button>
      <span className="sm-soft sm-thread-count">{history.length ? (history.length + 1) + " in thread" : "Message"}</span>
      {!row.trashed && <button className="sm-top-reply" disabled={busy} onClick={reply}><Reply/>Reply</button>}
      <span className="sm-spacer"/>
      <button aria-label={readLabel} title={readLabel} onClick={() => modify({ read: !row.read })}>
        {row.read ? <Mail/> : <MailOpen/>}
      </button>
      <button title="Star message" aria-label="Star message" aria-pressed={row.starred} className="sm-star"
        onClick={() => modify({ starred: !row.starred })}><Star/></button>
      {!row.trashed && <button aria-label={archiveLabel} title={archiveLabel} onClick={() => modify({ archived: !row.archived })}>
        {row.archived ? <ArchiveRestore/> : <Archive/>}
      </button>}
      <button aria-label={trashLabel} title={trashLabel} onClick={() => modify({ trashed: !row.trashed })}>
        {row.trashed ? <Undo2/> : <Trash2/>}
      </button>
    </div>
    <article className="sm-read-scroll">
      <h2><bdi>{row.subject || "(No subject)"}</bdi></h2>
      <div className="sm-author">
        <span className="sm-avatar" aria-hidden>{row.sender.slice(0, 2)}</span>
        <div><strong>{row.sender === station.callsign ? "You" : label(station.contacts, row.sender)}</strong>
          <span>{row.sender} → {row.to}</span>
        </div>
        <time>{dateLabel(row.created, true)}</time>
      </div>
      <div className={"sm-delivery sm-" + state}>
        {state === "delivered" ? <CheckCheck/> : warnings ? <CircleAlert/> : state === "received" ? <Inbox/> : <Clock3/>}
        <strong>{statusNames[state]}</strong>
        {row.priority === 2 && <span className="sm-important">High priority</span>}
        {row.delivered_at && <span>Receipt · {dateLabel(row.delivered_at, true)}</span>}
        {row.arrival && <span title="The last hop observed by this station">{lastLink(row,true)}</span>}
        {row.trashed && state === "queued" && <span>Transfer paused while in Trash</span>}
        {!row.trashed && <>
          {(state === "queued" || state === "forwarded") &&
            <button onClick={()=>sync({to:row.to,hop_limit:row.hop_limit})}>Exchange</button>}
          {(state === "queued" || state === "failed") && hfLimitExceeded(row.wire_bytes) &&
            <small className="sm-hf-warning">Over 32 KiB. Use HF resume, wideband, local copy or Files.</small>}
          {state === "forwarded" && <span>Handed to {row.handoff?.peer || "a station"}. Exchange again to check for confirmation.</span>}
          {(state === "failed" || state === "forwarded") && <button onClick={() => perform(async () => {
            await retry(row.id); notify("Message returned to the Outbox.", "ok");
          })}><RefreshCw/>Requeue</button>}
          {state === "expired" && <button onClick={() => onCompose({
            kind: "mail", to: row.to, subject: row.subject, body: row.body, priority: row.priority,
          }, row)}>New draft{row.files.length > 0 ? " with files" : ""}</button>}
        </>}
      </div>
      {row.error && <p className="sm-danger">{row.error}</p>}
      <MessageText row={row} onCompose={onCompose}/>
      <details className="sm-route">
        <summary>{formatBytes(row.wire_bytes)} on wire · Delivery details</summary>
        <p>Path · {[row.sender, ...row.hops].join(" → ")}</p>
        {row.handoff && <p>Last handoff · {lastLink({arrival:row.handoff},true)} · {dateLabel(row.handoff.at,true)}</p>}
        <p>Expires · {dateLabel(row.expires, true)}</p>
        <p>Message ID · {row.id}</p>
      </details>
      {!row.trashed && <div className="sm-replies">
        <button className="sm-primary" disabled={busy} onClick={reply}><Reply/>Reply</button>
        <button disabled={busy} aria-expanded={row.files.length ? forwarding : undefined}
          onClick={() => row.files.length ? setForwarding(!forwarding) : forward(false)}><Forward/>Forward</button>
        <button onClick={() => onContact(other)}><UserRoundPlus/>{contact?.saved ? "Edit contact" : "Add contact"}</button>
        <button onClick={() => openDM(other)}><MessageCircle/>Chat</button>
        <MailExport source={row}/>
      </div>}
      {forwarding && !row.trashed && <section className="sm-forward" aria-label="Forward attachments" ref={decision} tabIndex={-1}>
        <p>Include {row.files.length} {row.files.length === 1 ? "attachment" : "attachments"}
          {" "}({formatBytes(row.files.reduce((n,f) => n + f.size, 0))}) in the new draft?</p>
        {row.files.some(f => photoName(f.name)) &&
          <p>Photos keep existing metadata, which may include location. Use Photo options in the draft to make a smaller JPEG copy.</p>}
        <div className="sm-replies">
          <button disabled={busy} className="sm-primary" onClick={() => forward(true)}>Include files</button>
          <button disabled={busy} onClick={() => forward(false)}>Text only</button>
          <button disabled={busy} onClick={() => setForwarding(false)}>Cancel</button>
        </div>
      </section>}
      {!!history.length && <section className="sm-thread">
        <h3>Other messages in this thread</h3>
        {history.map(m => <details key={m.id} onToggle={e => {
          if (e.currentTarget.open && !m.read) perform(() => flag([m.id], { read: true }));
        }}>
          <summary><strong>{m.sender}</strong> · {dateLabel(m.created, true)} · {statusNames[m.status]}
            <span>{m.body.slice(0, 140)}</span>
          </summary>
          <MessageText row={m} onCompose={onCompose}/>
        </details>)}
      </section>}
    </article>
  </section>;
}
