import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Archive, CircleAlert, FilePenLine, Inbox, MailOpen, MailPlus, Paperclip, Search, Send,
  SquarePen, Star, Trash2, Upload, Users, X, type LucideIcon } from "lucide-react";
import { useWorkspaceState } from "../workspace";
import { MailContacts } from "./MailContacts";
import { MailEditor } from "./MailEditor";
import { MailReader } from "./MailReader";
import { copyMailFiles, readMailFile, type MailImport } from "./mailFiles";
import { MailImportReview } from "./MailTransfer";
import { stationRequest } from "./api";
import { dateLabel, draftSession, filterMail, filters, folderFor, folders, groupMail, isDraft, isUnread, label,
  needsAttention, newMail, openDraft, peer, queueError, statusNames, when, type DraftSession, type Filter, type Folder, type Letter } from "./mailModel";
import { lastLink, newId, validCall } from "./shared";
import { useStation } from "./station";
import type { Content, Message } from "./types";
import "./mail.css";

const icons: Record<Folder, LucideIcon> = {
  Inbox, Starred: Star, Drafts: FilePenLine, Outbox: MailPlus, Sent: Send, Archive, Trash: Trash2,
};
const idle = () => () => {};
const empty: Record<Folder, string> = {
  Inbox: "Messages addressed to this station will appear here after an exchange.",
  Drafts: "Unfinished messages are saved here as you type.",
  Starred: "Use the star on a message to keep it handy.",
  Outbox: "Queued messages and transfers needing attention appear here.",
  Sent: "Mail handed off to another station appears here. A destination receipt confirms delivery.",
  Archive: "Archive conversations to keep them out of your inbox.",
  Trash: "Messages moved to Trash can be restored here.",
};

export function Mail() {
  const { station } = useStation();
  return <StationMail key={station.callsign}/>;
}

function StationMail() {
  const api = useStation();
  const { station, notify } = api;
  const me = station.callsign;
  const [folder, setFolder] = useWorkspaceState<Folder>("mail.folder." + me, "Inbox");
  const [stored, setEditor] = useWorkspaceState<DraftSession | null>("mail.editor." + me, null);
  // A queue or delete may resolve while the user is looking at Channels.
  // Subscribe to its lifetime as well as the current view's loading state.
  const editor = useSyncExternalStore(stored?.subscribe ?? idle, () => stored?.get().closed ? null : stored);
  const [selected, setSelected] = useState("");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("All");
  const [contacts, setContacts] = useState<string | null>(null);
  const [review, setReview] = useState<MailImport | null>(null);
  const [working, setBusy] = useState(false);
  const editorBusy = useSyncExternalStore(editor?.subscribe ?? idle, () => !!editor?.get().busy);
  const needsRecovery = useSyncExternalStore(editor?.subscribe ?? idle, () => {
    const state = editor?.get();
    return !!state?.dirty && !!(state.error || state.paused);
  });
  const busy = working || editorBusy;
  const lock = useRef(false);
  const mounted = useRef(true);
  const currentRequest = useRef(api);
  useLayoutEffect(() => { currentRequest.current = api; }, [api]);
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const importer = useRef<HTMLInputElement>(null);
  const groups = useMemo(() => groupMail(station), [station]);
  const rows = useMemo(() => filterMail(groups[folder], query, filter, station), [groups, folder, query, filter, station]);
  const active = groups[folder].find(row => row.id === selected);
  const reading = active && !isDraft(active) ? active : null;
  const unread = groups.Inbox.filter(isUnread).length;
  const count = (name: Folder) => name === "Inbox" ? unread : groups[name].length;

  useEffect(() => {
    if (!editor) return;
    // Resuming the same profile gives its draft a fresh station refresh hook.
    editor.bindSave(api.saveDraft);
    return () => { void editor.flush().catch(() => {}); };
  }, [editor, api.saveDraft]);

  async function perform(fn: () => Promise<void>) {
    if (busy || lock.current) return;
    lock.current = true;
    editor?.setBusy(true);
    setBusy(true);
    try { await fn(); }
    catch (err) { if (mounted.current) notify(err instanceof Error ? err.message : "Mail update failed.", "err"); }
    finally { lock.current = false; editor?.setBusy(false); setBusy(false); }
  }
  function navigate(action: () => void) {
    void perform(async () => {
      await editor?.flush();
      if (!mounted.current) return;
      setEditor(null);
      action();
    });
  }
  function changeFolder(next: Folder) {
    setFolder(next);
    setFilter("All");
    setQuery("");
    setSelected("");
  }
  // If a queue response was lost, resolve the exact send before the editor
  // can offer to copy a draft that has already become a message.
  useLayoutEffect(() => {
    if (busy) return;
    const message = editor?.recoverQueued(station);
    if (!message) return;
    const location = folderFor(message);
    setEditor(null);
    changeFolder(location);
    setSelected(message.id);
    notify("Found your message to " + message.to + " in " + location + ". No new copy was queued.", "info");
  }, [editor, busy, station, notify]);
  function start(input: Content) {
    const draft = draftSession("mail-" + newId(), input, api.saveDraft);
    if (input.body || input.subject || input.to || input.files?.length) draft.change(input);
    setEditor(draft);
  }
  function compose(input = newMail()) { navigate(() => start(input)); }
  function composeFromReader(input: Content, source?: Message) {
    if (!source?.files.length) return compose(input);
    void perform(async () => {
      const files = await copyMailFiles(source, api.fileUrl);
      if (mounted.current) start({ ...input, files });
    });
  }
  function keepBoth() {
    if (!editor) return;
    void perform(async () => {
      const copy = await editor.saveCopy("mail-" + newId());
      editor.close();
      if (mounted.current) {
        setEditor(draftSession(copy.id, openDraft(copy), api.saveDraft, copy.version));
        notify("Your edits were saved as a separate draft.", "ok");
      }
    });
  }

  useEffect(() => {
    if (!api.target || busy || review || lock.current || needsRecovery || editor?.get().closed) return;
    // Keep an incoming weather draft staged until the open editor is safe.
    void perform(async () => {
      await editor?.flush();
      if (!mounted.current || currentRequest.current.target !== api.target ||
          currentRequest.current.stagedMail !== api.stagedMail) return;
      const input = newMail(api.target === ":compose" ? api.stagedMail : {to:api.target});
      api.clearTarget();
      start(input);
    });
  }, [api.target, api.stagedMail, editor, busy, review, needsRecovery]);

  function open(row: Letter) {
    if (row.id === editor?.id) return;
    navigate(() => {
      if (isDraft(row)) {
        setEditor(draftSession(row.id, openDraft(row), api.saveDraft, row.version));
        setSelected("");
      } else {
        setSelected(row.id);
        if (!row.read) void api.flag([row.id], { read: true }).catch(() => notify("Could not mark as read.", "err"));
      }
    });
  }
  function queue() {
    if (!editor) return;
    void perform(async () => {
      await editor.flush();
      const { content, version } = editor.get();
      const problem = queueError(content, me, validCall);
      if (problem) throw Error(problem);
      const message = await api.send({ ...content, id: editor.sendKey(newId),
        ...(version ? { draft_id: editor.id, draft_version: version } : {}) });
      editor.close();
      if (!mounted.current) return;
      setEditor(null);
      changeFolder(folderFor(message));
      setSelected(message.id);
      notify("Message queued for " + message.to + ". Exchange to transfer it.", "ok");
    });
  }
  function discard() {
    if (!editor) return;
    const latest = station.drafts.find(d => d.id === editor.id);
    // If another editor has already queued or removed it, discard just this
    // session. A stale list is never grounds for deleting data on the server.
    if (editor.missingFromList(latest)) {
      editor.close();
      setEditor(null);
      return;
    }
    void perform(async () => {
      // A conflict must never delete the newer copy from another editor.
      if (latest && editor.hasNewerDraft(latest)) {
        editor.close();
        setEditor(draftSession(latest.id, openDraft(latest), api.saveDraft, latest.version));
        return;
      }
      await editor.flush().catch(() => {});
      const { version } = editor.get();
      if (version) await api.deleteDraft(editor.id, version);
      editor.close();
      setEditor(null);
    });
  }
  async function importMail(file: File) {
    await perform(async () => {
      const result = await readMailFile(file, me, data => stationRequest<MailImport>(me, "parse_eml", { data }));
      await editor?.flush();
      if (!mounted.current) return;
      setReview(result);
    });
  }

  return <main className="sm-mail" aria-label="Skywave Mail" data-open={!!editor || !!reading}>
    <aside className="sm-folders">
      <h1>Mail</h1>
      <button className="sm-primary" disabled={busy} onClick={() => compose()}><SquarePen/>Compose</button>
      <nav aria-label="Mail folders">
        {folders.map(name => {
          const Icon = icons[name];
          return <button key={name} aria-current={folder === name ? "page" : undefined} disabled={busy}
            onClick={() => navigate(() => changeFolder(name))}>
            <Icon/>{name}{!!count(name) && <span>{count(name)}</span>}
          </button>;
        })}
      </nav>
      <select aria-label="Mail folder" value={folder} disabled={busy}
        onChange={e => { const name = e.target.value as Folder; navigate(() => changeFolder(name)); }}>
        {folders.map(name => <option key={name} value={name}>{name}{count(name) ? " · " + count(name) : ""}</option>)}
      </select>
      <div className="sm-extras">
        <button title="Contacts" aria-label="Contacts" disabled={busy} onClick={() => setContacts("")}><Users/><span>Contacts</span></button>
        <button title="Review an .eml, Winlink .txt or B2F file" aria-label="Import mail" disabled={busy}
          onClick={() => importer.current?.click()}><Upload/><span>Import mail</span></button>
        <input ref={importer} type="file" hidden accept=".txt,.eml,.b2,.b2f" onChange={e => {
          const file = e.currentTarget.files?.[0];
          e.currentTarget.value = "";
          if (file) void importMail(file);
        }}/>
      </div>
    </aside>
    <section className="sm-list" aria-label={folder + " messages"}>
      <div className="sm-list-top">
        <div><h2>{folder}</h2>
          <select aria-label="Filter messages" value={filter} onChange={e => setFilter(e.target.value as Filter)}>
            {filters.map(f => <option key={f}>{f}</option>)}
          </select>
        </div>
        <div className="sm-search">
          <Search/>
          <input type="search" autoComplete="off" aria-label="Search mail" value={query}
            placeholder={"Search " + folder.toLowerCase()} onChange={e => setQuery(e.target.value)}/>
          {query && <button aria-label="Clear search" onClick={() => setQuery("")}><X/></button>}
        </div>
      </div>
      <div className="sm-rows">
        {!rows.length && <div className="sm-empty-list">
          <strong>{groups[folder].length ? "No matches" : folder + " is empty"}</strong>
          {groups[folder].length ? <button onClick={() => { setQuery(""); setFilter("All"); }}>Clear filters</button>
            : <p>{empty[folder]}</p>}
          {!groups[folder].length && (folder === "Inbox" || folder === "Outbox") &&
            <button onClick={() => api.sync()}>Open exchange</button>}
        </div>}
        {rows.map(row => {
          const call = peer(row, me);
          const draft = isDraft(row);
          return <div key={row.id} className="sm-row" data-active={(editor?.id || selected) === row.id} data-unread={isUnread(row)}>
            <button className="sm-preview" disabled={busy} onClick={() => open(row)}>
              <span className="sm-row-top">
                <strong>{draft || row.sender === me ? "To " : ""}<bdi>{label(station.contacts, call) || "No recipient"}</bdi></strong>
                <time title={dateLabel(when(row), true)}>{dateLabel(when(row))}</time>
              </span>
              <span className="sm-row-subject">
                {row.priority === 2 && <CircleAlert className="sm-important" aria-label="High priority"/>}
                <bdi>{row.subject || "(No subject)"}</bdi>
                {!!row.files?.length && <Paperclip aria-label="Has attachments"/>}
              </span>
              <span className="sm-snippet">{!draft && row.sender === me &&
                <span className={needsAttention(row) ? "sm-danger" : "sm-state"}>{statusNames[row.status]}{row.arrival && " · "+lastLink(row)} · </span>}
                {row.body.slice(0, 160).trim() || row.files?.[0]?.name || "Empty message"}</span>
            </button>
            {!draft && <button className="sm-star" aria-pressed={row.starred} disabled={busy}
              aria-label={"Star " + row.subject} onClick={() => void perform(() => api.flag([row.id], { starred: !row.starred }))}>
              <Star/>
            </button>}
          </div>;
        })}
      </div>
    </section>
    {editor ? <MailEditor key={editor.id} session={editor} busy={busy} onBusy={editor.setBusy}
      onClose={() => navigate(() => {})} onQueue={queue}
      onCopy={keepBoth} onDiscard={discard}/>
      : reading ? <MailReader key={reading.id} message={reading} onBack={() => setSelected("")}
        onCompose={composeFromReader} onContact={setContacts} perform={perform} busy={busy}/>
      : <section className="sm-welcome">
        <div><MailOpen strokeWidth={1.45}/></div>
        <h2>{groups[folder].length ? "Select a message" : "Station mail"}</h2>
        <p>Write to another callsign, then exchange queued mail with a peer. Delivery receipts appear in Sent.</p>
        <button className="sm-primary" disabled={busy} onClick={() => compose()}><SquarePen/>New message</button>
      </section>}
    {contacts !== null && <MailContacts initial={contacts} close={() => setContacts(null)}
      write={call => compose(newMail({ to: call }))}/>}
    {review && <MailImportReview value={review} close={() => setReview(null)}
      approve={() => { setReview(null); compose(review.content); }}/>}
  </main>;
}
